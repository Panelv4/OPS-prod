/** Isomorphic pricing types — safe for client bundles (no server imports). */

export type PriceSource =
  | "country-override"
  | "region-override"
  | "inr-configured"
  | "converted"
  | "usd-base";

export interface PricingOverrideRow {
  scopeType: "country" | "region";
  scopeValue: string;
  planId: string;
  currency: string;
  amountMinor: number;
  active: boolean;
}

export interface ResolvedPlanPrice {
  planId: string;
  name: string;
  tagline: string;
  features: string[];
  highlighted: boolean;
  period: string;
  currency: string;
  amountMinor: number;
  display: string;
  displayWithCode: string;
  source: PriceSource;
  /** True when the amount is an exact configured price (not exchange-rate rounded). */
  exact: boolean;
  /** USD base reference (source of truth for international pricing). */
  usdCents: number;
  /** Exchange rate used for this amount, when conversion applied. */
  rate: number | null;
  limits: {
    maxUsers: number;
    maxClients: number;
    maxActiveProjects: number;
    maxWorkflows: number;
    aiOpsPerMonth: number;
    automationExecsPerMonth: number;
    storageBytes: number;
  };
}

export interface RateInfo {
  provider: string;
  source: string;
  fetchedAt: string;
  stale: boolean;
  ageHours: number | null;
}

export interface LocalizedPricing {
  country: string | null;
  currency: string;
  /** Currency checkout actually charges: INR via UPI for India, USD otherwise. */
  checkoutCurrency: string;
  pricingVersion: number;
  rate: RateInfo | null;
  plans: ResolvedPlanPrice[];
}

export interface RateSnapshot {
  /** USD → currency units (e.g. EUR: 0.92 means $1 = €0.92). */
  rates: Record<string, number>;
  fetchedAt: Date;
  source: string;
  provider: string;
  /** True when older than the configured TTL or served from fallback. */
  stale: boolean;
  ageHours: number | null;
}
