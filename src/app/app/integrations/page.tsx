"use client";

import { useCallback, useEffect, useState } from "react";
import {
  Cable,
  Copy,
  Plug,
  RefreshCw,
  Unplug,
  Upload,
  Eye,
  Settings2,
} from "lucide-react";
import { useWorkspace } from "@/components/providers/WorkspaceProvider";
import {
  Modal,
  PageHeader,
  SectionTabs,
  StatusPill,
} from "@/components/ui/primitives";
import { useLoadEffect } from "@/components/providers/useLoadEffect";

interface Integration {
  id: number;
  provider: string;
  name: string;
  mode: string;
  status: string;
  baseUrl: string | null;
  config: {
    stockMode: string;
    updateExisting: boolean;
    allowGuest: boolean;
    pageSize: number;
    resources: string[];
    locationId?: string;
  };
  syncIntervalMinutes: number;
  nextSyncAt: string | null;
  lastSyncAt: string | null;
  lastErrorCode: string | null;
  webhookUrl: string | null;
  webhookPath: string | null;
  hasWebhookSecret: boolean;
  hasCredentials: boolean;
  credentialExpiresAt: string | null;
  credentialsExpired: boolean;
}
interface Run {
  id: number;
  source: string;
  status: string;
  attempts: number;
  lastErrorCode: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}
interface EventRow {
  id: number;
  eventType: string;
  source: string;
  rowNumber: number | null;
  status: string;
  attempts: number;
  lastErrorCode: string | null;
  processedAt: string | null;
  createdAt: string;
  runId: number | null;
}
interface Counts {
  successful: number;
  skipped: number;
  failed: number;
  queued: number;
  total: number;
}
interface Preview {
  fields: string[];
  mapping: Record<string, string>;
  headers: string[];
  rows: { row: number; entity: unknown }[];
  errors: { row: number; field: string; message: string }[];
  invalidRows: number[];
  validCount: number;
  invalidCount: number;
  total: number;
}
const providers = [
  {
    id: "custom",
    label: "Custom website / backend",
    description: "Signed webhooks or your own authenticated REST API.",
  },
  {
    id: "shopify",
    label: "Shopify",
    description: "Admin REST API and signed Shopify webhooks.",
  },
  {
    id: "woocommerce",
    label: "WooCommerce",
    description: "WooCommerce REST v3 and signed webhooks.",
  },
  {
    id: "csv",
    label: "CSV import",
    description: "Map and preview orders, products, customers and stock.",
  },
];
const fields: Record<string, string[]> = {
  orders: [
    "orderId",
    "orderNumber",
    "customerId",
    "customerEmail",
    "customerName",
    "customerCompany",
    "lineId",
    "sku",
    "productId",
    "itemName",
    "quantity",
    "unitPrice",
    "unitPriceCents",
    "discount",
    "taxRateBps",
    "currency",
    "status",
    "financialStatus",
    "fulfillmentStatus",
    "issueDate",
    "updatedAt",
    "total",
    "paidAmount",
    "paymentId",
    "paymentAmount",
    "paymentMethod",
    "refundId",
    "refundAmount",
    "shipping",
    "shippingTax",
    "orderDiscount",
  ],
  products: [
    "productId",
    "sku",
    "name",
    "sellingPrice",
    "sellingPriceCents",
    "stock",
    "category",
    "status",
  ],
  customers: ["customerId", "email", "name", "company", "phone", "address"],
  stock: ["productId", "sku", "quantity", "locationId", "updatedAt"],
};
const emptyForm = {
  provider: "custom",
  name: "",
  mode: "webhook",
  baseUrl: "",
  accessToken: "",
  consumerKey: "",
  consumerSecret: "",
  webhookSecret: "",
  stockMode: "orders",
  syncIntervalMinutes: 15,
};
function date(value: string | null) {
  return value ? new Date(value).toLocaleString() : "—";
}
function label(value: string) {
  return value.replaceAll("_", " ");
}

export default function IntegrationsPage() {
  const { apiFetch, can, toast } = useWorkspace();
  const [integrations, setIntegrations] = useState<Integration[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [detail, setDetail] = useState<Integration | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [counts, setCounts] = useState<Counts | null>(null);
  const [tab, setTab] = useState("overview");
  const [connectOpen, setConnectOpen] = useState(false);
  const [form, setForm] = useState(emptyForm);
  const [oneTime, setOneTime] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [filter, setFilter] = useState("all");
  const [csv, setCsv] = useState("");
  const [entity, setEntity] = useState("orders");
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [preview, setPreview] = useState<Preview | null>(null);
  const [csvCounts, setCsvCounts] = useState<Counts | null>(null);
  const [csvRun, setCsvRun] = useState<number | null>(null);
  const [config, setConfig] = useState({
    stockMode: "orders",
    updateExisting: false,
    allowGuest: true,
    syncIntervalMinutes: 0,
  });
  const [credentialForm, setCredentialForm] = useState({
    baseUrl: "",
    accessToken: "",
    consumerKey: "",
    consumerSecret: "",
    refreshToken: "",
    tokenUrl: "",
    clientId: "",
    clientSecret: "",
    expiresAt: "",
    webhookSecret: "",
  });
  const [rotateSecret, setRotateSecret] = useState("");
  const [rotateOpen, setRotateOpen] = useState(false);
  const [reconnectTarget, setReconnectTarget] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await apiFetch<{ integrations: Integration[] }>(
        "/api/integrations",
      );
      setIntegrations(data.integrations);
      if (!selected && data.integrations[0])
        setSelected(data.integrations[0].id);
    } catch (e) {
      toast(
        e instanceof Error ? e.message : "Could not load integrations",
        "error",
      );
    }
  }, [apiFetch, selected, toast]);
  const loadDetail = useCallback(async () => {
    if (!selected) return;
    try {
      const data = await apiFetch<{
        integration: Integration;
        runs: Run[];
        counts: Counts;
      }>(`/api/integrations/${selected}`);
      setDetail(data.integration);
      setRuns(data.runs);
      setCounts(data.counts);
      setConfig({
        stockMode: data.integration.config.stockMode,
        updateExisting: data.integration.config.updateExisting,
        allowGuest: data.integration.config.allowGuest,
        syncIntervalMinutes: data.integration.syncIntervalMinutes,
      });
      const ev = await apiFetch<{ events: EventRow[] }>(
        `/api/integrations/${selected}/events?limit=50${filter !== "all" ? `&status=${filter}` : ""}`,
      );
      setEvents(ev.events);
    } catch (e) {
      toast(
        e instanceof Error ? e.message : "Could not load integration",
        "error",
      );
    }
  }, [apiFetch, selected, filter, toast]);
  useLoadEffect(load, 0);
  useLoadEffect(loadDetail, 0, Boolean(selected));
  useEffect(() => {
    if (!selected || !counts?.queued) return;
    const timer = setInterval(() => void loadDetail(), 5000);
    return () => clearInterval(timer);
  }, [selected, counts?.queued, loadDetail]);
  useEffect(() => {
    if (!selected || !csvRun) return;
    const timer = setInterval(async () => {
      try {
        const data = await apiFetch<{ counts: Counts }>(
          `/api/integrations/${selected}/events?runId=${csvRun}`,
        );
        setCsvCounts(data.counts);
      } catch {
        /* next refresh retries */
      }
    }, 5000);
    return () => clearInterval(timer);
  }, [selected, csvRun, apiFetch]);

  const saveCredentials = async () => {
    if (!detail) return;
    const credentials =
      detail.provider === "woocommerce"
        ? {
            consumerKey: credentialForm.consumerKey || undefined,
            consumerSecret: credentialForm.consumerSecret || undefined,
          }
        : {
            accessToken: credentialForm.accessToken || undefined,
            refreshToken: credentialForm.refreshToken || undefined,
            tokenUrl: credentialForm.tokenUrl || undefined,
            clientId: credentialForm.clientId || undefined,
            clientSecret: credentialForm.clientSecret || undefined,
            expiresAt: credentialForm.expiresAt
              ? new Date(credentialForm.expiresAt).toISOString()
              : undefined,
          };
    const hasCredentials = Object.values(credentials).some(Boolean);
    const saved = await action("update", {
      baseUrl: credentialForm.baseUrl || undefined,
      credentials: hasCredentials ? credentials : undefined,
      webhookSecret: credentialForm.webhookSecret || undefined,
    });
    if (saved)
      setCredentialForm({
        baseUrl: "",
        accessToken: "",
        consumerKey: "",
        consumerSecret: "",
        refreshToken: "",
        tokenUrl: "",
        clientId: "",
        clientSecret: "",
        expiresAt: "",
        webhookSecret: "",
      });
  };
  const copy = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      toast("Copied to clipboard");
    } catch {
      toast("Clipboard unavailable; select and copy manually.", "error");
    }
  };
  const connect = async () => {
    setBusy(true);
    try {
      const credentials =
        form.provider === "woocommerce"
          ? form.consumerKey && form.consumerSecret
            ? {
                consumerKey: form.consumerKey,
                consumerSecret: form.consumerSecret,
              }
            : undefined
          : form.accessToken
            ? { accessToken: form.accessToken }
            : undefined;
      if (reconnectTarget) {
        const saved = await action("reconnect", {
          baseUrl: form.baseUrl || undefined,
          credentials,
          webhookSecret: form.webhookSecret || undefined,
        });
        if (!saved) return;
        setConnectOpen(false);
        setReconnectTarget(false);
        setForm(emptyForm);
        return;
      }
      const data = await apiFetch<{
        integration: Integration;
        webhookSecret: string | null;
      }>("/api/integrations", {
        method: "POST",
        body: JSON.stringify({
          provider: form.provider,
          name: form.name,
          mode: form.provider === "csv" ? "csv" : form.mode,
          baseUrl: form.baseUrl || undefined,
          credentials,
          webhookSecret: form.webhookSecret || undefined,
          config: { stockMode: form.stockMode },
          syncIntervalMinutes:
            form.mode === "api" ? form.syncIntervalMinutes : 0,
        }),
      });
      setConnectOpen(false);
      setForm(emptyForm);
      setSelected(data.integration.id);
      setOneTime(data.webhookSecret);
      await load();
      toast("Integration created");
    } catch (e) {
      toast(
        e instanceof Error ? e.message : "Could not create integration",
        "error",
      );
    } finally {
      setBusy(false);
    }
  };
  const action = async (
    action: string,
    extra: Record<string, unknown> = {},
  ) => {
    if (!selected) return;
    setBusy(true);
    try {
      const data = await apiFetch<{
        integration: Integration;
        webhookSecret: string | null;
      }>(`/api/integrations/${selected}`, {
        method: "PATCH",
        body: JSON.stringify({ action, ...extra }),
      });
      setOneTime(data.webhookSecret);
      await load();
      await loadDetail();
      toast(`Integration ${action.replaceAll("_", " ")}`);
      return true;
    } catch (e) {
      toast(e instanceof Error ? e.message : "Action failed", "error");
      return false;
    } finally {
      setBusy(false);
    }
  };
  const sync = async () => {
    if (!selected) return;
    setBusy(true);
    try {
      const data = await apiFetch<{ existing: boolean }>(
        `/api/integrations/${selected}/sync`,
        { method: "POST" },
      );
      toast(data.existing ? "A sync is already queued" : "Sync queued");
      await loadDetail();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Sync failed", "error");
    } finally {
      setBusy(false);
    }
  };
  const retry = async (eventId: number) => {
    if (!selected) return;
    try {
      await apiFetch(`/api/integrations/${selected}/events`, {
        method: "POST",
        body: JSON.stringify({ action: "retry", eventId }),
      });
      toast("Event queued for retry");
      await loadDetail();
    } catch (e) {
      toast(e instanceof Error ? e.message : "Retry failed", "error");
    }
  };
  const previewCsv = async (confirm = false) => {
    if (!selected) return;
    setBusy(true);
    try {
      const data = await apiFetch<
        Preview & { runId?: number; counts?: Counts }
      >(`/api/integrations/${selected}/csv`, {
        method: "POST",
        body: JSON.stringify({
          csv,
          entity,
          mapping: Object.keys(mapping).length ? mapping : undefined,
          confirm,
        }),
      });
      if (confirm && data.counts) {
        setCsvCounts(data.counts);
        setCsvRun(data.runId ?? null);
        toast(
          `Imported ${data.counts.successful}; skipped ${data.counts.skipped}; failed ${data.counts.failed}`,
        );
        await loadDetail();
      } else {
        setPreview(data);
        setMapping(data.mapping);
      }
    } catch (e) {
      toast(e instanceof Error ? e.message : "CSV operation failed", "error");
    } finally {
      setBusy(false);
    }
  };
  const headers =
    csv
      .split(/\r?\n/)[0]
      ?.replace(/^\uFEFF/, "")
      .split(",")
      .map((h) => h.trim().replace(/^"|"$/g, "")) ?? [];
  const manage = can("integrations:manage");
  const hasApiCredentials =
    form.provider === "woocommerce"
      ? Boolean(form.consumerKey && form.consumerSecret)
      : Boolean(form.accessToken);
  const needsProviderSecret =
    form.mode === "webhook" &&
    (form.provider === "shopify" || form.provider === "woocommerce");
  const canConnect = Boolean(
    form.name &&
      !busy &&
      (form.mode !== "api" || (form.baseUrl && hasApiCredentials)) &&
      (!needsProviderSecret || form.webhookSecret),
  );

  return (
    <div>
      <PageHeader
        title="Integrations"
        description="Connect commerce data to CRM, inventory, sales and finance without duplicating records."
        actions={
          manage && (
            <button
              className="op-btn-primary"
              onClick={() => {
                setReconnectTarget(false);
                setConnectOpen(true);
              }}
            >
              <Plug className="h-4 w-4" /> Connect integration
            </button>
          )
        }
      />
      {!integrations.length && (
        <div className="op-card mb-6 p-6">
          <h2 className="text-base font-semibold">Choose a connection</h2>
          <p className="mt-1 text-sm text-slate-500">
            Start with a custom website/backend, Shopify, WooCommerce, or a
            mapped CSV import.
          </p>
          <div className="mt-4 grid gap-3 md:grid-cols-4">
            {providers.map((p) => (
              <button
                key={p.id}
                className="rounded-xl border border-slate-200 p-4 text-left hover:border-indigo-400 dark:border-slate-700"
                onClick={() => {
                  setReconnectTarget(false);
                  setForm({
                    ...emptyForm,
                    provider: p.id,
                    mode: p.id === "csv" ? "csv" : "webhook",
                  });
                  setConnectOpen(true);
                }}
              >
                <Cable className="mb-2 h-5 w-5 text-indigo-500" />
                <div className="font-semibold">{p.label}</div>
                <div className="mt-1 text-xs text-slate-500">
                  {p.description}
                </div>
              </button>
            ))}
          </div>
        </div>
      )}
      {integrations.length > 0 && (
        <div className="mb-5 grid gap-3 md:grid-cols-3">
          {integrations.map((i) => (
            <button
              key={i.id}
              onClick={() => {
                setSelected(i.id);
                setPreview(null);
                setCsvCounts(null);
                setCsvRun(null);
              }}
              className={`op-card p-4 text-left ${selected === i.id ? "ring-2 ring-indigo-500" : ""}`}
            >
              <div className="flex items-center justify-between">
                <span className="font-semibold">{i.name}</span>
                <StatusPill status={i.status} />
              </div>
              <div className="mt-1 text-xs text-slate-500">
                {providers.find((p) => p.id === i.provider)?.label} ·{" "}
                {i.mode.toUpperCase()}
              </div>
              <div className="mt-2 text-xs text-slate-500">
                {i.lastErrorCode
                  ? `Last error: ${i.lastErrorCode}`
                  : `Last sync: ${date(i.lastSyncAt)}`}
              </div>
            </button>
          ))}
        </div>
      )}
      {oneTime && (
        <div className="op-card mb-5 border-amber-300 p-4">
          <div className="font-semibold text-amber-700">
            Save this webhook secret now
          </div>
          <p className="mt-1 text-xs text-slate-500">
            It is shown once and is never returned again. Configure it on your
            sender; rotate it if lost.
          </p>
          <div className="mt-2 flex gap-2">
            <code className="min-w-0 flex-1 break-all rounded bg-slate-100 p-2 text-xs dark:bg-slate-800">
              {oneTime}
            </code>
            <button className="op-btn-secondary" onClick={() => copy(oneTime)}>
              <Copy className="h-4 w-4" />
              Copy
            </button>
            <button
              className="op-btn-secondary"
              onClick={() => setOneTime(null)}
            >
              Dismiss
            </button>
          </div>
        </div>
      )}
      {detail && (
        <>
          <SectionTabs
            tabs={[
              { id: "overview", label: "Overview" },
              { id: "logs", label: "Event logs" },
              ...(detail.mode === "csv"
                ? [{ id: "csv", label: "CSV import" }]
                : []),
              { id: "configuration", label: "Configuration" },
            ]}
            active={tab}
            onChange={setTab}
          />
          {tab === "overview" && (
            <div className="grid gap-4 lg:grid-cols-2">
              <div className="op-card p-5">
                <h2 className="font-semibold">Connection status</h2>
                <div className="mt-3 flex items-center gap-2">
                  <StatusPill status={detail.status} />
                  <span className="text-xs text-slate-500">
                    {detail.mode.toUpperCase()} · {detail.provider}
                  </span>
                </div>
                <dl className="mt-4 grid grid-cols-2 gap-3 text-xs">
                  <div>
                    <dt className="text-slate-500">Last sync</dt>
                    <dd>{date(detail.lastSyncAt)}</dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Next sync</dt>
                    <dd>{date(detail.nextSyncAt)}</dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Credentials</dt>
                    <dd>
                      {detail.hasCredentials
                        ? detail.credentialsExpired
                          ? "Expired"
                          : "Configured (hidden)"
                        : "Not configured"}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-slate-500">Webhook secret</dt>
                    <dd>
                      {detail.hasWebhookSecret
                        ? "Configured (hidden)"
                        : "Not configured"}
                    </dd>
                  </div>
                </dl>
                {detail.webhookUrl && (
                  <div className="mt-4">
                    <label className="op-label">Unique webhook URL</label>
                    <div className="flex gap-2">
                      <input
                        className="op-input min-w-0 flex-1 text-xs"
                        readOnly
                        value={detail.webhookUrl}
                      />
                      <button
                        className="op-btn-secondary"
                        onClick={() => copy(detail.webhookUrl!)}
                      >
                        <Copy className="h-4 w-4" />
                        Copy
                      </button>
                    </div>
                    <p className="mt-1 text-[11px] text-slate-500">
                      The URL identifies this integration; requests must also
                      carry a valid signature.
                    </p>
                  </div>
                )}
                <div className="mt-4 flex flex-wrap gap-2">
                  {manage &&
                    detail.mode === "api" &&
                    detail.status === "active" && (
                      <button
                        className="op-btn-primary"
                        disabled={busy}
                        onClick={sync}
                      >
                        <RefreshCw className="h-4 w-4" />
                        Sync now
                      </button>
                    )}
                  {manage && detail.status === "active" && (
                    <button
                      className="op-btn-secondary"
                      disabled={busy}
                      onClick={() => {
                        if (
                          window.confirm(
                            "Disconnect and revoke credentials? Existing business data and logs are retained.",
                          )
                        )
                          void action("disconnect");
                      }}
                    >
                      <Unplug className="h-4 w-4" />
                      Disconnect
                    </button>
                  )}
                  {manage && detail.status === "disconnected" && (
                    <button
                      className="op-btn-primary"
                      disabled={busy}
                      onClick={() => {
                        if (
                          detail.mode === "csv" ||
                          (detail.provider === "custom" &&
                            detail.mode === "webhook")
                        )
                          void action("reconnect");
                        else {
                          setForm({
                            ...emptyForm,
                            provider: detail.provider,
                            mode: detail.mode,
                            name: detail.name,
                            baseUrl: detail.baseUrl || "",
                          });
                          setReconnectTarget(true);
                          setConnectOpen(true);
                        }
                      }}
                    >
                      Reconnect
                    </button>
                  )}
                  {manage &&
                    detail.mode !== "csv" &&
                    detail.status === "active" && (
                      <button
                        className="op-btn-secondary"
                        onClick={() => {
                          setRotateSecret("");
                          setRotateOpen(true);
                        }}
                      >
                        Rotate secret
                      </button>
                    )}
                </div>
              </div>
              <div className="op-card p-5">
                <h2 className="font-semibold">Processing summary</h2>
                <div className="mt-4 grid grid-cols-2 gap-3">
                  {counts &&
                    Object.entries(counts)
                      .filter(([k]) => k !== "total")
                      .map(([k, v]) => (
                        <div
                          key={k}
                          className="rounded-lg bg-slate-50 p-3 dark:bg-slate-800"
                        >
                          <div className="text-xs text-slate-500">
                            {label(k)}
                          </div>
                          <div className="text-xl font-semibold">{v}</div>
                        </div>
                      ))}
                </div>
                <p className="mt-3 text-xs text-slate-500">
                  Events are processed by the existing durable worker. Failed
                  events can be retried without duplicating business records.
                </p>
              </div>
              <div className="op-card p-5 lg:col-span-2">
                <h2 className="font-semibold">Recent sync runs</h2>
                <div className="mt-3 overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead>
                      <tr className="text-slate-500">
                        <th className="p-2">Run</th>
                        <th className="p-2">Source</th>
                        <th className="p-2">Status</th>
                        <th className="p-2">Started</th>
                        <th className="p-2">Finished</th>
                        <th className="p-2">Error</th>
                      </tr>
                    </thead>
                    <tbody>
                      {runs.map((r) => (
                        <tr
                          key={r.id}
                          className="border-t border-slate-100 dark:border-slate-800"
                        >
                          <td className="p-2">#{r.id}</td>
                          <td className="p-2">{r.source}</td>
                          <td className="p-2">
                            <StatusPill status={r.status} />
                          </td>
                          <td className="p-2">{date(r.startedAt)}</td>
                          <td className="p-2">{date(r.finishedAt)}</td>
                          <td className="p-2">{r.lastErrorCode || "—"}</td>
                        </tr>
                      ))}
                      {!runs.length && (
                        <tr>
                          <td className="p-4 text-slate-500" colSpan={6}>
                            No sync runs yet.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
          {tab === "logs" && (
            <div className="op-card p-5">
              <div className="mb-3 flex items-center justify-between">
                <h2 className="font-semibold">Event logs</h2>
                <div className="flex gap-2">
                  <select
                    className="op-input text-xs"
                    value={filter}
                    onChange={(e) => setFilter(e.target.value)}
                  >
                    <option value="all">All statuses</option>
                    <option value="queued">Queued</option>
                    <option value="processing">Processing</option>
                    <option value="processed">Processed</option>
                    <option value="skipped">Skipped</option>
                    <option value="failed">Failed</option>
                  </select>
                  <button className="op-btn-secondary" onClick={loadDetail}>
                    <RefreshCw className="h-4 w-4" />
                    Refresh
                  </button>
                </div>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="text-slate-500">
                      <th className="p-2">Event</th>
                      <th className="p-2">Type</th>
                      <th className="p-2">Source</th>
                      <th className="p-2">Status</th>
                      <th className="p-2">Attempts</th>
                      <th className="p-2">Error</th>
                      <th className="p-2">Time</th>
                      <th className="p-2">Action</th>
                    </tr>
                  </thead>
                  <tbody>
                    {events.map((e) => (
                      <tr
                        key={e.id}
                        className="border-t border-slate-100 dark:border-slate-800"
                      >
                        <td className="p-2">
                          #{e.id}
                          {e.rowNumber ? ` · row ${e.rowNumber}` : ""}
                        </td>
                        <td className="p-2">{e.eventType}</td>
                        <td className="p-2">{e.source}</td>
                        <td className="p-2">
                          <StatusPill status={e.status} />
                        </td>
                        <td className="p-2">{e.attempts}</td>
                        <td className="p-2">{e.lastErrorCode || "—"}</td>
                        <td className="p-2">
                          {date(e.processedAt || e.createdAt)}
                        </td>
                        <td className="p-2">
                          {manage &&
                            e.status === "failed" &&
                            !["validation", "invalid_signature"].includes(
                              e.lastErrorCode || "",
                            ) && (
                              <button
                                className="op-btn-secondary"
                                onClick={() => retry(e.id)}
                              >
                                Retry
                              </button>
                            )}
                        </td>
                      </tr>
                    ))}
                    {!events.length && (
                      <tr>
                        <td className="p-4 text-slate-500" colSpan={8}>
                          No events yet.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
              <p className="mt-3 text-xs text-slate-500">
                Raw payloads, credentials and provider error bodies are never
                displayed.
              </p>
            </div>
          )}
          {tab === "configuration" && (
            <div className="op-card max-w-2xl p-5">
              <h2 className="font-semibold">Stock and update policy</h2>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <label className="op-label">
                  Stock authority
                  <select
                    aria-label="Stock authority"
                    className="op-input"
                    value={config.stockMode}
                    disabled={!manage}
                    onChange={(e) =>
                      setConfig({ ...config, stockMode: e.target.value })
                    }
                  >
                    <option value="orders">
                      Orders deduct native stock (default)
                    </option>
                    <option value="external">
                      External inventory is authoritative
                    </option>
                    <option value="off">Do not change stock</option>
                  </select>
                </label>
                {detail.mode === "api" && (
                  <label className="op-label">
                    Sync interval (minutes)
                    <input
                      className="op-input"
                      type="number"
                      min={0}
                      max={1440}
                      value={config.syncIntervalMinutes}
                      disabled={!manage}
                      onChange={(e) =>
                        setConfig({
                          ...config,
                          syncIntervalMinutes: Number(e.target.value),
                        })
                      }
                    />
                  </label>
                )}
                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={config.updateExisting}
                    disabled={!manage}
                    onChange={(e) =>
                      setConfig({ ...config, updateExisting: e.target.checked })
                    }
                  />
                  Update existing linked product/customer fields
                </label>
                <label className="flex items-center gap-2 text-xs">
                  <input
                    type="checkbox"
                    checked={config.allowGuest}
                    disabled={!manage}
                    onChange={(e) =>
                      setConfig({ ...config, allowGuest: e.target.checked })
                    }
                  />
                  Allow guest orders without email
                </label>
              </div>
              <p className="mt-4 text-xs text-slate-500">
                Order mode initializes stock for new products, then deducts once
                per confirmed order. External mode reconciles snapshots and
                never deducts order stock. Currency must match the workspace.
              </p>
              {manage && (
                <button
                  className="op-btn-primary mt-4"
                  disabled={busy}
                  onClick={() =>
                    action("update", {
                      config: {
                        stockMode: config.stockMode,
                        updateExisting: config.updateExisting,
                        allowGuest: config.allowGuest,
                      },
                      syncIntervalMinutes:
                        detail.mode === "api"
                          ? config.syncIntervalMinutes
                          : undefined,
                    })
                  }
                >
                  <Settings2 className="h-4 w-4" />
                  Save configuration
                </button>
              )}
              {manage &&
                detail.status === "active" &&
                detail.mode !== "csv" && (
                  <div className="mt-6 border-t border-slate-200 pt-4 dark:border-slate-700">
                    <h3 className="font-semibold">Update credentials</h3>
                    <p className="mt-1 text-xs text-slate-500">
                      Leave fields blank to retain stored values. Secrets are
                      never prefilled.
                    </p>
                    <div className="mt-3 grid gap-3 sm:grid-cols-2">
                      {detail.mode === "api" && (
                        <label className="op-label">
                          API base URL
                          <input
                            aria-label="API base URL"
                            className="op-input"
                            value={credentialForm.baseUrl}
                            placeholder={detail.baseUrl || "https://..."}
                            onChange={(e) =>
                              setCredentialForm({
                                ...credentialForm,
                                baseUrl: e.target.value,
                              })
                            }
                          />
                        </label>
                      )}
                      {detail.mode === "api" &&
                        detail.provider !== "woocommerce" && (
                          <label className="op-label">
                            Access token
                            <input
                              aria-label="Access token"
                              className="op-input"
                              type="password"
                              autoComplete="off"
                              value={credentialForm.accessToken}
                              onChange={(e) =>
                                setCredentialForm({
                                  ...credentialForm,
                                  accessToken: e.target.value,
                                })
                              }
                            />
                          </label>
                        )}
                      {detail.mode === "api" &&
                        detail.provider === "woocommerce" && (
                          <>
                            <label className="op-label">
                              Consumer key
                              <input
                                className="op-input"
                                type="password"
                                autoComplete="off"
                                value={credentialForm.consumerKey}
                                onChange={(e) =>
                                  setCredentialForm({
                                    ...credentialForm,
                                    consumerKey: e.target.value,
                                  })
                                }
                              />
                            </label>
                            <label className="op-label">
                              Consumer secret
                              <input
                                className="op-input"
                                type="password"
                                autoComplete="off"
                                value={credentialForm.consumerSecret}
                                onChange={(e) =>
                                  setCredentialForm({
                                    ...credentialForm,
                                    consumerSecret: e.target.value,
                                  })
                                }
                              />
                            </label>
                          </>
                        )}
                      {detail.mode === "api" &&
                        detail.provider !== "woocommerce" && (
                          <>
                            <label className="op-label">
                              Token expiry
                              <input
                                aria-label="Token expiry"
                                className="op-input"
                                type="datetime-local"
                                value={credentialForm.expiresAt}
                                onChange={(e) =>
                                  setCredentialForm({
                                    ...credentialForm,
                                    expiresAt: e.target.value,
                                  })
                                }
                              />
                            </label>
                            <label className="op-label">
                              Refresh token
                              <input
                                className="op-input"
                                type="password"
                                autoComplete="off"
                                value={credentialForm.refreshToken}
                                onChange={(e) =>
                                  setCredentialForm({
                                    ...credentialForm,
                                    refreshToken: e.target.value,
                                  })
                                }
                              />
                            </label>
                            <label className="op-label">
                              Token URL
                              <input
                                className="op-input"
                                value={credentialForm.tokenUrl}
                                placeholder="https://.../oauth/token"
                                onChange={(e) =>
                                  setCredentialForm({
                                    ...credentialForm,
                                    tokenUrl: e.target.value,
                                  })
                                }
                              />
                            </label>
                            <label className="op-label">
                              OAuth client ID
                              <input
                                className="op-input"
                                value={credentialForm.clientId}
                                onChange={(e) =>
                                  setCredentialForm({
                                    ...credentialForm,
                                    clientId: e.target.value,
                                  })
                                }
                              />
                            </label>
                            <label className="op-label">
                              OAuth client secret
                              <input
                                className="op-input"
                                type="password"
                                autoComplete="off"
                                value={credentialForm.clientSecret}
                                onChange={(e) =>
                                  setCredentialForm({
                                    ...credentialForm,
                                    clientSecret: e.target.value,
                                  })
                                }
                              />
                            </label>
                          </>
                        )}
                      <label className="op-label">
                        Webhook signing secret
                        <input
                          className="op-input"
                          type="password"
                          autoComplete="off"
                          value={credentialForm.webhookSecret}
                          onChange={(e) =>
                            setCredentialForm({
                              ...credentialForm,
                              webhookSecret: e.target.value,
                            })
                          }
                        />
                      </label>
                    </div>
                    <button
                      className="op-btn-secondary mt-3"
                      disabled={busy}
                      onClick={saveCredentials}
                    >
                      Update credentials
                    </button>
                  </div>
                )}
            </div>
          )}
          {tab === "csv" && (
            <div className="op-card p-5">
              <h2 className="font-semibold">Mapped CSV import</h2>
              <p className="mt-1 text-xs text-slate-500">
                Up to 200 data rows. Preview never writes business records.
                Repeated order IDs group line items.
              </p>
              <label className="op-label mt-4">
                Entity
                <select
                  aria-label="Entity"
                  className="op-input max-w-xs"
                  value={entity}
                  onChange={(e) => {
                    setEntity(e.target.value);
                    setMapping({});
                    setPreview(null);
                  }}
                >
                  <option value="orders">Orders and line items</option>
                  <option value="products">Products</option>
                  <option value="customers">Customers</option>
                  <option value="stock">Stock snapshots</option>
                </select>
              </label>
              <label className="op-label mt-3">
                CSV
                <textarea
                  aria-label="CSV"
                  className="op-input mt-1 min-h-32 font-mono text-xs"
                  value={csv}
                  maxLength={64000}
                  onChange={(e) => {
                    setCsv(e.target.value);
                    setPreview(null);
                    setMapping({});
                  }}
                  placeholder="order_id,sku,item_name,quantity,unit_price,customer_email"
                />
              </label>
              {csv && (
                <div className="mt-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                  {fields[entity].map((field) => (
                    <label key={field} className="op-label text-xs">
                      {field}
                      <select
                        className="op-input"
                        value={mapping[field] || ""}
                        onChange={(e) => {
                          setMapping({ ...mapping, [field]: e.target.value });
                          setPreview(null);
                        }}
                      >
                        <option value="">Not mapped</option>
                        {headers.filter(Boolean).map((h) => (
                          <option key={h} value={h}>
                            {h}
                          </option>
                        ))}
                      </select>
                    </label>
                  ))}
                </div>
              )}
              <div className="mt-4 flex gap-2">
                <button
                  className="op-btn-secondary"
                  disabled={!csv || busy}
                  onClick={() => previewCsv(false)}
                >
                  <Eye className="h-4 w-4" />
                  Preview
                </button>
                <button
                  className="op-btn-primary"
                  disabled={!preview || busy}
                  onClick={() => previewCsv(true)}
                >
                  <Upload className="h-4 w-4" />
                  Confirm import
                </button>
              </div>
              {preview && (
                <div className="mt-4 rounded-lg bg-slate-50 p-4 text-xs dark:bg-slate-800">
                  <div className="font-semibold">
                    {preview.validCount} valid · {preview.invalidCount} invalid
                    · {preview.total} source rows
                  </div>
                  {preview.errors.map((e, i) => (
                    <div key={i} className="mt-1 text-red-600">
                      Row {e.row}: {e.field} — {e.message}
                    </div>
                  ))}
                  <pre className="mt-3 max-h-48 overflow-auto whitespace-pre-wrap">
                    {JSON.stringify(preview.rows, null, 2)}
                  </pre>
                </div>
              )}
              {csvCounts && (
                <div className="mt-4 text-sm font-semibold" role="status">
                  {csvCounts.successful} successful · {csvCounts.skipped}{" "}
                  skipped · {csvCounts.failed} failed · {csvCounts.queued}{" "}
                  queued
                </div>
              )}
            </div>
          )}
        </>
      )}
      <Modal
        open={connectOpen}
        onClose={() => setConnectOpen(false)}
        title={
          reconnectTarget ? "Reconnect integration" : "Connect an integration"
        }
        subtitle="Credentials are encrypted and never returned by the management API."
        maxWidth="max-w-2xl"
      >
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="op-label">
            Provider
            <select
              aria-label="Provider"
              disabled={reconnectTarget}
              className="op-input"
              value={form.provider}
              onChange={(e) =>
                setForm({
                  ...form,
                  provider: e.target.value,
                  mode: e.target.value === "csv" ? "csv" : "webhook",
                })
              }
            >
              {providers.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.label}
                </option>
              ))}
            </select>
          </label>
          <label className="op-label">
            Name
            <input
              className="op-input"
              disabled={reconnectTarget}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              placeholder="Main store"
            />
          </label>
          {form.provider !== "csv" && (
            <label className="op-label">
              Mode
              <select
                aria-label="Mode"
                disabled={reconnectTarget}
                className="op-input"
                value={form.mode}
                onChange={(e) => setForm({ ...form, mode: e.target.value })}
              >
                <option value="webhook">Webhook</option>
                <option value="api">API polling</option>
              </select>
            </label>
          )}
          {form.mode === "api" && (
            <label className="op-label">
              API base URL
              <input
                className="op-input"
                value={form.baseUrl}
                onChange={(e) => setForm({ ...form, baseUrl: e.target.value })}
                placeholder={
                  form.provider === "shopify"
                    ? "https://store.myshopify.com"
                    : form.provider === "woocommerce"
                      ? "https://store.example.com"
                      : "https://api.example.com/v1"
                }
              />
            </label>
          )}
          {form.mode === "api" && form.provider !== "woocommerce" && (
            <label className="op-label">
              Access token
              <input
                className="op-input"
                type="password"
                autoComplete="off"
                value={form.accessToken}
                onChange={(e) =>
                  setForm({ ...form, accessToken: e.target.value })
                }
              />
            </label>
          )}
          {form.mode === "api" && form.provider === "woocommerce" && (
            <>
              <label className="op-label">
                Consumer key
                <input
                  className="op-input"
                  type="password"
                  autoComplete="off"
                  value={form.consumerKey}
                  onChange={(e) =>
                    setForm({ ...form, consumerKey: e.target.value })
                  }
                />
              </label>
              <label className="op-label">
                Consumer secret
                <input
                  className="op-input"
                  type="password"
                  autoComplete="off"
                  value={form.consumerSecret}
                  onChange={(e) =>
                    setForm({ ...form, consumerSecret: e.target.value })
                  }
                />
              </label>
            </>
          )}
          {form.provider !== "csv" && (
            <label className="op-label">
              Webhook signing secret (optional for custom)
              <input
                className="op-input"
                type="password"
                autoComplete="off"
                value={form.webhookSecret}
                onChange={(e) =>
                  setForm({ ...form, webhookSecret: e.target.value })
                }
              />
            </label>
          )}
          <label className="op-label">
            Stock authority
            <select
              aria-label="Stock authority"
              className="op-input"
              value={form.stockMode}
              onChange={(e) => setForm({ ...form, stockMode: e.target.value })}
            >
              <option value="orders">Orders deduct stock</option>
              <option value="external">External inventory</option>
              <option value="off">Do not change stock</option>
            </select>
          </label>
          {form.mode === "api" && (
            <label className="op-label">
              Sync interval (minutes, 0 = manual)
              <input
                className="op-input"
                type="number"
                min={0}
                max={1440}
                value={form.syncIntervalMinutes}
                onChange={(e) =>
                  setForm({
                    ...form,
                    syncIntervalMinutes: Number(e.target.value),
                  })
                }
              />
            </label>
          )}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button
            className="op-btn-secondary"
            onClick={() => setConnectOpen(false)}
          >
            Cancel
          </button>
          <button
            className="op-btn-primary"
            disabled={!canConnect}
            onClick={connect}
          >
            {reconnectTarget ? "Reconnect" : "Connect"}
          </button>
        </div>
      </Modal>
      <Modal
        open={rotateOpen}
        onClose={() => setRotateOpen(false)}
        title="Rotate webhook secret"
        subtitle="Old deliveries signed with the previous secret will be rejected."
      >
        <label className="op-label">
          Provider signing secret (Shopify requires the app shared secret)
          <input
            className="op-input"
            type="password"
            autoComplete="off"
            value={rotateSecret}
            onChange={(e) => setRotateSecret(e.target.value)}
          />
        </label>
        <div className="mt-4 flex justify-end">
          <button
            className="op-btn-primary"
            disabled={busy}
            onClick={async () => {
              const saved = await action("rotate_secret", {
                webhookSecret: rotateSecret || undefined,
              });
              if (!saved) return;
              setRotateOpen(false);
              setRotateSecret("");
            }}
          >
            Rotate
          </button>
        </div>
      </Modal>
    </div>
  );
}
