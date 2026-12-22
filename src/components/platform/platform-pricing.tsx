"use client";
import React, { useCallback, useState } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import { Card, Empty, ErrorBox, Field, Loading, Submit } from "./platform-ui";
import type { Api, Notify } from "./platform-account";
import { minorUnitsFor, type RoundingMode } from "@/lib/pricing/config";

type PricingOverview = {
  plans: Array<{
    id: string;
    name: string;
    active: boolean;
    usdCents: number;
    inrRupees: number;
    durationDays: number;
    limits: Record<string, number>;
  }>;
  overrides: Array<{
    id: number;
    scopeType: "country" | "region";
    scopeValue: string;
    planId: string;
    currency: string;
    amountMinor: number;
    active: boolean;
  }>;
  rates: Array<{ currency: string; rate: number; fetchedAt: string; source: string }>;
  roundingRules: Record<string, { mode: RoundingMode; step?: number }>;
  pricingVersion: number;
  fallback: { source: string; currencies: number };
  countries: Record<string, string>;
};

const ROUNDING_MODES: Array<{ value: RoundingMode; label: string }> = [
  { value: "nearest", label: "Nearest whole unit" },
  { value: "charm9", label: "Psychological (…9)" },
  { value: "ceil", label: "Round up" },
  { value: "none", label: "No rounding (exact)" },
];

const WATCH_CURRENCIES = ["EUR", "GBP", "CAD", "AUD", "JPY", "SGD", "CHF", "CNY", "INR", "AED"];

export function PlatformPricing({ api, notify }: { api: Api; notify: Notify }) {
  const [data, setData] = useState<PricingOverview | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reason, setReason] = useState("");
  const [rules, setRules] = useState<Record<string, RoundingMode>>({});
  const [override, setOverride] = useState({
    scopeType: "country" as "country" | "region",
    scopeValue: "",
    planId: "starter",
    currency: "EUR",
    amount: "",
  });

  const [rateMeta, setRateMeta] = useState<{ stale: boolean; latest: string | null }>({
    stale: true,
    latest: null,
  });
  const load = useCallback(async () => {
    try {
      const d = await api<PricingOverview>("/api/platform/pricing");
      // State updates happen after the await so the effect body stays sync-free.
      setError("");
      setData(d);
      const initial: Record<string, RoundingMode> = {};
      for (const c of WATCH_CURRENCIES) initial[c] = d.roundingRules[c]?.mode ?? "nearest";
      setRules(initial);
      const latest = d.rates.length ? d.rates.map((r) => r.fetchedAt).sort().pop()! : null;
      setRateMeta({
        stale: !latest || Date.now() - new Date(latest).getTime() > 26 * 3600_000,
        latest,
      });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load pricing configuration.");
    }
  }, [api]);
  React.useEffect(() => {
    // Deferred past the synchronous effect body (react-hooks/set-state-in-effect).
    queueMicrotask(() => {
      void load();
    });
  }, [load]);

  const saveRounding = async () => {
    if (!reason.trim() || reason.trim().length < 8) {
      notify("Provide a reason of at least 8 characters.", true);
      return;
    }
    setBusy(true);
    try {
      const roundingRules: Record<string, { mode: RoundingMode }> = {};
      for (const [currency, mode] of Object.entries(rules)) roundingRules[currency] = { mode };
      await api("/api/platform/settings", {
        method: "PATCH",
        body: JSON.stringify({ roundingRules, reason }),
      });
      notify("Rounding rules saved. Converted prices recalculate on the next request.");
      setReason("");
      await load();
    } catch (e) {
      notify(e instanceof Error ? e.message : "Save failed.", true);
    } finally {
      setBusy(false);
    }
  };

  const refreshRates = async () => {
    setBusy(true);
    try {
      const r = await api<{ provider: string; currencies: number; fetchedAt: string }>("/api/platform/pricing/rates", {
        method: "POST",
        body: "{}",
      });
      notify(`Exchange rates refreshed from ${r.provider} (${r.currencies} currencies).`);
      await load();
    } catch (e) {
      notify(e instanceof Error ? e.message : "Rate refresh failed.", true);
    } finally {
      setBusy(false);
    }
  };

  const addOverride = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reason.trim() || reason.trim().length < 8) {
      notify("Provide a reason of at least 8 characters.", true);
      return;
    }
    setBusy(true);
    try {
      const minor = Math.round(Number(override.amount) * 10 ** minorUnitsFor(override.currency));
      if (!Number.isFinite(minor) || minor < 0 || !override.amount) throw new Error("Enter a valid amount.");
      await api("/api/platform/pricing/overrides", {
        method: "POST",
        body: JSON.stringify({ ...override, amountMinor: minor, active: true, reason }),
      });
      notify("Regional pricing override saved.");
      setOverride({ ...override, amount: "" });
      await load();
    } catch (e2) {
      notify(e2 instanceof Error ? e2.message : "Override failed.", true);
    } finally {
      setBusy(false);
    }
  };

  const removeOverride = async (id: number) => {
    const r = window.prompt("Reason to remove this override (at least 8 characters):");
    if (!r) return;
    setBusy(true);
    try {
      await api(`/api/platform/pricing/overrides/${id}`, { method: "DELETE", body: JSON.stringify({ reason: r }) });
      notify("Override removed.");
      await load();
    } catch (e) {
      notify(e instanceof Error ? e.message : "Remove failed.", true);
    } finally {
      setBusy(false);
    }
  };

  if (error) return <ErrorBox message={error} retry={load} />;
  if (!data) return <Loading />;

  const stale = rateMeta.stale;
  const latest = rateMeta.latest;

  return (
    <div className="space-y-5">
      <Card
        title="Global pricing"
        description={`USD is the base currency; India is billed in INR. Pricing version v${data.pricingVersion}. Existing agreements keep their locked price and currency.`}
      >
        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-4">
          {data.plans
            .filter((p) => p.id !== "custom")
            .map((p) => (
              <div key={p.id} className="rounded-xl border border-slate-200 p-3 dark:border-slate-700">
                <p className="text-sm font-semibold">{p.name}</p>
                <p className="mt-1 text-xl font-semibold">
                  ${(p.usdCents / 100).toFixed(0)}
                  <span className="text-xs font-normal text-slate-500"> USD/mo</span>
                </p>
                <p className="text-sm text-slate-600 dark:text-slate-400">
                  ₹{p.inrRupees.toLocaleString("en-IN")}
                  <span className="text-xs text-slate-500"> INR/mo (configured)</span>
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  {p.limits.maxUsers} users · {p.limits.maxClients} clients · {p.limits.maxActiveProjects} projects ·{" "}
                  {p.limits.aiOpsPerMonth} AI ops · {p.limits.automationExecsPerMonth} automations
                </p>
              </div>
            ))}
        </div>
      </Card>

      <Card
        title="Exchange rates"
        description={`Server-fetched USD rates, cached and stored with timestamp and source. Fallback: ${data.fallback.source} (${data.fallback.currencies} currencies).`}
        action={
          <button className="op-btn-secondary" onClick={refreshRates} disabled={busy}>
            <RefreshCw className={`h-4 w-4 ${busy ? "animate-spin" : ""}`} /> Refresh now
          </button>
        }
      >
        <p className="mb-3 text-xs">
          {latest ? (
            <>
              Latest snapshot: {new Date(latest).toLocaleString()}{" "}
              <span className={stale ? "text-amber-600" : "text-emerald-600"}>{stale ? "· stale (>26h)" : "· fresh"}</span>
            </>
          ) : (
            <span className="text-amber-600">No snapshot stored yet; fallback rates apply until the first successful refresh.</span>
          )}
        </p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-5">
          {data.rates
            .slice()
            .sort((a, b) => a.currency.localeCompare(b.currency))
            .slice(0, 30)
            .map((r) => (
              <div key={r.currency} className="rounded border border-slate-200 px-2 py-1 text-xs dark:border-slate-700">
                <span className="font-medium">{r.currency}</span> {r.rate.toFixed(4)}
              </div>
            ))}
          {data.rates.length > 30 && (
            <span className="px-2 py-1 text-xs text-slate-500">+{data.rates.length - 30} more…</span>
          )}
          {!data.rates.length && <Empty title="No stored rates" description="Use Refresh now to fetch a snapshot." />}
        </div>
      </Card>

      <Card
        title="Currency rounding"
        description="Psychological rounding applies to exchange-rate-converted prices only. Configured USD/INR prices stay exact."
      >
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          {WATCH_CURRENCIES.map((c) => (
            <Field key={c} label={c}>
              <select
                className="op-input"
                value={rules[c] ?? "nearest"}
                onChange={(e) => setRules({ ...rules, [c]: e.target.value as RoundingMode })}
              >
                {ROUNDING_MODES.map((m) => (
                  <option key={m.value} value={m.value}>
                    {m.label}
                  </option>
                ))}
              </select>
            </Field>
          ))}
        </div>
        <form
          className="mt-3 flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void saveRounding();
          }}
        >
          <Field label="Reason (required)">
            <input
              className="op-input"
              minLength={8}
              maxLength={500}
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              required
            />
          </Field>
          <Submit busy={busy}>Save rounding rules</Submit>
        </form>
      </Card>

      <Card
        title="Regional pricing overrides"
        description="Country and regional overrides beat exchange-rate conversion. India's INR prices are configured on each plan above."
      >
        {data.overrides.length ? (
          <div className="mb-4 space-y-2">
            {data.overrides.map((o) => (
              <div
                key={o.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded border border-slate-200 px-3 py-2 text-sm dark:border-slate-700"
              >
                <span>
                  <span className="uppercase text-slate-500">{o.scopeType}</span> {o.scopeValue} · {o.planId} ·{" "}
                  <strong>
                    {(o.amountMinor / 10 ** minorUnitsFor(o.currency)).toLocaleString()} {o.currency}
                  </strong>{" "}
                  {!o.active && <span className="text-xs text-amber-600">(inactive)</span>}
                </span>
                <button className="op-btn-secondary" onClick={() => removeOverride(o.id)} disabled={busy}>
                  <Trash2 className="h-4 w-4" /> Remove
                </button>
              </div>
            ))}
          </div>
        ) : (
          <Empty title="No overrides" description="Converted exchange-rate prices apply to every non-India country." />
        )}
        <form onSubmit={addOverride} className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
          <Field label="Scope">
            <select
              className="op-input"
              value={override.scopeType}
              onChange={(e) => setOverride({ ...override, scopeType: e.target.value as "country" | "region" })}
            >
              <option value="country">Country</option>
              <option value="region">Region</option>
            </select>
          </Field>
          <Field label={override.scopeType === "country" ? "ISO country (e.g. DE)" : "Region (e.g. EU)"}>
            <input
              className="op-input uppercase"
              maxLength={16}
              value={override.scopeValue}
              onChange={(e) => setOverride({ ...override, scopeValue: e.target.value.toUpperCase() })}
              required
            />
          </Field>
          <Field label="Plan">
            <select
              className="op-input"
              value={override.planId}
              onChange={(e) => setOverride({ ...override, planId: e.target.value })}
            >
              <option value="community">Free</option>
              <option value="starter">Starter</option>
              <option value="pro">Growth</option>
              <option value="business">Scale</option>
            </select>
          </Field>
          <Field label="Currency">
            <input
              className="op-input uppercase"
              maxLength={3}
              value={override.currency}
              onChange={(e) => setOverride({ ...override, currency: e.target.value.toUpperCase() })}
              required
            />
          </Field>
          <Field label="Amount (major units)">
            <input
              className="op-input"
              type="number"
              min="0"
              step="0.01"
              value={override.amount}
              onChange={(e) => setOverride({ ...override, amount: e.target.value })}
              required
            />
          </Field>
          <div className="sm:col-span-2 lg:col-span-5">
            <Submit busy={busy}>
              Add / update override
            </Submit>
          </div>
        </form>
      </Card>
    </div>
  );
}
