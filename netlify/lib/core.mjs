// Shared server code for RLM CARBON (orders, pricing, promos, emails).
// Secrets only ever come from Netlify environment variables.
import { getStore } from "@netlify/blobs";
import Stripe from "stripe";
import { randomInt, randomUUID } from "node:crypto";
import DATA from "./catalog-data.mjs";

export const CATALOG = DATA.catalog;
export const VEHICLES = DATA.vehicles;

export const SHIPS = {
  std: { n: "Standard Air Shipping", d: "7–12 days", u: 193, min: 7, max: 12 },
  exp: { n: "Express Air Shipping", d: "5–8 days", u: 204, min: 5, max: 8 },
};
export const PACKS = {
  "Signature Pack": { d: 0.1, min: 7, max: 10 },
  "Deluxe Pack": { d: 0.08, min: 5, max: 5 },
  "Essential Pack": { d: 0.05, min: 3, max: 3 },
};

// Statuses the owner can pick. Customers see 5 friendly steps (see stepOf).
export const STATUSES = [
  { v: "paid", l: "Payment successful" },
  { v: "awaiting_supplier", l: "Awaiting supplier confirmation" },
  { v: "supplier_ordered", l: "Supplier order placed" },
  { v: "preparing", l: "Preparing shipment" },
  { v: "shipped", l: "Shipped" },
  { v: "delivered", l: "Delivered" },
  { v: "cancelled", l: "Cancelled" },
];
export const CARRIERS = ["DHL", "FedEx", "UPS", "USPS", "Canada Post", "Purolator", "Aramex", "YunExpress", "Other"];
const STEP = { paid: 0, awaiting_supplier: 0, supplier_ordered: 1, preparing: 2, shipped: 3, delivered: 4 };
export const stepOf = (o) => (o.status in STEP ? STEP[o.status] : -1);

// ---------- storage ----------
const st = (name) => getStore({ name, consistency: "strong" });
export const orders = () => st("orders");
export const meta = () => st("meta");

export async function getJSON(store, key, fallback) {
  try {
    const v = await store.get(key, { type: "json" });
    return v == null ? fallback : v;
  } catch {
    return fallback;
  }
}

// ---------- http helpers ----------
export const json = (obj, status = 200, extra = {}) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...extra },
  });
export const fail = (msg, status = 400) => json({ error: msg }, status);
export async function body(req) {
  try {
    return await req.json();
  } catch {
    return {};
  }
}
export const siteOrigin = (req) =>
  (process.env.SITE_URL || process.env.URL || req.headers.get("origin") || new URL(req.url).origin).replace(/\/$/, "");

// ---------- stripe ----------
export function stripe() {
  const k = process.env.STRIPE_SECRET_KEY;
  if (!k) throw new Error("STRIPE_SECRET_KEY is not set in Netlify.");
  return new Stripe(k);
}
export const stripeMode = () => ((process.env.STRIPE_SECRET_KEY || "").startsWith("sk_live") ? "LIVE" : "TEST");

// ---------- money / settings ----------
const DEFAULT_USD = 0.7;
export async function getSettings() {
  return await getJSON(meta(), "settings", { mode: "live", usd: 0, margin: 0, best: ["002", "015", "017", "040", "028", "029"] });
}
async function liveRate() {
  const c = await getJSON(meta(), "fxcache", null);
  if (c && Date.now() - c.at < 6 * 3600 * 1000) return c.usd;
  try {
    const r = await fetch("https://open.er-api.com/v6/latest/CAD", { signal: AbortSignal.timeout(4000) });
    const d = await r.json();
    const usd = Number(d && d.rates && d.rates.USD);
    if (usd > 0.1 && usd < 5) {
      await meta().setJSON("fxcache", { usd, at: Date.now() });
      return usd;
    }
  } catch {}
  return c ? c.usd : null;
}
// effective rates: { source, base:{USD}, fx:{CAD,USD}, sfx:{USD,CAD} }
export async function getRates() {
  const s = await getSettings();
  let base = null, source = "default";
  if (s.mode === "manual" && Number(s.usd) > 0) { base = Number(s.usd); source = "manual"; }
  else {
    const l = await liveRate();
    if (l) { base = l; source = "live"; }
    else if (Number(s.usd) > 0) { base = Number(s.usd); source = "saved"; }
  }
  if (!base) base = DEFAULT_USD;
  const margin = Math.max(0, Math.min(10, Number(s.margin) || 0));
  return {
    source,
    base: { USD: base },
    fx: { CAD: 1, USD: Math.round(base * (1 + margin / 100) * 1e6) / 1e6 },
    sfx: { USD: 1, CAD: Math.round((1 / base) * 1e6) / 1e6 },
  };
}

// ---------- catalog with owner overrides ----------
export async function getOverrides() {
  return await getJSON(meta(), "overrides", {});
}
export async function liveCatalog() {
  const ov = await getOverrides();
  const out = {};
  for (const [r, c] of Object.entries(CATALOG)) {
    const o = ov[r] || {};
    out[r] = { ...c, p: typeof o.p === "number" && o.p > 0 ? o.p : c.p, off: !!o.off };
  }
  return out;
}

// ---------- promos ----------
export async function getPromos() {
  return await getJSON(meta(), "promos", {});
}

// ---------- pricing (single source of truth: quote + checkout both use this) ----------
const vehicleOf = (car) => {
  const m = /G8([02])/i.exec(String(car || ""));
  return m ? "g8" + m[1] : null;
};
export class UserError extends Error {}

export async function priceCart({ items, ship, code, currency }) {
  const cur = currency === "USD" ? "USD" : "CAD";
  if (!Array.isArray(items) || !items.length || items.length > 20) throw new UserError("Your cart is empty.");
  if (!SHIPS[ship]) throw new UserError("Please choose a shipping method.");
  const [cat, rates] = [await liveCatalog(), await getRates()];
  const fx = rates.fx[cur];

  const groups = [];
  for (const it of items) {
    const qty = Math.max(1, Math.min(10, parseInt(it.qty, 10) || 1));
    const refs = Array.isArray(it.refs) ? it.refs.map(String) : [];
    const pack = String(it.pack || "");
    const veh = vehicleOf(it.car);
    if (!veh) throw new UserError("One of the items in your cart is for an unsupported car.");
    if (new Set(refs).size !== refs.length) throw new UserError("Your cart has a duplicate part. Please rebuild it.");
    let rate = 0;
    if (pack === "Single part") {
      if (refs.length !== 1) throw new UserError("Your cart has an invalid item. Please remove it and add it again.");
    } else if (PACKS[pack]) {
      const k = PACKS[pack];
      if (refs.length < k.min || refs.length > k.max) throw new UserError("Your " + pack + " doesn’t have the right number of parts.");
      rate = k.d;
    } else throw new UserError("Your cart has an unknown pack. Please remove it and add it again.");
    const lines = refs.map((r) => {
      const c = cat[r];
      if (!c) throw new UserError("A part in your cart (#" + r + ") is no longer sold.");
      if (c.off) throw new UserError("#" + r + " is temporarily unavailable. Please remove it from your cart.");
      if (!c.cars.includes(veh)) throw new UserError("#" + r + " doesn’t fit the car in your cart.");
      return { r, n: c.n, cat: c.cat, p: c.p };
    });
    const sub = lines.reduce((a, l) => a + l.p, 0);
    const d = Math.round(sub * rate); // same rounding as the site's cart
    const t = sub - d;
    groups.push({
      pack, car: String(it.car), qty, rate, lines, sub, d, t,
      total: Math.round(t * qty * fx * 100) / 100, // display currency
    });
  }
  const subtotal = Math.round(groups.reduce((a, g) => a + Math.round(g.total * 100), 0)) / 100;

  // promo
  let promo = null, discount = 0, freeShip = false;
  if (code) {
    const p = (await getPromos())[String(code).trim().toUpperCase()];
    const bad = () => new UserError("That promo code isn’t valid.");
    if (!p || !p.active) throw bad();
    const today = new Date().toISOString().slice(0, 10);
    if (p.start && today < p.start) throw new UserError("That promo code isn’t active yet.");
    if (p.end && today > p.end) throw new UserError("That promo code has expired.");
    if (p.max && (p.uses || 0) >= p.max) throw new UserError("That promo code has reached its usage limit.");
    let elig = 0;
    for (const g of groups) {
      if (g.rate && !p.combine) continue;
      for (const l of g.lines) if (!p.refs || !p.refs.length || p.refs.includes(l.r)) elig += l.p * (1 - g.rate) * g.qty;
    }
    if (elig <= 0) throw new UserError("That promo code doesn’t apply to the items in your cart.");
    if (p.min && elig < p.min) throw new UserError("That code needs an order of at least $" + p.min + " CAD.");
    if (p.type === "percent") discount = Math.round((elig * p.value) ) / 100;
    else if (p.type === "fixed") discount = Math.min(p.value, elig);
    else freeShip = true;
    discount = Math.round(discount * fx * 100) / 100;
    discount = Math.min(discount, subtotal);
    promo = { code: p.code, freeShip };
  }
  const shipping = freeShip ? 0 : Math.round(SHIPS[ship].u * rates.sfx[cur] * 100) / 100;
  const total = Math.round((subtotal - discount + shipping) * 100) / 100;
  return { currency: cur, groups, subtotal, discount, shipping, total, promo, fx };
}

// what the website's checkout page draws
export function quoteView(P) {
  return {
    currency: P.currency,
    groups: P.groups.map((g) => ({ pack: g.pack, car: g.car, lines: g.lines.map((l) => ({ label: l.n })), total: g.total, qty: g.qty })),
    subtotal: P.subtotal,
    discount: P.discount,
    shipping: P.shipping,
    total: P.total,
    promo: P.promo,
  };
}

// ---------- customer details ----------
const POST = { CA: /^[A-Za-z]\d[A-Za-z][ -]?\d[A-Za-z]\d$/, US: /^\d{5}(-\d{4})?$/ };
export function cleanCust(c) {
  c = c || {};
  const s = (v, n = 120) => String(v == null ? "" : v).trim().slice(0, n);
  const o = {
    first: s(c.first, 60), last: s(c.last, 60), email: s(c.email, 160).toLowerCase(), phone: s(c.phone, 30),
    line1: s(c.line1), line2: s(c.line2), city: s(c.city, 80), state: s(c.state, 40), zip: s(c.zip, 12).toUpperCase(),
    country: s(c.country, 2).toUpperCase(), notes: s(c.notes, 200),
  };
  if (!/^\S+@\S+\.\S+$/.test(o.email)) throw new UserError("Please enter a valid email address.");
  if (o.phone.replace(/\D/g, "").length < 7) throw new UserError("Please enter a valid phone number.");
  if (!o.first || !o.last) throw new UserError("Please enter your first and last name.");
  if (!o.line1 || !o.city || !o.state || !o.zip) throw new UserError("Please complete your delivery address.");
  if (!POST[o.country] || !POST[o.country].test(o.zip)) throw new UserError("Please enter a valid postal or ZIP code.");
  return o;
}

// ---------- orders ----------
export async function newOrderNumber() {
  for (let i = 0; i < 20; i++) {
    const n = "RLM-" + (100000 + randomInt(900000));
    if (!(await getJSON(orders(), n, null))) return n; // unused number (collisions are very unlikely)
  }
  throw new Error("Could not create an order number.");
}
export const saveOrder = (o) => orders().setJSON(o.order, o);
export const loadOrder = (n) => getJSON(orders(), n, null);
export function addEvent(o, message) {
  (o.events = o.events || []).push({ at: new Date().toISOString(), message });
}
export async function allOrders() {
  const { blobs } = await orders().list();
  const rows = await Promise.all(blobs.map((b) => getJSON(orders(), b.key, null)));
  return rows.filter((o) => o && o.order && !o.reserved).sort((a, b) => b.created - a.created);
}

// ---------- profit ----------
const n2 = (v) => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : 0);
// All money in CAD. Revenue uses what Stripe actually settled when known.
export function profit(o) {
  const f = o.fin || {};
  let rev = null;
  if (o.settle && o.settle.currency === "CAD") rev = o.settle.amount;
  else if (o.currency === "CAD") rev = o.amount;
  else if (o.fxToCad) rev = n2(o.amount * o.fxToCad);
  const fee = f.stripeFeeManual != null ? n2(f.stripeFeeManual) : o.settle && o.settle.currency === "CAD" ? o.settle.fee : 0;
  const supplier = n2(f.supplierCost), shipC = n2(f.shippingCost), other = n2(f.otherExpenses);
  if (rev == null) return { revenue: null, gross: null, net: null, fee, supplier, shipC, other };
  const gross = n2(rev - supplier - shipC);
  return { revenue: n2(rev), gross, net: n2(gross - fee - other), fee, supplier, shipC, other };
}

// ---------- emails (Resend) ----------
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const money = (n, c) => "$" + Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + " " + c;
const TPL = {
  received: (o) => ["We received your order " + o.order, "Thank you for your order!", "We’ve received your payment. We’ll confirm the parts with our manufacturer and email you as soon as your order moves forward. Availability is confirmed after payment; if a part can’t be supplied, you’ll be refunded in full."],
  confirmed: (o) => ["Your order " + o.order + " is confirmed", "Your order is confirmed", "Your parts are confirmed and have been ordered. We’ll start preparing your shipment next."],
  processing: (o) => ["Your order " + o.order + " is being prepared", "Your order is being prepared", "Your parts are being prepared for shipment."],
  shipped: (o) => ["Your order " + o.order + " has shipped", "Your order has shipped by air", "Good news, your parts are on the way." + (o.tracking ? " Use the tracking number below to follow your package." : "")],
  delivered: (o) => ["Your order " + o.order + " was delivered", "Your order has been delivered", "Your order shows as delivered. Thank you for choosing RLM CARBON!"],
  refunded: (o) => ["Your refund for order " + o.order, "Your refund is on its way", "We’ve issued a refund for your order. Depending on your bank it can take 5–10 business days to appear."],
};
export function emailHtml(o, key, origin) {
  const [subject, h, p] = TPL[key](o);
  const rows = (o.items || []).map((g) => "<li>" + esc(g.pack === "Single part" ? g.lines[0].n : g.pack + " (" + g.lines.length + " parts)") + (g.qty > 1 ? " × " + g.qty : "") + "</li>").join("");
  const trk = o.tracking
    ? "<p style='margin:16px 0'><b>" + esc(o.carrier || "Carrier") + "</b> tracking number: <b>" + esc(o.tracking) + "</b></p>"
    : "";
  const html =
    "<div style='background:#0b0b0b;padding:24px;font-family:Arial,Helvetica,sans-serif'><div style='max-width:560px;margin:auto;background:#141414;border:1px solid #2a2a2a;border-radius:10px;padding:28px;color:#eaeaea'>" +
    "<div style='letter-spacing:.2em;font-weight:700;color:#fff'>RLM CARBON</div><h2 style='color:#fff;margin:18px 0 8px'>" + esc(h) + "</h2>" +
    "<p style='line-height:1.55;color:#cfcfcf'>" + esc(p) + "</p>" + trk +
    "<p style='color:#9a9a9a;font-size:13px;margin:18px 0 6px'>Order " + esc(o.order) + "</p><ul style='padding-left:18px;line-height:1.6'>" + rows + "</ul>" +
    "<p style='border-top:1px solid #2a2a2a;padding-top:12px'>Total paid: <b>" + esc(money(o.amount, o.currency)) + "</b></p>" +
    "<p style='margin-top:20px'><a href='" + esc(origin) + "/?track=" + esc(o.order) + "' style='background:#fff;color:#000;text-decoration:none;padding:11px 18px;border-radius:6px;font-weight:700;display:inline-block'>TRACK MY ORDER</a></p>" +
    "<p style='color:#777;font-size:12px;margin-top:22px'>Questions? Just reply to this email.</p></div></div>";
  return { subject, html };
}
async function resend(to, subject, html) {
  const key = process.env.RESEND_API_KEY, from = process.env.MAIL_FROM;
  if (!key || !from) return { status: "blocked", error: "Email isn’t set up yet (RESEND_API_KEY / MAIL_FROM missing in Netlify)." };
  try {
    const r = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to: [to], subject, html, reply_to: process.env.REPLY_TO || undefined }),
    });
    if (!r.ok) return { status: "failed", error: (await r.text()).slice(0, 200) };
    return { status: "sent" };
  } catch (e) {
    return { status: "failed", error: String(e.message || e).slice(0, 200) };
  }
}
// sends a customer email and records the result on the order (caller saves the order)
export async function sendCustomerEmail(o, key, origin) {
  const { subject, html } = emailHtml(o, key, origin);
  const res = await resend(o.email, subject, html);
  (o.emails = o.emails || []).push({ template: key, status: res.status, error: res.error || "", at: new Date().toISOString() });
  return res;
}
export async function notifyOwner(o, origin) {
  const to = process.env.OWNER_EMAIL;
  let res;
  if (!to) res = { status: "blocked", error: "OWNER_EMAIL not set." };
  else {
    const lines = (o.items || []).map((g) => "<li>" + esc(g.pack === "Single part" ? "#" + g.lines[0].r + " " + g.lines[0].n : g.pack + ": " + g.lines.map((l) => "#" + l.r).join(", ")) + (g.qty > 1 ? " × " + g.qty : "") + "</li>").join("");
    const html = "<h2>New paid order " + esc(o.order) + "</h2><p>" + esc(o.name) + " · " + esc(o.email) + " · " + esc(o.phone) + "</p><p><b>" + esc(money(o.amount, o.currency)) + "</b></p><ul>" + lines + "</ul><p><a href='" + esc(origin) + "/admin.html'>Open admin</a></p>";
    res = await resend(to, "New paid order " + o.order + " (" + money(o.amount, o.currency) + ")", html);
  }
  (o.emails = o.emails || []).push({ template: "owner_new_order", status: res.status, error: res.error || "", at: new Date().toISOString() });
  return res;
}

export function carrierUrl(carrier, n) {
  if (!carrier || !n) return "";
  const t = encodeURIComponent(n);
  return ({
    DHL: "https://www.dhl.com/global-en/home/tracking.html?tracking-id=" + t,
    FedEx: "https://www.fedex.com/fedextrack/?trknbr=" + t,
    UPS: "https://www.ups.com/track?tracknum=" + t,
    USPS: "https://tools.usps.com/go/TrackConfirmAction?tLabels=" + t,
    "Canada Post": "https://www.canadapost-postescanada.ca/track-reperage/en#/search?searchFor=" + t,
    Purolator: "https://www.purolator.com/en/shipping/tracker?pin=" + t,
  })[carrier] || "";
}

// Webhook de-duplication without special database features:
// write a unique token, read it back, and only the writer whose token stuck proceeds.
export async function claimEvent(id) {
  const key = "evt/" + id;
  const seen = await getJSON(meta(), key, null);
  if (seen) return false; // already processed or being processed
  const token = randomUUID();
  await meta().setJSON(key, { token, at: new Date().toISOString() });
  const back = await getJSON(meta(), key, null);
  return !!back && back.token === token;
}
export const releaseEvent = (id) => meta().delete("evt/" + id);
