import type { PlanEntitlements, PlanTier, SubscriptionStatus } from "@/db/schema";
import catalog from "./plans.json";

export const PLATFORM_MODULES = ["dashboard", "crm", "sales", "finance", "hrms", "inventory", "procurement", "projects", "documents", "ai", "automations", "reports"] as const;
export type PlatformModule = (typeof PLATFORM_MODULES)[number];
export const SUBSCRIPTION_STATUSES = ["free", "trial", "active", "past_due", "expired", "cancelled", "suspended", "complimentary"] as const;

export interface PlanDefinition {
  id: PlanTier;
  name: string;
  usdCents: number;
  /** Deliberate India price in whole rupees; independent of USD conversion. */
  inrRupees: number;
  priceDisplay: string;
  period: string;
  tagline: string;
  aiTokenLimit: number;
  maxUsers: number;
  maxClients: number;
  maxActiveProjects: number;
  maxWorkflows: number;
  aiOpsPerMonth: number;
  automationExecsPerMonth: number;
  storageLimit: number;
  features: string[];
  highlighted: boolean;
  durationDays: number;
  enabledModules: string[];
  active: boolean;
}

const FEATURE_CATALOG: Record<string, string[]> = {
  community: [
    "1 user, 3 clients, 2 active projects",
    "50 MB storage",
    "Basic CRM, project management, invoicing & dashboard",
    "10 AI operations/month",
    "20 automation executions/month",
  ],
  starter: [
    "5 users, 20 clients, 10 active projects",
    "2 GB storage",
    "CRM & sales pipeline, quotes, invoices, expenses",
    "Basic finance, automation & reports",
    "100 AI operations/month",
    "500 automation executions/month",
  ],
  pro: [
    "10 users, 100 clients, 40 active projects",
    "10 GB storage",
    "Full CRM, advanced invoicing & collections",
    "Finance ledger, project budgets & advanced reporting",
    "Advanced automation & OpsPilot Intelligence",
    "500 AI operations/month",
    "2,500 automation executions/month",
  ],
  business: [
    "25 users, 500 clients, 150 active projects",
    "50 GB storage",
    "All Growth features",
    "Advanced permissions, workflows & analytics",
    "Priority support",
    "2,000 AI operations/month",
    "10,000 automation executions/month",
  ],
  founder: [
    "Annual — one payment for 12 months",
    "35 users, 100 clients, 40 active projects",
    "70 GB storage",
    "Full CRM, advanced invoicing & collections",
    "Finance ledger, project budgets & advanced reporting",
    "Advanced automation & OpsPilot Intelligence",
  ],
};

export const DEFAULT_PLANS: PlanDefinition[] = catalog.map((p) => ({
  ...p,
  id: p.id as PlanTier,
  priceDisplay: `$${p.usdCents / 100}`,
  period: "/ workspace per month · USD base",
  highlighted: p.id === "pro",
  storageLimit: p.storageMiB * 1024 * 1024,
  durationDays: (p as { durationDays?: number }).durationDays ?? 30,
  enabledModules: [...PLATFORM_MODULES],
  active: true,
  features: FEATURE_CATALOG[p.id] ?? [
    `${p.maxUsers} included seats`,
    `${p.maxWorkflows} workflows`,
    `${p.storageMiB} MiB versioned files`,
    `${p.aiTokenLimit.toLocaleString("en-US")} AI usage units/month`,
  ],
}));

export const CUSTOM_PLAN: PlanDefinition = {
  ...DEFAULT_PLANS[3], id: "custom", name: "Custom", usdCents: 0,
  priceDisplay: "$0", tagline: "A negotiated workspace plan.", features: [], highlighted: false, active: false,
};
export const ALL_DEFAULT_PLANS = [...DEFAULT_PLANS, CUSTOM_PLAN];

export function planSnapshot(plan: PlanDefinition): PlanEntitlements {
  return {
    planId: plan.id, usdCents: plan.usdCents, durationDays: plan.durationDays, maxUsers: plan.maxUsers, maxClients: plan.maxClients, maxActiveProjects: plan.maxActiveProjects, maxWorkflows: plan.maxWorkflows,
    aiTokenLimit: plan.aiTokenLimit, aiOpsPerMonth: plan.aiOpsPerMonth, automationExecsPerMonth: plan.automationExecsPerMonth, storageLimit: plan.storageLimit,
    features: [...plan.features], enabledModules: [...plan.enabledModules],
  };
}

export interface SubscriptionFields {
  plan: PlanTier;
  paidThrough: Date | null;
  subscriptionStatus?: SubscriptionStatus;
  platformSuspended?: boolean;
  trialEndsAt?: Date | null;
  planEntitlements?: PlanEntitlements | null;
}

/** Mirrors the database's opspilot_account_status function; expiry is never inferred from the UI. */
export function effectiveSubscriptionStatus(tenant: SubscriptionFields, now = new Date()): SubscriptionStatus {
  if (tenant.platformSuspended) return "suspended";
  const status = tenant.subscriptionStatus ?? (tenant.plan !== "community" && tenant.paidThrough && tenant.paidThrough > now ? "active" : "free");
  if (["free", "past_due", "expired", "cancelled", "suspended"].includes(status)) return status;
  if (status === "trial") {
    const end = tenant.trialEndsAt ?? tenant.paidThrough;
    if (end && end <= now) return "expired";
    return tenant.plan === "community" ? "free" : "trial";
  }
  if (status === "complimentary") {
    if (tenant.paidThrough && tenant.paidThrough <= now) return "expired";
    return tenant.plan === "community" ? "free" : "complimentary";
  }
  if (status === "active") {
    if (tenant.plan === "community") return "free";
    if (!tenant.paidThrough || tenant.paidThrough <= now) return "expired";
    return "active";
  }
  return "free";
}

export function effectivePlan(tenant: SubscriptionFields, now = new Date()): PlanDefinition {
  const status = effectiveSubscriptionStatus(tenant, now);
  const entitled = status === "active" || status === "trial" || status === "complimentary";
  const base = entitled ? ALL_DEFAULT_PLANS.find((p) => p.id === tenant.plan) ?? DEFAULT_PLANS[0] : DEFAULT_PLANS[0];
  if (!tenant.planEntitlements || (!entitled && (tenant.plan !== "community" || status !== "free"))) return base;
  if (!entitled && tenant.planEntitlements.planId && tenant.planEntitlements.planId !== "community") return base;
  const snapshot = tenant.planEntitlements;
  return { ...base, ...snapshot, priceDisplay: snapshot.usdCents !== undefined ? `$${snapshot.usdCents / 100}` : base.priceDisplay };
}

export function statusLabel(status: string) {
  return ({ free: "Free", trial: "Trial", active: "Active", past_due: "Past Due", expired: "Expired", cancelled: "Cancelled", suspended: "Suspended", complimentary: "Complimentary" } as Record<string, string>)[status] ?? status;
}

export function moduleForPath(path: string): PlatformModule | undefined {
  const match = path.match(/^\/api\/([^/]+)/);
  if (!match) return;
  const key = match[1];
  if (key === "workspace" || key === "auth" || key === "billing" || key === "notifications" || key === "search" || key === "health" || key === "platform" || key === "public" || key === "integrations") return;
  return (PLATFORM_MODULES as readonly string[]).includes(key) ? key as PlatformModule : undefined;
}
