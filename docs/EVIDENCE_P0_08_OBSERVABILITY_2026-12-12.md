# P0-08 redacted observability, bounded PostgreSQL and worker-health evidence · 2026-12-12

## Decision and scope

**Local P0-08 implementation gate: GREEN on synthetic PostgreSQL 16 fixtures.** This working tree builds on pushed README revision `efeeaa7` and P0-07 `0fc7c3d`. It adds migration `0012_operational_health`, correlated/redacted structured telemetry, bounded per-route HTTP metrics, validated PostgreSQL pool/query deadlines and saturation gauges, indexed aggregate queue/webhook health, durable worker heartbeats, authenticated operational health, runtime health CLIs, and Compose worker-health wiring.

This is engineering evidence for disposable local services only. It is not a hosted deployment, managed-PostgreSQL/PgBouncer test, container or real-browser run on this revision, external-provider rehearsal, sustained load/soak benchmark, telemetry-vendor integration, paging/SLO validation, or authorization to process real customer records.

Environment: Node `22.22.3`, npm `10.9.8`, Next.js `16.4.6`, embedded PostgreSQL `16.16` on loopback, split `opspilot_migrator` / restricted `NOINHERIT NOBYPASSRLS opspilot_runtime` roles, billing and external AI disabled, and no external SMTP/AI/payment calls. Operator contract: [OBSERVABILITY.md](OBSERVABILITY.md).

## Implemented contracts

### Request/background correlation and redacted structured telemetry

- Every one of the **29** `src/app/api/**/route.ts` modules enters `withRequestScope`, which composes the existing tenant-scope boundary with `withRequestTelemetry`. A maintainability test enumerates every route module, requires the wrapper, and proves its URL maps to a fixed route label.
- A syntactically valid incoming UUID `X-Request-ID` is normalized to lowercase; an absent/invalid value is replaced with a random UUID. Responses echo `X-Request-ID`, and API error envelopes include the matching `requestId`. Query strings and dynamic/unmatched paths never become metric labels.
- Each worker iteration gets a fresh UUID `correlationId`. Mail retry/dead-letter, workflow retry/dead-letter, heartbeat and worker lifecycle events use classified structured fields. Deferred privacy-export `pull` callbacks re-enter both the captured tenant scope and request-telemetry context; stream failures retain the originating request ID/route/export ID while emitting only an `export_error` / `incomplete` NDJSON trailer.
- Logs are single-line stdout/stderr JSON with fixed service/instance/event fields. Error telemetry is restricted to an allowlisted error class and recognized PostgreSQL SQLSTATE classes. Raw error messages, stacks, SQL/parameters, bodies, query strings, credentials/cookies, emails/hashes, tenant/user IDs and job payloads are not logged. Internal numeric execution/export IDs and opaque worker/instance IDs are allowed for authorized correlation.
- HTTP 5xx responses emit `http.request.error`; `OPSPILOT_LOG_REQUESTS=1` opts into all-request logs and `OPSPILOT_LOG_WORKER=1` opts into idle worker-iteration logs. Defaults avoid high-volume routine request/idle logging.
- In-process HTTP metrics have bounded cardinality (29 known routes plus `/api/unmatched`), status-class counters, mean/max duration and fixed-bucket p50/p95/p99 **upper bounds**. Duration measures request entry through `Response` creation (time to headers), not complete NDJSON download time. Global process state survives duplicate module instances in one runtime but resets on process restart; cluster aggregation is external.

### Bounded PostgreSQL pool and readiness deadlines

Validated defaults (all ranges are documented in [OBSERVABILITY.md](OBSERVABILITY.md)):

| Control                             | Default | Enforced behavior                                                                              |
| ----------------------------------- | ------: | ---------------------------------------------------------------------------------------------- |
| `DB_POOL_MAX`                       |     `8` | Integer `1..50`; shared by web or worker process, budgeted across replicas                     |
| `DB_POOL_IDLE_TIMEOUT_MS`           | `30000` | Idle client retirement                                                                         |
| `DB_POOL_CONNECTION_TIMEOUT_MS`     |  `5000` | Bounded pool acquisition; acquisition-timeout counter increments on timeout                    |
| `DB_POOL_ALLOW_EXIT_ON_IDLE`        |     `1` | Strictly `0` or `1`; values such as `yes` fail startup                                         |
| `DB_STATEMENT_TIMEOUT_MS`           | `15000` | PostgreSQL cancels overrun statements                                                          |
| `DB_LOCK_TIMEOUT_MS`                |  `5000` | Bounded lock waits                                                                             |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` | `20000` | Aborts abandoned idle transactions                                                             |
| `DB_QUERY_TIMEOUT_MS`               | `18000` | Client-side upper bound; must exceed statement timeout so PostgreSQL cancels first             |
| `DB_HEALTH_TIMEOUT_MS`              |  `2500` | Transaction-local statement/lock deadline plus wall-clock race for readiness/operations probes |

Pool telemetry reports total/idle/active/waiting connections, waiter high-water mark, acquisition timeouts and effective limits. Current saturation (`total >= max && waiting > 0`) degrades operational health. Existing pre-queue tenant-scope capture, per-statement rebinding and rollback GUC-cache invalidation remain intact. A health waiter that acquires after its wall-clock deadline releases the late client; failed probe connections are discarded rather than returned with uncertain transaction state.

`/api/health` is a bounded web/PostgreSQL readiness check, not a worker or queue check. It returns correlated `{ok:true,requestId}` / `200` or `{ok:false,requestId}` / `503` and never runs DDL or installs fixtures.

### Migration `0012`, queue/webhook aggregates and least privilege

- New non-tenant control-plane table `worker_heartbeats`: opaque hex worker ID, state, start/heartbeat/iteration/success/failure timestamps, classified failure code, counters, poll interval and graceful-shutdown marker. Checks constrain states, counters, IDs and stored failure classes. Runtime receives `SELECT, INSERT, UPDATE` only—never `DELETE`.
- Four indexes support health/retention without repeated terminal-history scans:
  - `worker_heartbeat_idx(heartbeat_at)`;
  - `gateway_events_created_idx(created_at)`;
  - `mail_finished_idx(status, finished_at)`;
  - `workflow_exec_completed_idx(status, completed_at)`.
- `opspilot_operational_queue_snapshot()` is a reviewed `STABLE SECURITY DEFINER` aggregate with fixed `search_path` and `TimeZone='UTC'`. It returns counts/timestamps only—no tenant/user IDs, event IDs, recipient hashes, payloads or error text. `PUBLIC` execute is revoked; runtime receives narrow `EXECUTE`.
- Mail exposes active `queued`/`due`/`retrying`, indexed oldest-due age, and bounded `sent24h`/`failed24h`. Thirty-day terminal-mail cleanup now includes the terminal-status predicate so it can use `mail_finished_idx`.
- Active-workspace workflows expose `pending`, `due`, `retrying`, `awaitingApproval`, indexed oldest-due age, and bounded `completed24h`/`failed24h`. Future delays and approval waits are not mislabeled as due backlog; closing workspaces are excluded. There are **no unbounded all-time terminal counters**.
- Terminal workflow failure now stamps `completed_at`; `failed24h` therefore measures failure time even when an execution started before the window. `0012` backfills null `completed_at` on pre-existing failed rows using their persisted retry marker capped at migration time, so recent legacy failures remain visible.
- Webhooks honestly report `deliveryMode:'synchronous_provider_retries'`, `backlogDepth:null`, `processed24h` and `lastProcessedAt`. Provider-owned synchronous retries are not represented as an internal durable queue of depth zero. All-time `processedTotal` was removed.
- `opspilot_prune_worker_heartbeats()` is a no-argument definer function called at worker startup. It deletes non-graceful rows older than 24 hours and graceful rows older than one hour without giving runtime table `DELETE`. `PUBLIC` execute is revoked and runtime has explicit `EXECUTE`.
- Fresh catalog remains **42** public tables and **34** RLS-enabled tables. Of **35** tables carrying `tenant_id`, **33** are tenant-owned RLS tables and the only reviewed non-RLS exceptions remain `mail_jobs` and `workspace_purge_receipts`; user-scoped `notification_reads` is the 34th RLS table. `worker_heartbeats` is non-tenant operational metadata and does not weaken tenant RLS.

### Worker state machine and actionable health interfaces

Worker IDs are opaque `SHA-256(hostname + ':' + OPSPILOT_WORKER_REPLICA)` prefixes; raw hostnames are neither stored nor logged. Startup upserts `starting`, iteration start writes `running` + iteration timestamp, success writes `idle` + success timestamp and clears failures, and caught failure records a classified failure code/consecutive count. A timer refreshes heartbeats during long asynchronous work. Graceful `SIGINT`/`SIGTERM` or `--once` marks `stopping`/`shutting_down` and exits cleanly.

- Fresh `starting`, `failing`, `stuck` (running beyond `WORKER_MAX_ITERATION_MS`) and any non-graceful `stale` row degrade worker health.
- A healthy replica **cannot hide another crashed/stale replica**: mixed healthy + stale state is `degraded`. With no active worker, worker health is `unavailable`; graceful shutdown rows are excluded immediately.
- `GET /api/health/operations` returns `404` when a 32–256 character `OPSPILOT_HEALTH_TOKEN` is not configured, `401` for missing/wrong Bearer credentials (SHA-256 digests compared with `timingSafeEqual`), `200` when all checks are healthy, and `503` for degraded/unavailable state. It includes database, queue, worker, pool and current-web-process HTTP checks.
- `npm run health` emits the full operational snapshot; `npm run health:worker` emits the database/worker/pool subset used by container healthchecks. Both exit `0` when their contract is healthy and `1` otherwise.
- The Dockerfile image healthcheck remains web `/api/health`. Compose app inherits it, migrate disables it, and worker overrides it with `node --import tsx scripts/worker-health.ts` every 30 seconds. The health token is supplied only to web, not worker. `scripts/rehearse-compose.sh` checks public readiness, `401` authentication enforcement, authenticated aggregate health and worker health before its existing ACL/mail restart checks.

## Executable regression and failure-injection evidence

Fresh `opspilot_privacy_test` was recreated from canonical `0000`–`0012`; `npm run db:migrate -- --grant-runtime` ran twice. The final secret-free production build was served by `next start` with restricted runtime credentials and fixture-only mail, then the authoritative `npm test` command exited **0**. Transient runner logs were kept outside Git.

| Suite                            |      Passed | P0-08-relevant coverage                                                                                                               |
| -------------------------------- | ----------: | ------------------------------------------------------------------------------------------------------------------------------------- |
| Core API/domain/security/tenancy |     29 / 29 | Existing auth, RBAC, CSRF, finance and module contracts under correlated request wrappers                                             |
| Launch/worker/provider fixtures  |       6 / 6 | Workflow retry/restart now also proves null retry `completedAt` and terminal failure timestamp; loopback SMTP and provider boundaries |
| RLS / ACL / pool                 |       8 / 8 | Tenant isolation, concurrent pool scope binding, rollback rebinding and restricted ACLs                                               |
| Financial integrity              |     10 / 10 | Ledger/idempotency/stock/payroll guarantees unchanged                                                                                 |
| SQL reporting / pagination       |       4 / 4 | SQL aggregate/pagination equivalence and bounded reads                                                                                |
| Privacy lifecycle                |       8 / 8 | Keyset streaming, manifests/digests, cancellation/error framing, lifecycle and purge contracts                                        |
| **Observability**                |   **7 / 7** | Detailed below                                                                                                                        |
| `SIGKILL` durable replay         |       1 / 1 | Committed financial response survives server kill/restart                                                                             |
| **Total**                        | **73 / 73** | **0 failed**                                                                                                                          |

The seven focused groups in `tests/observability.test.ts` establish:

1. **Correlation and redaction:** valid/invalid request IDs, route-template cardinality for all 29 API modules, classified SQLSTATEs, suppression of non-SQLSTATE `EPIPE` codes, 5xx telemetry and canary/DSN/vault/email/key absence.
2. **Aggregate queue snapshot:** due versus future/approval work, closing-workspace exclusion, RLS fail-closed direct reads, `PUBLIC` function ACL denial, secret-free output, indexed 24-hour webhook count, and failure-window semantics (48-hour-old start + current completion counts; current start + 48-hour-old completion does not).
3. **Background error telemetry:** mail and invalid saved workflow actions produce correlated classified retry events without recipient, payload or canary leakage.
4. **Worker state/recovery/ACLs:** startup pruning, `starting`, healthy, classified `57P01` failure, invalid stored failure-class denial, runtime `DELETE` denial, stale/unavailable, mixed healthy + stale/degraded, stuck/degraded and recovery.
5. **Authenticated HTTP health:** readiness security headers/correlation, correlated 401 body/header agreement, health `401`/wrong-token denial, healthy aggregate output, per-route bounded labels, reflected staleness, redacted web-process logs and `404` when unconfigured.
6. **Pool/readiness deadlines:** a held single connection causes bounded acquisition timeout, `pg_sleep` receives SQLSTATE `57014`, saturated readiness times out, telemetry records the timeout, and invalid pool/query/allow-exit settings fail closed without leaking credentials.
7. **Persistent worker lifecycle:** stopped-worker CLI exits nonzero with `unavailable`; a real persistent worker becomes healthy, agrees with `health:worker`, handles `SIGTERM` with exit `0`, and emits correlated start/iteration/shutdown/stop records without sensitive keys.

## Upgrade, demo and production-mode synthetic rehearsals

### Synthetic `0011 → 0012` upgrade and plan-shape probe

A separate disposable database was migrated through `0011` (**12** journals), populated with two failed workflow executions whose `started_at` was 72 hours old and whose `completed_at` was null (retry markers one hour and 48 hours old), then upgraded with the normal `npm run db:migrate -- --grant-runtime` twice.

- Final journals: **13**; both legacy rows received a non-null `completed_at`.
- With runtime session `TimeZone='America/New_York'`, the UTC-pinned definer snapshot returned `workflows.failed24h = 1` and parsed under the strict schema; neither queue object contained `failedTotal`.
- `EXPLAIN (COSTS OFF)` with `enable_seqscan=off` confirmed usable plan shapes through `mail_finished_idx` (24-hour failure count and 30-day retention), `workflow_exec_completed_idx` (24-hour failure count), and `gateway_events_created_idx` (24-hour processed count). This is an index-usability check on a small fixture, **not** a planner benchmark at production volume.

### Seeded disposable demo (`opspilot_privacy_demo`, explicit fixture mode)

- Recreated empty; all **13** migrations + grants applied twice.
- Explicit demo seed/reseed as restricted runtime returned `{seeded:true,tenantId:1}` then `{seeded:false,tenantId:1}`.
- Catalog/ACL probe: **42** public tables, **34** RLS tables, exact two tenant-column exceptions, all **4** new indexes present; heartbeat `DELETE=false`, snapshot/prune `EXECUTE=true`, guarded purge `EXECUTE=false`.
- RLS probe: unscoped customers `0`, tenant 1 customers `5`, tenant 1 query for tenant 2 customers `0`.
- Tenant-scoped synthetic totals: **2** tenants, **6** users, **6** customers, **22** transactions, **5** invoices, **0** mail jobs, project-spend drift **0**.
- One-shot worker and `npm run metrics` passed in explicit fixture mode. `NODE_ENV=production` correctly refused the `*_demo` DSN with exit `1` and a redacted structured `worker.stopped_with_error` record; this expected safety guard was not waived.

### Empty production-configured preview (`opspilot_preview`)

A separate empty database applied all **13** migrations + grants twice. Web and persistent worker ran from the final production build with `NODE_ENV=production`, restricted runtime credentials, billing/external AI off, and test/mail fixture flags and provider credentials absent.

- Running worker: public `/api/health` `200`; propagated request ID matched on public and operational responses; unauthenticated/wrong-token operations requests `401`; authenticated operations `200` / `healthy` with healthy database, queues, worker and pool, `processed24h=0`, `backlogDepth=null`, and HTTP request metrics present. `npm run health` and `npm run health:worker` exited `0`.
- Graceful `SIGTERM`: worker emitted shutdown/stop events and exited `0`; public health remained `200`; operations returned `503` / `unavailable` with `worker.active=0` while database/queues stayed healthy; `health:worker` exited `1` with `unavailable`.
- Restart recovery: operations returned `200` / `healthy`, `worker.active=1`, and `health:worker` exited `0`. Both processes were then stopped cleanly.

## Static, configuration and supply-chain gates

| Gate                                                                                                                                                      | Final result                                                                                                                                                              |
| --------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prettier check on P0-08 implementation/new files and changed docs/config                                                                                  | Pass; the legacy launch fixture retains its baseline layout with only two added assertions, checked by ESLint/TypeScript/`git diff --check`                               |
| `npm run lint`                                                                                                                                            | Pass                                                                                                                                                                      |
| `npm run typecheck`                                                                                                                                       | Pass                                                                                                                                                                      |
| `DATABASE_URL=postgresql://unused.invalid/opspilot npx drizzle-kit generate --name drift_probe`                                                           | `No schema changes`; no `0013` artifact                                                                                                                                   |
| Secret-free build: `env -u DATABASE_URL -u MIGRATOR_DATABASE_URL -u OPSPILOT_SECRET_KEY -u OPSPILOT_HEALTH_TOKEN NEXT_TELEMETRY_DISABLED=1 npm run build` | Pass; **47/47** page-generation step                                                                                                                                      |
| `bash -n scripts/rehearse-compose.sh` and `git diff --check`                                                                                              | Pass                                                                                                                                                                      |
| Compose YAML parse/merge-key assertions (temporary PyYAML outside Git)                                                                                    | Pass: app/worker service identities, split migrator/runtime DSNs, pool default, web-only health token and worker healthcheck command                                      |
| `npm audit --omit=dev --json`                                                                                                                             | **0** info/low/moderate/high/critical vulnerabilities                                                                                                                     |
| Full `npm audit --json`                                                                                                                                   | **4 moderate** package entries, 0 low/high/critical: development-only `drizzle-kit` → `@esbuild-kit/*` → `esbuild` development-server advisory chain; no forced downgrade |

## Explicit non-evidence and remaining work

- **Not run:** Docker Engine and Chromium are absent in this sandbox. `npm run test:compose` and `npm run test:browser` were not run, and no container-image build, container healthcheck transition, Mailpit container round trip, real-browser journey or accessibility result is claimed for this revision. YAML parsing and shell syntax checks are not container evidence.
- No hosted/staging environment, managed PostgreSQL HA/PgBouncer behavior, internet SMTP deliverability/bounces, hosted Stripe settlement, external AI provider, public ingress/TLS, or off-site/PITR/key-recovery drill was exercised.
- Stdout JSON is not a deployed log pipeline, trace backend, Prometheus exporter, cross-replica aggregator, alert route or pager. Platform owners must ship logs, preserve instance/restart boundaries, aggregate replicas, and alert on status/error/timeout/dead-letter deltas with measured SLOs.
- In-process pool/HTTP gauges do not replace PostgreSQL backend/lock/storage monitoring or a cluster connection budget. Health deadlines fail closed; they do not increase database capacity.
- The fixtures prove deadline behavior and lifecycle transitions, not throughput, p99 SLOs, memory stability, sustained queue drain or long worker soak. Reproducible load/pool/worker-soak benchmarks remain P2-01.
- Heartbeats detect lost/stale/stuck/failing workers; they do not enforce a desired replica count or forcibly cancel arbitrary user work. SMTP still runs inside the claimed mail-row transaction; lease/I/O separation, leased recovery/dead-letter inspection and soak evidence remain P1-04. Hosted-billing transaction isolation remains P1-03.
- Webhook metrics describe persisted gateway events; retry delivery remains synchronous/provider-owned. External provider retry/bounce dashboards remain necessary.
- `0012` uses ordinary index creation inside the migration and updates legacy null failure timestamps; schedule its write locks in a maintenance window on large existing tables. The synthetic upgrade rehearsal is not evidence from a production-volume legacy database.
- Privacy counsel review, retention/hold approval, backup erasure/reapplication and subprocessor deletion remain open from P0-07. No telemetry payload channel was introduced to bypass those controls.
