# P0-07 permission-scoped export and privacy lifecycle evidence · 2026-12-12

## Decision and scope

**Local P0-07 implementation gate: GREEN on synthetic PostgreSQL 16 fixtures.** This builds on pushed P0-06 `bc0d360` and adds migration `0011_privacy_lifecycle`, streaming account/workspace exports, multi-workspace account closure, closing-workspace access controls, lifecycle-aware mail/workers, a guarded operator purge, Settings/AppShell controls, and eight adversarial privacy groups.

**Real customer data, public deployment and paid launch remain NO-GO.** `PRIVACY_AND_DATA.md` is still a counsel-review draft. This document proves primary-database behavior on disposable fixtures, not legal compliance, statutory-retention completeness, managed-PostgreSQL behavior, browser/container compatibility on this revision, external-provider completion, or backup/PITR erasure.

Environment: Node `22.22.3`, Next.js `16.4.6`, embedded PostgreSQL `16.16` on loopback, split `opspilot_migrator` / restricted `NOINHERIT NOBYPASSRLS opspilot_runtime` roles, billing/external AI off, no external SMTP/AI/payment calls.

## Implemented contracts

### Migration and least privilege (`0011`)

- `tenants`: `lifecycle_status`, `closure_requested_at`, `purge_after`, `closure_requested_by`, `legal_hold`, lifecycle check and closing/purge index.
- `users`: `account_status`, `deleted_at` and account-lifecycle check.
- `mail_jobs`: nullable `recipient_hash`, `user_id`, `tenant_id`, FKs and routing indexes. Legacy null-routing jobs remain supported only through a post-claim eligibility recheck.
- `workspace_purge_receipts`: UUID, numeric tenant ID, slug SHA-256, ticket reference, operator role and timestamp; unique per purged tenant and no runtime table grant.
- Reviewed security-definer helpers restrict invitation claims/due-workflow discovery to active tenants, revoke pending invitations for a closing account email, and recheck mail eligibility after payload decryption.
- `opspilot_scrub_own_notifications(integer,integer)` checks both tenant and user GUCs before scrubbing only direct caller notifications. Runtime does **not** receive `UPDATE` on `notifications`.
- `opspilot_purge_closed_workspace(integer,text,text,text)` checks `session_user='opspilot_migrator'`, state, grace, hold, exact confirmation and ticket format. `PUBLIC`/runtime execution is revoked. The audit trigger permits only the internal FK cascade at trigger depth >1 under the matching transaction-local purge GUC; ordinary audit edits remain prohibited.
- No default privileges were added for future objects. Fresh catalog: **41** public tables, **35** with `tenant_id` (**33** tenant-owned RLS tables plus exact exceptions `mail_jobs` and `workspace_purge_receipts`), and **34** total RLS tables including user-scoped `notification_reads`.

### Permission-scoped NDJSON export

| Surface                        | Authorization and contents                                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/auth/export`        | Session + CSRF + strict `{currentPassword}`; 10/hour/user. Own profile, all own membership metadata, session IP/user-agent/timestamps, and self datasets across active memberships in active/closing workspaces: direct notifications/receipts, own AI history, and eligible self-linked employee/attendance/leave/payroll/time entries. Suspended/deleted memberships are listed as restricted and their self datasets are omitted |
| `POST /api/workspace/export`   | Session + CSRF + strict `{currentPassword}`; 10/hour/tenant/user. Basic workspace profile plus explicit datasets gated by resolved role + custom permissions. Closing tenant: owner only                                                                                                                                                                                                                                            |
| HR / payroll / audit / members | Employee basics require HR view/payroll; compensation and payroll runs require `hrms:payroll` or `hrms:confidential`; confidential notes require `hrms:confidential`; members/invitations require `workspace:users`; audit requires `workspace:audit`                                                                                                                                                                               |
| Documents / AI                 | Document and historical-version metadata follow role/visibility and contain decoded-byte SHA-256 only. AI history is user-owned under RLS even when an owner exports the workspace                                                                                                                                                                                                                                                  |

Both exporters use a dedicated runtime pool client, `REPEATABLE READ READ ONLY`, tenant/user `LOCAL` GUC scope, explicit source/column allowlists, stable keyset pagination and at most **500 rows per query**. Every `ReadableStream` `pull`/`cancel` and connection callback re-enters the captured tenant scope; Next.js may invoke them after the route's AsyncLocalStorage boundary has returned.

Framing is `opspilot-privacy-ndjson/v1`: header → consecutively sequenced records → final `complete` manifest. The manifest carries start/completion timestamps, total rows, per-dataset rows/chunks including zero-row datasets, and SHA-256 of every preceding UTF-8 line including newlines. Errors emit only `export_error`/`incomplete` and never a valid manifest; cancellation/error rolls back and releases the snapshot client. Settings verifies framing, IDs, sequences, all counts and digest before saving.

Secrets, credential/token hashes, invitation codes/hashes, encrypted AI keys, Stripe customer IDs, mail payloads, idempotency response bodies, raw document bytes and extracted text previews are excluded. Completion audit events mean completed server generation, not confirmed recipient download.

### Account closure, ownership and session races

`POST /api/auth/delete` (5/hour/user) confirms password + exact email in one transaction with deterministic user/tenant locks. It:

1. Rejects the last active owner of an **active** workspace (409). Ownership is grantable only through `transfer_ownership` (5 attempts/hour/user) to an active verified target with owner password confirmation.
2. Marks every membership deleted, deletes all sessions, revokes pending invitations to that email across workspaces, and cancels/scrubs applicable queued mail.
3. Scrubs direct notification content/read receipts and own AI content/structured pending actions; unlinks employee login while retaining employment history.
4. Replaces direct identity/contact/credential/token fields with an unusable tombstone, freeing the email for an unrelated new user ID without inheriting old memberships/invitations.

Finance/audit attribution, employment and other tenant-controller business records are intentionally retained; disabled login is not represented as total erasure.

Session issuance now proves self-membership under the caller's original RLS scope, enters the verified `{tenantId,userId}` scope, and takes a membership `SHARE` lock through insertion. This handles PostgreSQL's row-locking enforcement of the `FOR ALL` tenant policy while serializing with member suspension/session deletion. The pool also invalidates its cached session-GUC binding on every `ROLLBACK`, without attempting a `SET` inside an aborted transaction.

### Workspace closure and guarded purge

- Owner password + exact slug + terminal/non-paid hosted billing (`canceled` when a Stripe customer exists, with no future `paidThrough`) starts a **30-day** `closing` grace period. Workflows are disabled; queued/scheduled executions, pending AI actions, invitations and queued workspace mail are cancelled/scrubbed; other users' sessions for that tenant are revoked.
- Owners and members can re-authenticate for `/auth/me`, logout, account export and account deletion. Only owners can read workspace settings, export workspace data or cancel closure. Module/search/notification/billing/mutation APIs return 423. Account-level transitions to active workspaces remain available; only an owner can switch into a closing target.
- Daily sweeps, due-workflow discovery and workspace-mail eligibility exclude non-active/deleted scopes. Account-scoped recovery remains available to an active closing-only identity with an unexpired reset token; every routed recipient must match both user ID and payload email. Cancellation restores access but does not restore cancelled work/invitations or re-enable workflows.
- No automatic/runtime tenant purge exists. `scripts/postgres/purge-closed-workspace.ts` uses only `MIGRATOR_DATABASE_URL`, exact `PURGE <slug>` and a ticket reference. It resolves restrictive financial FKs in order, erases tenant-owned rows, tombstones sole-workspace identities and revokes their outstanding email invitations, preserves shared users/unrelated tenants, and commits a hash-only receipt.
- **Boundary:** the 30-day timer is not a statutory-retention engine. `legal_hold` and two-person ticket review must block purge until counsel-approved finance/audit/HR retention duties expire. Legal-hold SQL currently relies on migrator review + external ticket evidence.

## Executable regression and failure-injection evidence

Clean database recreated from canonical `0000`–`0011`; migration + runtime grants applied twice; production `next start` ran with the restricted runtime login and fixture-only mail transport. Command: `npm test`.

| Suite                                |      Passed | P0-07-relevant coverage                                                                                                                                         |
| ------------------------------------ | ----------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Original API/domain/security/tenancy |     29 / 29 | Existing auth, rotation, RBAC, invitation, billing, finance and module regressions                                                                              |
| Launch/worker/provider fixtures      |       6 / 6 | Worker retry/restart, loopback SMTP delivery/scrub, signed billing event boundaries                                                                             |
| RLS / ACL / pool                     |       8 / 8 | Exact two-item control-plane exception guard + runtime receipt denial; fail-closed and concurrent RLS; clean and aborted multi-scope `ROLLBACK` cache rebinding |
| Financial integrity                  |     10 / 10 | Idempotency, stock/ledger, project spend and payroll confidentiality                                                                                            |
| SQL reporting / pagination           |       4 / 4 | High-cardinality SQL equivalence and bounded reads                                                                                                              |
| **Privacy lifecycle**                |   **8 / 8** | Detailed below                                                                                                                                                  |
| `SIGKILL` durable replay             |       1 / 1 | Committed financial response survives process kill/restart                                                                                                      |
| **Total**                            | **66 / 66** | **0 failed**                                                                                                                                                    |

The eight privacy groups establish:

1. **530-row export + stream safety:** 530 customers cross the 500-row API page boundary into exactly two ordered, unique chunks; cross-tenant/raw-document/text-preview/AI-key/CSRF/session canaries are absent; three document visibility classes have correct hashes. A separate 75-row snapshot excludes a row committed after `Response` creation. Injected failure after five records at batch size two yields `export_error`, no manifest and no idle transaction. Cancelling after the header yields `cancelled`, no completion callback/audit, unchanged pool count and no idle transaction.
2. **Role and multi-workspace scope:** salesperson export includes authorized CRM/workspace-visible document/own AI but excludes finance, HR/compensation/notes, audit, members/invites, procurement/workflows, HR-only files and owner identity. An explicit empty salesperson role-permission matrix reduces a second export to `workspace_profile` with accurate `authenticated` metadata. Account export spans two workspaces' direct self records but not tenant business collections or broadcast notifications; suspension removes that workspace's self datasets and records `membership_suspended`.
3. **Account closure atomicity and separation:** sole-owner 409, five wrong-password transfer attempts followed by a 429 even with the correct password, password-confirmed transfers across two workspaces, injected failure after the first workspace rolls back every mutation, then successful closure scrubs notifications/AI/mail/tokens/sessions/invites, unlinks employment, preserves audit/finance history, revokes successor workspace cookies (successors re-login as owners), and permits a fresh unrelated registration with the same email.
4. **Ownership concurrency:** four dual-owner deletion races each produce `[200,409]` and one surviving active owner; four transfer-vs-delete races produce either `200/409` or allowed transfer rejection + `200` deletion, always one active owner and no 5xx.
5. **Workspace closing behavior:** non-owner/wrong-slug/non-terminal `canceling` + future-paid-through guards; revoked old member cookie but restricted member re-login; owner/member module lockdown; revoked invitation refusal; disabled workflow/cancelled execution; due-sweep exclusion; queued and legacy workspace-mail suppression; valid closing-only account recovery delivery/scrubbing; post-reopen mismatched user-ID/payload-recipient cancellation; owner closing export; reversible access without automatic workflow re-enable.
6. **Membership revocation race:** four concurrent member-login vs owner-suspension rounds always end with no usable challenger session and zero session rows for that tenant/user, regardless of which operation wins.
7. **Closing-member self-service and transitions:** member business/workspace export/settings denial, self-only account export with `lifecycle_status:"closing"`, safe acceptance of an external active invitation, denial of non-owner switch back into closing, direct account deletion while still scoped to a closing workspace, and owner create/switch-out/owner-only switch-back/export/cancel.
8. **Guarded purge:** runtime function denial; immutable ordinary audit; grace, wrong-confirmation, legal-hold and non-terminal/future-paid billing refusal; fixture-only timestamp aging; CLI receipt; zero remaining rows across every `tenant_id` table except receipts; surviving unrelated tenant and immutable audit; sole-user tombstone/account-mail erasure and external-invite revocation; shared-user/account-mail/other-session survival; runtime receipt denial; and no invitation/membership inheritance on fresh email registration.

## Migration, demo and preview rehearsals

### Seeded disposable demo (`opspilot_privacy_demo`, non-production fixture mode)

- Recreated empty, applied `0000`–`0011` + grants twice: **12** journal rows.
- Seeded and reseeded as restricted runtime with explicit demo opt-in: `{seeded:true,tenantId:1}` then `{seeded:false,tenantId:1}`.
- Synthetic contents: **2** tenants, **6** users, **6** customers, **22** transactions, **5** invoices, **0** initial mail jobs; project-spend drift **0**.
- Restricted ACL probe passed: no elevated role membership, DDL/schema/journal/ownership/TRUNCATE/session-update/audit-edit rights. Effective privacy ACLs: self-scrub execute `true`; runtime purge execute / notification update / receipt select all `false`.
- RLS probe: unscoped customers `0`, scoped tenant 1 customers `5`, tenant 1 query for tenant 2 customers `0`.
- One-shot restricted worker and `npm run metrics` passed in disposable fixture mode. Production mode correctly refused the `*_demo` DSN; this is an intentional `validateRuntimeConfig()` guard, not a failure waived for evidence.

### Production-configured synthetic preview (`opspilot_preview`)

- Separate **empty** DB (0 users/0 tenants), production migrations + grants applied twice, production one-shot worker and metrics passed. No seeded DB was renamed to bypass the migrator's demo-fixture refusal.
- Started with `NODE_ENV=production`, runtime-only DB credentials, billing/external AI off, and all test/mail fixture flags and provider credentials absent.
- HTTP checks: `/api/health`, `/`, `/demo`, `/login`, `/register`, `/app` all **200** with `X-Content-Type-Options:nosniff` and `X-Frame-Options:SAMEORIGIN`; unauthenticated `/api/auth/me` returns **401**. `/demo` is the tab-local fictional walkthrough and does not use seeded records.

## Static and supply-chain gates

- `npm run typecheck` and `npm run lint`: pass.
- `npx drizzle-kit generate`: `No schema changes`; `0011` SQL/snapshot/journal consistent.
- Secret-free build `env -u DATABASE_URL -u OPSPILOT_SECRET_KEY NEXT_TELEMETRY_DISABLED=1 npm run build`: **47/47** static pages.
- `npm audit --omit=dev --audit-level=low`: **0** vulnerabilities. Full audit: **4 moderate**, 0 low/high/critical, limited to development Drizzle/esbuild transitive tooling; no `--force` downgrade.

## Explicit non-evidence and follow-up

- **P0-08 is next:** redacted structured logs/correlation IDs, queue/pool/worker health and heartbeat are not delivered by P0-07. Unexpected route errors still use generic client responses.
- Docker/Chromium are unavailable in this sandbox. No current-revision container or real-browser run is claimed; the Settings verifier was typechecked/tested at contract level, not exercised in Chromium here.
- Embedded PG16 is not managed PostgreSQL, PgBouncer, HA, a soak/load test or a large-export benchmark. Browser downloads buffer the export; use streaming clients for large data.
- Loopback/fixture SMTP is not internet deliverability, bounce handling or relay retention/deletion evidence. Signed/stubbed Stripe tests are not hosted merchant reconciliation. Deterministic/disabled AI is not provider export/deletion evidence.
- Raw document bytes require a separate authorized download flow. Non-authenticated workspace data subjects still require controller/operator-assisted rights handling.
- Counsel must approve retention/hold schedules and controller/processor terms. No encrypted off-site backup, key escrow, PITR, measured RTO/RPO, backup erasure/reapplication or subprocessor deletion was performed.
