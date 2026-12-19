import { eq } from "drizzle-orm";
import { db, type Database } from "@/db";
import { platformPlans, platformSettings } from "@/db/schema";
import { ALL_DEFAULT_PLANS, DEFAULT_PLANS, planSnapshot, type PlanDefinition } from "./plans";

export function catalogPlan(row: typeof platformPlans.$inferSelect): PlanDefinition {
  const fallback = ALL_DEFAULT_PLANS.find((p) => p.id === row.id) ?? DEFAULT_PLANS[0];
  return { ...fallback, id: row.id, name: row.name, usdCents: row.usdCents, inrRupees: row.inrPrice, priceDisplay: `$${row.usdCents / 100}`, period: row.durationDays === 30 ? "/ workspace per month · USD base" : `/ workspace per ${row.durationDays} days · USD base`, maxUsers: row.maxUsers, maxClients: row.maxClients, maxActiveProjects: row.maxActiveProjects, maxWorkflows: row.maxWorkflows, aiTokenLimit: row.aiTokenLimit, aiOpsPerMonth: row.aiOpsPerMonth, automationExecsPerMonth: row.automationExecsPerMonth, storageLimit: Number(row.storageLimit), features: row.features, enabledModules: row.enabledModules, durationDays: row.durationDays, active: row.active };
}

export async function getPlatformSettings(store: Database = db) {
  const [settings] = await store.select().from(platformSettings).where(eq(platformSettings.id, 1)).limit(1);
  if (!settings) throw new Error("Platform settings are not initialized; run migrations.");
  return settings;
}

export async function getPlatformCatalog(store: Database = db) {
  const rows = await store.select().from(platformPlans);
  return ALL_DEFAULT_PLANS.map((fallback) => {
    const row = rows.find((p) => p.id === fallback.id);
    return row ? catalogPlan(row) : fallback;
  });
}

export function registrationAssignment(catalog: PlanDefinition[], settings: Pick<typeof platformSettings.$inferSelect, "defaultPlan" | "trialDays">) {
  const candidate = catalog.find((p) => p.id === settings.defaultPlan && p.active);
  const plan = candidate && (candidate.usdCents === 0 || settings.trialDays > 0) ? candidate : catalog[0];
  const now = new Date();
  const trial = plan.id !== "community" && plan.usdCents > 0 && settings.trialDays > 0;
  const complimentary = plan.id !== "community" && plan.usdCents === 0;
  const end = trial ? new Date(now.getTime() + settings.trialDays * 86400_000) : null;
  return { plan: plan.id, subscriptionStatus: trial ? "trial" as const : complimentary ? "complimentary" as const : "free" as const, subscriptionSource: "legacy" as const, subscriptionStartedAt: plan.id === "community" ? null : now, trialEndsAt: end, paidThrough: end, subscriptionDurationDays: trial ? settings.trialDays : null, renewalMode: "none" as const, priceOverrideCents: trial ? null : 0, billingStatus: trial ? "trialing" : "inactive", planEntitlements: planSnapshot(plan), aiTokenLimit: plan.aiTokenLimit };
}

export async function publicPlatformSettings() {
  const [settings, catalog] = await Promise.all([getPlatformSettings(), getPlatformCatalog()]);
  return { registrationEnabled: settings.registrationEnabled, maintenanceMode: settings.maintenanceMode, announcementEnabled: settings.announcementEnabled, announcement: settings.announcementEnabled ? settings.announcement : "", trialDays: settings.trialDays, defaultPlan: settings.defaultPlan, plans: catalog.filter((p) => p.active) };
}
