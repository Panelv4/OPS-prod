import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { sql } from "drizzle-orm";
import { db, pool } from "../src/db";
import { projects } from "../src/db/schema";
import { withTenantScope } from "../src/db/tenant-context";
import { isFinancialMutation } from "../src/lib/client-idempotency";
import { formatMoney } from "../src/lib/finance";
import { financialRequestHash } from "../src/lib/idempotency";
import { assertPrivateFixture, fixtureCode } from "./fixture-mail";
import { makeClient, type TestClient } from "./http-client";

const tag = randomUUID();
const owner = makeClient();
const manager = makeClient();
const otherTenant = makeClient();
const ownerEmail = `finance-owner-${tag}@example.test`;
const managerEmail = `finance-manager-${tag}@example.test`;
const otherEmail = `finance-other-${tag}@example.test`;
let customerId = 0;
let projectId = 0;

function pgCode(error: unknown): string | undefined {
  const e = error as { code?: string; cause?: { code?: string } } | null;
  return e?.cause?.code || e?.code;
}

async function assertSession(client: TestClient, email: string) {
  const res = await client.request<{
    authenticated: boolean;
    user: { email: string; emailVerified: boolean };
    workspaces: unknown[];
    permissions: string[];
  }>("/api/auth/me");
  assert.equal(res.status, 200);
  assert.equal(res.data.authenticated, true);
  assert.equal(res.data.user.email, email);
  assert.equal(res.data.user.emailVerified, false);
  assert.ok(res.data.workspaces.length > 0);
  assert.ok(res.data.permissions.includes("dashboard:view"));
}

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

async function registerOwner(
  client: TestClient,
  email: string,
  workspaceName: string,
) {
  const res = await client.request("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName: "Financial Fixture Owner",
      email,
      password: "FinancialPass!2026",
      workspaceName,
      currency: "INR",
      jurisdiction: "IN",
    }),
  });
  assert.equal(res.status, 201);
  await assertSession(client, email);
  await upgradeFixtureWorkspace(email);
}

async function inTenant<T>(work: () => Promise<T>): Promise<T> {
  return withTenantScope({ tenantId: owner.tenantId }, work);
}

async function ledgerCount(where: string, values: unknown[] = []) {
  return inTenant(async () => {
    const result = await pool.query<{ n: string }>(
      `select count(*)::text n from transactions where tenant_id=$1 and ${where}`,
      [owner.tenantId, ...values],
    );
    return Number(result.rows[0].n);
  });
}

async function nonPayrollTotals() {
  return inTenant(async () => {
    const { rows } = await pool.query<{
      income: string;
      expense: string;
      current_expense: string;
    }>(
      `select
        coalesce(sum(case when direction='credit' then amount_cents else 0 end),0)::text income,
        coalesce(sum(case when direction='debit' then amount_cents else 0 end),0)::text expense,
        coalesce(sum(case when direction='debit' and transaction_date like $2 then amount_cents else 0 end),0)::text current_expense
       from transactions
       where tenant_id=$1 and status='posted' and type<>'payroll'`,
      [owner.tenantId, `${new Date().toISOString().slice(0, 7)}%`],
    );
    return {
      income: Number(rows[0].income),
      expense: Number(rows[0].expense),
      currentExpense: Number(rows[0].current_expense),
    };
  });
}

before(async () => {
  assertPrivateFixture();
  await registerOwner(owner, ownerEmail, `Financial Integrity ${tag}`);
  await registerOwner(otherTenant, otherEmail, `Other Financial ${tag}`);

  const invitation = await owner.request("/api/workspace/members", {
    method: "POST",
    body: JSON.stringify({ email: managerEmail, role: "manager" }),
  });
  assert.equal(invitation.status, 201);
  const joined = await manager.request("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName: "Financial Fixture Manager",
      email: managerEmail,
      password: "ManagerPass!2026",
      inviteCode: await fixtureCode("invitation", managerEmail),
    }),
  });
  assert.equal(joined.status, 201);
  await assertSession(manager, managerEmail);
  assert.equal(manager.tenantId, owner.tenantId);

  const customer = await owner.request<{ customer: { id: number } }>(
    "/api/crm/customers",
    {
      method: "POST",
      body: JSON.stringify({
        name: "Ledger Customer",
        company: "Ledger Fixture Ltd",
        email: `ledger-${tag}@example.test`,
      }),
    },
  );
  assert.equal(customer.status, 201);
  customerId = customer.data.customer.id;
  const project = await owner.request<{ project: { id: number } }>(
    "/api/projects",
    {
      method: "POST",
      body: JSON.stringify({
        action: "create_project",
        name: "Ledger-backed engagement",
        customerId,
        budget: 500,
        deadline: "2027-06-30",
      }),
    },
  );
  assert.equal(project.status, 201);
  projectId = project.data.project.id;
});

after(async () => {
  await pool.end();
});

test("Financial unit: canonical hashes and browser retry classification", () => {
  const request = new Request("http://127.0.0.1:3000/api/finance", {
    method: "POST",
  });
  assert.equal(
    financialRequestHash(request, "ledger.post", { a: 1, b: [2, 3] }),
    financialRequestHash(request, "ledger.post", { b: [2, 3], a: 1 }),
  );
  assert.notEqual(
    financialRequestHash(request, "ledger.post", { items: [1, 2] }),
    financialRequestHash(request, "ledger.post", { items: [2, 1] }),
  );
  assert.equal(
    isFinancialMutation("/api/sales/invoices", {
      method: "PATCH",
      body: JSON.stringify({ action: "record_payment" }),
    }),
    true,
  );
  assert.equal(
    isFinancialMutation("/api/sales/invoices", {
      method: "PATCH",
      body: JSON.stringify({ action: "send_reminder" }),
    }),
    false,
  );
  assert.equal(
    isFinancialMutation("/api/crm/customers", { method: "POST" }),
    false,
  );
});

test("Idempotency: required keys, concurrent canonical replay, conflicts and rollback release", async () => {
  const base = {
    type: "expense",
    category: "Fixtures",
    description: `Concurrent manual ${tag}`,
    amountCents: 125,
    transactionDate: "2026-12-10",
    projectId: null,
  };
  assert.equal(
    (
      await owner.request("/api/finance", {
        method: "POST",
        headers: { "Idempotency-Key": "" },
        body: JSON.stringify(base),
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await owner.request("/api/finance", {
        method: "POST",
        headers: { "Idempotency-Key": "short" },
        body: JSON.stringify(base),
      })
    ).status,
    400,
  );

  const key = `manual-${tag}`;
  const responses = await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      owner.request<{ transaction: { id: number } }>("/api/finance", {
        method: "POST",
        headers: { "Idempotency-Key": key },
        body: JSON.stringify(
          index % 2 ? { paymentMethod: "Bank Transfer", ...base } : { ...base },
        ),
      }),
    ),
  );
  assert.deepEqual([...new Set(responses.map((r) => r.status))], [201]);
  assert.equal(new Set(responses.map((r) => r.data.transaction.id)).size, 1);
  assert.deepEqual(
    responses.map((r) => r.data),
    responses.map(() => responses[0].data),
  );
  assert.equal(
    responses.filter(
      (r) => r.raw.headers.get("Idempotency-Replayed") === "true",
    ).length,
    9,
  );
  assert.equal(await ledgerCount("description=$2", [base.description]), 1);
  const transactionId = responses[0].data.transaction.id;
  const audits = await inTenant(() =>
    pool.query(
      "select id from audit_logs where tenant_id=$1 and action='ledger.expense_posted' and entity_id=$2",
      [owner.tenantId, String(transactionId)],
    ),
  );
  assert.equal(audits.rowCount, 1);

  const conflict = await owner.request("/api/finance", {
    method: "POST",
    headers: { "Idempotency-Key": key },
    body: JSON.stringify({ ...base, amountCents: 126 }),
  });
  assert.equal(conflict.status, 409);
  assert.equal(await ledgerCount("description=$2", [base.description]), 1);

  // A failed business transaction rolls back its claim, so a corrected body may
  // safely use the same client operation key instead of becoming a false 409.
  const retryKey = `rollback-${tag}`;
  const failed = await owner.request("/api/finance", {
    method: "POST",
    headers: { "Idempotency-Key": retryKey },
    body: JSON.stringify({ ...base, projectId: 99999999 }),
  });
  assert.equal(failed.status, 404);
  const corrected = await owner.request("/api/finance", {
    method: "POST",
    headers: { "Idempotency-Key": retryKey },
    body: JSON.stringify({ ...base, description: `Corrected ${tag}` }),
  });
  assert.equal(corrected.status, 201);

  // Keys are scoped to a tenant, not globally reserved.
  const sharedKey = `tenant-scoped-${tag}`;
  const sharedBody = {
    type: "expense",
    category: "Fixtures",
    description: `Tenant scoped ${tag}`,
    amountCents: 50,
  };
  assert.equal(
    (
      await owner.request("/api/finance", {
        method: "POST",
        headers: { "Idempotency-Key": sharedKey },
        body: JSON.stringify(sharedBody),
      })
    ).status,
    201,
  );
  assert.equal(
    (
      await otherTenant.request("/api/finance", {
        method: "POST",
        headers: { "Idempotency-Key": sharedKey },
        body: JSON.stringify(sharedBody),
      })
    ).status,
    201,
  );
});

test("Idempotency retention: expired completed receipts are cleaned and their keys can be reused", async () => {
  const key = `expiry-${tag}`;
  const oldBody = {
    type: "expense",
    category: "Retention",
    description: `Old expired operation ${tag}`,
    amountCents: 10,
  };
  const hash = financialRequestHash(
    new Request("http://127.0.0.1:3000/api/finance", { method: "POST" }),
    "ledger.post",
    oldBody,
  );
  await inTenant(async () => {
    await pool.query(
      `insert into idempotency_keys
        (tenant_id,key,operation,request_hash,created_by_user_id,expires_at)
       values ($1,$2,'ledger.post',$3,$4,now()+interval '1100 milliseconds')`,
      [owner.tenantId, key, hash, null],
    );
    await pool.query(
      `update idempotency_keys set response_status=201,
        response_body='{"transaction":{"id":-1}}'::jsonb,completed_at=now()
       where tenant_id=$1 and key=$2`,
      [owner.tenantId, key],
    );
  });
  await sleep(1250);
  const cleaned = await inTenant(() =>
    pool.query<{ n: number }>(
      "select opspilot_cleanup_expired_idempotency() as n",
    ),
  );
  assert.ok(cleaned.rows[0].n >= 1);

  const reused = await owner.request<{ transaction: { id: number } }>(
    "/api/finance",
    {
      method: "POST",
      headers: { "Idempotency-Key": key },
      body: JSON.stringify({ ...oldBody, description: `Reused ${tag}` }),
    },
  );
  assert.equal(reused.status, 201);
  assert.notEqual(reused.data.transaction.id, -1);
  assert.equal(reused.raw.headers.get("Idempotency-Replayed"), null);
  assert.equal(await ledgerCount("description=$2", [`Reused ${tag}`]), 1);
});

test("Invoice settlement and refund: replay is exact, single-posting and re-authorized", async () => {
  const created = await owner.request<{ invoice: { id: number } }>(
    "/api/sales/invoices",
    {
      method: "POST",
      body: JSON.stringify({
        customerId,
        projectId,
        docType: "invoice",
        deductStock: false,
        items: [
          {
            description: "Idempotent consulting",
            quantity: 1,
            unitPriceCents: 1000,
            taxRateBps: 0,
          },
        ],
      }),
    },
  );
  assert.equal(created.status, 201);
  const invoiceId = created.data.invoice.id;
  const paymentBody = {
    id: invoiceId,
    action: "record_payment",
    amountCents: 1000,
    paymentMethod: "Bank Transfer",
  };
  const paymentKey = `invoice-pay-${tag}`;
  const payments = await Promise.all(
    Array.from({ length: 6 }, () =>
      owner.request("/api/sales/invoices", {
        method: "PATCH",
        headers: { "Idempotency-Key": paymentKey },
        body: JSON.stringify(paymentBody),
      }),
    ),
  );
  assert.deepEqual([...new Set(payments.map((r) => r.status))], [200]);
  assert.deepEqual(
    payments.map((r) => r.data),
    payments.map(() => payments[0].data),
  );
  assert.equal(
    await ledgerCount("invoice_id=$2 and type='income'", [invoiceId]),
    1,
  );
  const replay = await owner.request("/api/sales/invoices", {
    method: "PATCH",
    headers: { "Idempotency-Key": paymentKey },
    body: JSON.stringify(paymentBody),
  });
  assert.equal(replay.status, 200);
  assert.equal(replay.raw.headers.get("Idempotency-Replayed"), "true");

  const refundBody = {
    id: invoiceId,
    action: "refund",
    amountCents: 400,
    reason: "Partial service credit",
  };
  const refundKey = `invoice-refund-${tag}`;
  const refunds = await Promise.all([
    owner.request("/api/sales/invoices", {
      method: "PATCH",
      headers: { "Idempotency-Key": refundKey },
      body: JSON.stringify(refundBody),
    }),
    owner.request("/api/sales/invoices", {
      method: "PATCH",
      headers: { "Idempotency-Key": refundKey },
      body: JSON.stringify(refundBody),
    }),
  ]);
  assert.deepEqual(
    refunds.map((r) => r.status),
    [200, 200],
  );
  assert.deepEqual(refunds[0].data, refunds[1].data);
  assert.equal(
    await ledgerCount("invoice_id=$2 and type='refund'", [invoiceId]),
    1,
  );
  const invoiceState = await inTenant(() =>
    pool.query(
      "select paid_cents,refunded_cents,balance_cents,status from invoices where tenant_id=$1 and id=$2",
      [owner.tenantId, invoiceId],
    ),
  );
  assert.deepEqual(invoiceState.rows[0], {
    paid_cents: "1000",
    refunded_cents: "400",
    balance_cents: "400",
    status: "partial",
  });
  const customerState = await inTenant(() =>
    pool.query(
      "select total_spent_cents from customers where tenant_id=$1 and id=$2",
      [owner.tenantId, customerId],
    ),
  );
  assert.equal(Number(customerState.rows[0].total_spent_cents), 600);

  // Manager has sales:write but not sales:refund. A known valid key must not
  // bypass the more specific permission on replay.
  assert.equal(
    (
      await manager.request("/api/sales/invoices", {
        method: "PATCH",
        headers: { "Idempotency-Key": refundKey },
        body: JSON.stringify(refundBody),
      })
    ).status,
    403,
  );
});

test("Procurement: overpayment is rejected atomically, stale payout conflicts, payout replays once", async () => {
  const vendor = await owner.request<{ vendor: { id: number } }>(
    "/api/procurement",
    {
      method: "POST",
      body: JSON.stringify({
        action: "create_vendor",
        name: `Vendor ${tag.slice(0, 8)}`,
        contactName: "Vendor Contact",
        email: `vendor-${tag}@example.test`,
      }),
    },
  );
  assert.equal(vendor.status, 201);
  const vendorId = vendor.data.vendor.id;
  async function makePo(totalUnits: number) {
    const po = await owner.request<{
      purchaseOrder: { id: number; totalCents: number };
    }>("/api/procurement", {
      method: "POST",
      body: JSON.stringify({
        action: "create_po",
        vendorId,
        items: [
          {
            description: "Settlement fixture",
            quantity: totalUnits,
            unitCost: 10,
            taxRateBps: 0,
          },
        ],
      }),
    });
    assert.equal(po.status, 201);
    const id = po.data.purchaseOrder.id;
    for (const action of ["approve", "receive_goods"]) {
      const result = await owner.request("/api/procurement", {
        method: "PATCH",
        body: JSON.stringify({ id, action }),
      });
      assert.equal(result.status, 200);
    }
    return id;
  }

  const poId = await makePo(1); // 1,000 cents
  const payoutKey = `po-pay-${tag}`;
  const overpaid = await owner.request("/api/procurement", {
    method: "PATCH",
    headers: { "Idempotency-Key": payoutKey },
    body: JSON.stringify({
      id: poId,
      action: "pay_vendor",
      amountCents: 1001,
      expectedPaidCents: 0,
    }),
  });
  assert.equal(overpaid.status, 400);
  assert.match((overpaid.data as { error: string }).error, /exceeds/);
  assert.equal(await ledgerCount("purchase_order_id=$2", [poId]), 0);
  let state = await inTenant(() =>
    pool.query(
      "select paid_cents,balance_cents,status from purchase_orders where tenant_id=$1 and id=$2",
      [owner.tenantId, poId],
    ),
  );
  assert.deepEqual(state.rows[0], {
    paid_cents: "0",
    balance_cents: "1000",
    status: "received",
  });

  // Failed overpayment left no receipt; corrected request may use the key.
  const paidBody = {
    id: poId,
    action: "pay_vendor",
    amountCents: 1000,
    expectedPaidCents: 0,
  };
  const paid = await owner.request("/api/procurement", {
    method: "PATCH",
    headers: { "Idempotency-Key": payoutKey },
    body: JSON.stringify(paidBody),
  });
  assert.equal(paid.status, 200);
  const replays = await Promise.all(
    Array.from({ length: 5 }, () =>
      owner.request("/api/procurement", {
        method: "PATCH",
        headers: { "Idempotency-Key": payoutKey },
        body: JSON.stringify(paidBody),
      }),
    ),
  );
  assert.ok(replays.every((r) => r.status === 200));
  for (const replay of replays) assert.deepEqual(replay.data, paid.data);
  assert.equal(await ledgerCount("purchase_order_id=$2", [poId]), 1);
  assert.equal(
    (
      await manager.request("/api/procurement", {
        method: "PATCH",
        headers: { "Idempotency-Key": payoutKey },
        body: JSON.stringify(paidBody),
      })
    ).status,
    403,
  );

  const partialPo = await makePo(2); // 2,000 cents
  assert.equal(
    (
      await owner.request("/api/procurement", {
        method: "PATCH",
        body: JSON.stringify({
          id: partialPo,
          action: "pay_vendor",
          amountCents: 500,
          expectedPaidCents: 0,
        }),
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await owner.request("/api/procurement", {
        method: "PATCH",
        body: JSON.stringify({
          id: partialPo,
          action: "pay_vendor",
          amountCents: 2000,
          expectedPaidCents: 0,
        }),
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await owner.request("/api/procurement", {
        method: "PATCH",
        body: JSON.stringify({
          id: partialPo,
          action: "pay_vendor",
          amountCents: 1501,
        }),
      })
    ).status,
    400,
  );
  assert.equal(await ledgerCount("purchase_order_id=$2", [partialPo]), 1);
});

test("Payroll: one disbursement per payslip and no aggregate leakage to manager, dashboard or AI", async () => {
  const employee = await owner.request("/api/hrms", {
    method: "POST",
    body: JSON.stringify({
      action: "create_employee",
      fullName: "Payroll Fixture Employee",
      email: `employee-${tag}@example.test`,
      department: "Operations",
      designation: "Operator",
      jurisdiction: "IN",
      baseSalary: 10000,
      allowances: 0,
      deductions: 0,
      taxRateBps: 1000,
    }),
  });
  assert.equal(employee.status, 201);
  const run = await owner.request<{
    runs: Array<{ id: number; netPayCents: number }>;
  }>("/api/hrms", {
    method: "POST",
    body: JSON.stringify({ action: "run_payroll", period: "2026-11" }),
  });
  assert.equal(run.status, 201);
  assert.equal(run.data.runs.length, 1);
  const payslip = run.data.runs[0];
  const payBody = { action: "pay_payslip", payrollId: payslip.id };
  const key = `payroll-${tag}`;
  const payouts = await Promise.all(
    Array.from({ length: 6 }, () =>
      owner.request("/api/hrms", {
        method: "PATCH",
        headers: { "Idempotency-Key": key },
        body: JSON.stringify(payBody),
      }),
    ),
  );
  assert.ok(payouts.every((r) => r.status === 200));
  for (const payout of payouts) assert.deepEqual(payout.data, payouts[0].data);
  assert.equal(await ledgerCount("type='payroll'"), 1);
  assert.equal(
    (
      await owner.request("/api/hrms", {
        method: "PATCH",
        body: JSON.stringify(payBody),
      })
    ).status,
    400,
  );
  assert.equal(
    (
      await manager.request("/api/hrms", {
        method: "PATCH",
        headers: { "Idempotency-Key": key },
        body: JSON.stringify(payBody),
      })
    ).status,
    403,
  );

  const expected = await nonPayrollTotals();
  const ownerFinance = await owner.request<{
    summary: { totalExpenseCents: number; payrollExcluded: boolean };
    profitAndLoss: { expenseCategories: Array<{ category: string }> };
  }>("/api/finance");
  assert.equal(ownerFinance.status, 200);
  assert.equal(ownerFinance.data.summary.payrollExcluded, false);
  assert.equal(
    ownerFinance.data.summary.totalExpenseCents,
    expected.expense + payslip.netPayCents,
  );
  assert.ok(
    ownerFinance.data.profitAndLoss.expenseCategories.some(
      (c) => c.category === "Payroll & Benefits",
    ),
  );

  const managerFinance = await manager.request<{
    summary: {
      totalIncomeCents: number;
      totalExpenseCents: number;
      netProfitCents: number;
      payrollExcluded: boolean;
    };
    profitAndLoss: { expenseCategories: Array<{ category: string }> };
    monthlyReport: Array<{ month: string; expenseCents: number }>;
    transactions: Array<{ type: string }>;
  }>("/api/finance");
  assert.equal(managerFinance.status, 200);
  assert.equal(managerFinance.data.summary.payrollExcluded, true);
  assert.equal(managerFinance.data.summary.totalIncomeCents, expected.income);
  assert.equal(managerFinance.data.summary.totalExpenseCents, expected.expense);
  assert.equal(
    managerFinance.data.summary.netProfitCents,
    expected.income - expected.expense,
  );
  assert.ok(
    managerFinance.data.transactions.every((t) => t.type !== "payroll"),
  );
  assert.ok(
    managerFinance.data.profitAndLoss.expenseCategories.every(
      (c) => c.category !== "Payroll & Benefits",
    ),
  );
  const currentMonth = new Date().toISOString().slice(0, 7);
  assert.equal(
    managerFinance.data.monthlyReport.find((m) => m.month === currentMonth)
      ?.expenseCents,
    expected.currentExpense,
  );

  const dashboard = await manager.request<{
    payrollExcluded: boolean;
    kpis: { expenseCents: number; monthExpenseCents: number };
    charts: {
      expenseCategories: Array<{ category: string }>;
      financialTrends: Array<{ expenses: number }>;
    };
  }>("/api/dashboard");
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.data.payrollExcluded, true);
  assert.equal(dashboard.data.kpis.expenseCents, expected.expense);
  assert.equal(dashboard.data.kpis.monthExpenseCents, expected.currentExpense);
  assert.equal(
    dashboard.data.charts.financialTrends.at(-1)?.expenses,
    Math.round(expected.currentExpense / 100),
  );
  assert.ok(
    dashboard.data.charts.expenseCategories.every(
      (c) => c.category !== "Payroll & Benefits",
    ),
  );

  const askExpenses = (client: TestClient) =>
    client.request<{
      assistantMessage: {
        content: string;
        structuredData: {
          topExpenses?: Array<{ category: string; amountCents: number }>;
        };
      };
    }>("/api/ai", {
      method: "POST",
      body: JSON.stringify({
        action: "chat",
        message: "What are our largest expenses?",
      }),
    });
  const ownerAi = await askExpenses(owner);
  const managerAi = await askExpenses(manager);
  assert.equal(ownerAi.status, 200);
  assert.equal(managerAi.status, 200);
  assert.ok(
    ownerAi.data.assistantMessage.structuredData.topExpenses?.some(
      (e) => e.category === "Payroll & Benefits",
    ),
  );
  assert.ok(
    managerAi.data.assistantMessage.structuredData.topExpenses?.every(
      (e) => e.category !== "Payroll & Benefits",
    ),
  );
  assert.ok(
    managerAi.data.assistantMessage.content.includes(
      formatMoney(expected.expense, "INR"),
    ),
  );
  assert.equal(
    managerAi.data.assistantMessage.content.includes("Payroll & Benefits"),
    false,
  );
});

test("Lead conversion: missing email is recoverable and concurrent conversions create one customer", async () => {
  async function makeLead(title: string, email?: string) {
    const res = await owner.request<{ lead: { id: number } }>(
      "/api/crm/leads",
      {
        method: "POST",
        body: JSON.stringify({
          title,
          contactName: "Conversion Contact",
          company: "Conversion Co",
          email: email || "",
          estimatedValue: 100,
        }),
      },
    );
    assert.equal(res.status, 201);
    return res.data.lead.id;
  }
  const firstLead = await makeLead(`No email ${tag}`);
  assert.equal(
    (
      await owner.request("/api/crm/leads", {
        method: "PATCH",
        body: JSON.stringify({ id: firstLead, convertToCustomer: true }),
      })
    ).status,
    400,
  );
  const email = `MixedCase-${tag}@Example.test`;
  const sameLead = await Promise.all([
    owner.request<{
      convertedCustomer: { id: number };
      lead: { stage: string };
    }>("/api/crm/leads", {
      method: "PATCH",
      body: JSON.stringify({ id: firstLead, email, convertToCustomer: true }),
    }),
    owner.request<{
      convertedCustomer: { id: number };
      lead: { stage: string };
    }>("/api/crm/leads", {
      method: "PATCH",
      body: JSON.stringify({ id: firstLead, email, convertToCustomer: true }),
    }),
  ]);
  assert.deepEqual(
    sameLead.map((r) => r.status),
    [200, 200],
  );
  assert.equal(
    sameLead[0].data.convertedCustomer.id,
    sameLead[1].data.convertedCustomer.id,
  );
  assert.ok(sameLead.every((r) => r.data.lead.stage === "won"));

  const secondLead = await makeLead(`Second ${tag}`, email.toLowerCase());
  const thirdLead = await makeLead(`Third ${tag}`, email.toUpperCase());
  const differentLeads = await Promise.all(
    [secondLead, thirdLead].map((id) =>
      owner.request<{ convertedCustomer: { id: number } }>("/api/crm/leads", {
        method: "PATCH",
        body: JSON.stringify({ id, convertToCustomer: true }),
      }),
    ),
  );
  assert.deepEqual(
    differentLeads.map((r) => r.status),
    [200, 200],
  );
  assert.equal(
    differentLeads[0].data.convertedCustomer.id,
    differentLeads[1].data.convertedCustomer.id,
  );
  const customers = await inTenant(() =>
    pool.query(
      "select id from customers where tenant_id=$1 and lower(email)=lower($2)",
      [owner.tenantId, email],
    ),
  );
  assert.equal(customers.rowCount, 1);
  assert.equal(
    (
      await owner.request("/api/crm/customers", {
        method: "POST",
        body: JSON.stringify({
          name: "Duplicate Identity",
          company: "Duplicate Co",
          email: email.toUpperCase(),
        }),
      })
    ).status,
    409,
  );
});

test("Project spend: API/SQL tamper rejection, concurrent deltas, opposite moves and reversal", async () => {
  assert.equal(
    (
      await owner.request("/api/projects", {
        method: "PATCH",
        body: JSON.stringify({ entity: "project", id: projectId, spent: 1 }),
      })
    ).status,
    400,
  );

  const [projectA, projectB] = await inTenant(async () => {
    const created = await db
      .insert(projects)
      .values([
        {
          tenantId: owner.tenantId,
          code: `PA-${tag.slice(0, 8)}`,
          name: "Spend source A",
          startDate: "2026-12-01",
          deadline: "2027-01-01",
          ownerName: "Fixture",
        },
        {
          tenantId: owner.tenantId,
          code: `PB-${tag.slice(0, 8)}`,
          name: "Spend source B",
          startDate: "2026-12-01",
          deadline: "2027-01-01",
          ownerName: "Fixture",
        },
      ])
      .returning({ id: projects.id });
    return created.map((p) => p.id);
  });
  await inTenant(async () => {
    await assert.rejects(
      pool.query(
        "insert into projects(tenant_id,code,name,spent_cents,start_date,deadline,owner_name) values($1,'BAD-SPEND','Bad',1,'2026-12-01','2027-01-01','Fixture')",
        [owner.tenantId],
      ),
      (e) => pgCode(e) === "P0001",
    );
    await assert.rejects(
      pool.query(
        "update projects set spent_cents=spent_cents+1 where tenant_id=$1 and id=$2",
        [owner.tenantId, projectA],
      ),
      (e) => pgCode(e) === "P0001",
    );
    await assert.rejects(
      pool.query("select opspilot_adjust_project_spend($1,$2,1)", [
        owner.tenantId,
        projectA,
      ]),
      (e) => pgCode(e) === "42501",
    );
    await assert.rejects(
      pool.query(
        "insert into transactions(tenant_id,entry_number,type,direction,category,amount_cents,transaction_date,description,actor_name) values($1,$2,'expense','debit','Invalid',0,'2026-12-12','zero','Fixture')",
        [owner.tenantId, `ZERO-${tag}`],
      ),
      (e) => pgCode(e) === "23514",
    );

    await Promise.all(
      Array.from({ length: 32 }, (_, i) =>
        pool.query(
          "insert into transactions(tenant_id,project_id,entry_number,type,direction,category,amount_cents,transaction_date,description,actor_name) values($1,$2,$3,'expense','debit','Concurrency',3,'2026-12-12','delta','Fixture')",
          [owner.tenantId, projectA, `DELTA-${tag}-${i}`],
        ),
      ),
    );
    await pool.query(
      "insert into transactions(tenant_id,project_id,entry_number,type,direction,category,amount_cents,transaction_date,description,actor_name) values($1,$2,$3,'income','credit','Concurrency',9999,'2026-12-12','credit ignored','Fixture')",
      [owner.tenantId, projectA, `CREDIT-${tag}`],
    );
    const spent = await pool.query<{ spent_cents: string }>(
      "select spent_cents from projects where tenant_id=$1 and id=$2",
      [owner.tenantId, projectA],
    );
    assert.equal(Number(spent.rows[0].spent_cents), 96);

    // Opposite A->B and B->A moves must acquire project rows in one order.
    for (let round = 0; round < 16; round += 1) {
      const inserted = await pool.query<{ id: number }>(
        `insert into transactions(tenant_id,project_id,entry_number,type,direction,category,amount_cents,transaction_date,description,actor_name)
         values ($1,$2,$3,'expense','debit','Move',100,'2026-12-12','move A','Fixture'),
                ($1,$4,$5,'expense','debit','Move',200,'2026-12-12','move B','Fixture')
         returning id`,
        [
          owner.tenantId,
          projectA,
          `MA-${tag}-${round}`,
          projectB,
          `MB-${tag}-${round}`,
        ],
      );
      const [moveA, moveB] = inserted.rows.map((r) => r.id);
      await Promise.all([
        db.transaction((tx) =>
          tx.execute(
            sql`update transactions set project_id=${projectB} where tenant_id=${owner.tenantId} and id=${moveA}`,
          ),
        ),
        db.transaction((tx) =>
          tx.execute(
            sql`update transactions set project_id=${projectA} where tenant_id=${owner.tenantId} and id=${moveB}`,
          ),
        ),
      ]);
    }
    const reconciled = await pool.query<{
      id: number;
      spent_cents: string;
      expected: string;
    }>(
      `select p.id,p.spent_cents,coalesce(sum(t.amount_cents) filter (where t.status='posted' and t.direction='debit'),0)::text expected
       from projects p left join transactions t on t.tenant_id=p.tenant_id and t.project_id=p.id
       where p.tenant_id=$1 and p.id=any($2) group by p.id order by p.id`,
      [owner.tenantId, [projectA, projectB]],
    );
    assert.equal(reconciled.rowCount, 2);
    for (const row of reconciled.rows)
      assert.equal(BigInt(row.spent_cents), BigInt(row.expected));
  });

  const posted = await owner.request<{ transaction: { id: number } }>(
    "/api/finance",
    {
      method: "POST",
      body: JSON.stringify({
        type: "expense",
        category: "Project Ops",
        description: `Reversible ${tag}`,
        amountCents: 300,
        projectId: projectB,
      }),
    },
  );
  assert.equal(posted.status, 201);
  const reverseBody = {
    id: posted.data.transaction.id,
    reason: "Correct project allocation",
  };
  const reverseKey = `reverse-${tag}`;
  const reversals = await Promise.all(
    Array.from({ length: 4 }, () =>
      owner.request("/api/finance", {
        method: "PATCH",
        headers: { "Idempotency-Key": reverseKey },
        body: JSON.stringify(reverseBody),
      }),
    ),
  );
  assert.ok(reversals.every((r) => r.status === 200));
  for (const reversal of reversals)
    assert.deepEqual(reversal.data, reversals[0].data);
  assert.equal(
    await ledgerCount("reversal_of_id=$2", [posted.data.transaction.id]),
    1,
  );
  await inTenant(async () => {
    const result = await pool.query<{
      spent_cents: string;
      expected: string;
    }>(
      `select p.spent_cents,coalesce(sum(t.amount_cents) filter (where t.status='posted' and t.direction='debit'),0)::text expected
       from projects p left join transactions t on t.tenant_id=p.tenant_id and t.project_id=p.id
       where p.tenant_id=$1 and p.id=$2 group by p.id`,
      [owner.tenantId, projectB],
    );
    assert.equal(
      BigInt(result.rows[0].spent_cents),
      BigInt(result.rows[0].expected),
    );
    await assert.rejects(
      pool.query(
        "insert into transactions(tenant_id,entry_number,type,direction,category,amount_cents,transaction_date,description,status,reversal_of_id,actor_name) values($1,$2,'reversal','credit','Duplicate',1,'2026-12-12','duplicate','reversed',$3,'Fixture')",
        [owner.tenantId, `DUPREV-${tag}`, posted.data.transaction.id],
      ),
      (e) => pgCode(e) === "23505",
    );
  });
});

test(
  "Lock ordering: reversed PO and invoice item order cannot deadlock or lose stock",
  { timeout: 45_000 },
  async () => {
    const vendor = await owner.request<{ vendor: { id: number } }>(
      "/api/procurement",
      {
        method: "POST",
        body: JSON.stringify({
          action: "create_vendor",
          name: `Stock Vendor ${tag.slice(0, 8)}`,
          contactName: "Stock Contact",
          email: `stock-vendor-${tag}@example.test`,
        }),
      },
    );
    const productIds: number[] = [];
    for (const label of ["LOW", "HIGH"]) {
      const product = await owner.request<{ product: { id: number } }>(
        "/api/inventory",
        {
          method: "POST",
          body: JSON.stringify({
            sku: `${label}-${tag.slice(0, 12)}`,
            name: `${label} lock product`,
            purchasePrice: 5,
            sellingPrice: 10,
            taxRateBps: 0,
            stockQuantity: 1000,
            reorderLevel: 0,
          }),
        },
      );
      assert.equal(product.status, 201);
      productIds.push(product.data.product.id);
    }
    const [lowId, highId] = [...productIds].sort((a, b) => a - b);
    const actions: Array<
      () => Promise<{ status: number; data: { error?: string } }>
    > = [];
    for (let round = 0; round < 8; round += 1) {
      const poProducts = round % 2 ? [lowId, highId] : [highId, lowId];
      const invoiceProducts = round % 2 ? [highId, lowId] : [lowId, highId];
      const po = await owner.request<{ purchaseOrder: { id: number } }>(
        "/api/procurement",
        {
          method: "POST",
          body: JSON.stringify({
            action: "create_po",
            vendorId: vendor.data.vendor.id,
            items: poProducts.map((productId) => ({
              productId,
              description: "Concurrent replenishment",
              quantity: 2,
              unitCost: 5,
              taxRateBps: 0,
            })),
          }),
        },
      );
      assert.equal(po.status, 201);
      const poId = po.data.purchaseOrder.id;
      assert.equal(
        (
          await owner.request("/api/procurement", {
            method: "PATCH",
            body: JSON.stringify({ id: poId, action: "approve" }),
          })
        ).status,
        200,
      );
      const quotation = await owner.request<{ invoice: { id: number } }>(
        "/api/sales/invoices",
        {
          method: "POST",
          body: JSON.stringify({
            customerId,
            docType: "quotation",
            deductStock: false,
            items: invoiceProducts.map((productId) => ({
              productId,
              description: "Concurrent stock issue",
              quantity: 1,
              unitPriceCents: 1000,
              taxRateBps: 0,
            })),
          }),
        },
      );
      assert.equal(quotation.status, 201);
      actions.push(() =>
        owner.request("/api/procurement", {
          method: "PATCH",
          body: JSON.stringify({ id: poId, action: "receive_goods" }),
        }),
      );
      actions.push(() =>
        owner.request("/api/sales/invoices", {
          method: "PATCH",
          body: JSON.stringify({
            id: quotation.data.invoice.id,
            action: "convert_to_invoice",
          }),
        }),
      );
    }
    // Interleave writers rather than running all receipts then all invoices.
    const shuffled = actions
      .map((action, index) => ({ action, sort: (index * 7) % actions.length }))
      .sort((a, b) => a.sort - b.sort)
      .map((x) => x.action);
    const results = await Promise.all(shuffled.map((run) => run()));
    assert.deepEqual(
      results.filter((r) => r.status !== 200),
      [],
    );
    await inTenant(async () => {
      for (const id of productIds) {
        const { rows } = await pool.query<{
          stock_quantity: number;
          movement_sum: string;
        }>(
          `select p.stock_quantity,
          (1000 + coalesce((select sum(quantity_delta) from stock_movements sm
            where sm.tenant_id=p.tenant_id and sm.product_id=p.id and sm.reference_type<>'OPENING'),0))::text movement_sum
         from products p where p.tenant_id=$1 and p.id=$2`,
          [owner.tenantId, id],
        );
        assert.equal(rows[0].stock_quantity, 1008);
        assert.equal(rows[0].stock_quantity, Number(rows[0].movement_sum));
      }
    });
  },
);

test("AI receipt posting: non-saving extraction needs no key; saving replays one ledger write", async () => {
  const rawText =
    "Vendor: CloudCorp\nInvoice #: CC-99\nDate: 2026-03-15\nSubtotal: ₹10,000\nGST (18%): ₹1,800\nTotal Amount: ₹11,800";
  assert.equal(
    (
      await owner.request("/api/ai", {
        method: "POST",
        headers: { "Idempotency-Key": "" },
        body: JSON.stringify({
          action: "extract_receipt",
          rawText,
          saveAsExpense: false,
        }),
      })
    ).status,
    200,
  );
  const body = JSON.stringify({
    action: "extract_receipt",
    rawText,
    saveAsExpense: true,
  });
  assert.equal(
    (
      await owner.request("/api/ai", {
        method: "POST",
        headers: { "Idempotency-Key": "" },
        body,
      })
    ).status,
    400,
  );
  const key = `ai-receipt-${tag}`;
  const results = await Promise.all(
    Array.from({ length: 4 }, () =>
      owner.request<{ savedTransaction: { id: number; entryNumber: string } }>(
        "/api/ai",
        {
          method: "POST",
          headers: { "Idempotency-Key": key },
          body,
        },
      ),
    ),
  );
  assert.ok(results.every((r) => r.status === 200));
  assert.equal(new Set(results.map((r) => r.data.savedTransaction.id)).size, 1);
  assert.equal(await ledgerCount("entry_number like 'AIX-%'"), 1);
});
