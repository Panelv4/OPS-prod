import "dotenv/config";
import { pool } from "../src/db";
import { withTenantScope } from "../src/db/tenant-context";

const day = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
const week = (d: Date) => {
  const utc = new Date(`${day(d)}T00:00:00.000Z`);
  const shift = (utc.getUTCDay() + 6) % 7;
  return day(addDays(utc, -shift));
};

/** Operator-only aggregate dashboard. RLS stays enforced; no bypass role is used. */
async function main() {
  if (!process.env.DATABASE_URL) throw new Error("Missing database");
  console.log(
    "OpsPilot · aggregate activation and retention (UTC; test payments are NOT MRR)",
  );
  const { rows: tenants } = await pool.query<{
    id: number;
    created_at: Date;
    ai_tokens_used: number;
    ai_usage_month: string | null;
  }>("select id,created_at,ai_tokens_used,ai_usage_month from tenants");
  const cohorts = new Map<
    string,
    {
      week: string;
      registrations: number;
      activated: number;
      active_last_7d: number;
    }
  >();
  const mature = new Map<
    string,
    { week: string; eligible: number; returned_week_two: number }
  >();
  const modules = new Map<string, Set<number>>();
  const cutoff = day(addDays(new Date(), -6));
  let testInvoices = 0;
  let testRefunded = 0;
  let failedWorkflows = 0;

  for (const tenant of tenants) {
    await withTenantScope({ tenantId: tenant.id }, async () => {
      const matureEligible = addDays(tenant.created_at, 14) <= new Date();
      const activityStart = matureEligible
        ? day(addDays(tenant.created_at, 7))
        : day(tenant.created_at) > cutoff
          ? day(tenant.created_at)
          : cutoff;
      const [m, activity, invoices, workflows] = await Promise.all([
        pool.query<{ reached: string }>(
          "select count(*)::text as reached from workspace_milestones",
        ),
        pool.query<{ day: string; module: string }>(
          "select day,module from workspace_activity where day >= $1",
          [activityStart],
        ),
        pool.query<{ count: string; refunded: string }>(
          "select count(*)::text as count,coalesce(sum(refunded_cents),0)::text as refunded from subscription_invoices",
        ),
        pool.query<{ count: string }>(
          "select count(*)::text as count from workflow_executions where status='failed'",
        ),
      ]);
      const w = week(tenant.created_at);
      const c = cohorts.get(w) || {
        week: w,
        registrations: 0,
        activated: 0,
        active_last_7d: 0,
      };
      c.registrations += 1;
      if (Number(m.rows[0].reached) === 4) c.activated += 1;
      const active = activity.rows.some(
        (r) => r.day >= cutoff && !["auth", "workspace"].includes(r.module),
      );
      if (active) c.active_last_7d += 1;
      cohorts.set(w, c);
      for (const row of activity.rows) {
        if (row.day < cutoff) continue;
        const set = modules.get(row.module) || new Set<number>();
        set.add(tenant.id);
        modules.set(row.module, set);
      }
      if (matureEligible) {
        const item = mature.get(w) || {
          week: w,
          eligible: 0,
          returned_week_two: 0,
        };
        item.eligible += 1;
        const start = day(addDays(tenant.created_at, 7));
        const end = day(addDays(tenant.created_at, 13));
        if (
          activity.rows.some(
            (r) =>
              r.day >= start &&
              r.day <= end &&
              !["auth", "workspace"].includes(r.module),
          )
        )
          item.returned_week_two += 1;
        mature.set(w, item);
      }
      testInvoices += Number(invoices.rows[0].count);
      testRefunded += Number(invoices.rows[0].refunded);
      failedWorkflows += Number(workflows.rows[0].count);
    });
  }
  console.log("Registration cohorts");
  console.table(
    [...cohorts.values()]
      .sort((a, b) => b.week.localeCompare(a.week))
      .slice(0, 12),
  );
  console.log("Module adoption, last 7 days");
  console.table(
    [...modules.entries()]
      .map(([module, ids]) => ({ module, workspaces: ids.size }))
      .sort((a, b) => b.workspaces - a.workspaces),
  );
  console.log("Week-one return, mature cohorts");
  console.table(
    [...mature.values()].sort((a, b) => b.week.localeCompare(a.week)),
  );
  console.log("Sandbox only · not revenue");
  console.table([
    { test_invoices: testInvoices, test_refunded_us_cents: testRefunded },
  ]);
  const failedMail = await pool.query<{ count: string }>(
    "select count(*)::text as count from mail_jobs where status='failed'",
  );
  const month = day(new Date()).slice(0, 7);
  console.log("Usage and delivery");
  console.table([
    {
      ai_units_this_month: tenants
        .filter((t) => t.ai_usage_month === month)
        .reduce((sum, t) => sum + t.ai_tokens_used, 0),
      failed_deliveries: Number(failedMail.rows[0].count),
      failed_workflows: failedWorkflows,
    },
  ]);
  console.log(
    "Paid conversion, live MRR, churn and actual infrastructure cost: unavailable until approved live settlement and provider cost imports.",
  );
}
main()
  .catch(() => {
    console.error("Metrics unavailable; check connection and migrations.");
    process.exitCode = 1;
  })
  .finally(() => pool.end());
