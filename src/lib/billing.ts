import Stripe from "stripe";
import { and, eq, sql } from "drizzle-orm";
import { db, type Database } from "@/db";
import {
  billingEvents,
  gatewayEvents,
  platformRevenue,
  subscriptionInvoices,
  tenants,
  users,
  workspaceMembers,
} from "@/db/schema";
import { ApiError } from "./http";
import { ALL_DEFAULT_PLANS, DEFAULT_PLANS, planSnapshot, type PlanDefinition } from "./plans";
import { getPlatformCatalog, getPlatformSettings } from "./platform-settings";
import { sha256 } from "./security";
import { enqueueMail } from "./mail";
import { withTenantScope } from "@/db/tenant-context";

// This release intentionally has NO live charging mode. Use a dedicated test account, endpoint and database.
export const API_VERSION = "2025-02-24.acacia";
export function stripeTest() {
  if (
    process.env.BILLING_MODE !== "stripe_test" ||
    !process.env.STRIPE_SECRET_KEY?.startsWith("sk_test_") ||
    !process.env.STRIPE_WEBHOOK_SECRET?.startsWith("whsec_")
  )
    throw new ApiError(503, "Subscription checkout is not enabled.");
  return new Stripe(process.env.STRIPE_SECRET_KEY, {
    apiVersion: API_VERSION,
    timeout: 4500,
    maxNetworkRetries: 0,
  });
}
export function priceId(plan: string) {
  return process.env[`STRIPE_PRICE_${plan.toUpperCase()}`];
}
export function paidPlan(
  invoice: Stripe.Invoice,
  customerId: string,
  subId: string,
): PlanDefinition | undefined {
  const line = invoice.lines.data[0];
  const price = line?.price;
  const charge = invoice.charge;
  const configured = DEFAULT_PLANS.find(
    (p) => p.usdCents > 0 && priceId(p.id) && priceId(p.id) === price?.id,
  );
  const dynamic = price?.metadata?.opspilot_managed === "1" ? ALL_DEFAULT_PLANS.find((p) => p.id === price.metadata?.opspilot_plan) : undefined;
  const plan = configured ?? (dynamic && price?.unit_amount && price.unit_amount > 0 ? { ...dynamic, usdCents: price.unit_amount } : undefined);
  if (
    !plan ||
    !price ||
    invoice.livemode ||
    invoice.customer !== customerId ||
    invoice.subscription !== subId ||
    invoice.status !== "paid" ||
    invoice.paid_out_of_band ||
    invoice.currency !== "usd" ||
    invoice.amount_paid < plan.usdCents ||
    invoice.lines.has_more ||
    invoice.lines.data.length !== 1 ||
    line.proration ||
    line.quantity !== 1 ||
    line.type !== "subscription" ||
    price.unit_amount !== plan.usdCents ||
    price.currency !== "usd" ||
    price.recurring?.interval !== "month" ||
    price.recurring.interval_count !== 1 ||
    !charge ||
    typeof charge === "string" ||
    charge.livemode ||
    charge.customer !== customerId ||
    charge.invoice !== invoice.id ||
    charge.status !== "succeeded" ||
    !charge.captured ||
    charge.disputed ||
    charge.currency !== "usd" ||
    charge.amount_captured - charge.amount_refunded < plan.usdCents
  )
    return;
  return plan;
}
export async function hostedBilling(
  tenantId: number,
  action: "checkout" | "portal",
  planId?: string,
  /** Detected billing country at checkout time (recorded for price locking). */
  countryHint?: string | null,
) {
  const stripe = stripeTest();
  const origin = process.env.APP_ORIGIN;
  if (!origin)
    throw new ApiError(503, "Billing return origin is not configured.");
  return db.transaction(async (tx) => {
    const [tenant] = await tx
      .select()
      .from(tenants)
      .where(eq(tenants.id, tenantId))
      .for("update");
    if (action === "checkout" && tenant.manualOverride) throw new ApiError(409, "An administrator controls this subscription. Ask platform support to release the override before checkout.");
    let customer = tenant.stripeCustomerId;
    if (!customer) {
      if (action === "portal")
        throw new ApiError(409, "No subscription to manage.");
      customer = (
        await stripe.customers.create(
          { metadata: { workspace: String(tenantId) } },
          { idempotencyKey: `opspilot:customer:${tenant.slug}` },
        )
      ).id;
      await tx
        .update(tenants)
        .set({ stripeCustomerId: customer })
        .where(eq(tenants.id, tenantId));
    }
    const returnUrl = `${origin}/app/billing`;
    if (action === "portal") {
      if (!process.env.STRIPE_PORTAL_CONFIG)
        throw new ApiError(503, "Subscription management is not configured.");
      return (
        await stripe.billingPortal.sessions.create({
          customer,
          return_url: returnUrl,
          configuration: process.env.STRIPE_PORTAL_CONFIG,
        })
      ).url;
    }
    const catalog = await getPlatformCatalog(tx);
    const plan = catalog.find((p) => p.id === planId && p.active && p.usdCents > 0);
    if (!plan) throw new ApiError(400, "Unknown or unavailable subscription price.");
    const configuredPrice = priceId(plan.id);
    const baseline = DEFAULT_PLANS.find((p) => p.id === plan.id);
    const useConfigured = Boolean(configuredPrice && baseline?.usdCents === plan.usdCents);
    let checkoutPrice = configuredPrice;
    if (useConfigured) {
      const catalogPrice = await stripe.prices.retrieve(configuredPrice!);
      if (catalogPrice.livemode || !catalogPrice.active || catalogPrice.currency !== "usd" || catalogPrice.unit_amount !== plan.usdCents || catalogPrice.recurring?.interval !== "month" || catalogPrice.recurring.interval_count !== 1)
        throw new ApiError(409, "Provider price does not match the workspace catalog.");
    } else {
      checkoutPrice = (await stripe.prices.create({ currency: "usd", unit_amount: plan.usdCents, recurring: { interval: "month", interval_count: 1 }, product_data: { name: `OpsPilot ${plan.name}`, metadata: { opspilot_plan: plan.id } }, metadata: { opspilot_plan: plan.id, opspilot_managed: "1" } }, { idempotencyKey: `opspilot:price:${plan.id}:${plan.usdCents}:month` })).id;
    }
    const subs = await stripe.subscriptions.list({
      customer,
      status: "all",
      limit: 100,
    });
    if (
      subs.has_more ||
      subs.data.some(
        (s) => !["canceled", "incomplete_expired"].includes(s.status),
      )
    )
      throw new ApiError(
        409,
        "Use Manage subscription for an existing subscription.",
      );
    const open = await stripe.checkout.sessions.list({
      customer,
      status: "open",
      limit: 1,
    });
    if (open.data[0]) {
      if (open.data[0].metadata?.plan === plan.id && open.data[0].url)
        return open.data[0].url;
      throw new ApiError(
        409,
        "Finish or expire the open checkout before selecting another plan.",
      );
    }
    const session = await stripe.checkout.sessions.create({
      mode: "subscription",
      customer,
      line_items: [{ price: checkoutPrice!, quantity: 1 }],
      payment_method_types: ["card"],
      metadata: { plan: plan.id, ...(countryHint ? { country: countryHint } : {}) },
      subscription_data: {
        metadata: {
          plan: plan.id,
          workspace: String(tenantId),
          ...(countryHint ? { country: countryHint } : {}),
        },
      },
      success_url: returnUrl,
      cancel_url: returnUrl,
    });
    if (!session.url)
      throw new ApiError(503, "Checkout is temporarily unavailable.");
    return session.url;
  });
}

export async function recordPaidInvoice(
  tx: Database,
  tenantId: number,
  invoice: Stripe.Invoice,
  plan: PlanDefinition,
) {
  const charge = invoice.charge as Stripe.Charge;
  const refunded = Math.min(invoice.amount_paid, Math.max(0, charge.amount_refunded || 0));
  const end = new Date(invoice.lines.data[0].period.end * 1000);
  await tx
    .insert(subscriptionInvoices)
    .values({
      invoiceId: invoice.id,
      tenantId,
      chargeId: charge.id,
      subscriptionId: invoice.subscription as string,
      amountCents: invoice.amount_paid,
      refundedCents: refunded,
      currency: invoice.currency,
      plan: plan.id,
      periodEnd: end,
    })
    .onConflictDoUpdate({
      target: subscriptionInvoices.invoiceId,
      set: { refundedCents: sql`greatest(${subscriptionInvoices.refundedCents}, ${refunded})` },
    });
  await tx.insert(platformRevenue).values({ invoiceKeyHash: sha256(invoice.id), occurredAt: invoice.created ? new Date(invoice.created * 1000) : new Date(), amountCents: invoice.amount_paid, refundedCents: refunded, currency: invoice.currency, plan: plan.id }).onConflictDoUpdate({ target: platformRevenue.invoiceKeyHash, set: { refundedCents: sql`greatest(${platformRevenue.refundedCents}, ${refunded})` } });
  return end;
}

export async function cancelProviderSubscription(subscriptionId: string) {
  const stripe = stripeTest();
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  if (subscription.livemode) throw new ApiError(409, "Live provider subscriptions are not supported.");
  if (!["canceled", "incomplete_expired"].includes(subscription.status)) await stripe.subscriptions.cancel(subscriptionId);
}

/** Signature checked by caller. Re-fetch authoritative state under the workspace lock. Event arrival order is not a clock. */
export async function reconcileBilling(stripe: Stripe, event: Stripe.Event) {
  if (event.livemode) throw new ApiError(400, "Wrong provider mode.");
  if (
    ![
      "invoice.paid",
      "invoice.payment_failed",
      "customer.subscription.updated",
      "customer.subscription.deleted",
      "charge.refunded",
      "charge.dispute.created",
    ].includes(event.type)
  )
    return;
  const object = event.data.object as {
    customer?: string;
    charge?: string;
    invoice?: string | { id?: string } | null;
    id: string;
    amount_refunded?: number;
  };
  let customer = object.customer;
  if (!customer && event.type === "charge.dispute.created" && object.charge)
    customer = (await stripe.charges.retrieve(object.charge))
      .customer as string;
  if (typeof customer !== "string") return;
  const customerId = customer;
  await db.transaction(async (tx) => {
    const [tenant] = await tx
      .select()
      .from(tenants)
      .where(eq(tenants.stripeCustomerId, customerId))
      .for("update");
    if (!tenant) {
      const invoiceId = typeof object.invoice === "string" ? object.invoice : object.invoice?.id;
      if (event.type === "charge.refunded" && invoiceId) {
        const inserted = await tx.insert(gatewayEvents).values({ eventId: event.id, kind: event.type }).onConflictDoNothing().returning();
        if (inserted.length) await tx.update(platformRevenue).set({ refundedCents: sql`least(${platformRevenue.amountCents}, greatest(${platformRevenue.refundedCents}, ${object.amount_refunded || 0}))` }).where(eq(platformRevenue.invoiceKeyHash, sha256(invoiceId)));
      }
      return;
    }
    // Customer mapping is resolved server-side from the signed provider object.
    return await withTenantScope({ tenantId: tenant.id }, async () => {
      const inserted = await tx
        .insert(gatewayEvents)
        .values({ eventId: event.id, kind: event.type })
        .onConflictDoNothing()
        .returning();
      if (!inserted.length) return;
      if (event.type === "charge.refunded") {
        const refunded = await tx.update(subscriptionInvoices).set({ refundedCents: sql`least(${subscriptionInvoices.amountCents}, greatest(${subscriptionInvoices.refundedCents}, ${object.amount_refunded || 0}))` }).where(and(eq(subscriptionInvoices.tenantId, tenant.id), eq(subscriptionInvoices.chargeId, object.id))).returning({ invoiceId: subscriptionInvoices.invoiceId });
        for (const invoice of refunded) await tx.update(platformRevenue).set({ refundedCents: sql`least(${platformRevenue.amountCents}, greatest(${platformRevenue.refundedCents}, ${object.amount_refunded || 0}))` }).where(eq(platformRevenue.invoiceKeyHash, sha256(invoice.invoiceId)));
      }
      // Persist historical invoices even when the paid event was delivered after the next renewal.
      if (event.type === "invoice.paid") {
        const inv = await stripe.invoices.retrieve(object.id, {
          expand: ["charge"],
        });
        const p = paidPlan(inv, customerId, String(inv.subscription));
        if (p) await recordPaidInvoice(tx, tenant.id, inv, p);
      }
      const list = await stripe.subscriptions.list({
        customer: customerId,
        status: "all",
        limit: 100,
        expand: ["data.latest_invoice.charge"],
      });
      const current = list.data.filter(
        (s) => !["canceled", "incomplete_expired"].includes(s.status),
      );
      let plan = DEFAULT_PLANS[0];
      let paidThrough: Date | null = null;
      let status = current.length ? "payment_pending" : "canceled";
      let providerStatus = current.length ? "payment_pending" : "canceled";
      let subscriptionId = tenant.stripeSubscriptionId;
      let trialEndsAt: Date | null = null;
      let startedAt: Date | null = tenant.subscriptionStartedAt;
      let checkoutCountry: string | null = null;
      if (current.length === 1 && !list.has_more) {
        const sub = current[0];
        subscriptionId = sub.id;
        providerStatus = sub.status;
        if (typeof sub.metadata?.country === "string" && /^[A-Z]{2}$/.test(sub.metadata.country))
          checkoutCountry = sub.metadata.country;
        const inv = sub.latest_invoice;
        const price = sub.items?.data?.[0]?.price;
        const pricePlan = ALL_DEFAULT_PLANS.find((p) => priceId(p.id) === price?.id || (price?.metadata?.opspilot_managed === "1" && price.metadata.opspilot_plan === p.id));
        if (pricePlan) plan = pricePlan;
        if (sub.start_date) startedAt = new Date(sub.start_date * 1000);
        if (!sub.livemode && sub.status === "active" && inv && typeof inv !== "string") {
          const paid = paidPlan(inv, customerId, sub.id);
          if (paid) {
            const end = await recordPaidInvoice(tx, tenant.id, inv, paid);
            if (end > new Date()) { plan = paid; paidThrough = end; status = sub.cancel_at_period_end ? "canceling" : "active"; }
          }
        } else if (sub.status === "past_due") status = "past_due";
        else if (sub.status === "trialing" && sub.trial_end && !sub.livemode) {
          trialEndsAt = new Date(sub.trial_end * 1000);
          paidThrough = trialEndsAt;
          status = "trialing";
        }
      }
      const providerPlan = plan.id === "community" && tenant.providerPlan ? tenant.providerPlan : plan.id;
      const patch: Partial<typeof tenants.$inferInsert> = { providerPlan, providerStatus, providerPaidThrough: paidThrough, stripeSubscriptionId: subscriptionId };
      if (!tenant.manualOverride) {
        const effectiveStatus = status === "active" || status === "canceling" ? "active" : status === "past_due" ? "past_due" : status === "trialing" ? "trial" : status === "canceled" ? "cancelled" : tenant.plan !== "community" ? "expired" : "free";
        Object.assign(patch, { plan: plan.id, paidThrough, trialEndsAt, aiTokenLimit: plan.aiTokenLimit, billingStatus: status, subscriptionStatus: effectiveStatus, subscriptionSource: "provider", subscriptionStartedAt: startedAt, renewalMode: status === "active" ? "auto" : "none", planEntitlements: planSnapshot(plan) });
        if (plan.id !== "community" && paidThrough) {
          // Lock the agreed terms: provider checkout is USD-only, so the exact
          // transaction amount is the USD base price for the purchased plan.
          const settings = await getPlatformSettings(tx);
          Object.assign(patch, {
            billingCurrency: "USD",
            billingCountry: checkoutCountry ?? tenant.billingCountry,
            agreedPriceMinor: plan.usdCents,
            exchangeRateUsed: null,
            exchangeRateAt: null,
            pricingVersion: settings.pricingVersion,
          });
        }
      }
      await tx.update(tenants).set(patch).where(eq(tenants.id, tenant.id));
      if (tenant.plan !== plan.id || tenant.billingStatus !== status || tenant.providerStatus !== providerStatus) {
        await tx.insert(billingEvents).values({
          tenantId: tenant.id,
          previousPlan: tenant.plan,
          newPlan: plan.id,
          actorName: "Stripe test mode",
          description: `Test subscription: ${plan.name} (${status})`,
        });
        const owners = await tx
          .select({ id: users.id, email: users.email })
          .from(workspaceMembers)
          .innerJoin(users, eq(users.id, workspaceMembers.userId))
          .where(
            and(
              eq(workspaceMembers.tenantId, tenant.id),
              eq(workspaceMembers.role, "owner"),
              eq(workspaceMembers.status, "active"),
              eq(users.accountStatus, "active"),
            ),
          );
        for (const owner of owners)
          await enqueueMail(
            tx,
            "billing",
            owner.email,
            "Your test subscription status changed. Sign in and review Billing.",
            new Date(Date.now() + 86400_000),
            { userId: owner.id, tenantId: tenant.id },
          );
      }
    });
  });
}
