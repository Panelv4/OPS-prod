# OpsPilot

OpsPilot is a multi-workspace operations platform for small service agencies: bring in a client, scope a project, log delivery time, issue an invoice, record a payment, and see what remains to collect. CRM, sales, cash tracking, projects, HR, inventory, procurement, documents, assistant and approved workflows share one permission-aware workspace.

**Current state:** a production-readiness engineering candidate for local and synthetic-data evaluation. The active branch includes seventeen journaled PostgreSQL migrations, tenant/user row-level security, transactional financial replay protection, SQL-side reporting, permission-scoped privacy exports/lifecycle controls, and correlated operational telemetry with queue/pool/worker health. The separate [platform owner/admin panel](docs/PLATFORM_ADMIN.md) provides global account, subscription, verified-payment, usage and control-plane operations. The [Integration Engine](docs/INTEGRATION_ENGINE.md) maps signed commerce webhooks, API polling and CSV to native workspace records. See the [release evidence and operating gates](PRODUCTION_READINESS.md).

Next.js 16 · React 19 · TypeScript · PostgreSQL 16 · Drizzle ORM · Tailwind CSS 4

![OpsPilot workspace dashboard showing financial and operational KPIs, quick actions, six-month recorded cash flow, and the sales pipeline](docs/assets/opspilot-dashboard.png)

_The authenticated workspace dashboard populated with fictional records. Cash figures represent posted inflows and outflows, not accrual accounting._

## Major engineering improvements

### Tenant isolation and application security

- **Database-enforced isolation:** 37 tenant-owned tables use PostgreSQL row-level security (RLS), with per-user RLS on notification receipts. The reviewed non-RLS customer `tenant_id` tables are the encrypted control-plane mail queue and migrator-only purge receipts; global platform audit retains attribution without a tenant FK.
- **Least-privilege database roles:** separate migrator and `NOINHERIT NOBYPASSRLS` runtime logins, explicit table/column/function grants, no future-object default privileges, and append-only audit protections.
- **Async-safe tenant scope:** request, worker and streaming-export scopes are bound before pool queues and rechecked inside transactions. Checked-out rollback handling rebinds reverted PostgreSQL GUCs instead of reusing stale tenant scope.
- **Hardened authentication and authorization:** HttpOnly cookie sessions, CSRF checks, password recovery, single-use invitations, seven workspace roles with configurable permissions, document visibility controls, encrypted provider keys and upload validation.
- **Race-safe membership lifecycle:** session issuance serializes with suspension and ownership/account transitions so revoked memberships cannot retain a usable session.

### Financial and inventory integrity

- **Durable idempotency:** tenant-scoped transactional receipts protect ledger posting/reversal, invoice payments/refunds, purchase-order payouts, payroll disbursement and AI receipt expenses. Stable browser keys permit a bounded same-key retry after a network failure.
- **Verified replay behavior:** committed financial responses survive a `SIGKILL` server restart without a second ledger write; simultaneous final payments produce one settlement entry.
- **Derived project cash:** project spend is trigger-maintained from signed project ledger deltas, with deterministic lock ordering and historical reconciliation checks.
- **Atomic sales/procurement operations:** case-insensitive locked lead-to-customer conversion, CSV import without a tenant-wide lock, PO overpayment and stale-paid-amount rejection, consistent stock locking, and once-only stock issue/restoration.
- **Payroll confidentiality:** compensation is filtered before Finance, Dashboard and AI aggregation for users without payroll or confidential-HR permission.

### Reporting and query scalability

- Dashboard, Finance and AI summaries run as **SQL aggregates**, avoiding full-ledger reads in application memory.
- Independent ledger, receivables and payables pagination includes bounded page controls, deterministic ordering and exact total/page metadata.
- Targeted indexes support high-cardinality reporting; category `Other` conservation and exact AI truncation metadata keep summaries reconciled to their source rows.
- Partial bulk-reminder failures are reported explicitly rather than presented as a complete send.

### Privacy exports and data lifecycle

- **Account and workspace exports:** password-confirmed, read-only `REPEATABLE READ` snapshots stream allowlisted NDJSON in keyset batches of at most 500 rows.
- **Effective-permission filtering:** role matrices, custom permissions, HR compensation/confidential gates, document visibility and user-owned AI history are enforced inside the exported snapshot. Secrets, tokens, mail payloads and raw document bodies are excluded.
- **Verifiable completion:** every export carries record sequences, per-dataset row/chunk counts and a SHA-256 manifest. Settings verifies schema, IDs, framing, keys, counts and digest before creating a download.
- **Individual account closure:** atomic multi-workspace revocation, direct-notification/AI scrubbing, employee-login unlinking and identity tombstoning while preserving lawful tenant-controller finance, audit and employment history.
- **Workspace lifecycle:** a 30-day closing state preserves account self-service and closing-only password recovery, while only owners can export workspace data or cancel closure. Non-terminal billing and future paid entitlement block closure.
- **Guarded final purge:** a migrator-only CLI requires elapsed grace, no legal hold, terminal billing, exact confirmation and an approval reference, then emits a hash-only receipt. The web/worker role cannot execute it.

### Durable background work and agency onboarding

- Persistent workflow checkpoints support approvals, delays, retries, due-workflow discovery and daily UTC sweeps across worker restarts.
- The encrypted mail outbox rechecks account, membership, invitation, recipient and workspace lifecycle after claiming a job, and scrubs terminal payloads.
- Signed Stripe **test-mode** events reconcile plan state, renewal, refund, arrears and cancellation; recording a customer invoice payment is a ledger operation, not card or bank settlement.
- The Integration Engine queues signed custom/Shopify/WooCommerce webhooks and API/CSV imports into native CRM, inventory, sales and finance; tenant-scoped mappings, stock authority and retryable failures are documented separately.
- A login-free `/demo` provides a tab-local fictional walkthrough without creating a database identity. Database-backed onboarding includes CRM CSV preview/confirm, first-run milestones and aggregate activation reporting.

### Observability, pool and worker health

- **Correlated redaction:** API routes propagate or generate UUID `X-Request-ID` values and emit fixed-field JSON 5xx telemetry; background iterations share a UUID correlation ID across workflow, mail and worker failures. Raw messages, SQL/parameters, query strings, auth material, payloads and personal identifiers are excluded.
- **Bounded HTTP metrics:** authenticated operational health exposes per-route/process request and status counts, mean/max latency and fixed-bucket percentile upper bounds with bounded route cardinality.
- **RLS-safe queue health:** indexed aggregate counters cover due age, retries and dead letters for mail and active-workspace workflows, plus 24-hour webhook processing. Intentional delays, approval waits and closing workspaces are not misreported as due backlog.
- **PostgreSQL safeguards:** every process has validated pool/idle/acquisition/statement/lock/query/health deadlines, waiter high-water/timeout gauges and single-checkout health probes.
- **Worker liveness:** durable startup/running/idle/stopping heartbeats distinguish active long iterations from stale or stuck workers; graceful shutdown, health CLIs and a Compose worker healthcheck support restart monitoring.

## Verification snapshot · 12 December 2026

| Gate                           | Current synthetic-fixture result                                                                                                                                                                              |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native test suite              | **97/97 application groups passed:** 30 core API/domain/security, 6 worker/provider, 8 RLS/ACL/pool, 10 financial integrity, 4 SQL reporting, 8 privacy lifecycle, 7 observability/health, 1 durable `SIGKILL` replay, 13 platform-admin and 10 integration groups; 12 standalone TLS/branding checks also passed |
| Build and static checks        | Secret-free production build generated **51/51** pages; TypeScript, ESLint (two unrelated outreach warnings) and Drizzle journal checks passed |
| Migration and role rehearsal   | **17** journal entries; migrations 0014–0016 and explicit runtime grants applied to a disposable test database; integration 0016 reapplied idempotently twice |
| Isolation and lifecycle probes | **52** public tables and **38** RLS tables; restricted runtime ACLs, cross-tenant denial, concurrent revocation, export cleanup, guarded platform deletion and audit immutability checks passed |
| Worker and browser smoke       | Seed/reseed remained idempotent; worker/health probes passed. Chromium passed 7 groups, including workspace onboarding, platform administration and integration setup/CSV/native inventory/mobile flows |
| Dependencies                   | `npm audit --omit=dev`: **0 vulnerabilities**; four moderate development-only Drizzle/esbuild advisories remain documented                                                                                    |

These measurements come from disposable PostgreSQL 16 fixtures, not customer records. Exact commands, failure-injection coverage and evidence limits are recorded in the [RLS](docs/EVIDENCE_P0_01_RLS_2026-12-12.md), [financial integrity](docs/EVIDENCE_FINANCIAL_INTEGRITY_2026-12-12.md), [SQL reporting](docs/EVIDENCE_P0_06_REPORTING_2026-12-12.md), [privacy lifecycle](docs/EVIDENCE_P0_07_PRIVACY_LIFECYCLE_2026-12-12.md) and [observability/health](docs/EVIDENCE_P0_08_OBSERVABILITY_2026-12-12.md) reports. Remaining hosted infrastructure, external-provider, recovery, sustained-load, multi-replica telemetry aggregation and alerting/SLO work is tracked in the [engineering backlog](ENGINEERING_BACKLOG.md).

## Vercel

Vercel hosts the Next.js web app; the always-on mail/workflow/integration worker must run separately (for example from `Dockerfile` with `npm run worker`). For serverless-only integration processing, an optional bearer-protected scheduler endpoint is documented in the [Integration Engine guide](docs/INTEGRATION_ENGINE.md). The web app needs managed PostgreSQL with direct or session pooling, transactional SMTP, a generated `OPSPILOT_SECRET_KEY`, and `APP_ORIGIN` set to its canonical HTTPS origin. Keep `BILLING_MODE=off` unless a dedicated Stripe test setup is explicitly authorized. Apply migrations with a separate migrator role before starting the web/worker; do not put migrator credentials in Vercel. See [deployment documentation](docs/DEPLOYMENT.md) and the [environment template](.env.example).

`vercel.json` uses Node 22 and installs from the checkout. If Vercel cannot link GitHub, a manual file deployment can supply the bootstrap script and config; it fetches the pinned public source revision only when no checkout is present. Connect GitHub in Vercel for automatic deployments from future commits.

## Run locally

### Disposable Compose rehearsal

On a Docker host, run:

```bash
bash scripts/rehearse-compose.sh
```

The script creates an isolated database and private mail catcher, waits for web and heartbeat-backed worker health, checks authenticated operational telemetry and signup across a worker restart, and cleans up its stack. For an interactive Compose workspace that retains its data, follow the [deployment runbook](DEPLOYMENT_RUNBOOK.md).

### Native development

Requirements: Node.js **22.x** (the pinned CI, container and Vercel runtime), npm and PostgreSQL **16**. Use a private SMTP catcher for mailbox flows.

1. Follow [environment setup](ENVIRONMENT_SETUP.md) to create separate migrator/runtime roles and configure the server-only environment.
2. Install dependencies with `npm ci`.
3. In a **one-shot migration-owner environment**, apply migrations and explicit grants:

   ```bash
   npm run db:migrate -- --grant-runtime
   ```

4. In separate runtime-only terminals, start the web app and worker:

   ```bash
   npm run dev
   npm run worker
   ```

No seed is required for an empty workspace. Optional demo seeding is restricted to an explicitly enabled disposable `*_demo` database outside production mode. Do not place migrator credentials in the web or worker environment.

The browser uses same-origin `/api/...` requests; set `APP_ORIGIN` to the actual application origin. Use direct or session-pooled PostgreSQL—transaction/statement poolers are incompatible with the session-scoped RLS design. The worker is separate from `next dev`/`next start`, and web requests never run schema migrations. Avoid `drizzle-kit push --force`, shared demo credentials and public mail catchers.

### Local quality gates

Use an isolated loopback `*_test` database, fixture mail, disabled external AI and a running test server as described in [deployment verification](docs/DEPLOYMENT.md):

```bash
npm run lint
npm run typecheck
env -u DATABASE_URL -u MIGRATOR_DATABASE_URL -u OPSPILOT_SECRET_KEY -u OPSPILOT_HEALTH_TOKEN NEXT_TELEMETRY_DISABLED=1 npm run build
npm test
npm run worker -- --once
npm run metrics
```

With a **continuous** synthetic worker running, `npm run health` and `npm run health:worker` check aggregate operational and worker health (exit 0 healthy, 1 otherwise). See [operations telemetry and health](docs/OBSERVABILITY.md) for `OPSPILOT_HEALTH_TOKEN`, `/api/health/operations`, pool budgets and threshold tuning. A completed `--once` worker intentionally marks itself stopped, so it is not continuous-worker health evidence.

Never point the fixture suite at a shared or real-data database.

## Try one fictional engagement

Open `/demo` for the no-login walkthrough; reload to reset its sample task. To exercise the database-backed workflow, register a fictional owner and start immediately with an empty workspace; signup does not send or require an email code:

1. In CRM, preview and confirm a CSV with header `name,company,email` and a row such as `Ari Example,Cedar Studio,ari@example.test`.
2. Create a project for Cedar Studio and log 30 minutes. Choose **Invoice this engagement**, add one service at 100 in the workspace currency with zero tax/discount, and issue it.
3. Confirm the project shows 100 invoiced and 100 to collect. In Sales, record a payment of 100 and reopen the project: it shows **0 to collect** and **100 net recorded project cash** before expenses. No money moves.

This engagement path is also covered by the [browser test](tests/browser.test.ts).

## Repository map

- `src/app/` — Next.js App Router pages and same-origin JSON route handlers.
- `src/components/` — application shell, workspace providers and module UI.
- `src/lib/` — authentication, permissions, financial controls, exports, lifecycle, billing, mail, automation, telemetry and operational-health logic.
- `src/db/` and `drizzle/` — typed schema, tenant scope, journaled migrations and snapshots.
- `scripts/` — migration-owner, worker, operational/worker health, metrics, purge and rehearsal commands.
- `tests/` — native HTTP/domain, RLS, concurrency, financial, reporting, privacy, observability and restart fixtures.
- `docs/` — API, deployment, privacy operations and dated engineering evidence.

## Documentation

| Topic                                        | Starting points                                                                                                                                                                                                   |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Platform owner/admin control plane | [Setup, authorization, subscriptions and API](docs/PLATFORM_ADMIN.md) |
| Integration Engine | [Setup, API, webhook and CSV contracts, security and evidence](docs/INTEGRATION_ENGINE.md); [audit and plan](docs/INTEGRATION_ENGINE_PLAN.md) |
| Product capabilities and provider boundaries | [Feature matrix](FEATURE_MATRIX.md), [API conventions](docs/API.md)                                                                                                                                               |
| Engineering history and prioritized work     | [Changelog](CHANGELOG.md), [engineering backlog](ENGINEERING_BACKLOG.md), [task ledger](TASKS.md), [implementation roadmap](IMPLEMENTATION_ROADMAP.md)                                                            |
| Security and release evidence                | [Security register](SECURITY_AUDIT.md), [security controls](docs/SECURITY.md), [release readiness](PRODUCTION_READINESS.md)                                                                                       |
| Deployment and recovery                      | [Environment setup](ENVIRONMENT_SETUP.md), [deployment](docs/DEPLOYMENT.md), [architecture](PRODUCTION_ARCHITECTURE.md), [backup and recovery](BACKUP_AND_RECOVERY.md), [incident response](INCIDENT_RESPONSE.md) |
| Telemetry and runtime health                 | [Operations guide](docs/OBSERVABILITY.md), [P0-08 evidence](docs/EVIDENCE_P0_08_OBSERVABILITY_2026-12-12.md)                                                                                                      |
| Privacy and data operations                  | [Counsel-review privacy draft](PRIVACY_AND_DATA.md), [export/closure/purge runbook](docs/PRIVACY_OPERATIONS.md), [proposed DPA schedules](DPA_DRAFT.md)                                                           |
| Market learning and positioning              | [Market opportunity](MARKET_OPPORTUNITY.md), [customer personas](CUSTOMER_PERSONAS.md), [competitor analysis](COMPETITOR_ANALYSIS.md), [positioning](POSITIONING.md), [GTM strategy](GTM_STRATEGY.md)             |

The historical ZIP is retained for provenance; run the extracted application, not the archive. OpsPilot source code is available under the [MIT license](LICENSE).
