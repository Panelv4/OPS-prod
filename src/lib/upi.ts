/** UPI QR payment configuration. Server-side env is read lazily; helpers are isomorphic. */

export const UPI_PAID_PLANS = ["starter", "pro", "business", "founder"] as const;
export type UpiPaidPlan = (typeof UPI_PAID_PLANS)[number];

const VPA_RE = /^[a-z0-9._-]{2,64}@[a-z0-9]{2,32}$/i;

export interface UpiConfig {
  upiId: string;
  qrImage: string;
  /** INR per USD used to derive plan prices when no per-plan override is set. */
  perUsdInr: number;
  overrides: Partial<Record<UpiPaidPlan, number>>;
}

export function upiConfig(): UpiConfig | null {
  const upiId = process.env.UPI_ID?.trim();
  if (!upiId || !VPA_RE.test(upiId)) return null;
  const perUsdInr = Number(process.env.UPI_INR_PER_USD);
  const overrides: Partial<Record<UpiPaidPlan, number>> = {};
  for (const plan of UPI_PAID_PLANS) {
    const raw = Number(process.env[`UPI_INR_${plan.toUpperCase()}`]);
    if (Number.isFinite(raw) && raw > 0) overrides[plan] = Math.round(raw);
  }
  return {
    upiId: upiId.toLowerCase(),
    qrImage: "/upi-qr.png",
    perUsdInr: Number.isFinite(perUsdInr) && perUsdInr > 0 ? perUsdInr : 0,
    overrides,
  };
}

/**
 * Exact INR amount to pay for a plan, or null when it cannot be priced.
 * Priority: operational env override → explicit configured INR price
 * (platform_plans.inr_price / plans.json inrRupees — deliberate India pricing,
 * never USD-converted) → legacy conversion fallback only when no INR is configured.
 */
export function upiPriceInr(
  cfg: UpiConfig,
  plan: { id: string; usdCents: number; inrRupees?: number },
): number | null {
  const override = cfg.overrides[plan.id as UpiPaidPlan];
  if (override) return override;
  if (typeof plan.inrRupees === "number" && plan.inrRupees > 0)
    return Math.round(plan.inrRupees);
  const derived = Math.round((plan.usdCents / 100) * cfg.perUsdInr);
  return derived > 0 ? derived : null;
}

/** Static UPI deep link encoded in the published QR image. */
export function upiPaymentUri(cfg: UpiConfig): string {
  return `upi://pay?pa=${encodeURIComponent(cfg.upiId)}&cu=INR&tn=${encodeURIComponent("OpsPilot subscription")}`;
}

export function formatInr(amountInr: number): string {
  return new Intl.NumberFormat("en-IN", {
    style: "currency",
    currency: "INR",
    maximumFractionDigits: 0,
  }).format(amountInr);
}
