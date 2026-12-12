import { sql } from "drizzle-orm";
import { db } from "@/db";

// Every helper repeats tenant_id even though RLS is also active. Callers must
// already be inside a request/worker tenant scope.
const withoutPayroll = (excluded: boolean) =>
  excluded ? sql`and type <> 'payroll'` : sql``;

const cents = (value: unknown): number => Number(value || 0);

export interface CashTotals {
  incomeCents: number;
  expenseCents: number;
}

export async function getCashTotals(
  tenantId: number,
  payrollExcluded: boolean,
): Promise<CashTotals> {
  const result = await db.execute(sql`
    select
      coalesce(sum(amount_cents) filter (where direction = 'credit'), 0)::text as income_cents,
      coalesce(sum(amount_cents) filter (where direction = 'debit'), 0)::text as expense_cents
    from transactions
    where tenant_id = ${tenantId} and status = 'posted'
      ${withoutPayroll(payrollExcluded)}
  `);
  const row = result.rows[0];
  return {
    incomeCents: cents(row?.income_cents),
    expenseCents: cents(row?.expense_cents),
  };
}

export interface MonthlyCash {
  month: string;
  incomeCents: number;
  expenseCents: number;
}

export async function getMonthlyCash(
  tenantId: number,
  payrollExcluded: boolean,
  range?: { firstMonth: string; lastMonth: string },
): Promise<MonthlyCash[]> {
  const result = await db.execute(sql`
    select
      left(transaction_date, 7) as month,
      coalesce(sum(amount_cents) filter (where direction = 'credit'), 0)::text as income_cents,
      coalesce(sum(amount_cents) filter (where direction = 'debit'), 0)::text as expense_cents
    from transactions
    where tenant_id = ${tenantId} and status = 'posted'
      ${withoutPayroll(payrollExcluded)}
      ${range ? sql`and left(transaction_date, 7) between ${range.firstMonth} and ${range.lastMonth}` : sql``}
    group by left(transaction_date, 7)
    order by month
  `);
  return result.rows.map((row) => ({
    month: String(row.month),
    incomeCents: cents(row.income_cents),
    expenseCents: cents(row.expense_cents),
  }));
}

export interface CategoryTotal {
  category: string;
  amountCents: number;
}

/** Return the top categories and, for charts, an explicit aggregate Other row. */
export async function getCategoryTotals(
  tenantId: number,
  payrollExcluded: boolean,
  direction: "credit" | "debit",
  options: { limit: number; includeOther: boolean },
): Promise<CategoryTotal[]> {
  if (!options.includeOther) {
    const result = await db.execute(sql`
      select category, sum(amount_cents)::text as amount_cents
      from transactions
      where tenant_id = ${tenantId} and status = 'posted'
        and direction = ${direction}
        ${withoutPayroll(payrollExcluded)}
      group by category
      order by sum(amount_cents) desc, category asc
      limit ${options.limit}
    `);
    return result.rows.map((row) => ({
      category: String(row.category),
      amountCents: cents(row.amount_cents),
    }));
  }

  const result = await db.execute(sql`
    with grouped as (
      select category, sum(amount_cents)::bigint as amount_cents
      from transactions
      where tenant_id = ${tenantId} and status = 'posted'
        and direction = ${direction}
        ${withoutPayroll(payrollExcluded)}
      group by category
    ), ranked as (
      select category, amount_cents,
        (row_number() over (order by amount_cents desc, category asc))::int as position
      from grouped
    )
    select
      case when position <= ${options.limit} then category else 'Other' end as category,
      sum(amount_cents)::text as amount_cents,
      min(position)::int as position
    from ranked
    group by 1
    order by position
  `);
  return result.rows.map((row) => ({
    category: String(row.category),
    amountCents: cents(row.amount_cents),
  }));
}

export interface LargeDebit {
  description: string;
  category: string;
  amountCents: number;
  date: string;
}

export async function getLargeDebits(
  tenantId: number,
  payrollExcluded: boolean,
  limit = 3,
): Promise<LargeDebit[]> {
  const result = await db.execute(sql`
    with debits as (
      select description, category, amount_cents, transaction_date, id,
        avg(amount_cents) over () as average_amount
      from transactions
      where tenant_id = ${tenantId} and status = 'posted'
        and direction = 'debit'
        ${withoutPayroll(payrollExcluded)}
    )
    select description, category, amount_cents::text, transaction_date
    from debits
    where amount_cents::numeric > average_amount * 1.75
    order by amount_cents desc, id desc
    limit ${limit}
  `);
  return result.rows.map((row) => ({
    description: String(row.description),
    category: String(row.category),
    amountCents: cents(row.amount_cents),
    date: String(row.transaction_date),
  }));
}

export interface OpenInvoiceStats {
  count: number;
  balanceCents: number;
  overdueCount: number;
  overdueCents: number;
}

export async function getOpenInvoiceStats(
  tenantId: number,
  today: string,
  excludePaidStatus = false,
): Promise<OpenInvoiceStats> {
  const result = await db.execute(sql`
    select
      count(*)::int as count,
      coalesce(sum(balance_cents), 0)::text as balance_cents,
      count(*) filter (where status = 'overdue' or due_date < ${today})::int as overdue_count,
      coalesce(sum(balance_cents) filter (where status = 'overdue' or due_date < ${today}), 0)::text as overdue_cents
    from invoices
    where tenant_id = ${tenantId} and doc_type = 'invoice'
      and balance_cents > 0 and status <> 'cancelled'
      ${excludePaidStatus ? sql`and status <> 'paid'` : sql``}
  `);
  const row = result.rows[0];
  return {
    count: Number(row?.count || 0),
    balanceCents: cents(row?.balance_cents),
    overdueCount: Number(row?.overdue_count || 0),
    overdueCents: cents(row?.overdue_cents),
  };
}

export async function getOpenPurchaseOrderStats(tenantId: number): Promise<{
  count: number;
  balanceCents: number;
}> {
  const result = await db.execute(sql`
    select count(*)::int as count, coalesce(sum(balance_cents), 0)::text as balance_cents
    from purchase_orders
    where tenant_id = ${tenantId} and balance_cents > 0 and status <> 'cancelled'
  `);
  return {
    count: Number(result.rows[0]?.count || 0),
    balanceCents: cents(result.rows[0]?.balance_cents),
  };
}
