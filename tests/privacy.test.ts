import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
import { after, before, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "pg";
import { db, pool } from "../src/db";
import {
  aiMessages,
  auditLogs,
  customers,
  documents,
  employees,
  invoices,
  mailJobs,
  notifications,
  projects,
  purchaseOrders,
  sessions,
  subscriptionInvoices,
  tenants,
  transactions,
  users,
  vendors,
  workspaceInvitations,
  workspaceMembers,
  workflowExecutions,
  workflows,
  type WorkspaceRole,
} from "../src/db/schema";
import {
  withTenantScope,
  withTenantScopeBoundary,
} from "../src/db/tenant-context";
import { getAuthContext, requireAuth, type AuthContext } from "../src/lib/auth";
import { deliverMail } from "../src/lib/mail-worker";
import {
  createPrivacyExportResponse,
  type PrivacyExportControls,
} from "../src/lib/privacy-export";
import { deleteAccount } from "../src/lib/privacy-lifecycle";
import { encryptSecret, sha256 } from "../src/lib/security";
import { assertPrivateFixture, fixtureCode } from "./fixture-mail";
import { makeClient, type TestClient } from "./http-client";

const exec = promisify(execFile);
const BASE_URL = process.env.TEST_BASE_URL || "http://127.0.0.1:3000";
const PASSWORD = "PrivacyPass!2026";
const tag = randomUUID().slice(0, 8);

/** Free is spec'd at 1 seat (drizzle/0019); multi-member fixtures run as business. */
async function upgradeFixtureWorkspace(email: string) {
  const res = await pool.query(
    `update tenants set plan='business', subscription_status='active',
 plan_entitlements = null, paid_through = now() + interval '30 days'
     where id in (select s.active_tenant_id from sessions s
                  join users u on u.id = s.user_id
                  where u.email = $1 and s.active_tenant_id is not null)`,
    [email],
  );
  assert.ok((res.rowCount ?? 0) >= 1, `fixture workspace for ${email} upgraded`);
}

/**
 * Closure/purge paths refuse to run while a paid-through period is active.
 * Multi-member fixtures are upgraded to a paid plan for seat limits, so drop
 * back to an unpaid state right before lifecycle (closure/purge) assertions —
 * members already added keep their seats because capacity is only checked when
 * members or invitations are created.
 */
async function unpayFixtureWorkspace(email: string) {
  const res = await pool.query(
    `update tenants set paid_through = null, subscription_status = 'free',
 plan_entitlements = null
     where id in (select s.active_tenant_id from sessions s
                  join users u on u.id = s.user_id
                  where u.email = $1 and s.active_tenant_id is not null)`,
    [email],
  );
  assert.ok((res.rowCount ?? 0) >= 1, `fixture workspace for ${email} unpaid`);
}
const ips = new WeakMap<TestClient, string>();
let nextIp = 1;

function newClient(): TestClient {
  const client = makeClient(BASE_URL);
  const ip = `10.254.${Math.floor(nextIp / 250)}.${(nextIp % 250) + 1}`;
  nextIp += 1;
  ips.set(client, ip);
  const request = client.request.bind(client);
  client.request = (path, init = {}) => {
    const headers = new Headers(init.headers || {});
    headers.set("x-real-ip", ip);
    return request(path, { ...init, headers });
  };
  return client;
}

async function assertSession(client: TestClient, email: string) {
  const response = await client.request<{
    authenticated: boolean;
    user: { email: string; emailVerified: boolean };
    workspaces: unknown[];
    permissions: string[];
  }>("/api/auth/me");
  assert.equal(response.status, 200);
  assert.equal(response.data.authenticated, true);
  assert.equal(response.data.user.email, email);
  assert.equal(response.data.user.emailVerified, false);
  assert.ok(response.data.workspaces.length > 0);
  assert.ok(response.data.permissions.includes("dashboard:view"));
}

async function register(
  client: TestClient,
  email: string,
  workspace: string,
  inviteCode?: string,
) {
  const response = await client.request("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName: `Privacy ${email.split("@")[0]}`,
      email,
      password: PASSWORD,
      workspaceName: workspace,
      inviteCode,
    }),
  });
  assert.equal(response.status, 201, JSON.stringify(response.data));
  await assertSession(client, email);
  await upgradeFixtureWorkspace(email);
}

async function inviteMember(
  owner: TestClient,
  email: string,
  role: WorkspaceRole = "employee",
) {
  const invited = await owner.request("/api/workspace/members", {
    method: "POST",
    body: JSON.stringify({ email, role }),
  });
  assert.equal(invited.status, 201, JSON.stringify(invited.data));
  const code = await fixtureCode("invitation", email);
  const member = newClient();
  await register(member, email, "Ignored for invite", code);
  assert.equal(member.tenantId, owner.tenantId);
  return member;
}

interface ParsedExport {
  text: string;
  header: Record<string, unknown>;
  records: Array<{
    sequence: number;
    dataset: string;
    key: unknown;
    data: Record<string, unknown>;
  }>;
  manifest: {
    export_id: string;
    status: string;
    total_records: number;
    content_sha256: string;
    datasets: Array<{ name: string; rows: number; chunks: number }>;
  };
}

const forbiddenColumns = new Set([
  "password_hash",
  "token_hash",
  "csrf_token",
  "verification_token_hash",
  "reset_token_hash",
  "ai_api_key_encrypted",
  "stripe_customer_id",
  "subscription_id",
  "charge_id",
  "content_base64",
  "text_preview",
  "payload",
  "response_body",
  "invite_code",
  "trigger_payload",
  "step_logs",
  "error_message",
  "tokens_used",
  "provider",
]);

function assertNoForbiddenColumns(value: unknown, allowOwnIp: boolean) {
  if (!value || typeof value !== "object") return;
  for (const [key, nested] of Object.entries(value)) {
    assert.ok(!forbiddenColumns.has(key), `Forbidden export column: ${key}`);
    if (!allowOwnIp) assert.notEqual(key, "ip_address");
    assertNoForbiddenColumns(nested, allowOwnIp);
  }
}

function parseExport(
  text: string,
  scope: "account" | "workspace",
): ParsedExport {
  assert.ok(text.endsWith("\n"));
  const lines = text.slice(0, -1).split("\n");
  const header = JSON.parse(lines[0]);
  const manifest = JSON.parse(lines.at(-1)!);
  assert.equal(header.type, "export_header");
  assert.equal(header.scope, scope);
  assert.equal(header.export_id, manifest.export_id);
  assert.equal(manifest.type, "manifest");
  assert.equal(manifest.status, "complete");
  const digest = createHash("sha256")
    .update(
      lines
        .slice(0, -1)
        .map((line) => `${line}\n`)
        .join(""),
      "utf8",
    )
    .digest("hex");
  assert.equal(manifest.content_sha256, digest);
  const records = lines.slice(1, -1).map((line) => JSON.parse(line));
  const counts = new Map<string, number>();
  records.forEach((record, index) => {
    assert.equal(record.type, "record");
    assert.equal(record.sequence, index + 1);
    counts.set(record.dataset, (counts.get(record.dataset) || 0) + 1);
    assertNoForbiddenColumns(record.data, scope === "account");
  });
  assert.equal(records.length, manifest.total_records);
  for (const dataset of manifest.datasets) {
    assert.equal(dataset.rows, counts.get(dataset.name) || 0, dataset.name);
    assert.ok(dataset.chunks <= dataset.rows || dataset.rows === 0);
  }
  return { text, header, records, manifest };
}

async function exportApi(client: TestClient, scope: "account" | "workspace") {
  const response = await fetch(
    `${BASE_URL}${scope === "account" ? "/api/auth/export" : "/api/workspace/export"}`,
    {
      method: "POST",
      headers: {
        Cookie: client.cookie,
        "x-csrf-token": client.csrfToken,
        "x-real-ip": ips.get(client)!,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ currentPassword: PASSWORD }),
    },
  );
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type") || "", /x-ndjson/);
  assert.match(response.headers.get("cache-control") || "", /no-store/);
  return parseExport(await response.text(), scope);
}

async function contextFor(client: TestClient): Promise<AuthContext> {
  const request = new Request(`${BASE_URL}/api/workspace/export`, {
    method: "POST",
    headers: {
      Cookie: client.cookie,
      "x-csrf-token": client.csrfToken,
      "x-real-ip": ips.get(client)!,
    },
  });
  return requireAuth(request);
}

async function directExport(
  client: TestClient,
  scope: "account" | "workspace",
  controls: PrivacyExportControls,
) {
  return withTenantScopeBoundary(async () => {
    const ctx = await contextFor(client);
    return createPrivacyExportResponse({ scope, ctx, controls });
  })();
}

async function userId(email: string): Promise<number> {
  const [row] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email));
  return row.id;
}

async function addCustomer(tenantId: number, name: string, email: string) {
  return withTenantScope({ tenantId }, async () => {
    const [row] = await db
      .insert(customers)
      .values({ tenantId, name, company: "Privacy Fixtures", email })
      .returning({ id: customers.id });
    return row.id;
  });
}

async function insertDocument(
  tenantId: number,
  visibility: string,
  marker: string,
) {
  return withTenantScope({ tenantId }, async () => {
    const bytes = Buffer.from(`RAW_DOCUMENT_CANARY:${marker}`);
    const [doc] = await db
      .insert(documents)
      .values({
        tenantId,
        title: `Doc ${marker}`,
        fileName: `${marker}.txt`,
        mimeType: "text/plain",
        sizeBytes: bytes.length,
        visibility,
        contentBase64: bytes.toString("base64"),
        textPreview: `TEXT_PREVIEW_CANARY:${marker}`,
        uploaderName: "Privacy fixture",
      })
      .returning({ id: documents.id });
    return {
      id: doc.id,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
  });
}

async function assertNoIdleTransactions() {
  const result = await pool.query<{ count: string }>(
    "select count(*)::text as count from pg_stat_activity where datname=current_database() and usename=current_user and state='idle in transaction'",
  );
  assert.equal(Number(result.rows[0].count), 0);
}

function migratorDsn() {
  const direct = process.env.MIGRATOR_DATABASE_URL?.trim();
  const file = process.env.OPSPILOT_TEST_MIGRATOR_DSN_FILE?.trim();
  const dsn = direct || (file ? readFileSync(file, "utf8").trim() : "");
  assert.ok(
    dsn,
    "Set MIGRATOR_DATABASE_URL or OPSPILOT_TEST_MIGRATOR_DSN_FILE for the purge boundary rehearsal.",
  );
  const runtime = new URL(process.env.DATABASE_URL || "about:blank");
  const migrator = new URL(dsn);
  for (const url of [runtime, migrator]) {
    assert.ok(
      ["127.0.0.1", "localhost"].includes(url.hostname) &&
        url.pathname.endsWith("_test"),
      "Privacy migration fixtures must use the same loopback *_test database.",
    );
  }
  assert.equal(migrator.hostname, runtime.hostname);
  assert.equal(migrator.port || "5432", runtime.port || "5432");
  assert.equal(migrator.pathname, runtime.pathname);
  assert.equal(migrator.username, "opspilot_migrator");
  assert.notEqual(migrator.username, runtime.username);
  return dsn;
}

before(() => {
  assertPrivateFixture();
  assert.equal(
    process.env.TRUST_PROXY,
    "1",
    "Set TRUST_PROXY=1 for isolated fixture IP rate limits.",
  );
  migratorDsn();
});

after(async () => {
  await pool.end();
});

test("Privacy export: 530-row keyset, digest/manifest, document hashes, snapshot and stream cleanup", async () => {
  const owner = newClient();
  const other = newClient();
  const email = `export-owner-${tag}@example.test`;
  await register(owner, email, `Export ${tag}`);
  await register(other, `export-other-${tag}@example.test`, `Other ${tag}`);
  await addCustomer(
    other.tenantId,
    "CROSS_TENANT_PRIVACY_CANARY",
    `cross-${tag}@example.test`,
  );
  await withTenantScope({ tenantId: owner.tenantId }, async () => {
    for (let offset = 0; offset < 530; offset += 106) {
      await db.insert(customers).values(
        Array.from({ length: 106 }, (_, i) => {
          const n = offset + i;
          return {
            tenantId: owner.tenantId,
            name: `Export Customer ${String(n).padStart(3, "0")}`,
            company: "Bounded Export Ltd",
            email: `export-${tag}-${n}@example.test`,
          };
        }),
      );
    }
  });
  const docs = [] as Array<{ id: number; sha256: string }>;
  for (const visibility of ["workspace", "hr_only", "finance_only"])
    docs.push(
      await insertDocument(owner.tenantId, visibility, `${tag}-${visibility}`),
    );
  const aiSecret = `sk-privacy-canary-${tag}`;
  const configured = await owner.request("/api/workspace", {
    method: "PATCH",
    body: JSON.stringify({
      action: "update_ai",
      aiProvider: "deterministic",
      aiApiKey: aiSecret,
    }),
  });
  assert.equal(configured.status, 200);

  const exported = await exportApi(owner, "workspace");
  const customerRows = exported.records.filter(
    (r) => r.dataset === "customers",
  );
  assert.equal(customerRows.length, 530);
  assert.deepEqual(
    customerRows.map((r) => r.key),
    [...customerRows.map((r) => Number(r.key))].sort((a, b) => a - b),
  );
  assert.equal(new Set(customerRows.map((r) => r.key)).size, 530);
  assert.equal(
    exported.manifest.datasets.find((d) => d.name === "customers")?.chunks,
    2,
  );
  const exportedDocs = exported.records.filter(
    (r) => r.dataset === "document_metadata",
  );
  assert.equal(exportedDocs.length, 3);
  for (const doc of docs)
    assert.equal(
      exportedDocs.find((r) => r.key === doc.id)?.data.content_sha256,
      doc.sha256,
    );
  assert.ok(!exported.text.includes("CROSS_TENANT_PRIVACY_CANARY"));
  assert.ok(!exported.text.includes("RAW_DOCUMENT_CANARY"));
  assert.ok(!exported.text.includes("TEXT_PREVIEW_CANARY"));
  assert.ok(!exported.text.includes(aiSecret));
  assert.ok(!exported.text.includes(owner.csrfToken));
  assert.ok(!exported.text.includes(owner.cookie.split("=")[1]));

  // The dedicated REPEATABLE READ snapshot is established before Response return.
  const snapshotResponse = await directExport(owner, "workspace", {
    batchSize: 75,
  });
  await addCustomer(
    owner.tenantId,
    "Committed after snapshot",
    `after-${tag}@example.test`,
  );
  const snapshot = parseExport(await snapshotResponse.text(), "workspace");
  assert.equal(
    snapshot.records.filter((r) => r.dataset === "customers").length,
    530,
  );
  assert.ok(!snapshot.text.includes("Committed after snapshot"));

  let failureClosed = "";
  const failedResponse = await directExport(owner, "workspace", {
    batchSize: 2,
    failAfterRecords: 5,
    onClose: (reason) => {
      failureClosed = reason;
    },
  });
  const failedLines = (await failedResponse.text())
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  assert.equal(failedLines.at(-1).type, "export_error");
  assert.equal(failedLines.at(-1).status, "incomplete");
  assert.ok(!failedLines.some((line) => line.type === "manifest"));
  assert.equal(failureClosed, "error");
  await assertNoIdleTransactions();

  let cancelClosed = "";
  let completed = false;
  const baselineConnections = pool.totalCount;
  const cancelResponse = await directExport(owner, "workspace", {
    batchSize: 2,
    onComplete: async () => {
      completed = true;
    },
    onClose: (reason) => {
      cancelClosed = reason;
    },
  });
  const reader = cancelResponse.body!.getReader();
  await reader.read(); // header
  await reader.cancel();
  assert.equal(cancelClosed, "cancelled");
  assert.equal(completed, false);
  assert.equal(pool.totalCount, baselineConnections);
  await assertNoIdleTransactions();
});

test("Privacy export: role/visibility scoping and multi-workspace self-only account export", async () => {
  const owner = newClient();
  const ownerEmail = `scope-owner-${tag}@example.test`;
  const salesEmail = `scope-sales-${tag}@example.test`;
  await register(owner, ownerEmail, `Scope ${tag}`);
  const tenantA = owner.tenantId;
  const sales = await inviteMember(owner, salesEmail, "salesperson");
  const salesId = await userId(salesEmail);
  await addCustomer(
    tenantA,
    "Authorized customer",
    `authorized-${tag}@example.test`,
  );
  await insertDocument(tenantA, "workspace", `${tag}-sales-visible`);
  await insertDocument(tenantA, "hr_only", `${tag}-sales-hidden`);
  await withTenantScope({ tenantId: tenantA, userId: salesId }, async () => {
    await db.insert(employees).values({
      tenantId: tenantA,
      employeeCode: `EMP-${tag}`,
      fullName: "Confidential Employee",
      email: `employee-${tag}@example.test`,
      department: "People",
      designation: "People Ops",
      joiningDate: "2026-01-01",
      confidentialNotes: "HR_CONFIDENTIAL_CANARY",
      baseSalaryCents: 900000,
    });
    await db.insert(transactions).values({
      tenantId: tenantA,
      entryNumber: `FIN-${tag}`,
      type: "income",
      direction: "credit",
      category: "Sales",
      amountCents: 1000,
      transactionDate: "2026-12-12",
      description: "FINANCE_CANARY",
      actorName: "Privacy fixture",
    });
    await db.insert(auditLogs).values({
      tenantId: tenantA,
      actorName: "Privacy fixture",
      action: "fixture.audit_canary",
      module: "privacy",
      entityType: "fixture",
      summary: "AUDIT_CANARY",
    });
    await db.insert(aiMessages).values({
      tenantId: tenantA,
      userId: salesId,
      role: "user",
      content: "Sales own AI prompt",
    });
    await db.insert(notifications).values([
      {
        tenantId: tenantA,
        userId: salesId,
        title: "Sales direct",
        message: "SALES_NOTIFICATION_CANARY",
      },
      {
        tenantId: tenantA,
        title: "Owner broadcast",
        message: "OTHER_NOTIFICATION_CANARY",
      },
    ]);
  });
  const scoped = await exportApi(sales, "workspace");
  const names = new Set(scoped.manifest.datasets.map((d) => d.name));
  for (const expected of ["customers", "document_metadata", "ai_messages"])
    assert.ok(names.has(expected));
  for (const excluded of [
    "transactions",
    "employees",
    "employee_compensation",
    "employee_confidential_notes",
    "audit_logs",
    "workspace_members",
    "workspace_invitations",
    "vendors",
    "workflows",
  ])
    assert.ok(!names.has(excluded), excluded);
  assert.equal(
    scoped.records.filter((r) => r.dataset === "document_metadata").length,
    1,
  );
  assert.ok(!scoped.text.includes("HR_CONFIDENTIAL_CANARY"));
  assert.ok(!scoped.text.includes("FINANCE_CANARY"));
  assert.ok(!scoped.text.includes("AUDIT_CANARY"));
  assert.ok(!scoped.text.includes(ownerEmail));

  await withTenantScope({ tenantId: tenantA, userId: salesId }, async () => {
    const [workspace] = await db
      .select({ rolePermissions: tenants.rolePermissions })
      .from(tenants)
      .where(eq(tenants.id, tenantA));
    await db
      .update(tenants)
      .set({
        rolePermissions: { ...workspace.rolePermissions, salesperson: [] },
      })
      .where(eq(tenants.id, tenantA));
  });
  const emptyPermissions = await exportApi(sales, "workspace");
  assert.deepEqual(emptyPermissions.header.datasets, [
    { name: "workspace_profile", permission: "authenticated" },
  ]);
  assert.deepEqual(
    emptyPermissions.manifest.datasets.map((dataset) => dataset.name),
    ["workspace_profile"],
  );

  const created = await sales.request("/api/workspace", {
    method: "PATCH",
    body: JSON.stringify({
      action: "create_workspace",
      name: `Sales Second ${tag}`,
    }),
  });
  assert.equal(created.status, 201);
  const tenantB = sales.tenantId;
  assert.notEqual(tenantB, tenantA);
  await addCustomer(
    tenantB,
    "TENANT_BUSINESS_DATA_CANARY",
    `business-${tag}@example.test`,
  );
  await withTenantScope({ tenantId: tenantB, userId: salesId }, () =>
    db.insert(notifications).values({
      tenantId: tenantB,
      userId: salesId,
      title: "Second direct",
      message: "SECOND_SELF_NOTIFICATION",
    }),
  );
  const account = await exportApi(sales, "account");
  const accountNames = new Set(account.manifest.datasets.map((d) => d.name));
  assert.ok(accountNames.has("account_profile"));
  assert.ok(accountNames.has(`workspace_${tenantA}.notifications`));
  assert.ok(accountNames.has(`workspace_${tenantB}.notifications`));
  assert.ok(
    ![...accountNames].some((name) =>
      /customers|transactions|audit_logs/.test(name),
    ),
  );
  assert.ok(account.text.includes("SALES_NOTIFICATION_CANARY"));
  assert.ok(account.text.includes("SECOND_SELF_NOTIFICATION"));
  assert.ok(!account.text.includes("OTHER_NOTIFICATION_CANARY"));
  assert.ok(!account.text.includes("TENANT_BUSINESS_DATA_CANARY"));
  assert.ok(!account.text.includes(ownerEmail));
  assert.equal(
    account.records.filter((r) => r.dataset === "account_profile").length,
    1,
  );

  const memberships = await withTenantScope({ tenantId: tenantA }, () =>
    db
      .select()
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.tenantId, tenantA),
          eq(workspaceMembers.userId, salesId),
        ),
      ),
  );
  const suspended = await owner.request("/api/workspace/members", {
    method: "PATCH",
    body: JSON.stringify({ memberId: memberships[0].id, status: "suspended" }),
  });
  assert.equal(suspended.status, 200);
  const afterSuspension = await exportApi(sales, "account");
  assert.ok(
    !afterSuspension.manifest.datasets.some((d) =>
      d.name.startsWith(`workspace_${tenantA}.`),
    ),
  );
  assert.ok(!afterSuspension.text.includes("SALES_NOTIFICATION_CANARY"));
  assert.match(
    JSON.stringify(afterSuspension.header.restricted_workspaces),
    new RegExp(`membership_suspended`),
  );
});

test("Account closure: rollback injection, sole-owner guard, transfer, revocation, tombstone and email separation", async () => {
  const account = newClient();
  const thirdOwner = newClient();
  const email = `delete-me-${tag}@example.test`;
  await register(account, email, `Delete A ${tag}`);
  const tenantA = account.tenantId;
  const memberA = await inviteMember(
    account,
    `successor-a-${tag}@example.test`,
    "manager",
  );
  const accountId = await userId(email);
  assert.equal(
    (await memberA.request<{ user: { emailVerified: boolean } }>("/api/auth/me"))
      .data.user.emailVerified,
    false,
  );
  const memberRowsA = await withTenantScope({ tenantId: tenantA }, () =>
    db
      .select()
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.tenantId, tenantA),
          sql`${workspaceMembers.userId} <> ${accountId}`,
        ),
      ),
  );

  const transferA = await account.request("/api/workspace/members", {
    method: "PATCH",
    body: JSON.stringify({
      action: "transfer_ownership",
      memberId: memberRowsA[0].id,
      currentPassword: PASSWORD,
    }),
  });
  assert.equal(transferA.status, 200, JSON.stringify(transferA.data));
  const second = await account.request("/api/workspace", {
    method: "PATCH",
    body: JSON.stringify({
      action: "create_workspace",
      name: `Delete B ${tag}`,
    }),
  });
  assert.equal(second.status, 201);
  // The session switched to the brand-new workspace; keep the multi-member
  // fixture above Free-plan seat limits there too.
  await upgradeFixtureWorkspace(email);
  const tenantB = account.tenantId;
  const blocked = await account.request("/api/auth/delete", {
    method: "POST",
    body: JSON.stringify({
      currentPassword: PASSWORD,
      confirmationEmail: email,
    }),
  });
  assert.equal(blocked.status, 409);
  assert.equal((await account.request("/api/auth/me")).status, 200);

  const memberB = await inviteMember(
    account,
    `successor-b-${tag}@example.test`,
    "manager",
  );
  const memberRowsB = await withTenantScope({ tenantId: tenantB }, () =>
    db
      .select()
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.tenantId, tenantB),
          sql`${workspaceMembers.userId} <> ${accountId}`,
        ),
      ),
  );
  const transferB = await account.request("/api/workspace/members", {
    method: "PATCH",
    body: JSON.stringify({
      action: "transfer_ownership",
      memberId: memberRowsB[0].id,
      currentPassword: PASSWORD,
    }),
  });
  assert.equal(transferB.status, 200);

  await register(thirdOwner, `third-owner-${tag}@example.test`, `Third ${tag}`);
  await inviteMember(
    thirdOwner,
    `transfer-limit-${tag}@example.test`,
    "manager",
  );
  const [limitedTarget] = await withTenantScope(
    { tenantId: thirdOwner.tenantId },
    () =>
      db
        .select({ id: workspaceMembers.id })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.role, "manager")),
  );
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const denied = await thirdOwner.request("/api/workspace/members", {
      method: "PATCH",
      body: JSON.stringify({
        action: "transfer_ownership",
        memberId: limitedTarget.id,
        currentPassword: "WrongPrivacyPass!2026",
      }),
    });
    assert.equal(denied.status, 403);
  }
  const throttled = await thirdOwner.request("/api/workspace/members", {
    method: "PATCH",
    body: JSON.stringify({
      action: "transfer_ownership",
      memberId: limitedTarget.id,
      currentPassword: PASSWORD,
    }),
  });
  assert.equal(throttled.status, 429);
  assert.equal((await thirdOwner.request("/api/auth/me")).status, 200);
  const externalInvite = await thirdOwner.request("/api/workspace/members", {
    method: "POST",
    body: JSON.stringify({ email, role: "manager" }),
  });
  assert.equal(externalInvite.status, 201);
  await db
    .update(users)
    .set({
      phone: "+919999999999",
      resetTokenHash: sha256(`reset-${tag}`),
      resetTokenExpiresAt: new Date(Date.now() + 60000),
    })
    .where(eq(users.id, accountId));
  for (const tenantId of [tenantA, tenantB]) {
    await withTenantScope({ tenantId, userId: accountId }, async () => {
      await db.insert(notifications).values({
        tenantId,
        userId: accountId,
        title: "PRIVATE_NOTIFICATION_CANARY",
        message: "erase me",
      });
      await db.insert(aiMessages).values({
        tenantId,
        userId: accountId,
        role: "user",
        content: "PRIVATE_AI_CANARY",
        structuredData: { private: true },
      });
      await db.insert(employees).values({
        tenantId,
        userId: accountId,
        employeeCode: `DEL-${tenantId}`,
        fullName: "Retained Employment Name",
        email,
        department: "Ops",
        designation: "Operator",
        joiningDate: "2026-01-01",
      });
      await db.insert(mailJobs).values({
        kind: "notification",
        payload: encryptSecret(
          JSON.stringify({ to: email, text: "MAIL_CANARY" }),
        ),
        recipientHash: sha256(email),
        userId: accountId,
        tenantId,
        expiresAt: new Date(Date.now() + 60000),
      });
    });
  }
  const secondSession = newClient();
  const login = await secondSession.request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email, password: PASSWORD }),
  });
  assert.equal(login.status, 200);
  const beforeSessions = await db
    .select({ id: sessions.id })
    .from(sessions)
    .where(eq(sessions.userId, accountId));
  assert.ok(beforeSessions.length >= 2);

  await withTenantScopeBoundary(async () => {
    const ctx = await contextFor(account);
    await assert.rejects(
      deleteAccount({
        ctx,
        currentPassword: PASSWORD,
        confirmationEmail: email,
        controls: { failAfterWorkspaces: 1 },
      }),
      /Injected account deletion failure/,
    );
  })();
  assert.equal(
    (await db.select().from(sessions).where(eq(sessions.userId, accountId)))
      .length,
    beforeSessions.length,
  );
  assert.equal(
    (await db.select().from(users).where(eq(users.id, accountId)))[0]
      .accountStatus,
    "active",
  );
  for (const tenantId of [tenantA, tenantB]) {
    await withTenantScope({ tenantId, userId: accountId }, async () => {
      const retained = await db
        .select()
        .from(notifications)
        .where(
          and(
            eq(notifications.tenantId, tenantId),
            eq(notifications.userId, accountId),
          ),
        );
      assert.ok(
        retained.some((n) => n.title === "PRIVATE_NOTIFICATION_CANARY"),
      );
    });
  }

  const deleted = await account.request("/api/auth/delete", {
    method: "POST",
    body: JSON.stringify({
      currentPassword: PASSWORD,
      confirmationEmail: email,
    }),
  });
  assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.equal((await secondSession.request("/api/auth/me")).status, 401);
  assert.equal(
    (
      await newClient().request("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email, password: PASSWORD }),
      })
    ).status,
    401,
  );
  const recovery = await newClient().request("/api/auth/password-reset", {
    method: "POST",
    body: JSON.stringify({ step: "request", email }),
  });
  assert.equal(recovery.status, 200);
  assert.equal(
    (
      await newClient().request("/api/auth/password-reset", {
        method: "POST",
        body: JSON.stringify({
          step: "confirm",
          token: `reset-${tag}`,
          newPassword: "NewPrivacyPass!2026",
        }),
      })
    ).status,
    400,
  );

  const [tombstone] = await db
    .select()
    .from(users)
    .where(eq(users.id, accountId));
  assert.equal(tombstone.accountStatus, "deleted");
  assert.ok(tombstone.deletedAt);
  assert.equal(tombstone.fullName, "Deleted user");
  assert.equal(tombstone.phone, null);
  assert.equal(tombstone.resetTokenHash, null);
  assert.ok(!tombstone.email.includes(email));
  assert.equal(
    (await db.select().from(sessions).where(eq(sessions.userId, accountId)))
      .length,
    0,
  );
  const externalPending = await withTenantScope(
    { tenantId: thirdOwner.tenantId },
    () =>
      db
        .select()
        .from(workspaceInvitations)
        .where(
          and(
            eq(workspaceInvitations.email, email),
            eq(workspaceInvitations.status, "pending"),
          ),
        ),
  );
  assert.equal(externalPending.length, 0);
  const routedMail = await db
    .select()
    .from(mailJobs)
    .where(eq(mailJobs.kind, "notification"));
  for (const job of routedMail.filter(
    (j) => j.finishedAt && j.status === "cancelled",
  )) {
    assert.equal(job.payload, null);
    assert.equal(job.recipientHash, null);
  }
  for (const tenantId of [tenantA, tenantB]) {
    await withTenantScope({ tenantId }, async () => {
      assert.equal(
        (
          await db
            .select()
            .from(workspaceMembers)
            .where(
              and(
                eq(workspaceMembers.tenantId, tenantId),
                eq(workspaceMembers.userId, accountId),
              ),
            )
        )[0].status,
        "deleted",
      );
      assert.ok(
        (
          await db
            .select()
            .from(notifications)
            .where(
              and(
                eq(notifications.tenantId, tenantId),
                eq(notifications.userId, accountId),
              ),
            )
        ).every((n) => n.title === "Deleted notification" && n.message === ""),
      );
      assert.ok(
        (
          await db
            .select()
            .from(aiMessages)
            .where(
              and(
                eq(aiMessages.tenantId, tenantId),
                eq(aiMessages.userId, accountId),
              ),
            )
        ).every(
          (m) =>
            m.content === "[Removed on account closure]" &&
            m.structuredData === null,
        ),
      );
      assert.equal(
        (
          await db
            .select()
            .from(employees)
            .where(
              and(
                eq(employees.tenantId, tenantId),
                eq(employees.employeeCode, `DEL-${tenantId}`),
              ),
            )
        )[0].userId,
        null,
      );
      assert.ok(
        (
          await db
            .select()
            .from(auditLogs)
            .where(eq(auditLogs.tenantId, tenantId))
        ).length > 0,
      );
    });
  }
  assert.equal((await memberA.request("/api/auth/me")).status, 401);
  assert.equal((await memberB.request("/api/auth/me")).status, 401);
  const successorLoginA = await memberA.request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({
      email: `successor-a-${tag}@example.test`,
      password: PASSWORD,
    }),
  });
  const successorLoginB = await memberB.request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({
      email: `successor-b-${tag}@example.test`,
      password: PASSWORD,
    }),
  });
  assert.equal(successorLoginA.status, 200);
  assert.equal(successorLoginA.data.role, "owner");
  assert.equal(successorLoginB.status, 200);
  assert.equal(successorLoginB.data.role, "owner");
  assert.equal((await thirdOwner.request("/api/auth/me")).status, 200);

  const fresh = newClient();
  await register(fresh, email, `Fresh identity ${tag}`);
  assert.notEqual(fresh.tenantId, tenantA);
  assert.notEqual(fresh.tenantId, tenantB);
  const freshId = await userId(email);
  assert.notEqual(freshId, accountId);
  const freshMemberships = await withTenantScope(
    { tenantId: fresh.tenantId, userId: freshId },
    () =>
      db
        .select()
        .from(workspaceMembers)
        .where(eq(workspaceMembers.userId, freshId)),
  );
  assert.equal(freshMemberships.length, 1);
});

test("Ownership concurrency: dual-owner deletion and transfer-vs-delete never strand a workspace", async () => {
  for (let round = 0; round < 4; round += 1) {
    const first = newClient();
    const firstEmail = `dual-a-${round}-${tag}@example.test`;
    const secondEmail = `dual-b-${round}-${tag}@example.test`;
    await register(first, firstEmail, `Dual ${round} ${tag}`);
    const second = await inviteMember(first, secondEmail, "manager");
    const secondId = await userId(secondEmail);
    await withTenantScope({ tenantId: first.tenantId }, () =>
      db
        .update(workspaceMembers)
        .set({ role: "owner" })
        .where(
          and(
            eq(workspaceMembers.tenantId, first.tenantId),
            eq(workspaceMembers.userId, secondId),
          ),
        ),
    );
    const [a, b] = await Promise.all([
      first.request("/api/auth/delete", {
        method: "POST",
        body: JSON.stringify({
          currentPassword: PASSWORD,
          confirmationEmail: firstEmail,
        }),
      }),
      second.request("/api/auth/delete", {
        method: "POST",
        body: JSON.stringify({
          currentPassword: PASSWORD,
          confirmationEmail: secondEmail,
        }),
      }),
    ]);
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    await withTenantScope({ tenantId: first.tenantId }, async () => {
      const owners = await db
        .select({ id: workspaceMembers.id })
        .from(workspaceMembers)
        .innerJoin(users, eq(users.id, workspaceMembers.userId))
        .where(
          and(
            eq(workspaceMembers.tenantId, first.tenantId),
            eq(workspaceMembers.role, "owner"),
            eq(workspaceMembers.status, "active"),
            eq(users.accountStatus, "active"),
          ),
        );
      assert.equal(owners.length, 1);
    });
  }

  for (let round = 0; round < 4; round += 1) {
    const owner = newClient();
    const ownerEmail = `race-owner-${round}-${tag}@example.test`;
    const targetEmail = `race-target-${round}-${tag}@example.test`;
    await register(owner, ownerEmail, `Race ${round} ${tag}`);
    const target = await inviteMember(owner, targetEmail, "employee");
    const targetId = await userId(targetEmail);
    const [membership] = await withTenantScope(
      { tenantId: owner.tenantId },
      () =>
        db
          .select()
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.tenantId, owner.tenantId),
              eq(workspaceMembers.userId, targetId),
            ),
          ),
    );
    const [transfer, deletion] = await Promise.all([
      owner.request("/api/workspace/members", {
        method: "PATCH",
        body: JSON.stringify({
          action: "transfer_ownership",
          memberId: membership.id,
          currentPassword: PASSWORD,
        }),
      }),
      target.request("/api/auth/delete", {
        method: "POST",
        body: JSON.stringify({
          currentPassword: PASSWORD,
          confirmationEmail: targetEmail,
        }),
      }),
    ]);
    assert.ok(transfer.status < 500 && deletion.status < 500);
    if (transfer.status === 200) assert.equal(deletion.status, 409);
    else {
      assert.ok([400, 409].includes(transfer.status));
      assert.equal(deletion.status, 200);
    }
    await withTenantScope({ tenantId: owner.tenantId }, async () => {
      const owners = await db
        .select({ id: workspaceMembers.id })
        .from(workspaceMembers)
        .innerJoin(users, eq(users.id, workspaceMembers.userId))
        .where(
          and(
            eq(workspaceMembers.tenantId, owner.tenantId),
            eq(workspaceMembers.role, "owner"),
            eq(workspaceMembers.status, "active"),
            eq(users.accountStatus, "active"),
          ),
        );
      assert.equal(owners.length, 1);
    });
  }
});

test("Workspace closure: owner lockdown, worker/mail suppression, export and reversible grace period", async () => {
  const owner = newClient();
  const ownerEmail = `closing-owner-${tag}@example.test`;
  const memberEmail = `closing-member-${tag}@example.test`;
  const pendingEmail = `closing-pending-${tag}@example.test`;
  await register(owner, ownerEmail, `Closing ${tag}`);
  const tenantId = owner.tenantId;
  const member = await inviteMember(owner, memberEmail, "employee");
  const memberId = await userId(memberEmail);
  assert.equal(
    (
      await owner.request("/api/workspace/members", {
        method: "POST",
        body: JSON.stringify({ email: pendingEmail, role: "employee" }),
      })
    ).status,
    201,
  );
  const pendingCode = await fixtureCode("invitation", pendingEmail);
  let workflowId = 0;
  await withTenantScope({ tenantId }, async () => {
    const [workflow] = await db
      .insert(workflows)
      .values({
        tenantId,
        name: "Closing guard",
        triggerEvent: "schedule.daily",
        scheduleExpression: "0 0 * * *",
        isEnabled: true,
        approvalStatus: "approved",
      })
      .returning({ id: workflows.id });
    workflowId = workflow.id;
    await db.insert(workflowExecutions).values({
      tenantId,
      workflowId,
      workflowName: "Closing guard",
      triggerEvent: "schedule.daily",
      status: "queued",
      runAfter: new Date(0),
    });
  });
  assert.equal(
    (
      await member.request("/api/workspace", {
        method: "PATCH",
        body: JSON.stringify({
          action: "request_closure",
          currentPassword: PASSWORD,
          confirmationSlug: "x",
        }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await owner.request("/api/workspace", {
        method: "PATCH",
        body: JSON.stringify({
          action: "request_closure",
          currentPassword: PASSWORD,
          confirmationSlug: "wrong",
        }),
      })
    ).status,
    400,
  );
  const workspace = await owner.request<{ workspace: { slug: string } }>(
    "/api/workspace",
  );
  await withTenantScope({ tenantId }, () =>
    db
      .update(tenants)
      .set({
        stripeCustomerId: `cus-closing-${tag}`,
        billingStatus: "canceling",
        paidThrough: new Date(Date.now() + 86_400_000),
      })
      .where(eq(tenants.id, tenantId)),
  );
  assert.equal(
    (
      await owner.request("/api/workspace", {
        method: "PATCH",
        body: JSON.stringify({
          action: "request_closure",
          currentPassword: PASSWORD,
          confirmationSlug: workspace.data.workspace.slug,
        }),
      })
    ).status,
    409,
  );
  await withTenantScope({ tenantId }, () =>
    db
      .update(tenants)
      .set({ billingStatus: "canceled", paidThrough: null })
      .where(eq(tenants.id, tenantId)),
  );
  const closed = await owner.request("/api/workspace", {
    method: "PATCH",
    body: JSON.stringify({
      action: "request_closure",
      currentPassword: PASSWORD,
      confirmationSlug: workspace.data.workspace.slug,
    }),
  });
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  // Closure revokes existing member sessions. A newly authenticated member
  // receives only restricted account self-service, not workspace access.
  assert.equal((await member.request("/api/auth/me")).status, 401);
  assert.equal(
    (
      await member.request("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: memberEmail, password: PASSWORD }),
      })
    ).status,
    200,
  );
  const restrictedMe = await member.request<{
    tenant: { lifecycleStatus: string };
    unreadNotifications: number;
  }>("/api/auth/me");
  assert.equal(restrictedMe.status, 200);
  assert.equal(restrictedMe.data.tenant.lifecycleStatus, "closing");
  assert.equal(restrictedMe.data.unreadNotifications, 0);
  assert.equal((await member.request("/api/crm/customers")).status, 423);
  assert.equal((await member.request("/api/workspace")).status, 423);
  assert.equal((await owner.request("/api/finance")).status, 423);
  assert.equal((await owner.request("/api/crm/customers")).status, 423);
  assert.equal(
    (
      await newClient().request("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({
          fullName: "Revoked Invitee",
          email: pendingEmail,
          password: PASSWORD,
          inviteCode: pendingCode,
        }),
      })
    ).status,
    400,
  );
  await withTenantScope({ tenantId }, async () => {
    assert.equal(
      (await db.select().from(workflows).where(eq(workflows.id, workflowId)))[0]
        .isEnabled,
      false,
    );
    assert.equal(
      (
        await db
          .select()
          .from(workflowExecutions)
          .where(eq(workflowExecutions.workflowId, workflowId))
      )[0].status,
      "cancelled",
    );
    assert.ok(
      (
        await db
          .select()
          .from(workspaceInvitations)
          .where(eq(workspaceInvitations.tenantId, tenantId))
      ).every((i) => i.status !== "pending"),
    );
  });
  const due = await db.execute(
    sql`select public.opspilot_due_workflow_tenants() as tenant_id`,
  );
  assert.ok(
    !due.rows.some(
      (row) => (row as { tenant_id: number }).tenant_id === tenantId,
    ),
  );
  const routed = await db
    .select()
    .from(mailJobs)
    .where(eq(mailJobs.kind, "invitation"));
  assert.ok(
    routed
      .filter((j) => j.status === "cancelled")
      .every(
        (j) =>
          j.payload === null && j.recipientHash === null && j.tenantId === null,
      ),
  );

  // Legacy rows have no routing columns; the security-definer recheck still blocks them.
  await db.insert(mailJobs).values([
    {
      kind: "notification",
      payload: encryptSecret(
        JSON.stringify({ to: memberEmail, text: "legacy closing" }),
      ),
      runAfter: new Date(0),
      expiresAt: new Date(Date.now() + 60000),
    },
    {
      kind: "invitation",
      payload: encryptSecret(
        JSON.stringify({ to: pendingEmail, text: "legacy revoked" }),
      ),
      runAfter: new Date(0),
      expiresAt: new Date(Date.now() + 60000),
    },
  ]);
  let sends = 0;
  await deliverMail(async () => {
    sends += 1;
  });
  await deliverMail(async () => {
    sends += 1;
  });
  assert.equal(sends, 0);

  // Account recovery remains available to a closing-only identity, unlike
  // workspace notifications. Post-claim delivery also checks the live token.
  const recoveryResponse = await newClient().request(
    "/api/auth/password-reset",
    {
      method: "POST",
      body: JSON.stringify({ step: "request", email: memberEmail }),
    },
  );
  assert.equal(recoveryResponse.status, 200);
  const [recoveryJob] = await db
    .select()
    .from(mailJobs)
    .where(and(eq(mailJobs.kind, "recovery"), eq(mailJobs.userId, memberId)));
  assert.equal(recoveryJob.status, "queued");
  assert.equal(recoveryJob.tenantId, null);
  await db
    .update(mailJobs)
    .set({ runAfter: new Date(0) })
    .where(eq(mailJobs.id, recoveryJob.id));
  let recoveryRecipient = "";
  await deliverMail(async (message) => {
    recoveryRecipient = message.to;
    assert.match(message.text, /\n[a-f0-9]{48}$/);
  });
  assert.equal(recoveryRecipient, memberEmail);
  assert.equal(
    (
      await db
        .select({ status: mailJobs.status, payload: mailJobs.payload })
        .from(mailJobs)
        .where(eq(mailJobs.id, recoveryJob.id))
    )[0].status,
    "sent",
  );

  const migrator = new Client({ connectionString: migratorDsn() });
  await migrator.connect();
  try {
    await migrator.query(
      "update tenants set last_sweep_date=current_date::text where lifecycle_status='active'",
    );
    await exec("npx", ["tsx", "scripts/worker.ts", "--once"], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        MIGRATOR_DATABASE_URL: undefined,
        NODE_ENV: "test",
      },
    });
    const sweep = await migrator.query(
      "select last_sweep_date from tenants where id=$1",
      [tenantId],
    );
    assert.equal(sweep.rows[0].last_sweep_date, null);
  } finally {
    await migrator.end();
  }

  const closingExport = await exportApi(owner, "workspace");
  assert.equal(
    (closingExport.header.workspace as { lifecycle_status: string })
      .lifecycle_status,
    "closing",
  );
  const reopened = await owner.request("/api/workspace", {
    method: "PATCH",
    body: JSON.stringify({
      action: "cancel_closure",
      currentPassword: PASSWORD,
    }),
  });
  assert.equal(reopened.status, 200);
  assert.equal((await owner.request("/api/finance")).status, 200);

  const misroutedEmail = `misrouted-${tag}@example.test`;
  const [misrouted] = await db
    .insert(mailJobs)
    .values({
      kind: "notification",
      payload: encryptSecret(
        JSON.stringify({ to: misroutedEmail, text: "wrong recipient" }),
      ),
      recipientHash: sha256(misroutedEmail),
      userId: memberId,
      tenantId,
      runAfter: new Date(0),
      expiresAt: new Date(Date.now() + 60000),
    })
    .returning({ id: mailJobs.id });
  let misroutedSends = 0;
  await deliverMail(async () => {
    misroutedSends += 1;
  });
  assert.equal(misroutedSends, 0);
  assert.equal(
    (
      await db
        .select({ status: mailJobs.status })
        .from(mailJobs)
        .where(eq(mailJobs.id, misrouted.id))
    )[0].status,
    "cancelled",
  );

  const memberLogin = await member.request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ email: memberEmail, password: PASSWORD }),
  });
  assert.equal(memberLogin.status, 200);
  await withTenantScope({ tenantId, userId: memberId }, async () => {
    assert.equal(
      (await db.select().from(workflows).where(eq(workflows.id, workflowId)))[0]
        .isEnabled,
      false,
    );
  });
});

test("Membership suspension serializes with session issuance and leaves no usable session", async () => {
  for (let round = 0; round < 4; round += 1) {
    const owner = newClient();
    const memberEmail = `suspend-race-${round}-${tag}@example.test`;
    await register(
      owner,
      `suspend-owner-${round}-${tag}@example.test`,
      `Suspend race ${round} ${tag}`,
    );
    await inviteMember(owner, memberEmail, "employee");
    const memberId = await userId(memberEmail);
    const [membership] = await withTenantScope(
      { tenantId: owner.tenantId },
      () =>
        db
          .select()
          .from(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.tenantId, owner.tenantId),
              eq(workspaceMembers.userId, memberId),
            ),
          ),
    );
    const challenger = newClient();
    const [login, suspended] = await Promise.all([
      challenger.request("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: memberEmail, password: PASSWORD }),
      }),
      owner.request("/api/workspace/members", {
        method: "PATCH",
        body: JSON.stringify({ memberId: membership.id, status: "suspended" }),
      }),
    ]);
    assert.equal(suspended.status, 200, JSON.stringify(suspended.data));
    assert.ok([200, 401].includes(login.status));
    assert.equal((await challenger.request("/api/auth/me")).status, 401);
    const remaining = await db
      .select({ id: sessions.id })
      .from(sessions)
      .where(
        and(
          eq(sessions.userId, memberId),
          eq(sessions.activeTenantId, owner.tenantId),
        ),
      );
    assert.equal(remaining.length, 0);
  }
});

test("Closing workspace members keep account self-service and only safe workspace transitions", async () => {
  const owner = newClient();
  const outsideOwner = newClient();
  const memberEmail = `closing-depart-${tag}@example.test`;
  const ownerEmail = `transition-owner-${tag}@example.test`;
  await register(owner, ownerEmail, `Transition closing ${tag}`);
  await register(
    outsideOwner,
    `outside-owner-${tag}@example.test`,
    `Outside active ${tag}`,
  );
  const closingTenantId = owner.tenantId;
  const member = await inviteMember(owner, memberEmail, "employee");
  const directEmail = `closing-direct-delete-${tag}@example.test`;
  const directMember = await inviteMember(owner, directEmail, "employee");
  assert.equal(
    (
      await outsideOwner.request("/api/workspace/members", {
        method: "POST",
        body: JSON.stringify({ email: memberEmail, role: "employee" }),
      })
    ).status,
    201,
  );
  const outsideCode = await fixtureCode("invitation", memberEmail);
  await unpayFixtureWorkspace(ownerEmail);
  const workspace = await owner.request<{ workspace: { slug: string } }>(
    "/api/workspace",
  );
  assert.equal(
    (
      await owner.request("/api/workspace", {
        method: "PATCH",
        body: JSON.stringify({
          action: "request_closure",
          currentPassword: PASSWORD,
          confirmationSlug: workspace.data.workspace.slug,
        }),
      })
    ).status,
    200,
  );

  assert.equal((await member.request("/api/auth/me")).status, 401);
  assert.equal(
    (
      await member.request("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: memberEmail, password: PASSWORD }),
      })
    ).status,
    200,
  );
  assert.equal(member.tenantId, closingTenantId);
  assert.equal((await member.request("/api/crm/customers")).status, 423);
  assert.equal(
    (
      await member.request("/api/workspace", {
        method: "PATCH",
        body: JSON.stringify({ action: "update_settings", name: "Forbidden" }),
      })
    ).status,
    423,
  );
  assert.equal(
    (
      await member.request("/api/workspace", {
        method: "PATCH",
        body: JSON.stringify({
          action: "cancel_closure",
          currentPassword: PASSWORD,
        }),
      })
    ).status,
    403,
  );
  const blockedExport = await fetch(`${BASE_URL}/api/workspace/export`, {
    method: "POST",
    headers: {
      Cookie: member.cookie,
      "x-csrf-token": member.csrfToken,
      "x-real-ip": ips.get(member)!,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ currentPassword: PASSWORD }),
  });
  assert.equal(blockedExport.status, 423);
  await blockedExport.arrayBuffer();

  const accountExport = await exportApi(member, "account");
  const closingMembership = accountExport.records.find(
    (record) =>
      record.dataset === "account_memberships" &&
      record.data.tenant_id === closingTenantId,
  );
  assert.equal(closingMembership?.data.lifecycle_status, "closing");
  const selfSuffixes = new Set([
    "notifications",
    "notification_reads",
    "ai_messages",
    "employee_self",
    "attendance_self",
    "leave_self",
    "payroll_self",
    "project_time_self",
  ]);
  assert.ok(
    accountExport.manifest.datasets.every(
      (dataset) =>
        dataset.name.startsWith("account_") ||
        (dataset.name.startsWith(`workspace_${closingTenantId}.`) &&
          selfSuffixes.has(dataset.name.split(".")[1])),
    ),
  );

  // Accepting an invitation to an active workspace is an account-level exit,
  // not access to the closing workspace. The member cannot switch back in.
  const accepted = await member.request("/api/workspace", {
    method: "PATCH",
    body: JSON.stringify({
      action: "accept_invitation",
      inviteCode: outsideCode,
    }),
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.data));
  assert.equal(member.tenantId, outsideOwner.tenantId);
  assert.equal(
    (
      await member.request("/api/workspace", {
        method: "PATCH",
        body: JSON.stringify({
          action: "switch_workspace",
          targetTenantId: closingTenantId,
        }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await member.request("/api/auth/delete", {
        method: "POST",
        body: JSON.stringify({
          currentPassword: PASSWORD,
          confirmationEmail: memberEmail,
        }),
      })
    ).status,
    200,
  );
  assert.equal((await member.request("/api/auth/me")).status, 401);

  // No transition away is required for account erasure: a member whose only
  // workspace is closing can re-authenticate and close the login directly.
  assert.equal((await directMember.request("/api/auth/me")).status, 401);
  assert.equal(
    (
      await directMember.request("/api/auth/login", {
        method: "POST",
        body: JSON.stringify({ email: directEmail, password: PASSWORD }),
      })
    ).status,
    200,
  );
  assert.equal(directMember.tenantId, closingTenantId);
  assert.equal(
    (
      await directMember.request("/api/auth/delete", {
        method: "POST",
        body: JSON.stringify({
          currentPassword: PASSWORD,
          confirmationEmail: directEmail,
        }),
      })
    ).status,
    200,
  );
  assert.equal((await directMember.request("/api/auth/me")).status, 401);

  // An owner may create/switch to another workspace and return to their own
  // closing workspace for export or cancellation.
  const created = await owner.request<{ tenantId: number }>("/api/workspace", {
    method: "PATCH",
    body: JSON.stringify({
      action: "create_workspace",
      name: `Owner active exit ${tag}`,
    }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  assert.notEqual(owner.tenantId, closingTenantId);
  const returned = await owner.request("/api/workspace", {
    method: "PATCH",
    body: JSON.stringify({
      action: "switch_workspace",
      targetTenantId: closingTenantId,
    }),
  });
  assert.equal(returned.status, 200, JSON.stringify(returned.data));
  assert.equal(owner.tenantId, closingTenantId);
  await exportApi(owner, "workspace");
  assert.equal(
    (
      await owner.request("/api/workspace", {
        method: "PATCH",
        body: JSON.stringify({
          action: "cancel_closure",
          currentPassword: PASSWORD,
        }),
      })
    ).status,
    200,
  );
});

test("Workspace purge: runtime denial, grace/legal-hold/confirmation guards, immutable audit, FK erasure and receipt", async () => {
  const owner = newClient();
  const other = newClient();
  const email = `purge-owner-${tag}@example.test`;
  await register(owner, email, `Purge ${tag}`);
  await register(
    other,
    `purge-other-${tag}@example.test`,
    `Purge Other ${tag}`,
  );
  const tenantId = owner.tenantId;
  const ownerId = await userId(email);
  const sharedEmail = `purge-shared-${tag}@example.test`;
  const shared = await inviteMember(owner, sharedEmail, "employee");
  const sharedId = await userId(sharedEmail);
  assert.equal(
    (
      await other.request("/api/workspace/members", {
        method: "POST",
        body: JSON.stringify({ email: sharedEmail, role: "employee" }),
      })
    ).status,
    201,
  );
  const sharedCode = await fixtureCode("invitation", sharedEmail);
  assert.equal(
    (
      await shared.request("/api/workspace", {
        method: "PATCH",
        body: JSON.stringify({
          action: "accept_invitation",
          inviteCode: sharedCode,
        }),
      })
    ).status,
    200,
  );
  assert.equal(shared.tenantId, other.tenantId);
  await addCustomer(
    other.tenantId,
    "Surviving tenant",
    `survivor-${tag}@example.test`,
  );
  // Account-scoped queued mail distinguishes a sole-workspace identity (must
  // be erased at purge) from a shared identity (must remain untouched).
  const [soleMail, sharedMail] = await db
    .insert(mailJobs)
    .values([
      {
        kind: "notification",
        userId: ownerId,
        recipientHash: sha256(email),
        payload: encryptSecret(
          JSON.stringify({ to: email, text: "sole account mail" }),
        ),
        runAfter: new Date(Date.now() + 3_600_000),
        expiresAt: new Date(Date.now() + 7_200_000),
      },
      {
        kind: "notification",
        userId: sharedId,
        recipientHash: sha256(sharedEmail),
        payload: encryptSecret(
          JSON.stringify({ to: sharedEmail, text: "shared account mail" }),
        ),
        runAfter: new Date(Date.now() + 3_600_000),
        expiresAt: new Date(Date.now() + 7_200_000),
      },
    ])
    .returning({ id: mailJobs.id });
  await withTenantScope({ tenantId }, async () => {
    const [customer] = await db
      .insert(customers)
      .values({
        tenantId,
        name: "Purge Customer",
        company: "Purge Ltd",
        email: `purge-customer-${tag}@example.test`,
      })
      .returning({ id: customers.id });
    const [vendor] = await db
      .insert(vendors)
      .values({
        tenantId,
        name: "Purge Vendor",
        contactName: "Vendor",
        email: `purge-vendor-${tag}@example.test`,
        category: "Services",
      })
      .returning({ id: vendors.id });
    const [project] = await db
      .insert(projects)
      .values({
        tenantId,
        customerId: customer.id,
        code: `P-${tag}`,
        name: "Purge Project",
        ownerName: "Owner",
        startDate: "2026-12-01",
        deadline: "2026-12-31",
      })
      .returning({ id: projects.id });
    await db.insert(purchaseOrders).values({
      tenantId,
      vendorId: vendor.id,
      poNumber: `PO-${tag}`,
      orderDate: "2026-12-01",
    });
    await db.insert(invoices).values({
      tenantId,
      customerId: customer.id,
      invoiceNumber: `INV-${tag}`,
      issueDate: "2026-12-01",
      dueDate: "2026-12-31",
    });
    await db.insert(transactions).values({
      tenantId,
      projectId: project.id,
      customerId: customer.id,
      entryNumber: `TX-${tag}`,
      type: "expense",
      direction: "debit",
      category: "Project",
      amountCents: 5000,
      transactionDate: "2026-12-12",
      description: "Purge transaction",
      actorName: "Owner",
    });
    await db.insert(subscriptionInvoices).values({
      invoiceId: `sub-${tag}`,
      tenantId,
      subscriptionId: `subscription-${tag}`,
      plan: "community",
      amountCents: 0,
      currency: "INR",
      periodEnd: new Date(),
    });
  });
  await unpayFixtureWorkspace(email);
  const slug = (
    await owner.request<{ workspace: { slug: string } }>("/api/workspace")
  ).data.workspace.slug;
  assert.equal(
    (
      await owner.request("/api/workspace", {
        method: "PATCH",
        body: JSON.stringify({
          action: "request_closure",
          currentPassword: PASSWORD,
          confirmationSlug: slug,
        }),
      })
    ).status,
    200,
  );
  // A pending external invite must not keep a now-sole identity alive or be
  // inherited if the same email is registered later as a new identity.
  assert.equal(
    (
      await other.request("/api/workspace/members", {
        method: "POST",
        body: JSON.stringify({ email, role: "employee" }),
      })
    ).status,
    201,
  );
  const approval = `PRIVACY-${tag.toUpperCase()}-001`;
  const confirmation = `PURGE ${slug}`;
  await assert.rejects(
    db.execute(
      sql`select public.opspilot_purge_closed_workspace(${tenantId}, ${slug}, ${confirmation}, ${approval})`,
    ),
    (error: unknown) =>
      ((error as { cause?: { code?: string }; code?: string }).cause?.code ||
        (error as { code?: string }).code) === "42501",
  );

  const migrator = new Client({ connectionString: migratorDsn() });
  await migrator.connect();
  try {
    await assert.rejects(
      migrator.query("delete from audit_logs where tenant_id=$1", [tenantId]),
      /append only/,
    );
    const call = () =>
      migrator.query(
        "select * from public.opspilot_purge_closed_workspace($1,$2,$3,$4)",
        [tenantId, slug, confirmation, approval],
      );
    await assert.rejects(call(), /grace period/);
    await assert.rejects(
      migrator.query(
        "select * from public.opspilot_purge_closed_workspace($1,$2,$3,$4)",
        [tenantId, slug, "wrong", approval],
      ),
      /match exactly/,
    );
    await migrator.query(
      "update tenants set closure_requested_at=now()-interval '31 days', purge_after=now()-interval '1 day', legal_hold=true where id=$1",
      [tenantId],
    );
    await assert.rejects(call(), /legal hold/);
    assert.equal(
      (
        await migrator.query(
          "select count(*)::int c from transactions where tenant_id=$1",
          [tenantId],
        )
      ).rows[0].c,
      1,
    );
    await migrator.query("update tenants set legal_hold=false where id=$1", [
      tenantId,
    ]);
    await migrator.query(
      "update tenants set stripe_customer_id=$2, billing_status='canceling', paid_through=now()+interval '1 day' where id=$1",
      [tenantId, `cus-purge-${tag}`],
    );
    await assert.rejects(call(), /hosted billing is not terminal/);
    await migrator.query(
      "update tenants set billing_status='canceled', paid_through=null where id=$1",
      [tenantId],
    );
    const { stdout } = await exec(
      "npx",
      [
        "tsx",
        "scripts/postgres/purge-closed-workspace.ts",
        `--tenant-id=${tenantId}`,
        `--slug=${slug}`,
        `--confirm=${confirmation}`,
        `--approval-ref=${approval}`,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, MIGRATOR_DATABASE_URL: migratorDsn() },
      },
    );
    const receipt = JSON.parse(stdout.trim());
    assert.equal(receipt.ok, true);
    assert.equal(receipt.tenantId, tenantId);
    assert.ok(receipt.receiptId);
    assert.equal(
      (
        await migrator.query(
          "select count(*)::int c from tenants where id=$1",
          [tenantId],
        )
      ).rows[0].c,
      0,
    );
    const tables = await migrator.query<{ table_name: string }>(
      "select distinct table_name from information_schema.columns where table_schema='public' and column_name='tenant_id' and table_name<>'workspace_purge_receipts' order by table_name",
    );
    for (const { table_name: table } of tables.rows) {
      assert.match(table, /^[a-z_]+$/);
      const remaining = await migrator.query(
        `select count(*)::int c from public."${table}" where tenant_id=$1`,
        [tenantId],
      );
      assert.equal(remaining.rows[0].c, 0, table);
    }
    const stored = await migrator.query(
      "select * from workspace_purge_receipts where receipt_id=$1",
      [receipt.receiptId],
    );
    assert.equal(stored.rows[0].tenant_id, tenantId);
    assert.equal(stored.rows[0].approval_ref, approval);
    assert.equal(stored.rows[0].slug_sha256, sha256(slug));
    assert.equal(stored.rows[0].purged_by, "opspilot_migrator");
    await assert.rejects(
      db.execute(sql`select * from public.workspace_purge_receipts limit 1`),
      (error: unknown) =>
        ((error as { cause?: { code?: string }; code?: string }).cause?.code ||
          (error as { code?: string }).code) === "42501",
    );
    const purgedUsers = await migrator.query<{
      id: number;
      email: string;
      full_name: string;
      account_status: string;
      password_hash: string;
    }>(
      "select id,email,full_name,account_status,password_hash from users where id=any($1) order by id",
      [[ownerId, sharedId]],
    );
    const soleRow = purgedUsers.rows.find((row) => row.id === ownerId)!;
    const sharedRow = purgedUsers.rows.find((row) => row.id === sharedId)!;
    assert.equal(soleRow.account_status, "deleted");
    assert.equal(soleRow.email, `deleted-${ownerId}@users.deleted.invalid`);
    assert.equal(soleRow.full_name, "Deleted user");
    assert.equal(soleRow.password_hash, "");
    assert.equal(sharedRow.account_status, "active");
    assert.equal(sharedRow.email, sharedEmail);
    const externalInvite = await migrator.query<{ status: string }>(
      "select status from workspace_invitations where tenant_id=$1 and email=$2",
      [other.tenantId, email],
    );
    assert.equal(externalInvite.rows[0]?.status, "revoked");
    const scrubbedSoleMail = await migrator.query<{
      payload: string | null;
      recipient_hash: string | null;
      user_id: number | null;
      tenant_id: number | null;
      status: string;
    }>(
      "select payload,recipient_hash,user_id,tenant_id,status from mail_jobs where id=$1",
      [soleMail.id],
    );
    assert.deepEqual(scrubbedSoleMail.rows[0], {
      payload: null,
      recipient_hash: null,
      user_id: null,
      tenant_id: null,
      status: "cancelled",
    });
    const survivingSharedMail = await migrator.query<{
      payload: string | null;
      recipient_hash: string | null;
      user_id: number | null;
      status: string;
    }>(
      "select payload,recipient_hash,user_id,status from mail_jobs where id=$1",
      [sharedMail.id],
    );
    assert.equal(survivingSharedMail.rows.length, 1);
    assert.ok(survivingSharedMail.rows[0].payload);
    assert.equal(
      survivingSharedMail.rows[0].recipient_hash,
      sha256(sharedEmail),
    );
    assert.equal(survivingSharedMail.rows[0].status, "queued");
    assert.equal((await shared.request("/api/auth/me")).status, 200);
    assert.equal((await owner.request("/api/auth/me")).status, 401);
    assert.equal(
      (
        await migrator.query(
          "select count(*)::int c from customers where tenant_id=$1",
          [other.tenantId],
        )
      ).rows[0].c,
      1,
    );
    await assert.rejects(
      migrator.query("delete from audit_logs where tenant_id=$1", [
        other.tenantId,
      ]),
      /append only/,
    );
  } finally {
    await migrator.end();
  }
  const fresh = newClient();
  await register(fresh, email, `Post-purge identity ${tag}`);
  const freshId = await userId(email);
  assert.notEqual(freshId, ownerId);
  const freshMemberships = await withTenantScope(
    { tenantId: fresh.tenantId, userId: freshId },
    () =>
      db
        .select({ tenantId: workspaceMembers.tenantId })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.userId, freshId)),
  );
  assert.deepEqual(
    freshMemberships.map((row) => row.tenantId),
    [fresh.tenantId],
  );
  assert.notEqual(fresh.tenantId, other.tenantId);
});
