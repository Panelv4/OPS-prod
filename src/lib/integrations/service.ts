import { and, desc, eq, inArray, lte, or, sql } from "drizzle-orm";
import { db, type Database } from "@/db";
import {
  customers,
  invoiceItems,
  invoices,
  integrationEvents,
  integrationObjects,
  integrationRuns,
  integrations,
  products,
  stockMovements,
  tenants,
  transactions,
  type IntegrationConfig,
  type IntegrationProvider,
} from "@/db/schema";
import { withTenantScope } from "@/db/tenant-context";
import { recordAuditLog } from "@/lib/audit";
import { ApiError } from "@/lib/http";
import {
  applyPaymentToInvoice,
  applyRefundToInvoice,
  calculateInvoiceTotals,
} from "@/lib/finance";
import {
  decryptSecret,
  encryptSecret,
  generateSecureToken,
  sanitizeText,
  sha256,
} from "@/lib/security";
import { postInvoiceStock, restoreInvoiceStock } from "@/lib/sales-stock";
import {
  credentialsSchema,
  defaultIntegrationConfig,
  entityId,
  integrationEntitySchema,
  safeRate,
  type IntegrationCredentials,
  type IntegrationCustomer,
  type IntegrationEntity,
  type IntegrationItem,
  type IntegrationOrder,
  type IntegrationPayment,
  type IntegrationProduct,
  type IntegrationRefund,
  type IntegrationStock,
} from "./model";
import { normalizeProvider, type Resource } from "./providers";
import {
  fetchProviderPage,
  IntegrationError,
  refreshAccessToken,
  validateBaseUrl,
  type Fetcher,
  type Lookup,
} from "./security";

export type Integration = typeof integrations.$inferSelect;
export type IntegrationEvent = typeof integrationEvents.$inferSelect;
export type IntegrationRun = typeof integrationRuns.$inferSelect;
export const MAX_EVENT_ATTEMPTS = 6;
const LEASE_MS = 120_000;
const RETRIES = [60, 300, 900, 3600, 7200, 14400];
const actor = { fullName: "Integration Engine", id: null };

export function retryDelay(attempts: number, retryAfter?: number) {
  return (
    retryAfter ??
    RETRIES[Math.min(Math.max(attempts - 1, 0), RETRIES.length - 1)]
  );
}
export function integrationPath(token: string) {
  return `/api/integrations/webhooks/${token}`;
}
export function publicIntegration(row: Integration, origin?: string) {
  const token = row.webhookTokenCiphertext
    ? decryptSecret(row.webhookTokenCiphertext)
    : null;
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    mode: row.mode,
    status: row.status,
    baseUrl: row.baseUrl,
    config: row.config,
    syncIntervalMinutes: row.syncIntervalMinutes,
    nextSyncAt: row.nextSyncAt,
    lastSyncAt: row.lastSyncAt,
    lastErrorCode: row.lastErrorCode,
    webhookPath:
      token && row.status === "active" && row.mode !== "csv"
        ? integrationPath(token)
        : null,
    webhookUrl:
      token && origin && row.status === "active" && row.mode !== "csv"
        ? `${origin.replace(/\/$/, "")}${integrationPath(token)}`
        : null,
    hasWebhookSecret: Boolean(row.webhookSecretCiphertext),
    hasCredentials: Boolean(row.credentialsCiphertext),
    credentialExpiresAt: row.credentialExpiresAt,
    credentialsExpired: Boolean(
      row.credentialExpiresAt &&
        row.credentialExpiresAt.getTime() <= Date.now(),
    ),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export function credentialsOf(row: Integration): IntegrationCredentials | null {
  if (!row.credentialsCiphertext) return null;
  const plain = decryptSecret(row.credentialsCiphertext);
  if (!plain) throw new IntegrationError("credentials_unavailable");
  try {
    return credentialsSchema.parse(JSON.parse(plain));
  } catch {
    throw new IntegrationError("credentials_unavailable");
  }
}
export function secretOf(row: Integration): string | null {
  return row.webhookSecretCiphertext
    ? decryptSecret(row.webhookSecretCiphertext)
    : null;
}

export async function getIntegration(
  tenantId: number,
  id: number,
  store: Database = db,
) {
  const [row] = await store
    .select()
    .from(integrations)
    .where(and(eq(integrations.tenantId, tenantId), eq(integrations.id, id)))
    .limit(1);
  return row ?? null;
}
export async function lookupWebhook(
  token: string,
): Promise<{ integrationId: number; tenantId: number } | null> {
  if (!/^[0-9a-f]{64}$/.test(token)) return null;
  const result = await db.execute(
    sql`select integration_id,tenant_id from public.opspilot_integration_webhook_route(${sha256(token)})`,
  );
  const row = result.rows[0] as
    | { integration_id?: number; tenant_id?: number }
    | undefined;
  return row?.integration_id && row?.tenant_id
    ? { integrationId: row.integration_id, tenantId: row.tenant_id }
    : null;
}

export async function createIntegration(input: {
  tenantId: number;
  userId: number;
  provider: IntegrationProvider;
  name: string;
  mode: "webhook" | "api" | "csv";
  baseUrl?: string;
  credentials?: IntegrationCredentials;
  webhookSecret?: string;
  config?: Partial<IntegrationConfig>;
  syncIntervalMinutes?: number;
}) {
  return db.transaction(async (tx) => {
    const token = generateSecureToken(32);
    const generatedSecret =
      input.provider === "custom" &&
      input.mode !== "csv" &&
      !input.webhookSecret
        ? generateSecureToken(32)
        : null;
    const secret = input.webhookSecret || generatedSecret;
    const config = { ...defaultIntegrationConfig(), ...input.config };
    const [row] = await tx
      .insert(integrations)
      .values({
        tenantId: input.tenantId,
        provider: input.provider,
        name: input.name,
        mode: input.mode,
        baseUrl: input.baseUrl
          ? validateBaseUrl(input.provider, input.baseUrl)
          : null,
        webhookTokenHash: input.mode === "csv" ? null : sha256(token),
        webhookTokenCiphertext:
          input.mode === "csv" ? null : encryptSecret(token),
        webhookSecretCiphertext: secret ? encryptSecret(secret) : null,
        credentialsCiphertext: input.credentials
          ? encryptSecret(JSON.stringify(input.credentials))
          : null,
        credentialExpiresAt: input.credentials?.expiresAt
          ? new Date(input.credentials.expiresAt)
          : null,
        config,
        syncIntervalMinutes: input.syncIntervalMinutes ?? 0,
        nextSyncAt:
          input.mode === "api" && (input.syncIntervalMinutes ?? 0) > 0
            ? new Date()
            : null,
        createdByUserId: input.userId,
      })
      .returning();
    await recordAuditLog(
      {
        tenantId: input.tenantId,
        userId: input.userId,
        actorName: "Workspace manager",
        action: "integration.created",
        module: "integrations",
        entityType: "integration",
        entityId: row.id,
        summary: "Integration created",
      },
      tx,
    );
    return {
      row,
      webhookSecret: generatedSecret,
      webhookToken: input.mode === "csv" ? null : token,
    };
  });
}

export async function enqueueEvent(input: {
  integration: Integration;
  entity: IntegrationEntity;
  source: "webhook" | "api" | "csv";
  eventKey: string;
  payloadHash?: string;
  runId?: number;
  rowNumber?: number;
  store?: Database;
}) {
  const store = input.store ?? db;
  const parsed = integrationEntitySchema.parse(input.entity);
  const payload = JSON.stringify(parsed);
  const hash = input.payloadHash ?? sha256(payload);
  const key =
    input.eventKey.length > 200
      ? `key:${sha256(input.eventKey)}`
      : input.eventKey;
  const [row] = await store
    .insert(integrationEvents)
    .values({
      tenantId: input.integration.tenantId,
      integrationId: input.integration.id,
      runId: input.runId ?? null,
      eventKey: key,
      eventType: parsed.kind,
      source: input.source,
      rowNumber: input.rowNumber ?? null,
      payloadCiphertext: encryptSecret(payload),
      payloadHash: hash,
    })
    .onConflictDoNothing({
      target: [integrationEvents.integrationId, integrationEvents.eventKey],
    })
    .returning();
  if (row) return { row, duplicate: false };
  const [existing] = await store
    .select()
    .from(integrationEvents)
    .where(
      and(
        eq(integrationEvents.integrationId, input.integration.id),
        eq(integrationEvents.eventKey, key),
      ),
    )
    .limit(1);
  return { row: existing, duplicate: true };
}

function objectWhere(
  tenantId: number,
  integrationId: number,
  kind: string,
  externalId: string,
) {
  return and(
    eq(integrationObjects.tenantId, tenantId),
    eq(integrationObjects.integrationId, integrationId),
    eq(integrationObjects.kind, kind),
    eq(integrationObjects.externalId, externalId),
  );
}
async function mapping(
  tx: Database,
  tenantId: number,
  integrationId: number,
  kind: string,
  externalId: string,
) {
  const [row] = await tx
    .select()
    .from(integrationObjects)
    .where(objectWhere(tenantId, integrationId, kind, externalId))
    .limit(1);
  return row ?? null;
}
async function saveMapping(
  tx: Database,
  tenantId: number,
  integrationId: number,
  kind: string,
  externalId: string,
  localId: number,
  extra: {
    version?: string | null;
    fingerprint?: string | null;
    metadata?: Record<string, unknown>;
  } = {},
) {
  await tx
    .insert(integrationObjects)
    .values({
      tenantId,
      integrationId,
      kind,
      externalId,
      localId,
      version: extra.version ?? null,
      fingerprint: extra.fingerprint ?? null,
      metadata: extra.metadata ?? {},
    })
    .onConflictDoUpdate({
      target: [
        integrationObjects.integrationId,
        integrationObjects.kind,
        integrationObjects.externalId,
      ],
      set: {
        localId,
        version: extra.version ?? null,
        fingerprint: extra.fingerprint ?? null,
        metadata: extra.metadata ?? {},
        updatedAt: new Date(),
      },
    });
}
function generatedSku(provider: IntegrationProvider, key: string) {
  return `EXT-${provider.toUpperCase()}-${sha256(key).slice(0, 16).toUpperCase()}`;
}
function generatedEmail(integrationId: number, key: string) {
  return `integration-${integrationId}-${sha256(key).slice(0, 24)}@integrations.invalid`;
}
function clean(value: string | null | undefined, fallback = "") {
  return value ? sanitizeText(value) : fallback;
}

async function upsertCustomer(
  tx: Database,
  integration: Integration,
  data: IntegrationCustomer,
  fallbackKey?: string,
) {
  const externalId = data.id ?? data.email ?? fallbackKey;
  if (!externalId) throw new IntegrationError("customer_required");
  const mapped = data.id
    ? await mapping(
        tx,
        integration.tenantId,
        integration.id,
        "customer",
        data.id,
      )
    : null;
  if (mapped) {
    const [row] = await tx
      .select()
      .from(customers)
      .where(
        and(
          eq(customers.tenantId, integration.tenantId),
          eq(customers.id, mapped.localId),
        ),
      )
      .for("update");
    if (row) return updateCustomer(tx, integration, row, data);
  }
  const suppliedEmail = data.email?.toLowerCase();
  const email = suppliedEmail ?? generatedEmail(integration.id, externalId);
  if (!suppliedEmail && !integration.config.allowGuest)
    throw new IntegrationError("customer_required");
  const [existing] = await tx
    .select()
    .from(customers)
    .where(
      and(
        eq(customers.tenantId, integration.tenantId),
        sql`lower(${customers.email}) = ${email}`,
      ),
    )
    .limit(1)
    .for("update");
  if (existing) {
    if (data.id)
      await saveMapping(
        tx,
        integration.tenantId,
        integration.id,
        "customer",
        data.id,
        existing.id,
      );
    return updateCustomer(tx, integration, existing, data);
  }
  const values = {
    tenantId: integration.tenantId,
    name: clean(data.name, "Guest customer"),
    company: clean(data.company, clean(data.name, "Guest customer")),
    email,
    phone: clean(data.phone) || null,
    address: clean(data.address) || null,
    customerType: "individual",
  };
  const [inserted] = await tx
    .insert(customers)
    .values(values)
    .onConflictDoNothing()
    .returning();
  const row =
    inserted ??
    (
      await tx
        .select()
        .from(customers)
        .where(
          and(
            eq(customers.tenantId, integration.tenantId),
            sql`lower(${customers.email}) = ${email}`,
          ),
        )
        .limit(1)
    )[0];
  if (!row) throw new IntegrationError("customer_conflict", true);
  if (data.id)
    await saveMapping(
      tx,
      integration.tenantId,
      integration.id,
      "customer",
      data.id,
      row.id,
    );
  return row;
}
async function updateCustomer(
  tx: Database,
  integration: Integration,
  row: typeof customers.$inferSelect,
  data: IntegrationCustomer,
) {
  const update = integration.config.updateExisting;
  const changes: Partial<typeof customers.$inferInsert> = {};
  if (data.name && (update || row.name === "Guest customer"))
    changes.name = clean(data.name);
  if (
    data.company &&
    (update ||
      !row.company ||
      row.company === "Guest customer" ||
      row.company === row.name)
  )
    changes.company = clean(data.company);
  if (data.phone && (update || !row.phone)) changes.phone = clean(data.phone);
  if (data.address && (update || !row.address))
    changes.address = clean(data.address);
  if (!Object.keys(changes).length) return row;
  const [updated] = await tx
    .update(customers)
    .set({ ...changes, updatedAt: new Date() })
    .where(
      and(
        eq(customers.id, row.id),
        eq(customers.tenantId, integration.tenantId),
      ),
    )
    .returning();
  return updated;
}

async function findProduct(
  tx: Database,
  integration: Integration,
  key: { id?: string | null; sku?: string | null; name?: string | null },
) {
  if (key.id) {
    const mapped = await mapping(
      tx,
      integration.tenantId,
      integration.id,
      "product",
      key.id,
    );
    if (mapped) {
      const [row] = await tx
        .select()
        .from(products)
        .where(
          and(
            eq(products.tenantId, integration.tenantId),
            eq(products.id, mapped.localId),
          ),
        )
        .for("update");
      if (row) return row;
    }
  }
  if (key.sku) {
    const [row] = await tx
      .select()
      .from(products)
      .where(
        and(
          eq(products.tenantId, integration.tenantId),
          sql`lower(${products.sku}) = ${key.sku.toLowerCase()}`,
        ),
      )
      .limit(1)
      .for("update");
    if (row) return row;
  }
  if (key.name) {
    const rows = await tx
      .select()
      .from(products)
      .where(
        and(
          eq(products.tenantId, integration.tenantId),
          sql`lower(${products.name}) = ${key.name.toLowerCase()}`,
        ),
      )
      .limit(2)
      .for("update");
    if (rows.length > 1) throw new IntegrationError("product_ambiguous");
    if (rows[0]) return rows[0];
  }
  return null;
}
async function applyStock(
  tx: Database,
  integration: Integration,
  product: typeof products.$inferSelect,
  quantity: number,
  reference: string,
  reason: string,
) {
  const [locked] = await tx
    .select()
    .from(products)
    .where(
      and(
        eq(products.id, product.id),
        eq(products.tenantId, integration.tenantId),
      ),
    )
    .for("update");
  if (!locked) throw new IntegrationError("product_missing", true);
  if (locked.itemType !== "product" || locked.stockQuantity === quantity)
    return false;
  await tx
    .update(products)
    .set({ stockQuantity: quantity, updatedAt: new Date() })
    .where(
      and(
        eq(products.id, locked.id),
        eq(products.tenantId, integration.tenantId),
      ),
    );
  await tx.insert(stockMovements).values({
    tenantId: integration.tenantId,
    productId: locked.id,
    movementType: "adjustment",
    quantityDelta: quantity - locked.stockQuantity,
    previousStock: locked.stockQuantity,
    newStock: quantity,
    referenceType: "INTEGRATION",
    referenceId: reference,
    reason,
    actorName: actor.fullName,
    createdByUserId: null,
  });
  return true;
}
async function upsertProduct(
  tx: Database,
  integration: Integration,
  data: IntegrationProduct,
) {
  const key = data.id ?? data.sku ?? data.name;
  const existing = await findProduct(tx, integration, {
    id: data.id,
    sku: data.sku,
    name: data.sku ? null : data.name,
  });
  let row = existing;
  if (!row) {
    const sku =
      data.sku?.toUpperCase() || generatedSku(integration.provider, key);
    const [inserted] = await tx
      .insert(products)
      .values({
        tenantId: integration.tenantId,
        sku,
        name: clean(data.name),
        category: clean(data.category, "General"),
        sellingPriceCents: data.sellingPriceCents ?? 0,
        stockQuantity: data.stock ?? 0,
        status: data.status ?? "active",
      })
      .onConflictDoNothing()
      .returning();
    row =
      inserted ??
      (
        await tx
          .select()
          .from(products)
          .where(
            and(
              eq(products.tenantId, integration.tenantId),
              sql`lower(${products.sku}) = ${sku.toLowerCase()}`,
            ),
          )
          .limit(1)
      )[0];
  } else if (
    integration.config.updateExisting ||
    (data.sku && row.sku.startsWith("EXT-"))
  ) {
    const changes: Partial<typeof products.$inferInsert> = {};
    if (integration.config.updateExisting) {
      if (data.name) changes.name = clean(data.name);
      if (data.category) changes.category = clean(data.category);
      if (
        data.sellingPriceCents !== undefined &&
        data.sellingPriceCents !== null
      )
        changes.sellingPriceCents = data.sellingPriceCents;
      if (data.status) changes.status = data.status;
    }
    if (data.sku && row.sku.startsWith("EXT-") && row.sku !== data.sku) {
      const [conflict] = await tx
        .select({ id: products.id })
        .from(products)
        .where(
          and(
            eq(products.tenantId, integration.tenantId),
            sql`lower(${products.sku}) = ${data.sku.toLowerCase()}`,
          ),
        )
        .limit(1);
      if (!conflict) changes.sku = data.sku;
    }
    if (Object.keys(changes).length)
      [row] = await tx
        .update(products)
        .set({ ...changes, updatedAt: new Date() })
        .where(
          and(
            eq(products.id, row.id),
            eq(products.tenantId, integration.tenantId),
          ),
        )
        .returning();
  }
  if (!row) throw new IntegrationError("product_conflict", true);
  if (data.id)
    await saveMapping(
      tx,
      integration.tenantId,
      integration.id,
      "product",
      data.id,
      row.id,
    );
  if (data.inventoryItemId)
    await saveMapping(
      tx,
      integration.tenantId,
      integration.id,
      "product",
      `inventory:${data.inventoryItemId}`,
      row.id,
    );
  if (
    existing &&
    integration.config.stockMode === "external" &&
    data.stock !== undefined &&
    data.stock !== null
  )
    await applyStock(
      tx,
      integration,
      row,
      data.stock,
      `product:${key}`,
      "External inventory snapshot",
    );
  return row;
}
async function productForItem(
  tx: Database,
  integration: Integration,
  item: IntegrationItem,
) {
  const existing = await findProduct(tx, integration, {
    id: item.productId,
    sku: item.sku,
    name: item.sku ? null : item.name,
  });
  if (existing) {
    if (item.productId)
      await saveMapping(
        tx,
        integration.tenantId,
        integration.id,
        "product",
        item.productId,
        existing.id,
      );
    return existing;
  }
  if (!item.productId && !item.sku && !item.name) return null;
  return upsertProduct(tx, integration, {
    id: item.productId,
    sku: item.sku,
    name: item.name,
  });
}

function shippingLine(order: IntegrationOrder): IntegrationItem | null {
  if (!order.shippingCents && order.shippingTaxCents)
    throw new IntegrationError("shipping_tax_without_base");
  if (!order.shippingCents) return null;
  return {
    name: "Shipping",
    quantity: 1,
    unitPriceCents: order.shippingCents,
    discountCents: 0,
    taxRateBps: safeRate(order.shippingTaxCents, order.shippingCents),
  };
}
function computedOrder(
  order: IntegrationOrder,
  resolved: { productId: number | null; line: IntegrationItem }[],
) {
  const shipping = shippingLine(order);
  const all = [
    ...resolved.map((v) => ({ ...v.line, productId: v.productId })),
    ...(shipping ? [{ ...shipping, productId: null }] : []),
  ];
  const computed = calculateInvoiceTotals(
    all.map((v) => ({
      description: v.name,
      productId: v.productId,
      quantity: v.quantity,
      unitPriceCents: v.unitPriceCents,
      discountCents: v.discountCents,
      taxRateBps: v.taxRateBps,
    })),
    order.orderDiscountCents,
  );
  if (
    order.totalCents !== undefined &&
    order.totalCents !== null &&
    order.totalCents !== computed.totalCents
  )
    throw new IntegrationError("order_total_mismatch");
  return computed;
}
function docNumber(
  integration: Integration,
  order: IntegrationOrder,
  invoice: boolean,
) {
  return `${invoice ? "INV" : "SO"}-INT-${integration.id}-${sha256(order.id).slice(0, 16).toUpperCase()}`;
}
function shouldInvoice(order: IntegrationOrder) {
  return (
    order.financialStatus === "paid" ||
    order.financialStatus === "partially_paid" ||
    order.financialStatus === "refunded" ||
    order.financialStatus === "partially_refunded" ||
    ["confirmed", "processing", "completed"].includes(order.status)
  );
}

async function postPayment(
  tx: Database,
  integration: Integration,
  invoice: typeof invoices.$inferSelect,
  payment: IntegrationPayment,
  orderId: string,
  synthetic = false,
) {
  const externalId = `${orderId}:${payment.id ?? (synthetic ? "financial:paid" : `payment:${sha256(JSON.stringify([payment.date ?? null, payment.amountCents, payment.method ?? null]))}`)}`;
  const mapped = await mapping(
    tx,
    integration.tenantId,
    integration.id,
    "payment",
    externalId,
  );
  if (mapped) return { invoice, changed: false };
  if (payment.status === "pending" || payment.status === "failed")
    return { invoice, changed: false };
  const [current] = await tx
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.id, invoice.id),
        eq(invoices.tenantId, integration.tenantId),
      ),
    )
    .for("update");
  if (!current) throw new IntegrationError("order_missing", true);
  if (current.status === "cancelled")
    throw new IntegrationError("order_cancelled");
  if (current.docType !== "invoice")
    throw new IntegrationError("order_not_invoice");
  const remaining = Math.max(
    0,
    current.totalCents - current.paidCents + current.refundedCents,
  );
  if (remaining === 0) {
    await saveMapping(
      tx,
      integration.tenantId,
      integration.id,
      "payment",
      externalId,
      current.id,
    );
    return { invoice: current, changed: false };
  }
  if (payment.amountCents > remaining) {
    if (synthetic) payment = { ...payment, amountCents: remaining };
    else throw new IntegrationError("payment_exceeds_balance");
  }
  const result = applyPaymentToInvoice(current, payment.amountCents);
  const [updated] = await tx
    .update(invoices)
    .set({
      paidCents: result.paidCents,
      balanceCents: result.balanceCents,
      status: result.status,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(invoices.id, current.id),
        eq(invoices.tenantId, integration.tenantId),
      ),
    )
    .returning();
  const [customer] = await tx
    .select()
    .from(customers)
    .where(
      and(
        eq(customers.id, current.customerId),
        eq(customers.tenantId, integration.tenantId),
      ),
    )
    .for("update");
  await tx.insert(transactions).values({
    tenantId: integration.tenantId,
    entryNumber: `TXN-${generateSecureToken(6).toUpperCase()}`,
    type: "income",
    direction: "credit",
    category: "Invoice Collections",
    amountCents: payment.amountCents,
    paymentMethod: clean(payment.method, "Integration"),
    transactionDate: (payment.date ?? new Date().toISOString()).slice(0, 10),
    description: `Integration payment on ${current.invoiceNumber}`,
    customerId: current.customerId,
    invoiceId: current.id,
    actorName: actor.fullName,
    createdByUserId: null,
  });
  if (customer)
    await tx
      .update(customers)
      .set({
        totalSpentCents: customer.totalSpentCents + payment.amountCents,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(customers.id, customer.id),
          eq(customers.tenantId, integration.tenantId),
        ),
      );
  await saveMapping(
    tx,
    integration.tenantId,
    integration.id,
    "payment",
    externalId,
    current.id,
  );
  return { invoice: updated, changed: true };
}
async function postRefund(
  tx: Database,
  integration: Integration,
  invoice: typeof invoices.$inferSelect,
  refund: IntegrationRefund,
  orderId: string,
  synthetic = false,
) {
  const externalId = `${orderId}:${refund.id ?? (synthetic ? "financial:refund" : `refund:${sha256(JSON.stringify([refund.date ?? null, refund.amountCents, refund.method ?? null]))}`)}`;
  const mapped = await mapping(
    tx,
    integration.tenantId,
    integration.id,
    "refund",
    externalId,
  );
  if (mapped) return { invoice, changed: false };
  if (refund.status === "pending" || refund.status === "failed")
    return { invoice, changed: false };
  const [current] = await tx
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.id, invoice.id),
        eq(invoices.tenantId, integration.tenantId),
      ),
    )
    .for("update");
  if (!current) throw new IntegrationError("order_missing", true);
  const refundable = current.paidCents - current.refundedCents;
  if (refundable <= 0) throw new IntegrationError("refund_without_payment");
  if (refund.amountCents > refundable) {
    if (synthetic) refund = { ...refund, amountCents: refundable };
    else throw new IntegrationError("refund_exceeds_payment");
  }
  const result = applyRefundToInvoice(current, refund.amountCents);
  const [updated] = await tx
    .update(invoices)
    .set({
      refundedCents: result.refundedCents,
      balanceCents: result.balanceCents,
      status: result.status,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(invoices.id, current.id),
        eq(invoices.tenantId, integration.tenantId),
      ),
    )
    .returning();
  const [customer] = await tx
    .select()
    .from(customers)
    .where(
      and(
        eq(customers.id, current.customerId),
        eq(customers.tenantId, integration.tenantId),
      ),
    )
    .for("update");
  await tx.insert(transactions).values({
    tenantId: integration.tenantId,
    entryNumber: `RFN-${generateSecureToken(6).toUpperCase()}`,
    type: "refund",
    direction: "debit",
    category: "Customer Refunds",
    amountCents: refund.amountCents,
    paymentMethod: clean(refund.method, "Integration"),
    transactionDate: (refund.date ?? new Date().toISOString()).slice(0, 10),
    description: `Integration refund on ${current.invoiceNumber}${refund.reason ? `: ${clean(refund.reason)}` : ""}`,
    customerId: current.customerId,
    invoiceId: current.id,
    actorName: actor.fullName,
    createdByUserId: null,
  });
  if (customer)
    await tx
      .update(customers)
      .set({
        totalSpentCents: Math.max(
          0,
          customer.totalSpentCents - refund.amountCents,
        ),
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(customers.id, customer.id),
          eq(customers.tenantId, integration.tenantId),
        ),
      );
  await saveMapping(
    tx,
    integration.tenantId,
    integration.id,
    "refund",
    externalId,
    current.id,
  );
  return { invoice: updated, changed: true };
}

async function applyOrder(
  tx: Database,
  integration: Integration,
  order: IntegrationOrder,
) {
  const [tenant] = await tx
    .select({ currency: tenants.currency })
    .from(tenants)
    .where(eq(tenants.id, integration.tenantId))
    .limit(1);
  if (order.currency && order.currency !== tenant.currency)
    throw new IntegrationError("currency_mismatch");
  const existingMap = await mapping(
    tx,
    integration.tenantId,
    integration.id,
    "order",
    order.id,
  );
  if (
    existingMap?.version &&
    order.updatedAt &&
    Date.parse(order.updatedAt) < Date.parse(existingMap.version)
  )
    return "skipped" as const;
  const fingerprint = sha256(JSON.stringify(order));
  if (existingMap?.fingerprint === fingerprint) return "skipped" as const;
  const customer = await upsertCustomer(
    tx,
    integration,
    order.customer ?? {},
    `order:${order.id}`,
  );
  const resolved: { productId: number | null; line: IntegrationItem }[] = [];
  for (const line of order.items) {
    const product = await productForItem(tx, integration, line);
    resolved.push({ productId: product?.id ?? null, line });
  }
  const computed = computedOrder(order, resolved);
  const itemsFingerprint = sha256(
    JSON.stringify(
      resolved
        .map((r) => ({
          id: r.productId,
          quantity: r.line.quantity,
          price: r.line.unitPriceCents,
          discount: r.line.discountCents,
          tax: r.line.taxRateBps,
        }))
        .concat([
          {
            id: null,
            quantity: 1,
            price: order.shippingCents,
            discount: 0,
            tax: safeRate(order.shippingTaxCents, order.shippingCents),
          },
        ]),
    ),
  );
  let invoice: typeof invoices.$inferSelect | undefined;
  let stockPosted = Boolean(existingMap?.metadata.stockPosted);
  let previousItems = existingMap?.metadata.itemsFingerprint as
    | string
    | undefined;
  if (existingMap)
    [invoice] = await tx
      .select()
      .from(invoices)
      .where(
        and(
          eq(invoices.id, existingMap.localId),
          eq(invoices.tenantId, integration.tenantId),
        ),
      )
      .for("update");
  const invoiceType = shouldInvoice(order) ? "invoice" : "sales_order";
  const cancelledUnpaid =
    order.status === "cancelled" &&
    !["paid", "refunded", "partially_paid", "partially_refunded"].includes(
      order.financialStatus,
    ) &&
    !order.payments.length &&
    !order.refunds.length;
  const today = new Date().toISOString().slice(0, 10);
  const issueDate = order.issueDate?.slice(0, 10) ?? today;
  const dueDate = new Date(
    Date.parse(`${issueDate}T00:00:00Z`) + 15 * 86400_000,
  )
    .toISOString()
    .slice(0, 10);
  if (!invoice) {
    const [created] = await tx
      .insert(invoices)
      .values({
        tenantId: integration.tenantId,
        customerId: customer.id,
        docType: invoiceType,
        invoiceNumber: docNumber(integration, order, invoiceType === "invoice"),
        status: cancelledUnpaid
          ? "cancelled"
          : invoiceType === "invoice" && dueDate < today
            ? "overdue"
            : "sent",
        fulfillmentStatus: order.fulfillmentStatus,
        issueDate,
        dueDate,
        subtotalCents: computed.subtotalCents,
        discountCents: computed.discountCents,
        taxCents: computed.taxCents,
        totalCents: computed.totalCents,
        balanceCents: cancelledUnpaid ? 0 : computed.totalCents,
        currency: tenant.currency,
        notes: `External order ${clean(order.orderNumber ?? order.id)}`,
        createdByUserId: null,
      })
      .returning();
    invoice = created;
    await tx.insert(invoiceItems).values(
      computed.items.map((line) => ({
        tenantId: integration.tenantId,
        invoiceId: invoice!.id,
        productId: line.productId,
        description: line.description,
        quantity: line.quantity,
        unitPriceCents: line.unitPriceCents,
        discountCents: line.discountCents,
        taxRateBps: line.taxRateBps,
        taxAmountCents: line.taxAmountCents,
        lineTotalCents: line.lineTotalCents,
      })),
    );
    await recordAuditLog(
      {
        tenantId: integration.tenantId,
        actorName: actor.fullName,
        action:
          invoiceType === "invoice" ? "invoice.created" : "sales_order.created",
        module: "sales",
        entityType: invoiceType,
        entityId: invoice.id,
        summary: "Integration order created",
      },
      tx,
    );
  } else {
    if (previousItems && previousItems !== itemsFingerprint) {
      if (stockPosted || invoice.paidCents > 0)
        throw new IntegrationError("order_items_locked");
      await tx
        .delete(invoiceItems)
        .where(
          and(
            eq(invoiceItems.tenantId, integration.tenantId),
            eq(invoiceItems.invoiceId, invoice.id),
          ),
        );
      await tx.insert(invoiceItems).values(
        computed.items.map((line) => ({
          tenantId: integration.tenantId,
          invoiceId: invoice!.id,
          productId: line.productId,
          description: line.description,
          quantity: line.quantity,
          unitPriceCents: line.unitPriceCents,
          discountCents: line.discountCents,
          taxRateBps: line.taxRateBps,
          taxAmountCents: line.taxAmountCents,
          lineTotalCents: line.lineTotalCents,
        })),
      );
      [invoice] = await tx
        .update(invoices)
        .set({
          subtotalCents: computed.subtotalCents,
          discountCents: computed.discountCents,
          taxCents: computed.taxCents,
          totalCents: computed.totalCents,
          balanceCents:
            invoice.status === "cancelled" ? 0 : computed.totalCents,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(invoices.id, invoice.id),
            eq(invoices.tenantId, integration.tenantId),
          ),
        )
        .returning();
    }
    if (invoice.docType === "sales_order" && invoiceType === "invoice")
      [invoice] = await tx
        .update(invoices)
        .set({
          docType: "invoice",
          invoiceNumber: docNumber(integration, order, true),
          status: "sent",
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(invoices.id, invoice.id),
            eq(invoices.tenantId, integration.tenantId),
          ),
        )
        .returning();
  }
  if (
    cancelledUnpaid &&
    invoice.status !== "cancelled" &&
    invoice.paidCents === 0
  ) {
    if (stockPosted) {
      await restoreInvoiceStock(
        tx,
        { tenantId: integration.tenantId, user: actor },
        invoice.invoiceNumber,
      );
      stockPosted = false;
    }
    [invoice] = await tx
      .update(invoices)
      .set({
        status: "cancelled",
        balanceCents: 0,
        fulfillmentStatus: "cancelled",
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(invoices.id, invoice.id),
          eq(invoices.tenantId, integration.tenantId),
        ),
      )
      .returning();
  } else if (
    order.status !== "cancelled" &&
    invoice.status === "cancelled" &&
    invoice.paidCents === 0
  ) {
    [invoice] = await tx
      .update(invoices)
      .set({
        status: "sent",
        balanceCents: invoice.totalCents,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(invoices.id, invoice.id),
          eq(invoices.tenantId, integration.tenantId),
        ),
      )
      .returning();
  }
  if (
    invoice.status !== "cancelled" &&
    invoice.docType === "invoice" &&
    integration.config.stockMode === "orders" &&
    !stockPosted
  ) {
    const grouped = new Map<number, number>();
    for (const line of resolved)
      if (line.productId)
        grouped.set(
          line.productId,
          (grouped.get(line.productId) ?? 0) + line.line.quantity,
        );
    try {
      await postInvoiceStock(
        tx,
        { tenantId: integration.tenantId, user: actor },
        invoice.invoiceNumber,
        [...grouped].map(([productId, quantity]) => ({ productId, quantity })),
      );
    } catch (error) {
      if (
        error instanceof Error &&
        error.message === "Insufficient stock for invoice."
      )
        throw new IntegrationError("stock_insufficient", true);
      throw error;
    }
    stockPosted = true;
  }
  if (invoice.docType === "invoice" && invoice.status !== "cancelled") {
    for (const payment of order.payments)
      if (payment.status !== "pending" && payment.status !== "failed")
        invoice = (
          await postPayment(tx, integration, invoice, payment, order.id)
        ).invoice;
    if (
      !order.payments.length &&
      (order.financialStatus === "paid" ||
        order.financialStatus === "refunded" ||
        order.financialStatus === "partially_refunded" ||
        order.financialStatus === "partially_paid")
    ) {
      const target =
        order.paidAmountCents ??
        (order.financialStatus === "partially_paid" ? 0 : invoice.totalCents);
      if (target > invoice.paidCents)
        invoice = (
          await postPayment(
            tx,
            integration,
            invoice,
            {
              id:
                order.financialStatus === "partially_paid"
                  ? `financial:partial:${target}`
                  : "financial:paid",
              amountCents: target - invoice.paidCents,
              date: order.updatedAt ?? order.issueDate,
              status: "succeeded",
            },
            order.id,
            true,
          )
        ).invoice;
    }
    for (const refund of order.refunds)
      invoice = (await postRefund(tx, integration, invoice, refund, order.id))
        .invoice;
    if (
      order.financialStatus === "refunded" &&
      !order.refunds.length &&
      invoice.paidCents > invoice.refundedCents
    )
      invoice = (
        await postRefund(
          tx,
          integration,
          invoice,
          {
            id: "financial:refunded",
            amountCents: invoice.paidCents - invoice.refundedCents,
            date: order.updatedAt ?? order.issueDate,
            status: "succeeded",
          },
          order.id,
          true,
        )
      ).invoice;
  }
  const priorFulfillmentVersion =
    typeof existingMap?.metadata.fulfillmentVersion === "string"
      ? existingMap.metadata.fulfillmentVersion
      : undefined;
  const fulfillmentIsStale =
    priorFulfillmentVersion &&
    order.updatedAt &&
    Date.parse(order.updatedAt) < Date.parse(priorFulfillmentVersion);
  const fulfillment =
    order.status === "cancelled"
      ? "cancelled"
      : fulfillmentIsStale
        ? (invoice.fulfillmentStatus ?? order.fulfillmentStatus)
        : order.fulfillmentStatus;
  const fulfillmentVersion =
    !fulfillmentIsStale && order.updatedAt
      ? order.updatedAt
      : priorFulfillmentVersion;
  if (invoice.fulfillmentStatus !== fulfillment)
    [invoice] = await tx
      .update(invoices)
      .set({ fulfillmentStatus: fulfillment, updatedAt: new Date() })
      .where(
        and(
          eq(invoices.id, invoice.id),
          eq(invoices.tenantId, integration.tenantId),
        ),
      )
      .returning();
  await saveMapping(
    tx,
    integration.tenantId,
    integration.id,
    "order",
    order.id,
    invoice.id,
    {
      version: order.updatedAt ?? existingMap?.version ?? null,
      fingerprint,
      metadata: {
        ...existingMap?.metadata,
        stockPosted,
        itemsFingerprint,
        financialStatus: order.financialStatus,
        fulfillmentStatus: fulfillment,
        ...(fulfillmentVersion ? { fulfillmentVersion } : {}),
      },
    },
  );
  return "processed" as const;
}

async function applyEntity(
  tx: Database,
  integration: Integration,
  entity: IntegrationEntity,
): Promise<"processed" | "skipped"> {
  if (entity.kind === "order") return applyOrder(tx, integration, entity.data);
  if (entity.kind === "customer") {
    await upsertCustomer(tx, integration, entity.data);
    return "processed";
  }
  if (entity.kind === "product") {
    await upsertProduct(tx, integration, entity.data);
    return "processed";
  }
  if (entity.kind === "stock") {
    if (integration.config.stockMode !== "external") return "skipped";
    const data: IntegrationStock = entity.data;
    const key = data.productId ?? data.sku ?? data.id!;
    const product =
      (await findProduct(tx, integration, {
        id: data.productId ? `inventory:${data.productId}` : undefined,
        sku: data.sku,
      })) ??
      (data.productId
        ? await findProduct(tx, integration, { id: data.productId })
        : null);
    if (!product) throw new IntegrationError("product_missing", true);
    const snapshotKey = `snapshot:${key}:${data.locationId ?? "default"}`;
    const mapped = await mapping(
      tx,
      integration.tenantId,
      integration.id,
      "stock",
      snapshotKey,
    );
    if (
      mapped?.version &&
      data.updatedAt &&
      Date.parse(data.updatedAt) < Date.parse(mapped.version)
    )
      return "skipped";
    const changed = await applyStock(
      tx,
      integration,
      product,
      data.quantity,
      `stock:${key}`,
      "External inventory snapshot",
    );
    await saveMapping(
      tx,
      integration.tenantId,
      integration.id,
      "stock",
      snapshotKey,
      product.id,
      { version: data.updatedAt ?? mapped?.version ?? null },
    );
    return changed ? "processed" : "skipped";
  }
  const orderMap = await mapping(
    tx,
    integration.tenantId,
    integration.id,
    "order",
    entity.data.orderId,
  );
  if (!orderMap) throw new IntegrationError("order_missing", true);
  const [invoice] = await tx
    .select()
    .from(invoices)
    .where(
      and(
        eq(invoices.id, orderMap.localId),
        eq(invoices.tenantId, integration.tenantId),
      ),
    )
    .for("update");
  if (!invoice) throw new IntegrationError("order_missing", true);
  if (entity.kind === "payment")
    return (
      await postPayment(
        tx,
        integration,
        invoice,
        entity.data.payment,
        entity.data.orderId,
      )
    ).changed
      ? "processed"
      : "skipped";
  if (entity.kind === "refund")
    return (
      await postRefund(
        tx,
        integration,
        invoice,
        entity.data.refund,
        entity.data.orderId,
      )
    ).changed
      ? "processed"
      : "skipped";
  if (entity.kind === "fulfillment") {
    const prior =
      typeof orderMap.metadata.fulfillmentVersion === "string"
        ? orderMap.metadata.fulfillmentVersion
        : undefined;
    if (
      prior &&
      entity.data.updatedAt &&
      Date.parse(entity.data.updatedAt) < Date.parse(prior)
    )
      return "skipped";
    await tx
      .update(invoices)
      .set({ fulfillmentStatus: entity.data.status, updatedAt: new Date() })
      .where(
        and(
          eq(invoices.id, invoice.id),
          eq(invoices.tenantId, integration.tenantId),
        ),
      );
    await saveMapping(
      tx,
      integration.tenantId,
      integration.id,
      "order",
      entity.data.orderId,
      invoice.id,
      {
        version: orderMap.version,
        fingerprint: orderMap.fingerprint,
        metadata: {
          ...orderMap.metadata,
          fulfillmentStatus: entity.data.status,
          ...(entity.data.updatedAt
            ? { fulfillmentVersion: entity.data.updatedAt }
            : {}),
        },
      },
    );
    return "processed";
  }
  return "skipped";
}

export function classify(error: unknown): IntegrationError {
  if (error instanceof IntegrationError) return error;
  if (error instanceof Error && error.message === "unsupported_event")
    return new IntegrationError("unsupported_event");
  if (error instanceof Error && error.message === "Invalid provider object.")
    return new IntegrationError("validation");
  if (error instanceof Error && /insufficient stock/i.test(error.message))
    return new IntegrationError("stock_insufficient", true);
  if (
    error instanceof Error &&
    /cannot exceed|no paid|cancelled|remaining|refunded/i.test(error.message)
  )
    return new IntegrationError("financial_conflict");
  if (error && typeof error === "object" && "issues" in error)
    return new IntegrationError("validation");
  if (error instanceof ApiError && error.status === 400)
    return new IntegrationError("validation");
  const e = error as { code?: string; cause?: { code?: string } } | null;
  const code = e?.cause?.code ?? e?.code;
  if (code === "23505" || code === "40001" || code === "40P01")
    return new IntegrationError("conflict", true);
  return new IntegrationError("processing_error", true);
}

async function claimEvent(tenantId: number, eventId?: number) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(integrationEvents)
      .where(
        and(
          eq(integrationEvents.tenantId, tenantId),
          eventId ? eq(integrationEvents.id, eventId) : undefined,
          or(
            and(
              eq(integrationEvents.status, "queued"),
              lte(integrationEvents.runAfter, new Date()),
            ),
            and(
              eq(integrationEvents.status, "processing"),
              lte(integrationEvents.leaseExpiresAt, new Date()),
            ),
          ),
        ),
      )
      .orderBy(integrationEvents.id)
      .limit(1)
      .for("update", { skipLocked: true });
    if (!row) return null;
    const token = generateSecureToken(16);
    const [claimed] = await tx
      .update(integrationEvents)
      .set({
        status: "processing",
        attempts: row.attempts + 1,
        leaseToken: token,
        leaseExpiresAt: new Date(Date.now() + LEASE_MS),
      })
      .where(
        and(
          eq(integrationEvents.id, row.id),
          eq(integrationEvents.tenantId, tenantId),
        ),
      )
      .returning();
    return claimed;
  });
}
export async function processIntegrationEvent(
  tenantId: number,
  eventId?: number,
): Promise<IntegrationEvent | null> {
  const event = await claimEvent(tenantId, eventId);
  if (!event) return null;
  let outcome: "processed" | "skipped" = "processed";
  let failure: IntegrationError | null = null;
  try {
    await db.transaction(async (tx) => {
      const [integration] = await tx
        .select()
        .from(integrations)
        .where(
          and(
            eq(integrations.id, event.integrationId),
            eq(integrations.tenantId, tenantId),
          ),
        )
        .for("update");
      if (!integration || integration.status !== "active")
        throw new IntegrationError("disconnected");
      if (!event.payloadCiphertext)
        throw new IntegrationError("payload_expired");
      const plaintext = decryptSecret(event.payloadCiphertext);
      if (!plaintext) throw new IntegrationError("payload_expired");
      const entity = integrationEntitySchema.parse(JSON.parse(plaintext));
      outcome = await applyEntity(tx, integration, entity);
    });
  } catch (error) {
    failure = classify(error);
  }
  const [updated] = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(integrationEvents)
      .where(
        and(
          eq(integrationEvents.id, event.id),
          eq(integrationEvents.tenantId, tenantId),
          eq(integrationEvents.leaseToken, event.leaseToken!),
        ),
      )
      .for("update");
    if (!locked) return [];
    const terminal =
      !failure || !failure.retryable || event.attempts >= event.maxAttempts;
    const row = await tx
      .update(integrationEvents)
      .set({
        status: failure ? (terminal ? "failed" : "queued") : outcome,
        lastErrorCode:
          failure?.code ?? (outcome === "skipped" ? "duplicate" : null),
        payloadCiphertext:
          failure && terminal
            ? event.payloadCiphertext
            : failure
              ? event.payloadCiphertext
              : null,
        runAfter:
          failure && !terminal
            ? new Date(
                Date.now() +
                  retryDelay(event.attempts, failure.retryAfterSeconds) * 1000,
              )
            : new Date(),
        leaseToken: null,
        leaseExpiresAt: null,
        processedAt: terminal ? new Date() : null,
      })
      .where(
        and(
          eq(integrationEvents.id, event.id),
          eq(integrationEvents.tenantId, tenantId),
        ),
      )
      .returning();
    if (failure)
      await tx
        .update(integrations)
        .set({ lastErrorCode: failure.code, updatedAt: new Date() })
        .where(
          and(
            eq(integrations.id, event.integrationId),
            eq(integrations.tenantId, tenantId),
          ),
        );
    return row;
  });
  return updated ?? null;
}

export async function retryIntegrationEvent(
  tenantId: number,
  integrationId: number,
  eventId: number,
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(integrationEvents)
      .where(
        and(
          eq(integrationEvents.id, eventId),
          eq(integrationEvents.integrationId, integrationId),
          eq(integrationEvents.tenantId, tenantId),
        ),
      )
      .for("update");
    if (!row) return null;
    if (row.status !== "failed" || !row.payloadCiphertext)
      throw new IntegrationError("event_not_retryable");
    const [updated] = await tx
      .update(integrationEvents)
      .set({
        status: "queued",
        attempts: 0,
        runAfter: new Date(),
        leaseToken: null,
        leaseExpiresAt: null,
        processedAt: null,
        lastErrorCode: null,
      })
      .where(eq(integrationEvents.id, row.id))
      .returning();
    return updated;
  });
}

export async function queueSync(
  tenantId: number,
  integrationId: number,
  source: "manual" | "scheduled" = "manual",
) {
  return db.transaction(async (tx) => {
    const [integration] = await tx
      .select()
      .from(integrations)
      .where(
        and(
          eq(integrations.tenantId, tenantId),
          eq(integrations.id, integrationId),
        ),
      )
      .for("update");
    if (!integration || integration.status !== "active")
      throw new IntegrationError("disconnected");
    if (integration.mode !== "api")
      throw new IntegrationError("sync_not_supported");
    const [existing] = await tx
      .select()
      .from(integrationRuns)
      .where(
        and(
          eq(integrationRuns.tenantId, tenantId),
          eq(integrationRuns.integrationId, integrationId),
          inArray(integrationRuns.status, ["queued", "running"]),
        ),
      )
      .orderBy(desc(integrationRuns.id))
      .limit(1);
    if (existing) return { row: existing, existing: true };
    const [row] = await tx
      .insert(integrationRuns)
      .values({ tenantId, integrationId, source })
      .returning();
    return { row, existing: false };
  });
}

export async function scheduleIntegrations(tenantId: number) {
  const rows = await db
    .select()
    .from(integrations)
    .where(
      and(
        eq(integrations.tenantId, tenantId),
        eq(integrations.status, "active"),
        eq(integrations.mode, "api"),
        lte(integrations.nextSyncAt, new Date()),
      ),
    );
  for (const row of rows) {
    if (!row.syncIntervalMinutes) continue;
    await db.transaction(async (tx) => {
      const [locked] = await tx
        .select()
        .from(integrations)
        .where(
          and(eq(integrations.id, row.id), eq(integrations.tenantId, tenantId)),
        )
        .for("update", { skipLocked: true });
      if (!locked?.nextSyncAt || locked.nextSyncAt > new Date()) return;
      const [existing] = await tx
        .select()
        .from(integrationRuns)
        .where(
          and(
            eq(integrationRuns.tenantId, tenantId),
            eq(integrationRuns.integrationId, row.id),
            inArray(integrationRuns.status, ["queued", "running"]),
          ),
        )
        .limit(1);
      if (!existing)
        await tx
          .insert(integrationRuns)
          .values({ tenantId, integrationId: row.id, source: "scheduled" });
      await tx
        .update(integrations)
        .set({
          nextSyncAt: new Date(
            Date.now() + locked.syncIntervalMinutes * 60_000,
          ),
        })
        .where(eq(integrations.id, row.id));
    });
  }
}

function resourcesFrom(data: unknown, resource: Resource): unknown[] {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object") {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(obj[resource])) return obj[resource];
    if (resource === "stock" && Array.isArray(obj.inventory_levels))
      return obj.inventory_levels;
    if (Array.isArray(obj.data)) return obj.data;
  }
  return [];
}
async function claimRun(tenantId: number) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(integrationRuns)
      .where(
        and(
          eq(integrationRuns.tenantId, tenantId),
          eq(integrationRuns.source, "manual"),
          or(
            and(
              eq(integrationRuns.status, "queued"),
              lte(integrationRuns.runAfter, new Date()),
            ),
            and(
              eq(integrationRuns.status, "running"),
              lte(integrationRuns.leaseExpiresAt, new Date()),
            ),
          ),
        ),
      )
      .orderBy(integrationRuns.id)
      .limit(1)
      .for("update", { skipLocked: true });
    if (row) return claimRunRow(tx, row);
    const [scheduled] = await tx
      .select()
      .from(integrationRuns)
      .where(
        and(
          eq(integrationRuns.tenantId, tenantId),
          eq(integrationRuns.source, "scheduled"),
          or(
            and(
              eq(integrationRuns.status, "queued"),
              lte(integrationRuns.runAfter, new Date()),
            ),
            and(
              eq(integrationRuns.status, "running"),
              lte(integrationRuns.leaseExpiresAt, new Date()),
            ),
          ),
        ),
      )
      .orderBy(integrationRuns.id)
      .limit(1)
      .for("update", { skipLocked: true });
    return scheduled ? claimRunRow(tx, scheduled) : null;
  });
}
async function claimRunRow(tx: Database, row: IntegrationRun) {
  const token = generateSecureToken(16);
  const [claimed] = await tx
    .update(integrationRuns)
    .set({
      status: "running",
      attempts: row.attempts + 1,
      leaseToken: token,
      leaseExpiresAt: new Date(Date.now() + LEASE_MS),
      startedAt: row.startedAt ?? new Date(),
    })
    .where(eq(integrationRuns.id, row.id))
    .returning();
  return claimed;
}

export async function advanceIntegrationRun(
  tenantId: number,
  options: { fetcher?: Fetcher; lookup?: Lookup } = {},
): Promise<IntegrationRun | null> {
  const run = await claimRun(tenantId);
  if (!run) return null;
  let failure: IntegrationError | null = null;
  let completed = false;
  let nextCursor: string | undefined;
  let nextPage: number | undefined;
  let resourceIndex = run.resourceIndex;
  try {
    const integration = await getIntegration(tenantId, run.integrationId);
    if (!integration || integration.status !== "active")
      throw new IntegrationError("disconnected");
    if (!integration.baseUrl) throw new IntegrationError("invalid_url");
    let credentials = credentialsOf(integration);
    if (!credentials) throw new IntegrationError("credentials_missing");
    const resource = integration.config.resources[run.resourceIndex] as
      | Resource
      | undefined;
    if (!resource) {
      completed = true;
    } else {
      if (
        credentials.expiresAt &&
        Date.parse(credentials.expiresAt) <= Date.now() + 60_000
      ) {
        credentials = await refreshAccessToken(credentials, options);
        await db
          .update(integrations)
          .set({
            credentialsCiphertext: encryptSecret(JSON.stringify(credentials)),
            credentialExpiresAt: credentials.expiresAt
              ? new Date(credentials.expiresAt)
              : null,
          })
          .where(
            and(
              eq(integrations.id, integration.id),
              eq(integrations.tenantId, tenantId),
            ),
          );
      }
      const cursor = run.cursorCiphertext
        ? (decryptSecret(run.cursorCiphertext) ?? undefined)
        : undefined;
      let page;
      try {
        page = await fetchProviderPage({
          provider: integration.provider,
          baseUrl: integration.baseUrl,
          credentials,
          resource,
          page: run.page,
          cursor,
          pageSize: integration.config.pageSize,
          locationId: integration.config.locationId,
          ...options,
        });
      } catch (error) {
        if (
          error instanceof IntegrationError &&
          error.code === "provider_auth" &&
          credentials.refreshToken &&
          credentials.tokenUrl
        ) {
          credentials = await refreshAccessToken(credentials, options);
          await db
            .update(integrations)
            .set({
              credentialsCiphertext: encryptSecret(JSON.stringify(credentials)),
              credentialExpiresAt: credentials.expiresAt
                ? new Date(credentials.expiresAt)
                : null,
            })
            .where(
              and(
                eq(integrations.id, integration.id),
                eq(integrations.tenantId, tenantId),
              ),
            );
          page = await fetchProviderPage({
            provider: integration.provider,
            baseUrl: integration.baseUrl,
            credentials,
            resource,
            page: run.page,
            cursor,
            pageSize: integration.config.pageSize,
            locationId: integration.config.locationId,
            ...options,
          });
        } else throw error;
      }
      const rawRows = resourcesFrom(page.data, resource);
      if (!Array.isArray(rawRows))
        throw new IntegrationError("provider_invalid");
      for (let i = 0; i < rawRows.length; i++) {
        const raw = rawRows[i];
        const entities = normalizeProvider(integration.provider, resource, raw);
        for (let j = 0; j < entities.length; j++) {
          const entity = entities[j];
          const id = entityId(entity);
          const key = `api:${resource}:${sha256(id)}:${sha256(JSON.stringify(entity))}`;
          await enqueueEvent({
            integration,
            entity,
            source: "api",
            eventKey: key,
            runId: run.id,
          });
        }
      }
      if (page.nextCursor || page.nextPage) {
        nextCursor = page.nextCursor;
        nextPage = page.nextPage;
      } else if (resourceIndex + 1 < integration.config.resources.length)
        resourceIndex += 1;
      else completed = true;
    }
  } catch (error) {
    failure = classify(error);
  }
  const [updated] = await db.transaction(async (tx) => {
    const [locked] = await tx
      .select()
      .from(integrationRuns)
      .where(
        and(
          eq(integrationRuns.id, run.id),
          eq(integrationRuns.tenantId, tenantId),
          eq(integrationRuns.leaseToken, run.leaseToken!),
        ),
      )
      .for("update");
    if (!locked) return [];
    const terminal =
      failure && (!failure.retryable || run.attempts >= MAX_EVENT_ATTEMPTS);
    const row = await tx
      .update(integrationRuns)
      .set({
        status: failure
          ? terminal
            ? "failed"
            : "queued"
          : completed
            ? "completed"
            : "queued",
        resourceIndex,
        page: nextPage ?? (nextCursor ? run.page + 1 : 1),
        cursorCiphertext: nextCursor ? encryptSecret(nextCursor) : null,
        runAfter:
          failure && !terminal
            ? new Date(
                Date.now() +
                  retryDelay(run.attempts, failure.retryAfterSeconds) * 1000,
              )
            : new Date(),
        leaseToken: null,
        leaseExpiresAt: null,
        lastErrorCode: failure?.code ?? null,
        finishedAt: completed || terminal ? new Date() : null,
        attempts: failure ? run.attempts : 0,
      })
      .where(eq(integrationRuns.id, run.id))
      .returning();
    if (completed || failure) {
      const [i] = await tx
        .select()
        .from(integrations)
        .where(
          and(
            eq(integrations.id, run.integrationId),
            eq(integrations.tenantId, tenantId),
          ),
        )
        .for("update");
      if (i)
        await tx
          .update(integrations)
          .set({
            lastSyncAt: completed ? new Date() : i.lastSyncAt,
            lastErrorCode: failure?.code ?? null,
            nextSyncAt:
              completed && i.syncIntervalMinutes
                ? new Date(Date.now() + i.syncIntervalMinutes * 60_000)
                : i.nextSyncAt,
            updatedAt: new Date(),
          })
          .where(eq(integrations.id, i.id));
    }
    return row;
  });
  return updated ?? null;
}

export async function runIntegrationWorker(
  limit = 25,
  options: { fetcher?: Fetcher; lookup?: Lookup; tenantLimit?: number } = {},
): Promise<number> {
  const tenantLimit =
    options.tenantLimit &&
    Number.isInteger(options.tenantLimit) &&
    options.tenantLimit > 0
      ? Math.min(options.tenantLimit, 100)
      : null;
  const due = await db.execute(
    tenantLimit
      ? sql`select tenant_id from public.opspilot_due_integration_tenants() order by random() limit ${tenantLimit}`
      : sql`select tenant_id from public.opspilot_due_integration_tenants()`,
  );
  let work = 0;
  for (const row of due.rows as { tenant_id: number }[]) {
    await withTenantScope({ tenantId: row.tenant_id }, async () => {
      await scheduleIntegrations(row.tenant_id);
      if (await advanceIntegrationRun(row.tenant_id, options)) work++;
      for (let i = 0; i < limit; i++) {
        const event = await processIntegrationEvent(row.tenant_id);
        if (!event) break;
        work++;
      }
      await reconcileCsvRuns(row.tenant_id);
    });
  }
  return work;
}

export async function reconcileCsvRuns(tenantId: number) {
  const runs = await db
    .select()
    .from(integrationRuns)
    .where(
      and(
        eq(integrationRuns.tenantId, tenantId),
        eq(integrationRuns.source, "csv"),
        inArray(integrationRuns.status, ["queued", "running"]),
      ),
    );
  for (const run of runs) {
    const result = await db.execute(
      sql`select count(*) filter (where status in ('queued','processing'))::int pending,count(*) filter (where status='failed')::int failed,count(*) filter (where status in ('processed','skipped'))::int successful from integration_events where tenant_id=${tenantId} and run_id=${run.id}`,
    );
    const counts = result.rows[0] as {
      pending: number;
      failed: number;
      successful: number;
    };
    if (Number(counts.pending) === 0)
      await db
        .update(integrationRuns)
        .set({
          status:
            Number(counts.failed) > 0 && Number(counts.successful) === 0
              ? "failed"
              : "completed",
          finishedAt: new Date(),
          lastErrorCode:
            Number(counts.failed) > 0 ? "csv_partial_failure" : null,
        })
        .where(
          and(
            eq(integrationRuns.id, run.id),
            eq(integrationRuns.tenantId, tenantId),
          ),
        );
  }
}

export async function eventCounts(
  tenantId: number,
  integrationId: number,
  runId?: number,
) {
  const result = await db.execute(
    sql`select count(*) filter (where status='processed')::int successful,count(*) filter (where status='skipped')::int skipped,count(*) filter (where status='failed')::int failed,count(*) filter (where status in ('queued','processing'))::int queued,count(*)::int total from integration_events where tenant_id=${tenantId} and integration_id=${integrationId} ${runId ? sql`and run_id=${runId}` : sql``}`,
  );
  const row = result.rows[0] as Record<string, number>;
  return {
    successful: Number(row.successful),
    skipped: Number(row.skipped),
    failed: Number(row.failed),
    queued: Number(row.queued),
    total: Number(row.total),
  };
}
