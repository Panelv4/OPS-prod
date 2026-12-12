"use client";
import { useLoadEffect } from "@/components/providers/useLoadEffect";

import React, { useCallback, useState } from "react";
import { UserPlus, Save } from "lucide-react";
import { useWorkspace } from "@/components/providers/WorkspaceProvider";
import {
  Modal,
  PageHeader,
  SectionTabs,
  StatusPill,
} from "@/components/ui/primitives";
import type { WorkspaceRole } from "@/db/schema";

interface WorkspacePayload {
  workspace: {
    id: number;
    name: string;
    slug: string;
    industry: string;
    currency: string;
    jurisdiction: string;
    taxLabel: string;
    defaultTaxBps: number;
    taxId: string | null;
    address: string | null;
    website: string | null;
    lifecycleStatus: "active" | "closing";
    closureRequestedAt: string | null;
    purgeAfter: string | null;
  };
  members: Array<{
    id: number;
    userId: number;
    fullName: string;
    email: string;
    emailVerified: boolean;
    accountStatus: string;
    role: WorkspaceRole;
    title: string | null;
    status: string;
  }>;
  invitations: Array<{
    id: number;
    email: string;
    role: WorkspaceRole;
    status: string;
    expiresAt: string;
  }>;
  rolePermissions: Record<string, string[]>;
  allRoles: Array<{ id: WorkspaceRole; label: string; description: string }>;
  allPermissions: string[];
  auditLogs: Array<{
    id: number;
    actorName: string;
    action: string;
    module: string;
    summary: string;
    createdAt: string;
  }>;
}

export default function SettingsPage() {
  const { session, apiFetch, can, toast, refreshSession } = useWorkspace();
  const [data, setData] = useState<WorkspacePayload | null>(null);
  const [tab, setTab] = useState(
    session?.tenant.lifecycleStatus === "closing" ? "privacy" : "workspace",
  );

  const [wsForm, setWsForm] = useState({
    name: "",
    industry: "",
    currency: "INR",
    jurisdiction: "IN",
    taxLabel: "GST",
    defaultTaxBps: 1800,
    taxId: "",
    address: "",
    website: "",
  });

  const [joinCode, setJoinCode] = useState("");
  const [inviteOpen, setInviteOpen] = useState(false);
  const [invEmail, setInvEmail] = useState("");
  const [invRole, setInvRole] = useState<WorkspaceRole>("employee");

  const [selectedRole, setSelectedRole] = useState<WorkspaceRole>("manager");
  const [matrix, setMatrix] = useState<Record<string, string[]>>({});

  // Account settings
  const [acctName, setAcctName] = useState(session?.user.fullName || "");
  const [curPwd, setCurPwd] = useState("");
  const [newPwd, setNewPwd] = useState("");
  const [prefs, setPrefs] = useState(
    session?.user.notificationPrefs || {
      inApp: true,
      email: false,
      invoiceAlerts: true,
      leadAlerts: true,
      stockAlerts: true,
      hrAlerts: true,
      taskAlerts: true,
      automationAlerts: true,
    },
  );

  const [privacyPassword, setPrivacyPassword] = useState("");
  const [exportBusy, setExportBusy] = useState<"account" | "workspace" | null>(
    null,
  );
  const [deleteEmail, setDeleteEmail] = useState("");
  const [deletePassword, setDeletePassword] = useState("");
  const [closureSlug, setClosureSlug] = useState("");
  const [closurePassword, setClosurePassword] = useState("");
  const [transferTarget, setTransferTarget] = useState<
    WorkspacePayload["members"][number] | null
  >(null);
  const [transferPassword, setTransferPassword] = useState("");

  const load = useCallback(async () => {
    try {
      const res = await apiFetch<WorkspacePayload>("/api/workspace");
      setData(res);
      setWsForm({
        name: res.workspace.name,
        industry: res.workspace.industry,
        currency: res.workspace.currency,
        jurisdiction: res.workspace.jurisdiction,
        taxLabel: res.workspace.taxLabel,
        defaultTaxBps: res.workspace.defaultTaxBps,
        taxId: res.workspace.taxId || "",
        address: res.workspace.address || "",
        website: res.workspace.website || "",
      });
      setMatrix(res.rolePermissions);
    } catch (err) {
      toast(
        err instanceof Error ? err.message : "Failed to load settings",
        "error",
      );
    }
  }, [apiFetch, toast]);

  useLoadEffect(
    load,
    0,
    Boolean(
      session &&
      (session.tenant.lifecycleStatus !== "closing" ||
        session.role === "owner"),
    ),
  );

  const saveWorkspace = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch("/api/workspace", {
        method: "PATCH",
        body: JSON.stringify({
          action: "update_settings",
          ...wsForm,
          defaultTaxBps: Number(wsForm.defaultTaxBps),
        }),
      });
      toast("Workspace settings saved");
      await refreshSession();
      load();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Save failed", "error");
    }
  };

  const sendInvite = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch("/api/workspace/members", {
        method: "POST",
        body: JSON.stringify({ email: invEmail, role: invRole }),
      });
      setInviteOpen(false);
      setInvEmail("");
      toast("Invitation queued for email delivery.");
      load();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Invite failed", "error");
    }
  };

  const changeMemberRole = async (memberId: number, role: WorkspaceRole) => {
    try {
      await apiFetch("/api/workspace/members", {
        method: "PATCH",
        body: JSON.stringify({ memberId, role }),
      });
      toast("Member role updated");
      load();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Update failed", "error");
    }
  };

  const togglePerm = (perm: string) => {
    if (selectedRole === "owner") return;
    setMatrix((prev) => {
      const cur = new Set(prev[selectedRole] || []);
      if (cur.has(perm)) cur.delete(perm);
      else cur.add(perm);
      return { ...prev, [selectedRole]: Array.from(cur) };
    });
  };

  const saveMatrix = async () => {
    try {
      await apiFetch("/api/workspace", {
        method: "PATCH",
        body: JSON.stringify({
          action: "update_role_permissions",
          rolePermissions: matrix,
        }),
      });
      toast("Configurable RBAC permissions updated & audited");
      await refreshSession();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Error", "error");
    }
  };

  const saveAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch("/api/auth/me", {
        method: "PATCH",
        body: JSON.stringify({
          fullName: acctName,
          notificationPrefs: prefs,
          currentPassword: curPwd || undefined,
          newPassword: newPwd || undefined,
        }),
      });
      setCurPwd("");
      setNewPwd("");
      toast("Account & notification preferences updated");
      await refreshSession();
    } catch (err) {
      toast(err instanceof Error ? err.message : "Update failed", "error");
    }
  };

  const closing =
    session?.tenant.lifecycleStatus === "closing" ||
    data?.workspace.lifecycleStatus === "closing";
  const visibleTab = closing ? "privacy" : tab;

  const downloadExport = async (scope: "account" | "workspace") => {
    if (!privacyPassword) {
      toast("Enter your current password to authorize the export.", "error");
      return;
    }
    setExportBusy(scope);
    try {
      const res = await fetch(
        scope === "account" ? "/api/auth/export" : "/api/workspace/export",
        {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: {
            "Content-Type": "application/json",
            "x-csrf-token": session?.csrfToken || "",
          },
          body: JSON.stringify({ currentPassword: privacyPassword }),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || `Export failed (${res.status})`);
      }
      const text = await res.text();
      if (!text.endsWith("\n")) throw new Error("Incomplete export discarded.");
      const lines = text.slice(0, -1).split("\n");
      const expectedSchema = "opspilot-privacy-ndjson/v1";
      const header = JSON.parse(lines[0] || "{}") as {
        type?: string;
        schema_version?: string;
        export_id?: string;
        scope?: string;
        snapshot?: { max_rows_per_query?: number };
        datasets?: Array<{ name?: string }>;
      };
      const manifest = JSON.parse(lines.at(-1) || "{}") as {
        type?: string;
        schema_version?: string;
        status?: string;
        export_id?: string;
        total_records?: number;
        content_sha256?: string;
        datasets?: Array<{ name?: string; rows?: number; chunks?: number }>;
      };
      const batchSize = header.snapshot?.max_rows_per_query;
      if (
        lines.length < 2 ||
        header.type !== "export_header" ||
        header.schema_version !== expectedSchema ||
        header.scope !== scope ||
        !header.export_id ||
        res.headers.get("X-OpsPilot-Export-Id") !== header.export_id ||
        res.headers.get("X-OpsPilot-Export-Schema") !== expectedSchema ||
        manifest.type !== "manifest" ||
        manifest.status !== "complete" ||
        manifest.schema_version !== expectedSchema ||
        header.export_id !== manifest.export_id ||
        !Number.isInteger(batchSize) ||
        batchSize! < 1 ||
        batchSize! > 500 ||
        !Array.isArray(header.datasets) ||
        !Array.isArray(manifest.datasets) ||
        header.datasets.length !== manifest.datasets.length
      )
        throw new Error("Export has no valid completion manifest; discarded.");
      const preceding = lines
        .slice(0, -1)
        .map((line) => `${line}\n`)
        .join("");
      const digest = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(preceding),
      );
      const hex = Array.from(new Uint8Array(digest), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
      const records = lines.slice(1, -1).map(
        (line) =>
          JSON.parse(line) as {
            type?: string;
            sequence?: number;
            dataset?: string;
            key?: unknown;
            data?: unknown;
          },
      );
      records.forEach((record, index) => {
        if (
          record.type !== "record" ||
          record.sequence !== index + 1 ||
          !record.data ||
          typeof record.data !== "object" ||
          Array.isArray(record.data) ||
          !["string", "number"].includes(typeof record.key)
        )
          throw new Error("Export sequence verification failed; discarded.");
      });
      let offset = 0;
      const names = new Set<string>();
      for (const [index, dataset] of manifest.datasets!.entries()) {
        const { name, rows, chunks } = dataset;
        if (
          !name ||
          names.has(name) ||
          header.datasets![index]?.name !== name ||
          !Number.isInteger(rows) ||
          rows! < 0 ||
          chunks !== (rows === 0 ? 0 : Math.ceil(rows! / batchSize!))
        )
          throw new Error("Export dataset manifest mismatch; discarded.");
        names.add(name);
        const keys = new Set<unknown>();
        for (let end = offset + rows!; offset < end; offset += 1) {
          const record = records[offset];
          if (
            record?.dataset !== name ||
            keys.has(`${typeof record.key}:${String(record.key)}`)
          )
            throw new Error("Export dataset order/key mismatch; discarded.");
          keys.add(`${typeof record.key}:${String(record.key)}`);
        }
      }
      if (
        hex !== manifest.content_sha256 ||
        offset !== records.length ||
        records.length !== manifest.total_records
      )
        throw new Error(
          "Export checksum/count verification failed; discarded.",
        );
      const disposition = res.headers.get("Content-Disposition") || "";
      const filename =
        /filename="([a-zA-Z0-9._-]+\.ndjson)"/.exec(disposition)?.[1] ||
        `opspilot-${scope}-export.ndjson`;
      const url = URL.createObjectURL(
        new Blob([text], { type: "application/x-ndjson" }),
      );
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      setPrivacyPassword("");
      toast(`Verified ${records.length}-record ${scope} export downloaded.`);
    } catch (error) {
      toast(error instanceof Error ? error.message : "Export failed", "error");
    } finally {
      setExportBusy(null);
    }
  };

  const closeAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch("/api/auth/delete", {
        method: "POST",
        body: JSON.stringify({
          currentPassword: deletePassword,
          confirmationEmail: deleteEmail,
        }),
      });
      setDeletePassword("");
      toast("Account closed and workspace access revoked.");
      await refreshSession();
    } catch (error) {
      toast(error instanceof Error ? error.message : "Closure failed", "error");
    }
  };

  const changeWorkspaceClosure = async (
    action: "request_closure" | "cancel_closure",
  ) => {
    try {
      await apiFetch("/api/workspace", {
        method: "PATCH",
        body: JSON.stringify({
          action,
          currentPassword: closurePassword,
          confirmationSlug: closureSlug || undefined,
        }),
      });
      setClosurePassword("");
      setClosureSlug("");
      toast(
        action === "request_closure"
          ? "Workspace entered its 30-day closure grace period."
          : "Workspace closure cancelled.",
      );
      await refreshSession();
      await load();
    } catch (error) {
      toast(
        error instanceof Error ? error.message : "Lifecycle update failed",
        "error",
      );
    }
  };

  const transferOwnership = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!transferTarget) return;
    try {
      await apiFetch("/api/workspace/members", {
        method: "PATCH",
        body: JSON.stringify({
          action: "transfer_ownership",
          memberId: transferTarget.id,
          currentPassword: transferPassword,
        }),
      });
      setTransferTarget(null);
      setTransferPassword("");
      toast("Ownership transferred. Your role is now Administrator.");
      await refreshSession();
      await load();
    } catch (error) {
      toast(
        error instanceof Error ? error.message : "Transfer failed",
        "error",
      );
    }
  };

  if (!data) {
    if (!session || !closing || session.role === "owner") {
      return <div className="text-xs text-slate-500">Loading settings…</div>;
    }
    return (
      <div className="max-w-3xl space-y-5 pb-8">
        <PageHeader
          title="Privacy & Data"
          description="Account self-service while this workspace is closing"
        />
        <div
          role="alert"
          className="rounded-xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100"
        >
          <strong>This workspace is closing.</strong> Module and workspace-data
          access is disabled. You can still export or close your individual
          account; only an owner can export workspace data or cancel closure.
        </div>
        <section className="op-card space-y-3 p-5">
          <h2 className="text-sm font-semibold">Export my account data</h2>
          <p className="text-xs leading-5 text-slate-600 dark:text-slate-300">
            Includes your identity and eligible self-service records, including
            membership metadata for this closing workspace. No closing workspace
            business records are included.
          </p>
          <label htmlFor="closing-export-password" className="op-label">
            Current password
          </label>
          <input
            id="closing-export-password"
            type="password"
            autoComplete="current-password"
            className="op-input max-w-sm"
            value={privacyPassword}
            onChange={(e) => setPrivacyPassword(e.target.value)}
          />
          <div>
            <button
              type="button"
              disabled={exportBusy !== null || !privacyPassword}
              onClick={() => downloadExport("account")}
              className="op-btn-secondary text-xs"
            >
              {exportBusy === "account"
                ? "Verifying…"
                : "Export my account data"}
            </button>
          </div>
        </section>
        <section className="op-card space-y-3 border-rose-200 p-5 dark:border-rose-900">
          <h2 className="text-sm font-semibold text-rose-700 dark:text-rose-300">
            Delete my individual account
          </h2>
          <p className="text-xs leading-5 text-slate-600 dark:text-slate-300">
            Tombstones your login and revokes all sessions, memberships,
            invitations and applicable queued mail. Retained tenant-controller
            finance, audit and employment records are not erased.
          </p>
          <form onSubmit={closeAccount} className="space-y-3">
            <div>
              <label htmlFor="closing-delete-email" className="op-label">
                Type your account email: <code>{session.user.email}</code>
              </label>
              <input
                id="closing-delete-email"
                type="email"
                required
                autoComplete="off"
                className="op-input max-w-sm"
                value={deleteEmail}
                onChange={(e) => setDeleteEmail(e.target.value)}
              />
            </div>
            <div>
              <label htmlFor="closing-delete-password" className="op-label">
                Current password
              </label>
              <input
                id="closing-delete-password"
                type="password"
                required
                autoComplete="current-password"
                className="op-input max-w-sm"
                value={deletePassword}
                onChange={(e) => setDeletePassword(e.target.value)}
              />
            </div>
            <button
              type="submit"
              disabled={
                !deletePassword ||
                deleteEmail.toLowerCase() !== session.user.email.toLowerCase()
              }
              className="rounded-lg bg-rose-700 px-3 py-2 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-50"
            >
              Permanently close my login
            </button>
          </form>
        </section>
      </div>
    );
  }

  return (
    <div>
      <PageHeader
        title="Workspace, Team & Security Settings"
        description="Multi-tenant configuration, invitations, configurable 7-role RBAC permissions & immutable audit logs"
        actions={
          !closing &&
          can("workspace:users") && (
            <button
              type="button"
              onClick={() => setInviteOpen(true)}
              className="op-btn-primary text-xs"
            >
              <UserPlus className="h-3.5 w-3.5" /> Invite Member
            </button>
          )
        }
      />

      {closing && (
        <div
          role="alert"
          className="my-3 rounded-xl border border-amber-300 bg-amber-50 p-4 text-xs text-amber-950 dark:border-amber-800 dark:bg-amber-950/40 dark:text-amber-100"
        >
          <strong>Workspace closure scheduled.</strong> Purge becomes eligible
          after{" "}
          {data.workspace.purgeAfter
            ? new Date(data.workspace.purgeAfter).toLocaleString()
            : "the grace period"}
          . Every member can export or close their individual account; only an
          owner can export workspace business data or cancel closure. Final
          erasure requires the separate migrator-run operator procedure.
        </div>
      )}

      {!closing && (
        <details className="op-card my-3 p-3 text-xs">
          <summary>Have an invitation to another workspace?</summary>
          <form
            className="mt-3 flex flex-wrap gap-2"
            onSubmit={async (e) => {
              e.preventDefault();
              try {
                await apiFetch("/api/workspace", {
                  method: "PATCH",
                  body: JSON.stringify({
                    action: "accept_invitation",
                    inviteCode: joinCode,
                  }),
                });
                setJoinCode("");
                await refreshSession();
              } catch (err) {
                toast(
                  err instanceof Error ? err.message : "Unable to join",
                  "error",
                );
              }
            }}
          >
            <input
              aria-label="Workspace invitation code"
              required
              type="password"
              autoComplete="one-time-code"
              className="op-input max-w-xs"
              value={joinCode}
              onChange={(e) => setJoinCode(e.target.value)}
            />
            <button className="op-btn-secondary">Accept and switch</button>
          </form>
        </details>
      )}
      <SectionTabs
        tabs={
          closing
            ? [{ id: "privacy", label: "Privacy & Data" }]
            : [
                { id: "workspace", label: "Workspace Config" },
                {
                  id: "team",
                  label: "Team & Invites",
                  count: data.members.length,
                },
                { id: "rbac", label: "Role Permissions (RBAC)" },
                { id: "account", label: "My Account & Notifications" },
                { id: "privacy", label: "Privacy & Data" },
                ...(can("workspace:audit")
                  ? [
                      {
                        id: "audit",
                        label: "Audit Trail",
                        count: data.auditLogs.length,
                      },
                    ]
                  : []),
              ]
        }
        active={visibleTab}
        onChange={setTab}
      />

      {visibleTab === "workspace" && (
        <form
          onSubmit={saveWorkspace}
          className="op-card max-w-2xl p-6 space-y-4"
        >
          <div className="grid gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="settings-field-1" className="op-label">
                Workspace Name
              </label>
              <input
                id="settings-field-1"
                required
                value={wsForm.name}
                onChange={(e) => setWsForm({ ...wsForm, name: e.target.value })}
                className="op-input"
              />
            </div>
            <div>
              <label htmlFor="settings-field-2" className="op-label">
                Industry
              </label>
              <input
                id="settings-field-2"
                value={wsForm.industry}
                onChange={(e) =>
                  setWsForm({ ...wsForm, industry: e.target.value })
                }
                className="op-input"
              />
            </div>
          </div>
          <div className="grid gap-4 sm:grid-cols-3">
            <div>
              <label htmlFor="settings-field-3" className="op-label">
                Currency
              </label>
              <select
                id="settings-field-3"
                disabled
                title="Historical records use this currency"
                value={wsForm.currency}
                onChange={(e) =>
                  setWsForm({ ...wsForm, currency: e.target.value })
                }
                className="op-input"
              >
                <option value="INR">INR (₹)</option>
                <option value="USD">USD ($)</option>
                <option value="GBP">GBP (£)</option>
                <option value="EUR">EUR (€)</option>
                <option value="SGD">SGD (S$)</option>
                <option value="CAD">CAD</option>
                <option value="AUD">AUD</option>
                <option value="AED">AED</option>
              </select>
            </div>
            <div>
              <label htmlFor="settings-field-4" className="op-label">
                Jurisdiction
              </label>
              <select
                id="settings-field-4"
                value={wsForm.jurisdiction}
                onChange={(e) =>
                  setWsForm({ ...wsForm, jurisdiction: e.target.value })
                }
                className="op-input"
              >
                <option value="IN">India (IN)</option>
                <option value="US">United States (US)</option>
                <option value="GB">United Kingdom (GB)</option>
                <option value="SG">Singapore (SG)</option>
                <option value="CA">Canada</option>
                <option value="AU">Australia</option>
                <option value="AE">UAE (AE)</option>
              </select>
            </div>
            <div>
              <label htmlFor="settings-field-5" className="op-label">
                GSTIN / Tax ID
              </label>
              <input
                id="settings-field-5"
                value={wsForm.taxId}
                onChange={(e) =>
                  setWsForm({ ...wsForm, taxId: e.target.value })
                }
                className="op-input font-mono text-xs"
              />
            </div>
          </div>
          <div>
            <label htmlFor="settings-field-6" className="op-label">
              Registered Business Address
            </label>
            <input
              id="settings-field-6"
              value={wsForm.address}
              onChange={(e) =>
                setWsForm({ ...wsForm, address: e.target.value })
              }
              className="op-input"
            />
          </div>
          {can("workspace:manage") && (
            <button type="submit" className="op-btn-primary text-xs">
              <Save className="h-3.5 w-3.5" /> Save Workspace Settings
            </button>
          )}
        </form>
      )}

      {visibleTab === "team" && (
        <div className="space-y-6">
          <div className="op-card overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-900/50">
                <tr>
                  <th className="px-4 py-3">Member</th>
                  <th className="px-4 py-3">Assigned Role</th>
                  <th className="px-4 py-3">Status</th>
                  {session?.role === "owner" && (
                    <th className="px-4 py-3">Ownership</th>
                  )}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 text-xs dark:divide-slate-800">
                {data.members.map((m) => (
                  <tr key={m.id}>
                    <td className="px-4 py-3">
                      <div className="font-semibold text-slate-900 dark:text-white">
                        {m.fullName}
                      </div>
                      <div className="text-slate-500">{m.email}</div>
                    </td>
                    <td className="px-4 py-3">
                      {can("workspace:users") && m.role !== "owner" ? (
                        <select
                          value={m.role}
                          onChange={(e) =>
                            changeMemberRole(
                              m.id,
                              e.target.value as WorkspaceRole,
                            )
                          }
                          className="op-input w-auto text-xs py-1"
                        >
                          {data.allRoles
                            .filter((r) => r.id !== "owner")
                            .map((r) => (
                              <option key={r.id} value={r.id}>
                                {r.label}
                              </option>
                            ))}
                        </select>
                      ) : (
                        <StatusPill status={m.role} />
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <StatusPill status={m.status} />
                    </td>
                    {session?.role === "owner" && (
                      <td className="px-4 py-3">
                        {m.userId !== session.user.id &&
                        m.status === "active" &&
                        m.accountStatus === "active" &&
                        m.emailVerified ? (
                          <button
                            type="button"
                            className="op-btn-secondary px-2 py-1 text-[11px]"
                            onClick={() => setTransferTarget(m)}
                          >
                            Make owner
                          </button>
                        ) : (
                          <span className="text-slate-400">—</span>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {data.invitations.length > 0 && (
            <div className="op-card p-5">
              <h3 className="mb-3 text-sm font-semibold">
                Pending & Historical Invitations
              </h3>
              <div className="divide-y divide-slate-100 text-xs dark:divide-slate-800">
                {data.invitations.map((inv) => (
                  <div
                    key={inv.id}
                    className="flex items-center justify-between py-2.5"
                  >
                    <div>
                      <strong>{inv.email}</strong> · Role:{" "}
                      <span className="capitalize">
                        {inv.role.replace("_", " ")}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <StatusPill status={inv.status} />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {visibleTab === "rbac" && (
        <div className="op-card p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap gap-1.5">
              {data.allRoles.map((r) => (
                <button
                  key={r.id}
                  type="button"
                  onClick={() => setSelectedRole(r.id)}
                  className={`rounded-lg px-3 py-1.5 text-xs font-medium ${
                    selectedRole === r.id
                      ? "bg-slate-900 text-white dark:bg-indigo-600"
                      : "border border-slate-200 text-slate-600 dark:border-slate-800 dark:text-slate-300"
                  }`}
                >
                  {r.label}
                </button>
              ))}
            </div>
            {session?.role === "owner" && selectedRole !== "owner" && (
              <button
                type="button"
                onClick={saveMatrix}
                className="op-btn-primary text-xs"
              >
                <Save className="h-3.5 w-3.5" /> Save Role Matrix
              </button>
            )}
          </div>

          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {data.allPermissions.map((perm) => {
              const checked =
                selectedRole === "owner" ||
                (matrix[selectedRole] || []).includes(perm);
              return (
                <label
                  key={perm}
                  className="flex items-center justify-between rounded-lg border border-slate-200 px-3 py-2 text-xs dark:border-slate-800"
                >
                  <span className="font-mono text-[11px]">{perm}</span>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={
                      session?.role !== "owner" ||
                      selectedRole === "owner" ||
                      perm === "workspace:billing"
                    }
                    onChange={() => togglePerm(perm)}
                    className="h-4 w-4 rounded accent-indigo-600"
                  />
                </label>
              );
            })}
          </div>
        </div>
      )}

      {visibleTab === "account" && (
        <form onSubmit={saveAccount} className="op-card max-w-xl p-6 space-y-4">
          <div>
            <label htmlFor="settings-field-7" className="op-label">
              Full Name
            </label>
            <input
              id="settings-field-7"
              required
              value={acctName}
              onChange={(e) => setAcctName(e.target.value)}
              className="op-input"
            />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <div>
              <label htmlFor="settings-field-8" className="op-label">
                Current Password (to change)
              </label>
              <input
                id="settings-field-8"
                type="password"
                value={curPwd}
                onChange={(e) => setCurPwd(e.target.value)}
                className="op-input"
              />
            </div>
            <div>
              <label htmlFor="settings-field-9" className="op-label">
                New Password
              </label>
              <input
                id="settings-field-9"
                type="password"
                value={newPwd}
                onChange={(e) => setNewPwd(e.target.value)}
                className="op-input"
              />
            </div>
          </div>

          <div className="space-y-2 border-t border-slate-100 pt-3 dark:border-slate-800">
            <div className="text-xs font-semibold">
              Notification Preferences
            </div>
            {(
              [
                ["inApp", "In-app notification center"],
                ["email", "Email notifications (when SMTP configured)"],
                ["invoiceAlerts", "Overdue invoice & payment reminders"],
                ["leadAlerts", "New CRM lead & pipeline updates"],
                ["stockAlerts", "Low inventory threshold alerts"],
                ["hrAlerts", "Leave & payroll notifications"],
              ] as const
            ).map(([k, label]) => (
              <label
                key={k}
                className="flex items-center justify-between text-xs text-slate-700 dark:text-slate-300"
              >
                <span>{label}</span>
                <input
                  type="checkbox"
                  checked={prefs[k]}
                  onChange={(e) =>
                    setPrefs({ ...prefs, [k]: e.target.checked })
                  }
                  className="h-4 w-4 rounded accent-indigo-600"
                />
              </label>
            ))}
          </div>

          <button type="submit" className="op-btn-primary text-xs">
            Update Account
          </button>
        </form>
      )}

      {visibleTab === "privacy" && (
        <div className="max-w-3xl space-y-5 pb-8">
          <section className="op-card p-5 space-y-3">
            <h2 className="text-sm font-semibold">Portable data exports</h2>
            <p className="text-xs leading-5 text-slate-600 dark:text-slate-300">
              Exports are read-only NDJSON snapshots with fixed field
              allowlists, record counts, timestamps and a SHA-256 completion
              manifest. Account exports contain your identity and self-service
              records across eligible workspaces. Workspace exports contain only
              modules your current role may access. Passwords, tokens, provider
              secrets and raw file bytes are never included; accessible
              documents have metadata and SHA-256 checksums.
            </p>
            <div>
              <label htmlFor="privacy-export-password" className="op-label">
                Current password (required for either export)
              </label>
              <input
                id="privacy-export-password"
                type="password"
                autoComplete="current-password"
                value={privacyPassword}
                onChange={(e) => setPrivacyPassword(e.target.value)}
                className="op-input max-w-sm"
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                disabled={exportBusy !== null}
                onClick={() => downloadExport("account")}
                className="op-btn-secondary text-xs"
              >
                {exportBusy === "account"
                  ? "Verifying…"
                  : "Export my account data"}
              </button>
              <button
                type="button"
                disabled={exportBusy !== null}
                onClick={() => downloadExport("workspace")}
                className="op-btn-primary text-xs"
              >
                {exportBusy === "workspace"
                  ? "Verifying…"
                  : "Export authorized workspace data"}
              </button>
            </div>
            <p className="text-[11px] text-slate-500">
              The browser verifies every sequence number, dataset count and
              digest before saving. Use a streaming NDJSON API client for
              exports too large for browser memory. Backup and
              external-subprocessor copies are not part of this primary-database
              export.
            </p>
          </section>

          {session?.role === "owner" && (
            <section className="op-card border-amber-200 p-5 space-y-3 dark:border-amber-900">
              <h2 className="text-sm font-semibold">Workspace closure</h2>
              <p className="text-xs leading-5 text-slate-600 dark:text-slate-300">
                Closure starts a 30-day grace period, revokes existing sessions
                and invitations, restricts members to account self-service,
                disables workflows and cancels queued workspace mail. Finance
                and audit records are retained during the grace period. A legal
                hold blocks final purge. No hosted subscription, backup or
                external-provider deletion is implied.
              </p>
              {!closing && (
                <div>
                  <label htmlFor="closure-slug" className="op-label">
                    Type workspace slug: <code>{data.workspace.slug}</code>
                  </label>
                  <input
                    id="closure-slug"
                    value={closureSlug}
                    onChange={(e) => setClosureSlug(e.target.value)}
                    className="op-input max-w-sm font-mono text-xs"
                  />
                </div>
              )}
              <div>
                <label htmlFor="closure-password" className="op-label">
                  Owner password
                </label>
                <input
                  id="closure-password"
                  type="password"
                  autoComplete="current-password"
                  value={closurePassword}
                  onChange={(e) => setClosurePassword(e.target.value)}
                  className="op-input max-w-sm"
                />
              </div>
              {closing ? (
                <button
                  type="button"
                  disabled={!closurePassword}
                  onClick={() => changeWorkspaceClosure("cancel_closure")}
                  className="op-btn-secondary text-xs"
                >
                  Cancel workspace closure
                </button>
              ) : (
                <button
                  type="button"
                  disabled={
                    !closurePassword || closureSlug !== data.workspace.slug
                  }
                  onClick={() => changeWorkspaceClosure("request_closure")}
                  className="rounded-lg bg-amber-700 px-3 py-2 text-xs font-semibold text-white hover:bg-amber-800 disabled:opacity-50"
                >
                  Schedule workspace closure
                </button>
              )}
            </section>
          )}

          <section className="op-card border-rose-200 p-5 space-y-3 dark:border-rose-900">
            <h2 className="text-sm font-semibold text-rose-700 dark:text-rose-300">
              Delete my individual account
            </h2>
            <p className="text-xs leading-5 text-slate-600 dark:text-slate-300">
              This tombstones your login, revokes every session and membership,
              revokes invitations sent to your address, cancels queued mail and
              scrubs direct notifications and AI conversations. It does not
              erase statutory finance/audit/employment records or other
              tenant-controller business history. If you solely own an active
              workspace, transfer ownership or schedule its closure first.
            </p>
            <form onSubmit={closeAccount} className="space-y-3">
              <div>
                <label htmlFor="delete-account-email" className="op-label">
                  Type your account email: <code>{session?.user.email}</code>
                </label>
                <input
                  id="delete-account-email"
                  type="email"
                  required
                  autoComplete="off"
                  value={deleteEmail}
                  onChange={(e) => setDeleteEmail(e.target.value)}
                  className="op-input max-w-sm"
                />
              </div>
              <div>
                <label htmlFor="delete-account-password" className="op-label">
                  Current password
                </label>
                <input
                  id="delete-account-password"
                  type="password"
                  required
                  autoComplete="current-password"
                  value={deletePassword}
                  onChange={(e) => setDeletePassword(e.target.value)}
                  className="op-input max-w-sm"
                />
              </div>
              <button
                type="submit"
                disabled={
                  !deletePassword ||
                  deleteEmail.toLowerCase() !==
                    session?.user.email.toLowerCase()
                }
                className="rounded-lg bg-rose-700 px-3 py-2 text-xs font-semibold text-white hover:bg-rose-800 disabled:opacity-50"
              >
                Permanently close my login
              </button>
            </form>
          </section>
        </div>
      )}

      {visibleTab === "audit" && (
        <div className="op-card overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-slate-200 bg-slate-50/70 text-xs font-medium text-slate-500 dark:border-slate-800 dark:bg-slate-900/50">
              <tr>
                <th className="px-4 py-3">Timestamp</th>
                <th className="px-4 py-3">Actor</th>
                <th className="px-4 py-3">Module / Action</th>
                <th className="px-4 py-3">Summary</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 text-xs dark:divide-slate-800">
              {data.auditLogs.map((log) => (
                <tr key={log.id}>
                  <td className="px-4 py-2.5 text-slate-500 tabular whitespace-nowrap">
                    {new Date(log.createdAt).toLocaleString()}
                  </td>
                  <td className="px-4 py-2.5 font-medium">{log.actorName}</td>
                  <td className="px-4 py-2.5 font-mono text-[11px] text-indigo-600 dark:text-indigo-400">
                    {log.action}
                  </td>
                  <td className="px-4 py-2.5">{log.summary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        open={transferTarget !== null}
        onClose={() => {
          setTransferTarget(null);
          setTransferPassword("");
        }}
        title="Transfer workspace ownership"
        subtitle={`Make ${transferTarget?.fullName || "this member"} owner; you become Administrator.`}
      >
        <form onSubmit={transferOwnership} className="space-y-3">
          <p className="text-xs leading-5 text-slate-600 dark:text-slate-300">
            The new owner receives billing, security and lifecycle control. Both
            users&apos; workspace sessions are refreshed.
          </p>
          <div>
            <label htmlFor="transfer-password" className="op-label">
              Current owner password
            </label>
            <input
              id="transfer-password"
              type="password"
              required
              autoComplete="current-password"
              value={transferPassword}
              onChange={(e) => setTransferPassword(e.target.value)}
              className="op-input"
            />
          </div>
          <div className="flex justify-end gap-2">
            <button
              type="button"
              className="op-btn-secondary"
              onClick={() => setTransferTarget(null)}
            >
              Cancel
            </button>
            <button type="submit" className="op-btn-primary">
              Transfer ownership
            </button>
          </div>
        </form>
      </Modal>

      {/* Invite Member Modal */}
      <Modal
        open={inviteOpen}
        onClose={() => setInviteOpen(false)}
        title="Invite Workspace Member"
        subtitle="Generates a single-use SHA-256 verified workspace invitation code"
      >
        <form onSubmit={sendInvite} className="space-y-3">
          <div>
            <label htmlFor="settings-field-10" className="op-label">
              Invitee Email
            </label>
            <input
              id="settings-field-10"
              type="email"
              required
              value={invEmail}
              onChange={(e) => setInvEmail(e.target.value)}
              placeholder="colleague@company.in"
              className="op-input"
            />
          </div>
          <div>
            <label htmlFor="settings-field-11" className="op-label">
              Role
            </label>
            <select
              id="settings-field-11"
              value={invRole}
              onChange={(e) => setInvRole(e.target.value as WorkspaceRole)}
              className="op-input"
            >
              {data.allRoles
                .filter((r) => r.id !== "owner")
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.label} — {r.description}
                  </option>
                ))}
            </select>
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={() => setInviteOpen(false)}
              className="op-btn-secondary"
            >
              Cancel
            </button>
            <button type="submit" className="op-btn-primary">
              Generate Invitation
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
