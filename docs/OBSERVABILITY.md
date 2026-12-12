# Operations telemetry and health

P0-08 adds stdout JSON telemetry, correlated API/background errors, bounded in-process HTTP metrics, PostgreSQL pool gauges and deadlines, aggregate queue/webhook counters, and durable worker heartbeats. It does **not** install a log shipper, Prometheus exporter, tracing vendor, pager or hosted SLO. Ship stdout and poll the health interface from the chosen platform.

## Correlation and redaction contract

Every route exported through `withRequestScope` also passes through `withRequestTelemetry`:

- An inbound `X-Request-ID` is reused, lowercased, only when it is a canonical UUID. Missing or invalid values are replaced with `randomUUID()`; arbitrary caller strings never become log labels.
- API responses carry `X-Request-ID`. Errors rendered by `handleApiError`, unhandled route exceptions and `/api/health` responses also include `requestId` in JSON. Normal domain responses, including `/api/auth/me`'s unauthenticated `{authenticated:false}` response, are identified by the header rather than changing their schema.
- Route labels come from a fixed route-template allowlist; unknown paths become `/api/unmatched`. Query strings, path IDs and fragments are never labels.
- Every worker iteration has a UUID `correlationId` in AsyncLocalStorage. Workflow-step retries/dead letters, mail retries/dead letters and worker-iteration failures emitted inside that iteration share it.
- Deferred privacy-export stream errors retain the originating `requestId`, route and `exportId`. Their NDJSON trailer remains `export_error` / `incomplete`; a failed stream never receives a valid completion manifest.

Structured records are single-line JSON with `timestamp`, `level`, `service`, `instanceId` and `event`, plus an explicit field allowlist. Typical error fields are `requestId` **or** `correlationId`, `method`, `route`, `status`, `durationMs`, `errorClass`, and (for recognized PostgreSQL classes) `errorCode`.

```json
{
  "timestamp": "2026-12-12T12:00:00.000Z",
  "level": "error",
  "service": "opspilot-web",
  "instanceId": "018f2b4f-0e3e-7a51-9b4c-52a799b44001",
  "event": "http.request.error",
  "requestId": "018f2b50-e7ef-7a6f-a4a0-c3c7db4c7002",
  "method": "POST",
  "route": "/api/finance",
  "status": 500,
  "durationMs": 18.4,
  "errorClass": "PostgreSQL",
  "errorCode": "57014"
}
```

**Never add raw values to these records:** exception messages/stacks, SQL text or parameters, request/response bodies, URLs containing queries, cookies, authorization/API keys, DSNs, recipient addresses/hashes, tenant/user IDs, customer names, workflow payloads, mail content or provider event IDs. Numeric internal workflow execution IDs and opaque worker/export/instance IDs are permitted only in their classified internal fields. SQLSTATE classification uses known PostgreSQL class prefixes so codes such as `EPIPE` are not mislabeled as database errors. `worker_heartbeats.last_failure_code` has a database check that rejects arbitrary text.

By default, API 5xx responses and classified service/job errors are logged. `OPSPILOT_LOG_REQUESTS=1` additionally logs every API response using the same safe fields. Worker startup/shutdown and iterations that performed work are logged; `OPSPILOT_LOG_WORKER=1` also logs idle iterations. Keep request/iteration debug flags off unless needed—their volume is operational load even though fields are redacted.

## Health interfaces

| Interface                    | Authentication                                 | Success / failure                                                                                           | Purpose                                                                                                                                                                       |
| ---------------------------- | ---------------------------------------------- | ----------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/health`            | None; minimal response                         | `200 {ok:true,requestId}` / `503 {ok:false,requestId}`                                                      | Web process + bounded read-only PostgreSQL/schema readiness. Used by the web image healthcheck; deliberately does not take the web down when only a worker/queue is unhealthy |
| `GET /api/health/operations` | `Authorization: Bearer $OPSPILOT_HEALTH_TOKEN` | `200` when all checks healthy; `503` when degraded/unavailable; `401` bad token; `404` token not configured | Operator/monitor snapshot: database, queues, webhooks, worker, pool and this web process's HTTP metrics                                                                       |
| `npm run health`             | Runtime DB environment only                    | JSON snapshot; exit `0` healthy, `1` otherwise                                                              | Runtime-role operator probe without exposing an HTTP port                                                                                                                     |
| `npm run health:worker`      | Runtime DB environment only                    | Compact database/worker/pool JSON; exit `0` only when database + worker are healthy                         | Compose/host worker healthcheck. Queue/pool degradation remains visible in the general snapshot without flapping container liveness on transient backlog                      |

Generate `OPSPILOT_HEALTH_TOKEN` independently with `openssl rand -hex 32` (32–256 characters accepted). Supply it only to the web environment and monitoring secret store—not the worker. Verification hashes both values and compares fixed-length digests with `timingSafeEqual`. Restrict the operations route to the monitoring network at trusted ingress where possible. Responses are `no-store`; no health response contains the token.

Both HTTP probes use one pool checkout, transaction-local statement/lock timeouts and an outer `DB_HEALTH_TIMEOUT_MS` deadline. A waiter that acquires a connection after the deadline releases it without running the probe. An in-flight statement is bounded by PostgreSQL and the errored health connection is discarded.

Overall operational status is:

- `healthy`: database, queues, worker and pool all healthy.
- `degraded`: database is reachable and at least one fresh worker exists, but queue thresholds, worker starting/failure/stuck state, or current pool saturation need attention.
- `unavailable`: database probe failed or no fresh, non-stopping worker exists.

Degraded and unavailable operational HTTP responses both use 503; inspect `status` and each `checks.*.status`.

## HTTP and PostgreSQL pool metrics

`http` in `/api/health/operations` is **this web process since start**, not cluster-wide billing/analytics. It includes total and per-route request counts, 2xx/3xx/4xx/5xx counts, arithmetic mean, observed maximum, and fixed-bucket p50/p95/p99 **upper bounds** in milliseconds. Bounds are `10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000, 30000`; the overflow bucket reports the observed maximum. These are bounded histogram estimates, not exact sorted-sample percentiles. Duration covers request entry through `Response` creation (time to headers); long NDJSON download time is not included, and deferred export stream failures are logged separately. Aggregate across replicas in the monitoring system and retain `instanceId`/`startedAt` so process restarts reset interpretation cleanly.

`checks.pool` reports `total`, `idle`, `active`, `waiting`, process-lifetime `waitingHighWaterMark` and `acquisitionTimeouts`, plus configured limits. Current saturation means `total === max && waiting > 0`. Cumulative acquisition timeouts do not permanently mark a recovered pool unhealthy; alert on their **delta**.

| Setting                             |                                 Default | Accepted range / rule                                                            |
| ----------------------------------- | --------------------------------------: | -------------------------------------------------------------------------------- |
| `DB_POOL_MAX`                       |                                     `8` | Integer `1..50` per process                                                      |
| `DB_POOL_IDLE_TIMEOUT_MS`           |                                 `30000` | `100..300000`                                                                    |
| `DB_POOL_CONNECTION_TIMEOUT_MS`     |                                  `5000` | `100..60000`                                                                     |
| `DB_POOL_ALLOW_EXIT_ON_IDLE`        |                                     `1` | `0` or `1`; allows one-shot CLIs to exit when no handle remains                  |
| `DB_STATEMENT_TIMEOUT_MS`           |                                 `15000` | `100..120000`; server-side cancel                                                |
| `DB_LOCK_TIMEOUT_MS`                |                                  `5000` | `100..60000`                                                                     |
| `DB_IDLE_IN_TRANSACTION_TIMEOUT_MS` |                                 `20000` | `100..120000`                                                                    |
| `DB_QUERY_TIMEOUT_MS`               | statement + `3000` (`18000` by default) | `100..130000`; must exceed `DB_STATEMENT_TIMEOUT_MS` so PostgreSQL cancels first |
| `DB_HEALTH_TIMEOUT_MS`              |                                  `2500` | `100..10000`                                                                     |

Budget `DB_POOL_MAX × (web processes + workers + health CLIs) + migrator + operator/backup headroom` below the managed PostgreSQL connection limit. If Compose explicitly sets `DB_QUERY_TIMEOUT_MS`, raise it alongside a larger statement timeout. Keep direct or session-pooled PostgreSQL; transaction/statement poolers remain incompatible with session-bound RLS GUCs.

## Queue and webhook health

Migration `0012` adds `opspilot_operational_queue_snapshot()`: a no-argument, fixed-JSON aggregate function with `PUBLIC` revoked and execution granted explicitly to `opspilot_runtime`. Scalar subqueries use status/time indexes rather than repeatedly scanning retained terminal history. Unscoped runtime still sees zero tenant-owned workflow rows directly.

- **Mail:** `queued`, `due`, `retrying`, `sent24h`, `failed24h`, and `oldestDueAgeSeconds` derived from indexed `min(run_after)`. Terminal rows are retained for 30 days, but health counters use bounded 24-hour windows rather than all-time totals.
- **Workflows (active workspaces only):** `pending` (`queued` + `scheduled`), `due`, `retrying`, `awaitingApproval`, `completed24h`, `failed24h`, and `oldestDueAgeSeconds`. Both terminal counters use `completed_at`, so a delayed/retrying execution that fails today is counted even if it started earlier; there is no unbounded all-time terminal count. Future delays and explicit approval waits are not due backlog. Closing workspaces are excluded because lifecycle controls intentionally cancel/suppress their work.
- **Webhooks:** reconciliation is synchronous and deduplicated in `gateway_events`; the provider owns retries. The app reports `processed24h` and `lastProcessedAt`, with `deliveryMode:"synchronous_provider_retries"` and `backlogDepth:null`. **Null is deliberate:** there is no internal durable webhook inbox whose depth can be claimed as zero. Monitor provider retry/failure dashboards and signed endpoint 5xx/latency externally.

Queue status becomes `degraded` when any condition holds:

- oldest due mail/workflow age exceeds `QUEUE_MAX_AGE_SECONDS` (default `300`);
- combined due count exceeds `QUEUE_MAX_DUE` (default `100`);
- combined mail + workflow `failed24h` exceeds `QUEUE_MAX_FAILED_24H` (default `20`).

Accepted ranges are respectively `1..86400`, `0..1000000`, and `0..1000000`. Thresholds are operator alert policy, not an SLO measurement.

## Worker heartbeat and recovery

Each worker upserts one opaque ID derived from `SHA-256(hostname + ":" + OPSPILOT_WORKER_REPLICA)`. Hostnames are not stored or logged. Container restarts reusing the hostname replace the same row. When running more than one worker on a single host, give each a unique `OPSPILOT_WORKER_REPLICA` (`1..64` letters, digits, `.`, `_`, `-`); do not run two default-ID workers on one host.

| State                             | Written when                                       | Health meaning while heartbeat is fresh                                                                                    |
| --------------------------------- | -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `starting`                        | Process startup, before first iteration            | Active but degraded until the first iteration succeeds                                                                     |
| `running`                         | Iteration start; includes `iteration_started_at`   | Healthy if no consecutive failure and iteration age ≤ `WORKER_MAX_ITERATION_MS`; older iterations count as `stuck`         |
| `idle`                            | Iteration success or caught failure                | Healthy after a recorded success with `consecutive_failures = 0`; caught failures count as `failing` until a later success |
| `stopping` / `shutting_down=true` | Graceful `SIGINT`/`SIGTERM` or `--once` completion | Excluded from active/stale health immediately                                                                              |

A timer refreshes `heartbeat_at` during long asynchronous iterations, so an old `last_success_at` alone does not falsely mark active work dead. A hard-killed worker stops refreshing and becomes stale. Any non-graceful stale row retained in the 24-hour window degrades worker health even when another replica is healthy, so one live worker cannot hide lost capacity; graceful shutdown rows are excluded. At each worker startup, `opspilot_prune_worker_heartbeats()` removes rows stale for 24 hours and gracefully stopped rows older than one hour; runtime still has no direct `DELETE` grant.

| Setting                        |                                Default | Rule                                                  |
| ------------------------------ | -------------------------------------: | ----------------------------------------------------- |
| `WORKER_POLL_INTERVAL_MS`      |                                 `2000` | `100..300000`; idle wait, not an exact cron guarantee |
| `WORKER_HEARTBEAT_INTERVAL_MS` | `min(5000, 2 × poll)` (`4000` default) | `100..60000`; must be shorter than stale threshold    |
| `WORKER_HEARTBEAT_STALE_MS`    |                                `45000` | `500..300000`                                         |
| `WORKER_MAX_ITERATION_MS`      |                               `300000` | `1000..3600000`                                       |

Compose runs `scripts/worker-health.ts` every 30 seconds (`20s` start period, `10s` timeout, three retries). Give production workers a graceful stop window long enough for bounded DB/SMTP work; current SMTP socket timeout is 10 seconds and Compose allows 30 seconds. Mail still holds its row transaction across SMTP I/O—lease isolation and soak testing remain P1-04/P2-01 rather than being claimed by this heartbeat.

## Rollout and incident checks

1. Before starting the new worker, run `npm run db:migrate -- --grant-runtime` as the one-shot migrator. `0012` adds `worker_heartbeats` (with its heartbeat-time index), three queue-history timestamp indexes, and the two reviewed definer functions. Reapplying grants is required on an existing database.
2. Deploy the worker and web from the same revision. Set a fresh health token on the web; leave it unset to keep `/api/health/operations` at 404.
3. Confirm public readiness, worker health and authenticated operational health. Do not print expanded secret-bearing environments or post tokens in tickets.
4. On an alert, correlate `requestId`/`correlationId` with stdout JSON, inspect `checks.worker` (`starting`, `failing`, `stale`, `stuck`), queue age/due/dead-letter events and pool waiter/timeout deltas. Preserve redaction in incident tickets.
5. After recovery, verify a fresh successful iteration clears `failing`, heartbeat staleness recovers, queue age drains and no tenant payload is needed in telemetry to diagnose the failure.

Provision external alerts for operational status transitions, 5xx ratio/latency, dead-letter event deltas, pool acquisition timeout deltas, provider webhook retries, PostgreSQL storage/locks, backup age and restore-drill age. Those delivery/escalation paths and sustained-load SLOs remain platform work beyond the local fixtures.
