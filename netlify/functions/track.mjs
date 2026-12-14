import { SHIPS, body, carrierUrl, fail, json, loadOrder, stepOf } from "../lib/core.mjs";

// Public: customer order lookup (needs order number + matching email).
export default async (req) => {
  if (req.method !== "POST") return fail("POST only", 405);
  const b = await body(req);
  const id = String(b.order || "").trim().toUpperCase(), em = String(b.email || "").trim().toLowerCase();
  const NF = "We couldn’t find that order. Check the order number and email.";
  if (!/^RLM-\d{6}$/.test(id)) return fail(NF, 404);
  const o = await loadOrder(id);
  if (!o || o.reserved || o.email !== em || o.paymentStatus === "pending" || o.paymentStatus === "expired") return fail(NF, 404);
  const step = stepOf(o);
  const out = {
    order: o.order, step,
    statusLabel: o.status === "cancelled" ? "Cancelled" : o.status === "refunded" ? "Refunded" : undefined,
    method: o.method, days: o.days, placed: o.paidAt || o.created,
    items: o.items.map((g) => (g.pack === "Single part" ? g.lines[0].n : g.pack + ": " + g.lines.map((l) => l.n).join(", ")) + (g.qty > 1 ? " × " + g.qty : "")),
    events: [],
  };
  if (step >= 3 && o.tracking) {
    out.carrier = o.carrier || ""; out.tracking = o.tracking;
    const u = carrierUrl(o.carrier, o.tracking); if (u) out.url = u;
  }
  return json(out);
};
