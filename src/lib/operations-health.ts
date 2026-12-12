import { createHash, timingSafeEqual } from "node:crypto";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import { getPoolTelemetrySnapshot, pool } from "@/db";
import {
  captureRequestError,
  currentRequestId,
  getHttpTelemetrySnapshot,
  logServiceError,
} from "./observability";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const isoOrNull = z.string().datetime({ offset: true }).nullable();
export const queueSnapshotSchema = z
  .object({
    mail: z
      .object({
        queued: count,
        due: count,
        retrying: count,
        sent24h: count,
        failed24h: count,
        oldestDueAgeSeconds: count,
      })
      .strict(),
    workflows: z
      .object({
        pending: count,
        due: count,
        retrying: count,
        awaitingApproval: count,
        completed24h: count,
        failed24h: count,
        oldestDueAgeSeconds: count,
      })
      .strict(),
    webhooks: z
      .object({
        deliveryMode: z.literal("synchronous_provider_retries"),
        backlogDepth: z.null(),
        processed24h: count,
        lastProcessedAt: isoOrNull,
      })
      .strict(),
  })
  .strict();

const workerSnapshotSchema = z
  .object({
    active: count,
    healthy: count,
    stale: count,
    starting: count,
    failing: count,
    stuck: count,
    lastHeartbeatAt: isoOrNull,
    lastSuccessAt: isoOrNull,
  })
  .strict();

export type QueueSnapshot = z.infer<typeof queueSnapshotSchema>;
export type WorkerSnapshot = z.infer<typeof workerSnapshotSchema>;

function boundedInteger(
  name: string,
  fallback: number,
  min: number,
  max: number,
) {
  const raw = process.env[name];
  const value = raw === undefined ? fallback : Number(raw);
  if (!Number.isInteger(value) || value < min || value > max)
    throw new Error(`${name} must be an integer between ${min} and ${max}.`);
  return value;
}

export function operationalHealthConfig() {
  return {
    databaseTimeoutMs: boundedInteger(
      "DB_HEALTH_TIMEOUT_MS",
      2_500,
      100,
      10_000,
    ),
    queueMaxAgeSeconds: boundedInteger("QUEUE_MAX_AGE_SECONDS", 300, 1, 86_400),
    queueMaxDue: boundedInteger("QUEUE_MAX_DUE", 100, 0, 1_000_000),
    queueMaxFailed24h: boundedInteger("QUEUE_MAX_FAILED_24H", 20, 0, 1_000_000),
    workerStaleAfterMs: boundedInteger(
      "WORKER_HEARTBEAT_STALE_MS",
      45_000,
      500,
      300_000,
    ),
    workerMaxIterationMs: boundedInteger(
      "WORKER_MAX_ITERATION_MS",
      300_000,
      1_000,
      3_600_000,
    ),
  };
}

type HealthConfig = ReturnType<typeof operationalHealthConfig>;
type PoolSnapshot = ReturnType<typeof getPoolTelemetrySnapshot>;

const UTC_TIMESTAMP = `'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'`;

async function probeOperationalDatabase(config: HealthConfig) {
  let expired = false;
  const deadlineError = new Error("Operational health deadline exceeded");
  const work = (async () => {
    const client = await pool.connect();
    if (expired) {
      client.release();
      throw deadlineError;
    }
    let transactionOpen = false;
    let failed = false;
    try {
      await client.query("BEGIN");
      transactionOpen = true;
      await client.query(
        "SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', $1, true)",
        [String(config.databaseTimeoutMs)],
      );
      const result = await client.query<{
        queues: unknown;
        workers: unknown;
      }>(
        `WITH worker_stats AS (
          SELECT
            count(*) FILTER (WHERE heartbeat_at >= now() - $1::double precision * interval '1 millisecond')::int AS active,
            count(*) FILTER (
              WHERE heartbeat_at >= now() - $1::double precision * interval '1 millisecond'
                AND consecutive_failures = 0
                AND (
                  (state = 'idle' AND last_success_at IS NOT NULL)
                  OR (state = 'running' AND iteration_started_at >= now() - $2::double precision * interval '1 millisecond')
                )
            )::int AS healthy,
            count(*) FILTER (WHERE heartbeat_at < now() - $1::double precision * interval '1 millisecond')::int AS stale,
            count(*) FILTER (WHERE heartbeat_at >= now() - $1::double precision * interval '1 millisecond' AND state = 'starting')::int AS starting,
            count(*) FILTER (WHERE heartbeat_at >= now() - $1::double precision * interval '1 millisecond' AND consecutive_failures > 0)::int AS failing,
            count(*) FILTER (
              WHERE heartbeat_at >= now() - $1::double precision * interval '1 millisecond'
                AND state = 'running'
                AND (iteration_started_at IS NULL OR iteration_started_at < now() - $2::double precision * interval '1 millisecond')
            )::int AS stuck,
            to_char(max(heartbeat_at) AT TIME ZONE 'UTC', ${UTC_TIMESTAMP}) AS last_heartbeat_at,
            to_char(max(last_success_at) AT TIME ZONE 'UTC', ${UTC_TIMESTAMP}) AS last_success_at
          FROM public.worker_heartbeats
          WHERE NOT shutting_down
            AND heartbeat_at >= now() - interval '24 hours'
        )
        SELECT public.opspilot_operational_queue_snapshot() AS queues,
          jsonb_build_object(
            'active', active,
            'healthy', healthy,
            'stale', stale,
            'starting', starting,
            'failing', failing,
            'stuck', stuck,
            'lastHeartbeatAt', last_heartbeat_at,
            'lastSuccessAt', last_success_at
          ) AS workers
        FROM worker_stats`,
        [config.workerStaleAfterMs, config.workerMaxIterationMs],
      );
      await client.query("COMMIT");
      transactionOpen = false;
      const row = result.rows[0];
      return {
        queues: queueSnapshotSchema.parse(row?.queues),
        workers: workerSnapshotSchema.parse(row?.workers),
      };
    } catch (error) {
      failed = true;
      throw error;
    } finally {
      if (transactionOpen) {
        try {
          await client.query("ROLLBACK");
        } catch {
          failed = true;
        }
      }
      client.release(
        failed ? new Error("Health probe connection discarded") : undefined,
      );
    }
  })();

  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(deadlineError);
        }, config.databaseTimeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function evaluateOperationalHealth(input: {
  database: { ok: boolean; latencyMs: number };
  queues: QueueSnapshot | null;
  workers: WorkerSnapshot | null;
  pool: PoolSnapshot;
  config: HealthConfig;
}) {
  const { queues, workers, pool: poolState, config } = input;
  const databaseStatus = input.database.ok ? "healthy" : "unavailable";
  let queueStatus: "healthy" | "degraded" | "unavailable" = "unavailable";
  if (queues) {
    const oldestDue = Math.max(
      queues.mail.oldestDueAgeSeconds,
      queues.workflows.oldestDueAgeSeconds,
    );
    const failed24h = queues.mail.failed24h + queues.workflows.failed24h;
    queueStatus =
      oldestDue > config.queueMaxAgeSeconds ||
      queues.mail.due + queues.workflows.due > config.queueMaxDue ||
      failed24h > config.queueMaxFailed24h
        ? "degraded"
        : "healthy";
  }
  let workerStatus: "healthy" | "degraded" | "unavailable" = "unavailable";
  if (workers) {
    workerStatus =
      workers.active > 0 &&
      workers.healthy === workers.active &&
      workers.stale === 0
        ? "healthy"
        : workers.active > 0
          ? "degraded"
          : "unavailable";
  }
  const saturated =
    poolState.total >= poolState.limits.max && poolState.waiting > 0;
  const poolStatus = saturated ? "degraded" : "healthy";
  const ok =
    databaseStatus === "healthy" &&
    queueStatus === "healthy" &&
    workerStatus === "healthy" &&
    poolStatus === "healthy";
  const status =
    databaseStatus === "unavailable" || workerStatus === "unavailable"
      ? "unavailable"
      : ok
        ? "healthy"
        : "degraded";
  return { ok, status, databaseStatus, queueStatus, workerStatus, poolStatus };
}

export async function getOperationalHealth(options: { http?: boolean } = {}) {
  const config = operationalHealthConfig();
  const started = performance.now();
  let database: { ok: boolean; latencyMs: number } = {
    ok: false,
    latencyMs: 0,
  };
  let queues: QueueSnapshot | null = null;
  let workers: WorkerSnapshot | null = null;
  try {
    const snapshot = await probeOperationalDatabase(config);
    queues = snapshot.queues;
    workers = snapshot.workers;
    database = {
      ok: true,
      latencyMs: Math.round((performance.now() - started) * 100) / 100,
    };
  } catch (error) {
    captureRequestError(error);
    if (!currentRequestId())
      logServiceError("operations.health.database_error", error);
    database.latencyMs = Math.round((performance.now() - started) * 100) / 100;
  }
  const poolState = getPoolTelemetrySnapshot();
  const evaluation = evaluateOperationalHealth({
    database,
    queues,
    workers,
    pool: poolState,
    config,
  });
  return {
    generatedAt: new Date().toISOString(),
    ok: evaluation.ok,
    status: evaluation.status,
    checks: {
      database: {
        status: evaluation.databaseStatus,
        latencyMs: database.latencyMs,
      },
      queues: {
        status: evaluation.queueStatus,
        thresholds: {
          maxDue: config.queueMaxDue,
          maxAgeSeconds: config.queueMaxAgeSeconds,
          maxFailed24h: config.queueMaxFailed24h,
        },
        ...(queues ?? {}),
      },
      worker: {
        status: evaluation.workerStatus,
        staleAfterMs: config.workerStaleAfterMs,
        maxIterationMs: config.workerMaxIterationMs,
        ...(workers ?? {}),
      },
      pool: { status: evaluation.poolStatus, ...poolState },
    },
    ...(options.http ? { http: getHttpTelemetrySnapshot() } : {}),
  };
}

export function isOperationsHealthAuthorized(request: Request) {
  const expected = process.env.OPSPILOT_HEALTH_TOKEN || "";
  if (expected.length < 32 || expected.length > 256) return false;
  const match = /^Bearer ([^\s]+)$/.exec(
    request.headers.get("authorization") || "",
  );
  if (!match || match[1].length > 256) return false;
  const expectedDigest = createHash("sha256").update(expected).digest();
  const suppliedDigest = createHash("sha256").update(match[1]).digest();
  return timingSafeEqual(expectedDigest, suppliedDigest);
}

export function isOperationsHealthConfigured() {
  const length = (process.env.OPSPILOT_HEALTH_TOKEN || "").length;
  return length >= 32 && length <= 256;
}
