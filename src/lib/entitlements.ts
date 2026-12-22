import { and, count, eq, notInArray, sql } from "drizzle-orm";
import type { Database } from "@/db";
import {
  customers,
  projects,
  tenants,
  workspaceMembers,
  workflows,
  documentVersions,
} from "@/db/schema";
import { ApiError } from "./http";
import { effectivePlan } from "./plans";

/** Project statuses that do NOT count against the active-project limit. */
export const INACTIVE_PROJECT_STATUSES = ["completed", "cancelled", "canceled", "archived", "deleted"];

export type CapacityResource = "seat" | "workflow" | "bytes" | "client" | "project";

/** Called inside the same transaction as the insert. A workspace lock serializes concurrent reservations. */
export async function checkCapacity(
  tx: Database,
  tenantId: number,
  resource: CapacityResource,
  extra = 1,
) {
  const [tenant] = await tx
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .for("update");
  const plan = effectivePlan(tenant);
  let used = 0;
  if (resource === "bytes") {
    const [row] = await tx
      .select({ used: sql<string | null>`coalesce(sum(${documentVersions.sizeBytes}), 0)` })
      .from(documentVersions)
      .where(eq(documentVersions.tenantId, tenantId));
    used = Number(row?.used || 0);
  } else if (resource === "seat") {
    const [row] = await tx
      .select({ used: count() })
      .from(workspaceMembers)
      .where(eq(workspaceMembers.tenantId, tenantId));
    used = row.used;
  } else if (resource === "client") {
    const [row] = await tx
      .select({ used: count() })
      .from(customers)
      .where(eq(customers.tenantId, tenantId));
    used = row.used;
  } else if (resource === "project") {
    const [row] = await tx
      .select({ used: count() })
      .from(projects)
      .where(
        and(
          eq(projects.tenantId, tenantId),
          notInArray(projects.status, INACTIVE_PROJECT_STATUSES),
        ),
      );
    used = row.used;
  } else {
    const [row] = await tx
      .select({ used: count() })
      .from(workflows)
      .where(eq(workflows.tenantId, tenantId));
    used = row.used;
  }
  const limit =
    resource === "bytes"
      ? plan.storageLimit
      : resource === "seat"
        ? plan.maxUsers
        : resource === "client"
          ? plan.maxClients
          : resource === "project"
            ? plan.maxActiveProjects
            : plan.maxWorkflows;
  if (used + extra > limit)
    throw new ApiError(
      409,
      `Workspace ${resource} limit reached (${limit} on the ${plan.name} plan). Existing data is retained; upgrade to create more.`,
    );
}

function monthKey(now = new Date()): string {
  return now.toISOString().slice(0, 7);
}

/**
 * Reserves `amount` units from a monthly plan quota (AI operations or
 * automation executions). Runs under the workspace row lock so concurrent
 * requests cannot exceed the quota; counters reset when the month rolls over.
 */
export async function reserveMonthlyQuota(
  tx: Database,
  tenantId: number,
  kind: "aiOps" | "automationExecs",
  amount = 1,
) {
  const [tenant] = await tx
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .for("update");
  const plan = effectivePlan(tenant);
  const month = monthKey();
  const quota = kind === "aiOps" ? plan.aiOpsPerMonth : plan.automationExecsPerMonth;
  const usedCol = kind === "aiOps" ? tenants.aiOpsUsed : tenants.automationExecsUsed;
  const monthCol = kind === "aiOps" ? tenants.aiOpsMonth : tenants.automationExecsMonth;
  const usedThisMonth = sql<number>`case when ${monthCol} = ${month} then ${usedCol} else 0 end`;
  const patch =
    kind === "aiOps"
      ? { aiOpsUsed: sql`${usedThisMonth} + ${amount}`, aiOpsMonth: month, updatedAt: new Date() }
      : {
          automationExecsUsed: sql`${usedThisMonth} + ${amount}`,
          automationExecsMonth: month,
          updatedAt: new Date(),
        };
  const updated = await tx
    .update(tenants)
    .set(patch)
    .where(sql`${tenants.id} = ${tenantId} and ${usedThisMonth} + ${amount} <= ${quota}`)
    .returning({ id: tenants.id });
  if (!updated.length)
    throw new ApiError(
      429,
      kind === "aiOps"
        ? `Monthly AI operation limit reached (${quota} on the ${plan.name} plan). Resets next month; upgrade for more.`
        : `Monthly automation execution limit reached (${quota} on the ${plan.name} plan). Resets next month; upgrade for more.`,
    );
}

export async function reserveAiOperation(tx: Database, tenantId: number) {
  await reserveMonthlyQuota(tx, tenantId, "aiOps", 1);
}

export async function reserveAutomationExecution(tx: Database, tenantId: number) {
  await reserveMonthlyQuota(tx, tenantId, "automationExecs", 1);
}

/** Month-aware usage snapshot for billing/limits displays. */
export async function tenantUsage(tx: Database, tenantId: number) {
  const month = monthKey();
  const [tenant] = await tx.select().from(tenants).where(eq(tenants.id, tenantId));
  const plan = effectivePlan(tenant);
  const [seats] = await tx.select({ used: count() }).from(workspaceMembers).where(eq(workspaceMembers.tenantId, tenantId));
  const [workflowsRow] = await tx.select({ used: count() }).from(workflows).where(eq(workflows.tenantId, tenantId));
  const [clientsRow] = await tx.select({ used: count() }).from(customers).where(eq(customers.tenantId, tenantId));
  const [projectsRow] = await tx
    .select({ used: count() })
    .from(projects)
    .where(
      and(
        eq(projects.tenantId, tenantId),
        notInArray(projects.status, INACTIVE_PROJECT_STATUSES),
      ),
    );
  const [storageRow] = await tx
    .select({ used: sql<string | null>`coalesce(sum(${documentVersions.sizeBytes}), 0)` })
    .from(documentVersions)
    .where(eq(documentVersions.tenantId, tenantId));
  return {
    seatsUsed: seats.used,
    seatsLimit: plan.maxUsers,
    workflowsUsed: workflowsRow.used,
    workflowsLimit: plan.maxWorkflows,
    clientsUsed: clientsRow.used,
    clientsLimit: plan.maxClients,
    activeProjectsUsed: projectsRow.used,
    activeProjectsLimit: plan.maxActiveProjects,
    storageBytesUsed: Number(storageRow.used || 0),
    storageLimit: plan.storageLimit,
    aiOpsUsed: tenant.aiOpsMonth === month ? tenant.aiOpsUsed : 0,
    aiOpsLimit: plan.aiOpsPerMonth,
    aiTokensUsed: tenant.aiUsageMonth === month ? tenant.aiTokensUsed : 0,
    aiTokensLimit: plan.aiTokenLimit,
    automationExecsUsed: tenant.automationExecsMonth === month ? tenant.automationExecsUsed : 0,
    automationExecsLimit: plan.automationExecsPerMonth,
    apiCallsCount: tenant.apiCallsCount,
  };
}
