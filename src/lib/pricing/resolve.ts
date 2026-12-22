import type { PlanDefinition } from "@/lib/plans";
import {
  COUNTRY_REGIONS,
  currencyForCountry,
  minorUnitsFor,
  roundingFor,
  type RoundingRule,
} from "./config";
import { roundConverted } from "./round";
import { rateFor } from "./exchange-rates";
import type {
  LocalizedPricing,
  PriceSource,
  PricingOverrideRow,
  RateSnapshot,
  ResolvedPlanPrice,
} from "./types";

export type { LocalizedPricing, PriceSource, PricingOverrideRow, ResolvedPlanPrice } from "./types";

const LOCALE_BY_CURRENCY: Record<string, string> = {
  INR: "en-IN", USD: "en-US", GBP: "en-GB", EUR: "de-DE", CAD: "en-CA",
  AUD: "en-AU", JPY: "ja-JP", SGD: "en-SG", NZD: "en-NZ", CHF: "de-CH",
  SEK: "sv-SE", NOK: "nb-NO", DKK: "da-DK", PLN: "pl-PL", CZK: "cs-CZ",
  TRY: "tr-TR", BRL: "pt-BR", MXN: "es-MX", ZAR: "en-ZA", KRW: "ko-KR",
  CNY: "zh-CN", HKD: "zh-HK", TWD: "zh-TW", IDR: "id-ID", THB: "th-TH",
  MYR: "ms-MY", PHP: "fil-PH", VND: "vi-VN", AED: "ar-AE", SAR: "ar-SA",
  ILS: "he-IL", RUB: "ru-RU", UAH: "uk-UA",
};

export function formatMoney(amountMinor: number, currency: string): { display: string; displayWithCode: string } {
  const code = currency.toUpperCase();
  const minor = minorUnitsFor(code);
  const value = amountMinor / 10 ** minor;
  const whole = amountMinor % 10 ** minor === 0;
  let display: string;
  try {
    display = new Intl.NumberFormat(LOCALE_BY_CURRENCY[code] ?? "en-US", {
      style: "currency",
      currency: code,
      minimumFractionDigits: whole ? 0 : minor,
      maximumFractionDigits: whole ? 0 : minor,
    }).format(value);
  } catch {
    display = `${code} ${value}`;
  }
  return { display, displayWithCode: `${display} ${code}` };
}

export interface ResolveContext {
  country: string | null;
  overrides: PricingOverrideRow[];
  rates: RateSnapshot | null;
  roundingRules?: Record<string, RoundingRule> | null;
  pricingVersion: number;
}

function findOverride(ctx: ResolveContext, type: "country" | "region", scope: string, planId: string) {
  return ctx.overrides.find(
    (o) => o.active && o.scopeType === type && o.scopeValue === scope && o.planId === planId,
  );
}

/**
 * Priority: country override → regional override → explicit INR config (India)
 * → USD base × current rate (rounded per currency rule) → USD fallback.
 */
export function resolvePlanPrice(plan: PlanDefinition, ctx: ResolveContext): ResolvedPlanPrice {
  const country = ctx.country;
  const currency = country ? currencyForCountry(country) : "USD";
  let amountMinor = 0;
  let amountCurrency = currency;
  let source: PriceSource = "usd-base";
  let rate: number | null = null;
  let exact = true;

  const countryOverride = country ? findOverride(ctx, "country", country, plan.id) : undefined;
  const regionOverride = country
    ? (COUNTRY_REGIONS[country] ?? []).map((r) => findOverride(ctx, "region", r, plan.id)).find(Boolean)
    : undefined;

  if (countryOverride) {
    amountMinor = countryOverride.amountMinor;
    amountCurrency = countryOverride.currency;
    source = "country-override";
  } else if (regionOverride) {
    amountMinor = regionOverride.amountMinor;
    amountCurrency = regionOverride.currency;
    source = "region-override";
  } else if (amountCurrency === "INR") {
    // India: deliberate, independently configured INR price — never converted.
    amountMinor = plan.inrRupees * 100;
    source = "inr-configured";
  } else if (amountCurrency === "USD") {
    amountMinor = plan.usdCents;
    source = "usd-base";
  } else if (plan.usdCents === 0) {
    // Free is free in every currency; no rate needed.
    amountMinor = 0;
    source = "usd-base";
  } else {
    const r = ctx.rates ? rateFor(ctx.rates, amountCurrency) : null;
    if (r) {
      rate = r;
      const exactMinor = (plan.usdCents / 100) * r * 10 ** minorUnitsFor(amountCurrency);
      const rule = roundingFor(amountCurrency, ctx.roundingRules);
      amountMinor = roundConverted(exactMinor, amountCurrency, rule);
      source = "converted";
      exact = false;
    } else {
      // Conversion unavailable → USD fallback (clearly the base currency).
      amountMinor = plan.usdCents;
      amountCurrency = "USD";
      source = "usd-base";
    }
  }

  const { display, displayWithCode } = formatMoney(amountMinor, amountCurrency);
  return {
    planId: plan.id,
    name: plan.name,
    tagline: plan.tagline,
    features: plan.features,
    highlighted: plan.highlighted,
    period: plan.period,
    currency: amountCurrency,
    amountMinor,
    display,
    displayWithCode,
    source,
    exact,
    usdCents: plan.usdCents,
    rate,
    limits: {
      maxUsers: plan.maxUsers,
      maxClients: plan.maxClients,
      maxActiveProjects: plan.maxActiveProjects,
      maxWorkflows: plan.maxWorkflows,
      aiOpsPerMonth: plan.aiOpsPerMonth,
      automationExecsPerMonth: plan.automationExecsPerMonth,
      storageBytes: plan.storageLimit,
    },
  };
}

export function buildLocalizedPricing(
  catalog: PlanDefinition[],
  ctx: ResolveContext,
): LocalizedPricing {
  const currency = ctx.country ? currencyForCountry(ctx.country) : "USD";
  return {
    country: ctx.country,
    currency,
    checkoutCurrency: currency === "INR" ? "INR" : "USD",
    pricingVersion: ctx.pricingVersion,
    rate: ctx.rates
      ? {
          provider: ctx.rates.provider,
          source: ctx.rates.source,
          fetchedAt: ctx.rates.fetchedAt.toISOString(),
          stale: ctx.rates.stale,
          ageHours: ctx.rates.ageHours,
        }
      : null,
    plans: catalog.filter((p) => p.active).map((p) => resolvePlanPrice(p, ctx)),
  };
}
