import { and, asc, desc, eq, gte, ilike, inArray, lte, lt, or, sql, type SQL } from "drizzle-orm";
import { db, type Database } from "@/db";
import { exchangeRates, platformAuditLogs, platformPlans, platformRevenue, pricingOverrides, supportTickets, tenants, users } from "@/db/schema";
import { ApiError } from "./http";
import { paginationMeta } from "./pagination";
import { effectivePlan, effectiveSubscriptionStatus, type SubscriptionFields } from "./plans";
import { getPlatformCatalog, getPlatformSettings } from "./platform-settings";
import { BUILTIN_FALLBACK_RATES } from "./pricing/exchange-rates";
import { COUNTRY_CURRENCY, COUNTRY_REGIONS } from "./pricing/config";

export const statusSql = sql<string>`public.opspilot_account_status(${tenants.platformSuspended},${tenants.subscriptionStatus},${tenants.plan},${tenants.paidThrough},${tenants.trialEndsAt},now() at time zone 'UTC')`;

export function dateRange(params: URLSearchParams) {
  const fromRaw = params.get("from");
  const toRaw = params.get("to");
  const from = fromRaw ? new Date(`${fromRaw}T00:00:00.000Z`) : null;
  const to = toRaw ? new Date(`${toRaw}T00:00:00.000Z`) : null;
  if (fromRaw && (!/^\d{4}-\d{2}-\d{2}$/.test(fromRaw) || !from || Number.isNaN(from.getTime()))) throw new ApiError(400, "Invalid from date.");
  if (toRaw && (!/^\d{4}-\d{2}-\d{2}$/.test(toRaw) || !to || Number.isNaN(to.getTime()))) throw new ApiError(400, "Invalid to date.");
  if (to) to.setUTCDate(to.getUTCDate() + 1);
  if (from && to && from >= to) throw new ApiError(400, "To date must be on or after from date.");
  if (from && to && to.getTime() - from.getTime() > 366 * 86400_000) throw new ApiError(400, "Date range cannot exceed 366 days.");
  return { from, to };
}

export function pageParams(params: URLSearchParams) {
  const page = Number(params.get("page") || 1);
  const pageSize = Number(params.get("pageSize") || 20);
  if (!Number.isInteger(page) || page < 1 || page > 10000 || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) throw new ApiError(400, "Invalid pagination.");
  return { page, pageSize, offset: (page - 1) * pageSize };
}

function escaped(value: string) { return value.replace(/[\\%_]/g, (c) => `\\${c}`); }

export function accountFilters(params: URLSearchParams) {
  const parts: SQL[] = [];
  const q = (params.get("q") || "").trim().slice(0, 150);
  if (q) {
    const like = `%${escaped(q)}%`;
    const conditions = [ilike(tenants.name, like), ilike(tenants.slug, like), ilike(users.fullName, like), ilike(users.email, like)];
    if (/^\d+$/.test(q) && Number(q) <= 2147483647) conditions.push(eq(tenants.id, Number(q)));
    parts.push(or(...conditions)!);
  }
  const plan = params.get("plan");
  if (plan) {
    if (!["community", "starter", "pro", "business", "founder", "custom"].includes(plan)) throw new ApiError(400, "Invalid plan.");
    parts.push(eq(tenants.plan, plan as typeof tenants.$inferSelect.plan));
  }
  const status = params.get("status");
  if (status) {
    if (!["free", "trial", "active", "past_due", "expired", "cancelled", "suspended", "complimentary"].includes(status)) throw new ApiError(400, "Invalid subscription status.");
    parts.push(sql`${statusSql} = ${status}`);
  }
  const accountStatus = params.get("accountStatus");
  if (accountStatus) {
    if (!["active", "suspended", "closing"].includes(accountStatus)) throw new ApiError(400, "Invalid account status.");
    if (accountStatus === "suspended") parts.push(eq(tenants.platformSuspended, true));
    else if (accountStatus === "closing") parts.push(eq(tenants.lifecycleStatus, "closing"));
    else parts.push(and(eq(tenants.platformSuspended, false), eq(tenants.lifecycleStatus, "active"))!);
  }
  const { from, to } = dateRange(params);
  if (from) parts.push(gte(tenants.createdAt, from));
  if (to) parts.push(lt(tenants.createdAt, to));
  return and(...parts);
}

const accountFields = {
  id: tenants.id, name: tenants.name, slug: tenants.slug, industry: tenants.industry,
  currency: tenants.currency, jurisdiction: tenants.jurisdiction, plan: tenants.plan,
  billingStatus: tenants.billingStatus, paymentStatus: sql<string>`case when ${tenants.providerStatus}='past_due' then 'past_due' when ${tenants.providerStatus} in ('canceled','cancelled') then 'cancelled' when ${tenants.providerPaidThrough} is not null and ${tenants.providerPaidThrough}>now() at time zone 'UTC' then 'paid' when ${tenants.subscriptionStatus}='complimentary' and ${tenants.manualOverride} then 'complimentary' when ${tenants.stripeCustomerId} is not null then 'payment_pending' when ${tenants.manualOverride} then 'manual' else 'none' end`, subscriptionStatus: statusSql, subscriptionSource: tenants.subscriptionSource,
  manualOverride: tenants.manualOverride, paidThrough: tenants.paidThrough, subscriptionStartedAt: tenants.subscriptionStartedAt,
  trialEndsAt: tenants.trialEndsAt, subscriptionDurationDays: tenants.subscriptionDurationDays, renewalMode: tenants.renewalMode,
  priceOverrideCents: tenants.priceOverrideCents, providerStatus: tenants.providerStatus, providerPlan: tenants.providerPlan,
  providerPaidThrough: tenants.providerPaidThrough, stripeCustomerId: tenants.stripeCustomerId, stripeSubscriptionId: tenants.stripeSubscriptionId,
  billingCurrency: tenants.billingCurrency, billingCountry: tenants.billingCountry, agreedPriceMinor: tenants.agreedPriceMinor,
  exchangeRateUsed: tenants.exchangeRateUsed, exchangeRateAt: tenants.exchangeRateAt, pricingVersion: tenants.pricingVersion,
  platformSuspended: tenants.platformSuspended, suspendedAt: tenants.suspendedAt, suspensionReason: tenants.suspensionReason,
  lifecycleStatus: tenants.lifecycleStatus, legalHold: tenants.legalHold, createdAt: tenants.createdAt, updatedAt: tenants.updatedAt,
  primaryOwnerUserId: tenants.primaryOwnerUserId, ownerName: users.fullName, ownerEmail: users.email, ownerLastLoginAt: users.lastLoginAt,
};

export async function listAccounts(params: URLSearchParams) {
  const { page, pageSize, offset } = pageParams(params);
  const where = accountFilters(params);
  const sort = params.get("sort") || "createdAt";
  const direction = params.get("direction") || "desc";
  if (!["asc", "desc"].includes(direction)) throw new ApiError(400, "Invalid sort direction.");
  const columns: Record<string, SQL> = { name: sql`${tenants.name}`, owner: sql`${users.fullName}`, email: sql`${users.email}`, id: sql`${tenants.id}`, createdAt: sql`${tenants.createdAt}`, plan: sql`${tenants.plan}`, status: statusSql, expiration: sql`${tenants.paidThrough}`, lastLogin: sql`${users.lastLoginAt}` };
  if (!columns[sort]) throw new ApiError(400, "Invalid sort column.");
  const order = direction === "asc" ? asc(columns[sort]) : desc(columns[sort]);
  const [items, totals] = await Promise.all([
    db.select(accountFields).from(tenants).leftJoin(users, eq(tenants.primaryOwnerUserId, users.id)).where(where).orderBy(order, asc(tenants.id)).limit(pageSize).offset(offset),
    db.select({ total: sql<number>`count(*)::int` }).from(tenants).leftJoin(users, eq(tenants.primaryOwnerUserId, users.id)).where(where),
  ]);
  return { items, pagination: paginationMeta(page, pageSize, totals[0]?.total ?? 0) };
}

export async function getAccount(id: number) {
  if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, "Invalid account ID.");
  const [account] = await db.select(accountFields).from(tenants).leftJoin(users, eq(tenants.primaryOwnerUserId, users.id)).where(eq(tenants.id, id)).limit(1);
  if (!account) throw new ApiError(404, "Account not found.");
  return account;
}

export async function platformData<T = unknown>(hash: string, kind: string, options: { tenantId?: number; limit?: number; offset?: number; from?: Date | null; to?: Date | null; search?: string | null; plan?: string | null; status?: string | null } = {}): Promise<T> {
  const result = await db.execute<{ data: T }>(sql`select public.opspilot_platform_data(${hash},${kind},${options.tenantId ?? null},${options.limit ?? 50},${options.offset ?? 0},${options.from ?? null},${options.to ?? null},${options.search ?? null},${options.plan ?? null},${options.status ?? null}) as data`);
  return result.rows[0].data;
}

export async function accountDetail(id: number, hash: string) {
  const account = await getAccount(id);
  const [full] = await db.select().from(tenants).where(eq(tenants.id, id)).limit(1);
  const [usage, members, logins, billingHistory, payments, audit] = await Promise.all([
    platformData(hash, "usage", { tenantId: id }),
    platformData(hash, "members", { tenantId: id, limit: 100 }),
    platformData(hash, "logins", { tenantId: id, limit: 50 }),
    platformData(hash, "billing_history", { tenantId: id, limit: 50 }),
    platformData(hash, "payments", { tenantId: id, limit: 50 }),
    db.select().from(platformAuditLogs).where(eq(platformAuditLogs.tenantId, id)).orderBy(desc(platformAuditLogs.id)).limit(100),
  ]);
  const plan = effectivePlan(full);
  return { account: { ...account, address: full.address, website: full.website, taxId: full.taxId, aiProvider: full.aiProvider, aiModel: full.aiModel, aiTokensUsed: full.aiTokensUsed, aiTokenLimit: full.aiTokenLimit, apiCallsCount: full.apiCallsCount, planEntitlements: full.planEntitlements, effectivePlan: plan, effectiveStatus: effectiveSubscriptionStatus(full) }, usage, members, logins, billingHistory, payments, audit };
}

export async function overview(params: URLSearchParams, hash: string) {
  const { from, to } = dateRange(params);
  const end = to ?? new Date();
  const start = from ?? new Date(end.getTime() - 30 * 86400_000);
  const [counts, distribution, registrations, revenue, usage] = await Promise.all([
    db.select({ status: statusSql, count: sql<number>`count(*)::int`, mrr: sql<number>`coalesce(sum(case when ${statusSql}='active' and ${tenants.plan} <> 'community' and ${tenants.renewalMode} <> 'none' then coalesce(${tenants.priceOverrideCents},(${tenants.planEntitlements}->>'usdCents')::integer,${platformPlans.usdCents},0) else 0 end),0)::bigint` })
      .from(tenants).leftJoin(platformPlans, eq(tenants.plan, platformPlans.id)).groupBy(statusSql),
    db.select({ plan: tenants.plan, count: sql<number>`count(*)::int` }).from(tenants).groupBy(tenants.plan),
    db.select({ day: sql<string>`to_char(${tenants.createdAt}, 'YYYY-MM-DD')`, count: sql<number>`count(*)::int` }).from(tenants).where(and(gte(tenants.createdAt, start), lt(tenants.createdAt, end))).groupBy(sql`to_char(${tenants.createdAt}, 'YYYY-MM-DD')`).orderBy(sql`to_char(${tenants.createdAt}, 'YYYY-MM-DD')`),
    db.select({ total: sql<number>`coalesce(sum(${platformRevenue.amountCents}-${platformRevenue.refundedCents}),0)::bigint`, gross: sql<number>`coalesce(sum(${platformRevenue.amountCents}),0)::bigint`, refunded: sql<number>`coalesce(sum(${platformRevenue.refundedCents}),0)::bigint`, invoices: sql<number>`count(*)::int` }).from(platformRevenue).where(eq(platformRevenue.currency, "usd")),
    platformData(hash, "usage"),
  ]);
  const [periodRevenue, periodRegistrations, conversions] = await Promise.all([
    db.select({ day: sql<string>`to_char(${platformRevenue.occurredAt} at time zone 'UTC','YYYY-MM-DD')`, amount: sql<number>`coalesce(sum(${platformRevenue.amountCents}-${platformRevenue.refundedCents}),0)::bigint` }).from(platformRevenue).where(and(eq(platformRevenue.currency, "usd"), gte(platformRevenue.occurredAt, start), lt(platformRevenue.occurredAt, end))).groupBy(sql`to_char(${platformRevenue.occurredAt} at time zone 'UTC','YYYY-MM-DD')`).orderBy(sql`to_char(${platformRevenue.occurredAt} at time zone 'UTC','YYYY-MM-DD')`),
    db.select({ count: sql<number>`count(*)::int` }).from(tenants).where(and(gte(tenants.createdAt, start), lt(tenants.createdAt, end))),
    platformData<{ count: number }>(hash, "conversions"),
  ]);
  const statusCounts = Object.fromEntries(counts.map((c) => [c.status, c.count]));
  const total = counts.reduce((n, c) => n + c.count, 0);
  const paid = (statusCounts.active ?? 0) + (statusCounts.past_due ?? 0);
  const converted = conversions.count ?? 0;
  return { total, active: statusCounts.active ?? 0, accountsActive: total - (statusCounts.suspended ?? 0), paid, free: statusCounts.free ?? 0, trial: statusCounts.trial ?? 0, expired: statusCounts.expired ?? 0, suspended: statusCounts.suspended ?? 0, complimentary: statusCounts.complimentary ?? 0, cancelled: statusCounts.cancelled ?? 0, pastDue: statusCounts.past_due ?? 0, mrrCents: counts.reduce((n, c) => n + Number(c.mrr), 0), revenueCents: Number(revenue[0]?.total ?? 0), grossRevenueCents: Number(revenue[0]?.gross ?? 0), refundedCents: Number(revenue[0]?.refunded ?? 0), invoices: revenue[0]?.invoices ?? 0, conversion: total ? (converted / total) * 100 : 0, converted, periodRegistrations: periodRegistrations[0]?.count ?? 0, distribution, registrations, periodRevenue, usage, period: { from: start.toISOString().slice(0, 10), to: (to ? new Date(end.getTime() - 86400_000) : end).toISOString().slice(0, 10) } };
}

export async function listPayments(params: URLSearchParams, hash: string) {
  const { page, pageSize, offset } = pageParams(params);
  const { from, to } = dateRange(params);
  const plan = params.get("plan") || null;
  const status = params.get("status") || null;
  if (plan && !["community", "starter", "pro", "business", "founder", "custom"].includes(plan)) throw new ApiError(400, "Invalid plan.");
  if (status && !["paid", "refunded", "partial"].includes(status)) throw new ApiError(400, "Invalid payment status.");
  const data = await platformData<{ items: unknown[]; total: number }>(hash, "payments", { limit: pageSize, offset, from, to, search: (params.get("q") || "").trim().slice(0, 150) || null, plan, status });
  return { ...data, pagination: paginationMeta(page, pageSize, data.total) };
}

export async function listUpiClaims(params: URLSearchParams, hash: string) {
  const { page, pageSize, offset } = pageParams(params);
  const { from, to } = dateRange(params);
  const status = params.get("status") || null;
  if (status && !["pending", "verified", "rejected"].includes(status))
    throw new ApiError(400, "Invalid claim status.");
  const data = await platformData<{ items: unknown[]; total: number }>(
    hash,
    "upi_claims",
    {
      limit: pageSize,
      offset,
      from,
      to,
      search: (params.get("q") || "").trim().slice(0, 150) || null,
      status,
    },
  );
  return { ...data, pagination: paginationMeta(page, pageSize, data.total) };
}

export async function listSupportTickets(params: URLSearchParams) {
  const { page, pageSize, offset } = pageParams(params);
  const { from, to } = dateRange(params);
  const status = params.get("status") || null;
  if (status && !["open", "responded", "closed"].includes(status))
    throw new ApiError(400, "Invalid ticket status.");
  const parts: SQL[] = [];
  if (status)
    parts.push(eq(supportTickets.status, status as "open" | "responded" | "closed"));
  const q = (params.get("q") || "").trim().slice(0, 150);
  if (q) {
    const like = `%${escaped(q)}%`;
    parts.push(
      or(
        ilike(supportTickets.name, like),
        ilike(supportTickets.email, like),
        ilike(supportTickets.topic, like),
        ilike(supportTickets.message, like),
      )!,
    );
  }
  if (from) parts.push(gte(supportTickets.createdAt, from));
  if (to) parts.push(lt(supportTickets.createdAt, to));
  const where = and(...parts);
  const [items, count] = await Promise.all([
    db
      .select()
      .from(supportTickets)
      .where(where)
      .orderBy(desc(supportTickets.createdAt), desc(supportTickets.id))
      .limit(pageSize)
      .offset(offset),
    db.select({ total: sql<number>`count(*)::int` }).from(supportTickets).where(where),
  ]);
  return { items, pagination: paginationMeta(page, pageSize, count[0]?.total ?? 0) };
}

export async function listAudit(params: URLSearchParams) {
  const { page, pageSize, offset } = pageParams(params);
  const { from, to } = dateRange(params);
  const parts: SQL[] = [];
  const q = (params.get("q") || "").trim().slice(0, 150);
  if (q) parts.push(or(ilike(platformAuditLogs.action, `%${escaped(q)}%`), ilike(platformAuditLogs.adminEmail, `%${escaped(q)}%`), ilike(platformAuditLogs.tenantName, `%${escaped(q)}%`), ilike(platformAuditLogs.reason, `%${escaped(q)}%`))!);
  if (params.get("tenantId")) { const id = Number(params.get("tenantId")); if (!Number.isInteger(id) || id <= 0) throw new ApiError(400, "Invalid account ID."); parts.push(eq(platformAuditLogs.tenantId, id)); }
  if (params.get("action")) parts.push(eq(platformAuditLogs.action, params.get("action")!));
  if (from) parts.push(gte(platformAuditLogs.createdAt, from));
  if (to) parts.push(lt(platformAuditLogs.createdAt, to));
  const where = and(...parts);
  const [items, count] = await Promise.all([
    db.select().from(platformAuditLogs).where(where).orderBy(desc(platformAuditLogs.id)).limit(pageSize).offset(offset),
    db.select({ total: sql<number>`count(*)::int` }).from(platformAuditLogs).where(where),
  ]);
  return { items, pagination: paginationMeta(page, pageSize, count[0]?.total ?? 0) };
}

export async function usageAnalytics(params: URLSearchParams, hash: string) {
  const { from, to } = dateRange(params);
  const [usage, activity] = await Promise.all([platformData(hash, "usage"), platformData(hash, "activity_summary", { from, to, limit: 100 })]);
  return { usage, activity };
}


/** Global pricing administration view: prices, overrides, rates, rounding. */
export async function pricingOverview() {
  const [settings, catalog, overrides, rates] = await Promise.all([
    getPlatformSettings(),
    getPlatformCatalog(),
    db.select().from(pricingOverrides),
    db.select().from(exchangeRates),
  ]);
  return {
    plans: catalog.map((p) => ({
      id: p.id,
      name: p.name,
      active: p.active,
      usdCents: p.usdCents,
      inrRupees: p.inrRupees,
      durationDays: p.durationDays,
      limits: {
        maxUsers: p.maxUsers,
        maxClients: p.maxClients,
        maxActiveProjects: p.maxActiveProjects,
        maxWorkflows: p.maxWorkflows,
        aiOpsPerMonth: p.aiOpsPerMonth,
        automationExecsPerMonth: p.automationExecsPerMonth,
        storageLimit: p.storageLimit,
      },
    })),
    overrides,
    rates: rates.map((r) => ({ currency: r.currency, rate: Number(r.rate), fetchedAt: r.fetchedAt, source: r.source })),
    roundingRules: settings.roundingRules,
    pricingVersion: settings.pricingVersion,
    fallback: { source: "builtin-fallback", currencies: Object.keys(BUILTIN_FALLBACK_RATES).length },
    countries: COUNTRY_CURRENCY,
    regions: COUNTRY_REGIONS,
  };
}
