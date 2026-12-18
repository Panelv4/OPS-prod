import { withRequestScope } from "@/db/tenant-context";
import { NextResponse } from "next/server";
import { z } from "zod";
import { and, count, desc, eq, sum } from "drizzle-orm";
import { db } from "@/db";
import {
  billingEvents,
  documentVersions,
  subscriptionInvoices,
  upiPaymentClaims,
  workflows,
  workspaceMembers,
} from "@/db/schema";
import { handleApiError, requireAuth } from "@/lib/auth";
import { effectivePlan, effectiveSubscriptionStatus } from "@/lib/plans";
import { getPlatformCatalog } from "@/lib/platform-settings";
import { hostedBilling } from "@/lib/billing";
import { ApiError, readJson } from "@/lib/http";
import { UPI_PAID_PLANS, upiConfig, upiPriceInr } from "@/lib/upi";
export const GET = withRequestScope(async function GET(request: Request) {
  try {
    const ctx = await requireAuth(request, "workspace:billing");
    const t = ctx.tenantId;
    const [[seats], [wf], [docs], history, invoices, claims] = await Promise.all([
      db
        .select({ used: count() })
        .from(workspaceMembers)
        .where(eq(workspaceMembers.tenantId, t)),
      db
        .select({ used: count() })
        .from(workflows)
        .where(eq(workflows.tenantId, t)),
      db
        .select({ used: sum(documentVersions.sizeBytes) })
        .from(documentVersions)
        .where(eq(documentVersions.tenantId, t)),
      db
        .select()
        .from(billingEvents)
        .where(eq(billingEvents.tenantId, t))
        .orderBy(desc(billingEvents.createdAt))
        .limit(30),
      db
        .select({
          id: subscriptionInvoices.invoiceId,
          amountCents: subscriptionInvoices.amountCents,
          refundedCents: subscriptionInvoices.refundedCents,
          currency: subscriptionInvoices.currency,
          periodEnd: subscriptionInvoices.periodEnd,
        })
        .from(subscriptionInvoices)
        .where(eq(subscriptionInvoices.tenantId, t))
        .orderBy(desc(subscriptionInvoices.periodEnd))
        .limit(30),
      db
        .select()
        .from(upiPaymentClaims)
        .where(eq(upiPaymentClaims.tenantId, t))
        .orderBy(desc(upiPaymentClaims.id))
        .limit(10),
    ]);
    const plan = effectivePlan(ctx.tenant);
    const catalog = await getPlatformCatalog();
    const upiCfg = upiConfig();
    const upi = upiCfg
      ? {
          upiId: upiCfg.upiId,
          qrImage: upiCfg.qrImage,
          prices: Object.fromEntries(
            catalog
              .filter(
                (p) =>
                  p.active &&
                  (UPI_PAID_PLANS as readonly string[]).includes(p.id),
              )
              .map((p) => [p.id, upiPriceInr(upiCfg, p)]),
          ) as Record<string, number | null>,
        }
      : null;
    return NextResponse.json({
      currentPlan: plan.id,
      billingStatus: ctx.tenant.billingStatus,
      subscriptionStatus: effectiveSubscriptionStatus(ctx.tenant),
      manualOverride: ctx.tenant.manualOverride,
      paidThrough: ctx.tenant.paidThrough,
      plans: catalog.filter((p) => p.active),
      mode: process.env.BILLING_MODE === "stripe_test" ? "test" : "off",
      upi,
      claims,
      hasCustomer: Boolean(ctx.tenant.stripeCustomerId),
      usage: {
        seatsUsed: seats.used,
        seatsLimit: plan.maxUsers,
        workflowsUsed: wf.used,
        workflowsLimit: plan.maxWorkflows,
        storageBytesUsed: Number(docs.used || 0),
        storageLimit: plan.storageLimit,
        aiTokensUsed: ctx.tenant.aiTokensUsed,
        aiTokensLimit: plan.aiTokenLimit,
        apiCallsCount: ctx.tenant.apiCallsCount,
      },
      history,
      invoices,
    });
  } catch (err) {
    return handleApiError(err);
  }
});
const actionSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("checkout"),
      plan: z.enum(["starter", "pro", "business", "custom"]),
    })
    .strict(),
  z.object({ action: z.literal("portal") }).strict(),
  z
    .object({
      action: z.literal("upi_claim"),
      plan: z.enum(["starter", "pro", "business"]),
      reference: z
        .string()
        .trim()
        .regex(
          /^[A-Za-z0-9-]{6,40}$/,
          "Reference must be 6-40 letters, digits or hyphens.",
        ),
      note: z.string().trim().max(200).optional(),
    })
    .strict(),
]);
export const POST = withRequestScope(async function POST(request: Request) {
  try {
    const ctx = await requireAuth(request, "workspace:billing");
    const body = actionSchema.parse(await readJson(request));
    if (body.action === "upi_claim") {
      const cfg = upiConfig();
      if (!cfg) throw new ApiError(503, "UPI payments are not enabled.");
      const catalog = await getPlatformCatalog();
      const definition = catalog.find((p) => p.id === body.plan);
      if (!definition || !definition.active || definition.usdCents <= 0)
        throw new ApiError(409, "That plan is not available.");
      const amountInr = upiPriceInr(cfg, definition);
      if (!amountInr)
        throw new ApiError(409, "UPI pricing is not configured for that plan.");
      const [pending] = await db
        .select({ n: count() })
        .from(upiPaymentClaims)
        .where(
          and(
            eq(upiPaymentClaims.tenantId, ctx.tenantId),
            eq(upiPaymentClaims.status, "pending"),
          ),
        );
      if (pending.n >= 3)
        throw new ApiError(
          409,
          "Too many payment submissions are awaiting verification.",
        );
      const reference = body.reference.toUpperCase();
      try {
        await db.insert(upiPaymentClaims).values({
          tenantId: ctx.tenantId,
          plan: body.plan,
          amountInr,
          reference,
          note: body.note || null,
        });
      } catch (err) {
        const e = err as { cause?: { code?: string }; code?: string };
        if ((e.cause?.code || e.code) === "23505")
          throw new ApiError(
            409,
            "This transaction reference was already submitted.",
          );
        throw err;
      }
      return NextResponse.json({
        ok: true,
        claim: { plan: body.plan, amountInr, reference },
      });
    }
    return NextResponse.json({
      url: await hostedBilling(
        ctx.tenantId,
        body.action,
        body.action === "checkout" ? body.plan : undefined,
      ),
    });
  } catch (err) {
    return handleApiError(err);
  }
});
