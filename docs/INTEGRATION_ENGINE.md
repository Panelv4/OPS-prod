# OpsPilot Integration Engine

The Integration Engine is an inbound commerce adapter for the existing OpsPilot workspace. It does not replace CRM, inventory, sales, finance, analytics, authentication or the existing Stripe subscription webhook. It is available at **Workspace → Integrations** (`/app/integrations`). The evidence-based implementation plan is in [INTEGRATION_ENGINE_PLAN.md](./INTEGRATION_ENGINE_PLAN.md).

## Supported integrations

| Provider | Inbound webhook | API polling | Mapping implemented |
| --- | --- | --- | --- |
| Custom website/backend | Yes, HMAC-SHA256 over exact bytes | Yes, bearer-token REST contract below | Customers, products, stock, orders/line items, payments, refunds, fulfillment |
| Shopify | Yes, `X-Shopify-Hmac-Sha256` (base64) | Yes, Admin REST `2026-01` | Orders, customers, products/variants, inventory levels (optional location), refunds, transactions and fulfillment |
| WooCommerce | Yes, `X-WC-Webhook-Signature` (base64) | Yes, REST v3, HTTP Basic consumer key/secret | Orders, customers, products and product stock; nested refunds when supplied |
| CSV | No | No | Mapped orders/line items, products, customers and stock; preview and per-row outcomes |

Shopify and WooCommerce were implemented against their official HTTP contracts and tested with deterministic local mocks. **No live Shopify or WooCommerce store credentials were available; no live provider success is claimed.** A real test store and least-privilege credentials are required to verify provider-specific permissions, topics, pagination and payload differences.

## Architecture and data flow

```text
Custom / Shopify / Woo webhook  ── raw HMAC + schema validation ──┐
CSV preview / confirm          ── mapping + schema validation ──┤
Shopify / Woo / custom API     ── paginated fetch + normalize ──┤
                                                               ▼
                                      encrypted integration_events queue
                                               │
                                      existing durable worker
                                      SKIP LOCKED + 2-minute lease
                                               │
                                      canonical entity + object mapping
                                               │
                    ┌──────────────────────────┼──────────────────────────┐
                    ▼                          ▼                          ▼
             CRM customers             native invoices/items          inventory products
             (email identity)          (order/payment/refund)         + stock movements
                                               │
                                               ▼
                                      immutable finance transactions
                                      + dashboard/report aggregates
```

- `integrations`: tenant-owned configuration, encrypted API credentials and webhook secret, endpoint-token hash/ciphertext, sync schedule and safe status.
- `integration_events`: encrypted queued canonical payload, raw-payload hash, delivery/event key, source, attempts, lease, safe status/error code and timestamps. Successful/skipped payloads are cleared; failed payloads remain encrypted for manual retry and are pruned after 30 days.
- `integration_runs`: durable API page checkpoints and CSV run IDs. API runs advance one page per worker iteration; cursor tokens are encrypted. Manual sync is queued; the worker must be running.
- `integration_objects`: tenant/integration-scoped external ID mappings for customers, products, orders, payments, refunds and stock. Natural SKU/email identity is tenant-wide. Replay, API polling and CSV use the same business mappings.
- `invoices.fulfillment_status`: nullable native field for `unfulfilled`, `partial`, `fulfilled`, `cancelled`, `returned` or `unknown`. Existing native invoices remain `NULL`; the Sales screen shows integration fulfillment when present.

## Business setup

1. Sign in as workspace owner/administrator. Open **Workspace → Integrations** and select a provider. `integrations:view` is available to owners/admins/managers; `integrations:manage` defaults to owners/admins.
2. Choose webhook, API polling, or CSV. For API mode enter a public HTTPS base URL and credentials. Shopify: `https://your-store.myshopify.com`; WooCommerce: `https://your-store.example` (the `/wp-json/wc/v3` suffix is accepted and normalized); custom: your API base, e.g. `https://api.example.com/v1`.
3. Configure stock authority:
   - `orders` (default): catalog snapshots initialize stock for new products; confirmed orders deduct native stock once. Existing product stock is not overwritten. Insufficient stock fails/retries and rolls back the whole event.
   - `external`: product/stock snapshots are authoritative; order events never deduct stock. Shopify inventory levels require a `locationId` and `read_inventory` scope. WooCommerce stock is read from products.
   - `off`: no stock mutation. Useful for service-only or externally managed inventory.
4. Configure currency to match the workspace. Integration order currency mismatch is rejected; no FX conversion is performed. Prices use integer minor units internally; provider decimal strings accept at most two decimal places.
5. For custom webhooks, save the generated signing secret shown once. For Shopify, enter the app shared secret used to sign webhooks; for WooCommerce, enter the secret configured on the Woo webhook. The URL is an endpoint identifier, not authentication by itself.
6. Register webhook topics in the provider/admin UI (automatic registration/OAuth installation is not implemented):
   - Shopify: `orders/create`, `orders/updated`, `orders/cancelled`, `orders/fulfilled`, `products/create`, `products/update`, `customers/create`, `customers/update`, `refunds/create`, `transactions/create` and optional `inventory_levels/update`.
   - WooCommerce: `order.created`, `order.updated`, `order.deleted`, `order.restored`, `product.created`, `product.updated`, `customer.created`, `customer.updated` (and stock changes via product updates).
   - Custom: send `order.created`, `order.updated`, `product.updated`, `customer.updated`, `stock.updated`, `payment.created`, `refund.created`, `fulfillment.updated` as event types.
7. API polling: default interval 15 minutes, `0` means manual only. The existing worker must run (`npm run worker`), or the authenticated scheduler endpoint below must be invoked by an external scheduler. Manual sync queues a run and returns 202; it does not perform network I/O inside the management request.
8. Use **Event logs** to inspect status, attempts and safe error codes; retry failed events after fixing stock, credentials or data. Disconnect revokes the endpoint and clears credentials; native data and logs remain. Reconnect generates a new endpoint token and, for custom, a new one-time signing secret.

## Custom webhook contract

`POST /api/integrations/webhooks/{token}` — public, unique per integration; no workspace cookie/CSRF. The endpoint token is 256-bit random, stored encrypted for authorized display and hashed for lookup. Authentication is HMAC-SHA256, not the URL token alone.

Headers:

```text
Content-Type: application/json
X-OpsPilot-Event-Type: order.created
X-OpsPilot-Event-ID: unique-delivery-id
X-OpsPilot-Signature: sha256=<64 lowercase hex characters>
```

Compute the HMAC over the **exact raw request bytes** (do not reserialize JSON before signing). `X-OpsPilot-Event-ID` is optional; without it, the engine hashes topic + exact raw bytes. Reusing a delivery ID returns duplicate and does not apply changed data; send a new ID for a new delivery/update.

Example: two Fans and one Bulb (INR 250.00):

```json
{
  "event": "order.created",
  "data": {
    "id": "web-1001",
    "orderNumber": "WEB-1001",
    "customer": { "id": "customer-42", "email": "buyer@example.test", "name": "Sample Buyer" },
    "items": [
      { "sku": "FAN", "name": "Fan", "quantity": 2, "unitPriceCents": 10000 },
      { "sku": "BULB", "name": "Bulb", "quantity": 1, "unitPriceCents": 5000 }
    ],
    "status": "confirmed",
    "financialStatus": "paid",
    "fulfillmentStatus": "unfulfilled",
    "currency": "INR",
    "totalCents": 25000,
    "updatedAt": "2026-12-12T08:00:00Z"
  }
}
```

Responses: `202 {accepted, duplicate, eventIds}` for new validated events; `200` for duplicate delivery; `400` invalid/unsupported payload; `401` invalid signature; `404` unknown/disconnected endpoint; `413` oversized; `429` rate limited. Maximum webhook body: 256 KiB; 60 deliveries/minute per endpoint. Invalid signatures are logged once per minute for a known endpoint without retaining payloads.

Provider signatures: Shopify uses base64 HMAC in `X-Shopify-Hmac-Sha256` plus `X-Shopify-Topic`/`X-Shopify-Webhook-Id`; WooCommerce uses base64 HMAC in `X-WC-Webhook-Signature` plus `X-WC-Webhook-Topic`/`X-WC-Webhook-Delivery-ID`. Woo’s `X-WC-Webhook-ID` identifies the subscription, not a delivery, so it is not used as the event ID.

## Custom API contract

The engine calls `GET {baseUrl}/products`, `/customers`, `/orders`, and optional `/stock`. It sends `Authorization: Bearer <accessToken>`, `Accept: application/json`, and `limit` plus `page` or `cursor`. A response may be an array or `{ "data": [...], "nextCursor": "...", "nextPage": 2 }`; `Link: <...>; rel="next"` is also supported. Objects use the canonical fields shown above (product: `id|sku`, `name`, `sellingPriceCents`, `stock`; customer: `id|email`, `name`, `company`; stock: `productId|sku`, `quantity`). API credentials may include `expiresAt`, `refreshToken`, `tokenUrl`, `clientId` and `clientSecret`; generic OAuth refresh uses `grant_type=refresh_token` and persists refreshed credentials encrypted. Expired credentials without refresh fail safely and are visible in configuration.

Shopify uses `X-Shopify-Access-Token`, `/admin/api/2026-01/{resource}.json`, `limit`, `page_info` from `Link`, and `status=any` for orders. WooCommerce uses HTTP Basic consumer key/secret, `/wp-json/wc/v3/{resource}`, `per_page`, `page` and `X-WP-TotalPages`. API responses are bounded to 2 MiB; 429 honors bounded `Retry-After`; 5xx/network failures retry; 401/403 are classified as provider auth failures (one refresh attempt when configured).

## Management API

All management endpoints require workspace authentication, CSRF for mutations, and `integrations:view` or `integrations:manage`. Secrets are write-only; GET never returns credential ciphertext, access tokens, refresh tokens or signing secrets.

| Endpoint | Permission | Purpose |
| --- | --- | --- |
| `GET /api/integrations` | view | List safe integration status/configuration and endpoint URLs |
| `POST /api/integrations` | manage | Create; `{provider,name,mode,baseUrl?,credentials?,webhookSecret?,config?,syncIntervalMinutes?}`; custom generated secret returned once |
| `GET /api/integrations/{id}` | view | Safe detail, recent runs and event counts |
| `PATCH /api/integrations/{id}` | manage | `action: update|disconnect|reconnect|rotate_secret`; update supports name/config/baseUrl/credentials/webhookSecret; credentials merge with existing values |
| `POST /api/integrations/{id}/sync` | manage | Queue manual API sync, 202; existing queued/running run returned instead of duplicating |
| `GET /api/integrations/{id}/events` | view | Safe logs; optional `status`, `limit` (1–100), `cursor`, `runId` |
| `POST /api/integrations/{id}/events` | manage | `{action:"retry",eventId}` for a failed event with retained payload |
| `POST /api/integrations/{id}/csv` | manage | `{csv,entity,mapping?,confirm?}`; preview or confirm |
| `GET /api/integrations/worker` | `CRON_SECRET` bearer | Optional serverless scheduler; 404 when unset, 401 invalid, 200 `{processed}`; no tenant IDs or secrets |

## CSV mapping

Supported entities: `orders`, `products`, `customers`, `stock`. Maximum 200 data rows / 64 KiB. Headers are auto-mapped when recognizable; mapping may be supplied explicitly as `{ "targetField": "CSV header" }`. Preview returns sample normalized rows, validation errors, valid/invalid counts and never writes business data. Confirmation reports `successful`, `skipped`, `failed`, `queued` and `total`; the first 50 valid entities are processed immediately, remaining rows continue in the worker. Repeated order IDs group line items into one order. Invalid rows are logged without raw payload and counted as failed.

```csv
order_id,sku,item_name,quantity,unit_price,customer_email,currency
WEB-1001,FAN,Fan,2,100,buyer@example.test,INR
WEB-1001,BULB,Bulb,1,50,buyer@example.test,INR
```

Required mappings: orders `orderId`, `quantity`, a price field (`unitPrice` or `unitPriceCents`) and one of `sku|productId|itemName`; products `name` plus `productId|sku`; customers `name,email`; stock `quantity` plus `productId|sku`. `unitPrice`/`sellingPrice` are decimal major units; `unitPriceCents`/`sellingPriceCents` are integer minor units. Other fields include `status`, `financialStatus`, `fulfillmentStatus`, `total`, `paidAmount`, `paymentId`, `paymentAmount`, `refundId`, `refundAmount`, `shipping`, `shippingTax`, `orderDiscount`, `taxRateBps`, `locationId` and `updatedAt`.

## Mapping and accounting rules

- External object IDs are scoped to integration + tenant. The same external order ID in two different stores/integrations is intentionally separate; human-visible order numbers are not globally deduplicated. SKU and email are tenant-wide natural keys; SKU matching is case-insensitive to align with native inventory.
- Confirmed/processing/completed/paid orders map to native invoices; draft/pending/on-hold/failed orders map to sales orders until confirmed. Order lines map to `invoice_items`. A paid order posts one immutable `income` credit and updates CRM spend; refunds post `refund` debits. Dashboard revenue is derived from that existing ledger, not a second integration ledger.
- Explicit payment/refund IDs are idempotent. If only order financial status is `paid`/`refunded`, the engine derives a stable synthetic payment/refund ID. Partial payments require `paidAmountCents` or explicit payment events/IDs. Refunds require a prior payment; a full `refunded` order can derive the original payment before refunding it. When a standalone payment/refund omits an ID, its date, amount and method form a stable fallback key; supply IDs for provider-grade replay guarantees.
- Stock is deducted once for confirmed invoices in `orders` mode using the native stock movement helper. Cancellation of an unpaid order restores stock once; paid cancellations preserve financial history and set fulfillment cancelled. Item edits after stock/payment are rejected to protect accounting; send a separate correction/refund process instead. Timestamped stale fulfillment updates are skipped independently of order snapshots.
- Guest orders without email use a stable reserved `@integrations.invalid` identity when `allowGuest=true`; disable it to require real email/identity. Existing native customer/product fields are not overwritten by default; opt in with `updateExisting`.
- Provider order totals are checked against computed lines, discounts, shipping and tax. Shipping is represented as a non-product line; mismatches are rejected rather than silently changing revenue. Woo/Shopify decimal values are converted without floating-point currency math.

## Security and operations

- All new tenant tables use PostgreSQL RLS and tenant/integration composite foreign keys. Public endpoint lookup is a narrowly scoped `SECURITY DEFINER` function returning only integration/tenant IDs for an exact token hash; it never returns credentials. Worker discovery returns tenant IDs only and rebinds explicit tenant scope.
- AES-256-GCM uses the existing `OPSPILOT_SECRET_KEY`; rotate only with a coordinated migration plan, because changing it invalidates stored ciphertext. Credentials, queued payloads and API cursors are encrypted; logs never contain raw payloads, headers, tokens or provider bodies.
- API hosts require HTTPS, public DNS, no credentials/query/hash, no nonstandard port, and no private/loopback/link-local addresses. DNS results are checked and production HTTPS requests pin the resolved public address to mitigate rebinding. Redirects are manual, capped at three and same-origin only.
- Durable queue retries use 60s, 5m, 15m, 1h, 2h and 4h (provider `Retry-After` is honored when present), maximum six attempts, and lease recovery for crashed workers. Terminal failed events can be manually retried after remediation. Event/run logs are pruned after 30 days.
- No provider credentials are exposed in management responses, browser state after save, audit summaries or event logs. The custom generated signing secret is shown once; rotate it if lost. Endpoint URL is shown to authorized managers and is not sufficient to authenticate a request.

## Files and migration

- `drizzle/0016_integration_engine.sql` and `drizzle/meta/_journal.json`: additive migration; new RLS tables/functions/indexes and nullable `invoices.fulfillment_status`. `scripts/postgres/runtime-grants.sql`: explicit runtime grants (including tenant-RLS `DELETE` on `invoice_items` for safe unlocked order edits).
- `src/db/schema.ts`: Drizzle equivalents and integration types. `src/lib/permissions.ts`, `src/lib/plans.ts`, `src/components/app/AppShell.tsx`: permissions/navigation; integrations are workspace-scoped, not a new paid module gate.
- `src/lib/integrations/model.ts`, `providers.ts`, `security.ts`, `csv.ts`, `service.ts`, `http.ts`: canonical schemas, provider adapters, signatures/SSRF/transport, CSV mapping, transactional mapping and durable queue.
- `src/app/api/integrations/**`: management, sync, events, CSV and public webhook routes. `src/app/app/integrations/page.tsx`: dashboard.
- `src/lib/sales-stock.ts` and `src/app/api/sales/invoices/route.ts`: extracted native stock posting/restoration for reuse; native behavior preserved. `src/app/app/sales/page.tsx`: fulfillment visibility. `src/lib/worker-runtime.ts`: integration queue processing/cleanup added to existing worker. `src/lib/observability.ts`: fixed route templates prevent webhook token cardinality.
- `tests/integrations.test.ts`, `tests/integrations-browser.test.ts`: native/API/RLS/worker/mock-provider and browser coverage; `package.json` includes both in standard test commands.

## Test evidence

Baseline before integration edits (disposable PostgreSQL 16, local app): `npm test` passed 87 application groups plus 12 standalone checks; browser suite passed 6/6 groups. Logs: `/tmp/opspilot-integration-baseline.log`, `/tmp/opspilot-integration-browser-baseline.log`.

After implementation (same disposable fixture, updated app at loopback port 3001). Repeated full runs can accumulate native failure-injection mail/workflow failures in the 24-hour health window; clear only those disposable fixture rows or use a fresh `*_test` database before rerunning aggregate health assertions:

```bash
APP_ORIGIN=http://127.0.0.1:3001 TEST_BASE_URL=http://127.0.0.1:3001 \
MIGRATOR_DATABASE_URL=postgresql://opspilot_migrator@127.0.0.1:5432/opspilot_test npm test

APP_ORIGIN=http://127.0.0.1:3001 TEST_BASE_URL=http://127.0.0.1:3001 \
LD_LIBRARY_PATH=/tmp/opspilot-browser/al2023/lib CHROMIUM_PATH=/tmp/chromium npm run test:browser
```

- Full native: 97 application groups (including 10 new integration groups) plus 12 standalone checks passed; exit 0. Log: `/tmp/opspilot-integration-full.log`.
- Browser: 7 groups passed, including integration setup, one-time secret, config, logs, CSV preview/confirm, native inventory, webhook/API disconnect/reconnect and mobile width; exit 0. Log: `/tmp/opspilot-integration-browser-full.log`.
- Focused sample: two Fans (quantity 2) and one Bulb (quantity 1) produced one native invoice, two item rows, stock 10→8 and 5→4, one INR 25,000 credit, CRM spend 25,000 and dashboard revenue 25,000. Replay and stale deliveries produced no duplicate stock/ledger; partial refund posted one 5,000 debit; failure/lease recovery rolled back then succeeded after restock.
- Migration 0016 was applied locally; rerunning the journaled migration twice with runtime grants succeeded. Typecheck, lint and a secret-free production build passed (lint only reports the two pre-existing untracked outreach warnings; build generated 51/51 pages). The existing worker CLI `npm run worker -- --once` exited 0; direct integration-worker processing and the authenticated scheduler endpoint were also exercised.

## Production requirements and limitations

- Apply `0016` with the migrator role before deploying code: `DATABASE_URL=<migrator-url> npm run db:migrate -- --grant-runtime`. Keep runtime role least-privilege; do not use the migrator role in the web/worker runtime.
- Deploy the existing worker continuously with the same stable `OPSPILOT_SECRET_KEY`, database and `APP_ORIGIN`; webhooks are durable but processing, API polling and cleanup depend on it. Configure HTTPS and provider egress. If using serverless-only hosting, set `CRON_SECRET` (32–256 chars) and invoke `GET /api/integrations/worker` with `Authorization: Bearer <CRON_SECRET>` every 1–5 minutes using an external scheduler. Vercel `vercel.json` intentionally has no cron by default because project-plan cadence/limits vary: on a plan that supports minute-level cron, add `{"path":"/api/integrations/worker","schedule":"* * * * *"}` to `crons`; Vercel automatically supplies the bearer token when `CRON_SECRET` is set. The endpoint processes at most five due tenants (randomized for fairness) and five events per tenant plus one API page, and runs 30-day cleanup; use the dedicated worker for higher volume or if a hosting plan cannot support minute-level scheduling. Do not expose the cron secret in the browser.
- Shopify: provide a custom-app Admin API access token with `read_orders`, `read_products`, `read_customers`, and `read_inventory` if using inventory levels; enter the app shared signing secret for webhooks. WooCommerce: provide read-only REST consumer key/secret and configure the webhook secret. No OAuth install flow or automatic webhook registration is implemented.
- WooCommerce variable-product variation expansion is not implemented; parent products are mapped. Shopify variants are mapped individually when present. For reliable order/product matching, sync the catalog before orders or include stable SKUs on order lines.
- No outbound writes to stores, multi-currency conversion, multi-location stock aggregation, automatic provider subscription creation, or marketplace OAuth installation. Shopify inventory is single-location when configured; WooCommerce stock is read from product snapshots.
- Provider APIs and webhook topics were not live-verified in this workspace. A customer-provided test store/credentials and a controlled test order are required before production enablement. Do not send secrets in chat; enter them through the integration configuration UI or an approved secret manager.
