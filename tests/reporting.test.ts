import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { pool } from "../src/db";
import { withTenantScope } from "../src/db/tenant-context";
import { getLargeDebits } from "../src/lib/report-queries";
import { assertPrivateFixture, fixtureCode } from "./fixture-mail";
import { makeClient, type TestClient } from "./http-client";

const tag = randomUUID();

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
const short = tag.slice(0, 8);
const owner = makeClient();
const manager = makeClient();
const ownerEmail = `report-owner-${tag}@example.test`;
const managerEmail = `report-manager-${tag}@example.test`;
let expectedReceivables = 0;
let expectedPayables = 0;

interface Meta {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}
interface FinancePayload {
  summary: {
    totalIncomeCents: number;
    totalExpenseCents: number;
    netProfitCents: number;
    receivablesCents: number;
    payablesCents: number;
    payrollExcluded: boolean;
  };
  profitAndLoss: {
    incomeCategories: Array<{ category: string; amountCents: number }>;
    expenseCategories: Array<{ category: string; amountCents: number }>;
  };
  monthlyReport: Array<{
    month: string;
    incomeCents: number;
    expenseCents: number;
  }>;
  transactions: Array<{ id: number }>;
  receivables: Array<{ id: number }>;
  payables: Array<{ id: number }>;
  pagination: Meta;
  receivablesPagination: Meta;
  payablesPagination: Meta;
}
interface DashboardPayload {
  kpis: {
    revenueCents: number;
    expenseCents: number;
    monthRevenueCents: number;
    monthExpenseCents: number;
    outstandingCents: number;
    overdueInvoicesCount: number;
    customersCount: number;
    inventoryAlertsCount: number;
  };
  charts: {
    financialTrends: Array<{ revenue: number; expenses: number }>;
    expenseCategories: Array<{ category: string; amountCents: number }>;
    customerAcquisition: Array<{
      customers: number;
      newCustomers: number;
      activeAccounts: number;
    }>;
  };
  lowStockItems: Array<{ id: number; stockQuantity: number }>;
  lowStockSummary: {
    total: number;
    returned: number;
    limit: number;
    truncated: boolean;
  };
}
interface AiPayload {
  assistantMessage: {
    content: string;
    pendingAction: unknown;
    structuredData: {
      overdueInvoices?: Array<{ id: number }>;
      overdueInvoiceCount?: number;
      overdueInvoicesTruncated?: boolean;
      lowStockProducts?: Array<{ id: number }>;
      lowStockProductCount?: number;
      lowStockProductsTruncated?: boolean;
      topExpenses?: Array<{ category: string; amountCents: number }>;
    };
  };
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

async function inTenant<T>(work: () => Promise<T>): Promise<T> {
  return withTenantScope({ tenantId: owner.tenantId }, work);
}

async function expectedCash(includePayroll: boolean, monthPrefix?: string) {
  return inTenant(async () => {
    const result = await pool.query<{
      income: string;
      expense: string;
    }>(
      `select
        coalesce(sum(amount_cents) filter(where direction='credit'),0)::text income,
        coalesce(sum(amount_cents) filter(where direction='debit'),0)::text expense
       from transactions
       where tenant_id=$1 and status='posted'
         and ($2::boolean or type<>'payroll')
         and ($3::text is null or left(transaction_date,7)=$3)`,
      [owner.tenantId, includePayroll, monthPrefix || null],
    );
    return {
      income: Number(result.rows[0].income),
      expense: Number(result.rows[0].expense),
    };
  });
}

function sixMonthRange() {
  const now = new Date();
  const months: string[] = [];
  for (let i = 5; i >= 0; i -= 1) {
    const date = new Date(now.getFullYear(), now.getMonth() - i, 1);
    months.push(
      `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`,
    );
  }
  return months;
}

async function ask(client: TestClient, message: string) {
  const response = await client.request<AiPayload>("/api/ai", {
    method: "POST",
    body: JSON.stringify({ action: "chat", message }),
  });
  assert.equal(response.status, 200);
  return response.data.assistantMessage;
}

before(async () => {
  assertPrivateFixture();
  const registered = await owner.request("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName: "Reporting Fixture Owner",
      email: ownerEmail,
      password: "ReportingPass!2026",
      workspaceName: `Reporting Fixture ${tag}`,
      currency: "INR",
      jurisdiction: "IN",
    }),
  });
  assert.equal(registered.status, 201);
  await assertSession(owner, ownerEmail);
  await upgradeFixtureWorkspace(ownerEmail);

  const invitation = await owner.request("/api/workspace/members", {
    method: "POST",
    body: JSON.stringify({ email: managerEmail, role: "manager" }),
  });
  assert.equal(invitation.status, 201);
  const joined = await manager.request("/api/auth/register", {
    method: "POST",
    body: JSON.stringify({
      fullName: "Reporting Fixture Manager",
      email: managerEmail,
      password: "ReportingPass!2026",
      inviteCode: await fixtureCode("invitation", managerEmail),
    }),
  });
  assert.equal(joined.status, 201);
  await assertSession(manager, managerEmail);

  const customer = await owner.request<{ customer: { id: number } }>(
    "/api/crm/customers",
    {
      method: "POST",
      body: JSON.stringify({
        name: "Report Customer",
        company: "Report Customer Ltd",
        email: `report-customer-${tag}@example.test`,
      }),
    },
  );
  assert.equal(customer.status, 201);
  const customerId = customer.data.customer.id;

  for (let index = 1; index <= 12; index += 1) {
    const response = await owner.request<{
      invoice: { id: number; totalCents: number };
    }>("/api/sales/invoices", {
      method: "POST",
      body: JSON.stringify({
        customerId,
        docType: "invoice",
        issueDate: "2026-01-01",
        dueDate: "2026-01-15",
        deductStock: false,
        items: [
          {
            description: `Overdue reporting service ${index}`,
            quantity: 1,
            unitPriceCents: 1000 + index,
            taxRateBps: 0,
          },
        ],
      }),
    });
    assert.equal(response.status, 201);
    expectedReceivables += response.data.invoice.totalCents;
  }

  const vendor = await owner.request<{ vendor: { id: number } }>(
    "/api/procurement",
    {
      method: "POST",
      body: JSON.stringify({
        action: "create_vendor",
        name: "Reporting Vendor",
        contactName: "Vendor Owner",
        email: `report-vendor-${tag}@example.test`,
      }),
    },
  );
  assert.equal(vendor.status, 201);
  for (let index = 1; index <= 7; index += 1) {
    const response = await owner.request<{
      purchaseOrder: { id: number; balanceCents: number };
    }>("/api/procurement", {
      method: "POST",
      body: JSON.stringify({
        action: "create_po",
        vendorId: vendor.data.vendor.id,
        expectedDate: "2027-01-15",
        items: [
          {
            description: `Reporting supplies ${index}`,
            quantity: 1,
            unitCost: 10 + index,
            taxRateBps: 0,
          },
        ],
      }),
    });
    assert.equal(response.status, 201);
    expectedPayables += response.data.purchaseOrder.balanceCents;
  }

  await inTenant(async () => {
    await pool.query(
      `insert into transactions
        (tenant_id,entry_number,type,direction,category,amount_cents,payment_method,transaction_date,description,status,actor_name)
       select $1,
         $2 || '-' || g,
         case when g % 9 = 0 then 'payroll' when g % 2 = 0 then 'income' else 'expense' end,
         case when g % 9 = 0 or g % 2 = 1 then 'debit' else 'credit' end,
         'Cat ' || lpad((g % 25)::text, 2, '0'),
         100 + g * 137,
         'SQL Fixture',
         to_char(current_date - (g % 240), 'YYYY-MM-DD'),
         'Report fixture ' || g,
         case when g % 11 = 0 then 'reversed' else 'posted' end,
         'Report Fixture'
       from generate_series(1, 180) g`,
      [owner.tenantId, `RPT-${short}`],
    );
    await pool.query(
      `insert into products (tenant_id,sku,name,stock_quantity,reorder_level)
       select $1, $2 || '-' || g, 'Low stock fixture ' || g, g % 4, 5
       from generate_series(1, 30) g`,
      [owner.tenantId, `RPT-SKU-${short}`],
    );
  });
});

after(async () => {
  await pool.end();
});

test("Finance SQL reports remain complete while ledger, receivable and payable lists paginate independently", async () => {
  const first = await owner.request<FinancePayload>(
    "/api/finance?page=1&pageSize=5",
  );
  assert.equal(first.status, 200);
  assert.equal(first.data.transactions.length, 5);
  assert.equal(first.data.receivables.length, 5);
  assert.equal(first.data.payables.length, 5);
  assert.equal(first.data.pagination.total, 180);
  assert.equal(first.data.receivablesPagination.total, 12);
  assert.equal(first.data.payablesPagination.total, 7);

  const second = await owner.request<FinancePayload>(
    "/api/finance?page=2&receivablesPage=2&payablesPage=2&pageSize=5",
  );
  assert.equal(second.status, 200);
  assert.equal(second.data.transactions.length, 5);
  assert.equal(second.data.receivables.length, 5);
  assert.equal(second.data.payables.length, 2);
  for (const key of ["transactions", "receivables", "payables"] as const) {
    const left = new Set(first.data[key].map((row) => row.id));
    assert.ok(second.data[key].every((row) => !left.has(row.id)));
  }
  assert.deepEqual(second.data.summary, first.data.summary);
  assert.deepEqual(second.data.monthlyReport, first.data.monthlyReport);

  const expected = await expectedCash(true);
  assert.equal(first.data.summary.totalIncomeCents, expected.income);
  assert.equal(first.data.summary.totalExpenseCents, expected.expense);
  assert.equal(
    first.data.summary.netProfitCents,
    expected.income - expected.expense,
  );
  assert.equal(first.data.summary.receivablesCents, expectedReceivables);
  assert.equal(first.data.summary.payablesCents, expectedPayables);
  assert.equal(
    first.data.profitAndLoss.incomeCategories.reduce(
      (sum, row) => sum + row.amountCents,
      0,
    ),
    expected.income,
  );
  assert.equal(
    first.data.profitAndLoss.expenseCategories.reduce(
      (sum, row) => sum + row.amountCents,
      0,
    ),
    expected.expense,
  );
  assert.ok(
    first.data.profitAndLoss.expenseCategories.some(
      (row) => row.category === "Other",
    ),
  );
  assert.equal(
    first.data.monthlyReport.reduce((sum, row) => sum + row.incomeCents, 0),
    expected.income,
  );

  const filtered = await owner.request<FinancePayload>(
    "/api/finance?direction=debit&category=Cat%2003&page=2&pageSize=2",
  );
  assert.equal(filtered.status, 200);
  const expectedPage = await inTenant(() =>
    pool.query<{ id: number; total: number }>(
      `with matched as (
        select id, count(*) over ()::int total from transactions
        where tenant_id=$1 and direction='debit' and category='Cat 03'
        order by transaction_date desc, id desc limit 2 offset 2
      ) select * from matched`,
      [owner.tenantId],
    ),
  );
  assert.deepEqual(
    filtered.data.transactions.map((row) => row.id),
    expectedPage.rows.map((row) => row.id),
  );
  assert.equal(filtered.data.pagination.page, 2);
  assert.equal(filtered.data.pagination.hasPreviousPage, true);
  assert.deepEqual(filtered.data.summary, first.data.summary);

  const defaultPage = await owner.request<FinancePayload>("/api/finance");
  assert.equal(defaultPage.data.transactions.length, 50);
  assert.equal(defaultPage.data.pagination.pageSize, 50);
  for (const path of [
    "/api/finance?pageSize=101",
    "/api/finance?page=0",
    "/api/finance?page=10001",
    "/api/finance?direction=sideways",
  ]) {
    assert.equal((await owner.request(path)).status, 400, path);
  }
});

test("Dashboard uses SQL KPIs/trends and reports bounded low-stock preview metadata", async () => {
  const response = await owner.request<DashboardPayload>("/api/dashboard");
  assert.equal(response.status, 200);
  const data = response.data;
  const all = await expectedCash(true);
  const currentMonth = new Date().toISOString().slice(0, 7);
  const current = await expectedCash(true, currentMonth);
  assert.equal(data.kpis.revenueCents, all.income);
  assert.equal(data.kpis.expenseCents, all.expense);
  assert.equal(data.kpis.monthRevenueCents, current.income);
  assert.equal(data.kpis.monthExpenseCents, current.expense);
  assert.equal(data.kpis.outstandingCents, expectedReceivables);
  assert.equal(data.kpis.overdueInvoicesCount, 12);
  assert.equal(data.kpis.customersCount, 1);
  assert.equal(data.kpis.inventoryAlertsCount, 30);
  assert.equal(data.lowStockItems.length, 25);
  assert.deepEqual(data.lowStockSummary, {
    total: 30,
    returned: 25,
    limit: 25,
    truncated: true,
  });
  assert.equal(
    data.charts.expenseCategories.reduce(
      (sum, row) => sum + row.amountCents,
      0,
    ),
    all.expense,
  );

  const months = sixMonthRange();
  const expectedTrend = await inTenant(() =>
    pool.query<{
      month: string;
      revenue: string;
      expenses: string;
    }>(
      `select left(transaction_date,7) as month,
        coalesce(sum(amount_cents) filter(where direction='credit'),0)::text revenue,
        coalesce(sum(amount_cents) filter(where direction='debit'),0)::text expenses
       from transactions
       where tenant_id=$1 and status='posted' and left(transaction_date,7) between $2 and $3
       group by 1 order by 1`,
      [owner.tenantId, months[0], months[months.length - 1]],
    ),
  );
  const byMonth = new Map(expectedTrend.rows.map((row) => [row.month, row]));
  assert.deepEqual(
    data.charts.financialTrends.map(({ revenue, expenses }) => ({
      revenue,
      expenses,
    })),
    months.map((month) => {
      const revenue = Math.round(
        Number(byMonth.get(month)?.revenue || 0) / 100,
      );
      const expenses = Math.round(
        Number(byMonth.get(month)?.expenses || 0) / 100,
      );
      return { revenue, expenses };
    }),
  );
  assert.equal(data.charts.customerAcquisition.at(-1)?.activeAccounts, 1);

  const indexes = await pool.query<{ indexname: string }>(
    "select indexname from pg_indexes where schemaname='public' and indexname=any($1)",
    [
      [
        "customers_tenant_created_idx",
        "invoices_open_report_idx",
        "purchase_orders_open_report_idx",
        "tasks_open_due_idx",
        "transactions_list_page_idx",
      ],
    ],
  );
  assert.equal(indexes.rowCount, 5);
});

test("AI keeps exact report counts, bounded previews and refuses partial bulk reminders", async () => {
  const overdue = await ask(owner, "Show all overdue invoices");
  assert.equal(overdue.structuredData.overdueInvoices?.length, 10);
  assert.equal(overdue.structuredData.overdueInvoiceCount, 12);
  assert.equal(overdue.structuredData.overdueInvoicesTruncated, true);
  assert.equal(overdue.pendingAction, null);
  assert.match(overdue.content, /12 invoices/);
  assert.match(overdue.content, /Showing the 10 largest of 12/);

  const stock = await ask(owner, "Which inventory products are low stock?");
  assert.equal(stock.structuredData.lowStockProducts?.length, 20);
  assert.equal(stock.structuredData.lowStockProductCount, 30);
  assert.equal(stock.structuredData.lowStockProductsTruncated, true);

  const expenses = await ask(owner, "What are our largest expenses?");
  const expectedTop = await inTenant(() =>
    pool.query<{ category: string; amount: string }>(
      `select category,sum(amount_cents)::text amount from transactions
       where tenant_id=$1 and status='posted' and direction='debit'
       group by category order by sum(amount_cents) desc,category asc limit 5`,
      [owner.tenantId],
    ),
  );
  assert.deepEqual(
    expenses.structuredData.topExpenses?.map((row) => ({
      category: row.category,
      amount: row.amountCents,
    })),
    expectedTop.rows.map((row) => ({
      category: row.category,
      amount: Number(row.amount),
    })),
  );

  const expectedLarge = await inTenant(() =>
    pool.query<{
      description: string;
      category: string;
      amount_cents: string;
      transaction_date: string;
    }>(
      `with debits as (
        select *,avg(amount_cents) over() avg_amount from transactions
        where tenant_id=$1 and status='posted' and direction='debit'
      ) select description,category,amount_cents::text,transaction_date from debits
      where amount_cents::numeric>avg_amount*1.75
      order by amount_cents desc,id desc limit 3`,
      [owner.tenantId],
    ),
  );
  assert.deepEqual(
    await inTenant(() => getLargeDebits(owner.tenantId, false)),
    expectedLarge.rows.map((row) => ({
      description: row.description,
      category: row.category,
      amountCents: Number(row.amount_cents),
      date: row.transaction_date,
    })),
  );
});

test("Large Finance, Dashboard and AI reports still exclude all payroll before aggregation for managers", async () => {
  const finance = await manager.request<FinancePayload>(
    "/api/finance?pageSize=100",
  );
  assert.equal(finance.status, 200);
  const expectedAll = await expectedCash(false);
  assert.equal(finance.data.summary.payrollExcluded, true);
  assert.equal(finance.data.summary.totalIncomeCents, expectedAll.income);
  assert.equal(finance.data.summary.totalExpenseCents, expectedAll.expense);
  assert.ok(finance.data.pagination.total < 180);

  const dashboard = await manager.request<DashboardPayload>("/api/dashboard");
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.data.kpis.revenueCents, expectedAll.income);
  assert.equal(dashboard.data.kpis.expenseCents, expectedAll.expense);

  const ai = await ask(manager, "Summarize our business expenses");
  assert.equal(ai.structuredData.topExpenses?.length, 5);
  const expectedTop = await inTenant(() =>
    pool.query<{ amount: string }>(
      `select sum(amount_cents)::text amount from (
        select category,sum(amount_cents) amount_cents from transactions
        where tenant_id=$1 and status='posted' and direction='debit' and type<>'payroll'
        group by category order by sum(amount_cents) desc,category asc limit 5
      ) top`,
      [owner.tenantId],
    ),
  );
  assert.equal(
    ai.structuredData.topExpenses?.reduce(
      (sum, row) => sum + row.amountCents,
      0,
    ),
    Number(expectedTop.rows[0].amount),
  );
});
