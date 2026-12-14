import { SHIPS, UserError, addEvent, body, cleanCust, fail, json, newOrderNumber, priceCart, saveOrder, siteOrigin, stripe, stripeMode } from "../lib/core.mjs";

// Public: validates everything on the server, records the checkout attempt, then creates the Stripe Checkout Session.
export default async (req) => {
  if (req.method !== "POST") return fail("POST only", 405);
  const b = await body(req);
  try {
    const cust = cleanCust(b.cust);
    const P = await priceCart({ items: b.items, ship: b.ship, code: b.promo, currency: b.currency });
    const cur = P.currency.toLowerCase();
    const cents = (n) => Math.round(n * 100);
    const s = stripe();
    const origin = siteOrigin(req);
    const order = await newOrderNumber();
    const name = cust.first + " " + cust.last;
    const addr = { line1: cust.line1, line2: cust.line2 || undefined, city: cust.city, state: cust.state, postal_code: cust.zip, country: cust.country };

    // Stripe Customer (reuse by email so the Dashboard keeps one record per buyer)
    const found = await s.customers.list({ email: cust.email, limit: 1 });
    const cdata = { name, email: cust.email, phone: cust.phone, shipping: { name, phone: cust.phone, address: addr } };
    const customer = found.data[0] ? await s.customers.update(found.data[0].id, cdata) : await s.customers.create({ ...cdata, address: addr });

    const line_items = P.groups.map((g) => ({
      quantity: 1,
      price_data: {
        currency: cur,
        unit_amount: cents(g.total),
        product_data: {
          name: (g.pack === "Single part" ? "REF #" + g.lines[0].r + " · " + g.lines[0].n : g.pack + " (" + g.lines.length + " parts)") + (g.qty > 1 ? " × " + g.qty : ""),
          description: (g.car + " · " + g.lines.map((l) => "#" + l.r + " " + l.n).join("; ")).slice(0, 1000),
        },
      },
    }));
    const sh = SHIPS[b.ship];
    const params = {
      mode: "payment",
      customer: customer.id,
      client_reference_id: order,
      line_items,
      billing_address_collection: "required",
      customer_update: { address: "auto", name: "auto" },
      shipping_options: [{
        shipping_rate_data: {
          type: "fixed_amount",
          display_name: sh.n + " (" + sh.d + ", by air)",
          fixed_amount: { amount: cents(P.shipping), currency: cur },
          delivery_estimate: { minimum: { unit: "business_day", value: sh.min }, maximum: { unit: "business_day", value: sh.max } },
        },
      }],
      payment_intent_data: {
        receipt_email: cust.email,
        description: "RLM CARBON order " + order,
        shipping: { name, phone: cust.phone, address: addr },
        metadata: { order },
      },
      custom_text: { submit: { message: "Part availability is confirmed with our manufacturer after payment. If a part can’t be supplied you’ll be refunded in full." } },
      metadata: { order, ship: b.ship, promo: P.promo ? P.promo.code : "" },
      success_url: origin + "/?paid=1&o=" + order,
      cancel_url: origin + "/#checkout",
      expires_at: Math.floor(Date.now() / 1000) + 3600,
    };
    if (P.discount > 0) {
      const coupon = await s.coupons.create({ amount_off: cents(P.discount), currency: cur, duration: "once", name: "Promo " + P.promo.code });
      params.discounts = [{ coupon: coupon.id }];
    }
    const session = await s.checkout.sessions.create(params, { idempotencyKey: "co_" + order });

    const o = {
      id: order, order, created: Math.floor(Date.now() / 1000), mode: stripeMode(),
      paymentStatus: "pending", status: "pending_payment",
      currency: P.currency, amount: P.total, amountCents: cents(P.total), subtotal: P.subtotal,
      promo: P.promo ? P.promo.code : "", promoAmt: P.discount, shipKey: b.ship, method: sh.n, days: sh.min + "–" + sh.max, shipAmt: P.shipping,
      fxToCad: P.currency === "CAD" ? 1 : Math.round((1 / P.fx) * 1e6) / 1e6,
      name, email: cust.email, phone: cust.phone, notes: cust.notes, country: cust.country,
      address: [cust.line1, cust.line2, cust.city + ", " + cust.state + " " + cust.zip, cust.country === "CA" ? "Canada" : "United States"].filter(Boolean),
      items: P.groups.map((g) => ({ pack: g.pack, car: g.car, qty: g.qty, lines: g.lines.map((l) => ({ r: l.r, n: l.n, p: l.p })), total: g.total })),
      stripeCustomer: customer.id, session: session.id, paymentIntent: "",
      emails: [], events: [], carrier: "", tracking: "", adminNotes: "", fin: {},
    };
    addEvent(o, "Checkout started (" + P.currency + " " + P.total.toFixed(2) + ")");
    await saveOrder(o);
    return json({ url: session.url });
  } catch (e) {
    if (e instanceof UserError) return fail(e.message);
    console.error("checkout", e && e.type, e && e.message);
    // While in TEST mode, show a short reason so setup problems are easy to find.
    const why = stripeMode() === "TEST" ? " (TEST: " + String((e && e.message) || e).replace(/\s+/g, " ").slice(0, 85) + ")" : "";
    return fail("Payment couldn’t start." + why, 500);
  }
};
