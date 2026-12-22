import { z } from "zod";
import { desc, eq } from "drizzle-orm";
import { withRequestScope } from "@/db/tenant-context";
import { db } from "@/db";
import { platformAdmins, platformSessions } from "@/db/schema";
import { ApiError } from "@/lib/http";
import { clearPlatformCookie, platformAudit, platformCookieResponse, platformError, platformJson, platformLogin, platformPublicAdmin, readPlatformJson, requirePlatformAdmin } from "@/lib/platform-auth";
import { getClientIp } from "@/lib/security";
import { accountDetail, listAccounts, listAudit, listPayments, listSupportTickets, listUpiClaims, overview, pricingOverview, usageAnalytics } from "@/lib/platform-data";
import { accountAction, accountActionSchema, accountPatchSchema, adminCreateSchema, changeSubscription, createPlatformAdmin, deletePricingOverride, editAccount, planPatchSchema, pricingOverrideSchema, refreshExchangeRates, respondSupportTicket, reviewUpiClaim, setPlatformAdmin, settingsPatchSchema, subscriptionSchema, supportUpdateSchema, updatePlan, updateSettings, upiReviewSchema, upsertPricingOverride } from "@/lib/platform-mutations";
import { getPlatformCatalog, getPlatformSettings } from "@/lib/platform-settings";
import { getOperationalHealth } from "@/lib/operations-health";

export const dynamic = "force-dynamic";
const loginSchema = z.object({ email: z.string().trim().email().max(150), password: z.string().min(1).max(72) }).strict();
const adminStatusSchema = z.object({ active: z.boolean(), reason: z.string().trim().min(8).max(500) }).strict();
const reasonText = z.string().trim().min(8).max(500);

type Context = { params: Promise<{ path?: string[] }> };
async function route(request: Request, context: Context) {
  try {
    const { path = [] } = await context.params;
    const method = request.method;
    const params = new URL(request.url).searchParams;
    if (path[0] === "auth" && path.length === 1) {
      if (method === "POST") {
        const body = loginSchema.parse(await readPlatformJson(request));
        const session = await platformLogin(request, body.email.toLowerCase(), body.password);
        return platformCookieResponse(platformJson({ admin: session.admin, csrfToken: session.csrfToken }), session.raw, session.expiresAt, request);
      }
      if (method === "GET") {
        const { admin, session } = await requirePlatformAdmin(request);
        return platformJson({ admin: platformPublicAdmin(admin), csrfToken: session.csrfToken });
      }
      if (method === "DELETE") {
        const { admin, session } = await requirePlatformAdmin(request, { csrf: true });
        await db.transaction(async (tx) => { await tx.delete(platformSessions).where(eq(platformSessions.id, session.id)); await platformAudit(tx, { admin, action: "auth.logout", ipAddress: getClientIp(request) }); });
        return clearPlatformCookie(platformJson({ ok: true }), request);
      }
      throw new ApiError(405, "Method not allowed.");
    }
    const ctx = await requirePlatformAdmin(request, { csrf: !["GET", "HEAD"].includes(method) });
    if (path[0] === "overview" && path.length === 1 && method === "GET") return platformJson(await overview(params, ctx.tokenHash));
    if (path[0] === "accounts" && path.length === 1 && method === "GET") return platformJson(await listAccounts(params));
    if (path[0] === "accounts" && path.length === 2 && method === "GET") return platformJson(await accountDetail(Number(path[1]), ctx.tokenHash));
    if (path[0] === "accounts" && path.length === 2 && method === "PATCH") return platformJson(await editAccount(Number(path[1]), accountPatchSchema.parse(await readPlatformJson(request)), ctx.admin, request));
    if (path[0] === "accounts" && path.length === 3 && path[2] === "subscription" && method === "POST") return platformJson(await changeSubscription(Number(path[1]), subscriptionSchema.parse(await readPlatformJson(request)), ctx.admin, request));
    if (path[0] === "accounts" && path.length === 3 && path[2] === "action" && method === "POST") return platformJson(await accountAction(Number(path[1]), accountActionSchema.parse(await readPlatformJson(request)), ctx.admin, request, ctx.tokenHash));
    if (path[0] === "subscriptions" && path.length === 1 && method === "GET") return platformJson(await listAccounts(params));
    if (path[0] === "payments" && path.length === 1 && method === "GET") return platformJson(await listPayments(params, ctx.tokenHash));
    if (path[0] === "upi-claims" && path.length === 1 && method === "GET") return platformJson(await listUpiClaims(params, ctx.tokenHash));
    if (path[0] === "upi-claims" && path.length === 2 && method === "PATCH") return platformJson(await reviewUpiClaim(Number(path[1]), upiReviewSchema.parse(await readPlatformJson(request)), ctx.admin, request, ctx.tokenHash));
    if (path[0] === "support-tickets" && path.length === 1 && method === "GET") return platformJson(await listSupportTickets(params));
    if (path[0] === "support-tickets" && path.length === 2 && method === "PATCH") return platformJson(await respondSupportTicket(Number(path[1]), supportUpdateSchema.parse(await readPlatformJson(request)), ctx.admin, request));
    if (path[0] === "usage" && path.length === 1 && method === "GET") return platformJson(await usageAnalytics(params, ctx.tokenHash));
    if (path[0] === "audit" && path.length === 1 && method === "GET") return platformJson(await listAudit(params));
    if (path[0] === "settings" && path.length === 1 && method === "GET") return platformJson({ settings: await getPlatformSettings(), plans: await getPlatformCatalog() });
    if (path[0] === "settings" && path.length === 1 && method === "PATCH") return platformJson(await updateSettings(settingsPatchSchema.parse(await readPlatformJson(request)), ctx.admin, request));
    if (path[0] === "pricing" && path.length === 1 && method === "GET") return platformJson(await pricingOverview());
    if (path[0] === "pricing" && path[1] === "overrides" && path.length === 2 && method === "POST") return platformJson(await upsertPricingOverride(pricingOverrideSchema.parse(await readPlatformJson(request)), ctx.admin, request), 201);
    if (path[0] === "pricing" && path[1] === "overrides" && path.length === 3 && method === "DELETE") return platformJson(await deletePricingOverride(Number(path[2]), { reason: z.object({ reason: reasonText }).parse(await readPlatformJson(request)).reason }, ctx.admin, request));
    if (path[0] === "pricing" && path[1] === "rates" && path.length === 2 && method === "POST") return platformJson(await refreshExchangeRates(ctx.admin, request));
    if (path[0] === "settings" && path.length === 3 && path[1] === "plans" && method === "PATCH") {
      if (!["community", "starter", "pro", "business", "founder", "custom"].includes(path[2])) throw new ApiError(404, "Plan not found.");
      return platformJson(await updatePlan(path[2] as "community" | "starter" | "pro" | "business" | "founder" | "custom", planPatchSchema.parse(await readPlatformJson(request)), ctx.admin, request));
    }
    if (path[0] === "admins" && path.length === 1 && method === "GET") {
      if (ctx.admin.role !== "owner") throw new ApiError(403, "Only a platform owner can view administrators.");
      return platformJson({ items: await db.select({ id: platformAdmins.id, email: platformAdmins.email, fullName: platformAdmins.fullName, role: platformAdmins.role, active: platformAdmins.active, lastLoginAt: platformAdmins.lastLoginAt }).from(platformAdmins).orderBy(desc(platformAdmins.id)) });
    }
    if (path[0] === "admins" && path.length === 1 && method === "POST") return platformJson(await createPlatformAdmin(adminCreateSchema.parse(await readPlatformJson(request)), ctx.admin, request), 201);
    if (path[0] === "admins" && path.length === 2 && method === "PATCH") return platformJson(await setPlatformAdmin(Number(path[1]), adminStatusSchema.parse(await readPlatformJson(request)), ctx.admin, request));
    if (path[0] === "technical" && path.length === 1 && method === "GET") return platformJson({ health: await getOperationalHealth({ http: true }), billingMode: process.env.BILLING_MODE === "stripe_test" ? "stripe_test" : "off", stack: { framework: "Next.js 16 App Router", database: "PostgreSQL / Drizzle", authentication: "Opaque platform sessions, bcrypt, CSRF", tenantIsolation: "PostgreSQL row-level security", provider: "Stripe test mode only" } });
    throw new ApiError(404, "Not found.");
  } catch (error) { return platformError(error); }
}

export const GET = withRequestScope(route);
export const POST = withRequestScope(route);
export const PATCH = withRequestScope(route);
export const DELETE = withRequestScope(route);
