/**
 * Centralized global pricing configuration.
 *
 * - USD base prices come from ../plans.json (single source of truth, admin-editable
 *   through the platform catalog in the database).
 * - India's deliberate INR prices also come from plans.json (inrRupees) and are
 *   never derived from USD conversion.
 * - Everything else derives from the USD base × live exchange rate, unless a
 *   country or regional override exists in the pricing_overrides table.
 *
 * No price is hardcoded in frontend components or scattered backend functions.
 */

export type RoundingMode = "nearest" | "charm9" | "ceil" | "none";
export interface RoundingRule {
  mode: RoundingMode;
  /** Major-unit step, e.g. 1 = whole units. Defaults to 1. */
  step?: number;
}

/** ISO 3166-1 alpha-2 → ISO 4217 currency code. Unknown countries fall back to USD. */
export const COUNTRY_CURRENCY: Record<string, string> = {
  IN: "INR", US: "USD", GB: "GBP", DE: "EUR", FR: "EUR", IE: "EUR", ES: "EUR",
  IT: "EUR", NL: "EUR", BE: "EUR", AT: "EUR", PT: "EUR", FI: "EUR", GR: "EUR",
  SK: "EUR", SI: "EUR", EE: "EUR", LV: "EUR", LT: "EUR", LU: "EUR", CY: "EUR",
  MT: "EUR", HR: "EUR", CZ: "CZK", HU: "HUF", PL: "PLN", RO: "RON", BG: "BGN",
  DK: "DKK", SE: "SEK", NO: "NOK", IS: "ISK", CH: "CHF", UA: "UAH", RU: "RUB",
  TR: "TRY", CA: "CAD", MX: "MXN", BR: "BRL", AR: "ARS", CL: "CLP", CO: "COP",
  PE: "PEN", UY: "UYU", EC: "USD", PA: "USD", CR: "CRC", GT: "GTQ", DO: "DOP",
  TT: "TTD", JM: "JMD", BB: "BBD", BS: "BSD", BZ: "BZD", GY: "GYD", SR: "SRD",
  AU: "AUD", NZ: "NZD", JP: "JPY", KR: "KRW", CN: "CNY", HK: "HKD", TW: "TWD",
  SG: "SGD", MY: "MYR", TH: "THB", ID: "IDR", PH: "PHP", VN: "VND", KH: "KHR",
  MM: "MMK", BN: "BND", MV: "MVR", PK: "PKR", BD: "BDT", LK: "LKR",
  NP: "NPR", AF: "AFN", MN: "MNT", KZ: "KZT", UZ: "UZS", GE: "GEL", AM: "AMD",
  AZ: "AZN", KG: "KGS", TJ: "TJS", TM: "TMT", IL: "ILS", SA: "SAR", AE: "AED",
  QA: "QAR", KW: "KWD", BH: "BHD", OM: "OMR", JO: "JOD", IQ: "IQD", LB: "LBP",
  EG: "EGP", MA: "MAD", TN: "TND", DZ: "DZD", LY: "LYD", NG: "NGN", GH: "GHS",
  KE: "KES", UG: "UGX", TZ: "TZS", ZA: "ZAR", RW: "RWF", ET: "ETB", SN: "XOF",
  CI: "XOF", CM: "XAF", CD: "CDF", ZM: "ZMW", ZW: "ZWG", BW: "BWP", MZ: "MZN",
  NA: "NAD", MU: "MUR", SZ: "SZL", LS: "LSL", AO: "AOA", MGA: "MGA",
  PG: "PGK", FJ: "FJD", SB: "SBD", VU: "VUV", NC: "XPF", PF: "XPF", WS: "WST",
  TO: "TOP", KI: "AUD",
};

/** Minor units (exponent) per currency for amount arithmetic. */
export const CURRENCY_MINOR_UNITS: Record<string, number> = {
  JPY: 0, KRW: 0, VND: 0, CLP: 0, ISK: 0, HUF: 2, TWD: 2, IDR: 2, VES: 2,
  BHD: 3, IQD: 3, JOD: 3, KWD: 3, LYD: 3, OMR: 3, TND: 3,
  BIF: 0, XAF: 0, XOF: 0, XPF: 0, KMF: 0, DJF: 0, GNF: 0, PYG: 0, RWF: 0,
  UGX: 0, VUV: 0, CLF: 4,
};

/** Currencies whose symbol is ambiguous without an ISO code (display code always). */
export function minorUnitsFor(currency: string): number {
  return CURRENCY_MINOR_UNITS[currency.toUpperCase()] ?? 2;
}

/**
 * Optional region groups for regional overrides (pricing_overrides scope_type='region').
 * A country may belong to several regions; the first configured region override wins
 * after any direct country override.
 */
export const COUNTRY_REGIONS: Record<string, string[]> = {
  // European Union / EEA members share one regional pricing decision point.
  DE: ["EU"], FR: ["EU"], IE: ["EU"], ES: ["EU"], IT: ["EU"], NL: ["EU"],
  BE: ["EU"], AT: ["EU"], PT: ["EU"], FI: ["EU"], GR: ["EU"], SK: ["EU"],
  SI: ["EU"], EE: ["EU"], LV: ["EU"], LT: ["EU"], LU: ["EU"], CY: ["EU"],
  MT: ["EU"], HR: ["EU"],
};

export const FALLBACK_CURRENCY = "USD";

export function normalizeCountry(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const code = raw.trim().toUpperCase();
  return /^[A-Z]{2}$/.test(code) ? code : null;
}

export function currencyForCountry(country: string | null): string {
  if (!country) return FALLBACK_CURRENCY;
  return COUNTRY_CURRENCY[country.toUpperCase()] ?? FALLBACK_CURRENCY;
}

/** Default rounding for converted prices; admin overrides live in platform_settings.rounding_rules. */
export const DEFAULT_ROUNDING: RoundingRule = { mode: "nearest", step: 1 };

export function roundingFor(currency: string, rules?: Record<string, RoundingRule> | null): RoundingRule {
  const rule = rules?.[currency.toUpperCase()];
  if (rule && ["nearest", "charm9", "ceil", "none"].includes(rule.mode)) return rule;
  return DEFAULT_ROUNDING;
}
