import { parse } from "csv-parse/sync";
import { z } from "zod";
import {
  decimalMinor,
  integrationEntitySchema,
  type IntegrationEntity,
} from "./model";
import { IntegrationError } from "./security";

export type CsvEntity = "orders" | "products" | "customers" | "stock";
export const CSV_FIELDS: Record<CsvEntity, string[]> = {
  orders: [
    "orderId",
    "orderNumber",
    "customerId",
    "customerEmail",
    "customerName",
    "customerCompany",
    "customerPhone",
    "customerAddress",
    "lineId",
    "sku",
    "productId",
    "itemName",
    "quantity",
    "unitPrice",
    "unitPriceCents",
    "discount",
    "taxRateBps",
    "currency",
    "status",
    "financialStatus",
    "fulfillmentStatus",
    "issueDate",
    "updatedAt",
    "total",
    "paidAmount",
    "paymentId",
    "paymentAmount",
    "paymentMethod",
    "refundId",
    "refundAmount",
    "shipping",
    "shippingTax",
    "orderDiscount",
  ],
  products: [
    "productId",
    "sku",
    "name",
    "sellingPrice",
    "sellingPriceCents",
    "stock",
    "category",
    "status",
  ],
  customers: ["customerId", "email", "name", "company", "phone", "address"],
  stock: ["productId", "sku", "quantity", "locationId", "updatedAt"],
};
export const CSV_REQUIRED: Record<CsvEntity, string[]> = {
  orders: ["orderId", "quantity"],
  products: ["name"],
  customers: ["name", "email"],
  stock: ["quantity"],
};
export type CsvMapping = Record<string, string>;
export interface CsvPreview {
  headers: string[];
  rows: { row: number; entity: IntegrationEntity }[];
  errors: { row: number; field: string; message: string }[];
  invalidRows: number[];
  validCount: number;
  invalidCount: number;
  total: number;
}

function value(
  row: Record<string, string>,
  mapping: CsvMapping,
  key: string,
): string | undefined {
  const header = mapping[key];
  return header && row[header] !== undefined && row[header] !== ""
    ? row[header]
    : undefined;
}
function int(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^-?\d+$/.test(value)) throw new Error("Must be an integer.");
  return Number(value);
}
function money(value: string | undefined): number | undefined {
  return value === undefined ? undefined : decimalMinor(value);
}
function mapped(row: Record<string, string>, mapping: CsvMapping, key: string) {
  return value(row, mapping, key);
}

function normalizeRow(
  entity: CsvEntity,
  row: Record<string, string>,
  mapping: CsvMapping,
): IntegrationEntity {
  const v = (key: string) => mapped(row, mapping, key);
  if (entity === "customers")
    return integrationEntitySchema.parse({
      kind: "customer",
      data: {
        id: v("customerId"),
        email: v("email"),
        name: v("name"),
        company: v("company"),
        phone: v("phone"),
        address: v("address"),
      },
    });
  if (entity === "products")
    return integrationEntitySchema.parse({
      kind: "product",
      data: {
        id: v("productId"),
        sku: v("sku"),
        name: v("name"),
        sellingPriceCents:
          int(v("sellingPriceCents")) ?? money(v("sellingPrice")),
        stock: int(v("stock")),
        category: v("category"),
        status: v("status"),
      },
    });
  if (entity === "stock")
    return integrationEntitySchema.parse({
      kind: "stock",
      data: {
        productId: v("productId"),
        sku: v("sku"),
        quantity: int(v("quantity")),
        locationId: v("locationId"),
        updatedAt: v("updatedAt"),
      },
    });
  const unitPriceCents = int(v("unitPriceCents")) ?? money(v("unitPrice"));
  const item = {
    id: v("lineId"),
    productId: v("productId"),
    sku: v("sku"),
    name: v("itemName") ?? v("sku") ?? "Item",
    quantity: int(v("quantity")),
    unitPriceCents,
    discountCents: money(v("discount")) ?? 0,
    taxRateBps: int(v("taxRateBps")) ?? 0,
  };
  const customer = {
    id: v("customerId"),
    email: v("customerEmail"),
    name: v("customerName"),
    company: v("customerCompany"),
    phone: v("customerPhone"),
    address: v("customerAddress"),
  };
  const paymentId = v("paymentId");
  const paymentAmount = money(v("paymentAmount"));
  const refundId = v("refundId");
  const refundAmount = money(v("refundAmount"));
  return integrationEntitySchema.parse({
    kind: "order",
    data: {
      id: v("orderId"),
      orderNumber: v("orderNumber"),
      customer: customer.id || customer.email ? customer : undefined,
      items: [item],
      status: v("status") ?? "confirmed",
      financialStatus: v("financialStatus") ?? "pending",
      fulfillmentStatus: v("fulfillmentStatus") ?? "unfulfilled",
      currency: v("currency"),
      issueDate: v("issueDate"),
      updatedAt: v("updatedAt"),
      totalCents: money(v("total")),
      paidAmountCents: money(v("paidAmount")),
      orderDiscountCents: money(v("orderDiscount")) ?? 0,
      shippingCents: money(v("shipping")) ?? 0,
      shippingTaxCents: money(v("shippingTax")) ?? 0,
      payments: paymentAmount
        ? [
            {
              id: paymentId,
              amountCents: paymentAmount,
              method: v("paymentMethod"),
              status: "succeeded",
            },
          ]
        : [],
      refunds: refundAmount
        ? [{ id: refundId, amountCents: refundAmount, status: "succeeded" }]
        : [],
    },
  });
}

export function csvHeaders(csv: string): string[] {
  if (Buffer.byteLength(csv, "utf8") > 64 * 1024)
    throw new IntegrationError("csv_too_large");
  try {
    const rows = parse(csv, {
      columns: false,
      trim: true,
      skip_empty_lines: true,
      bom: true,
      to: 1,
      max_record_size: 4096,
    }) as string[][];
    return rows[0]?.map((h) => h.trim()) ?? [];
  } catch {
    throw new IntegrationError("csv_invalid");
  }
}

export function previewCsv(
  csv: string,
  entity: CsvEntity,
  mapping: CsvMapping,
): CsvPreview {
  if (Buffer.byteLength(csv, "utf8") > 64 * 1024)
    throw new IntegrationError("csv_too_large");
  let raw: string[][];
  try {
    raw = parse(csv, {
      columns: false,
      trim: true,
      skip_empty_lines: true,
      bom: true,
      max_record_size: 4096,
      relax_column_count: false,
    }) as string[][];
  } catch {
    throw new IntegrationError("csv_invalid");
  }
  if (raw.length < 2) throw new IntegrationError("csv_empty");
  if (raw.length - 1 > 200) throw new IntegrationError("csv_too_many_rows");
  const headers = raw[0].map((h) => h.trim());
  if (new Set(headers).size !== headers.length)
    throw new IntegrationError("csv_duplicate_headers");
  const records = raw
    .slice(1)
    .map((values) =>
      Object.fromEntries(headers.map((h, i) => [h, values[i] ?? ""])),
    );
  for (const target of Object.keys(mapping))
    if (!CSV_FIELDS[entity].includes(target))
      throw new IntegrationError("csv_mapping_invalid");
  for (const header of Object.values(mapping))
    if (header && !headers.includes(header))
      throw new IntegrationError("csv_mapping_invalid");
  for (const target of CSV_REQUIRED[entity])
    if (!mapping[target]) throw new IntegrationError("csv_mapping_required");
  if (entity === "orders" && !mapping.unitPrice && !mapping.unitPriceCents)
    throw new IntegrationError("csv_mapping_required");
  if (
    entity === "orders" &&
    !mapping.sku &&
    !mapping.productId &&
    !mapping.itemName
  )
    throw new IntegrationError("csv_mapping_required");
  if (entity === "products" && !mapping.productId && !mapping.sku)
    throw new IntegrationError("csv_mapping_required");
  if (entity === "stock" && !mapping.productId && !mapping.sku)
    throw new IntegrationError("csv_mapping_required");
  const rows: CsvPreview["rows"] = [];
  const errors: CsvPreview["errors"] = [];
  const invalidRows = new Set<number>();
  const invalidOrders = new Set<string>();
  const grouped = new Map<
    string,
    { row: number; rows: number[]; entity: IntegrationEntity; invalid: boolean }
  >();
  for (let index = 0; index < records.length; index++) {
    const row = index + 2;
    try {
      const normalized = normalizeRow(entity, records[index], mapping);
      if (normalized.kind === "order") {
        const existing = grouped.get(normalized.data.id);
        if (existing && existing.entity.kind === "order") {
          const a = existing.entity.data;
          const b = normalized.data;
          const same = (left: unknown, right: unknown) =>
            JSON.stringify(left) === JSON.stringify(right);
          const provided = (field: string) =>
            Boolean(value(records[index], mapping, field));
          const firstProvided = (field: string) =>
            Boolean(value(records[existing.row - 2], mapping, field));
          const conflict =
            (a.customer && b.customer && !same(a.customer, b.customer)) ||
            (a.currency && b.currency && !same(a.currency, b.currency)) ||
            (firstProvided("status") &&
              provided("status") &&
              a.status !== b.status) ||
            (firstProvided("financialStatus") &&
              provided("financialStatus") &&
              a.financialStatus !== b.financialStatus) ||
            (firstProvided("fulfillmentStatus") &&
              provided("fulfillmentStatus") &&
              a.fulfillmentStatus !== b.fulfillmentStatus) ||
            (a.totalCents != null &&
              b.totalCents != null &&
              a.totalCents !== b.totalCents) ||
            (firstProvided("orderDiscount") &&
              provided("orderDiscount") &&
              a.orderDiscountCents !== b.orderDiscountCents) ||
            (firstProvided("shipping") &&
              provided("shipping") &&
              a.shippingCents !== b.shippingCents);
          if (existing.invalid) {
            invalidRows.add(row);
            existing.rows.push(row);
            continue;
          }
          if (conflict) {
            errors.push({
              row,
              field: "orderId",
              message:
                "Rows for the same order must have matching order/customer/totals.",
            });
            existing.rows.forEach((r) => invalidRows.add(r));
            existing.rows.forEach((r) => invalidRows.add(r));
            invalidRows.add(row);
            existing.invalid = true;
            continue;
          }
          if (!a.customer && b.customer) a.customer = b.customer;
          if (!a.currency && b.currency) a.currency = b.currency;
          if (!firstProvided("status") && provided("status"))
            a.status = b.status;
          if (!firstProvided("financialStatus") && provided("financialStatus"))
            a.financialStatus = b.financialStatus;
          if (
            !firstProvided("fulfillmentStatus") &&
            provided("fulfillmentStatus")
          )
            a.fulfillmentStatus = b.fulfillmentStatus;
          if (a.totalCents == null && b.totalCents != null)
            a.totalCents = b.totalCents;
          if (!firstProvided("orderDiscount") && provided("orderDiscount"))
            a.orderDiscountCents = b.orderDiscountCents;
          if (!firstProvided("shipping") && provided("shipping"))
            a.shippingCents = b.shippingCents;
          existing.rows.push(row);
          if (a.items.some((line) => line.id && line.id === b.items[0].id)) {
            errors.push({
              row,
              field: "lineId",
              message: "Duplicate line ID in the same order.",
            });
            existing.rows.forEach((r) => invalidRows.add(r));
            invalidRows.add(row);
            existing.invalid = true;
            continue;
          }
          a.items.push(...b.items);
          if (
            b.payments.length &&
            !a.payments.some(
              (p) =>
                p.id === b.payments[0].id &&
                p.amountCents === b.payments[0].amountCents,
            )
          )
            a.payments.push(...b.payments);
          if (
            b.refunds.length &&
            !a.refunds.some(
              (p) =>
                p.id === b.refunds[0].id &&
                p.amountCents === b.refunds[0].amountCents,
            )
          )
            a.refunds.push(...b.refunds);
        } else {
          const invalid = invalidOrders.has(normalized.data.id);
          if (invalid) invalidRows.add(row);
          grouped.set(normalized.data.id, {
            row,
            rows: [row],
            entity: normalized,
            invalid,
          });
        }
      } else rows.push({ row, entity: normalized });
    } catch (error) {
      invalidRows.add(row);
      if (entity === "orders" && mapping.orderId) {
        const orderId = value(records[index], mapping, "orderId");
        if (orderId) {
          invalidOrders.add(orderId);
          const group = grouped.get(orderId);
          if (group) {
            group.invalid = true;
            group.rows.forEach((r) => invalidRows.add(r));
          }
        }
      }
      if (error instanceof z.ZodError) {
        const issue = error.issues[0];
        errors.push({
          row,
          field: issue.path.join(".") || "row",
          message: issue.message,
        });
      } else
        errors.push({
          row,
          field: "row",
          message:
            error instanceof Error &&
            /amount|integer|decimal|precision/i.test(error.message)
              ? error.message
              : "Invalid row.",
        });
    }
  }
  for (const group of grouped.values())
    if (!group.invalid) rows.push({ row: group.row, entity: group.entity });
  return {
    headers,
    rows,
    errors,
    invalidRows: [...invalidRows].sort((a, b) => a - b),
    validCount: rows.length,
    invalidCount: invalidRows.size,
    total: records.length,
  };
}

export function autoMapping(entity: CsvEntity, headers: string[]): CsvMapping {
  const aliases: Record<string, string[]> = {
    orderId: ["order_id", "order id", "orderid", "id"],
    orderNumber: ["order_number", "order number"],
    customerId: ["customer_id", "customer id"],
    customerEmail: ["customer_email", "email"],
    customerName: ["customer_name"],
    customerCompany: ["customer_company", "company"],
    sku: ["sku", "product_sku"],
    productId: ["product_id", "product id"],
    itemName: ["item_name", "product_name", "name", "description"],
    quantity: ["quantity", "qty"],
    unitPrice: ["unit_price", "price"],
    unitPriceCents: ["unit_price_cents"],
    name: ["name", "product_name"],
    email: ["email"],
    stock: ["stock", "stock_quantity", "quantity"],
    sellingPrice: ["selling_price", "price"],
    sellingPriceCents: ["selling_price_cents"],
    status: ["status"],
    currency: ["currency"],
    financialStatus: ["financial_status"],
    fulfillmentStatus: ["fulfillment_status"],
    issueDate: ["issue_date", "date"],
    total: ["total", "total_price"],
    paidAmount: ["paid_amount"],
    paymentId: ["payment_id"],
    paymentAmount: ["payment_amount"],
    refundId: ["refund_id"],
    refundAmount: ["refund_amount"],
    shipping: ["shipping", "shipping_total"],
    shippingTax: ["shipping_tax"],
    orderDiscount: ["order_discount", "discount_total"],
    discount: ["discount", "line_discount"],
    taxRateBps: ["tax_rate_bps"],
    locationId: ["location_id"],
    updatedAt: ["updated_at"],
  };
  const mapping: CsvMapping = {};
  for (const field of CSV_FIELDS[entity]) {
    const match = headers.find((h) =>
      aliases[field]?.includes(h.toLowerCase().replaceAll("-", "_")),
    );
    if (match) mapping[field] = match;
  }
  return mapping;
}
