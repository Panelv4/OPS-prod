import { z } from "zod";
import type { IntegrationConfig, IntegrationProvider } from "@/db/schema";

const identifier = z
  .union([z.string(), z.number().int()])
  .transform((value) => String(value).trim())
  .pipe(z.string().min(1).max(160));
const optionalId = identifier.optional().nullable();
const text = (max: number) => z.string().trim().max(max);
const email = z.string().trim().toLowerCase().email().max(150);
const minor = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const quantity = z.number().int().min(1).max(2_147_483_647);
const sku = text(120).transform((value) => value.toUpperCase());
const currency = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z]{3}$/);
const date = z
  .string()
  .trim()
  .refine(
    (value) =>
      /^\d{4}-\d{2}-\d{2}(?:$|T)/.test(value) &&
      Number.isFinite(Date.parse(value)),
    "Invalid date",
  );

export const integrationConfigSchema = z
  .object({
    stockMode: z.enum(["orders", "external", "off"]).default("orders"),
    updateExisting: z.boolean().default(false),
    allowGuest: z.boolean().default(true),
    pageSize: z.number().int().min(1).max(100).default(50),
    resources: z
      .array(z.enum(["products", "customers", "orders", "stock"]))
      .min(1)
      .max(4)
      .default(["products", "customers", "orders"]),
    locationId: z.string().trim().min(1).max(100).optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (new Set(value.resources).size !== value.resources.length)
      ctx.addIssue({
        code: "custom",
        path: ["resources"],
        message: "Duplicate resources are not allowed.",
      });
  });
export const integrationConfigPatchSchema = z
  .object({
    stockMode: z.enum(["orders", "external", "off"]).optional(),
    updateExisting: z.boolean().optional(),
    allowGuest: z.boolean().optional(),
    pageSize: z.number().int().min(1).max(100).optional(),
    resources: z
      .array(z.enum(["products", "customers", "orders", "stock"]))
      .min(1)
      .max(4)
      .optional(),
    locationId: z.string().trim().min(1).max(100).optional(),
  })
  .strict();
export const defaultIntegrationConfig = (): IntegrationConfig =>
  integrationConfigSchema.parse({});

export const credentialsSchema = z
  .object({
    accessToken: z.string().trim().min(1).max(2048).optional(),
    consumerKey: z.string().trim().min(1).max(2048).optional(),
    consumerSecret: z.string().trim().min(1).max(2048).optional(),
    refreshToken: z.string().trim().min(1).max(2048).optional(),
    tokenUrl: z.string().trim().url().max(2048).optional(),
    clientId: z.string().trim().min(1).max(2048).optional(),
    clientSecret: z.string().trim().min(1).max(2048).optional(),
    expiresAt: z.iso.datetime({ offset: true }).optional(),
  })
  .strict();
export type IntegrationCredentials = z.infer<typeof credentialsSchema>;

export const integrationCustomerSchema = z
  .object({
    id: optionalId,
    email: email.optional().nullable(),
    name: text(120).optional().nullable(),
    company: text(160).optional().nullable(),
    phone: text(40).optional().nullable(),
    address: text(300).optional().nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.id && !value.email)
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: "Customer id or email is required.",
      });
  });
export type IntegrationCustomer = z.infer<typeof integrationCustomerSchema>;

export const integrationProductSchema = z
  .object({
    id: optionalId,
    sku: sku.optional().nullable(),
    name: text(200).min(1),
    sellingPriceCents: minor.optional().nullable(),
    stock: z.number().int().min(0).max(2_147_483_647).optional().nullable(),
    category: text(100).optional().nullable(),
    inventoryItemId: optionalId,
    status: z.enum(["active", "inactive"]).optional().nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.id && !value.sku)
      ctx.addIssue({
        code: "custom",
        path: ["sku"],
        message: "Product id or SKU is required.",
      });
  });
export type IntegrationProduct = z.infer<typeof integrationProductSchema>;

export const integrationStockSchema = z
  .object({
    id: optionalId,
    productId: optionalId,
    sku: sku.optional().nullable(),
    locationId: optionalId,
    quantity: z.number().int().min(0).max(2_147_483_647),
    updatedAt: date.optional().nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (!value.productId && !value.sku)
      ctx.addIssue({
        code: "custom",
        path: ["sku"],
        message: "Stock requires a product id or SKU.",
      });
  });
export type IntegrationStock = z.infer<typeof integrationStockSchema>;

export const integrationPaymentSchema = z
  .object({
    id: optionalId,
    amountCents: minor.refine((value) => value > 0, "Payment must be positive"),
    method: text(50).optional().nullable(),
    date: date.optional().nullable(),
    status: z.enum(["succeeded", "pending", "failed"]).optional().nullable(),
  })
  .strict();
export type IntegrationPayment = z.infer<typeof integrationPaymentSchema>;

export const integrationRefundSchema = integrationPaymentSchema
  .extend({ reason: text(300).optional().nullable() })
  .strict();
export type IntegrationRefund = z.infer<typeof integrationRefundSchema>;

export const integrationItemSchema = z
  .object({
    id: optionalId,
    productId: optionalId,
    sku: sku.optional().nullable(),
    name: text(200).min(1),
    quantity,
    unitPriceCents: minor,
    discountCents: minor.default(0),
    taxRateBps: z.number().int().min(0).max(10000).default(0),
  })
  .strict();
export type IntegrationItem = z.infer<typeof integrationItemSchema>;

export const integrationOrderSchema = z
  .object({
    id: identifier,
    orderNumber: text(160).optional().nullable(),
    customer: integrationCustomerSchema.optional().nullable(),
    items: z.array(integrationItemSchema).min(1).max(500),
    status: z
      .enum([
        "draft",
        "pending",
        "confirmed",
        "processing",
        "completed",
        "cancelled",
        "failed",
        "on_hold",
        "refunded",
        "unknown",
      ])
      .default("confirmed"),
    financialStatus: z
      .enum([
        "pending",
        "authorized",
        "paid",
        "partially_paid",
        "refunded",
        "partially_refunded",
        "voided",
        "failed",
      ])
      .default("pending"),
    fulfillmentStatus: z
      .enum([
        "unfulfilled",
        "partial",
        "fulfilled",
        "cancelled",
        "returned",
        "unknown",
      ])
      .default("unfulfilled"),
    currency: currency.optional().nullable(),
    issueDate: date.optional().nullable(),
    updatedAt: date.optional().nullable(),
    orderDiscountCents: minor.default(0),
    shippingCents: minor.default(0),
    shippingTaxCents: minor.default(0),
    totalCents: minor.optional().nullable(),
    paidAmountCents: minor.optional().nullable(),
    payments: z.array(integrationPaymentSchema).max(100).default([]),
    refunds: z.array(integrationRefundSchema).max(100).default([]),
  })
  .strict();
export type IntegrationOrder = z.infer<typeof integrationOrderSchema>;

export const integrationEntitySchema = z.discriminatedUnion("kind", [
  z
    .object({ kind: z.literal("customer"), data: integrationCustomerSchema })
    .strict(),
  z
    .object({ kind: z.literal("product"), data: integrationProductSchema })
    .strict(),
  z.object({ kind: z.literal("stock"), data: integrationStockSchema }).strict(),
  z.object({ kind: z.literal("order"), data: integrationOrderSchema }).strict(),
  z
    .object({
      kind: z.literal("payment"),
      data: z
        .object({ orderId: identifier, payment: integrationPaymentSchema })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("refund"),
      data: z
        .object({ orderId: identifier, refund: integrationRefundSchema })
        .strict(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("fulfillment"),
      data: z
        .object({
          orderId: identifier,
          status: z.enum([
            "unfulfilled",
            "partial",
            "fulfilled",
            "cancelled",
            "returned",
            "unknown",
          ]),
          updatedAt: date.optional().nullable(),
        })
        .strict(),
    })
    .strict(),
]);
export type IntegrationEntity = z.infer<typeof integrationEntitySchema>;

export function decimalMinor(value: unknown, fallback = 0): number {
  if (value === undefined || value === null || value === "") return fallback;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Invalid amount.");
    return decimalMinor(value.toString(), fallback);
  }
  if (
    typeof value !== "string" ||
    !/^[-+]?\d+(?:\.\d{1,2})?$/.test(value.trim())
  )
    throw new Error("Amount must have at most two decimal places.");
  const sign = value.trim().startsWith("-") ? -1 : 1;
  const [whole, fraction = ""] = value.trim().replace(/^[+-]/, "").split(".");
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  if (!Number.isSafeInteger(cents))
    throw new Error("Amount exceeds supported precision.");
  return sign * cents;
}

export function safeRate(taxCents: number, baseCents: number): number {
  if (baseCents <= 0 || taxCents <= 0) return 0;
  return Math.round((taxCents * 10000) / baseCents);
}

export function entityId(entity: IntegrationEntity): string {
  if (entity.kind === "order") return entity.data.id;
  if (entity.kind === "customer")
    return String(entity.data.id ?? entity.data.email ?? "");
  if (entity.kind === "product")
    return String(entity.data.id ?? entity.data.sku ?? "");
  if (entity.kind === "stock")
    return String(
      entity.data.id ??
        `${entity.data.productId ?? entity.data.sku}:${entity.data.locationId ?? "default"}`,
    );
  if (entity.kind === "payment")
    return `${entity.data.orderId}:${entity.data.payment.id ?? entity.data.payment.date ?? "payment"}`;
  if (entity.kind === "refund")
    return `${entity.data.orderId}:${entity.data.refund.id ?? entity.data.refund.date ?? "refund"}`;
  return entity.data.orderId;
}

export function providerLabel(provider: IntegrationProvider): string {
  return {
    custom: "Custom website / backend",
    shopify: "Shopify",
    woocommerce: "WooCommerce",
    csv: "CSV import",
  }[provider];
}
