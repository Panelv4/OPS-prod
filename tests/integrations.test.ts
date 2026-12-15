import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createHmac, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "../src/db";
import {
  customers,
  invoiceItems,
  invoices,
  integrationEvents,
  integrationObjects,
  integrations,
  products,
  stockMovements,
  transactions,
} from "../src/db/schema";
import { withTenantScope, withoutTenantScope } from "../src/db/tenant-context";
import { decryptSecret, sha256 } from "../src/lib/security";
import { decimalMinor } from "../src/lib/integrations/model";
import { normalizeProvider } from "../src/lib/integrations/providers";
import {
  fetchProviderPage,
  isPrivateAddress,
  integrationCronAuthorized,
  integrationCronConfigured,
  refreshAccessToken,
  signatureMatches,
  validateBaseUrl,
} from "../src/lib/integrations/security";
import {
  advanceIntegrationRun,
  enqueueEvent,
  eventCounts,
  getIntegration,
  processIntegrationEvent,
  queueSync,
  runIntegrationWorker,
} from "../src/lib/integrations/service";
import { DEFAULT_ROLE_PERMISSIONS } from "../src/lib/permissions";
import { moduleForPath } from "../src/lib/plans";
import { routeTemplate } from "../src/lib/observability";
import { assertPrivateFixture } from "./fixture-mail";
import { makeClient, type TestClient } from "./http-client";

const base = process.env.TEST_BASE_URL || "http://127.0.0.1:3000";
const tag = randomUUID();
const owner = makeClient(base),
  other = makeClient(base);
let integrationId = 0,
  csvId = 0,
  webhookPath = "",
  secret = "",
  fan = 0,
  bulb = 0,
  orderId = 0;
const email = `integration-${tag}@example.test`;
const otherEmail = `integration-other-${tag}@example.test`;
async function register(
  client: TestClient,
  address: string,
  name: string,
  ip: string,
) {
  const res = await client.request<{ tenantId: number }>("/api/auth/register", {
    method: "POST",
    headers: { "X-Real-IP": ip },
    body: JSON.stringify({
      fullName: name,
      email: address,
      password: `Integration9-${randomUUID()}`,
      workspaceName: `${name} ${tag}`,
      currency: "INR",
      jurisdiction: "IN",
    }),
  });
  assert.equal(res.status, 201, JSON.stringify(res.data));
  return res.data.tenantId;
}
async function inTenant<T>(fn: () => Promise<T>) {
  return withTenantScope({ tenantId: owner.tenantId }, fn);
}
async function send(
  body: unknown,
  options: { id?: string; topic?: string; secret?: string; raw?: string } = {},
) {
  const raw = options.raw ?? JSON.stringify(body);
  const sig = createHmac("sha256", options.secret ?? secret)
    .update(raw)
    .digest("hex");
  return fetch(`${base}${webhookPath}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-OpsPilot-Event-Type": options.topic ?? "order.created",
      "X-OpsPilot-Event-ID": options.id ?? randomUUID(),
      "X-OpsPilot-Signature": `sha256=${sig}`,
    },
    body: raw,
  });
}
async function processEvent(id: number) {
  return inTenant(() => processIntegrationEvent(owner.tenantId, id));
}
function order(id: string, overrides: Record<string, unknown> = {}) {
  return {
    id,
    orderNumber: `#${id}`,
    customer: {
      id: `customer-${tag}`,
      email: `buyer-${tag}@example.test`,
      name: "Sample Buyer",
      company: "Sample Store",
    },
    items: [
      { sku: `FAN-${tag}`, name: "Fan", quantity: 2, unitPriceCents: 10000 },
      { sku: `BULB-${tag}`, name: "Bulb", quantity: 1, unitPriceCents: 5000 },
    ],
    status: "confirmed",
    financialStatus: "paid",
    fulfillmentStatus: "unfulfilled",
    currency: "INR",
    totalCents: 25000,
    updatedAt: "2026-12-12T08:00:00Z",
    ...overrides,
  };
}

before(async () => {
  assertPrivateFixture();
  await register(owner, email, "Integration Owner", "198.51.100.71");
  await register(other, otherEmail, "Integration Other", "198.51.100.72");
});
after(async () => {
  await pool.end();
});

test("Canonical precision, provider normalization and raw signatures", () => {
  assert.equal(decimalMinor("1.05"), 105);
  const cronToken = "fixture-cron-token-12345678901234567890";
  assert.equal(integrationCronConfigured(cronToken), true);
  assert.equal(
    integrationCronAuthorized(
      new Request("https://fixture.example", {
        headers: { Authorization: `Bearer ${cronToken}` },
      }),
      cronToken,
    ),
    true,
  );
  assert.equal(
    integrationCronAuthorized(
      new Request("https://fixture.example", {
        headers: { Authorization: "Bearer wrong" },
      }),
      cronToken,
    ),
    false,
  );
  assert.equal(
    integrationCronAuthorized(new Request("https://fixture.example"), ""),
    false,
  );
  assert.equal(decimalMinor("0.01"), 1);
  assert.throws(() => decimalMinor("1.005"));
  const raw = Buffer.from('{ "a": 1 }');
  const key = "fixture-secret";
  const h = createHmac("sha256", key).update(raw).digest();
  assert.equal(
    signatureMatches(
      "custom",
      key,
      raw,
      new Headers({ "X-OpsPilot-Signature": `sha256=${h.toString("hex")}` }),
    ),
    true,
  );
  assert.equal(
    signatureMatches(
      "shopify",
      key,
      raw,
      new Headers({ "X-Shopify-Hmac-Sha256": h.toString("base64") }),
    ),
    true,
  );
  assert.equal(
    signatureMatches(
      "woocommerce",
      key,
      raw,
      new Headers({ "X-WC-Webhook-Signature": h.toString("base64") }),
    ),
    true,
  );
  assert.equal(
    signatureMatches(
      "custom",
      key,
      Buffer.from('{"a":1}'),
      new Headers({ "X-OpsPilot-Signature": h.toString("hex") }),
    ),
    false,
  );
  const shop = normalizeProvider("shopify", "orders/create", {
    id: 1,
    name: "#1",
    currency: "INR",
    financial_status: "paid",
    fulfillment_status: null,
    total_price: "25.00",
    line_items: [
      {
        id: 2,
        variant_id: 3,
        sku: "FAN",
        title: "Fan",
        quantity: 2,
        price: "10.00",
        total_discount: "0",
        tax_lines: [],
      },
      {
        id: 4,
        variant_id: 5,
        sku: "BULB",
        title: "Bulb",
        quantity: 1,
        price: "5.00",
        total_discount: "0",
        tax_lines: [],
      },
    ],
  });
  assert.equal(shop[0].kind, "order");
  if (shop[0].kind === "order") {
    assert.equal(shop[0].data.totalCents, 2500);
    assert.equal(shop[0].data.items.length, 2);
    assert.equal(shop[0].data.financialStatus, "paid");
  }
  const woo = normalizeProvider("woocommerce", "order.created", {
    id: 2,
    number: "2",
    currency: "INR",
    status: "processing",
    date_paid: "2026-12-12T08:00:00",
    total: "25.00",
    total_tax: "0",
    discount_total: "0",
    shipping_total: "0",
    line_items: [
      {
        id: 3,
        product_id: 4,
        sku: "FAN",
        name: "Fan",
        quantity: 2,
        subtotal: "20.00",
        total: "20.00",
        total_tax: "0",
      },
      {
        id: 5,
        product_id: 6,
        sku: "BULB",
        name: "Bulb",
        quantity: 1,
        subtotal: "5.00",
        total: "5.00",
        total_tax: "0",
      },
    ],
  });
  assert.equal(woo[0].kind, "order");
  if (woo[0].kind === "order") {
    assert.equal(woo[0].data.totalCents, 2500);
    assert.equal(woo[0].data.financialStatus, "paid");
  }
});

test("SSRF defenses, pagination, 429 and token refresh (mock transport only)", async () => {
  assert.throws(() => validateBaseUrl("custom", "http://example.com"));
  assert.throws(() => validateBaseUrl("custom", "https://127.0.0.1"));
  assert.throws(() =>
    validateBaseUrl("shopify", "https://evil.myshopify.com.attacker.test"),
  );
  assert.throws(() =>
    validateBaseUrl("custom", "https://user:pass@example.com"),
  );
  for (const ip of [
    "127.0.0.1",
    "10.1.2.3",
    "169.254.169.254",
    "::1",
    "fc00::1",
    "::ffff:127.0.0.1",
  ])
    assert.equal(isPrivateAddress(ip), true);
  assert.equal(isPrivateAddress("8.8.8.8"), false);
  const lookup = async () => ["93.184.216.34"];
  const page = await fetchProviderPage({
    provider: "shopify",
    baseUrl: "https://fixture.myshopify.com",
    credentials: { accessToken: "fixture" },
    resource: "products",
    page: 1,
    pageSize: 2,
    lookup,
    fetcher: async (url, init) => {
      assert.match(String(url), /admin\/api\/2026-01\/products.json/);
      assert.equal(
        new Headers(init?.headers).get("X-Shopify-Access-Token"),
        "fixture",
      );
      return new Response(JSON.stringify({ products: [{ id: 1 }] }), {
        headers: {
          Link: '<https://fixture.myshopify.com/admin/api/2026-01/products.json?page_info=abc>; rel="next"',
        },
      });
    },
  });
  assert.equal(page.nextCursor, "abc");
  const woo = await fetchProviderPage({
    provider: "woocommerce",
    baseUrl: "https://fixture.example.com",
    credentials: { consumerKey: "ck", consumerSecret: "cs" },
    resource: "orders",
    page: 1,
    pageSize: 2,
    lookup,
    fetcher: async (_url, init) => {
      assert.equal(
        new Headers(init?.headers).get("Authorization"),
        `Basic ${Buffer.from("ck:cs").toString("base64")}`,
      );
      return new Response("[]", { headers: { "X-WP-TotalPages": "3" } });
    },
  });
  assert.equal(woo.nextPage, 2);
  const custom = await fetchProviderPage({
    provider: "custom",
    baseUrl: "https://fixture.example.com",
    credentials: { accessToken: "fixture" },
    resource: "products",
    page: 1,
    pageSize: 2,
    lookup,
    fetcher: async () =>
      new Response("[]", {
        headers: {
          Link: '<https://fixture.example.com/products?cursor=next>; rel="next"',
        },
      }),
  });
  assert.equal(custom.nextCursor, "next");
  await assert.rejects(
    () =>
      fetchProviderPage({
        provider: "custom",
        baseUrl: "https://fixture.example.com",
        credentials: { accessToken: "fixture" },
        resource: "orders",
        page: 1,
        pageSize: 2,
        lookup,
        fetcher: async () =>
          new Response("{}", { status: 429, headers: { "Retry-After": "12" } }),
      }),
    (e: { code?: string; retryAfterSeconds?: number }) =>
      e.code === "provider_rate_limited" && e.retryAfterSeconds === 12,
  );
  const refreshed = await refreshAccessToken(
    {
      accessToken: "old",
      refreshToken: "refresh",
      tokenUrl: "https://fixture.example.com/token",
    },
    {
      lookup,
      fetcher: async () =>
        new Response(JSON.stringify({ access_token: "new", expires_in: 3600 })),
    },
  );
  assert.equal(refreshed.accessToken, "new");
  assert.ok(refreshed.expiresAt);
});

test("Management auth, one-time secret, RLS and tenant isolation", async () => {
  for (const role of ["owner", "administrator"] as const)
    assert.equal(
      DEFAULT_ROLE_PERMISSIONS[role].includes("integrations:manage"),
      true,
    );
  assert.equal(
    DEFAULT_ROLE_PERMISSIONS.manager.includes("integrations:view"),
    true,
  );
  assert.equal(
    DEFAULT_ROLE_PERMISSIONS.manager.includes("integrations:manage"),
    false,
  );
  assert.equal(
    DEFAULT_ROLE_PERMISSIONS.employee.includes("integrations:view"),
    false,
  );
  assert.equal(moduleForPath("/api/integrations"), undefined);
  assert.equal(
    routeTemplate("https://fixture.test/api/integrations/worker"),
    "/api/integrations/worker",
  );
  assert.equal(
    routeTemplate("https://fixture.test/api/integrations/webhooks/opaque"),
    "/api/integrations/webhooks/[token]",
  );
  const cron = await fetch(`${base}/api/integrations/worker`);
  assert.ok([401, 404].includes(cron.status));
  assert.equal(
    (await makeClient(base).request("/api/integrations")).status,
    401,
  );
  const created = await owner.request<{
    integration: {
      id: number;
      webhookPath: string;
      webhookUrl: string;
      hasWebhookSecret: boolean;
    };
    webhookSecret: string;
  }>("/api/integrations", {
    method: "POST",
    body: JSON.stringify({
      provider: "custom",
      name: "Fixture website",
      mode: "webhook",
      config: { stockMode: "orders" },
    }),
  });
  assert.equal(created.status, 201, JSON.stringify(created.data));
  integrationId = created.data.integration.id;
  webhookPath = created.data.integration.webhookPath;
  secret = created.data.webhookSecret;
  assert.match(secret, /^[0-9a-f]{64}$/);
  assert.match(webhookPath, /^\/api\/integrations\/webhooks\/[0-9a-f]{64}$/);
  const list = await owner.request<{
    integrations: unknown[];
    webhookSecret?: string;
  }>("/api/integrations");
  assert.equal(list.status, 200);
  assert.equal(
    (
      await owner.request(
        `/api/integrations/${integrationId}/events?limit=invalid`,
      )
    ).status,
    400,
  );
  assert.equal(list.data.webhookSecret, undefined);
  assert.equal(JSON.stringify(list.data).includes(secret), false);
  assert.equal(
    (await other.request(`/api/integrations/${integrationId}`)).status,
    404,
  );
  assert.equal(
    (await other.request(`/api/integrations/${integrationId}/events`)).status,
    404,
  );
  const row = await inTenant(() =>
    getIntegration(owner.tenantId, integrationId),
  );
  assert.ok(row?.webhookSecretCiphertext);
  assert.notEqual(row!.webhookSecretCiphertext, secret);
  assert.equal(decryptSecret(row!.webhookSecretCiphertext!), secret);
  assert.equal(
    (
      await withoutTenantScope(() =>
        db
          .select()
          .from(integrations)
          .where(eq(integrations.id, integrationId)),
      )
    ).length,
    0,
  );
  assert.equal(
    (
      await withTenantScope({ tenantId: other.tenantId }, () =>
        db
          .select()
          .from(integrations)
          .where(eq(integrations.id, integrationId)),
      )
    ).length,
    0,
  );
  const invalid = await send(order("invalid"), { secret: "wrong" });
  assert.equal(invalid.status, 401);
  assert.equal((await inTenant(() => db.select().from(invoices))).length, 0);
  const bad = await send({ id: "bad", items: [] });
  assert.equal(bad.status, 400);
});

test("Two Fans and one Bulb: native order, stock, CRM, finance and dashboard; replay and stale events", async () => {
  for (const [sku, name, stock] of [
    [`FAN-${tag}`, "Fan", 10],
    [`BULB-${tag}`, "Bulb", 5],
  ] as const) {
    const res = await owner.request<{ product: { id: number } }>(
      "/api/inventory",
      {
        method: "POST",
        body: JSON.stringify({
          sku,
          name,
          sellingPrice: sku.startsWith("FAN") ? 100 : 50,
          stockQuantity: stock,
          reorderLevel: 0,
        }),
      },
    );
    assert.equal(res.status, 201, JSON.stringify(res.data));
    if (sku.startsWith("FAN")) fan = res.data.product.id;
    else bulb = res.data.product.id;
  }
  const raw = JSON.stringify(
    { event: "order.created", data: order("sample") },
    null,
    2,
  );
  const accepted = await send({}, { id: `delivery-${tag}`, raw });
  assert.equal(accepted.status, 202, await accepted.clone().text());
  const data = (await accepted.json()) as { eventIds: number[] };
  const event = await processEvent(data.eventIds[0]);
  assert.equal(event?.status, "processed", JSON.stringify(event));
  const native = await inTenant(() => db.select().from(invoices));
  assert.equal(native.length, 1);
  orderId = native[0].id;
  assert.equal(native[0].totalCents, 25000);
  assert.equal(native[0].paidCents, 25000);
  assert.equal(native[0].status, "paid");
  assert.equal(native[0].fulfillmentStatus, "unfulfilled");
  const items = await inTenant(() =>
    db.select().from(invoiceItems).where(eq(invoiceItems.invoiceId, orderId)),
  );
  assert.deepEqual(
    items
      .map((i) => [i.productId, i.quantity])
      .sort((a, b) => Number(a[0]) - Number(b[0])),
    [
      [fan, 2],
      [bulb, 1],
    ].sort((a, b) => a[0] - b[0]),
  );
  const p = await inTenant(() => db.select().from(products));
  assert.equal(p.find((x) => x.id === fan)?.stockQuantity, 8);
  assert.equal(p.find((x) => x.id === bulb)?.stockQuantity, 4);
  const ledger = await inTenant(() => db.select().from(transactions));
  assert.equal(ledger.length, 1);
  assert.equal(ledger[0].amountCents, 25000);
  assert.equal(ledger[0].direction, "credit");
  const crm = await inTenant(() => db.select().from(customers));
  assert.equal(crm.length, 1);
  assert.equal(crm[0].totalSpentCents, 25000);
  const dashboard = await owner.request<{ kpis: { revenueCents: number } }>(
    "/api/dashboard",
  );
  assert.equal(dashboard.status, 200);
  assert.equal(dashboard.data.kpis.revenueCents, 25000);
  const replay = await send({}, { id: `delivery-${tag}`, raw });
  assert.equal(replay.status, 200);
  const different = await send(order("sample"), {
    id: `other-delivery-${tag}`,
  });
  assert.equal(different.status, 202);
  const d = (await different.json()) as { eventIds: number[] };
  assert.equal((await processEvent(d.eventIds[0]))?.status, "skipped");
  const stale = await send(
    order("sample", {
      updatedAt: "2026-12-11T08:00:00Z",
      fulfillmentStatus: "fulfilled",
    }),
    { id: `stale-${tag}` },
  );
  const s = (await stale.json()) as { eventIds: number[] };
  assert.equal((await processEvent(s.eventIds[0]))?.status, "skipped");
  assert.equal((await inTenant(() => db.select().from(invoices))).length, 1);
  assert.equal(
    (await inTenant(() => db.select().from(transactions))).length,
    1,
  );
  assert.equal(
    (
      await inTenant(() =>
        db
          .select()
          .from(stockMovements)
          .where(eq(stockMovements.movementType, "sale")),
      )
    ).length,
    2,
  );
});

test("Fulfillment and refund updates are idempotent and visible in native sales", async () => {
  const fulfillment = await send(
    {
      orderId: "sample",
      status: "fulfilled",
      updatedAt: "2026-12-12T09:00:00Z",
    },
    { id: `fulfillment-${tag}`, topic: "fulfillment.updated" },
  );
  assert.equal(fulfillment.status, 202);
  const f = (await fulfillment.json()) as { eventIds: number[] };
  assert.equal((await processEvent(f.eventIds[0]))?.status, "processed");
  const staleFulfillment = await send(
    { orderId: "sample", status: "partial", updatedAt: "2026-12-12T08:30:00Z" },
    { id: `stale-fulfillment-${tag}`, topic: "fulfillment.updated" },
  );
  const staleData = (await staleFulfillment.json()) as { eventIds: number[] };
  assert.equal((await processEvent(staleData.eventIds[0]))?.status, "skipped");
  const refund = await send(
    {
      orderId: "sample",
      refund: {
        id: `refund-${tag}`,
        amountCents: 5000,
        status: "succeeded",
        date: "2026-12-12T09:00:00Z",
      },
    },
    { id: `refund-event-${tag}`, topic: "refund.created" },
  );
  assert.equal(refund.status, 202);
  const r = (await refund.json()) as { eventIds: number[] };
  assert.equal((await processEvent(r.eventIds[0]))?.status, "processed");
  const refund2 = await send(
    {
      orderId: "sample",
      refund: { id: `refund-${tag}`, amountCents: 5000, status: "succeeded" },
    },
    { id: `refund-event-2-${tag}`, topic: "refund.created" },
  );
  const r2 = (await refund2.json()) as { eventIds: number[] };
  assert.equal((await processEvent(r2.eventIds[0]))?.status, "skipped");
  const native = (
    await inTenant(() =>
      db.select().from(invoices).where(eq(invoices.id, orderId)),
    )
  )[0];
  assert.equal(native.fulfillmentStatus, "fulfilled");
  assert.equal(native.refundedCents, 5000);
  assert.equal(native.status, "partial");
  const ledger = await inTenant(() => db.select().from(transactions));
  assert.equal(ledger.filter((x) => x.type === "refund").length, 1);
  assert.equal(ledger.filter((x) => x.type === "refund")[0].amountCents, 5000);
  const sales = await owner.request<{
    invoices: { fulfillmentStatus: string }[];
  }>("/api/sales/invoices");
  assert.equal(sales.data.invoices[0].fulfillmentStatus, "fulfilled");
});

test("Failure rolls back; retry recovers; lease expiry is reclaimed", async () => {
  const payload = order("recover", {
    financialStatus: "pending",
    items: [
      { sku: `FAN-${tag}`, name: "Fan", quantity: 99, unitPriceCents: 10000 },
    ],
    totalCents: 990000,
    updatedAt: "2026-12-12T10:00:00Z",
  });
  const response = await send(payload, { id: `recover-${tag}` });
  const data = (await response.json()) as { eventIds: number[] };
  const eventId = data.eventIds[0];
  await inTenant(() =>
    db
      .update(integrationEvents)
      .set({ maxAttempts: 1 })
      .where(eq(integrationEvents.id, eventId)),
  );
  assert.equal((await processEvent(eventId))?.status, "failed");
  assert.equal((await inTenant(() => db.select().from(invoices))).length, 1);
  const stock = await owner.request("/api/inventory", {
    method: "PATCH",
    body: JSON.stringify({
      productId: fan,
      movementType: "in",
      quantity: 100,
      reason: "Integration recovery fixture",
    }),
  });
  assert.equal(stock.status, 200, JSON.stringify(stock.data));
  const retry = await owner.request(
    `/api/integrations/${integrationId}/events`,
    { method: "POST", body: JSON.stringify({ action: "retry", eventId }) },
  );
  assert.equal(retry.status, 202, JSON.stringify(retry.data));
  await inTenant(() =>
    db
      .update(integrationEvents)
      .set({
        status: "processing",
        leaseToken: "fixture-lease",
        leaseExpiresAt: new Date(Date.now() - 1000),
      })
      .where(eq(integrationEvents.id, eventId)),
  );
  assert.equal((await processEvent(eventId))?.status, "processed");
  assert.equal((await inTenant(() => db.select().from(invoices))).length, 2);
});

test("CSV mapping preview is read-only; grouped confirmation reports success and validation failure", async () => {
  const created = await owner.request<{ integration: { id: number } }>(
    "/api/integrations",
    {
      method: "POST",
      body: JSON.stringify({
        provider: "csv",
        name: "CSV fixture",
        mode: "csv",
        config: { stockMode: "orders" },
      }),
    },
  );
  assert.equal(created.status, 201);
  csvId = created.data.integration.id;
  const csv = `order_id,sku,item_name,quantity,unit_price,customer_email,currency\ncsv-${tag},FAN-${tag},Fan,1,100,buyer-${tag}@example.test,INR\ncsv-${tag},BULB-${tag},Bulb,1,50,buyer-${tag}@example.test,INR\nbad-${tag},FAN-${tag},Fan,bad,100,buyer-${tag}@example.test,INR`;
  const preview = await owner.request<{
    validCount: number;
    invalidCount: number;
    rows: unknown[];
  }>(`/api/integrations/${csvId}/csv`, {
    method: "POST",
    body: JSON.stringify({ csv, entity: "orders" }),
  });
  assert.equal(preview.status, 200, JSON.stringify(preview.data));
  assert.equal(preview.data.validCount, 1);
  assert.equal(preview.data.invalidCount, 1);
  assert.equal((await inTenant(() => db.select().from(invoices))).length, 2);
  const invalidGroup = await owner.request<{
    validCount: number;
    invalidCount: number;
  }>(`/api/integrations/${csvId}/csv`, {
    method: "POST",
    body: JSON.stringify({
      csv: `order_id,sku,item_name,quantity,unit_price,currency\ninvalid-group-${tag},FAN-${tag},Fan,1,100,INR\ninvalid-group-${tag},BULB-${tag},Bulb,bad,50,INR`,
      entity: "orders",
    }),
  });
  assert.equal(invalidGroup.status, 200, JSON.stringify(invalidGroup.data));
  assert.equal(invalidGroup.data.validCount, 0);
  assert.equal(invalidGroup.data.invalidCount, 2);
  const confirm = await owner.request<{
    counts: {
      successful: number;
      skipped: number;
      failed: number;
      queued: number;
    };
    runId: number;
  }>(`/api/integrations/${csvId}/csv`, {
    method: "POST",
    body: JSON.stringify({ csv, entity: "orders", confirm: true }),
  });
  assert.equal(confirm.status, 202, JSON.stringify(confirm.data));
  assert.equal(confirm.data.counts.successful, 1);
  assert.equal(confirm.data.counts.failed, 1);
  assert.equal(confirm.data.counts.queued, 0);
  assert.equal((await inTenant(() => db.select().from(invoices))).length, 3);
  const repeat = await owner.request<{ counts: { skipped: number } }>(
    `/api/integrations/${csvId}/csv`,
    {
      method: "POST",
      body: JSON.stringify({ csv, entity: "orders", confirm: true }),
    },
  );
  assert.equal(repeat.data.counts.skipped, 2);
  assert.equal((await inTenant(() => db.select().from(invoices))).length, 3);
});

test("API sync checkpoint and event queue use mocked provider transport", async () => {
  const created = await owner.request<{ integration: { id: number } }>(
    "/api/integrations",
    {
      method: "POST",
      body: JSON.stringify({
        provider: "custom",
        name: "API fixture",
        mode: "api",
        baseUrl: "https://fixture.example.test/v1",
        credentials: {
          accessToken: "fixture-token",
          expiresAt: "2020-01-01T00:00:00Z",
          refreshToken: "fixture-refresh",
          tokenUrl: "https://fixture.example.test/token",
        },
        config: { resources: ["products"], stockMode: "off" },
        syncIntervalMinutes: 0,
      }),
    },
  );
  assert.equal(created.status, 201, JSON.stringify(created.data));
  const id = created.data.integration.id;
  const queued = await owner.request<{ run: { id: number } }>(
    `/api/integrations/${id}/sync`,
    { method: "POST" },
  );
  assert.equal(queued.status, 202);
  const runId = queued.data.run.id;
  const lookup = async () => ["93.184.216.34"];
  const fetcher = async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith("/token"))
      return new Response(
        JSON.stringify({ access_token: "refreshed-token", expires_in: 3600 }),
      );
    assert.equal(
      new Headers(init?.headers).get("Authorization"),
      "Bearer refreshed-token",
    );
    return new Response(
      JSON.stringify({
        data: [
          {
            id: `api-${tag}`,
            sku: `API-${tag}`,
            name: "API Product",
            sellingPriceCents: 1234,
          },
        ],
      }),
    );
  };
  const run = await inTenant(() =>
    advanceIntegrationRun(owner.tenantId, { lookup, fetcher }),
  );
  assert.equal(run?.status, "completed", JSON.stringify(run));
  assert.equal(run?.id, runId);
  const row = await inTenant(() => getIntegration(owner.tenantId, id));
  assert.equal(
    decryptSecret(row!.credentialsCiphertext!)?.includes("refreshed-token"),
    true,
  );
  assert.equal(
    JSON.stringify(await owner.request(`/api/integrations/${id}`)).includes(
      "refreshed-token",
    ),
    false,
  );
  const credentialsPatch = await owner.request(`/api/integrations/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ credentials: { accessToken: "replacement-token" } }),
  });
  assert.equal(
    credentialsPatch.status,
    200,
    JSON.stringify(credentialsPatch.data),
  );
  const merged = await inTenant(() => getIntegration(owner.tenantId, id));
  const decrypted = JSON.parse(decryptSecret(merged!.credentialsCiphertext!)!);
  assert.equal(decrypted.accessToken, "replacement-token");
  assert.equal(decrypted.refreshToken, "fixture-refresh");
  assert.equal(
    JSON.stringify(credentialsPatch.data).includes("replacement-token"),
    false,
  );
  assert.equal(
    (
      await owner.request(`/api/integrations/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ baseUrl: "https://127.0.0.1" }),
      })
    ).status,
    400,
  );
  const ev = await inTenant(() =>
    db
      .select()
      .from(integrationEvents)
      .where(
        and(
          eq(integrationEvents.integrationId, id),
          eq(integrationEvents.runId, runId),
        ),
      ),
  );
  assert.equal(ev.length, 1);
  assert.equal((await processEvent(ev[0].id))?.status, "processed");
  assert.equal(
    (
      await inTenant(() =>
        db
          .select()
          .from(products)
          .where(sql`lower(${products.sku}) = ${`api-${tag}`}`),
      )
    ).length,
    1,
  );
  const disconnected = await owner.request<{
    integration: { hasCredentials: boolean };
  }>(`/api/integrations/${id}`, {
    method: "PATCH",
    body: JSON.stringify({ action: "disconnect" }),
  });
  assert.equal(disconnected.status, 200);
  assert.equal(disconnected.data.integration.hasCredentials, false);
  assert.equal(
    (
      await owner.request(`/api/integrations/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ action: "reconnect" }),
      })
    ).status,
    400,
  );
  const reconnected = await owner.request<{
    integration: { status: string; baseUrl: string; hasCredentials: boolean };
  }>(`/api/integrations/${id}`, {
    method: "PATCH",
    body: JSON.stringify({
      action: "reconnect",
      baseUrl: "https://other.fixture.test/v1",
      credentials: { accessToken: "reconnected-token" },
    }),
  });
  assert.equal(reconnected.status, 200, JSON.stringify(reconnected.data));
  assert.equal(reconnected.data.integration.status, "active");
  assert.equal(
    reconnected.data.integration.baseUrl,
    "https://other.fixture.test/v1",
  );
  assert.equal(reconnected.data.integration.hasCredentials, true);
  assert.equal(
    JSON.stringify(reconnected.data).includes("reconnected-token"),
    false,
  );
});

test("Concurrent delivery deduplication and external stock authority", async () => {
  const concurrent = await Promise.all([
    send(order("sample"), { id: `concurrent-${tag}` }),
    send(order("sample"), { id: `concurrent-${tag}` }),
  ]);
  assert.deepEqual(concurrent.map((r) => r.status).sort(), [200, 202]);
  const accepted = concurrent.find((r) => r.status === 202)!;
  const data = (await accepted.json()) as { eventIds: number[] };
  assert.equal((await processEvent(data.eventIds[0]))?.status, "skipped");
  const config = await owner.request(`/api/integrations/${integrationId}`, {
    method: "PATCH",
    body: JSON.stringify({
      action: "update",
      config: { stockMode: "external" },
    }),
  });
  assert.equal(config.status, 200);
  const stock = await send(
    { sku: `FAN-${tag}`, quantity: 12 },
    { id: `stock-${tag}`, topic: "stock.updated" },
  );
  const stockData = (await stock.json()) as { eventIds: number[] };
  assert.equal(
    (await processEvent(stockData.eventIds[0]))?.status,
    "processed",
  );
  const workerEvent = await send(
    {
      id: `worker-${tag}`,
      email: `worker-${tag}@example.test`,
      name: "Worker customer",
    },
    { id: `worker-${tag}`, topic: "customer.updated" },
  );
  const workerData = (await workerEvent.json()) as { eventIds: number[] };
  const processed = await runIntegrationWorker();
  assert.ok(processed >= 1);
  if (integrationCronConfigured()) {
    const cron = await fetch(`${base}/api/integrations/worker`, {
      headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    assert.equal(cron.status, 200, await cron.clone().text());
    assert.equal(
      typeof ((await cron.json()) as { processed: number }).processed,
      "number",
    );
  }
  assert.equal(
    (
      await inTenant(() =>
        db
          .select()
          .from(integrationEvents)
          .where(eq(integrationEvents.id, workerData.eventIds[0])),
      )
    )[0].status,
    "processed",
  );
  const p = (
    await inTenant(() => db.select().from(products).where(eq(products.id, fan)))
  )[0];
  assert.equal(p.stockQuantity, 12);
  const moves = await inTenant(() =>
    db
      .select()
      .from(stockMovements)
      .where(
        and(
          eq(stockMovements.productId, fan),
          eq(stockMovements.referenceType, "INTEGRATION"),
        ),
      ),
  );
  assert.equal(moves.length, 1);
  assert.equal(moves[0].quantityDelta, 4);
});

test("Disconnect revokes URL and credentials while retaining logs and mappings", async () => {
  const disconnected = await owner.request(
    `/api/integrations/${integrationId}`,
    { method: "PATCH", body: JSON.stringify({ action: "disconnect" }) },
  );
  assert.equal(disconnected.status, 200, JSON.stringify(disconnected.data));
  assert.equal((await send(order("after-disconnect"))).status, 404);
  const row = await inTenant(() =>
    getIntegration(owner.tenantId, integrationId),
  );
  assert.equal(row?.status, "disconnected");
  assert.equal(row?.webhookSecretCiphertext, null);
  assert.equal(row?.webhookTokenHash, null);
  assert.ok(
    (
      await inTenant(() =>
        db
          .select()
          .from(integrationObjects)
          .where(eq(integrationObjects.integrationId, integrationId)),
      )
    ).length > 0,
  );
  const reconnected = await owner.request<{
    integration: { webhookPath: string };
    webhookSecret: string;
  }>(`/api/integrations/${integrationId}`, {
    method: "PATCH",
    body: JSON.stringify({ action: "reconnect" }),
  });
  assert.equal(reconnected.status, 200, JSON.stringify(reconnected.data));
  assert.notEqual(reconnected.data.integration.webhookPath, webhookPath);
  assert.notEqual(reconnected.data.webhookSecret, secret);
  assert.equal((await send(order("old-url"))).status, 404);
});
