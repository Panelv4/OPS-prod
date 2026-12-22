import type { IntegrationProvider } from "@/db/schema";
import {
  decimalMinor,
  integrationEntitySchema,
  safeRate,
  type IntegrationEntity,
  type IntegrationItem,
  type IntegrationOrder,
} from "./model";

export type Resource = "products" | "customers" | "orders" | "stock";
export const SHOPIFY_VERSION = "2026-01";

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid provider object.");
  return value as Record<string, unknown>;
}
function str(value: unknown): string | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  if (typeof value === "string" || typeof value === "number")
    return String(value);
  return undefined;
}
function number(value: unknown): number | undefined {
  if (value === null || value === undefined || value === "") return undefined;
  const n =
    typeof value === "number"
      ? value
      : typeof value === "string"
        ? Number(value)
        : NaN;
  return Number.isFinite(n) ? n : undefined;
}
function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function date(value: unknown): string | undefined {
  const s = str(value);
  return s && Number.isFinite(Date.parse(s))
    ? s.includes("T")
      ? s
      : `${s}T00:00:00Z`
    : undefined;
}
function email(value: unknown): string | undefined {
  const s = str(value);
  return s?.includes("@") ? s : undefined;
}
function money(value: unknown): number {
  return decimalMinor(value ?? 0);
}
function nonnegative(value: unknown): number {
  return Math.max(0, money(value));
}
function kindFrom(topic: string): IntegrationEntity["kind"] | undefined {
  const key = topic.toLowerCase().replaceAll("/", ".").replaceAll("_", ".");
  if (
    key.startsWith("fulfillment.") ||
    key.includes(".fulfillment.") ||
    (key.includes("fulfillment") && !key.includes("order"))
  )
    return "fulfillment";
  if (
    key.startsWith("refund.") ||
    key.includes(".refund.") ||
    (key.includes("refund") && !key.includes("order"))
  )
    return "refund";
  if (key.startsWith("transaction.") || key.startsWith("transactions."))
    return "payment";
  if (
    key.startsWith("payment.") ||
    key.includes(".payment.") ||
    (key.includes("payment") && !key.includes("order"))
  )
    return "payment";
  if (key.includes("inventory") || key === "stock" || key.startsWith("stock."))
    return "stock";
  if (key.includes("order")) return "order";
  if (key.includes("product")) return "product";
  if (key.includes("customer")) return "customer";
  if (key === "fulfillment" || key === "refund" || key === "payment")
    return key as IntegrationEntity["kind"];
  return undefined;
}
function entity(
  kind: IntegrationEntity["kind"],
  data: unknown,
): IntegrationEntity {
  return integrationEntitySchema.parse({ kind, data });
}

function shopifyCustomer(value: unknown) {
  const c = object(value);
  const address =
    c.default_address && typeof c.default_address === "object"
      ? object(c.default_address)
      : {};
  return {
    id: str(c.id),
    email: email(c.email),
    name:
      [str(c.first_name), str(c.last_name)].filter(Boolean).join(" ") ||
      undefined,
    company: str(address.company) || undefined,
    phone: str(c.phone) || str(address.phone),
    address:
      [
        str(address.address1),
        str(address.address2),
        str(address.city),
        str(address.province),
        str(address.zip),
        str(address.country),
      ]
        .filter(Boolean)
        .join(", ") || undefined,
  };
}
function wooCustomer(value: unknown) {
  const c = object(value);
  const billing =
    c.billing && typeof c.billing === "object" ? object(c.billing) : {};
  return {
    id: str(c.id),
    email: email(c.email) || email(billing.email),
    name:
      [str(c.first_name), str(c.last_name)].filter(Boolean).join(" ") ||
      str(billing.first_name) ||
      undefined,
    company: str(billing.company),
    phone: str(billing.phone),
    address:
      [
        str(billing.address_1),
        str(billing.address_2),
        str(billing.city),
        str(billing.state),
        str(billing.postcode),
        str(billing.country),
      ]
        .filter(Boolean)
        .join(", ") || undefined,
  };
}
function shopifyProduct(value: unknown): IntegrationEntity[] {
  const p = object(value);
  const variants = array(p.variants);
  const productId = str(p.id);
  const baseName = str(p.title) || str(p.name) || "Product";
  if (!variants.length)
    return [
      entity("product", {
        id: productId,
        sku: str(p.sku),
        name: baseName,
        status:
          p.status === "active" ? "active" : p.status ? "inactive" : undefined,
      }),
    ];
  return variants.map((raw) => {
    const v = object(raw);
    const title = str(v.title);
    return entity("product", {
      id: str(v.id) ?? productId,
      sku: str(v.sku),
      name:
        variants.length > 1 && title && title !== "Default Title"
          ? `${baseName} – ${title}`
          : baseName,
      sellingPriceCents:
        v.price !== undefined ? nonnegative(v.price) : undefined,
      stock:
        v.inventory_quantity === undefined
          ? undefined
          : number(v.inventory_quantity),
      category: str(p.product_type),
      status:
        p.status === "active" ? "active" : p.status ? "inactive" : undefined,
      inventoryItemId: str(v.inventory_item_id),
    });
  });
}
function wooProduct(value: unknown): IntegrationEntity[] {
  const p = object(value);
  const categories = array(p.categories)
    .map((v) => str(object(v).name))
    .filter(Boolean);
  return [
    entity("product", {
      id: str(p.id),
      sku: str(p.sku),
      name: str(p.name) || "Product",
      sellingPriceCents:
        p.price !== undefined ? nonnegative(p.price) : undefined,
      stock: p.manage_stock === false ? undefined : number(p.stock_quantity),
      category: categories[0],
      status:
        p.status === "publish" ? "active" : p.status ? "inactive" : undefined,
    }),
  ];
}

function shopifyItems(value: unknown): IntegrationItem[] {
  return array(value).map((raw) => {
    const line = object(raw);
    const quantity = number(line.quantity) ?? 0;
    const price = nonnegative(line.price);
    const discount = nonnegative(line.total_discount);
    const tax = array(line.tax_lines).reduce<number>(
      (sum, v) => sum + nonnegative(object(v).price),
      0,
    );
    const rate = array(line.tax_lines).reduce<number>(
      (sum, v) => sum + (number(object(v).rate) ?? 0) * 10000,
      0,
    );
    return {
      id: str(line.id),
      productId: str(line.variant_id) ?? str(line.product_id),
      sku: str(line.sku),
      name: str(line.title) || str(line.name) || "Item",
      quantity,
      unitPriceCents: price,
      discountCents: discount,
      taxRateBps:
        rate > 0
          ? Math.round(rate)
          : safeRate(tax, quantity * price - discount),
    };
  });
}
function wooItems(value: unknown): IntegrationItem[] {
  return array(value).map((raw) => {
    const line = object(raw);
    const quantity = number(line.quantity) ?? 0;
    const gross = nonnegative(line.subtotal);
    const discount = Math.max(0, gross - nonnegative(line.total));
    const unit = quantity > 0 ? Math.round(gross / quantity) : 0;
    return {
      id: str(line.id),
      productId: str(
        line.variation_id && line.variation_id !== 0
          ? line.variation_id
          : line.product_id,
      ),
      sku: str(line.sku),
      name: str(line.name) || "Item",
      quantity,
      unitPriceCents: unit,
      discountCents: discount,
      taxRateBps: safeRate(nonnegative(line.total_tax), gross - discount),
    };
  });
}
function shopifyOrder(value: unknown): IntegrationOrder {
  const o = object(value);
  const items = shopifyItems(o.line_items);
  const discounts = nonnegative(o.total_discounts);
  const lineDiscounts = items.reduce<number>(
    (sum, line) => sum + line.discountCents,
    0,
  );
  const shipping = array(o.shipping_lines).reduce<number>(
    (sum, line) => sum + nonnegative(object(line).price),
    0,
  );
  const lineTax = array(o.line_items).reduce<number>(
    (sum, line) =>
      sum +
      array(object(line).tax_lines).reduce<number>(
        (n, tax) => n + nonnegative(object(tax).price),
        0,
      ),
    0,
  );
  const totalTax = nonnegative(o.total_tax);
  const shippingTax = Math.max(0, totalTax - lineTax);
  const fs = str(o.financial_status) ?? "pending";
  const fulfillment = str(o.fulfillment_status) ?? "unfulfilled";
  const refunds = array(o.refunds).flatMap((raw) => {
    const r = object(raw);
    const transactions = array(r.transactions).filter(
      (v) =>
        object(v).kind === "refund" &&
        (!object(v).status || object(v).status === "success"),
    );
    const amount = transactions.reduce<number>(
      (sum, v) => sum + nonnegative(object(v).amount),
      0,
    );
    return amount
      ? [
          {
            id: str(r.id),
            amountCents: amount,
            date: date(r.created_at),
            status: "succeeded" as const,
            reason: str(r.note),
          },
        ]
      : [];
  });
  const customer = o.customer
    ? shopifyCustomer(o.customer)
    : o.email
      ? { email: email(o.email), name: str(o.contact_email) }
      : undefined;
  return {
    id: str(o.id) ?? "",
    orderNumber: str(o.name) ?? str(o.order_number),
    customer:
      (customer && "id" in customer && customer.id) || customer?.email
        ? customer
        : undefined,
    items,
    status: o.cancelled_at ? "cancelled" : "confirmed",
    financialStatus: [
      "pending",
      "authorized",
      "paid",
      "partially_paid",
      "refunded",
      "partially_refunded",
      "voided",
      "failed",
    ].includes(fs)
      ? (fs as IntegrationOrder["financialStatus"])
      : "pending",
    fulfillmentStatus: [
      "unfulfilled",
      "partial",
      "fulfilled",
      "cancelled",
      "returned",
      "unknown",
    ].includes(fulfillment)
      ? (fulfillment as IntegrationOrder["fulfillmentStatus"])
      : "unknown",
    currency: str(o.currency),
    issueDate: date(o.created_at),
    updatedAt: date(o.updated_at),
    orderDiscountCents: Math.max(0, discounts - lineDiscounts),
    shippingCents: shipping,
    shippingTaxCents: shippingTax,
    totalCents:
      o.total_price !== undefined ? nonnegative(o.total_price) : undefined,
    payments: [],
    refunds,
  };
}
function wooOrder(value: unknown): IntegrationOrder {
  const o = object(value);
  const items = wooItems(o.line_items);
  const status = str(o.status) ?? "pending";
  const lineTax = array(o.line_items).reduce<number>(
    (sum, line) => sum + nonnegative(object(line).total_tax),
    0,
  );
  const shippingTax = Math.max(0, nonnegative(o.total_tax) - lineTax);
  const refunds = array(o.refunds).flatMap((raw) => {
    const r = object(raw);
    const amount = Math.abs(money(r.total));
    return amount
      ? [
          {
            id: str(r.id),
            amountCents: amount,
            date: date(r.date_created_gmt) ?? date(r.date_created),
            reason: str(r.reason),
            status: "succeeded" as const,
          },
        ]
      : [];
  });
  const paid = Boolean(
    str(o.date_paid) || str(o.date_paid_gmt) || str(o.transaction_id),
  );
  const financialStatus =
    status === "refunded"
      ? "refunded"
      : paid
        ? "paid"
        : status === "failed" || status === "cancelled"
          ? "failed"
          : "pending";
  const billing =
    o.billing && typeof o.billing === "object" ? object(o.billing) : {};
  const customerId =
    str(o.customer_id) === "0" ? undefined : str(o.customer_id);
  const customerEmail = email(billing.email);
  return {
    id: str(o.id) ?? "",
    orderNumber: str(o.number),
    customer:
      customerId || customerEmail
        ? {
            id: customerId,
            email: customerEmail,
            name:
              [str(billing.first_name), str(billing.last_name)]
                .filter(Boolean)
                .join(" ") || undefined,
            company: str(billing.company),
            phone: str(billing.phone),
            address:
              [
                str(billing.address_1),
                str(billing.address_2),
                str(billing.city),
                str(billing.state),
                str(billing.postcode),
                str(billing.country),
              ]
                .filter(Boolean)
                .join(", ") || undefined,
          }
        : undefined,
    items,
    status: [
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
    ].includes(status)
      ? (status as IntegrationOrder["status"])
      : status === "on-hold"
        ? "on_hold"
        : "unknown",
    financialStatus,
    fulfillmentStatus:
      status === "completed"
        ? "fulfilled"
        : status === "cancelled"
          ? "cancelled"
          : status === "refunded"
            ? "returned"
            : "unfulfilled",
    currency: str(o.currency),
    issueDate: date(o.date_created_gmt) ?? date(o.date_created),
    updatedAt: date(o.date_modified_gmt) ?? date(o.date_modified),
    orderDiscountCents: Math.max(
      0,
      nonnegative(o.discount_total) -
        items.reduce<number>((sum, line) => sum + line.discountCents, 0),
    ),
    shippingCents: nonnegative(o.shipping_total),
    shippingTaxCents: shippingTax,
    totalCents: o.total !== undefined ? nonnegative(o.total) : undefined,
    payments: paid
      ? [
          {
            id: str(o.transaction_id) || `order:${str(o.id)}:paid`,
            amountCents: nonnegative(o.total),
            method: str(o.payment_method_title) || str(o.payment_method),
            date: date(o.date_paid_gmt) ?? date(o.date_paid),
            status: "succeeded",
          },
        ]
      : [],
    refunds,
  };
}

function customEntity(
  kind: IntegrationEntity["kind"],
  raw: unknown,
): IntegrationEntity[] {
  const data = object(raw);
  if (kind === "order") {
    const o =
      data.order && typeof data.order === "object" ? object(data.order) : data;
    return [entity(kind, o)];
  }
  if (kind === "payment" || kind === "refund") {
    const nested =
      data[kind] && typeof data[kind] === "object" ? data[kind] : data;
    return [
      entity(kind, { orderId: data.orderId ?? data.order_id, [kind]: nested }),
    ];
  }
  if (kind === "fulfillment")
    return [
      entity(kind, {
        orderId: data.orderId ?? data.order_id,
        status: data.status ?? data.fulfillmentStatus,
        updatedAt: data.updatedAt,
      }),
    ];
  return [entity(kind, data)];
}

export function normalizeProvider(
  provider: IntegrationProvider,
  topic: string,
  payload: unknown,
): IntegrationEntity[] {
  const value = object(payload);
  const wrapper =
    value.data && typeof value.data === "object" ? object(value.data) : value;
  const kind = kindFrom(topic || str(value.event) || str(value.type) || "");
  if (!kind) throw new Error("unsupported_event");
  if (provider === "custom" || provider === "csv")
    return customEntity(kind, wrapper);
  if (provider === "shopify") {
    if (kind === "product") return shopifyProduct(wrapper);
    if (kind === "customer") return [entity(kind, shopifyCustomer(wrapper))];
    if (kind === "order") return [entity(kind, shopifyOrder(wrapper))];
    if (kind === "stock")
      return [
        entity(kind, {
          id: str(wrapper.id),
          productId: str(wrapper.inventory_item_id),
          locationId: str(wrapper.location_id),
          quantity: number(wrapper.available),
          updatedAt: date(wrapper.updated_at),
        }),
      ];
    if (kind === "refund") {
      const transactions = array(wrapper.transactions).filter(
        (v) =>
          object(v).kind === "refund" &&
          (!object(v).status || object(v).status === "success"),
      );
      const amount =
        wrapper.amount !== undefined
          ? nonnegative(wrapper.amount)
          : transactions.reduce<number>(
              (sum, v) => sum + nonnegative(object(v).amount),
              0,
            );
      return [
        entity(kind, {
          orderId: str(wrapper.order_id),
          refund: {
            id: str(wrapper.id),
            amountCents: amount,
            date: date(wrapper.created_at),
            status: "succeeded",
            reason: str(wrapper.note),
          },
        }),
      ];
    }
    if (kind === "fulfillment")
      return [
        entity(kind, {
          orderId: str(wrapper.order_id),
          status:
            wrapper.status === "cancelled"
              ? "cancelled"
              : wrapper.status === "success"
                ? "fulfilled"
                : "partial",
          updatedAt: date(wrapper.updated_at),
        }),
      ];
    if (kind === "payment") {
      if (wrapper.kind === "refund")
        return [
          entity("refund", {
            orderId: str(wrapper.order_id),
            refund: {
              id: str(wrapper.id),
              amountCents: nonnegative(wrapper.amount),
              status: wrapper.status === "success" ? "succeeded" : "pending",
              date: date(wrapper.created_at),
              method: str(wrapper.gateway),
            },
          }),
        ];
      return [
        entity(kind, {
          orderId: str(wrapper.order_id),
          payment: {
            id: str(wrapper.id),
            amountCents: nonnegative(wrapper.amount),
            status: wrapper.status === "success" ? "succeeded" : "pending",
            date: date(wrapper.created_at),
            method: str(wrapper.gateway),
          },
        }),
      ];
    }
  }
  if (provider === "woocommerce") {
    if (kind === "product") return wooProduct(wrapper);
    if (kind === "customer") return [entity(kind, wooCustomer(wrapper))];
    if (kind === "order") return [entity(kind, wooOrder(wrapper))];
    if (kind === "refund")
      return [
        entity(kind, {
          orderId: str(wrapper.order_id) ?? str(wrapper.parent_id),
          refund: {
            id: str(wrapper.id),
            amountCents: Math.abs(money(wrapper.amount ?? wrapper.total)),
            date: date(wrapper.date_created_gmt) ?? date(wrapper.date_created),
            status: "succeeded",
            reason: str(wrapper.reason),
          },
        }),
      ];
    if (kind === "stock")
      return [
        entity(kind, {
          id: str(wrapper.id),
          productId: str(wrapper.product_id) ?? str(wrapper.id),
          sku: str(wrapper.sku),
          quantity: number(wrapper.stock_quantity),
          updatedAt: date(wrapper.date_modified_gmt),
        }),
      ];
  }
  throw new Error("unsupported_event");
}

export function providerTopic(
  provider: IntegrationProvider,
  headers: Headers,
  payload: unknown,
): string {
  const v =
    payload && typeof payload === "object"
      ? (payload as Record<string, unknown>)
      : {};
  if (provider === "shopify") return headers.get("x-shopify-topic") || "";
  if (provider === "woocommerce")
    return headers.get("x-wc-webhook-topic") || "";
  return (
    headers.get("x-opspilot-event-type") || str(v.event) || str(v.type) || ""
  );
}

export function providerEventId(
  provider: IntegrationProvider,
  headers: Headers,
): string | null {
  const value =
    provider === "shopify"
      ? headers.get("x-shopify-webhook-id")
      : provider === "woocommerce"
        ? headers.get("x-wc-webhook-delivery-id")
        : headers.get("x-opspilot-event-id");
  return value && value.length <= 160 ? value : null;
}
