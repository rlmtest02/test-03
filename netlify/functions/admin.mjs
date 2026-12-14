import { timingSafeEqual } from "node:crypto";
import {
  CARRIERS, CATALOG, STATUSES, addEvent, allOrders, body, carrierUrl, fail, getOverrides, getPromos, getRates, getSettings, json,
  liveCatalog, loadOrder, meta, orders, profit, saveOrder, sendCustomerEmail, siteOrigin, stripe, stripeMode,
} from "../lib/core.mjs";

const ok = (a, b) => { const x = Buffer.from(String(a)), y = Buffer.from(String(b)); return x.length === y.length && timingSafeEqual(x, y); };
const money = (v) => { const n = Number(v); return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : 0; };
const MAIL_FOR = { supplier_ordered: "confirmed", preparing: "processing", shipped: "shipped", delivered: "delivered" };

// what the admin page draws for one order
function view(o) {
  return {
    id: o.id, order: o.order, created: o.created, paymentStatus: o.paymentStatus, status: o.status, currency: o.currency, amount: o.amount,
    name: o.name, email: o.email, phone: o.phone, address: o.address, notes: o.notes, promo: o.promo, promoAmt: o.promoAmt,
    items: o.items.map((g) => (g.pack === "Single part" ? "#" + g.lines[0].r + " " + g.lines[0].n : g.pack + " (" + g.car + "): " + g.lines.map((l) => "#" + l.r + " " + l.n).join(", ")) + (g.qty > 1 ? " × " + g.qty : "")),
    method: o.method, days: o.days, shipAmt: o.shipAmt, carrier: o.carrier || "", tracking: o.tracking || "", adminNotes: o.adminNotes || "",
    emails: o.emails || [], paymentIntent: o.paymentIntent || "", fin: o.fin || {}, profit: profit(o), settle: o.settle || null,
  };
}

export default async (req) => {
  if (req.method !== "POST") return fail("POST only", 405);
  const key = process.env.ADMIN_KEY;
  if (!key) return fail("ADMIN_KEY isn’t set in Netlify yet.", 500);
  if (!ok(req.headers.get("x-admin-key") || "", key)) return fail("Unauthorized", 401);
  const b = await body(req);
  const origin = siteOrigin(req);
  try {
    switch (b.action) {
      case "list": {
        let L = await allOrders();
        if (!b.includeUnpaid) L = L.filter((o) => o.paymentStatus === "paid" || o.paymentStatus === "refunded");
        return json({ orders: L.map(view), statuses: STATUSES, carriers: CARRIERS, live: stripeMode() === "LIVE" });
      }
      case "detail": {
        const o = await loadOrder(b.id);
        if (!o) return fail("Order not found", 404);
        return json({ order: view(o), events: o.events || [], shipment: [] });
      }
      case "updateOrder": {
        const o = await loadOrder(b.id);
        if (!o || o.reserved) return fail("Order not found", 404);
        if (o.paymentStatus !== "paid") return fail("Only paid orders can be updated.");
        if (!STATUSES.some((s) => s.v === b.status)) return fail("Unknown status.");
        const tracking = String(b.tracking || "").trim().slice(0, 40);
        if (b.status === "shipped" && !tracking) return fail("Enter a tracking number before marking as shipped.");
        const prev = o.status;
        o.status = b.status; o.carrier = String(b.carrier || "").slice(0, 30); o.tracking = tracking;
        o.adminNotes = String(b.note || "").slice(0, 1000);
        if (b.fin) {
          o.fin = { ...(o.fin || {}), supplierCost: money(b.fin.supplierCost), shippingCost: money(b.fin.shippingCost), otherExpenses: money(b.fin.otherExpenses),
            supplierRef: String(b.fin.supplierRef || "").slice(0, 60),
            stripeFeeManual: b.fin.stripeFee === "" || b.fin.stripeFee == null ? null : money(b.fin.stripeFee) };
        }
        let email = null;
        if (prev !== o.status) {
          addEvent(o, "Status: " + (STATUSES.find((s) => s.v === prev) || { l: prev }).l + " → " + STATUSES.find((s) => s.v === o.status).l);
          if (MAIL_FOR[o.status]) email = await sendCustomerEmail(o, MAIL_FOR[o.status], origin);
        }
        await saveOrder(o);
        return json({ order: view(o), email });
      }
      case "resend": {
        const o = await loadOrder(b.id);
        if (!o || o.reserved) return fail("Order not found", 404);
        if (!["received", "confirmed", "processing", "shipped", "delivered", "refunded"].includes(b.template)) return fail("Unknown email.");
        const email = await sendCustomerEmail(o, b.template, origin);
        await saveOrder(o);
        return json({ email });
      }
      case "refund": {
        const o = await loadOrder(b.id);
        if (!o || o.paymentStatus !== "paid" || !o.paymentIntent) return fail("This order can’t be refunded here.");
        await stripe().refunds.create({ payment_intent: o.paymentIntent }, { idempotencyKey: "refund_" + o.order });
        addEvent(o, "Full refund requested from admin");
        await saveOrder(o); // the Stripe webhook marks it refunded and emails the customer
        return json({ ok: true });
      }
      case "catalog": {
        const ov = await getOverrides();
        const cat = {};
        for (const [r, c] of Object.entries(CATALOG)) cat[r] = { n: c.n, p: c.p };
        return json({ catalog: cat, overrides: ov });
      }
      case "saveCatalog": {
        const ov = {};
        for (const [r, o] of Object.entries(b.overrides || {})) {
          if (!CATALOG[r]) continue;
          const x = {};
          if (typeof o.p === "number" && o.p > 0 && o.p < 100000) x.p = Math.round(o.p * 100) / 100;
          if (o.off) x.off = true;
          if (Object.keys(x).length) ov[r] = x;
        }
        await meta().setJSON("overrides", ov);
        return json({ ok: true });
      }
      case "settings": {
        const cat = {};
        for (const [r, c] of Object.entries(CATALOG)) cat[r] = { n: c.n };
        return json({ settings: await getSettings(), effective: await getRates(), catalog: cat });
      }
      case "saveSettings": {
        const best = (Array.isArray(b.best) ? b.best : []).filter((r) => CATALOG[r]).slice(0, 12);
        await meta().setJSON("settings", { mode: b.mode === "manual" ? "manual" : "live", usd: Number(b.usd) > 0 ? Number(b.usd) : 0, margin: Math.max(0, Math.min(10, Number(b.margin) || 0)), best });
        return json({ ok: true });
      }
      case "promos": {
        return json({ promos: Object.values(await getPromos()).sort((a, c) => a.code.localeCompare(c.code)) });
      }
      case "savePromo": {
        const code = String(b.code || "").trim().toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, 20);
        if (!code) return fail("Enter a code.");
        if (!["percent", "fixed", "ship"].includes(b.type)) return fail("Pick a type.");
        const v = Number(b.value) || 0;
        if (b.type === "percent" && !(v >= 1 && v <= 95)) return fail("Percent must be between 1 and 95.");
        if (b.type === "fixed" && !(v > 0)) return fail("Enter an amount.");
        const all = await getPromos();
        const old = all[code] || {};
        all[code] = {
          code, type: b.type, value: b.type === "ship" ? 0 : v, min: Number(b.min) > 0 ? Number(b.min) : 0,
          start: String(b.start || "").slice(0, 10), end: String(b.end || "").slice(0, 10), max: Number(b.max) > 0 ? Math.floor(Number(b.max)) : 0,
          refs: b.scope === "selected" || (b.refs && b.refs.length && b.scope == null) ? (b.refs || []).filter((r) => CATALOG[r]) : [],
          combine: !!b.combine, active: !!b.active, note: String(b.note || "").slice(0, 80), uses: old.uses || 0,
        };
        await meta().setJSON("promos", all);
        return json({ ok: true });
      }
      case "deletePromo": {
        const all = await getPromos(); delete all[String(b.code || "").toUpperCase()];
        await meta().setJSON("promos", all);
        return json({ ok: true });
      }
      case "health": {
        const env = {};
        for (const k of ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "ADMIN_KEY", "RESEND_API_KEY", "MAIL_FROM", "OWNER_EMAIL"]) env[k] = !!process.env[k];
        let db = { ok: true, note: "Netlify Blobs (built in, no setup)" };
        try { await orders().list(); } catch (e) { db = { ok: false, note: String(e.message || e).slice(0, 120) }; }
        let stripeCheck;
        try { const bal = await stripe().balance.retrieve(); stripeCheck = { ok: true, note: "Connected to Stripe (" + stripeMode() + " mode)" }; void bal; }
        catch (e) { stripeCheck = { ok: false, note: String((e && e.message) || e).slice(0, 140) }; }
        return json({
          stripeCheck,
          supabase: db,
          resend: env.RESEND_API_KEY && env.MAIL_FROM ? { ok: true, note: "Key and sender set" } : { ok: false, note: "Add RESEND_API_KEY and MAIL_FROM to send customer emails" },
          aftership: { ok: true, note: "Not used. You enter tracking numbers yourself." },
          stripeMode: stripeMode(), env,
          webhooks: { stripe: origin + "/.netlify/functions/stripe-webhook", aftership: "Not needed" },
        });
      }
      default: return fail("Unknown action", 400);
    }
  } catch (e) {
    console.error("admin", b.action, e);
    return fail(String(e.message || e).slice(0, 200), 500);
  }
};
