import { and, eq, inArray, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { db, type Database } from "@/db";
import { platformAdmins, platformPlans, platformSessions, platformSettings, pricingOverrides, sessions, supportTickets, tenants, upiPaymentClaims, users, workspaceMembers, type PlanTier, type SubscriptionStatus } from "@/db/schema";
import { ApiError } from "./http";
import { enqueueMail } from "./mail";
import { getClientIp, hashPassword, sanitizeText } from "./security";
import { platformAudit, platformPassword } from "./platform-auth";
import { getPlatformCatalog, getPlatformSettings } from "./platform-settings";
import { effectiveSubscriptionStatus, planSnapshot, PLATFORM_MODULES } from "./plans";
import { cancelProviderSubscription } from "./billing";
import { upiConfig, upiPriceInr } from "./upi";
import { loadExchangeRates } from "./pricing/exchange-rates";

export const reasonSchema = z.string().trim().min(8, "Provide a reason of at least 8 characters.").max(500);
const planSchema = z.enum(["community", "starter", "pro", "business", "founder", "custom"]);
const statusSchema = z.enum(["free", "trial", "active", "past_due", "expired", "cancelled", "complimentary"]);
const dateSchema = z.string().datetime({ offset: true }).transform((v) => new Date(v));
export const accountPatchSchema = z.object({
  reason: reasonSchema,
  name: z.string().trim().min(2).max(120).optional(),
  industry: z.string().trim().min(2).max(100).optional(),
  currency: z.enum(["INR", "USD", "EUR", "GBP", "SGD", "AED", "CAD", "AUD"]).optional(),
  jurisdiction: z.enum(["IN", "US", "GB", "SG", "AE", "CA", "AU"]).optional(),
  address: z.string().trim().max(500).nullable().optional(),
  website: z.string().trim().url().max(500).nullable().optional(),
  taxId: z.string().trim().max(100).nullable().optional(),
  ownerName: z.string().trim().min(2).max(100).optional(),
  ownerEmail: z.string().trim().email().max(150).optional(),
}).strict();

export const subscriptionSchema = z.object({
  action: z.enum(["set", "extend", "activate", "cancel", "release_override"]),
  reason: reasonSchema,
  plan: planSchema.optional(),
  status: statusSchema.optional(),
  startedAt: dateSchema.nullable().optional(),
  expiresAt: dateSchema.nullable().optional(),
  durationDays: z.number().int().min(1).max(3650).optional(),
  trialDays: z.number().int().min(1).max(365).optional(),
  renewalMode: z.enum(["none", "manual", "auto"]).optional(),
  priceOverrideCents: z.number().int().min(0).max(100_000_000).nullable().optional(),
  cancelProvider: z.boolean().optional(),
}).strict();

export const accountActionSchema = z.object({ action: z.enum(["suspend", "reactivate", "delete"]), reason: reasonSchema, confirmation: z.string().max(200).optional() }).strict();

export const upiReviewSchema = z
  .object({
    status: z.enum(["verified", "rejected"]),
    reason: z.string().trim().min(8, "Provide a reason of at least 8 characters.").max(500).optional(),
  })
  .strict()
  .refine((body) => body.status !== "rejected" || Boolean(body.reason), {
    message: "Rejection reason must be at least 8 characters.",
    path: ["reason"],
  });

interface UpiReviewResult {
  error?: string;
  id?: number;
  status?: string;
  tenantId?: number;
  accountName?: string;
  plan?: string;
  amountInr?: number;
  reference?: string;
}

export async function reviewUpiClaim(
  id: number,
  body: z.infer<typeof upiReviewSchema>,
  actor: PlatformActor,
  request: Request,
  hash: string,
) {
  if (!Number.isSafeInteger(id) || id < 1)
    throw new ApiError(400, "Invalid payment claim.");
  if (body.status === "verified") {
    // Validate the claimed amount against the currently configured INR price
    // before activation (the claim itself was priced server-side at submit time).
    const [claim] = await db
      .select()
      .from(upiPaymentClaims)
      .where(eq(upiPaymentClaims.id, id));
    if (claim) {
      const cfg = upiConfig();
      const definition = (await getPlatformCatalog()).find((p) => p.id === claim.plan);
      const expected = cfg && definition ? upiPriceInr(cfg, definition) : null;
      if (expected && claim.amountInr !== expected)
        throw new ApiError(
          409,
          `Claimed amount ${claim.amountInr} INR does not match the configured price ${expected} INR for that plan.`,
        );
    }
  }
  return db.transaction(async (tx) => {
    const result = await tx.execute<{ data: UpiReviewResult }>(
      sql`select public.opspilot_platform_review_upi_claim(${hash},${id},${body.status},${body.reason ?? null},${actor.fullName}) as data`,
    );
    const data = result.rows[0]?.data;
    if (!data || data.error) {
      const message = data?.error ?? "Payment claim could not be reviewed.";
      const status = message.includes("not found")
        ? 404
        : message.includes("authorization")
          ? 401
          : message.includes("Invalid")
            ? 400
            : 409;
      throw new ApiError(status, `${message.replace(/\.$/, "")}.`);
    }
    await platformAudit(tx, {
      admin: actor,
      action: `upi_claim.${body.status}`,
      tenantId: data.tenantId ?? null,
      tenantName: data.accountName ?? null,
      before: { status: "pending", plan: data.plan, amountInr: data.amountInr, reference: data.reference },
      after: { status: data.status, ...(body.status === "verified" ? { activatedPlan: data.plan } : {}) },
      reason: body.reason ?? null,
      ipAddress: getClientIp(request),
    });
    return data;
  });
}

export const supportUpdateSchema = z
  .object({
    status: z.enum(["open", "responded", "closed"]),
    responseNote: z
      .string()
      .trim()
      .min(8, "Provide a response of at least 8 characters.")
      .max(2000)
      .optional(),
  })
  .strict()
  .refine((body) => body.status !== "responded" || Boolean(body.responseNote), {
    message: "A response note of at least 8 characters is required to respond.",
    path: ["responseNote"],
  });

export async function respondSupportTicket(
  id: number,
  body: z.infer<typeof supportUpdateSchema>,
  actor: PlatformActor,
  request: Request,
) {
  if (!Number.isSafeInteger(id) || id < 1)
    throw new ApiError(400, "Invalid support ticket.");
  return db.transaction(async (tx) => {
    const [ticket] = await tx
      .select()
      .from(supportTickets)
      .where(eq(supportTickets.id, id))
      .for("update");
    if (!ticket) throw new ApiError(404, "Support ticket not found.");
    const note = body.responseNote ?? null;
    const [updated] = await tx
      .update(supportTickets)
      .set({
        status: body.status,
        responseNote: body.status === "open" ? null : note ?? ticket.responseNote,
        respondedAt: body.status === "responded" ? new Date() : ticket.respondedAt,
        updatedAt: new Date(),
      })
      .where(eq(supportTickets.id, id))
      .returning();
    // Responding notifies the sender when their address belongs to an active
    // workspace member; anonymous senders are answered directly by the admin.
    // The membership check goes through the SECURITY DEFINER delivery function
    // because workspace_members RLS hides other tenants from platform scope.
    let notified = false;
    if (body.status === "responded" && note) {
      const [submitter] = await tx
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            sql`lower(${users.email}) = ${ticket.email}`,
            eq(users.accountStatus, "active"),
          ),
        )
        .limit(1);
      if (submitter) {
        const check = await tx.execute<{ allowed: boolean }>(
          sql`select public.opspilot_mail_delivery_allowed('notification', ${ticket.email}, ${submitter.id}, null) as allowed`,
        );
        if (check.rows[0]?.allowed) {
          await enqueueMail(
            tx,
            "notification",
            ticket.email,
            `Reply to your OpsPilot support message:\n\n${note}\n\n— OpsPilot Support`,
            new Date(Date.now() + 7 * 86400_000),
            { userId: submitter.id },
          );
          notified = true;
        }
      }
    }
    await platformAudit(tx, {
      admin: actor,
      action: `support.${body.status}`,
      before: { status: ticket.status },
      after: { status: updated.status, notified },
      reason: note,
      ipAddress: getClientIp(request),
    });
    return {
      id: updated.id,
      status: updated.status,
      responseNote: updated.responseNote,
      respondedAt: updated.respondedAt,
      updatedAt: updated.updatedAt,
      notified,
    };
  });
}

function safeAccount(tenant: typeof tenants.$inferSelect): Record<string, unknown> {
  return { id: tenant.id, name: tenant.name, slug: tenant.slug, industry: tenant.industry, currency: tenant.currency, jurisdiction: tenant.jurisdiction, billingCurrency: tenant.billingCurrency, billingCountry: tenant.billingCountry, agreedPriceMinor: tenant.agreedPriceMinor, exchangeRateUsed: tenant.exchangeRateUsed ? Number(tenant.exchangeRateUsed) : null, exchangeRateAt: tenant.exchangeRateAt, pricingVersion: tenant.pricingVersion, address: tenant.address, website: tenant.website, taxId: tenant.taxId, primaryOwnerUserId: tenant.primaryOwnerUserId, plan: tenant.plan, subscriptionStatus: effectiveSubscriptionStatus(tenant), paidThrough: tenant.paidThrough, subscriptionStartedAt: tenant.subscriptionStartedAt, trialEndsAt: tenant.trialEndsAt, durationDays: tenant.subscriptionDurationDays, renewalMode: tenant.renewalMode, priceOverrideCents: tenant.priceOverrideCents, manualOverride: tenant.manualOverride, planEntitlements: tenant.planEntitlements, providerStatus: tenant.providerStatus, providerPlan: tenant.providerPlan, providerPaidThrough: tenant.providerPaidThrough, platformSuspended: tenant.platformSuspended, suspendedAt: tenant.suspendedAt, suspensionReason: tenant.suspensionReason };
}

export type PlatformActor = Pick<typeof platformAdmins.$inferSelect, "id" | "email" | "fullName" | "role">;

export async function editAccount(id: number, body: z.infer<typeof accountPatchSchema>, actor: PlatformActor, request: Request) {
  return db.transaction(async (tx) => {
    const [tenant] = await tx.select().from(tenants).where(eq(tenants.id, id)).for("update");
    if (!tenant) throw new ApiError(404, "Account not found.");
    const before = safeAccount(tenant);
    const patch: Partial<typeof tenants.$inferInsert> = { updatedAt: new Date() };
    if (body.name !== undefined) patch.name = sanitizeText(body.name);
    if (body.industry !== undefined) patch.industry = sanitizeText(body.industry);
    if (body.currency !== undefined) patch.currency = body.currency;
    if (body.jurisdiction !== undefined) patch.jurisdiction = body.jurisdiction;
    if (body.address !== undefined) patch.address = body.address ? sanitizeText(body.address) : null;
    if (body.website !== undefined) patch.website = body.website || null;
    if (body.taxId !== undefined) patch.taxId = body.taxId || null;
    if (Object.keys(patch).length > 1) await tx.update(tenants).set(patch).where(eq(tenants.id, id));
    if (body.ownerName !== undefined || body.ownerEmail !== undefined) {
      if (!tenant.primaryOwnerUserId) throw new ApiError(409, "This account has no primary owner.");
      const [owner] = await tx.select().from(users).where(eq(users.id, tenant.primaryOwnerUserId)).for("update");
      if (!owner || owner.accountStatus !== "active") throw new ApiError(409, "The primary owner is not active.");
      const email = body.ownerEmail?.toLowerCase();
      if (email && email !== owner.email) {
        const [exists] = await tx.select({ id: users.id }).from(users).where(eq(users.email, email)).limit(1);
        if (exists) throw new ApiError(409, "That email is already in use.");
      }
      before.ownerName = owner.fullName; before.ownerEmail = owner.email;
      await tx.update(users).set({ fullName: body.ownerName ? sanitizeText(body.ownerName) : owner.fullName, email: email || owner.email, updatedAt: new Date() }).where(eq(users.id, owner.id));
      if (email && email !== owner.email) await tx.delete(sessions).where(eq(sessions.userId, owner.id));
    }
    const [after] = await tx.select().from(tenants).where(eq(tenants.id, id));
    const afterSnapshot = safeAccount(after);
    if (body.ownerName !== undefined || body.ownerEmail !== undefined) { afterSnapshot.ownerName = body.ownerName ?? before.ownerName; afterSnapshot.ownerEmail = body.ownerEmail?.toLowerCase() ?? before.ownerEmail; }
    await platformAudit(tx, { admin: actor, action: "account.updated", tenantId: id, tenantName: after.name, before, after: afterSnapshot, reason: body.reason, ipAddress: getClientIp(request) });
    return afterSnapshot;
  });
}

export async function changeSubscription(id: number, body: z.infer<typeof subscriptionSchema>, actor: PlatformActor, request: Request) {
  return db.transaction(async (tx) => {
    const [tenant] = await tx.select().from(tenants).where(eq(tenants.id, id)).for("update");
    if (!tenant) throw new ApiError(404, "Account not found.");
    const before = safeAccount(tenant);
    const catalog = await getPlatformCatalog(tx);
    const settings = await getPlatformSettings(tx);
    const now = new Date();
    const patch: Partial<typeof tenants.$inferInsert> = { updatedAt: now };
    let action = body.action;
    let providerCancellation = false;
    if (body.action === "release_override") {
      if (!tenant.manualOverride) throw new ApiError(409, "This account has no manual override.");
      const provider = tenant.providerStatus;
      const plan = tenant.providerPlan ?? (tenant.stripeCustomerId ? tenant.plan : "community");
      const status: SubscriptionStatus = provider === "canceled" || provider === "cancelled" ? "cancelled" : provider === "past_due" ? "past_due" : provider === "trialing" ? "trial" : provider === "active" ? "active" : tenant.providerPaidThrough && tenant.providerPaidThrough > now ? "active" : "free";
      Object.assign(patch, { manualOverride: false, subscriptionSource: tenant.stripeCustomerId ? "provider" : "legacy", plan, subscriptionStatus: status, billingStatus: provider ?? "inactive", paidThrough: tenant.providerPaidThrough, trialEndsAt: null, priceOverrideCents: null, renewalMode: provider === "active" ? "auto" : "none", planEntitlements: planSnapshot(catalog.find((p) => p.id === plan) ?? catalog[0]) });
    } else if (body.action === "extend") {
      if (!body.durationDays) throw new ApiError(400, "Extension days are required.");
      const end = tenant.paidThrough && tenant.paidThrough > now ? tenant.paidThrough : now;
      const expiresAt = new Date(end.getTime() + body.durationDays * 86400_000);
      if (tenant.subscriptionStatus === "cancelled" || tenant.subscriptionStatus === "free") throw new ApiError(409, "Activate or set a subscription before extending it.");
      Object.assign(patch, { paidThrough: expiresAt, trialEndsAt: tenant.subscriptionStatus === "trial" ? expiresAt : tenant.trialEndsAt, subscriptionStatus: tenant.subscriptionStatus === "expired" ? (tenant.plan === "community" ? "free" : "active") : tenant.subscriptionStatus, subscriptionDurationDays: body.durationDays, manualOverride: true, subscriptionSource: "manual", billingStatus: "active" });
    } else if (body.action === "cancel") {
      if (body.cancelProvider && tenant.stripeSubscriptionId && process.env.BILLING_MODE === "stripe_test" && process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") && process.env.STRIPE_WEBHOOK_SECRET?.startsWith("whsec_")) { await cancelProviderSubscription(tenant.stripeSubscriptionId); providerCancellation = true; }
      Object.assign(patch, { subscriptionStatus: "cancelled", manualOverride: true, subscriptionSource: "manual", billingStatus: "canceled", renewalMode: "none" });
    } else {
      const plan = body.plan ?? (body.action === "activate" && tenant.plan !== "community" ? tenant.plan : tenant.plan);
      const status = body.action === "activate" ? "active" : body.status ?? (plan === "community" ? "free" : "active");
      if (plan === "community" && !["free", "cancelled", "expired", "past_due"].includes(status)) throw new ApiError(400, "A paid, trial or complimentary status requires a paid plan.");
      if (status === "free" && plan !== "community") throw new ApiError(400, "Free status requires the Free plan.");
      const definition = catalog.find((p) => p.id === plan);
      if (!definition || (!definition.active && plan !== "custom")) throw new ApiError(409, "That plan is not available.");
      const startedAt = body.startedAt === undefined ? tenant.subscriptionStartedAt ?? now : body.startedAt;
      const duration = status === "trial" ? body.trialDays ?? body.durationDays ?? settings.trialDays : body.durationDays ?? definition.durationDays;
      let expiresAt = body.expiresAt === undefined ? (status === "complimentary" ? null : status === "free" ? null : new Date((startedAt ?? now).getTime() + duration * 86400_000)) : body.expiresAt;
      if (body.action === "activate" && body.expiresAt === undefined && !body.durationDays) expiresAt = new Date(now.getTime() + duration * 86400_000);
      if (expiresAt && startedAt && expiresAt <= startedAt) throw new ApiError(400, "Expiration must be after the start date.");
      if (status === "trial" && duration < 1) throw new ApiError(400, "Trial days must be at least one.");
      if (status === "active" && !expiresAt) throw new ApiError(400, "Active subscriptions require an expiration date or duration.");
      if (body.priceOverrideCents !== undefined && status === "complimentary" && body.priceOverrideCents !== 0 && body.priceOverrideCents !== null) throw new ApiError(400, "Complimentary access cannot have a payment price.");
      Object.assign(patch, { plan, subscriptionStatus: status, subscriptionStartedAt: startedAt, paidThrough: expiresAt, trialEndsAt: status === "trial" ? expiresAt : null, subscriptionDurationDays: duration, renewalMode: body.renewalMode ?? (status === "free" || status === "cancelled" || status === "complimentary" ? "none" : "manual"), priceOverrideCents: status === "complimentary" ? 0 : body.priceOverrideCents === undefined ? tenant.priceOverrideCents : body.priceOverrideCents, manualOverride: true, subscriptionSource: "manual", billingStatus: status === "active" || status === "complimentary" ? "active" : status === "trial" ? "trialing" : status === "past_due" ? "past_due" : status === "cancelled" ? "canceled" : "inactive", planEntitlements: planSnapshot(definition), aiTokenLimit: definition.aiTokenLimit });
      if (status !== "free" && status !== "cancelled" && plan !== "community") {
        // Lock agreed terms at activation (India → configured INR, elsewhere → USD base).
        const billingCurrency = tenant.jurisdiction === "IN" ? "INR" : "USD";
        Object.assign(patch, {
          billingCurrency,
          billingCountry: tenant.jurisdiction,
          agreedPriceMinor: billingCurrency === "INR" ? definition.inrRupees * 100 : definition.usdCents,
          exchangeRateUsed: null,
          exchangeRateAt: null,
          pricingVersion: settings.pricingVersion,
        });
      }
    }
    if (body.action !== "release_override" && body.action !== "cancel" && body.action !== "extend") {
      if (patch.subscriptionStatus === "complimentary") patch.priceOverrideCents = 0;
      if (patch.subscriptionStatus === "free") patch.priceOverrideCents = 0;
    }
    if (body.action === "extend" && tenant.subscriptionStatus === "complimentary") patch.priceOverrideCents = 0;
    const [after] = await tx.update(tenants).set(patch).where(eq(tenants.id, id)).returning();
    await platformAudit(tx, { admin: actor, action: `subscription.${action}`, tenantId: id, tenantName: after.name, before, after: safeAccount(after), reason: body.reason, ipAddress: getClientIp(request) });
    return { account: safeAccount(after), providerCancellation, providerWarning: body.action === "cancel" && body.cancelProvider && tenant.stripeSubscriptionId && !providerCancellation ? "Manual cancellation applied; Stripe test provider is not configured in this environment." : null };
  });
}

export async function accountAction(id: number, body: z.infer<typeof accountActionSchema>, actor: PlatformActor, request: Request, hash: string) {
  return db.transaction(async (tx) => {
    const [tenant] = await tx.select().from(tenants).where(eq(tenants.id, id)).for("update");
    if (!tenant) throw new ApiError(404, "Account not found.");
    const before = safeAccount(tenant);
    if (body.action === "delete") {
      if (body.confirmation !== `DELETE ${tenant.slug}`) throw new ApiError(400, "Type DELETE followed by the exact account slug.");
      if (tenant.legalHold) throw new ApiError(409, "Account is under legal hold; permanent deletion is blocked.");
      if (tenant.stripeCustomerId && !["canceled", "cancelled", "incomplete_expired"].includes(tenant.providerStatus ?? tenant.billingStatus)) throw new ApiError(409, "Cancel the provider subscription before permanent deletion.");
      await platformAudit(tx, { admin: actor, action: "account.deleted", tenantId: id, tenantName: tenant.name, before, after: { deleted: true, slug: tenant.slug }, reason: body.reason, ipAddress: getClientIp(request) });
      const result = await tx.execute<{ deleted: boolean }>(sql`select public.opspilot_platform_delete_account(${hash},${id},${body.confirmation},${body.reason}) as deleted`);
      if (!result.rows[0]?.deleted) throw new ApiError(409, "Account could not be deleted.");
      return { deleted: true };
    }
    if (body.action === "suspend") {
      if (tenant.platformSuspended) throw new ApiError(409, "Account is already suspended.");
      await tx.update(tenants).set({ platformSuspended: true, suspendedAt: new Date(), suspensionReason: body.reason, updatedAt: new Date() }).where(eq(tenants.id, id));
      await tx.delete(sessions).where(eq(sessions.activeTenantId, id));
    } else {
      if (!tenant.platformSuspended) throw new ApiError(409, "Account is not suspended.");
      await tx.update(tenants).set({ platformSuspended: false, suspendedAt: null, suspensionReason: null, updatedAt: new Date() }).where(eq(tenants.id, id));
    }
    const [after] = await tx.select().from(tenants).where(eq(tenants.id, id));
    await platformAudit(tx, { admin: actor, action: `account.${body.action === "suspend" ? "suspended" : "reactivated"}`, tenantId: id, tenantName: tenant.name, before, after: safeAccount(after), reason: body.reason, ipAddress: getClientIp(request) });
    return { account: safeAccount(after) };
  });
}

const roundingRuleSchema = z.object({ mode: z.enum(["nearest", "charm9", "ceil", "none"]), step: z.number().int().min(1).max(1000).optional() }).strict();
export const settingsPatchSchema = z.object({ reason: reasonSchema, registrationEnabled: z.boolean().optional(), maintenanceMode: z.boolean().optional(), announcementEnabled: z.boolean().optional(), announcement: z.string().trim().max(1000).optional(), trialDays: z.number().int().min(0).max(365).optional(), defaultPlan: planSchema.optional(), roundingRules: z.record(z.string().regex(/^[A-Z]{3}$/), roundingRuleSchema).optional(), pricingVersion: z.number().int().min(1).max(1_000_000).optional() }).strict();
export async function updateSettings(body: z.infer<typeof settingsPatchSchema>, actor: PlatformActor, request: Request) {
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(platformSettings).where(eq(platformSettings.id, 1)).for("update");
    if (!before) throw new ApiError(503, "Platform settings are not initialized.");
    const defaultPlan = body.defaultPlan ?? before.defaultPlan;
    const trialDays = body.trialDays ?? before.trialDays;
    if (defaultPlan !== "community") {
      const [plan] = await tx.select().from(platformPlans).where(eq(platformPlans.id, defaultPlan));
      if (!plan?.active) throw new ApiError(400, "The default registration plan must be available.");
      if (plan.usdCents > 0 && trialDays < 1) throw new ApiError(400, "A paid default registration plan requires at least one trial day.");
    }
    const { reason, ...values } = body;
    const [after] = await tx.update(platformSettings).set({ ...values, updatedAt: new Date(), updatedByAdminId: actor.id }).where(eq(platformSettings.id, 1)).returning();
    await platformAudit(tx, { admin: actor, action: "settings.updated", before: { ...before }, after: { ...after }, reason, ipAddress: getClientIp(request) });
    return after;
  });
}

export const planPatchSchema = z.object({ reason: reasonSchema, name: z.string().trim().min(2).max(80).optional(), usdCents: z.number().int().min(0).max(100_000_000).optional(), inrRupees: z.number().int().min(0).max(10_000_000).optional(), durationDays: z.number().int().min(1).max(3650).optional(), maxUsers: z.number().int().min(1).max(100000).optional(), maxClients: z.number().int().min(0).max(1000000).optional(), maxActiveProjects: z.number().int().min(0).max(1000000).optional(), maxWorkflows: z.number().int().min(0).max(100000).optional(), aiTokenLimit: z.number().int().min(0).max(1000000000).optional(), aiOpsPerMonth: z.number().int().min(0).max(1000000).optional(), automationExecsPerMonth: z.number().int().min(0).max(10000000).optional(), storageLimit: z.number().int().min(0).max(1099511627776).optional(), features: z.array(z.string().trim().min(1).max(200)).max(30).optional(), enabledModules: z.array(z.enum(PLATFORM_MODULES)).max(12).optional(), active: z.boolean().optional() }).strict();
export async function updatePlan(id: PlanTier, body: z.infer<typeof planPatchSchema>, actor: PlatformActor, request: Request) {
  return db.transaction(async (tx) => {
    const [before] = await tx.select().from(platformPlans).where(eq(platformPlans.id, id)).for("update");
    if (!before) throw new ApiError(404, "Plan not found.");
    if (id === "community" && (body.usdCents !== undefined && body.usdCents !== 0 || body.active === false)) throw new ApiError(400, "The Free plan must remain free and available.");
    const [settings] = await tx.select().from(platformSettings).where(eq(platformSettings.id, 1));
    if (settings?.defaultPlan === id && body.active === false) throw new ApiError(409, "Change the default registration plan before deactivating it.");
    if (settings?.defaultPlan === id && body.usdCents !== undefined && body.usdCents > 0 && settings.trialDays < 1) throw new ApiError(400, "Set trial days before making the default registration plan paid.");
    const { reason, inrRupees, ...rest } = body;
    // Wire field inrRupees maps onto the platform_plans.inr_price column.
    const values = {
      ...rest,
      ...(inrRupees !== undefined ? { inrPrice: inrRupees } : {}),
    };
    const [after] = await tx.update(platformPlans).set({ ...values, updatedAt: new Date() }).where(eq(platformPlans.id, id)).returning();
    if ((body.usdCents !== undefined && body.usdCents !== before.usdCents) || (inrRupees !== undefined && inrRupees !== before.inrPrice)) {
      // Price edits bump the pricing version so new agreements record which
      // configuration they were priced under; existing agreements stay locked.
      await tx.update(platformSettings).set({ pricingVersion: sql`${platformSettings.pricingVersion} + 1`, updatedAt: new Date(), updatedByAdminId: actor.id }).where(eq(platformSettings.id, 1));
    }
    await platformAudit(tx, { admin: actor, action: "settings.plan_updated", before: { ...before }, after: { ...after }, reason, ipAddress: getClientIp(request) });
    return after;
  });
}

export const adminCreateSchema = z.object({ email: z.string().trim().email().max(150), fullName: z.string().trim().min(2).max(100), password: z.string().min(12).max(72), reason: reasonSchema }).strict();
export async function createPlatformAdmin(body: z.infer<typeof adminCreateSchema>, actor: PlatformActor, request: Request) {
  if (actor.role !== "owner") throw new ApiError(403, "Only a platform owner can authorize administrators.");
  platformPassword(body.password);
  const passwordHash = await hashPassword(body.password);
  return db.transaction(async (tx) => {
    const [exists] = await tx.select({ id: platformAdmins.id }).from(platformAdmins).where(eq(platformAdmins.email, body.email.toLowerCase()));
    if (exists) throw new ApiError(409, "Platform administrator already exists.");
    const [admin] = await tx.insert(platformAdmins).values({ email: body.email.toLowerCase(), fullName: sanitizeText(body.fullName), passwordHash, role: "administrator" }).returning();
    await platformAudit(tx, { admin: actor, action: "admin.authorized", after: { id: admin.id, email: admin.email, role: admin.role }, reason: body.reason, ipAddress: getClientIp(request) });
    return { id: admin.id, email: admin.email, fullName: admin.fullName, role: admin.role, active: admin.active };
  });
}

export async function setPlatformAdmin(id: number, body: { active: boolean; reason: string }, actor: PlatformActor, request: Request) {
  if (actor.role !== "owner") throw new ApiError(403, "Only a platform owner can revoke administrators.");
  return db.transaction(async (tx) => {
    const [admin] = await tx.select().from(platformAdmins).where(eq(platformAdmins.id, id)).for("update");
    if (!admin) throw new ApiError(404, "Administrator not found.");
    if (admin.role === "owner") throw new ApiError(409, "Environment-bootstrapped owners cannot be revoked here.");
    if (admin.active === body.active) throw new ApiError(409, "Administrator already has that status.");
    await tx.update(platformAdmins).set({ active: body.active, updatedAt: new Date() }).where(eq(platformAdmins.id, id));
    if (!body.active) await tx.delete(platformSessions).where(eq(platformSessions.adminId, id));
    await platformAudit(tx, { admin: actor, action: body.active ? "admin.reactivated" : "admin.revoked", before: { id: admin.id, active: admin.active }, after: { id: admin.id, active: body.active }, reason: body.reason, ipAddress: getClientIp(request) });
    return { id: admin.id, active: body.active };
  });
}


// ---------------------------------------------------------------------------
// Global pricing administration: country/region overrides, rate refresh.
// ---------------------------------------------------------------------------

export const pricingOverrideSchema = z
  .object({
    reason: reasonSchema,
    scopeType: z.enum(["country", "region"]),
    scopeValue: z.string().trim().regex(/^[A-Za-z]{2,16}$/, "Use a 2-16 character ISO country or region code."),
    planId: planSchema,
    currency: z.string().trim().regex(/^[A-Za-z]{3}$/, "Use a 3-letter ISO 4217 currency code."),
    amountMinor: z.number().int().min(0).max(100_000_000),
    active: z.boolean().default(true),
  })
  .strict();

export async function upsertPricingOverride(
  body: z.infer<typeof pricingOverrideSchema>,
  actor: PlatformActor,
  request: Request,
) {
  if (body.planId === "custom") throw new ApiError(400, "Overrides apply to purchasable plans only.");
  const scopeValue = body.scopeValue.toUpperCase();
  const currency = body.currency.toUpperCase();
  return db.transaction(async (tx) => {
    const [before] = await tx
      .select()
      .from(pricingOverrides)
      .where(
        and(
          eq(pricingOverrides.scopeType, body.scopeType),
          eq(pricingOverrides.scopeValue, scopeValue),
          eq(pricingOverrides.planId, body.planId),
        ),
      );
    const [after] = await tx
      .insert(pricingOverrides)
      .values({
        scopeType: body.scopeType,
        scopeValue,
        planId: body.planId,
        currency,
        amountMinor: body.amountMinor,
        active: body.active,
      })
      .onConflictDoUpdate({
        target: [pricingOverrides.scopeType, pricingOverrides.scopeValue, pricingOverrides.planId],
        set: { currency, amountMinor: body.amountMinor, active: body.active, updatedAt: new Date() },
      })
      .returning();
    await platformAudit(tx, {
      admin: actor,
      action: before ? "pricing.override_updated" : "pricing.override_created",
      before: before ?? null,
      after,
      reason: body.reason,
      ipAddress: getClientIp(request),
    });
    return after;
  });
}

export async function deletePricingOverride(id: number, body: { reason: string }, actor: PlatformActor, request: Request) {
  if (!Number.isSafeInteger(id) || id < 1) throw new ApiError(400, "Invalid override.");
  return db.transaction(async (tx) => {
    const [existing] = await tx.select().from(pricingOverrides).where(eq(pricingOverrides.id, id));
    if (!existing) throw new ApiError(404, "Override not found.");
    await tx.delete(pricingOverrides).where(eq(pricingOverrides.id, id));
    await platformAudit(tx, {
      admin: actor,
      action: "pricing.override_deleted",
      before: existing,
      after: null,
      reason: body.reason,
      ipAddress: getClientIp(request),
    });
    return { deleted: true };
  });
}

export async function refreshExchangeRates(actor: PlatformActor, request: Request) {
  const snapshot = await loadExchangeRates({ forceRefresh: true });
  return db.transaction(async (tx) => {
    await platformAudit(tx, {
      admin: actor,
      action: "pricing.rates_refreshed",
      before: null,
      after: { provider: snapshot.provider, stale: snapshot.stale, currencies: Object.keys(snapshot.rates).length },
      reason: "Manual exchange-rate refresh",
      ipAddress: getClientIp(request),
    });
    return {
      provider: snapshot.provider,
      source: snapshot.source,
      fetchedAt: snapshot.fetchedAt.toISOString(),
      stale: snapshot.stale,
      currencies: Object.keys(snapshot.rates).length,
    };
  });
}
