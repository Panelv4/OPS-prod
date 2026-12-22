import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { performance } from "node:perf_hooks";
import { setTimeout as wait } from "node:timers/promises";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
import { db } from "@/db";
import { tenants, workerHeartbeats } from "@/db/schema";
import { withTenantScope } from "@/db/tenant-context";
import { advanceWorkflow, runScheduledSweep } from "./automation";
import { deliverMail, smtpTransport } from "./mail-worker";
import {
  logServiceError,
  sanitizeErrorTelemetry,
  withBackgroundCorrelation,
  writeStructuredLog,
} from "./observability";
import { operationalHealthConfig } from "./operations-health";
import { runIntegrationWorker } from "./integrations/service";

type SmtpTransport = NonNullable<ReturnType<typeof smtpTransport>>;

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

export function defaultWorkerId() {
  const replica = process.env.OPSPILOT_WORKER_REPLICA || "default";
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(replica))
    throw new Error("OPSPILOT_WORKER_REPLICA contains unsupported characters.");
  // Stable across container restarts, opaque in logs/DB, and never a hostname.
  return createHash("sha256")
    .update(`${hostname()}:${replica}`)
    .digest("hex")
    .slice(0, 32);
}

export class WorkerHeartbeat {
  readonly workerId: string;
  readonly pollIntervalMs: number;
  readonly heartbeatIntervalMs: number;
  iterations = 0;
  consecutiveFailures = 0;
  private timer: NodeJS.Timeout | null = null;
  private activeBeat: Promise<void> | null = null;
  private stopped = false;

  constructor(options: { workerId?: string; pollIntervalMs?: number } = {}) {
    this.workerId = options.workerId ?? defaultWorkerId();
    if (!/^[a-f0-9]{16,64}$/.test(this.workerId))
      throw new Error("Worker heartbeat ID must be an opaque hex identifier.");
    this.pollIntervalMs =
      options.pollIntervalMs ??
      boundedInteger("WORKER_POLL_INTERVAL_MS", 2_000, 100, 300_000);
    this.heartbeatIntervalMs = boundedInteger(
      "WORKER_HEARTBEAT_INTERVAL_MS",
      Math.max(100, Math.min(5_000, this.pollIntervalMs * 2)),
      100,
      60_000,
    );
    if (
      this.heartbeatIntervalMs >= operationalHealthConfig().workerStaleAfterMs
    )
      throw new Error(
        "WORKER_HEARTBEAT_INTERVAL_MS must be shorter than WORKER_HEARTBEAT_STALE_MS.",
      );
  }

  async start() {
    const now = new Date();
    await db.execute(sql`select public.opspilot_prune_worker_heartbeats()`);
    await db
      .insert(workerHeartbeats)
      .values({
        workerId: this.workerId,
        startedAt: now,
        heartbeatAt: now,
        state: "starting",
        pollIntervalMs: this.pollIntervalMs,
      })
      .onConflictDoUpdate({
        target: workerHeartbeats.workerId,
        set: {
          startedAt: now,
          heartbeatAt: now,
          state: "starting",
          iterationStartedAt: null,
          lastSuccessAt: null,
          lastFailureAt: null,
          lastFailureCode: null,
          consecutiveFailures: 0,
          iterations: 0,
          pollIntervalMs: this.pollIntervalMs,
          shuttingDown: false,
        },
      });
    this.timer = setInterval(() => {
      if (!this.activeBeat) this.activeBeat = this.beat();
    }, this.heartbeatIntervalMs);
    this.timer.unref();
  }

  private async beat() {
    try {
      await db
        .update(workerHeartbeats)
        .set({ heartbeatAt: new Date() })
        .where(eq(workerHeartbeats.workerId, this.workerId));
    } catch (error) {
      logServiceError("worker.heartbeat.failed", error, {
        workerId: this.workerId,
      });
    } finally {
      this.activeBeat = null;
    }
  }

  async beginIteration() {
    this.iterations += 1;
    const now = new Date();
    await db
      .update(workerHeartbeats)
      .set({
        state: "running",
        iterationStartedAt: now,
        heartbeatAt: now,
        iterations: this.iterations,
      })
      .where(eq(workerHeartbeats.workerId, this.workerId));
  }

  async iterationSucceeded() {
    const now = new Date();
    this.consecutiveFailures = 0;
    await db
      .update(workerHeartbeats)
      .set({
        state: "idle",
        iterationStartedAt: null,
        heartbeatAt: now,
        lastSuccessAt: now,
        consecutiveFailures: 0,
        lastFailureCode: null,
      })
      .where(eq(workerHeartbeats.workerId, this.workerId));
  }

  async iterationFailed(error: unknown, durationMs: number) {
    this.consecutiveFailures += 1;
    const classification = sanitizeErrorTelemetry(error);
    const failureCode = classification.errorCode
      ? `${classification.errorClass}:${classification.errorCode}`
      : classification.errorClass;
    try {
      await db
        .update(workerHeartbeats)
        .set({
          state: "idle",
          iterationStartedAt: null,
          heartbeatAt: new Date(),
          lastFailureAt: new Date(),
          lastFailureCode: failureCode,
          consecutiveFailures: this.consecutiveFailures,
        })
        .where(eq(workerHeartbeats.workerId, this.workerId));
    } catch (heartbeatError) {
      logServiceError("worker.heartbeat.failed", heartbeatError, {
        workerId: this.workerId,
      });
    }
    writeStructuredLog("error", "worker.iteration.failed", {
      workerId: this.workerId,
      iteration: this.iterations,
      consecutiveFailures: this.consecutiveFailures,
      durationMs,
      ...classification,
    });
  }

  async stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.activeBeat) await this.activeBeat;
    try {
      await db
        .update(workerHeartbeats)
        .set({
          state: "stopping",
          shuttingDown: true,
          iterationStartedAt: null,
          heartbeatAt: new Date(),
        })
        .where(eq(workerHeartbeats.workerId, this.workerId));
    } catch (error) {
      logServiceError("worker.heartbeat.shutdown_failed", error, {
        workerId: this.workerId,
      });
    }
  }
}

export interface WorkerIterationResult {
  cleaned: boolean;
  swept: boolean;
  workflowsAdvanced: number;
  mailDelivered: boolean;
  integrationsProcessed: number;
}

export async function runWorkerIteration(
  smtp: SmtpTransport | null,
  cleanupState: { nextCleanup: number },
): Promise<WorkerIterationResult> {
  let cleaned = false;
  if (Date.now() >= cleanupState.nextCleanup) {
    await db.execute(sql`delete from rate_windows where expires_at < now()`);
    await db.execute(sql`delete from sessions where expires_at < now()`);
    await db.execute(
      sql`update mail_jobs set payload=null, recipient_hash=null, user_id=null, tenant_id=null, status='failed', finished_at=now() where status='queued' and expires_at <= now()`,
    );
    await db.execute(
      sql`delete from mail_jobs where status in ('sent','failed','cancelled') and finished_at < now() - interval '30 days'`,
    );
    await db.execute(sql`select opspilot_cleanup_expired_idempotency()`);
    await db.execute(sql`select public.opspilot_cleanup_integration_events()`);
    cleanupState.nextCleanup = Date.now() + 60_000;
    cleaned = true;
  }
  const today = new Date().toISOString().slice(0, 10);
  const swept = await db.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: tenants.id })
      .from(tenants)
      .where(
        and(
          eq(tenants.lifecycleStatus, "active"),
          or(isNull(tenants.lastSweepDate), lt(tenants.lastSweepDate, today)),
        ),
      )
      .orderBy(tenants.id)
      .limit(1)
      .for("update", { skipLocked: true });
    if (!row) return false;
    await withTenantScope({ tenantId: row.id }, () =>
      runScheduledSweep(row.id, null, tx),
    );
    await tx
      .update(tenants)
      .set({ lastSweepDate: today })
      .where(eq(tenants.id, row.id));
    return true;
  });
  const due = await db.execute(
    sql`select tenant_id from opspilot_due_workflow_tenants()`,
  );
  let workflowsAdvanced = 0;
  for (const row of due.rows as { tenant_id: number }[]) {
    if (await advanceWorkflow(row.tenant_id)) workflowsAdvanced += 1;
  }
  const mailDelivered = Boolean(
    smtp &&
    (await deliverMail((msg) =>
      smtp.sendMail({ ...msg, from: process.env.SMTP_FROM }),
    )),
  );
  const integrationsProcessed = await runIntegrationWorker();
  return { cleaned, swept, workflowsAdvanced, mailDelivered, integrationsProcessed };
}

async function interruptibleWait(ms: number, signal: AbortSignal) {
  if (signal.aborted) return;
  try {
    await wait(ms, undefined, { signal });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

export async function runWorkerLoop(options: { once?: boolean } = {}) {
  const smtp = smtpTransport();
  const heartbeat = new WorkerHeartbeat();
  const controller = new AbortController();
  const stop = (signal: string) => {
    writeStructuredLog("info", "worker.shutdown.requested", {
      workerId: heartbeat.workerId,
      signal,
    });
    controller.abort();
  };
  const onTerm = () => stop("SIGTERM");
  const onInt = () => stop("SIGINT");
  process.on("SIGTERM", onTerm);
  process.on("SIGINT", onInt);
  const cleanupState = { nextCleanup: 0 };
  try {
    await heartbeat.start();
    writeStructuredLog("info", "worker.started", {
      workerId: heartbeat.workerId,
      pollIntervalMs: heartbeat.pollIntervalMs,
      heartbeatIntervalMs: heartbeat.heartbeatIntervalMs,
    });
    if (!controller.signal.aborted) {
      do {
        let idleDelay = heartbeat.pollIntervalMs;
        await withBackgroundCorrelation(async () => {
          const started = performance.now();
          try {
            await heartbeat.beginIteration();
            const result = await runWorkerIteration(smtp, cleanupState);
            await heartbeat.iterationSucceeded();
            const durationMs =
              Math.round((performance.now() - started) * 100) / 100;
            const didWork =
              result.cleaned ||
              result.swept ||
              result.workflowsAdvanced > 0 ||
              result.mailDelivered ||
              result.integrationsProcessed > 0;
            if (didWork || process.env.OPSPILOT_LOG_WORKER === "1")
              writeStructuredLog("info", "worker.iteration.completed", {
                workerId: heartbeat.workerId,
                iteration: heartbeat.iterations,
                durationMs,
                cleaned: result.cleaned,
                swept: result.swept,
                workflowsAdvanced: result.workflowsAdvanced,
                mailDelivered: result.mailDelivered,
                integrationsProcessed: result.integrationsProcessed,
              });
            if (!didWork) idleDelay = heartbeat.pollIntervalMs;
            else idleDelay = 0;
          } catch (error) {
            const durationMs =
              Math.round((performance.now() - started) * 100) / 100;
            await heartbeat.iterationFailed(error, durationMs);
            if (options.once) throw error;
            idleDelay = Math.min(5_000, heartbeat.pollIntervalMs);
          }
        });
        if (options.once) break;
        if (!controller.signal.aborted && idleDelay > 0)
          await interruptibleWait(idleDelay, controller.signal);
      } while (!controller.signal.aborted);
    }
  } finally {
    process.off("SIGTERM", onTerm);
    process.off("SIGINT", onInt);
    await heartbeat.stop();
    smtp?.close();
    writeStructuredLog("info", "worker.stopped", {
      workerId: heartbeat.workerId,
      iterations: heartbeat.iterations,
    });
  }
}
