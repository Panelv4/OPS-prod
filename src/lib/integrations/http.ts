import { NextResponse } from "next/server";
import { handleApiError } from "@/lib/auth";
import { requestOrigin } from "@/lib/http";
import { IntegrationError } from "./security";

const statuses: Record<string, number> = {
  invalid_url: 400,
  invalid_redirect: 400,
  unsupported_event: 400,
  validation: 400,
  csv_invalid: 400,
  csv_empty: 400,
  csv_too_large: 413,
  csv_too_many_rows: 400,
  csv_duplicate_headers: 400,
  csv_mapping_invalid: 400,
  csv_mapping_required: 400,
  currency_mismatch: 400,
  order_total_mismatch: 400,
  shipping_tax_without_base: 400,
  customer_required: 400,
  product_ambiguous: 409,
  product_missing: 409,
  order_missing: 409,
  stock_insufficient: 409,
  payload_expired: 410,
  conflict: 409,
  processing_error: 500,
  order_items_locked: 409,
  order_cancelled: 409,
  order_not_invoice: 409,
  payment_exceeds_balance: 409,
  refund_exceeds_payment: 409,
  refund_without_payment: 409,
  financial_conflict: 409,
  event_not_retryable: 409,
  sync_not_supported: 400,
  credentials_missing: 400,
  credentials_expired: 409,
  credentials_unavailable: 503,
  provider_auth: 401,
  provider_invalid: 502,
  provider_dns: 502,
  provider_network: 502,
  provider_unavailable: 503,
  provider_rate_limited: 429,
  provider_payload_large: 413,
  disconnected: 409,
};
const messages: Record<string, string> = {
  invalid_url:
    "Use a public HTTPS URL without credentials, query parameters or a nonstandard port.",
  invalid_redirect: "Provider redirect is not allowed.",
  unsupported_event: "Unsupported integration event.",
  validation: "Invalid integration payload or field mapping.",
  csv_invalid:
    "Invalid CSV. Quote fields containing commas and use consistent columns.",
  csv_empty: "CSV must contain a header and at least one data row.",
  csv_too_large: "CSV exceeds 64 KB.",
  csv_too_many_rows: "CSV supports at most 200 data rows.",
  csv_duplicate_headers: "CSV headers must be unique.",
  csv_mapping_invalid: "CSV mapping contains an unknown field or header.",
  csv_mapping_required: "Map all required fields for this import.",
  currency_mismatch: "Order currency must match the workspace currency.",
  order_total_mismatch: "Order line totals do not match the declared total.",
  shipping_tax_without_base: "Shipping tax requires a shipping amount.",
  customer_required: "Customer email or an allowed guest identity is required.",
  product_ambiguous: "Multiple products match this name. Supply a SKU.",
  product_missing:
    "The referenced product is not available; sync the catalog first.",
  order_missing: "The referenced order has not been imported yet.",
  stock_insufficient: "Insufficient native stock; restock and retry the event.",
  payload_expired: "The encrypted event payload is no longer available.",
  conflict: "The operation conflicted with another update; retry safely.",
  processing_error:
    "Integration processing failed; check event logs and retry.",
  order_items_locked:
    "Order items cannot change after stock or payment has been posted.",
  order_cancelled: "This order is cancelled.",
  order_not_invoice: "Only confirmed invoices accept payments.",
  payment_exceeds_balance: "Payment exceeds the remaining invoice balance.",
  refund_exceeds_payment: "Refund exceeds the paid amount.",
  refund_without_payment: "Refund requires a prior payment.",
  financial_conflict:
    "The financial operation conflicts with existing records.",
  event_not_retryable:
    "Only failed events with retained payloads can be retried.",
  sync_not_supported: "Manual sync is available for API integrations only.",
  credentials_missing: "API credentials are required.",
  credentials_expired: "API credentials expired; refresh or replace them.",
  credentials_unavailable:
    "Stored credentials could not be read; reconfigure the integration.",
  provider_auth:
    "Provider rejected authentication. Update credentials or permissions.",
  provider_invalid: "Provider returned an invalid response.",
  provider_dns: "Provider hostname could not be resolved.",
  provider_network: "Provider network request failed.",
  provider_unavailable: "Provider is temporarily unavailable.",
  provider_rate_limited: "Provider rate limit reached.",
  provider_payload_large: "Provider response exceeds the size limit.",
  disconnected: "Integration is disconnected.",
};
export function integrationError(error: unknown): NextResponse {
  if (error instanceof IntegrationError)
    return NextResponse.json(
      {
        error: messages[error.code] ?? "Integration operation failed.",
        code: error.code,
      },
      {
        status: statuses[error.code] ?? 500,
        headers: error.retryAfterSeconds
          ? { "Retry-After": String(error.retryAfterSeconds) }
          : undefined,
      },
    );
  return handleApiError(error);
}
export function originFor(request: Request) {
  return requestOrigin(request);
}
