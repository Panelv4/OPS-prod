# OPS-prod engineering backlog · 2026-12-12

This ledger is based on direct source review of commit `c36d002` and disposable local execution. It supersedes neither the historical archive findings in `AUDIT.md` nor the release evidence in `PRODUCTION_READINESS.md`; it tracks the current transformation.

## Baseline architecture and inventory

- **Frontend:** Next.js 16 App Router, React 19 client screens, Tailwind v4, custom UI primitives, Recharts. `WorkspaceProvider` holds only the CSRF token in memory; the session bearer is an HttpOnly cookie.
- **Backend:** 25 same-origin JSON route modules under `src/app/api`, Zod validation, streamed body limits, server session lookup, active-membership resolution, role/custom permission checks, and Drizzle ORM over node-postgres.
- **Data:** 40 application tables across identity, CRM, procurement/inventory, sales, documents, immutable cash ledger, HR/payroll estimates, projects/time, workflows, financial idempotency receipts, notifications, AI, billing and telemetry. Eleven versioned SQL migrations. Composite tenant foreign keys protect cross-module relations; migrations 0007–0009 enforce RLS on all 33 tables with `tenant_id` plus per-user notification receipts. The `c36d002` baseline had seven migrations and no RLS.
- **Auth:** bcrypt, hashed opaque session/verification/recovery/invitation tokens, 14-day absolute sessions, email verification gate, CSRF and origin checks, database-backed fixed-window throttles, session revocation on security transitions.
- **Billing:** Stripe **test-mode only** Checkout/Portal and signed raw-body webhook reconciliation. No live charging mode and no external provider credentials in this environment.
- **Jobs:** PostgreSQL-backed encrypted mail outbox and workflow checkpoints; SKIP LOCKED claims, exponential retry, terminal failed states, daily tenant sweeps, graceful stop flag.
- **Files:** Base64 content in PostgreSQL (current and version rows), 5 MiB decoded limit, MIME/extension/shallow-signature validation, role/visibility checks. No external object storage or malware scanner.
- **Operations:** non-root multi-stage Dockerfile, Compose with separate bootstrap/migrator/runtime credentials, CI with PostgreSQL service and disposable Compose rehearsal, custom-format backup and guarded restore scripts. No local Docker daemon in this sandbox.

### API surface reviewed

| Route | Methods | Primary server gate |
|---|---|---|
| `/api/health` | GET | Public read-only schema probe |
| `/api/auth/register`, `/login`, `/password-reset` | POST | Public, throttled and schema validated |
| `/api/auth/logout`, `/me` | GET/POST/PATCH as implemented | Session; CSRF on mutations |
| `/api/workspace`, `/workspace/members` | GET/POST/PATCH/DELETE | Membership + action-specific owner/RBAC checks |
| `/api/dashboard` | GET | `dashboard:view` + per-source permissions |
| `/api/crm/customers`, `/crm/customers/import`, `/crm/leads` | GET/POST/PATCH/DELETE | CRM permissions |
| `/api/projects` | GET/POST/PATCH/DELETE | Project permissions + related-object checks |
| `/api/sales/invoices` | GET/POST/PATCH | Sales permissions; refund has a separate gate |
| `/api/finance` | GET/POST/PATCH | Finance view/write/reverse permissions |
| `/api/inventory`, `/procurement` | GET/POST/PATCH | Module + adjustment/approval/finance gates |
| `/api/hrms` | GET/POST/PATCH | HR view/write/confidential/payroll and self checks |
| `/api/documents` | GET/POST/DELETE | Document permissions + visibility |
| `/api/notifications`, `/search` | GET/PATCH, GET | Caller audience / per-entity module permissions |
| `/api/ai` | GET/POST | `ai:use` + per-tool/source/confirmation gates |
| `/api/automations` | GET/POST/PATCH/DELETE | Automation view/write/approve gates |
| `/api/billing`, `/billing/webhook` | GET/POST | Owner billing / Stripe test webhook signature |

### What already works locally

- Reproducible clean install, lint, typecheck and a 44-route production build without runtime secrets.
- Clean and populated split-role migrations (twice, with grants) and restricted runtime ACL verification.
- PostgreSQL RLS fail-closed behavior, unfiltered cross-tenant denial, tenant-only membership writes, per-user AI/receipt policies, 60 interleaved DB operations and 64 concurrent HTTP requests over the 8-connection pool (`docs/EVIDENCE_P0_01_RLS_2026-12-12.md`).
- Registration, private-fixture email verification, login/logout, recovery, narrow email/token-bound invitation claim, workspace switching and all seven default roles.
- Tenant-scoped CRM, projects/time, quotations/orders/invoices, recorded payments/refunds, cash ledger/reversals, inventory/procurement, HR estimates, documents, search, notifications, deterministic AI and approved workflows.
- Concurrent final-invoice-payment serialization and tenant-paired foreign keys.
- Durable financial idempotency across concurrent requests and a `SIGKILL` server restart, receipt column ACL/expiry/reuse, exact PO payout/stale-state handling, atomic lead conversion, trigger-owned project spend and pre-aggregation payroll confidentiality (`docs/EVIDENCE_FINANCIAL_INTEGRITY_2026-12-12.md`). Full native gate: **57/57** tests including SQL reporting/pagination.
- SQL-side Finance, Dashboard and AI aggregates, independent bounded ledger/AR/AP pagination with UI controls, exact-count bounded AI previews, and five targeted report indexes (`docs/EVIDENCE_P0_06_REPORTING_2026-12-12.md`).
- Persistent workflow delay/approval/retry behavior and encrypted mail delivery to a loopback sink.

## Prioritized findings and execution queue

Severity reflects potential customer impact, not CVSS scoring. Status is updated only after executable evidence exists.

| ID | Priority | Finding | Planned/implemented disposition |
|---|---|---|---|
| P0-01 | Critical | No PostgreSQL RLS; an omitted application filter exposes a tenant row under the shared runtime login | **IMPLEMENTED / GREEN locally (2026-12-12):** migrations 0007–0008, request boundaries, pre-queue pool binding, membership/invitation bootstrap policies, scoped worker/metrics, and direct/concurrent evidence in `docs/EVIDENCE_P0_01_RLS_2026-12-12.md`. Hosted PostgreSQL/session-pool deployment verification remains external. |
| P0-02 | Critical | Development lockfile has `cross-spawn` critical/high advisories and `minimatch` low advisory; Drizzle generator transitives retain moderate esbuild advisories | **REMEDIATED / AMBER residual:** `c1992ee` removed critical/high/low findings; production audit is zero. Four moderate development-only Drizzle/esbuild advisories remain without a safe compatible fix; no force downgrade. |
| P0-03 | High | Client retries/double submissions for invoice payments, refunds, manual ledger entries, vendor payments and payroll disbursement are not persistently idempotent | **IMPLEMENTED / GREEN locally (2026-12-12):** migration 0009 receipts, canonical request hashes, atomic reservation + mutation + response, pre-replay permissions, seven-day definer-only cleanup, column ACLs, stable browser keys/single retry, and concurrent + `SIGKILL` restart replay evidence in `docs/EVIDENCE_FINANCIAL_INTEGRITY_2026-12-12.md`. AI receipt expense saves are covered too; non-listed creation endpoints and external side effects are not claimed exactly-once. |
| P0-04 | High | Lead conversion invents a deliverable `.com` email and does not atomically lock/convert the lead | **IMPLEMENTED / GREEN locally (2026-12-12):** valid email required, lead locked transactionally, case-insensitive tenant/email customer uniqueness arbitrates concurrent conversions/imports without tenant-wide locks; missing-email recovery, repeat and concurrent conversion tests pass. |
| P0-05 | High | Project `spentCents` is directly editable and can diverge from posted project expenses | **IMPLEMENTED / GREEN locally (2026-12-12):** signed-delta ledger triggers own posted project debit totals; API/SQL direct spend edits are rejected, project moves lock deterministically, and migration 0009 reconciles historical values under lock. Operator preflight/backfill review is mandatory; see deployment and financial evidence docs. |
| P0-06 | High | Financial/report reads fetch complete tenant tables and aggregate/filter in JavaScript | **IMPLEMENTED / GREEN locally (2026-12-12):** SQL-side Finance/Dashboard/AI aggregates, independent ledger/AR/AP pages (default 50, max 100) + UI, bounded exact-count Dashboard/AI previews, partial bulk-reminder suppression, migration 0010's five targeted indexes, and high-cardinality SQL-equivalence tests in `docs/EVIDENCE_P0_06_REPORTING_2026-12-12.md`. Deep-cursor/load tuning is P2-01; non-financial workspace lists are P2-04. |
| P0-07 | High | No customer account/workspace export or safe account deletion implementation | Add permission-scoped exports, account tombstoning/revocation, workspace closure/purge safeguards and privacy tests |
| P0-08 | High | Unexpected API failures are swallowed without structured logs or correlation IDs; health is liveness/readiness-only and worker health is absent | Add redacted structured telemetry, request IDs, metrics/queue health, pool limits/timeouts and worker heartbeat |
| P0-09 | High | Finance filtered payroll only after computing totals, while Dashboard/AI also aggregated confidential payroll for users without HR payroll rights | **IMPLEMENTED / GREEN locally (2026-12-12):** shared `canViewPayroll()` gate excludes payroll in SQL before Finance, Dashboard and AI aggregation; exclusion is disclosed in UI/API and verified against independent SQL totals in the financial suite. |
| P1-01 | High | Self-service attendance accepts arbitrary date/time; leave trusts client day count and permits invalid re-review transitions | Enforce server time for self punches, validate ranges/balances, and make review transitions consistent |
| P1-02 | High | Vendor overpayment is silently clamped; PO receipt lock ordering can deadlock | **IMPLEMENTED / GREEN locally (2026-12-12):** locked PO payout rejects overpayment atomically, accepts exact `amountCents` and expected-paid stale protection (409), persists settlement checks/idempotency, and sorts stock locks consistently with invoice posting; reversed-order concurrent stock tests pass. |
| P1-03 | High | Hosted Billing performs Stripe network calls while holding a DB transaction/tenant lock; reconciliation similarly mixes provider I/O with DB locks | Separate provider reads/writes from short DB transactions and retain authoritative reconciliation/idempotency tests |
| P1-04 | High | Mail delivery holds a DB row-lock transaction across SMTP I/O; jobs lack tenant metadata, error class and lease recovery observability | Add leased processing outside transactions, tenant metadata, retry/dead-letter inspection and restart tests |
| P1-05 | Medium | Bcrypt cost 10 and 8-character password floor are below a stronger SaaS baseline; no global account-disable flag or session management view | Raise cost/minimum for new credentials with legacy verification compatibility; add deactivation and active-session revocation |
| P1-06 | Medium | AES-GCM payload has no version/AAD or strict canonical decoding; key rotation is undocumented | Add versioned authenticated encryption with AAD and legacy read compatibility; document rotation |
| P1-07 | Medium | Billing lacks trial entitlement handling, real sandbox rehearsal, disputes/price-switch matrix and authorized live configuration | Implement/test what can be proven locally; keep live launch blocked pending merchant credentials and explicit authorization |
| P1-08 | Medium | Backups are unencrypted local logical dumps; off-site/PITR and automated scheduling are external | Add authenticated encryption, checksums, retention/off-site upload hooks and an isolated restore drill with measured timing |
| P1-09 | Medium | File content is duplicated in current/version rows and detail responses include base64; no encryption/malware scanning | Remove accidental detail payload exposure, correct usage reporting, evaluate versioned encryption; document scanner/object-store boundary |
| P2-01 | Medium | No current synthetic load/connection-pool benchmark or worker soak/recovery evidence | Add reproducible load and worker interruption tests; report before/after p50/p95/p99/RPS/errors/memory/connections |
| P2-02 | Medium | Team assignments are display strings rather than membership-backed ACLs; project access is workspace-wide | Preserve working behavior; document limitation and avoid claiming per-project ACLs until designed/tested |
| P2-03 | Medium | Browser accessibility, multi-browser coverage, CSP nonce/HSTS at trusted ingress, MFA/SSO and independent review remain open | Add feasible browser/security checks; leave external/independent gates explicitly open |
| P2-04 | Medium | CRM, Projects, Sales, Procurement, Inventory, Documents and HRMS workspace list endpoints still return tenant-wide collections outside P0-06's financial/report scope | Add bounded cursor/page contracts and UI pagination per module before claiming large-tenant scale; preserve permission-filtered counts |

## External blockers (not bypassed)

- No authorized public staging/production environment, DNS/TLS ingress, managed PostgreSQL/PITR, off-site backup bucket, real sending domain/inbox, Stripe sandbox merchant, or live-payment authorization is supplied.
- Docker Engine and Chromium are absent locally; native PostgreSQL/API tests can run here, while packaged container and browser evidence must be rerun in CI or an authorized environment.
- Legal entity/operator details, retention schedule, counsel review, incident contacts and independent penetration/security review require human owners.
