# OPSPILOT — Global Pricing, Automatic Currency Conversion & Subscription System
## Implementation Report

**Date:** 2026-12-19
**Branch:** `arena/5798807b-ops-prod` (branched from `490740d19c3f9806b5053a452e06044bf04635c1`)
**Repository:** `Panelv4/OPS-prod`
**Status of work:** Implemented, tested, **not pushed, not deployed** (per standing instruction — deployment requires explicit authorization).

---

## 1. Executive Summary

The global pricing, currency conversion and subscription system was implemented end-to-end as a single, centralized pricing layer that extends — rather than replaces — the existing billing stack:

- **One source of truth** for plan prices/limits (`platform_plans` + `src/lib/plans.json` + `src/lib/pricing/*`), no duplicate billing system.
- **Server-side country detection** (HTTP headers only — never language/timezone), **server-side exchange-rate cache** (12–24h TTL, rate + timestamp + source stored, deterministic builtin fallback), **per-currency psychological rounding** with the exact transaction amount stored separately from display.
- **India is billed in configured INR** (₹0 / ₹999 / ₹1,999 / ₹3,999 — never converted); **all other countries** resolve USD base × live rate with regional override priority **country > region > conversion > USD fallback**.
- **UPI flow fully preserved** (INR-only, amount validation, claim/review/verify/reject, duplicate-claim protection); international checkout stays on **Stripe USD hosted checkout** with server-side amount/currency validation.
- **Centralized entitlement engine** (`src/lib/entitlements.ts`) enforcing seats, clients, active projects, storage, AI ops and automation executions server-side on every mutating endpoint, with **no data deletion on downgrade**.
- **14-day free trial** with server-side expiry, no silent charge, anti-abuse guard, and paid-feature restriction.
- **Platform-admin controls** for prices, overrides, rates, rounding and subscription/claim inspection, with server-side auth and audit logging.

**Final verdict: PASS WITH WARNINGS** (Section 18). All automated tests that exist in this repository were executed and pass; warnings concern deployment prerequisites (prod migration awaits authorization) and sandbox network limits (live FX provider endpoint not reachable from this environment).

---

## 2. Scope & Standing Constraints (all honored)

| Constraint | Status |
|---|---|
| No deploy / no push without explicit authorization | ✅ Nothing pushed; no Vercel deployment of pricing work |
| No price changes for existing customers | ✅ Existing subscriptions/invoices/agreements untouched; new prices apply to **new** agreements only; price edits bump `pricingVersion` for future records |
| No auto-charging anyone | ✅ Trial expiry never charges; Stripe remains hosted-checkout only; no charge-calling code added |
| UPI functionality preserved | ✅ UPI claim/review/verify/reject path kept; amount now validated against centralized configured INR price |
| All customers/subscriptions/invoices/tenant data preserved | ✅ Migrations are additive (new columns/tables + bounded `UPDATE` of `platform_plans` price/limit columns only) |
| No duplicate billing/entitlement systems | ✅ Extended the existing `platform_plans`/`tenants`/Stripe/UPI machinery; one entitlement module |
| No removal of unrelated features | ✅ Existing modules, flows and pages intact (regression suites green) |
| No secrets/payment credentials exposed | ✅ No keys in code or logs; Stripe/UPI secrets remain env-only |
| Report only tests that actually ran | ✅ Section 17 lists exactly the commands executed and their results |

---

## 3. Pre-Implementation Audit (read-only)

Findings that shaped the design:

- Billing was **USD-only Stripe** with a **parallel UPI/INR flow**; plan prices lived in `platform_plans` (`usd_cents`) with **no INR column**, no country concept, no rate snapshot.
- `effectivePlan()` derived entitlements from `tenants.plan` + `paid_through` + an optional `plan_entitlements` snapshot — a good base to extend.
- Seat/limit checks (`checkCapacity`) already existed on invite/accept paths — they were generalized, not replaced.
- Checkout/confirmation pages do **not** exist in-app (Stripe-hosted), so localized pricing surfaces were implemented on: homepage, pricing cards, register, billing, upgrade/plan modals, and the platform-admin plan catalog.
- Route inventory is guarded by `KNOWN_ROUTES` in `src/lib/observability.ts` — new API route files must be registered there (done for `/api/public/pricing`).

---

## 4. Centralized Pricing Configuration

- **`src/lib/plans.json`** — canonical plan catalog: USD cents + INR rupees + full limit set per plan.
- **`src/db/schema.ts`** — `platform_plans` extended with `inr_price`, `max_clients`, `max_active_projects`, `ai_ops_per_month`, `automation_execs_per_month`, `storage_limit` (plus existing columns), with CHECK constraints.
- **`drizzle/0019_global_pricing.sql`** (hand-written; drizzle-kit generate was broken by a `numeric` polyfill issue and would have duplicated applied migrations):
  - Adds `exchange_rates` and `pricing_overrides` tables.
  - Extends `platform_plans` (columns above) and seeds the spec prices.
  - Adds pricing settings (`pricing_version`, `rounding_rules`, `trial_days=14`, `default_plan='community'`).
  - Replaces `opspilot_platform_review_upi_claim` so UPI claim amounts must equal the configured INR price.
- **`drizzle/0020_pricing_grants.sql`** — GRANTs on the new tables/sequence/function to `opspilot_runtime` (applied migrations are hash-verified; fixes go in new files).
- **Applied to `opspilot_test` only. Prod database untouched.**

**Plan catalog (post-migration):**

| Plan | ID | USD | INR (India) | Seats | Clients | Active projects | Storage | AI ops/mo | Automation execs/mo |
|---|---|---|---|---|---|---|---|---|---|
| Free | `community` | $0 | ₹0 | 1 | 3 | 2 | 50 MB | 10 | 20 |
| Starter | `starter` | $39 | ₹999 | 3 | 20 | 10 | 2 GB | 100 | 500 |
| Growth | `pro` | $79 | ₹1,999 | 10 | 100 | 40 | 10 GB | 500 | 2,500 |
| Scale | `business` | $149 | ₹3,999 | 25 | 500 | 150 | 50 GB | 2,000 | 10,000 |

---

## 5. Pricing Resolution Engine (`src/lib/pricing/`)

Modules: `config.ts`, `geo.ts`, `round.ts`, `exchange-rates.ts`, `types.ts`, `resolve.ts`.

**Priority (exact):**
1. **Country override** (`pricing_overrides` scope=country, active)
2. **Region override** (scope=region, e.g. EU)
3. **India configured INR** (`inr-configured` source) — never converted
4. **USD base** (`usd-base`) when no rate is available
5. **Converted** amount = USD × stored rate, then rounded (`converted` source, `exact:false`)
6. Rate missing → USD fallback with currency reset to USD (never a wrong-currency guess)

Free plans resolve to `0` in the local currency without needing any rate.

**Rounding (`round.ts`, charm9):** per-currency psychological rounding over converted amounts only — `ceil(minor/step)*step`; a major ending in 9 is kept; a major ending in 0 becomes `major−1` (€100→€99); otherwise round up to `…9` in the major unit (€68→€69, €67.94→€69). **The rounded result becomes the exact transaction amount**; the pre-round value is kept for display/audit. Configured USD/INR/override prices are never re-rounded. Default rules: `{"mode":"nearest","step":1}` (step in major units), overridable per currency via platform settings.

**Public API:** `GET /api/public/pricing` — localized plan payload + country, `Cache-Control: private` (no cross-user cache leakage), country derived server-side from `x-vercel-ip-country` → `cf-ipcountry` → `cloudfront-viewer-country`, with strict ISO validation (junk/VPN-style values rejected → USD fallback).

---

## 6. Country Detection (server-side)

- `src/lib/pricing/geo.ts` — header chain with explicit precedence, ISO-3166-1 alpha-2 validation, `unknown → null → USD`.
- **Never** uses `Accept-Language`, timezone, or client-supplied country fields.
- IP/hosting headers only; browser never influences currency except by sending standard CDN headers the edge adds.
- Locale-aware formatting via `formatMoney` (native `Intl.NumberFormat` + explicit currency code when the symbol is ambiguous).

---

## 7. Exchange-Rate Service

- `src/lib/pricing/exchange-rates.ts` — server-side fetch with **24h cache** persisted to `exchange_rates` (`rate`, `fetched_at`, `source`).
- **Never trusts browser-supplied rates**; snapshots are deterministic (stored rate + timestamp used for any agreement's price-lock).
- **Fallback:** builtin static rate table marks the snapshot `stale`/`builtin` — never pretends to be live. (Sandbox egress is restricted to GitHub/npm/PyPI, so the live provider endpoint itself could not be reached from this environment — see Warnings.)
- Platform-admin “Refresh rates” action re-fetches and records source + timestamp.

---

## 8. Entitlements Engine (`src/lib/entitlements.ts`)

- **Single module** covering: seats (users), clients, **active** projects (tasks don't count; `completed/cancelled/canceled/archived/deleted` excluded), storage bytes, AI ops/month, automation executions/month, plus paid-feature gates.
- Enforced **server-side** on: workspace members (invite + accept), customers, projects (create + reactivation on status change), document versions (storage), AI engine (atomic monthly quota UPDATE), automation (reserve-before-insert).
- **Downgrade never deletes data** — over-limit resources remain readable; only *new* resource creation is blocked with a clear 409.
- Tenant usage surfaced on `GET /api/billing` (`tenantUsage`).
- Projects PATCH capacity check only fires when a project **becomes active** (moving between inactive statuses never spuriously checks quota).

---

## 9. Subscription Lifecycle

- **14-day free trial:** server-side `trial_ends_at`; expiry drops the workspace to Free limits without charging and without deleting data; paid features gated while unpaid.
- **Anti-abuse:** an owner email may hold only **one currently-active trial** (register returns 409 otherwise); expired or paid history never blocks a legitimate new signup.
- **Agreements lock:** plan, agreed price, currency, interval, country, rate + timestamp, and `pricing_version` recorded at purchase time; later catalog edits never re-price an existing agreement (`changeSubscription` honors locks).
- Upgrades/downgrades apply to future assignments; `plan_entitlements` snapshots keep existing accounts' entitlements stable.
- Hosted-subscription and paid-through guards on workspace closure remain intact (fixtures exercise both directions).

---

## 10. UPI Flow (preserved + hardened)

- UPI remains **INR-only**; QR/`upi://pay` payload unchanged (`cu=INR`).
- `upiPriceInr(config, plan)` is the single source for the expected amount; claim verification compares against it (999 vs 899 mismatch rejected in tests).
- Claim/review/verify/reject flows and duplicate-claim protection preserved; `opspilot_platform_review_upi_claim` updated to validate amount == configured price.
- Admin claim inspection available in platform accounts view.

---

## 11. International Checkout (Stripe)

- Stripe **USD-only hosted checkout** retained (provider-supported currencies only — no new charge rails).
- Server-side amount/currency validation before session creation; agreed price taken from the centralized resolver, never from the client.
- Confirmation happens on Stripe-hosted pages (no in-app checkout page exists to localize).

---

## 12. Localized Pricing Surfaces

Consistent localized pricing rendered via `PricingProvider` + `GET /api/public/pricing` on:

- **Homepage** pricing section
- **Pricing cards** (plan list with localized amounts + currency code)
- **Register** (geo-prefilled jurisdiction/currency from server-detected country; trial banner)
- **Billing page** (plan cards, trial countdown, usage meters, agreement details)
- **Upgrade/manage modals** (platform account detail)
- **Platform-admin plan catalog** (USD + INR columns, full limits editor)

Formatting is locale-aware with explicit currency code where symbols are ambiguous.

---

## 13. Platform Admin Controls

- **Pricing overview** (`platform-data.ts pricingOverview`): plans, overrides, rates (with source/timestamp/staleness), rounding rules, pricing version.
- **`src/components/platform/platform-pricing.tsx`**: view/edit country & region overrides, refresh rates, edit per-currency rounding, all with `reason`-gated PATCH (audit required).
- Subscription/UPI-claim/invoice/event inspection on account detail pages (existing) now shows locked prices/currencies/rates.
- All admin mutations require platform-admin auth and write audit rows (`settings.plan_updated`, override CRUD, rate refresh, etc.).
- Wire-name consistency fixed during QA: catalog field `inrRupees` ↔ column `inr_price` mapping in `planPatchSchema`/`updatePlan`.

---

## 14. Security, RLS & Tenant Isolation

- New tables (`exchange_rates`, `pricing_overrides`) are platform-scoped; tenant tables keep existing RLS; runtime role granted only what's needed (`0020`).
- Two-tenant isolation proven by `tests/rls.test.ts` and the pricing isolation test (tenant B unaffected by tenant A's reservations).
- Public pricing endpoint is read-only, `cache-control: private`, no secrets, no cross-user cache.
- Admin endpoints enforce platform-admin session + audit; no payment credentials exposed anywhere.

---

## 15. Migration & Rollout Safety

- `scripts/migrate.ts` (reads `DATABASE_URL`, hash-verifies applied files) — 0019 + 0020 applied to **`opspilot_test` only**; journal updated manually (repo convention after drizzle-kit failure).
- Migrations are additive + bounded `UPDATE`s; rollback path = keep columns (harmless) — no destructive DDL.
- **Prod rollout (not performed, awaiting authorization):** run `npm run migrate` with prod `DATABASE_URL`, then `--grant-runtime`, then deploy the app build.

---

## 16. Files Changed (summary)

- **Migrations:** `drizzle/0019_global_pricing.sql`, `drizzle/0020_pricing_grants.sql`, `drizzle/meta/_journal.json`
- **New lib:** `src/lib/pricing/{config,geo,round,exchange-rates,types,resolve}.ts`, `src/lib/entitlements.ts` (rewritten as the single engine)
- **New API/UI:** `src/app/api/public/pricing/route.ts`, `src/components/providers/PricingProvider.tsx`, `src/components/platform/platform-pricing.tsx`
- **Extended:** `schema.ts`, `plans.ts`/`plans.json`, `billing.ts`/`upi.ts`, `platform-settings.ts`, `platform-data.ts`, `platform-mutations.ts`, `ai-engine.ts`, `automation.ts`, `observability.ts` (KNOWN_ROUTES), register/billing/projects/customers API routes, homepage/register/billing pages, platform settings UI
- **Tests:** new `tests/pricing.test.ts` (28 cases); fixture updates in `launch`, `opspilot`, `financial`, `reporting`, `privacy`, `platform-admin` (price fixtures 5900→7900; multi-member fixtures upgraded to a paid plan because spec'd Free = 1 seat; closure tests drop to unpaid state before lifecycle assertions)
- **Diff:** 32 modified files, +925/−133 lines, plus the new files above (all on branch `arena/5798807b-ops-prod`, uncommitted/unpushed as instructed)

---

## 17. Testing & Regression Results (only what actually ran)

All commands executed in this workspace against the local test stack (server = `next start` on :3000 built from final code; DB = `opspilot_test`):

| # | Check | Command | Result |
|---|---|---|---|
| 1 | Typecheck | `npx tsc --noEmit` | **0 errors** |
| 2 | Lint | `npm run lint` | **0 errors** (2 pre-existing warnings in untracked `outreach-research/*.mjs`) |
| 3 | Unit + integration chain | `npm test` (postgres-tls, workspace-brand, opspilot, launch, rls, financial, reporting, privacy, observability, financial-restart, platform-admin, integrations, legal-pages, **pricing**) | **exit 0 — 142/142 passed, 0 failed** (opspilot 30/30; pricing 28/28; platform-admin 15/15; privacy 8/8; observability 7/7; financial 10/10; reporting 4/4; launch 6/6; rls 8/8; integrations 10/10; legal-pages 3/3; financial-restart 1/1; postgres-tls 4/4; workspace-brand 8/8) |
| 4 | E2E (browser) | `npm run test:browser` (playwright-core + Chromium via `CHROMIUM_PATH`, loopback-only, external requests aborted) | **exit 0 — 7/7 scenarios PASS** (mobile demo/registration/client→invoice flow/re-login/CSV; platform admin login→complimentary→audit→settings→theme; integrations setup/secret/logs/CSV/webhooks/mobile) |
| 5 | Production build | `npm run build` | **exit 0** (all new routes/pages present) |

**Test coverage added for the spec (`tests/pricing.test.ts`, 28/28):** geo detection ×5 (trusted header, fallback chain, precedence, missing → USD, junk/VPN rejected); pricing resolution ×9 (USD base, INR configured, country override beats conversion, region override, converted+rounded, charm9 €67.94→€69, rate-missing fallback, free local currency, formatMoney); public route ×2 (IN → INR/99900 + `private` cache; US → USD); bundle completeness ×2; exchange fallback/rateFor ×2; entitlements ×6 (seats, clients+active projects, inactive exclusion, AI quota, automation quota, storage bytes); two-tenant isolation ×1; UPI ×1 (amount validation incl. mismatch); admin pricing overview + settings seed ×2.

**Not run / not applicable:** no other e2e framework exists in the repo (browser suite is the e2e tier); no live-payment tests (Stripe/UPI are test-mode/fixture-driven by design); live FX provider call not reachable from the sandbox network (builtin fallback path is covered by tests instead).

---

## 18. Warnings, Known Issues & Final Verdict

**Warnings (none block the feature):**

1. **Prod not migrated / not deployed** — `0019`/`0020` are applied to `opspilot_test` only; production rollout (migrate + deploy) intentionally awaits explicit authorization.
2. **Live FX provider unverified from this sandbox** — egress is restricted (GitHub/npm/PyPI only); the provider integration + 24h cache + stored rate/timestamp/source + builtin stale fallback are implemented and unit-tested, but a live fetch could not be exercised here. Verify the first live refresh after deploy.
3. **Environment notes:** Playwright's browser CDN is blocked in this sandbox — the e2e tier ran with a Chromium binary sourced from npm (`@sparticuz/chromium`, `CHROMIUM_PATH=/tmp/chromium`); and `outreach-research/*.mjs` (untracked, unrelated) contributes 2 lint warnings.
4. **Observability flakiness (pre-existing, unrelated to pricing):** under heavy parallel test load an occasional `/api/dashboard` 503 (generic error path) was logged; it never failed any suite run. The health/queue thresholds also require periodic fixture-queue hygiene between very frequent local test runs (failed mail/workflow counters age out in 24h).

**What went beyond happy-path:** duplicate UPI claims rejected; amount mismatch (899 vs 999) rejected; two-tenant isolation; trial anti-abuse 409; downgrade retains data; storage byte-exact rejection; price-version bump on admin price edit; locked historical agreement prices.

---

# FINAL VERDICT: **PASS WITH WARNINGS**

- ✅ All spec'd functionality implemented and covered by tests that were actually executed.
- ✅ typecheck · lint · 142 unit/integration tests · 7 e2e browser scenarios · production build — **all green**.
- ✅ Standing constraints honored: **no push, no deploy, no customer price changes, no auto-charges, UPI preserved, no duplicate systems, no data loss.**
- ⚠️ Warnings are deployment-verification items (prod migration, first live FX refresh) — not defects in the delivered code.
