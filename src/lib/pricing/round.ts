import { minorUnitsFor, type RoundingRule } from "./config";

/**
 * Rounds a converted price (in minor units) according to the configured rule.
 *
 * - nearest: round half-up to the nearest step (default step = 1 major unit)
 * - charm9:  round up to the next step, then snap to the price ending in 9
 *            (psychological pricing: €67.94 → €69, ¥3588 → ¥3589)
 * - ceil:    round up to the next step
 * - none:    keep exact precision
 *
 * Configured prices (USD base, INR, overrides) are stored exact and are NOT
 * rounded — rounding only shapes exchange-rate-derived display/transaction
 * amounts. The rounded result becomes the exact transaction amount (minor
 * units) so checkout and display can never disagree.
 */
export function roundConverted(amountMinor: number, currency: string, rule: RoundingRule): number {
  if (!Number.isFinite(amountMinor) || amountMinor <= 0) return Math.max(0, Math.round(amountMinor || 0));
  const minor = minorUnitsFor(currency);
  const stepMinor = Math.max(1, Math.round((rule.step ?? 1) * 10 ** minor));
  switch (rule.mode) {
    case "none":
      return Math.round(amountMinor);
    case "ceil":
      return Math.ceil(amountMinor / stepMinor) * stepMinor;
    case "charm9": {
      // Psychological "ends in 9" pricing, aligned to the configured step:
      // round UP to the next step boundary in major units, then snap to the
      // next price ending in 9 — €67.94 → €68 → €69 (spec example),
      // €99.99 → €100 → €99 (round numbers charm DOWN), ¥3588 → ¥3589.
      let v = Math.ceil(amountMinor / stepMinor) * stepMinor;
      const major = Math.pow(10, minor);
      const majorV = v / major;
      if (majorV % 10 === 9) {
        // already charming
      } else if (majorV % 10 === 0) {
        v = v - major; // 100 → 99, 40 → 39
      } else {
        v = (Math.floor(majorV / 10) * 10 + 9) * major; // 68 → 69, 36 → 39
      }
      return Math.max(0, Math.round(v));
    }
    case "nearest":
    default: {
      return Math.floor((amountMinor + stepMinor / 2) / stepMinor) * stepMinor;
    }
  }
}
