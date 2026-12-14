import { addEvent, claimEvent, getJSON, loadOrder, meta, notifyOwner, releaseEvent, saveOrder, sendCustomerEmail, siteOrigin, stripe } from "../lib/core.mjs";

// Stripe -> our site. This (and only this) is what marks an order PAID.
// Every request is signature-verified, and each event id is processed once.
export default async (req) => {
  if (req.method !== "POST") return new Response("POST only", { status: 405 });
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret) return new Response("Webhook secret not set", { status: 500 });
  const raw = await req.text();
  const s = stripe();
  let ev;
  try {
    ev = await s.webhooks.constructEventAsync(raw, req.headers.get("stripe-signature") || "", secret);
  } catch (e) {
    return new Response("Bad signature", { status: 400 });
  }
  // duplicate protection: first delivery wins the lock
  if (!(await claimEvent(ev.id))) return new Response("duplicate", { status: 200 });
  try {
    await handle(ev, s, siteOrigin(req));
    return new Response("ok", { status: 200 });
  } catch (e) {
    console.error("webhook", ev.type, e);
    await releaseEvent(ev.id); // let Stripe retry
    return new Response("error", { status: 500 });
  }
};

async function markPaid(o, session, s, origin) {
  if (o.paymentStatus === "paid" || o.paymentStatus === "refunded") return; // already handled
  o.paymentStatus = "paid";
  o.status = "paid";
  o.paidAt = Math.floor(Date.now() / 1000);
  o.paymentIntent = typeof session.payment_intent === "string" ? session.payment_intent : (session.payment_intent && session.payment_intent.id) || o.paymentIntent;
  addEvent(o, "Payment confirmed by Stripe");
  if (session.amount_total != null && session.amount_total !== o.amountCents)
    addEvent(o, "WARNING: Stripe charged " + session.amount_total / 100 + " but the order expected " + o.amountCents / 100 + ". Please review.");
  try {
    if (o.paymentIntent) {
      const pi = await s.paymentIntents.retrieve(o.paymentIntent, { expand: ["latest_charge.balance_transaction"] });
      const bt = pi.latest_charge && pi.latest_charge.balance_transaction;
      if (bt && typeof bt === "object") o.settle = { amount: bt.amount / 100, fee: bt.fee / 100, net: bt.net / 100, currency: bt.currency.toUpperCase() };
    }
  } catch (e) { console.error("balance tx", e.message); }
  if (o.promo) {
    const p = await getJSON(meta(), "promos", {});
    if (p[o.promo]) { p[o.promo].uses = (p[o.promo].uses || 0) + 1; await meta().setJSON("promos", p); }
  }
  await sendCustomerEmail(o, "received", origin);
  await notifyOwner(o, origin);
}

async function handle(ev, s, origin) {
  const t = ev.type, x = ev.data.object;
  if (t.startsWith("checkout.session.")) {
    const num = (x.metadata && x.metadata.order) || x.client_reference_id;
    const o = num && (await loadOrder(num));
    if (!o || o.reserved) return;
    if (t === "checkout.session.completed" || t === "checkout.session.async_payment_succeeded") {
      if (x.payment_status === "paid") await markPaid(o, x, s, origin);
      else { addEvent(o, "Checkout finished, waiting for the payment to clear"); o.status = "pending_payment"; }
    } else if (t === "checkout.session.async_payment_failed") {
      if (o.paymentStatus !== "paid") { o.paymentStatus = "failed"; o.status = "payment_failed"; addEvent(o, "Payment failed"); }
    } else if (t === "checkout.session.expired") {
      if (o.paymentStatus === "pending") { o.paymentStatus = "expired"; o.status = "expired"; addEvent(o, "Checkout expired without payment"); }
    }
    await saveOrder(o);
  } else if (t === "charge.refunded") {
    const pi = x.payment_intent && (await s.paymentIntents.retrieve(x.payment_intent));
    const num = pi && pi.metadata && pi.metadata.order;
    const o = num && (await loadOrder(num));
    if (!o || o.reserved) return;
    if (x.refunded) {
      if (o.paymentStatus !== "refunded") {
        o.paymentStatus = "refunded"; o.status = "refunded";
        addEvent(o, "Full refund issued");
        await sendCustomerEmail(o, "refunded", origin);
      }
    } else addEvent(o, "Partial refund of " + (x.amount_refunded / 100).toFixed(2) + " issued");
    await saveOrder(o);
  }
}
