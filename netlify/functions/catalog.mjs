import { getOverrides, getRates, getSettings, json } from "../lib/core.mjs";

// Public: prices overrides, hidden products, currency rates and best sellers for the storefront.
export default async () => {
  const [ov, rates, s] = await Promise.all([getOverrides(), getRates(), getSettings()]);
  return json({ ov, fx: rates.fx, sfx: rates.sfx, best: s.best }, 200, { "Cache-Control": "public, max-age=15" });
};
