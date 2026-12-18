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

interface BillingPayload {
  currentPlan: string;
  billingStatus: string;
  subscriptionStatus: string;
  manualOverride: boolean;
  paidThrough: string | null;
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
    aiTokensUsed: number;
    aiTokensLimit: number;
    storageBytesUsed: number;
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
  const [data, setData] = useState<BillingPayload | null>(null);
  const [error, setError] = useState("");
  const [upiPlan, setUpiPlan] = useState<string | null>(null);
  const [upiReference, setUpiReference] = useState("");
  const [upiNote, setUpiNote] = useState("");
  const [upiBusy, setUpiBusy] = useState(false);
  const load = useCallback(async () => {
    try {
      const res = await apiFetch<BillingPayload>("/api/billing");
      setData(res);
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
      {/* Tenant Usage Telemetry */}
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Team Seats"
          value={`${data.usage.seatsUsed} / ${data.usage.seatsLimit}`}
          subtext={`Active plan: ${data.currentPlan.toUpperCase()}`}
        />
        <StatCard
          label="AI Token Meter"
          value={data.usage.aiTokensUsed.toLocaleString()}
          subtext={`Limit: ${data.usage.aiTokensLimit.toLocaleString()} / mo`}
        />
        <StatCard
          label="Workflows Configured"
          value={`${data.usage.workflowsUsed} / ${data.usage.workflowsLimit}`}
          subtext="Event & scheduled automations"
        />
        <StatCard
          label="Vault Storage & API"
          value={formatBytes(data.usage.storageBytesUsed)}
          subtext={`${data.usage.apiCallsCount.toLocaleString()} workspace API calls`}
        />
      </div>

      {/* Plans Grid */}
      <div className="grid gap-4 md:grid-cols-3 lg:grid-cols-5">
        {data.plans.map((p) => {
          const isCurrent = p.id === data.currentPlan;
          const upiInr =
            data.mode !== "test" &&
            data.upi &&
            p.id !== "community" &&
            p.id !== "custom"
              ? (data.upi.prices[p.id] ?? null)
              : null;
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
                {p.priceDisplay}
              </div>
              <div className="text-[11px] text-slate-500">{p.period}</div>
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
