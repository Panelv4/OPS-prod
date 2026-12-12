import { withRequestScope } from "@/db/tenant-context";
import { NextResponse } from "next/server";
import { and, desc, eq, inArray, lte, ne, sql } from "drizzle-orm";
import { db } from "@/db";
import {
  attendanceRecords,
  auditLogs,
  milestones,
  employees,
  leads,
  products,
  projects,
  tasks,
} from "@/db/schema";
import { handleApiError, requireAuth } from "@/lib/auth";
import { DEFAULT_DASHBOARD_WIDGETS, canViewPayroll } from "@/lib/permissions";
import {
  getCashTotals,
  getCategoryTotals,
  getMonthlyCash,
  getOpenInvoiceStats,
} from "@/lib/report-queries";

const STAGE_ORDER = [
  "new",
  "contacted",
  "qualified",
  "proposal",
  "negotiation",
  "won",
  "lost",
];

function getLastSixMonths(): string[] {
  const result: string[] = [];
  const now = new Date();
  for (let i = 5; i >= 0; i--) {
    const d = new Date(now.getFullYear(), now.getMonth() - i, 1);
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    result.push(`${yyyy}-${mm}`);
  }
  return result;
}

function formatMonthShort(ym: string): string {
  const [y, m] = ym.split("-").map(Number);
  return new Date(y, (m || 1) - 1, 1).toLocaleDateString("en-US", {
    month: "short",
    year: "2-digit",
  });
}

function firstDayAfterMonth(ym: string): string {
  const [year, month] = ym.split("-").map(Number);
  return new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10);
}

export const GET = withRequestScope(async function GET(request: Request) {
  try {
    const ctx = await requireAuth(request, "dashboard:view");
    const tId = ctx.tenantId;
    const today = new Date().toISOString().slice(0, 10);
    const months = getLastSixMonths();
    const currentYm = months[months.length - 1];
    const payrollExcluded = !canViewPayroll(ctx.permissions);
    const acquisitionStart = `${months[0]}-01`;
    const acquisitionEnd = firstDayAfterMonth(currentYm);
    const lowStockLimit = 25;

    const [
      cashTotals,
      monthlyCash,
      expenseCategoryRows,
      invoiceStats,
      customerStatsResult,
      customerMonthlyResult,
      leadStageRows,
      employeeCountRows,
      attendanceCountRows,
      taskCountRows,
      projectStatRows,
      lowStockRows,
      activityRows,
      setup,
    ] = await Promise.all([
      ctx.permissions.has("finance:view")
        ? getCashTotals(tId, payrollExcluded)
        : Promise.resolve({ incomeCents: 0, expenseCents: 0 }),
      ctx.permissions.has("finance:view")
        ? getMonthlyCash(tId, payrollExcluded, {
            firstMonth: months[0],
            lastMonth: currentYm,
          })
        : Promise.resolve([]),
      ctx.permissions.has("finance:view")
        ? getCategoryTotals(tId, payrollExcluded, "debit", {
            limit: 12,
            includeOther: true,
          })
        : Promise.resolve([]),
      ctx.permissions.has("sales:view")
        ? getOpenInvoiceStats(tId, today, true)
        : Promise.resolve({
            count: 0,
            balanceCents: 0,
            overdueCount: 0,
            overdueCents: 0,
          }),
      ctx.permissions.has("crm:view")
        ? db.execute(sql`
            select count(*)::int as total,
              count(*) filter (where created_at < ${acquisitionStart}::timestamp)::int as before_start
            from customers where tenant_id = ${tId}
          `)
        : Promise.resolve({ rows: [{ total: 0, before_start: 0 }] }),
      ctx.permissions.has("crm:view")
        ? db.execute(sql`
            select to_char(created_at, 'YYYY-MM') as month, count(*)::int as count
            from customers
            where tenant_id = ${tId}
              and created_at >= ${acquisitionStart}::timestamp
              and created_at < ${acquisitionEnd}::timestamp
            group by 1 order by 1
          `)
        : Promise.resolve({ rows: [] }),
      ctx.permissions.has("crm:view")
        ? db
            .select({
              stage: leads.stage,
              count: sql<number>`count(*)::int`,
              valueCents: sql<string>`coalesce(sum(${leads.estimatedValueCents}), 0)::text`,
            })
            .from(leads)
            .where(eq(leads.tenantId, tId))
            .groupBy(leads.stage)
        : Promise.resolve([]),
      ctx.permissions.has("hrms:view")
        ? db
            .select({ count: sql<number>`count(*)::int` })
            .from(employees)
            .where(
              and(
                eq(employees.tenantId, tId),
                eq(employees.employmentStatus, "active"),
              ),
            )
        : Promise.resolve([]),
      ctx.permissions.has("hrms:view")
        ? db
            .select({ count: sql<number>`count(*)::int` })
            .from(attendanceRecords)
            .where(
              and(
                eq(attendanceRecords.tenantId, tId),
                eq(attendanceRecords.date, today),
                inArray(attendanceRecords.status, [
                  "present",
                  "remote",
                  "late",
                ]),
              ),
            )
        : Promise.resolve([]),
      ctx.permissions.has("projects:view")
        ? db
            .select({ count: sql<number>`count(*)::int` })
            .from(tasks)
            .where(and(eq(tasks.tenantId, tId), ne(tasks.status, "done")))
        : Promise.resolve([]),
      ctx.permissions.has("projects:view")
        ? db
            .select({
              active: sql<number>`count(*) filter (where status in ('active', 'delayed'))::int`,
              delayed: sql<number>`count(*) filter (where status = 'delayed')::int`,
            })
            .from(projects)
            .where(eq(projects.tenantId, tId))
        : Promise.resolve([]),
      ctx.permissions.has("inventory:view")
        ? db
            .select({
              id: products.id,
              sku: products.sku,
              name: products.name,
              stockQuantity: products.stockQuantity,
              reorderLevel: products.reorderLevel,
              category: products.category,
              total: sql<number>`count(*) over ()::int`,
            })
            .from(products)
            .where(
              and(
                eq(products.tenantId, tId),
                eq(products.status, "active"),
                eq(products.itemType, "product"),
                lte(products.stockQuantity, products.reorderLevel),
              ),
            )
            .orderBy(
              sql`(${products.stockQuantity} - ${products.reorderLevel}) asc`,
              products.id,
            )
            .limit(lowStockLimit)
        : Promise.resolve([]),
      ctx.permissions.has("workspace:audit")
        ? db
            .select()
            .from(auditLogs)
            .where(eq(auditLogs.tenantId, tId))
            .orderBy(desc(auditLogs.createdAt), desc(auditLogs.id))
            .limit(10)
        : Promise.resolve([]),
      ctx.role === "owner"
        ? db
            .select({ step: milestones.step })
            .from(milestones)
            .where(eq(milestones.tenantId, tId))
        : Promise.resolve([]),
    ]);

    const monthBuckets = new Map(monthlyCash.map((row) => [row.month, row]));
    const currentBucket = monthBuckets.get(currentYm) || {
      incomeCents: 0,
      expenseCents: 0,
    };
    const revenueCents = cashTotals.incomeCents;
    const expenseCents = cashTotals.expenseCents;
    const financialTrends = months.map((month) => {
      const bucket = monthBuckets.get(month);
      const revenue = Math.round((bucket?.incomeCents || 0) / 100);
      const expenses = Math.round((bucket?.expenseCents || 0) / 100);
      return {
        month: formatMonthShort(month),
        revenue,
        expenses,
        profit: revenue - expenses,
      };
    });

    const byStage = new Map(leadStageRows.map((row) => [row.stage, row]));
    const totalLeads = leadStageRows.reduce((sum, row) => sum + row.count, 0);
    const wonLeadsCount = byStage.get("won")?.count || 0;
    const activeStageRows = leadStageRows.filter(
      (row) => row.stage !== "won" && row.stage !== "lost",
    );
    const activeDealsCount = activeStageRows.reduce(
      (sum, row) => sum + row.count,
      0,
    );
    const activeDealsValueCents = activeStageRows.reduce(
      (sum, row) => sum + Number(row.valueCents),
      0,
    );
    const salesConversion = STAGE_ORDER.map((stage) => {
      const row = byStage.get(stage);
      return {
        stage: stage.charAt(0).toUpperCase() + stage.slice(1),
        count: row?.count || 0,
        value: Math.round(Number(row?.valueCents || 0) / 100),
      };
    });

    const customerStats = customerStatsResult.rows[0] || {
      total: 0,
      before_start: 0,
    };
    const newCustomersByMonth = new Map(
      customerMonthlyResult.rows.map((row) => [
        String(row.month),
        Number(row.count),
      ]),
    );
    let cumulativeCustomers = Number(customerStats.before_start);
    const customerAcquisition = months.map((month, index) => {
      const newCustomers = newCustomersByMonth.get(month) || 0;
      cumulativeCustomers += newCustomers;
      return {
        month: formatMonthShort(month),
        customers: cumulativeCustomers,
        newCustomers,
        activeAccounts:
          index === months.length - 1
            ? Math.max(cumulativeCustomers, Number(customerStats.total))
            : cumulativeCustomers,
      };
    });

    const lowStockItems = lowStockRows.map(
      ({ total: _total, ...product }) => product,
    );
    const lowStockTotal = lowStockRows[0]?.total || 0;
    const widgets =
      Array.isArray(ctx.tenant.dashboardWidgets) &&
      ctx.tenant.dashboardWidgets.length > 0
        ? ctx.tenant.dashboardWidgets
        : DEFAULT_DASHBOARD_WIDGETS;

    return NextResponse.json({
      setup: setup.map((row) => row.step),
      currency: ctx.tenant.currency,
      payrollExcluded: ctx.permissions.has("finance:view") && payrollExcluded,
      kpis: {
        revenueCents,
        monthRevenueCents: currentBucket.incomeCents,
        expenseCents,
        monthExpenseCents: currentBucket.expenseCents,
        profitCents: revenueCents - expenseCents,
        monthProfitCents:
          currentBucket.incomeCents - currentBucket.expenseCents,
        outstandingCents: invoiceStats.balanceCents,
        overdueInvoicesCount: invoiceStats.overdueCount,
        customersCount: Number(customerStats.total),
        newLeadsCount: byStage.get("new")?.count || 0,
        activeDealsCount,
        activeDealsValueCents,
        conversionRatePct: totalLeads
          ? Math.round((wonLeadsCount / totalLeads) * 100)
          : 0,
        employeesCount: employeeCountRows[0]?.count || 0,
        attendancePresentToday: attendanceCountRows[0]?.count || 0,
        pendingTasksCount: taskCountRows[0]?.count || 0,
        activeProjectsCount: projectStatRows[0]?.active || 0,
        delayedProjectsCount: projectStatRows[0]?.delayed || 0,
        inventoryAlertsCount: lowStockTotal,
      },
      charts: {
        financialTrends,
        salesConversion,
        expenseCategories: expenseCategoryRows.map((row) => ({
          category: row.category,
          amount: Math.round(row.amountCents / 100),
          amountCents: row.amountCents,
        })),
        customerAcquisition,
      },
      lowStockItems,
      lowStockSummary: {
        total: lowStockTotal,
        returned: lowStockItems.length,
        limit: lowStockLimit,
        truncated: lowStockItems.length < lowStockTotal,
      },
      recentActivities: activityRows,
      widgets,
    });
  } catch (err) {
    return handleApiError(err);
  }
});
