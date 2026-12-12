# OpsPilot

OpsPilot is a multi-workspace operations platform for small service agencies: bring in a client, scope a project, log delivery time, issue an invoice, record a payment, and see what remains to collect. CRM, sales, cash tracking, projects, HR, inventory, procurement, documents, assistant and approved workflows share one permission-aware workspace.

**Current state:** a production-readiness engineering candidate for local and synthetic-data evaluation. The active branch includes twelve journaled PostgreSQL migrations, tenant/user row-level security, transactional financial replay protection, SQL-side reporting, and permission-scoped privacy exports and lifecycle controls. See the [release evidence and operating gates](PRODUCTION_READINESS.md).

Next.js 16 · React 19 · TypeScript · PostgreSQL 16 · Drizzle ORM · Tailwind CSS 4

## Major engineering improvements

### Tenant isolation and application security

- **Database-enforced isolation:** 33 tenant-owned tables use PostgreSQL row-level security (RLS), with per-user RLS on notification receipts. The only reviewed non-RLS `tenant_id` tables are the encrypted control-plane mail queue and migrator-only purge receipts.
- **Least-privilege database roles:** separate migrator and `NOINHERIT NOBYPASSRLS` runtime logins, explicit table/column/function grants, no future-object default privileges, and append-only audit protections.
- **Async-safe tenant scope:** request, worker and streaming-export scopes are bound before pool queues and rechecked inside transactions. Checked-out rollback handling rebinds reverted PostgreSQL GUCs instead of reusing stale tenant scope.
- **Hardened authentication and authorization:** HttpOnly cookie sessions, CSRF checks, mailbox verification and recovery, single-use invitations, seven workspace roles with configurable permissions, document visibility controls, encrypted provider keys and upload validation.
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
- A login-free `/demo` provides a tab-local fictional walkthrough without creating a database identity. Database-backed onboarding includes CRM CSV preview/confirm, first-run milestones and aggregate activation reporting.

## Verification snapshot · 12 December 2026

| Gate                           | Current synthetic-fixture result                                                                                                                                                             |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Native test suite              | **66/66 groups passed:** 29 core API/domain/security, 6 worker/provider, 8 RLS/ACL/pool, 10 financial integrity, 4 SQL reporting, 8 privacy lifecycle, and 1 durable `SIGKILL` replay        |
| Build and static checks        | Secret-free production build generated **47/47** pages; TypeScript, ESLint and Drizzle schema-drift checks passed                                                                            |
| Migration and role rehearsal   | **12** journal entries; migrations and explicit runtime grants applied twice to fresh test, seeded-demo and empty production-preview databases                                               |
| Isolation and lifecycle probes | **41** public tables and **34** RLS tables; restricted runtime ACLs, cross-tenant denial, concurrent revocation, export cancellation/failure cleanup and purge receipt/erasure checks passed |
| Worker and preview smoke       | Demo seed/reseed was idempotent; fixture worker, production-configured worker, metrics and HTTP security-header/auth checks passed                                                           |
| Dependencies                   | `npm audit --omit=dev`: **0 vulnerabilities**; four moderate development-only Drizzle/esbuild advisories remain documented                                                                   |

These measurements come from disposable PostgreSQL 16 fixtures, not customer records. Exact commands, failure-injection coverage and evidence limits are recorded in the [RLS](docs/EVIDENCE_P0_01_RLS_2026-12-12.md), [financial integrity](docs/EVIDENCE_FINANCIAL_INTEGRITY_2026-12-12.md), [SQL reporting](docs/EVIDENCE_P0_06_REPORTING_2026-12-12.md) and [privacy lifecycle](docs/EVIDENCE_P0_07_PRIVACY_LIFECYCLE_2026-12-12.md) reports. Remaining hosted infrastructure, external-provider, recovery, sustained-load and observability work is tracked in the [engineering backlog](ENGINEERING_BACKLOG.md).

## Run locally

### Disposable Compose rehearsal

On a Docker host, run:

```bash
bash scripts/rehearse-compose.sh
```

The script creates an isolated database and private mail catcher, checks signup across a worker restart, and cleans up its stack. For an interactive Compose workspace that retains its data, follow the [deployment runbook](DEPLOYMENT_RUNBOOK.md).

### Native development

Requirements: Node.js **22–24**, npm and PostgreSQL **16**. Use a private SMTP catcher for mailbox flows.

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
env -u DATABASE_URL -u OPSPILOT_SECRET_KEY NEXT_TELEMETRY_DISABLED=1 npm run build
npm test
npm run worker -- --once
npm run metrics
```

Never point the fixture suite at a shared or real-data database.

## Try one fictional engagement

Open `/demo` for the no-login walkthrough; reload to reset its sample task. To exercise the database-backed workflow, register a fictional owner using a private mail catcher, verify the mailbox, and start with an empty workspace:

1. In CRM, preview and confirm a CSV with header `name,company,email` and a row such as `Ari Example,Cedar Studio,ari@example.test`.
2. Create a project for Cedar Studio and log 30 minutes. Choose **Invoice this engagement**, add one service at 100 in the workspace currency with zero tax/discount, and issue it.
3. Confirm the project shows 100 invoiced and 100 to collect. In Sales, record a payment of 100 and reopen the project: it shows **0 to collect** and **100 net recorded project cash** before expenses. No money moves.

This engagement path is also covered by the [browser test](tests/browser.test.ts).

## Repository map

- `src/app/` — Next.js App Router pages and same-origin JSON route handlers.
- `src/components/` — application shell, workspace providers and module UI.
- `src/lib/` — authentication, permissions, financial controls, exports, lifecycle, billing, mail and automation domain logic.
- `src/db/` and `drizzle/` — typed schema, tenant scope, journaled migrations and snapshots.
- `scripts/` — migration-owner, worker, metrics, purge and rehearsal commands.
- `tests/` — native HTTP/domain, RLS, concurrency, financial, reporting, privacy and restart fixtures.
- `docs/` — API, deployment, privacy operations and dated engineering evidence.

## Documentation

| Topic                                        | Starting points                                                                                                                                                                                                   |
| -------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Product capabilities and provider boundaries | [Feature matrix](FEATURE_MATRIX.md), [API conventions](docs/API.md)                                                                                                                                               |
| Engineering history and prioritized work     | [Changelog](CHANGELOG.md), [engineering backlog](ENGINEERING_BACKLOG.md), [task ledger](TASKS.md), [implementation roadmap](IMPLEMENTATION_ROADMAP.md)                                                            |
| Security and release evidence                | [Security register](SECURITY_AUDIT.md), [security controls](docs/SECURITY.md), [release readiness](PRODUCTION_READINESS.md)                                                                                       |
| Deployment and recovery                      | [Environment setup](ENVIRONMENT_SETUP.md), [deployment](docs/DEPLOYMENT.md), [architecture](PRODUCTION_ARCHITECTURE.md), [backup and recovery](BACKUP_AND_RECOVERY.md), [incident response](INCIDENT_RESPONSE.md) |
| Privacy and data operations                  | [Counsel-review privacy draft](PRIVACY_AND_DATA.md), [export/closure/purge runbook](docs/PRIVACY_OPERATIONS.md), [proposed DPA schedules](DPA_DRAFT.md)                                                           |
| Market learning and positioning              | [Market opportunity](MARKET_OPPORTUNITY.md), [customer personas](CUSTOMER_PERSONAS.md), [competitor analysis](COMPETITOR_ANALYSIS.md), [positioning](POSITIONING.md), [GTM strategy](GTM_STRATEGY.md)             |

The historical ZIP is retained for provenance; run the extracted application, not the archive. OpsPilot source code is available under the [MIT license](LICENSE).
