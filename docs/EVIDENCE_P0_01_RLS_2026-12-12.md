# P0-01 tenant isolation and RLS evidence · 2026-12-12

## Verdict and scope

**GREEN for the locally testable P0-01 gate on disposable PostgreSQL 16 with synthetic data.** This is defense-in-depth behind the existing server-side RBAC and tenant predicates, not a claim of production certification or arbitrary-SQL containment. Public/customer launch remains **NO-GO** until the remaining backlog and external gates close.

Baseline `c36d002` had no RLS. This phase adds two additive, journaled migrations:

- `drizzle/0007_tenant_rls.sql`: tenant policies on 30 tables with `tenant_id`, stricter tenant+user policies on `ai_messages` and `notification_reads`, and the narrow `opspilot_due_workflow_tenants()` worker-discovery function.
- `drizzle/0008_control_plane_rls.sql`: RLS on `workspace_members` and `workspace_invitations`, plus the narrow single-use `opspilot_claim_invitation(text,text)` bootstrap function.

The catalog regression test requires every present or future public table with a `tenant_id` column to have `relrowsecurity = true`. Current coverage is **32/32 tenant-ID tables plus `notification_reads` = 33 RLS-protected tables** out of 39 application tables.

## Implementation

- `withRequestScope` wraps all **56 exported HTTP handlers**. Authentication binds only that request's private mutable scope after server-side session/user/membership verification; no client tenant selector is trusted.
- A user-only scope is permitted briefly after opaque-session or password verification so login and workspace switching can read only that user's own memberships. Membership `INSERT`/`UPDATE`/`DELETE` still require the active tenant; self-read does not permit self-insertion into another tenant.
- Public and existing-account invitation redemption calls `opspilot_claim_invitation`, which atomically checks SHA-256 token hash, normalized email, pending status and expiry and changes only `status`. Direct invitation table access remains tenant-only.
- `withTenantScope` provides lexical, immutable scopes for onboarding completion, webhook reconciliation, workflow steps/sweeps, metrics and seed operations. No `AsyncLocalStorage.enterWith()` remains.
- The `node-postgres` boundary captures scope **before** pool queuing and binds `opspilot.tenant_id` / `opspilot.user_id` on the physical client before each statement. Identical consecutive scopes reuse the cached binding; a different scope is rebound before the query. Streaming `Submittable` queries are rejected because the current API is result-based and does not use them.
- Pool size is bounded by `DB_POOL_MAX` (default 8, valid 1–50); connection, statement, lock, idle-transaction and query timeouts are configured.
- Worker discovery returns only due tenant IDs; each execution and daily sweep runs in that tenant's scope. Operator metrics iterate tenants and query each tenant under RLS rather than acquiring `BYPASSRLS`.
- Application-level tenant predicates and all seven-role permission checks remain in place. RLS is an additional barrier for omitted predicates, not a replacement for RBAC.

### Defects caught by the new adversarial tests

The phase did not assume the first wrapper was correct. Tests exposed and led to fixes for:

1. `node-postgres` resuming queued pool waiters in the releasing request's async context (fixed by pre-queue scope capture carried on the query config).
2. Async assimilation of a returned Drizzle thenable after an ALS `run()` had exited (fixed by awaiting work inside the scope).
3. Nested `enterWith()` not propagating from `getAuthContext()` to its route caller (removed; replaced by a synchronous per-request boundary).
4. A stale empty checkout scope overriding tenant activation later in a registration transaction (removed; each statement reads the active lexical/request scope).

## Reproduced verification

Environment: Node `22.22.3`, disposable embedded PostgreSQL `16`, loopback `127.0.0.1:55432`, split non-superuser `opspilot_migrator` and `NOINHERIT NOBYPASSRLS` `opspilot_runtime` roles. No real credentials, customer data, external mail, external AI or live payment calls were used.

| Gate | Result |
|---|---|
| Populated `opspilot_test`: 0007 then 0008; `npm run db:migrate -- --grant-runtime` twice | PASS; journaled/idempotent and runtime grants applied |
| Fresh empty `opspilot_final_demo`: all nine migrations twice | PASS |
| Fresh demo seed then immediate reseed | PASS: `{ seeded: true, tenantId: 1 }`, then `{ seeded: false, tenantId: 1 }` |
| Fresh demo unfiltered confidential-customer query | PASS: unscoped 0, Meridian 0, Northstar 1 |
| Fresh demo unfiltered membership queries | PASS: Meridian 5 rows all Meridian; Northstar 1 row all Northstar |
| `node tests/ops-rehearsal.mjs acl` as runtime | PASS: no elevated membership, DDL, journal access, ownership, TRUNCATE or audit edits |
| `npm test` | PASS: 29/29 API/unit/RBAC groups, 6/6 launch/worker/mail/billing TAP tests, 6/6 direct RLS/catalog TAP tests (**41/41**) |
| Direct unscoped read / insert / cross-tenant update | PASS: 0 rows / SQLSTATE `42501` / 0 rows changed |
| Membership and invitation adversarial tests | PASS: self-read allowed, forged self-insert `42501`, invitation hidden, wrong email/replay denied |
| Per-user AI messages and notification receipts | PASS: cross-user read/insert denied |
| Concurrent DB scope proof | PASS: 60 interleaved A/B operations (queries and transactions) over an 8-client pool; every returned row and physical GUC matched its caller |
| Concurrent real HTTP proof | PASS: 64 interleaved same-/cross-tenant requests over the production server and 8-client pool; own records 200 with exact IDs, cross-tenant records 404 |
| One-shot worker and per-tenant operator metrics | PASS |
| Secret-free production build | PASS: 44/44 pages generated |
| `npm run lint`, `npm run typecheck`, `git diff --check` | PASS |

The concurrency checks are correctness/isolation tests, **not** throughput or latency benchmarks.

## Deployment requirements and explicit boundaries

1. Run all migrations through `opspilot_migrator` and apply `scripts/postgres/runtime-grants.sql` (`npm run db:migrate -- --grant-runtime`) before starting the new web/worker release. 0008 grants the new claim function; runtime remains non-owner and `NOBYPASSRLS`.
2. **Use direct PostgreSQL or session pooling only.** Scope uses session-level GUCs cached per physical `pg` client. Transaction/statement poolers (for example PgBouncer transaction mode) can move statements across server sessions and are **not supported** by this binding strategy. Do not place this release behind one without redesigning and re-proving scope binding.
3. Existing unscoped scripts using the runtime role will intentionally see zero tenant-owned rows or fail `WITH CHECK`; port them to explicit server-verified scope. Do not grant `BYPASSRLS` to the web or worker.
4. Global identity/coordination tables (`users`, `tenants`, `sessions`, `rate_windows`, encrypted `mail_jobs`, and global provider idempotency `gateway_events`) do not carry `tenant_id` and remain application-authorized control-plane tables. Their queries and least-privilege grants still require review; RLS coverage figures do not claim otherwise.
5. PostgreSQL custom GUCs are settable by the connected role. These policies protect against application filter/scope mistakes; they are not a sandbox against arbitrary SQL execution as the runtime role. Parameterized queries, input validation, least privilege and injection testing remain mandatory.
6. The migrator/table owner and PostgreSQL superuser remain privileged operational roles. Protect their credentials and never use them for application traffic.
7. Docker/Compose, Chromium, managed PostgreSQL high availability, PITR and an authorized hosted session-pooled staging environment were unavailable here. Those remain separate release gates; historical CI on another commit is not evidence for this phase.
