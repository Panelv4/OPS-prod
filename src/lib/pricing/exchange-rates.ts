import { db } from "@/db";
import { exchangeRates } from "@/db/schema";

/**
 * Server-side USD→currency exchange-rate service.
 *
 * - Rates are fetched server-side only; browser-supplied rates are never trusted.
 * - Snapshot persisted in exchange_rates (rate, timestamp, source) and mirrored
 *   in process memory so customer page requests never fetch per-request.
 * - Provider chain with graceful fallback: live providers → last stored snapshot
 *   → built-in dated fallback. The response always reports freshness.
 */

import type { RateSnapshot } from "./types";
export type { RateSnapshot } from "./types";

export interface RateProvider {
  id: string;
  fetchRates: () => Promise<Record<string, number>>;
}

export function rateTtlMs(): number {
  const hours = Number(process.env.EXCHANGE_RATE_TTL_HOURS);
  const safe = Number.isFinite(hours) && hours >= 1 && hours <= 168 ? hours : 24;
  return safe * 3600_000;
}

async function timedJson(url: string, timeoutMs = 4000): Promise<any> {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`rate provider HTTP ${res.status}`);
  return res.json();
}

/** Reputable keyless providers, tried in order. */
export const LIVE_PROVIDERS: RateProvider[] = [
  {
    id: "er-api.com",
    fetchRates: async () => {
      const json = await timedJson("https://open.er-api.com/v6/latest/USD");
      if (json?.result !== "success" || !json.rates) throw new Error("er-api response invalid");
      return json.rates as Record<string, number>;
    },
  },
  {
    id: "frankfurter.app (ECB)",
    fetchRates: async () => {
      const json = await timedJson("https://api.frankfurter.app/latest?from=USD");
      if (!json?.rates) throw new Error("frankfurter response invalid");
      return json.rates as Record<string, number>;
    },
  },
];

/**
 * Built-in last-resort snapshot used only when every live provider and the
 * stored snapshot are unavailable. Clearly labelled so reports can flag it.
 */
export const BUILTIN_FALLBACK_RATES: Record<string, number> = {
  EUR: 0.92, GBP: 0.79, CAD: 1.36, AUD: 1.54, JPY: 150.5, SGD: 1.34, CHF: 0.88,
  CNY: 7.2, HKD: 7.8, KRW: 1350, INR: 84.5, AED: 3.67, SAR: 3.75, QAR: 3.64,
  SEK: 10.6, NOK: 11.1, DKK: 6.9, PLN: 4.05, CZK: 23.2, HUF: 365, RON: 4.58,
  BRL: 5.6, MXN: 17.2, ZAR: 18.3, TRY: 34.3, NGN: 1600, KES: 129, GHS: 15.9,
  PKR: 278, BDT: 122, LKR: 300, THB: 34.5, MYR: 4.45, IDR: 15900, PHP: 58.5,
  VND: 25400, TWD: 32.5, NZD: 1.68, ILS: 3.7, EGP: 48.5, UAH: 41.5, RUB: 92,
  ARS: 1050, CLP: 950, COP: 4100, PEN: 3.75, UYU: 41.5, CRC: 510, GTQ: 7.7,
  JMD: 157, TTD: 6.8, BBD: 2, BSD: 1, BZD: 2.01, GYD: 209, SRD: 34,
  ISK: 137, UGX: 3650, TZS: 2700, RWF: 1350, ETB: 128, XOF: 605, XAF: 605,
  XPF: 110, CDF: 2850, ZMW: 27, ZWG: 26, BWP: 13.7, MZN: 63.9, NAD: 18.3,
  MUR: 46.5, SZL: 18.3, LSL: 18.3, AOA: 915, MGA: 4550, PGK: 3.95, FJD: 2.25,
  SBD: 8.4, VUV: 119, WS: 2.75, TOP: 2.35, AFN: 70, MNT: 3450, KZT: 520,
  UZS: 12700, GEL: 2.7, AMD: 385, AZN: 1.7, KGS: 86, TJS: 10.9, TMT: 3.5,
  BGN: 1.8, BIF: 2870, KMF: 455, DJF: 178, GNF: 8600,
  PYG: 7800, KWD: 0.307, BHD: 0.376, OMR: 0.385,
  JOD: 0.709, IQD: 1310, LYD: 4.85, TND: 3.12, LBP: 89500, MAD: 10.0, DZD: 134,
};

interface MemoryCache {
  at: number;
  snapshot: RateSnapshot;
}
let memory: MemoryCache | null = null;

export function invalidateRateCache() {
  memory = null;
}

function isFresh(fetchedAt: Date, now = new Date()): boolean {
  return now.getTime() - fetchedAt.getTime() < rateTtlMs();
}

async function readStored(): Promise<RateSnapshot | null> {
  try {
    const rows = await db.select().from(exchangeRates);
    if (!rows.length) return null;
    const rates: Record<string, number> = {};
    let fetchedAt = new Date(rows[0].fetchedAt);
    let source = rows[0].source;
    for (const row of rows) {
      rates[row.currency] = Number(row.rate);
      if (new Date(row.fetchedAt) > fetchedAt) {
        fetchedAt = new Date(row.fetchedAt);
        source = row.source;
      }
    }
    const fresh = isFresh(fetchedAt);
    return {
      rates,
      fetchedAt,
      source,
      provider: source,
      stale: !fresh,
      ageHours: Math.round((Date.now() - fetchedAt.getTime()) / 360000) / 10,
    };
  } catch {
    return null;
  }
}

async function storeRates(rates: Record<string, number>, source: string) {
  const wanted = Object.keys(rates).filter((c) => /^[A-Z]{3}$/.test(c) && rates[c] > 0);
  if (!wanted.length) return;
  const fetchedAt = new Date();
  try {
    for (const currency of wanted) {
      await db
        .insert(exchangeRates)
        .values({ currency, rate: String(rates[currency]), fetchedAt, source })
        .onConflictDoUpdate({
          target: exchangeRates.currency,
          set: { rate: String(rates[currency]), fetchedAt, source },
        });
    }
  } catch {
    // Persistence is best-effort; in-memory snapshot still serves this process.
  }
}

export interface LoadRatesOptions {
  forceRefresh?: boolean;
  /** Test seam: substitute provider chain (live network unavailable in CI). */
  providers?: RateProvider[];
}

export async function loadExchangeRates(options: LoadRatesOptions = {}): Promise<RateSnapshot> {
  const now = Date.now();
  if (!options.forceRefresh && memory && now - memory.at < Math.min(rateTtlMs(), 300_000)) {
    return memory.snapshot;
  }
  const stored = await readStored();
  if (!options.forceRefresh && stored && !stored.stale) {
    memory = { at: now, snapshot: stored };
    return stored;
  }
  const providers = options.providers ?? selectProviders();
  for (const provider of providers) {
    try {
      const rates = await provider.fetchRates();
      if (!rates || !Object.keys(rates).length) continue;
      const snapshot: RateSnapshot = {
        rates,
        fetchedAt: new Date(),
        source: provider.id,
        provider: provider.id,
        stale: false,
        ageHours: 0,
      };
      memory = { at: Date.now(), snapshot };
      if (!options.providers) await storeRates(rates, provider.id);
      return snapshot;
    } catch {
      // try next provider
    }
  }
  if (stored) {
    memory = { at: now, snapshot: stored };
    return stored;
  }
  const snapshot: RateSnapshot = {
    rates: BUILTIN_FALLBACK_RATES,
    fetchedAt: new Date(0),
    source: "builtin-fallback",
    provider: "builtin-fallback",
    stale: true,
    ageHours: null,
  };
  memory = { at: now, snapshot };
  return snapshot;
}

function selectProviders(): RateProvider[] {
  const only = process.env.EXCHANGE_RATE_PROVIDER?.trim();
  if (only === "builtin") return [];
  if (only === "er-api") return LIVE_PROVIDERS.slice(0, 1);
  if (only === "frankfurter") return LIVE_PROVIDERS.slice(1);
  return LIVE_PROVIDERS;
}

/** USD→currency rate for a currency, or null when unknown (caller falls back to USD). */
export function rateFor(snapshot: RateSnapshot, currency: string): number | null {
  const value = snapshot.rates[currency.toUpperCase()];
  return typeof value === "number" && value > 0 ? value : null;
}
