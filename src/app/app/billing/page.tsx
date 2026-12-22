"use client";
import { useLoadEffect } from "@/components/providers/useLoadEffect";

import React, { useCallback, useEffect, useState } from "react";
import Image from "next/image";
import Link from "next/link";
import { Check, Copy } from "lucide-react";
import { useWorkspace } from "@/components/providers/WorkspaceProvider";
import {
  formatBytes,
  Modal,
  PageHeader,
  StatCard,
} from "@/components/ui/primitives";
import type { PlanDefinition } from "@/lib/permissions";
import { formatInr } from "@/lib/upi";
import { usePricing } from "@/components/providers/PricingProvider";

interface BillingPayload {
  currentPlan: string;
  billingStatus: string;
  subscriptionStatus: string;
  manualOverride: boolean;
  paidThrough: string | null;
  trialEndsAt: string | null;
  agreement: {
    billingCurrency: string | null;
    billingCountry: string | null;
    agreedPriceMinor: number | null;
    exchangeRateUsed: number | null;
    exchangeRateAt: string | null;
    pricingVersion: number | null;
  };
  mode: "test" | "off";
  upi: {
    upiId: string;
    qrImage: string;
    prices: Record<string, number | null>;
  } | null;
  claims: Array<{
    id: number;
    plan: string;
    amountInr: number;
    reference: string;
    note: string | null;
    status: "pending" | "verified" | "rejected";
    reviewReason: string | null;
    createdAt: string;
  }>;
  hasCustomer: boolean;
  plans: PlanDefinition[];
  invoices: {
    id: string;
    amountCents: number;
    refundedCents: number;
    currency: string;
    periodEnd: string;
  }[];
  usage: {
    seatsUsed: number;
    seatsLimit: number;
    workflowsUsed: number;
    workflowsLimit: number;
    clientsUsed: number;
    clientsLimit: number;
    activeProjectsUsed: number;
    activeProjectsLimit: number;
    aiTokensUsed: number;
    aiTokensLimit: number;
    aiOpsUsed: number;
    aiOpsLimit: number;
    automationExecsUsed: number;
    automationExecsLimit: number;
    storageBytesUsed: number;
    storageLimit: number;
    apiCallsCount: number;
  };
  history: Array<{
    id: number;
    previousPlan: string;
    newPlan: string;
    amountInr: number;
    description: string;
    actorName: string;
    createdAt: string;
  }>;
}

export default function BillingPage() {
  const { apiFetch, toast, can } = useWorkspace();
  const { planPrice, pricing } = usePricing();
  const [data, setData] = useState<BillingPayload | null>(null);
  const [error, setError] = useState("");
  const [upiPlan, setUpiPlan] = useState<string | null>(null);
  const [upiReference, setUpiReference] = useState("");
  const [upiNote, setUpiNote] = useState("");
  const [upiBusy, setUpiBusy] = useState(false);
  const [trialDaysLeft, setTrialDaysLeft] = useState<number | null>(null);
  const load = useCallback(async () => {
    try {
      const res = await apiFetch<BillingPayload>("/api/billing");
      setData(res);
      // Derived at load time so the render stays pure (react-hooks/purity).
      setTrialDaysLeft(
        res.subscriptionStatus === "trial" && res.trialEndsAt
          ? Math.max(
              0,
              Math.ceil(
                (new Date(res.trialEndsAt).getTime() - Date.now()) / 86400000,
              ),
            )
          : null,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load billing");
    }
  }, [apiFetch]);

  useLoadEffect(load, 0, can("workspace:billing"));

  const openHosted = async (plan?: string) => {
    try {
      const { url } = await apiFetch<{ url: string }>("/api/billing", {
        method: "POST",
        body: JSON.stringify(
          plan ? { action: "checkout", plan } : { action: "portal" },
        ),
      });
      window.location.assign(url);
    } catch (e) {
      toast(e instanceof Error ? e.message : "Could not open billing", "error");
    }
  };

  const planName = (id: string) =>
    data?.plans.find((p) => p.id === id)?.name ?? id.toUpperCase();
  const upiPriceFor = (plan: string) =>
    (data?.upi?.prices[plan] ?? null) as number | null;
  const openUpi = (plan: string) => {
    if (!upiPriceFor(plan)) return;
    setUpiReference("");
    setUpiNote("");
    setUpiPlan(plan);
  };
  const copyUpiId = async () => {
    if (!data?.upi) return;
    try {
      await navigator.clipboard.writeText(data.upi.upiId);
      toast("UPI ID copied.", "success");
    } catch {
      toast("Could not copy the UPI ID.", "error");
    }
  };
  const submitUpiClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!upiPlan || !data?.upi || upiBusy) return;
    setUpiBusy(true);
    try {
      await apiFetch("/api/billing", {
        method: "POST",
        body: JSON.stringify({
          action: "upi_claim",
          plan: upiPlan,
          reference: upiReference,
          note: upiNote || undefined,
        }),
      });
      toast("Payment reference submitted for verification.", "success");
      setUpiPlan(null);
      setUpiReference("");
      setUpiNote("");
      await load();
    } catch (err) {
      toast(
        err instanceof Error
          ? err.message
          : "Could not submit payment reference",
        "error",
      );
    } finally {
      setUpiBusy(false);
    }
  };
  if (!can("workspace:billing"))
    return <p>Only the workspace owner can view billing.</p>;
  if (error) return <p role="alert">{error}</p>;
  if (!data) {
    return <div className="text-xs text-slate-500">Loading billing…</div>;
  }

  return (
    <div className="space-y-6">
      <PageHeader
        title="Billing, Usage & Commercial Plans"
        description={
          data.mode === "test"
            ? "Stripe sandbox only. No real charges. Plan changes require confirmed settlement."
            : data.upi
              ? "Pay securely with any UPI app. Your plan activates after the payment reference is verified."
              : "Paid checkout is disabled. Prices below are proposals, not an offer to charge."
        }
        actions={
          data.mode === "test" &&
          data.hasCustomer && (
            <button className="op-btn-secondary" onClick={() => openHosted()}>
              Manage test subscription
            </button>
          )
        }
      />

      {data.manualOverride && <div className="rounded-xl border border-violet-200 bg-violet-50 p-4 text-sm text-violet-800 dark:border-violet-900 dark:bg-violet-950/40 dark:text-violet-200">Your subscription is managed by a platform administrator ({data.subscriptionStatus.replace(/_/g, " ")}).{data.paidThrough ? ` Current access ends ${new Date(data.paidThrough).toLocaleDateString()}.` : ""} Contact platform support to change it.</div>}
      {data.subscriptionStatus === "trial" && data.trialEndsAt && (
        <div className="rounded-xl border border-indigo-200 bg-indigo-50 p-4 text-sm text-indigo-900 dark:border-indigo-900 dark:bg-indigo-950/40 dark:text-indigo-200">
          <strong>
            Free trial —{" "}
            {trialDaysLeft ?? 0}{" "}
            day(s) remaining
          </strong>{" "}
          (ends {new Date(data.trialEndsAt).toLocaleDateString()}). When the trial
          ends you keep all your data and drop to the Free plan limits — nothing
          is charged automatically.{" "}
          <Link href="#plans" className="font-medium underline">
            Upgrade before it ends
          </Link>{" "}
          to keep paid features.
        </div>
      )}
      {data.agreement.billingCurrency && data.agreement.agreedPriceMinor !== null && (
        <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 text-xs text-slate-600 dark:border-slate-800 dark:bg-slate-900/60 dark:text-slate-400">
          <strong className="text-slate-800 dark:text-slate-200">Locked agreement:</strong>{" "}
          {data.agreement.billingCurrency}{" "}
          {(data.agreement.agreedPriceMinor / 100).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}{" "}
          per month{data.agreement.billingCountry ? ` · billed country ${data.agreement.billingCountry}` : ""}
          {data.agreement.exchangeRateUsed
            ? ` · rate snapshot ${data.agreement.exchangeRateUsed} (USD→${data.agreement.billingCurrency})${data.agreement.exchangeRateAt ? ` @ ${new Date(data.agreement.exchangeRateAt).toLocaleString()}` : ""}`
            : ""}
          {data.agreement.pricingVersion ? ` · pricing v${data.agreement.pricingVersion}` : ""}
          . Future exchange-rate changes never alter this price; changes apply only at renewal with notice.
        </div>
      )}
      {/* Tenant Usage Telemetry */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Team Seats"
          value={`${data.usage.seatsUsed} / ${data.usage.seatsLimit}`}
          subtext={`Active plan: ${data.currentPlan.toUpperCase()}`}
        />
        <StatCard
          label="Clients"
          value={`${data.usage.clientsUsed} / ${data.usage.clientsLimit}`}
          subtext="CRM customer records"
        />
        <StatCard
          label="Active Projects"
          value={`${data.usage.activeProjectsUsed} / ${data.usage.activeProjectsLimit}`}
          subtext="Completed & archived excluded"
        />
        <StatCard
          label="AI Operations"
          value={`${data.usage.aiOpsUsed} / ${data.usage.aiOpsLimit}`}
          subtext={`${data.usage.aiTokensUsed.toLocaleString()} of ${data.usage.aiTokensLimit.toLocaleString()} usage units`}
        />
        <StatCard
          label="Automation Executions"
          value={`${data.usage.automationExecsUsed} / ${data.usage.automationExecsLimit}`}
          subtext="Queued runs this month"
        />
        <StatCard
          label="Workflows Configured"
          value={`${data.usage.workflowsUsed} / ${data.usage.workflowsLimit}`}
          subtext="Event & scheduled automations"
        />
        <StatCard
          label="Vault Storage"
          value={formatBytes(data.usage.storageBytesUsed)}
          subtext={`of ${formatBytes(data.usage.storageLimit)} included`}
        />
        <StatCard
          label="Workspace API Calls"
          value={data.usage.apiCallsCount.toLocaleString()}
          subtext="Lifetime counter"
        />
      </div>
      {data.usage.storageLimit > 0 &&
        data.usage.storageBytesUsed / data.usage.storageLimit >= 0.8 && (
          <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
            Storage is {Math.round((data.usage.storageBytesUsed / data.usage.storageLimit) * 100)}% full (
            {formatBytes(data.usage.storageBytesUsed)} of {formatBytes(data.usage.storageLimit)}).
            Uploads are rejected once the limit is reached — existing files stay
            available. Upgrade for more room.
          </div>
        )}
      {data.usage.seatsUsed > data.usage.seatsLimit ||
        data.usage.clientsUsed > data.usage.clientsLimit ||
        data.usage.activeProjectsUsed > data.usage.activeProjectsLimit ? (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-200">
          Some resources exceed your current plan limits (kept from an earlier
          plan or trial). Nothing was deleted — new {data.usage.seatsUsed > data.usage.seatsLimit ? "seats " : ""}
          {data.usage.clientsUsed > data.usage.clientsLimit ? "clients " : ""}
          {data.usage.activeProjectsUsed > data.usage.activeProjectsLimit ? "projects " : ""}
          cannot be created until you upgrade or free capacity.
        </div>
      ) : null}

      {/* Plans Grid */}
      <div id="plans" className="grid gap-4 md:grid-cols-3 lg:grid-cols-5">
        {data.plans.map((p) => {
          const isCurrent = p.id === data.currentPlan;
          const upiInr =
            data.mode !== "test" &&
            data.upi &&
            p.id !== "community" &&
            p.id !== "custom"
              ? (data.upi.prices[p.id] ?? null)
              : null;
          const duration = p.durationDays ?? 30;
          const periodShort = duration === 30 ? "/mo" : duration >= 365 ? "/yr" : `/${duration}d`;
          return (
            <div
              key={p.id}
              className={`flex flex-col rounded-2xl border p-5 ${
                isCurrent
                  ? "border-indigo-600 ring-1 ring-indigo-600 bg-white dark:bg-[#111827]"
                  : "border-slate-200 bg-white dark:border-slate-800 dark:bg-[#111827]"
              }`}
            >
              <div className="flex items-center justify-between">
                <span className="text-sm font-semibold text-slate-900 dark:text-white">
                  {p.name}
                </span>
                {isCurrent && (
                  <span className="rounded-full bg-indigo-600 px-2 py-0.5 text-[10px] font-semibold text-white">
                    Current
                  </span>
                )}
              </div>
              <div className="mt-3 text-2xl font-bold tabular text-slate-900 dark:text-white">
                {planPrice(p.id)?.display ?? p.priceDisplay}
                <span className="text-sm font-medium">{periodShort}</span>
              </div>
              <div className="text-[11px] text-slate-500">
                {pricing && pricing.checkoutCurrency !== (planPrice(p.id)?.currency ?? "USD")
                  ? `Billed in ${pricing.checkoutCurrency} ${p.priceDisplay}${periodShort} · ${planPrice(p.id)?.displayWithCode} estimate`
                  : `per workspace · ${planPrice(p.id)?.currency ?? "USD"}`}
              </div>
              <ul className="mt-4 flex-1 space-y-1.5 text-xs text-slate-600 dark:text-slate-400">
                {p.features.map((f) => (
                  <li key={f} className="flex items-start gap-1.5">
                    <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600" />
                    <span>{f}</span>
                  </li>
                ))}
              </ul>
              {data.mode === "test" && p.id !== "community" && (
                <button
                  type="button"
                  disabled={isCurrent || data.manualOverride}
                  onClick={() => openHosted(p.id)}
                  className={`mt-5 h-9 rounded-lg text-xs font-semibold ${
                    isCurrent
                      ? "bg-slate-100 text-slate-400 cursor-default dark:bg-slate-800"
                      : "op-btn-primary w-full"
                  }`}
                >
                  {isCurrent
                    ? "Active Plan"
                    : p.id === "custom"
                      ? "Request Custom"
                      : `Select ${p.name}`}
                </button>
              )}
              {upiInr !== null && (
                <button
                  type="button"
                  disabled={isCurrent || data.manualOverride}
                  onClick={() => openUpi(p.id)}
                  className={`mt-5 h-9 w-full rounded-lg text-xs font-semibold ${
                    isCurrent || data.manualOverride
                      ? "cursor-default bg-slate-100 text-slate-400 dark:bg-slate-800"
                      : "op-btn-primary"
                  }`}
                >
                  {isCurrent
                    ? "Active Plan"
                    : data.manualOverride
                      ? "Managed by administrator"
                      : `Pay with UPI · ${formatInr(upiInr)}`}
                </button>
              )}
            </div>
          );
        })}
      </div>

      {/* UPI payment submissions */}
      {data.upi && data.claims.length > 0 && (
        <div className="op-card p-5">
          <h3 className="text-sm font-semibold">Payment submissions</h3>
          <p className="mt-1 text-xs text-slate-500">
            UPI references are verified by an administrator before access
            activates.
          </p>
          <div className="mt-3 divide-y divide-slate-100 dark:divide-slate-800">
            {data.claims.map((c) => (
              <div
                key={c.id}
                className="flex flex-wrap items-center justify-between gap-2 py-2.5"
              >
                <div className="min-w-0">
                  <p className="text-xs font-medium">
                    {planName(c.plan)} · {formatInr(c.amountInr)}
                  </p>
                  <p className="font-mono text-[11px] text-slate-500">
                    {c.reference} · {new Date(c.createdAt).toLocaleString()}
                  </p>
                  {c.reviewReason && (
                    <p className="text-[11px] text-slate-500">
                      Note: {c.reviewReason}
                    </p>
                  )}
                </div>
                <span
                  className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                    c.status === "verified"
                      ? "bg-emerald-100 text-emerald-700 dark:bg-emerald-950/50 dark:text-emerald-300"
                      : c.status === "rejected"
                        ? "bg-red-100 text-red-700 dark:bg-red-950/50 dark:text-red-300"
                        : "bg-amber-100 text-amber-700 dark:bg-amber-950/50 dark:text-amber-300"
                  }`}
                >
                  {c.status}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Support link for payment follow-ups */}
      <p className="text-xs text-slate-500 dark:text-slate-400">
        Trouble with a payment or your plan?{" "}
        <Link
          href="/support"
          className="font-medium text-indigo-600 hover:underline dark:text-indigo-400"
        >
          Contact support
        </Link>{" "}
        — include your UPI reference so we can verify it in one step.
      </p>

      {/* Add-ons & History */}
      <div className="grid gap-6 lg:grid-cols-2">
        <div className="op-card p-5">
          <h3 className="text-sm font-semibold">
            Subscription invoices (test mode)
          </h3>
          {!data.invoices.length && (
            <p className="mt-3 text-xs text-slate-500">No verified payments.</p>
          )}
          {data.invoices.map((i) => (
            <p key={i.id} className="py-2 text-xs">
              {i.id} · USD {(i.amountCents / 100).toFixed(2)} · refunded{" "}
              {(i.refundedCents / 100).toFixed(2)}
            </p>
          ))}
        </div>
        <div className="op-card p-5">
          <h3 className="mb-3 text-sm font-semibold text-slate-900 dark:text-white">
            Subscription Audit History
          </h3>
          <div className="divide-y divide-slate-100 text-xs dark:divide-slate-800">
            {data.history.map((h) => (
              <div key={h.id} className="py-2.5">
                <div className="font-medium text-slate-900 dark:text-white">
                  {h.description}
                </div>
                <div className="text-[11px] text-slate-500">
                  {h.actorName} · {new Date(h.createdAt).toLocaleDateString()}
                </div>
              </div>
            ))}
            {data.history.length === 0 && (
              <p className="py-4 text-slate-500">
                No plan changes recorded yet.
              </p>
            )}
          </div>
        </div>
      </div>

      {/* UPI payment modal */}
      <Modal
        open={Boolean(data.upi && upiPlan)}
        onClose={() => {
          if (!upiBusy) setUpiPlan(null);
        }}
        title={upiPlan ? `Pay by UPI — ${planName(upiPlan)}` : "Pay by UPI"}
        subtitle="Scan, pay, then submit your transaction reference."
      >
        {data.upi && upiPlan && (
          <div className="space-y-4">
            <div className="flex flex-col items-center gap-3 rounded-xl border border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-[#0D1422]">
              <Image
                src={data.upi.qrImage}
                alt="UPI payment QR code"
                width={224}
                height={224}
                className="rounded-lg"
                priority
              />
              <p className="text-2xl font-bold tabular text-slate-900 dark:text-white">
                {upiPriceFor(upiPlan) !== null
                  ? formatInr(upiPriceFor(upiPlan)!)
                  : ""}
              </p>
              <button
                type="button"
                onClick={copyUpiId}
                className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-slate-200 px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
              >
                <Copy className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate font-mono">{data.upi.upiId}</span>
              </button>
            </div>
            <ol className="list-decimal space-y-1 pl-5 text-xs text-slate-600 dark:text-slate-400">
              <li>
                Scan with any UPI app (Google Pay, PhonePe, Paytm, BHIM) and pay
                the exact amount shown above.
              </li>
              <li>
                Copy the transaction reference (UTR) from your payment app.
              </li>
              <li>
                Submit it below. Your plan activates once an administrator
                verifies the payment.
              </li>
            </ol>
            <form onSubmit={submitUpiClaim} className="space-y-3">
              <div>
                <label
                  htmlFor="upi-reference"
                  className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  Transaction reference (UTR)
                </label>
                <input
                  id="upi-reference"
                  className="op-input"
                  value={upiReference}
                  onChange={(e) => setUpiReference(e.target.value)}
                  placeholder="e.g. 123456789012"
                  required
                  minLength={6}
                  maxLength={40}
                  pattern="[A-Za-z0-9-]{6,40}"
                  autoComplete="off"
                />
              </div>
              <div>
                <label
                  htmlFor="upi-note"
                  className="mb-1 block text-xs font-medium text-slate-700 dark:text-slate-300"
                >
                  Note (optional)
                </label>
                <input
                  id="upi-note"
                  className="op-input"
                  value={upiNote}
                  onChange={(e) => setUpiNote(e.target.value)}
                  maxLength={200}
                  placeholder="Anything the reviewer should know"
                  autoComplete="off"
                />
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setUpiPlan(null)}
                  disabled={upiBusy}
                  className="op-btn-secondary"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={upiBusy}
                  className="op-btn-primary"
                >
                  {upiBusy ? "Submitting…" : "I have paid — submit reference"}
                </button>
              </div>
            </form>
          </div>
        )}
      </Modal>
    </div>
  );
}
