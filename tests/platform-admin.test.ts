import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import Stripe from "stripe";
import { db, pool } from "../src/db";
import { withTenantScope } from "../src/db/tenant-context";
import { mailJobs, platformAdmins, platformAuditLogs, platformPlans, platformRevenue, subscriptionInvoices, tenants, users } from "../src/db/schema";
import { reconcileBilling } from "../src/lib/billing";
import { effectivePlan } from "../src/lib/plans";
import { sha256 } from "../src/lib/security";
import { assertPrivateFixture } from "./fixture-mail";
import { makeClient, type TestClient } from "./http-client";

const base = process.env.TEST_BASE_URL || "http://127.0.0.1:3000";
const tag = randomUUID();
const ownerEmail = `platform-owner-${tag}@example.test`;
const ownerPassword = `Platform9-${randomUUID()}`;
const adminEmail = `platform-admin-${tag}@example.test`;
const adminPassword = `Admin9-${randomUUID()}`;
const ordinaryA = makeClient(base), ordinaryB = makeClient(base), ordinaryC = makeClient(base), ordinaryD = makeClient(base);
let tenantA = 0, tenantB = 0, tenantC = 0;
let ownerId = 0;
let bravoEmail = "";
const passwords = new Map<string, string>();

function platformClient() {
  let cookie = "", csrf = "";
  return {
    get cookie() { return cookie; }, get csrf() { return csrf; },
    async request<T = Record<string, unknown>>(path: string, init: RequestInit & { skipCsrf?: boolean } = {}) {
      const headers = new Headers(init.headers || {});
      if (init.body && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
      if (cookie) headers.set("Cookie", cookie);
      if (csrf && !init.skipCsrf) headers.set("x-csrf-token", csrf);
      const res = await fetch(`${base}${path}`, { ...init, headers });
      const set = res.headers.get("set-cookie");
      if (set?.startsWith("opspilot_platform_session=")) cookie = set.split(";")[0];
      const data = await res.json().catch(() => ({})) as T;
      if (data && typeof data === "object" && "csrfToken" in data && typeof data.csrfToken === "string") csrf = data.csrfToken;
      return { status: res.status, data, raw: res };
    },
  };
}
const owner = platformClient(), admin = platformClient();
async function register(client: TestClient, name: string, suffix: string) {
  const email = `platform-customer-${suffix}-${tag}@example.test`;
  const password = `Customer9-${randomUUID()}`; passwords.set(suffix, password);
  const res = await client.request<{ tenantId: number; user: { id: number } }>("/api/auth/register", { method: "POST", headers: { "X-Real-IP": `198.51.100.${({ a: 41, b: 42, c: 43, d: 46 } as Record<string, number>)[suffix] ?? 47}` }, body: JSON.stringify({ fullName: `${name} Owner`, email, password, workspaceName: name, currency: "USD", jurisdiction: "US" }) });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return { id: res.data.tenantId, email };
}
const reason = "Platform integration fixture authorization";

before(async () => {
  assertPrivateFixture();
  const env = { ...process.env, PLATFORM_OWNER_EMAIL: ownerEmail, PLATFORM_OWNER_PASSWORD: ownerPassword, PLATFORM_OWNER_NAME: "Platform Fixture Owner" };
  execFileSync(process.execPath, ["--import", "tsx", "scripts/bootstrap-platform-owner.ts"], { env, stdio: "pipe" });
  execFileSync(process.execPath, ["--import", "tsx", "scripts/bootstrap-platform-owner.ts"], { env, stdio: "pipe" });
  const login = await owner.request<{ admin: { id: number }; csrfToken: string }>("/api/platform/auth", { method: "POST", body: JSON.stringify({ email: ownerEmail, password: ownerPassword }) });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  ownerId = login.data.admin.id;
  assert.match(login.raw.headers.get("set-cookie") || "", /HttpOnly/i);
  assert.match(login.raw.headers.get("set-cookie") || "", /SameSite=lax/i);
  tenantA = (await register(ordinaryA, `Platform Alpha ${tag}`, "a")).id;
  const bravo = await register(ordinaryB, `Platform Bravo ${tag}`, "b");
  tenantB = bravo.id;
  bravoEmail = bravo.email;
});

after(async () => { await pool.end(); });

test("Platform auth: environment bootstrap, separate cookie, CSRF and workspace-owner denial", async () => {
  const [row] = await db.select().from(platformAdmins).where(eq(platformAdmins.email, ownerEmail));
  assert.equal(row.role, "owner"); assert.equal(row.id, ownerId);
  assert.equal((await owner.request("/api/platform/auth")).status, 200);
  assert.equal((await platformClient().request("/api/platform/overview")).status, 401);
  assert.equal((await platformClient().request("/api/platform/auth", { method: "POST", body: JSON.stringify({ email: ownerEmail, password: "wrong" }) })).status, 401);
  const ordinary = await ordinaryA.request("/api/platform/accounts"); assert.equal(ordinary.status, 401);
  assert.equal((await owner.request("/api/platform/settings", { method: "PATCH", skipCsrf: true, body: JSON.stringify({ reason, registrationEnabled: true }) })).status, 403);
  assert.equal((await owner.request("/api/platform/settings", { method: "PATCH", headers: { Origin: "https://evil.example" }, body: JSON.stringify({ reason, registrationEnabled: true }) })).status, 403);
  await assert.rejects(() => pool.query("select public.opspilot_platform_data($1,'usage')", ["0".repeat(64)]), (e: { code?: string; cause?: { code?: string } }) => (e.cause?.code || e.code) === "42501");
  const hash = sha256(owner.cookie.split("=")[1]);
  const global = await pool.query("select public.opspilot_platform_data($1,'usage') as data", [hash]);
  assert.ok(Number(global.rows[0].data.seats) >= 2);
  const scoped = await pool.query("select public.opspilot_platform_data($1,'usage',$2) as data", [hash, tenantA]);
  assert.equal(Number(scoped.rows[0].data.seats), 1);
});

test("Only a platform owner can explicitly authorize another administrator", async () => {
  const created = await owner.request<{ id: number }>("/api/platform/admins", { method: "POST", body: JSON.stringify({ email: adminEmail, fullName: "Platform Fixture Admin", password: adminPassword, reason }) });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const login = await admin.request("/api/platform/auth", { method: "POST", body: JSON.stringify({ email: adminEmail, password: adminPassword }) }); assert.equal(login.status, 200);
  assert.equal((await admin.request("/api/platform/accounts")).status, 200);
  assert.equal((await admin.request("/api/platform/admins", { method: "POST", body: JSON.stringify({ email: `denied-${tag}@example.test`, fullName: "Denied", password: adminPassword, reason }) })).status, 403);
  assert.equal((await ordinaryA.request(`/api/platform/accounts/${tenantB}`)).status, 401);
});

test("Overview, payments, usage and technical APIs use real database aggregates", async () => {
  const overview = await owner.request<{ total: number; mrrCents: number; revenueCents: number; distribution: unknown[] }>("/api/platform/overview");
  assert.equal(overview.status, 200, JSON.stringify(overview.data)); assert.ok(overview.data.total >= 2); assert.ok(Array.isArray(overview.data.distribution)); assert.equal(typeof overview.data.mrrCents, "number");
  assert.equal((await owner.request("/api/platform/payments")).status, 200);
  assert.equal((await owner.request("/api/platform/usage")).status, 200);
  assert.equal((await owner.request("/api/platform/audit")).status, 200);
  assert.equal((await owner.request("/api/platform/technical")).status, 200);
});

test("Global listing: database filters, search, sort and pagination", async () => {
  const list = await owner.request<{ items: Array<{ id: number; name: string }>; pagination: { total: number; page: number } }>(`/api/platform/accounts?q=${encodeURIComponent(`Platform Alpha ${tag}`)}&page=1&pageSize=1&sort=name&direction=asc`);
  assert.equal(list.status, 200); assert.equal(list.data.pagination.total, 1); assert.equal(list.data.items[0].id, tenantA);
  const byId = await owner.request<{ items: Array<{ id: number }> }>(`/api/platform/accounts?q=${tenantB}`); assert.equal(byId.data.items[0].id, tenantB);
  const byStatus = await owner.request<{ items: Array<{ id: number }> }>(`/api/platform/accounts?status=free&q=${encodeURIComponent(tag)}`); assert.equal(byStatus.data.items.length, 2);
  assert.equal((await owner.request("/api/platform/accounts?page=0")).status, 400);
  assert.equal((await owner.request("/api/platform/accounts?sort=unsafe")).status, 400);
});

test("Account edits update business and primary owner without exposing secrets", async () => {
  const res = await owner.request(`/api/platform/accounts/${tenantA}`, { method: "PATCH", body: JSON.stringify({ reason, industry: "Platform fixture industry", address: "Synthetic address", ownerName: "Platform Updated Owner" }) });
  assert.equal(res.status, 200, JSON.stringify(res.data));
  const detail = await owner.request<{ account: { industry: string; address: string; ownerName: string; ownerEmail: string; passwordHash?: string }; audit: Array<{ action: string }> }>(`/api/platform/accounts/${tenantA}`);
  assert.equal(detail.data.account.industry, "Platform fixture industry"); assert.equal(detail.data.account.address, "Synthetic address"); assert.equal(detail.data.account.ownerName, "Platform Updated Owner"); assert.equal(detail.data.account.passwordHash, undefined);
  assert.ok(detail.data.audit.some((a) => a.action === "account.updated"));
});

test("Manual upgrades, downgrades, complimentary access and expiry are immediately consistent", async () => {
  const set = (body: Record<string, unknown>) => owner.request<{ account: Record<string, unknown> }>(`/api/platform/accounts/${tenantA}/subscription`, { method: "POST", body: JSON.stringify({ action: "set", reason, ...body }) });
  assert.equal((await set({ plan: "pro", status: "active", durationDays: 30 })).status, 200);
  const customer = await ordinaryA.request<{ tenant: { plan: string; aiTokenLimit: number } }>("/api/auth/me"); assert.equal(customer.data.tenant.plan, "pro"); assert.equal(customer.data.tenant.aiTokenLimit, 500000);
  const billing = await ordinaryA.request<{ currentPlan: string; manualOverride: boolean; invoices: unknown[] }>("/api/billing"); assert.equal(billing.data.currentPlan, "pro"); assert.equal(billing.data.manualOverride, true); assert.equal(billing.data.invoices.length, 0);
  assert.equal((await set({ plan: "starter", status: "active", durationDays: 30 })).status, 200);
  assert.equal((await ordinaryA.request<{ tenant: { plan: string } }>("/api/auth/me")).data.tenant.plan, "starter");
  assert.equal((await set({ plan: "pro", status: "complimentary", expiresAt: null, priceOverrideCents: 0 })).status, 200);
  assert.equal((await ordinaryA.request<{ tenant: { plan: string } }>("/api/auth/me")).data.tenant.plan, "pro");
  const detail = await owner.request<{ payments: { items: unknown[] } }>(`/api/platform/accounts/${tenantA}`); assert.equal(detail.data.payments.items.length, 0);
  const pastStart = new Date(Date.now() - 5 * 86400_000).toISOString(), pastEnd = new Date(Date.now() - 86400_000).toISOString();
  assert.equal((await set({ plan: "pro", status: "complimentary", startedAt: pastStart, expiresAt: pastEnd })).status, 200);
  assert.equal((await ordinaryA.request<{ tenant: { plan: string; subscriptionStatus: string } }>("/api/auth/me")).data.tenant.plan, "community");
  assert.equal((await owner.request<{ account: { subscriptionStatus: string } }>(`/api/platform/accounts/${tenantA}`)).data.account.subscriptionStatus, "expired");
  assert.equal((await owner.request(`/api/platform/accounts/${tenantA}/subscription`, { method: "POST", body: JSON.stringify({ action: "extend", reason, durationDays: 30 }) })).status, 200);
  assert.equal((await ordinaryA.request<{ tenant: { plan: string } }>("/api/auth/me")).data.tenant.plan, "pro");
  assert.equal((await set({ plan: "community", status: "free" })).status, 200);
  assert.equal((await ordinaryA.request<{ tenant: { plan: string } }>("/api/auth/me")).data.tenant.plan, "community");
});

test("Stripe events preserve manual overrides and verified payments remain separate", async () => {
  await owner.request(`/api/platform/accounts/${tenantA}/subscription`, { method: "POST", body: JSON.stringify({ action: "set", reason, plan: "pro", status: "complimentary", expiresAt: null }) });
  const customer = `cus_platform_${tag}`, sub = `sub_platform_${tag}`, price = `price_platform_${tag}`, invoiceId = `in_platform_${tag}`, chargeId = `ch_platform_${tag}`;
  process.env.STRIPE_PRICE_PRO = price;
  await db.update(tenants).set({ stripeCustomerId: customer }).where(eq(tenants.id, tenantA));
  const inv = { id: invoiceId, subscription: sub, customer, status: "paid", paid_out_of_band: false, currency: "usd", amount_paid: 5900, livemode: false, created: Math.floor(Date.now()/1000), lines: { has_more: false, data: [{ type: "subscription", quantity: 1, proration: false, price: { id: price, unit_amount: 5900, currency: "usd", recurring: { interval: "month", interval_count: 1 } }, period: { end: Math.floor(Date.now()/1000)+2592000 } }] }, charge: { id: chargeId, invoice: invoiceId, customer, status: "succeeded", captured: true, amount_captured: 5900, amount_refunded: 0, currency: "usd", livemode: false, disputed: false } };
  const stripe = { invoices: { retrieve: async () => inv }, subscriptions: { list: async () => ({ has_more: false, data: [{ id: sub, livemode: false, status: "active", latest_invoice: inv, cancel_at_period_end: false, items: { data: [{ price: inv.lines.data[0].price }] } }] }) } } as unknown as Stripe;
  const event = { id: `evt_platform_${tag}`, type: "invoice.paid", livemode: false, data: { object: { id: invoiceId, customer } } } as Stripe.Event;
  await reconcileBilling(stripe, event); await reconcileBilling(stripe, event);
  const [state] = await db.select().from(tenants).where(eq(tenants.id, tenantA));
  assert.equal(state.manualOverride, true); assert.equal(state.subscriptionStatus, "complimentary"); assert.equal(state.paidThrough, null); assert.equal(state.providerStatus, "active"); assert.equal(effectivePlan(state).id, "pro");
  const detail = await owner.request<{ payments: { items: Array<{ invoiceId: string }> } }>(`/api/platform/accounts/${tenantA}`); assert.equal(detail.data.payments.items.filter((p) => p.invoiceId === invoiceId).length, 1);
  const ledger = await db.select().from(platformRevenue); assert.equal(ledger.filter((r) => r.amountCents === 5900).length >= 1, true);
  const refund = { id: `evt_platform_refund_${tag}`, type: "charge.refunded", livemode: false, data: { object: { id: chargeId, customer, amount_refunded: 7000 } } } as Stripe.Event;
  await reconcileBilling(stripe, refund);
  const [invoice] = await withTenantScope({ tenantId: tenantA }, () => db.select().from(subscriptionInvoices).where(eq(subscriptionInvoices.invoiceId, invoiceId))); assert.equal(invoice.refundedCents, 5900);
  const [revenue] = await db.select().from(platformRevenue).where(eq(platformRevenue.invoiceKeyHash, sha256(invoiceId))); assert.equal(revenue.refundedCents, 5900);
  const deletion = await owner.request(`/api/platform/accounts/${tenantA}/action`, { method: "POST", body: JSON.stringify({ action: "delete", reason, confirmation: `DELETE ${state.slug}` }) }); assert.equal(deletion.status, 409);
});

test("Suspension revokes sessions and reactivation restores access", async () => {
  const suspend = await owner.request(`/api/platform/accounts/${tenantB}/action`, { method: "POST", body: JSON.stringify({ action: "suspend", reason }) }); assert.equal(suspend.status, 200, JSON.stringify(suspend.data));
  assert.equal((await ordinaryB.request("/api/auth/me")).status, 401);
  assert.equal((await owner.request<{ account: { subscriptionStatus: string } }>(`/api/platform/accounts/${tenantB}`)).data.account.subscriptionStatus, "suspended");
  const reactivate = await owner.request(`/api/platform/accounts/${tenantB}/action`, { method: "POST", body: JSON.stringify({ action: "reactivate", reason }) }); assert.equal(reactivate.status, 200);
  const login = await ordinaryB.request("/api/auth/login", { method: "POST", headers: { "X-Real-IP": "198.51.100.44" }, body: JSON.stringify({ email: `platform-customer-b-${tag}@example.test`, password: passwords.get("b") }) }); assert.equal(login.status, 200, JSON.stringify(login.data));
});

test("Settings are audited, registration/announcement work, and existing entitlement snapshots are retained", async () => {
  await owner.request(`/api/platform/accounts/${tenantB}/subscription`, { method: "POST", body: JSON.stringify({ action: "set", reason, plan: "pro", status: "active", durationDays: 30 }) });
  const [baseline] = await db.select().from(platformPlans).where(eq(platformPlans.id, "pro"));
  try {
    assert.equal((await owner.request("/api/platform/settings/plans/pro", { method: "PATCH", body: JSON.stringify({ reason, maxUsers: baseline.maxUsers + 1 }) })).status, 200);
    const [existing] = await db.select().from(tenants).where(eq(tenants.id, tenantB)); assert.equal(effectivePlan(existing).maxUsers, baseline.maxUsers);
    await owner.request(`/api/platform/accounts/${tenantB}/subscription`, { method: "POST", body: JSON.stringify({ action: "set", reason, plan: "pro", status: "active", durationDays: 30 }) });
    const [updated] = await db.select().from(tenants).where(eq(tenants.id, tenantB)); assert.equal(effectivePlan(updated).maxUsers, baseline.maxUsers + 1);
    const restrictedModules = baseline.enabledModules.filter((m) => m !== "crm");
    assert.equal((await owner.request("/api/platform/settings/plans/pro", { method: "PATCH", body: JSON.stringify({ reason, enabledModules: restrictedModules }) })).status, 200);
    await owner.request(`/api/platform/accounts/${tenantB}/subscription`, { method: "POST", body: JSON.stringify({ action: "set", reason, plan: "pro", status: "active", durationDays: 30 }) });
    assert.equal((await ordinaryB.request("/api/crm/customers")).status, 403);
    const modules = await ordinaryB.request<{ tenant: { enabledModules: string[] } }>("/api/auth/me"); assert.equal(modules.data.tenant.enabledModules.includes("crm"), false);
    await owner.request("/api/platform/settings/plans/pro", { method: "PATCH", body: JSON.stringify({ reason, enabledModules: baseline.enabledModules }) });
    await owner.request(`/api/platform/accounts/${tenantB}/subscription`, { method: "POST", body: JSON.stringify({ action: "set", reason, plan: "pro", status: "active", durationDays: 30 }) });
    assert.equal((await owner.request("/api/platform/settings", { method: "PATCH", body: JSON.stringify({ reason, registrationEnabled: false, announcementEnabled: true, announcement: "Fixture announcement" }) })).status, 200);
    const publicSettings = await fetch(`${base}/api/public/platform`).then((r) => r.json()); assert.equal(publicSettings.registrationEnabled, false); assert.equal(publicSettings.announcement, "Fixture announcement");
    const blocked = await ordinaryC.request("/api/auth/register", { method: "POST", headers: { "X-Real-IP": "198.51.100.45" }, body: JSON.stringify({ fullName: "Blocked", email: `blocked-${tag}@example.test`, password: `Customer9-${randomUUID()}`, workspaceName: "Blocked" }) }); assert.equal(blocked.status, 403);
    assert.equal((await owner.request("/api/platform/settings", { method: "PATCH", body: JSON.stringify({ reason, registrationEnabled: true, maintenanceMode: true }) })).status, 200);
    assert.equal((await ordinaryA.request("/api/dashboard")).status, 503);
    assert.equal((await ordinaryA.request("/api/auth/me")).status, 200);
    assert.equal((await owner.request("/api/platform/overview")).status, 200);
  } finally {
    await owner.request("/api/platform/settings/plans/pro", { method: "PATCH", body: JSON.stringify({ reason, maxUsers: baseline.maxUsers, enabledModules: baseline.enabledModules }) });
    await owner.request("/api/platform/settings", { method: "PATCH", body: JSON.stringify({ reason, registrationEnabled: true, maintenanceMode: false, announcementEnabled: false, announcement: "" }) });
  }
});

test("A paid registration default grants a bounded trial without a payment", async () => {
  const current = await owner.request<{ settings: { defaultPlan: string; trialDays: number } }>("/api/platform/settings");
  assert.equal((await owner.request("/api/platform/settings", { method: "PATCH", body: JSON.stringify({ reason, defaultPlan: "starter", trialDays: 0 }) })).status, 400);
  try {
    assert.equal((await owner.request("/api/platform/settings", { method: "PATCH", body: JSON.stringify({ reason, defaultPlan: "starter", trialDays: 3 }) })).status, 200);
    const trial = await register(ordinaryD, `Platform Trial ${tag}`, "d");
    const detail = await owner.request<{ account: { plan: string; subscriptionStatus: string; subscriptionDurationDays: number; paidThrough: string }; payments: { items: unknown[] } }>(`/api/platform/accounts/${trial.id}`);
    assert.equal(detail.data.account.plan, "starter"); assert.equal(detail.data.account.subscriptionStatus, "trial"); assert.equal(detail.data.account.subscriptionDurationDays, 3); assert.ok(detail.data.account.paidThrough); assert.equal(detail.data.payments.items.length, 0);
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, trial.id));
    assert.equal((await owner.request(`/api/platform/accounts/${trial.id}/action`, { method: "POST", body: JSON.stringify({ action: "delete", reason, confirmation: `DELETE ${tenant.slug}` }) })).status, 200);
  } finally {
    await owner.request("/api/platform/settings", { method: "PATCH", body: JSON.stringify({ reason, defaultPlan: current.data.settings.defaultPlan, trialDays: current.data.settings.trialDays }) });
  }
});

test("Audit records are immutable and permanent deletion requires exact confirmation", async () => {
  tenantC = (await register(ordinaryC, `Platform Delete ${tag}`, "c")).id;
  const mismatch = await owner.request(`/api/platform/accounts/${tenantC}/action`, { method: "POST", body: JSON.stringify({ action: "delete", reason, confirmation: "wrong" }) }); assert.equal(mismatch.status, 400);
  const [tenant] = await db.select().from(tenants).where(eq(tenants.id, tenantC));
  await db.update(tenants).set({ legalHold: true }).where(eq(tenants.id, tenantC));
  const held = await owner.request(`/api/platform/accounts/${tenantC}/action`, { method: "POST", body: JSON.stringify({ action: "delete", reason, confirmation: `DELETE ${tenant.slug}` }) }); assert.equal(held.status, 409);
  await db.update(tenants).set({ legalHold: false }).where(eq(tenants.id, tenantC));
  const deleted = await owner.request(`/api/platform/accounts/${tenantC}/action`, { method: "POST", body: JSON.stringify({ action: "delete", reason, confirmation: `DELETE ${tenant.slug}` }) }); assert.equal(deleted.status, 200, JSON.stringify(deleted.data));
  assert.equal((await owner.request(`/api/platform/accounts/${tenantC}`)).status, 404);
  const logs = await db.select().from(platformAuditLogs).where(eq(platformAuditLogs.tenantId, tenantC)); assert.ok(logs.some((l) => l.action === "account.deleted" && l.reason === reason));
  await assert.rejects(() => pool.query("update platform_audit_logs set reason='changed' where tenant_id=$1", [tenantC]), (e: { code?: string; cause?: { code?: string } }) => ["42501", "P0001"].includes(e.cause?.code || e.code || ""));
  const [identity] = await db.select().from(users).where(eq(users.email, `platform-customer-c-${tag}@example.test`)); assert.equal(identity, undefined);
});

test("Signed refunds can update anonymized revenue after account erasure", async () => {
  const client = makeClient(base); const account = await register(client, `Platform Erased Refund ${tag}`, "e");
  const customer = `cus_erased_${tag}`, subscription = `sub_erased_${tag}`, price = `price_erased_${tag}`, invoiceId = `in_erased_${tag}`, chargeId = `ch_erased_${tag}`;
  const oldPrice = process.env.STRIPE_PRICE_PRO; process.env.STRIPE_PRICE_PRO = price;
  try {
    await db.update(tenants).set({ stripeCustomerId: customer, stripeSubscriptionId: subscription, providerStatus: "canceled", billingStatus: "canceled" }).where(eq(tenants.id, account.id));
    const invoice = { id: invoiceId, subscription, customer, status: "paid", paid_out_of_band: false, currency: "usd", amount_paid: 5900, livemode: false, created: Math.floor(Date.now()/1000), lines: { has_more: false, data: [{ type: "subscription", quantity: 1, proration: false, price: { id: price, unit_amount: 5900, currency: "usd", recurring: { interval: "month", interval_count: 1 } }, period: { end: Math.floor(Date.now()/1000)+2592000 } }] }, charge: { id: chargeId, invoice: invoiceId, customer, status: "succeeded", captured: true, amount_captured: 5900, amount_refunded: 0, currency: "usd", livemode: false, disputed: false } };
    const stripe = { invoices: { retrieve: async () => invoice }, subscriptions: { list: async () => ({ has_more: false, data: [] }) } } as unknown as Stripe;
    await reconcileBilling(stripe, { id: `evt_erased_paid_${tag}`, type: "invoice.paid", livemode: false, data: { object: { id: invoiceId, customer } } } as Stripe.Event);
    const [tenant] = await db.select().from(tenants).where(eq(tenants.id, account.id));
    assert.equal((await owner.request(`/api/platform/accounts/${account.id}/action`, { method: "POST", body: JSON.stringify({ action: "delete", reason, confirmation: `DELETE ${tenant.slug}` }) })).status, 200);
    await reconcileBilling(stripe, { id: `evt_erased_refund_${tag}`, type: "charge.refunded", livemode: false, data: { object: { id: chargeId, customer, invoice: invoiceId, amount_refunded: 2000 } } } as Stripe.Event);
    const [revenue] = await db.select().from(platformRevenue).where(eq(platformRevenue.invoiceKeyHash, sha256(invoiceId))); assert.equal(revenue.refundedCents, 2000);
  } finally { if (oldPrice === undefined) delete process.env.STRIPE_PRICE_PRO; else process.env.STRIPE_PRICE_PRO = oldPrice; }
});

test("Platform logout revokes only the platform session", async () => {
  assert.equal((await admin.request("/api/platform/auth", { method: "DELETE" })).status, 200);
  assert.equal((await admin.request("/api/platform/auth")).status, 401);
  assert.equal((await owner.request("/api/platform/auth")).status, 200);
});

test("UPI QR payment claims activate a plan only after platform verification", async () => {
  type Billing = {
    currentPlan: string;
    subscriptionStatus: string;
    upi: { upiId: string; qrImage: string; prices: Record<string, number | null> } | null;
    claims: Array<{ id: number; plan: string; amountInr: number; reference: string; status: string; reviewReason: string | null }>;
    history: Array<{ description: string }>;
  };
  const before = await ordinaryB.request<Billing>("/api/billing");
  assert.equal(before.status, 200, JSON.stringify(before.data));
  assert.ok(before.data.upi, "UPI payments must be configured for this suite");
  assert.ok((before.data.upi!.prices.starter ?? 0) > 0, "Starter must have an INR price");
  assert.notEqual(before.data.currentPlan, "starter", "verification must be what moves the plan");

  const reference = `UTR-${tag.replaceAll("-", "").slice(0, 24).toUpperCase()}`;
  const claim = await ordinaryB.request<{ ok: boolean; claim: { amountInr: number; reference: string } }>("/api/billing", { method: "POST", body: JSON.stringify({ action: "upi_claim", plan: "starter", reference, note: "Fixture payment" }) });
  assert.equal(claim.status, 200, JSON.stringify(claim.data));
  assert.equal(claim.data.claim.reference, reference);
  assert.equal(claim.data.claim.amountInr, before.data.upi!.prices.starter);
  assert.equal((await ordinaryB.request("/api/billing", { method: "POST", body: JSON.stringify({ action: "upi_claim", plan: "starter", reference }) })).status, 409, "a reference can only be submitted once");
  assert.equal((await ordinaryB.request("/api/billing", { method: "POST", body: JSON.stringify({ action: "upi_claim", plan: "starter", reference: "ab" }) })).status, 400);

  const pending = await owner.request<{ items: Array<{ id: number; tenantId: number; accountName: string; plan: string; amountInr: number; reference: string; status: string }> }>(`/api/platform/upi-claims?status=pending&q=${reference}`);
  assert.equal(pending.status, 200, JSON.stringify(pending.data));
  const row = pending.data.items.find((c) => c.reference === reference);
  assert.ok(row, "the claim must be visible to the platform administrator");
  assert.equal(row!.tenantId, tenantB);
  assert.equal(row!.status, "pending");
  assert.equal((await owner.request(`/api/platform/upi-claims/${row!.id}`, { method: "PATCH", body: JSON.stringify({ status: "rejected" }) })).status, 400, "rejection requires a reason");

  const verified = await owner.request<{ status: string; plan: string }>(`/api/platform/upi-claims/${row!.id}`, { method: "PATCH", body: JSON.stringify({ status: "verified", reason: "Bank transfer confirmed" }) });
  assert.equal(verified.status, 200, JSON.stringify(verified.data));
  assert.equal(verified.data.status, "verified");
  assert.equal((await owner.request(`/api/platform/upi-claims/${row!.id}`, { method: "PATCH", body: JSON.stringify({ status: "verified" }) })).status, 409, "a claim can only be reviewed once");

  const after = await ordinaryB.request<Billing>("/api/billing");
  assert.equal(after.data.currentPlan, "starter");
  assert.equal(after.data.subscriptionStatus, "active");
  assert.equal(after.data.claims[0]?.status, "verified");
  assert.ok(after.data.history.some((h) => h.description.includes(reference)), "verification must be visible in tenant billing history");
  assert.equal((await ordinaryB.request<{ tenant: { plan: string } }>("/api/auth/me")).data.tenant.plan, "starter");

  const audit = await owner.request<{ items: Array<{ action: string; tenantId: number | null }> }>("/api/platform/audit?q=upi_claim");
  assert.equal(audit.status, 200);
  assert.ok(audit.data.items.some((a) => a.action === "upi_claim.verified" && a.tenantId === tenantB));
});

test("Support and contact messages route to the platform inbox", async () => {
  const marker = `support-${tag}`;

  const bad = await ordinaryB.request("/api/support", { method: "POST", body: JSON.stringify({ name: "B", email: "not-an-email", topic: "payments", message: "short" }) });
  assert.equal(bad.status, 400, JSON.stringify(bad.data));

  const ok = await ordinaryB.request<{ ok: boolean }>("/api/support", { method: "POST", body: JSON.stringify({ name: "Bravo Owner", email: bravoEmail, topic: "payments", message: `${marker} UPI reference NEROOP24X paid but the plan is still not active.` }) });
  assert.equal(ok.status, 200, JSON.stringify(ok.data));
  assert.equal(ok.data.ok, true);

  const inbox = await owner.request<{ items: Array<{ id: number; email: string; status: string }>; pagination: { total: number } }>(`/api/platform/support-tickets?q=${marker}`);
  assert.equal(inbox.status, 200, JSON.stringify(inbox.data));
  const ticket = inbox.data.items.find((t) => t.email === bravoEmail);
  assert.ok(ticket, JSON.stringify(inbox.data));

  assert.equal((await owner.request(`/api/platform/support-tickets/${ticket.id}`, { method: "PATCH", body: JSON.stringify({ status: "responded" }) })).status, 400, "a response requires a note");

  const queuedBefore = (await db.select().from(mailJobs).where(eq(mailJobs.recipientHash, sha256(bravoEmail)))).length;
  const respond = await owner.request<{ status: string; notified: boolean }>(`/api/platform/support-tickets/${ticket.id}`, { method: "PATCH", body: JSON.stringify({ status: "responded", responseNote: "We confirmed your UPI transfer; the plan is active for one period." }) });
  assert.equal(respond.status, 200, JSON.stringify(respond.data));
  assert.equal(respond.data.status, "responded");
  assert.equal(respond.data.notified, true, "active workspace senders are notified by email");
  const queuedAfter = (await db.select().from(mailJobs).where(eq(mailJobs.recipientHash, sha256(bravoEmail)))).length;
  assert.ok(queuedAfter > queuedBefore, "responding must queue a notification to the sender");

  assert.equal((await platformClient().request("/api/platform/support-tickets")).status, 401, "the inbox requires a platform session");
  assert.equal((await ordinaryA.request("/api/platform/support-tickets")).status, 401, "workspace owners cannot read the platform inbox");

  const closed = await owner.request<{ status: string }>(`/api/platform/support-tickets/${ticket.id}`, { method: "PATCH", body: JSON.stringify({ status: "closed" }) });
  assert.equal(closed.status, 200, JSON.stringify(closed.data));
  assert.equal(closed.data.status, "closed");

  const reopen = await owner.request<{ status: string }>(`/api/platform/support-tickets/${ticket.id}`, { method: "PATCH", body: JSON.stringify({ status: "open" }) });
  assert.equal(reopen.status, 200, JSON.stringify(reopen.data));
  assert.equal(reopen.data.status, "open");

  const filtered = await owner.request<{ items: Array<{ id: number }> }>(`/api/platform/support-tickets?q=${marker}&status=open`);
  assert.equal(filtered.status, 200);
  assert.ok(filtered.data.items.some((t) => t.id === ticket.id), "status filter must return the reopened ticket");

  const supportAudit = await owner.request<{ items: Array<{ action: string }> }>(`/api/platform/audit?q=support.`);
  assert.equal(supportAudit.status, 200);
  assert.ok(supportAudit.data.items.some((a) => a.action === "support.responded"), "support transitions must be audited");
});
