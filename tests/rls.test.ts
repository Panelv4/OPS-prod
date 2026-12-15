import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { eq, sql } from "drizzle-orm";
import { db, pool } from "../src/db";
import {
  aiMessages,
  customers,
  notificationReads,
  notifications,
  tenants,
  users,
  workspaceInvitations,
  workspaceMembers,
  workflowExecutions,
  workflows,
} from "../src/db/schema";
import {
  bindTenantScope,
  withoutTenantScope,
  withTenantScope,
  withTenantScopeBoundary,
} from "../src/db/tenant-context";
import { claimWorkspaceInvitation } from "../src/lib/invitations";
import { sha256 } from "../src/lib/security";
import { assertPrivateFixture } from "./fixture-mail";

let tenantA = 0;
let tenantB = 0;
let userA = 0;
let userB = 0;
let customerA = 0;
let customerB = 0;

before(async () => {
  assertPrivateFixture();
  const tag = randomUUID();
  const createdTenants = await db
    .insert(tenants)
    .values([
      { name: "RLS fixture A", slug: `rls-a-${tag}` },
      { name: "RLS fixture B", slug: `rls-b-${tag}` },
    ])
    .returning({ id: tenants.id });
  [tenantA, tenantB] = createdTenants.map((t) => t.id);
  const createdUsers = await db
    .insert(users)
    .values([
      {
        email: `rls-a-${tag}@example.test`,
        passwordHash: "fixture-not-a-login",
        fullName: "RLS User A",
      },
      {
        email: `rls-b-${tag}@example.test`,
        passwordHash: "fixture-not-a-login",
        fullName: "RLS User B",
      },
    ])
    .returning({ id: users.id });
  [userA, userB] = createdUsers.map((u) => u.id);
  await withTenantScope({ tenantId: tenantA, userId: userA }, () =>
    db.insert(workspaceMembers).values({
      tenantId: tenantA,
      userId: userA,
      role: "owner",
    }),
  );
  await withTenantScope({ tenantId: tenantB, userId: userB }, () =>
    db.insert(workspaceMembers).values({
      tenantId: tenantB,
      userId: userB,
      role: "owner",
    }),
  );
  customerA = await withTenantScope({ tenantId: tenantA }, async () => {
    const [row] = await db
      .insert(customers)
      .values({
        tenantId: tenantA,
        name: "Synthetic A",
        company: "Only A",
        email: `a-${tag}@example.test`,
      })
      .returning({ id: customers.id });
    return row.id;
  });
  customerB = await withTenantScope({ tenantId: tenantB }, async () => {
    const [row] = await db
      .insert(customers)
      .values({
        tenantId: tenantB,
        name: "Synthetic B",
        company: "Only B",
        email: `b-${tag}@example.test`,
      })
      .returning({ id: customers.id });
    return row.id;
  });
});

after(async () => {
  await pool.end();
});

test("Schema catalog requires RLS on every tenant-owned table", async () => {
  const result = await pool.query<{ table_name: string; has_rls: boolean }>(`
    select c.relname as table_name, c.relrowsecurity as has_rls
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public' and c.relkind = 'r'
      and exists (
        select 1 from pg_attribute a
        where a.attrelid = c.oid and a.attname = 'tenant_id'
          and a.attnum > 0 and not a.attisdropped
      )
    order by c.relname
  `);
  assert.ok(result.rows.length >= 32);
  // Exact reviewed control-plane exceptions, never an open-ended exclusion:
  // mail_jobs is the encrypted cross-tenant worker queue (with post-claim
  // lifecycle/membership rechecks); purge receipts outlive the erased tenant
  // and receive no runtime table grant. Platform audit deliberately has no tenant FK
  // so immutable administrator attribution survives permanent account deletion.
  // Any new non-RLS tenant reference fails.
  const reviewedControlPlane = new Set([
    "mail_jobs",
    "workspace_purge_receipts",
    "platform_audit_logs",
  ]);
  assert.deepEqual(
    result.rows
      .filter(
        (row) => !row.has_rls && !reviewedControlPlane.has(row.table_name),
      )
      .map((row) => row.table_name),
    [],
  );
  const receiptPrivilege = await pool.query<{ allowed: boolean }>(
    "select has_table_privilege(current_user, 'public.workspace_purge_receipts', 'SELECT') as allowed",
  );
  assert.equal(receiptPrivilege.rows[0]?.allowed, false);
  await assert.rejects(
    pool.query(
      "select receipt_id from public.workspace_purge_receipts limit 1",
    ),
    (error: { code?: string; cause?: { code?: string } }) =>
      (error.cause?.code || error.code) === "42501",
  );
  const userScoped = await pool.query<{ relrowsecurity: boolean }>(
    "select relrowsecurity from pg_class where oid = 'public.notification_reads'::regclass",
  );
  assert.equal(userScoped.rows[0]?.relrowsecurity, true);
});

test("RLS fails closed without scope and blocks unfiltered cross-tenant reads/writes", async () => {
  assert.equal(
    (
      await pool.query("select id from customers where id = any($1)", [
        [customerA, customerB],
      ])
    ).rowCount,
    0,
  );
  await assert.rejects(
    () =>
      pool.query(
        "insert into customers(tenant_id,name,company,email) values($1,'No scope','Denied','denied@example.test')",
        [tenantA],
      ),
    (error: { code?: string; cause?: { code?: string } }) =>
      (error.cause?.code || error.code) === "42501",
  );
  const aRows = await withTenantScope({ tenantId: tenantA }, () =>
    pool.query<{ id: number }>("select id from customers where id = any($1)", [
      [customerA, customerB],
    ]),
  );
  assert.deepEqual(
    aRows.rows.map((r) => r.id),
    [customerA],
  );
  const crossWrite = await withTenantScope({ tenantId: tenantA }, () =>
    pool.query("update customers set notes='cross tenant' where id=$1", [
      customerB,
    ]),
  );
  assert.equal(crossWrite.rowCount, 0);
});

test("Control-plane RLS permits self reads but blocks forged memberships and invitation disclosure", async () => {
  await withTenantScopeBoundary(async () => {
    bindTenantScope(null, userA);
    const own = await db
      .select({
        tenantId: workspaceMembers.tenantId,
        userId: workspaceMembers.userId,
      })
      .from(workspaceMembers);
    assert.deepEqual(own, [{ tenantId: tenantA, userId: userA }]);
    // Self-read never implies permission to self-insert into another tenant.
    await assert.rejects(
      db.insert(workspaceMembers).values({
        tenantId: tenantB,
        userId: userA,
        role: "owner",
      }),
      (error: { code?: string; cause?: { code?: string } }) =>
        (error.cause?.code || error.code) === "42501",
    );
  });
  const tenantMembers = await withTenantScope({ tenantId: tenantA }, () =>
    db.select({ tenantId: workspaceMembers.tenantId }).from(workspaceMembers),
  );
  assert.ok(tenantMembers.length > 0);
  assert.ok(tenantMembers.every((row) => row.tenantId === tenantA));

  const rawCode = randomUUID();
  const email = `invitee-${randomUUID()}@example.test`;
  const [invite] = await withTenantScope({ tenantId: tenantA }, () =>
    db
      .insert(workspaceInvitations)
      .values({
        tenantId: tenantA,
        email,
        role: "employee",
        tokenHash: sha256(rawCode),
        expiresAt: new Date(Date.now() + 60_000),
      })
      .returning(),
  );
  await withoutTenantScope(async () => {
    assert.equal(
      (
        await pool.query("select id from workspace_invitations where id=$1", [
          invite.id,
        ])
      ).rowCount,
      0,
    );
    assert.equal(
      await claimWorkspaceInvitation(db, `wrong-${email}`, rawCode),
      null,
    );
  });
  const claimed = await withoutTenantScope(() =>
    claimWorkspaceInvitation(db, email.toUpperCase(), rawCode),
  );
  assert.deepEqual(claimed, { tenantId: tenantA, role: "employee" });
  assert.equal(
    await withoutTenantScope(() =>
      claimWorkspaceInvitation(db, email, rawCode),
    ),
    null,
  );
  const crossTenant = await withTenantScope({ tenantId: tenantB }, () =>
    pool.query("select id from workspace_invitations where id=$1", [invite.id]),
  );
  assert.equal(crossTenant.rowCount, 0);
});

test("RLS enforces per-user AI history and notification receipts inside a tenant", async () => {
  await withTenantScope({ tenantId: tenantA, userId: userA }, async () => {
    await db.insert(aiMessages).values({
      tenantId: tenantA,
      userId: userA,
      role: "user",
      content: "private synthetic A prompt",
    });
    await assert.rejects(
      db.insert(aiMessages).values({
        tenantId: tenantA,
        userId: userB,
        role: "user",
        content: "forged user",
      }),
      (error: { code?: string; cause?: { code?: string } }) =>
        (error.cause?.code || error.code) === "42501",
    );
  });
  await withTenantScope({ tenantId: tenantA, userId: userB }, async () => {
    await db.insert(aiMessages).values({
      tenantId: tenantA,
      userId: userB,
      role: "user",
      content: "private synthetic B prompt",
    });
    const visible = await db
      .select({ content: aiMessages.content })
      .from(aiMessages);
    assert.deepEqual(
      visible.map((m) => m.content),
      ["private synthetic B prompt"],
    );
  });
  const [notice] = await withTenantScope({ tenantId: tenantA }, () =>
    db
      .insert(notifications)
      .values({ tenantId: tenantA, title: "RLS", message: "synthetic" })
      .returning(),
  );
  await withTenantScope({ tenantId: tenantA, userId: userA }, async () => {
    await db
      .insert(notificationReads)
      .values({ notificationId: notice.id, userId: userA });
    await assert.rejects(
      db
        .insert(notificationReads)
        .values({ notificationId: notice.id, userId: userB }),
      (error: { code?: string; cause?: { code?: string } }) =>
        (error.cause?.code || error.code) === "42501",
    );
  });
  await withTenantScope({ tenantId: tenantA, userId: userB }, async () => {
    assert.equal((await db.select().from(notificationReads)).length, 0);
  });
});

test("RLS scope remains isolated across concurrent pooled queries and transactions", async () => {
  const results = await Promise.all(
    Array.from({ length: 60 }, (_, index) => {
      const tenantId = index % 2 === 0 ? tenantA : tenantB;
      return withTenantScope({ tenantId }, async () => {
        await sleep(index % 5);
        const query = sql`select c.id, current_setting('opspilot.tenant_id')::integer as scope from customers c where c.id in (${customerA}, ${customerB})`;
        const result =
          index % 3 === 0
            ? await db.transaction((tx) => tx.execute(query))
            : await db.execute(query);
        return result.rows as { id: number; scope: number }[];
      });
    }),
  );
  results.forEach((rows, index) => {
    const tenantId = index % 2 === 0 ? tenantA : tenantB;
    const expected = index % 2 === 0 ? customerA : customerB;
    assert.deepEqual(
      rows.map((r) => r.id),
      [expected],
    );
    assert.deepEqual(
      rows.map((r) => r.scope),
      [tenantId],
    );
  });
});

test("ROLLBACK invalidates cached session GUC bindings even after an aborted scope switch", async () => {
  const scopeA = { tenantId: tenantA, userId: userA };
  const scopeB = { tenantId: tenantB, userId: userB };
  const client = await withTenantScope(scopeA, () => pool.connect());
  const currentScope = async (expected: typeof scopeA) => {
    const result = await withTenantScope(expected, () =>
      client.query<{ tenant: string; actor: string }>(
        "select current_setting('opspilot.tenant_id', true) tenant, current_setting('opspilot.user_id', true) actor",
      ),
    );
    assert.deepEqual(result.rows[0], {
      tenant: String(expected.tenantId),
      actor: String(expected.userId),
    });
  };
  try {
    // Session SET inside a transaction is reverted by ROLLBACK. A stale cache
    // would skip rebinding B here and silently expose the pre-BEGIN A scope.
    await withTenantScope(scopeA, () => client.query("BEGIN"));
    await currentScope(scopeA);
    await withTenantScope(scopeB, () => client.query("SELECT 1"));
    await currentScope(scopeB);
    await withTenantScope(scopeB, () => client.query("ROLLBACK"));
    await currentScope(scopeB);

    // In an aborted transaction ROLLBACK itself must not be preceded by SET.
    await withTenantScope(scopeA, () => client.query("BEGIN"));
    await withTenantScope(scopeB, () => client.query("SELECT 1"));
    await assert.rejects(
      withTenantScope(scopeB, () => client.query("SELECT 1 / 0")),
      (error: { code?: string; cause?: { code?: string } }) =>
        (error.cause?.code || error.code) === "22012",
    );
    await withTenantScope(scopeA, () => client.query("ROLLBACK"));
    await currentScope(scopeA);
    await currentScope(scopeB);
  } finally {
    client.release();
  }
});

test("Due-workflow discovery exposes only tenant IDs and worker reads stay scoped", async () => {
  for (const tenantId of [tenantA, tenantB]) {
    await withTenantScope({ tenantId }, async () => {
      const [wf] = await db
        .insert(workflows)
        .values({
          tenantId,
          name: `Due ${tenantId}`,
          triggerEvent: "schedule.daily",
          actions: [],
          approvalStatus: "approved",
          isEnabled: true,
        })
        .returning();
      await db.insert(workflowExecutions).values({
        tenantId,
        workflowId: wf.id,
        workflowName: wf.name,
        triggerEvent: "schedule.daily",
        status: "queued",
      });
    });
  }
  const due = await pool.query<{ tenant_id: number }>(
    "select tenant_id from opspilot_due_workflow_tenants() where tenant_id = any($1)",
    [[tenantA, tenantB]],
  );
  assert.deepEqual(
    due.rows.map((r) => r.tenant_id).sort(),
    [tenantA, tenantB].sort(),
  );
  assert.equal(
    (
      await pool.query(
        "select id from workflow_executions where tenant_id=$1",
        [tenantA],
      )
    ).rowCount,
    0,
  );
  await withTenantScope({ tenantId: tenantA }, async () => {
    const own = await db
      .select({ tenantId: workflowExecutions.tenantId })
      .from(workflowExecutions);
    assert.ok(own.length > 0);
    assert.ok(own.every((r) => r.tenantId === tenantA));
    await db
      .update(workflows)
      .set({ isEnabled: false })
      .where(eq(workflows.tenantId, tenantA));
  });
});

test("Financial idempotency receipts enforce tenant RLS, column grants and definer-only cleanup", async () => {
  const key = `rls-receipt-${randomUUID()}`;
  await withTenantScope({ tenantId: tenantA }, async () => {
    await pool.query(
      `insert into idempotency_keys
        (tenant_id,key,operation,request_hash,created_by_user_id,expires_at)
       values ($1,$2,'ledger.post',$3,$4,now()+interval '1200 milliseconds')`,
      [tenantA, key, "a".repeat(64), userA],
    );
    // Runtime can reserve and complete, but cannot forge a completed insert,
    // rewrite identity/expiry fields, or delete receipts directly.
    await assert.rejects(
      pool.query(
        `insert into idempotency_keys
          (tenant_id,key,operation,request_hash,response_status,expires_at)
         values ($1,$2,'ledger.post',$3,201,now()+interval '1 day')`,
        [tenantA, `${key}-forged`, "b".repeat(64)],
      ),
      (error: { code?: string; cause?: { code?: string } }) =>
        (error.cause?.code || error.code) === "42501",
    );
    await assert.rejects(
      pool.query(
        "update idempotency_keys set request_hash=$3 where tenant_id=$1 and key=$2",
        [tenantA, key, "c".repeat(64)],
      ),
      (error: { code?: string; cause?: { code?: string } }) =>
        (error.cause?.code || error.code) === "42501",
    );
    await assert.rejects(
      pool.query("delete from idempotency_keys where tenant_id=$1 and key=$2", [
        tenantA,
        key,
      ]),
      (error: { code?: string; cause?: { code?: string } }) =>
        (error.cause?.code || error.code) === "42501",
    );
    await pool.query(
      `update idempotency_keys set response_status=201,
        response_body='{"transaction":{"id":42}}'::jsonb,completed_at=now()
       where tenant_id=$1 and key=$2`,
      [tenantA, key],
    );
  });
  await withTenantScope({ tenantId: tenantB }, async () => {
    assert.equal(
      (await pool.query("select id from idempotency_keys where key=$1", [key]))
        .rowCount,
      0,
    );
  });
  await sleep(1400);
  const cleaned = await withTenantScope({ tenantId: tenantA }, () =>
    pool.query<{ n: number }>(
      "select opspilot_cleanup_expired_idempotency() as n",
    ),
  );
  assert.ok(cleaned.rows[0].n >= 1);
  await withTenantScope({ tenantId: tenantA }, async () => {
    assert.equal(
      (
        await pool.query(
          "select id from idempotency_keys where tenant_id=$1 and key=$2",
          [tenantA, key],
        )
      ).rowCount,
      0,
    );
  });
});
