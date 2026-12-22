"use client";
import React, { createContext, useContext, useEffect, useState } from "react";
import { DEFAULT_PLANS, type PlanDefinition } from "@/lib/plans";
import type { LocalizedPricing, ResolvedPlanPrice } from "@/lib/pricing/types";

/**
 * Holds the server-resolved localized pricing for this visitor so every page
 * (home, register, billing, upgrades) shows the same currency and amount
 * without repeating geolocation or rate lookups during navigation.
 */
type PricingContextValue = {
  pricing: LocalizedPricing | null;
  loading: boolean;
  /** Resolved price for a plan, with a USD display fallback until loaded. */
  planPrice: (planId: string) => { display: string; displayWithCode: string; currency: string; source: string; amountMinor: number } | null;
};

const Context = createContext<PricingContextValue>({
  pricing: null,
  loading: true,
  planPrice: () => null,
});

export function PricingProvider({ children }: { children: React.ReactNode }) {
  const [pricing, setPricing] = useState<LocalizedPricing | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    fetch("/api/public/pricing", { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (active && d && Array.isArray(d.plans)) setPricing(d as LocalizedPricing);
      })
      .catch(() => undefined)
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, []);

  const planPrice = (planId: string) => {
    const resolved: ResolvedPlanPrice | undefined = pricing?.plans.find((p) => p.planId === planId);
    if (resolved)
      return {
        display: resolved.display,
        displayWithCode: resolved.displayWithCode,
        currency: resolved.currency,
        source: resolved.source,
        amountMinor: resolved.amountMinor,
      };
    const base: PlanDefinition | undefined = DEFAULT_PLANS.find((p) => p.id === planId);
    if (base)
      return {
        display: base.priceDisplay,
        displayWithCode: `${base.priceDisplay} USD`,
        currency: "USD",
        source: "usd-base",
        amountMinor: base.usdCents,
      };
    return null;
  };

  return (
    <Context.Provider value={{ pricing, loading, planPrice }}>
      {children}
    </Context.Provider>
  );
}

export function usePricing() {
  return useContext(Context);
}
