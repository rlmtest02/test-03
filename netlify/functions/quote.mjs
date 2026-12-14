import { UserError, body, fail, json, priceCart, quoteView } from "../lib/core.mjs";

// Public: what will the customer be charged? (the server decides, never the browser)
export default async (req) => {
  if (req.method !== "POST") return fail("POST only", 405);
  const b = await body(req);
  try {
    const P = await priceCart({ items: b.items, ship: b.ship, code: b.code, currency: b.currency });
    return json(quoteView(P));
  } catch (e) {
    if (e instanceof UserError) return fail(e.message);
    console.error("quote", e);
    return fail("Couldn’t calculate your total. Please try again.", 500);
  }
};
