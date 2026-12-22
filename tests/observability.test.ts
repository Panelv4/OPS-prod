import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { db, getPoolTelemetrySnapshot, pool } from "../src/db";
import {
  gatewayEvents,
  mailJobs,
  tenants,
  users,
  workerHeartbeats,
  workflowExecutions,
  workflows,
  workspaceMembers,
} from "../src/db/schema";
import { withRequestScope, withTenantScope } from "../src/db/tenant-context";
import { GET as operationsRoute } from "../src/app/api/health/operations/route";
import { advanceWorkflow } from "../src/lib/automation";
import { enqueueMail } from "../src/lib/mail";
import { deliverMail } from "../src/lib/mail-worker";
import {
  captureRequestTelemetry,
  getHttpTelemetrySnapshot,
  logDeferredRequestError,
  routeTemplate,
  sanitizeErrorTelemetry,
  withBackgroundCorrelation,
} from "../src/lib/observability";
import {
  evaluateOperationalHealth,
  getOperationalHealth,
  operationalHealthConfig,
  queueSnapshotSchema,
  type QueueSnapshot,
} from "../src/lib/operations-health";
import { WorkerHeartbeat } from "../src/lib/worker-runtime";
import { assertPrivateFixture } from "./fixture-mail";

const exec = promisify(execFile);
const CANARY = `private-canary-${randomUUID()}@example.test`;
const HEALTH_TOKEN =
  randomUUID().replaceAll("-", "") + randomUUID().replaceAll("-", "");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const tag = randomUUID();
let tenantA = 0;
let tenantB = 0;
let closingTenant = 0;
let userA = 0;
let emailA = "";
let workflowA = 0;
let workflowB = 0;
let workflowClosing = 0;
let heartbeat: WorkerHeartbeat | null = null;
let server: ChildProcess | null = null;
let serverDone: Promise<{ code: number | null; signal: string | null }> | null =
  null;
let serverLogs = "";

function captureConsole() {
  const lines: string[] = [];
  const originalError = console.error;
  const originalLog = console.log;
  console.error = (...args: unknown[]) => lines.push(args.join(" "));
  console.log = (...args: unknown[]) => lines.push(args.join(" "));
  return {
    lines,
    restore() {
      console.error = originalError;
      console.log = originalLog;
    },
  };
}

function parsedLogs(lines: string[]) {
  return lines
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function assertLogRedacted(lines: string[]) {
  const output = lines.join("\n");
  assert.ok(!output.includes(CANARY), "canary PII reached logs");
  if (emailA) assert.ok(!output.includes(emailA), "recipient reached logs");
  const vault = process.env.OPSPILOT_SECRET_KEY;
  if (vault) assert.ok(!output.includes(vault), "vault material reached logs");
  const databaseUrl = process.env.DATABASE_URL;
  if (databaseUrl) assert.ok(!output.includes(databaseUrl), "DSN reached logs");
}

function assertNoSensitiveKeys(value: unknown) {
  if (!value || typeof value !== "object") return;
  const forbidden = new Set([
    "tenantId",
    "userId",
    "email",
    "payload",
    "recipientHash",
    "query",
    "parameters",
    "stack",
    "message",
    "authorization",
  ]);
  for (const [key, nested] of Object.entries(value)) {
    assert.ok(!forbidden.has(key), `sensitive telemetry key: ${key}`);
    assertNoSensitiveKeys(nested);
  }
}

async function createWorkflow(tenantId: number, name: string) {
  return withTenantScope({ tenantId }, async () => {
    const [workflow] = await db
      .insert(workflows)
      .values({
        tenantId,
        name,
        triggerEvent: "lead.created",
        actions: [{ type: "log_audit" }],
        approvalStatus: "approved",
        isEnabled: true,
      })
      .returning({ id: workflows.id });
    return workflow.id;
  });
}

async function createExecution(params: {
  tenantId: number;
  workflowId: number;
  status: string;
  runAfter: Date;
  attemptCount?: number;
  startedAt?: Date;
  completedAt?: Date | null;
}) {
  return withTenantScope({ tenantId: params.tenantId }, async () => {
    const [execution] = await db
      .insert(workflowExecutions)
      .values({
        tenantId: params.tenantId,
        workflowId: params.workflowId,
        workflowName: `Synthetic ${params.workflowId}`,
        triggerEvent: "lead.created",
        triggerPayload: { privateCanary: CANARY },
        status: params.status,
        runAfter: params.runAfter,
        attemptCount: params.attemptCount ?? 0,
        startedAt: params.startedAt,
        completedAt: params.completedAt,
      })
      .returning({ id: workflowExecutions.id });
    return execution.id;
  });
}

async function readQueues(): Promise<QueueSnapshot> {
  const result = await pool.query<{ snapshot: unknown }>(
    "select public.opspilot_operational_queue_snapshot() as snapshot",
  );
  return queueSnapshotSchema.parse(result.rows[0]?.snapshot);
}

async function apiRouteFiles(
  directory = path.join(process.cwd(), "src/app/api"),
): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const nested = await Promise.all(
    entries.map((entry) => {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) return apiRouteFiles(target);
      return entry.isFile() && entry.name === "route.ts" ? [target] : [];
    }),
  );
  return nested.flat();
}

async function freePort() {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => resolve());
  });
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return address.port;
}

async function startWebServer(port: number) {
  serverLogs = "";
  const child = spawn(
    process.execPath,
    [
      "node_modules/next/dist/bin/next",
      "start",
      "-H",
      "127.0.0.1",
      "-p",
      String(port),
    ],
    {
      cwd: process.cwd(),
      detached: true,
      env: {
        ...process.env,
        OPSPILOT_SERVICE: "opspilot-observability-test",
        OPSPILOT_HEALTH_TOKEN: HEALTH_TOKEN,
        OPSPILOT_LOG_REQUESTS: "0",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  server = child;
  serverDone = new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal })),
  );
  const capture = (chunk: Buffer) => {
    serverLogs = `${serverLogs}${chunk.toString()}`.slice(-40_000);
  };
  child.stdout.on("data", capture);
  child.stderr.on("data", capture);
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null)
      throw new Error("Observability web fixture exited early");
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return;
    } catch {
      // Still starting.
    }
    await sleep(100);
  }
  throw new Error("Observability web fixture did not become ready");
}

async function stopWebServer() {
  if (!server || !serverDone) return;
  const child = server;
  const done = serverDone;
  if (child.exitCode === null && child.signalCode === null && child.pid) {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  const exited = await Promise.race([
    done.then(() => true),
    sleep(5_000).then(() => false),
  ]);
  if (!exited && child.pid) {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Already exited.
    }
  }
  await done;
  server = null;
  serverDone = null;
}

before(async () => {
  assertPrivateFixture();
  const created = await db
    .insert(tenants)
    .values([
      { name: "Telemetry A", slug: `telemetry-a-${tag}` },
      { name: "Telemetry B", slug: `telemetry-b-${tag}` },
      {
        name: "Telemetry Closing",
        slug: `telemetry-closing-${tag}`,
        lifecycleStatus: "closing",
        closureRequestedAt: new Date(Date.now() - 86_400_000),
        purgeAfter: new Date(Date.now() + 30 * 86_400_000),
      },
    ])
    .returning({ id: tenants.id });
  [tenantA, tenantB, closingTenant] = created.map((row) => row.id);
  emailA = `telemetry-${tag}@example.test`;
  const [user] = await db
    .insert(users)
    .values({
      email: emailA,
      passwordHash: "fixture-not-a-login",
      fullName: "Telemetry Fixture",
      emailVerified: true,
    })
    .returning({ id: users.id });
  userA = user.id;
  await withTenantScope({ tenantId: tenantA, userId: userA }, () =>
    db.insert(workspaceMembers).values({
      tenantId: tenantA,
      userId: userA,
      role: "owner",
    }),
  );
  [workflowA, workflowB, workflowClosing] = await Promise.all([
    createWorkflow(tenantA, "Telemetry workflow A"),
    createWorkflow(tenantB, "Telemetry workflow B"),
    createWorkflow(closingTenant, "Telemetry closing workflow"),
  ]);
});

after(async () => {
  await stopWebServer();
  if (heartbeat) await heartbeat.stop();
  await pool.end();
});

test("Request telemetry propagates trusted UUIDs, replaces invalid IDs and redacts failures", async () => {
  const supplied = randomUUID();
  assert.deepEqual(
    sanitizeErrorTelemetry(Object.assign(new Error(CANARY), { code: "EPIPE" })),
    { errorClass: "Error" },
  );
  const captured = captureConsole();
  let deferredContext: ReturnType<typeof captureRequestTelemetry>;
  try {
    const handler = withRequestScope(async (): Promise<Response> => {
      deferredContext = captureRequestTelemetry();
      const error = Object.assign(
        new Error(`secret ${CANARY} ${process.env.OPSPILOT_SECRET_KEY}`),
        {
          code: "XX000",
          query: `select '${CANARY}'`,
          parameters: [process.env.OPSPILOT_SECRET_KEY],
        },
      );
      throw error;
    });
    const response = await handler(
      new Request(`https://fixture.test/api/health?email=${CANARY}`, {
        headers: {
          "x-request-id": supplied.toUpperCase(),
          authorization: `Bearer ${CANARY}`,
        },
      }),
    );
    assert.equal(response.status, 500);
    assert.equal(response.headers.get("x-request-id"), supplied);
    assert.equal((await response.json()).requestId, supplied);
    const generated = await handler(
      new Request("https://fixture.test/api/health", {
        headers: { "x-request-id": "attacker-controlled-cardinality" },
      }),
    );
    const generatedId = generated.headers.get("x-request-id") || "";
    assert.match(generatedId, UUID);
    assert.notEqual(generatedId, "attacker-controlled-cardinality");

    logDeferredRequestError(
      deferredContext,
      "test.deferred",
      new Error(CANARY),
    );
    const deferred = parsedLogs(captured.lines).find(
      (row) => row.event === "test.deferred",
    );
    assert.equal(deferred?.requestId, generatedId);
    const logs = parsedLogs(captured.lines);
    const httpErrors = logs.filter((row) => row.event === "http.request.error");
    assert.equal(httpErrors.length, 2);
    assert.equal(httpErrors[0].requestId, supplied);
    assert.equal(httpErrors[0].route, "/api/health");
    assert.equal(httpErrors[0].errorClass, "PostgreSQL");
    assert.equal(httpErrors[0].errorCode, "XX000");
    assert.ok(!("email" in httpErrors[0]));
    const metrics = getHttpTelemetrySnapshot();
    assert.ok(metrics.requests >= 2);
    assert.ok(metrics.status5xx >= 2);
    assert.ok(metrics.routes.some((row) => row.route === "/api/health"));
    assert.equal(
      routeTemplate(`/api/projects/12345?token=${CANARY}`),
      "/api/unmatched",
    );
    assert.equal(routeTemplate("https://fixture.test/api/platform/accounts/123?email=fixture"), "/api/platform/[[...path]]");
    assert.equal(routeTemplate("https://fixture.test/api/platform"), "/api/platform/[[...path]]");
    const routeFiles = await apiRouteFiles();
    assert.ok(routeFiles.length >= 29);
    for (const file of routeFiles) {
      const source = await readFile(file, "utf8");
      assert.ok(
        source.includes("withRequestScope"),
        `unwrapped route: ${file}`,
      );
      const route = `/api/${path
        .relative(path.join(process.cwd(), "src/app/api"), path.dirname(file))
        .split(path.sep)
        .filter((part) => part !== ".")
        .join("/")}`.replace(/\/$/, "");
      assert.equal(
        routeTemplate(`https://fixture.test${route}?secret=${CANARY}`),
        route,
      );
    }
    assertLogRedacted([...captured.lines, JSON.stringify(metrics)]);
    assertNoSensitiveKeys(logs);
  } finally {
    captured.restore();
  }
});

test("Operational queue snapshot is aggregate-only, RLS-safe and lifecycle-aware", async () => {
  const baseline = await readQueues();
  await Promise.all([
    createExecution({
      tenantId: tenantA,
      workflowId: workflowA,
      status: "queued",
      runAfter: new Date(Date.now() - 10_000),
    }),
    createExecution({
      tenantId: tenantB,
      workflowId: workflowB,
      status: "scheduled",
      runAfter: new Date(Date.now() - 20_000),
      attemptCount: 1,
    }),
    createExecution({
      tenantId: tenantA,
      workflowId: workflowA,
      status: "awaiting_approval",
      runAfter: new Date(Date.now() - 3_600_000),
    }),
    createExecution({
      tenantId: tenantB,
      workflowId: workflowB,
      status: "failed",
      runAfter: new Date(Date.now() - 20_000),
      // Failure time, not original enqueue/start time, defines the 24h window.
      startedAt: new Date(Date.now() - 48 * 3_600_000),
      completedAt: new Date(),
    }),
    createExecution({
      tenantId: tenantB,
      workflowId: workflowB,
      status: "failed",
      runAfter: new Date(Date.now() - 48 * 3_600_000),
      startedAt: new Date(),
      completedAt: new Date(Date.now() - 48 * 3_600_000),
    }),
    createExecution({
      tenantId: closingTenant,
      workflowId: workflowClosing,
      status: "queued",
      runAfter: new Date(Date.now() - 3_600_000),
    }),
  ]);
  await enqueueMail(
    db,
    "notification",
    emailA,
    `Private delivery body ${CANARY}`,
    new Date(Date.now() + 3_600_000),
    { tenantId: tenantA, userId: userA },
  );
  await db
    .update(mailJobs)
    .set({ runAfter: new Date(Date.now() - 5_000) })
    .where(and(eq(mailJobs.userId, userA), eq(mailJobs.status, "queued")));
  const eventId = `evt_${randomUUID()}`;
  await db.insert(gatewayEvents).values({ eventId, kind: "invoice.paid" });

  const snapshot = await readQueues();
  assert.equal(snapshot.mail.queued, baseline.mail.queued + 1);
  assert.equal(snapshot.mail.due, baseline.mail.due + 1);
  assert.ok(snapshot.mail.oldestDueAgeSeconds >= 5);
  assert.equal(snapshot.workflows.due, baseline.workflows.due + 2);
  assert.equal(snapshot.workflows.pending, baseline.workflows.pending + 2);
  assert.equal(
    snapshot.workflows.awaitingApproval,
    baseline.workflows.awaitingApproval + 1,
  );
  assert.equal(snapshot.workflows.failed24h, baseline.workflows.failed24h + 1);
  assert.equal(
    snapshot.webhooks.processed24h,
    baseline.webhooks.processed24h + 1,
  );
  assert.equal(snapshot.webhooks.backlogDepth, null);
  assert.ok(snapshot.webhooks.lastProcessedAt);
  const serialized = JSON.stringify(snapshot);
  for (const secret of [CANARY, emailA, eventId, `telemetry-a-${tag}`])
    assert.ok(!serialized.includes(secret));
  assertNoSensitiveKeys(snapshot);

  const unscoped = await pool.query<{ count: string }>(
    "select count(*)::text as count from workflow_executions",
  );
  assert.equal(unscoped.rows[0].count, "0");
  const publicGrant = await pool.query<{ allowed: boolean }>(
    `select exists (
      select from pg_proc p
      cross join lateral aclexplode(p.proacl) a
      where p.oid in (
        'public.opspilot_operational_queue_snapshot()'::regprocedure,
        'public.opspilot_prune_worker_heartbeats()'::regprocedure
      ) and a.grantee = 0 and a.privilege_type = 'EXECUTE'
    ) as allowed`,
  );
  assert.equal(publicGrant.rows[0].allowed, false);

  const evaluated = evaluateOperationalHealth({
    database: { ok: true, latencyMs: 1 },
    queues: snapshot,
    workers: {
      active: 1,
      healthy: 1,
      stale: 0,
      starting: 0,
      failing: 0,
      stuck: 0,
      lastHeartbeatAt: new Date().toISOString(),
      lastSuccessAt: new Date().toISOString(),
    },
    pool: getPoolTelemetrySnapshot(),
    config: { ...operationalHealthConfig(), queueMaxAgeSeconds: 1 },
  });
  assert.equal(evaluated.queueStatus, "degraded");

  await db
    .update(mailJobs)
    .set({
      status: "cancelled",
      payload: null,
      recipientHash: null,
      userId: null,
      tenantId: null,
      finishedAt: new Date(),
    })
    .where(eq(mailJobs.userId, userA));
  for (const [tenantId, workflowId] of [
    [tenantA, workflowA],
    [tenantB, workflowB],
  ])
    await withTenantScope({ tenantId }, () =>
      db
        .update(workflowExecutions)
        .set({ status: "canceled", completedAt: new Date() })
        .where(
          and(
            eq(workflowExecutions.workflowId, workflowId),
            sql`${workflowExecutions.status} in ('queued','scheduled')`,
          ),
        ),
    );
});

test("Mail and workflow retries emit correlated classified telemetry without payload leakage", async () => {
  await db
    .update(mailJobs)
    .set({ runAfter: new Date(Date.now() + 3_600_000) })
    .where(eq(mailJobs.status, "queued"));
  await enqueueMail(
    db,
    "notification",
    emailA,
    `Private delivery body ${CANARY}`,
    new Date(Date.now() + 3_600_000),
    { tenantId: tenantA, userId: userA },
  );
  const mailCapture = captureConsole();
  try {
    const claimed = await withBackgroundCorrelation(() =>
      deliverMail(async () => {
        throw new Error(`SMTP rejected ${emailA} ${CANARY}`);
      }),
    );
    assert.equal(claimed, true);
    const logs = parsedLogs(mailCapture.lines);
    const retry = logs.find(
      (row) => row.event === "mail.delivery.retry_scheduled",
    );
    assert.ok(retry);
    assert.match(String(retry.correlationId), UUID);
    assert.equal(retry.attempts, 1);
    assert.equal(retry.terminal, false);
    assert.equal(retry.errorClass, "Error");
    assertNoSensitiveKeys(logs);
    assertLogRedacted(mailCapture.lines);
  } finally {
    mailCapture.restore();
  }

  const brokenWorkflow = await createWorkflow(
    tenantA,
    "Canary broken workflow",
  );
  await withTenantScope({ tenantId: tenantA }, () =>
    pool.query("update workflows set actions=$1::jsonb where id=$2", [
      JSON.stringify([{ type: "log_audit", title: 42, private: CANARY }]),
      brokenWorkflow,
    ]),
  );
  await createExecution({
    tenantId: tenantA,
    workflowId: brokenWorkflow,
    status: "queued",
    runAfter: new Date(0),
  });
  const workflowCapture = captureConsole();
  try {
    assert.equal(
      await withBackgroundCorrelation(() => advanceWorkflow(tenantA)),
      true,
    );
    const logs = parsedLogs(workflowCapture.lines);
    const retry = logs.find(
      (row) => row.event === "workflow.step.retry_scheduled",
    );
    assert.ok(retry);
    assert.match(String(retry.correlationId), UUID);
    assert.equal(retry.terminal, false);
    assertNoSensitiveKeys(logs);
    assertLogRedacted(workflowCapture.lines);
  } finally {
    workflowCapture.restore();
  }
});

test("Worker heartbeat reports starting, healthy, failure, stale, stuck and recovered states", async () => {
  await db
    .update(workerHeartbeats)
    .set({ shuttingDown: true, state: "stopping" });
  const previousInterval = process.env.WORKER_HEARTBEAT_INTERVAL_MS;
  process.env.WORKER_HEARTBEAT_INTERVAL_MS = "30000";
  try {
    heartbeat = new WorkerHeartbeat({
      workerId: randomUUID().replaceAll("-", ""),
      pollIntervalMs: 200,
    });
  } finally {
    if (previousInterval === undefined)
      delete process.env.WORKER_HEARTBEAT_INTERVAL_MS;
    else process.env.WORKER_HEARTBEAT_INTERVAL_MS = previousInterval;
  }
  const expiredWorkerId = randomUUID().replaceAll("-", "");
  await db.insert(workerHeartbeats).values({
    workerId: expiredWorkerId,
    startedAt: new Date(Date.now() - 3 * 86_400_000),
    heartbeatAt: new Date(Date.now() - 2 * 86_400_000),
    state: "stopping",
    shuttingDown: true,
    pollIntervalMs: 200,
  });
  await heartbeat.start();
  assert.equal(
    (
      await db
        .select({ id: workerHeartbeats.workerId })
        .from(workerHeartbeats)
        .where(eq(workerHeartbeats.workerId, expiredWorkerId))
    ).length,
    0,
  );
  let snapshot = await getOperationalHealth();
  assert.equal(snapshot.checks.worker.status, "degraded");
  assert.equal(snapshot.checks.worker.starting, 1);

  await heartbeat.beginIteration();
  await heartbeat.iterationSucceeded();
  snapshot = await getOperationalHealth();
  assert.equal(snapshot.ok, true, JSON.stringify(snapshot.checks));
  assert.equal(snapshot.checks.worker.healthy, 1);

  const failureCapture = captureConsole();
  try {
    await heartbeat.beginIteration();
    await heartbeat.iterationFailed(
      Object.assign(new Error(`failed ${CANARY}`), { code: "57P01" }),
      12,
    );
    const failureLog = parsedLogs(failureCapture.lines).find(
      (row) => row.event === "worker.iteration.failed",
    );
    assert.equal(failureLog?.errorClass, "PostgreSQL");
    assert.equal(failureLog?.errorCode, "57P01");
    assertLogRedacted(failureCapture.lines);
  } finally {
    failureCapture.restore();
  }
  snapshot = await getOperationalHealth();
  assert.equal(snapshot.checks.worker.failing, 1);
  assert.equal(snapshot.checks.worker.status, "degraded");
  const stored = await db
    .select({ code: workerHeartbeats.lastFailureCode })
    .from(workerHeartbeats)
    .where(eq(workerHeartbeats.workerId, heartbeat.workerId));
  assert.equal(stored[0].code, "PostgreSQL:57P01");
  await assert.rejects(
    db
      .update(workerHeartbeats)
      .set({ lastFailureCode: CANARY })
      .where(eq(workerHeartbeats.workerId, heartbeat.workerId)),
    (error: { code?: string; cause?: { code?: string } }) =>
      (error.cause?.code || error.code) === "23514",
  );
  await assert.rejects(
    pool.query("delete from worker_heartbeats"),
    (error: { code?: string; cause?: { code?: string } }) =>
      (error.cause?.code || error.code) === "42501",
  );

  await heartbeat.beginIteration();
  await heartbeat.iterationSucceeded();
  assert.equal((await getOperationalHealth()).checks.worker.status, "healthy");

  await db
    .update(workerHeartbeats)
    .set({ heartbeatAt: new Date(Date.now() - 3_600_000) })
    .where(eq(workerHeartbeats.workerId, heartbeat.workerId));
  snapshot = await getOperationalHealth();
  assert.equal(snapshot.checks.worker.active, 0);
  assert.equal(snapshot.checks.worker.stale, 1);
  assert.equal(snapshot.checks.worker.status, "unavailable");

  // Another healthy replica must not hide a crashed/stale worker's lost capacity.
  const healthyReplicaId = randomUUID().replaceAll("-", "");
  await db.insert(workerHeartbeats).values({
    workerId: healthyReplicaId,
    startedAt: new Date(),
    heartbeatAt: new Date(),
    lastSuccessAt: new Date(),
    state: "idle",
    pollIntervalMs: 200,
  });
  snapshot = await getOperationalHealth();
  assert.equal(snapshot.checks.worker.active, 1);
  assert.equal(snapshot.checks.worker.healthy, 1);
  assert.equal(snapshot.checks.worker.stale, 1);
  assert.equal(snapshot.checks.worker.status, "degraded");
  await db
    .update(workerHeartbeats)
    .set({ state: "stopping", shuttingDown: true })
    .where(eq(workerHeartbeats.workerId, healthyReplicaId));

  await db
    .update(workerHeartbeats)
    .set({
      heartbeatAt: new Date(),
      state: "running",
      iterationStartedAt: new Date(Date.now() - 3_600_000),
      consecutiveFailures: 0,
    })
    .where(eq(workerHeartbeats.workerId, heartbeat.workerId));
  snapshot = await getOperationalHealth();
  assert.equal(snapshot.checks.worker.stuck, 1);
  assert.equal(snapshot.checks.worker.status, "degraded");

  await heartbeat.beginIteration();
  await heartbeat.iterationSucceeded();
  assert.equal((await getOperationalHealth()).ok, true);
});

test(
  "Authenticated HTTP health exposes bounded metrics and reflects worker staleness",
  { timeout: 45_000 },
  async () => {
    assert.ok(heartbeat);
    const port = await freePort();
    const base = `http://127.0.0.1:${port}`;
    await startWebServer(port);
    try {
      const supplied = randomUUID();
      const readiness = await fetch(`${base}/api/health`, {
        headers: { "x-request-id": supplied },
      });
      assert.equal(readiness.status, 200);
      assert.equal(readiness.headers.get("x-request-id"), supplied);
      assert.equal(readiness.headers.get("x-content-type-options"), "nosniff");
      const readinessBody = await readiness.json();
      assert.deepEqual(readinessBody, { ok: true, requestId: supplied });

      const unauthenticated = await fetch(`${base}/api/finance`, {
        headers: { "x-request-id": "not-a-uuid" },
      });
      assert.equal(unauthenticated.status, 401);
      const generatedId = unauthenticated.headers.get("x-request-id") || "";
      assert.match(generatedId, UUID);
      assert.equal((await unauthenticated.json()).requestId, generatedId);
      assert.equal((await fetch(`${base}/api/health/operations`)).status, 401);
      assert.equal(
        (
          await fetch(`${base}/api/health/operations`, {
            headers: { authorization: `Bearer ${CANARY}` },
          })
        ).status,
        401,
      );

      const auth = { authorization: `Bearer ${HEALTH_TOKEN}` };
      const healthy = await fetch(`${base}/api/health/operations`, {
        headers: auth,
      });
      assert.equal(healthy.status, 200);
      const body = await healthy.json();
      assert.equal(body.ok, true);
      assert.equal(body.checks.worker.status, "healthy");
      assert.equal(body.checks.queues.status, "healthy");
      assert.equal(body.checks.pool.limits.max, 8);
      assert.ok(body.http.requests >= 3);
      assert.ok(
        body.http.routes.every(
          (row: { route: string }) => !row.route.includes("?"),
        ),
      );
      assertLogRedacted([JSON.stringify(body)]);
      assert.ok(!JSON.stringify(body).includes(HEALTH_TOKEN));
      assertNoSensitiveKeys(body);

      await db
        .update(workerHeartbeats)
        .set({ heartbeatAt: new Date(Date.now() - 3_600_000) })
        .where(eq(workerHeartbeats.workerId, heartbeat!.workerId));
      const stale = await fetch(`${base}/api/health/operations`, {
        headers: { ...auth, "x-request-id": supplied },
      });
      assert.equal(stale.status, 503);
      assert.equal((await stale.json()).checks.worker.stale, 1);

      await heartbeat.beginIteration();
      await heartbeat.iterationSucceeded();
      assert.equal(
        (await fetch(`${base}/api/health/operations`, { headers: auth }))
          .status,
        200,
      );
      await sleep(30);
      const structured = parsedLogs(serverLogs.trim().split("\n")).find(
        (row) =>
          row.event === "http.request.error" && row.requestId === supplied,
      );
      assert.equal(structured?.status, 503);
      assertLogRedacted(serverLogs.trim().split("\n"));
      assert.ok(!serverLogs.includes(HEALTH_TOKEN));
    } finally {
      await stopWebServer();
    }

    const previous = process.env.OPSPILOT_HEALTH_TOKEN;
    delete process.env.OPSPILOT_HEALTH_TOKEN;
    try {
      const response = await operationsRoute(
        new Request("http://fixture.test/api/health/operations"),
      );
      assert.equal(response.status, 404);
    } finally {
      if (previous === undefined) delete process.env.OPSPILOT_HEALTH_TOKEN;
      else process.env.OPSPILOT_HEALTH_TOKEN = previous;
    }
  },
);

test("Pool connection, statement and readiness deadlines fail closed under saturation", async () => {
  const { stdout } = await exec(
    process.execPath,
    ["--import", "tsx", "tests/pool-probe.ts"],
    {
      timeout: 10_000,
      env: {
        ...process.env,
        DB_POOL_MAX: "1",
        DB_POOL_CONNECTION_TIMEOUT_MS: "150",
        DB_STATEMENT_TIMEOUT_MS: "150",
        DB_HEALTH_TIMEOUT_MS: "100",
      },
    },
  );
  const probe = JSON.parse(stdout);
  assert.equal(probe.acquisitionTimedOut, true);
  assert.equal(probe.statementCode, "57014");
  assert.equal(probe.readinessTimedOut, true);
  assert.equal(probe.telemetry.limits.max, 1);
  assert.ok(probe.telemetry.acquisitionTimeouts >= 1);
  assertLogRedacted(stdout.split("\n"));

  for (const [override, expected] of [
    [{ DB_POOL_MAX: "0" }, /DB_POOL_MAX/],
    [{ DB_POOL_ALLOW_EXIT_ON_IDLE: "yes" }, /DB_POOL_ALLOW_EXIT_ON_IDLE/],
    [
      { DB_STATEMENT_TIMEOUT_MS: "1000", DB_QUERY_TIMEOUT_MS: "1000" },
      /DB_QUERY_TIMEOUT_MS must exceed/,
    ],
  ] as Array<[Record<string, string>, RegExp]>)
    await assert.rejects(
      exec(process.execPath, ["--import", "tsx", "tests/pool-probe.ts"], {
        timeout: 5_000,
        env: { ...process.env, ...override },
      }),
      (error: { stderr?: string }) => {
        assert.match(error.stderr || "", expected);
        assertLogRedacted([error.stderr || ""]);
        return true;
      },
    );
});

test(
  "Persistent worker and health CLI agree across graceful SIGTERM lifecycle",
  { timeout: 30_000 },
  async () => {
    assert.ok(heartbeat);
    await heartbeat.stop();
    heartbeat = null;
    await assert.rejects(
      exec(process.execPath, ["--import", "tsx", "scripts/worker-health.ts"], {
        timeout: 10_000,
      }),
      (error: { stdout?: string }) => {
        const result = JSON.parse(error.stdout || "{}");
        assert.equal(result.ok, false);
        assert.equal(result.worker.status, "unavailable");
        return true;
      },
    );

    const replica = `observability-${tag}`;
    const child = spawn(
      process.execPath,
      ["--import", "tsx", "scripts/worker.ts"],
      {
        env: {
          ...process.env,
          SMTP_HOST: "",
          OPSPILOT_WORKER_REPLICA: replica,
          WORKER_POLL_INTERVAL_MS: "200",
          WORKER_HEARTBEAT_INTERVAL_MS: "100",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let output = "";
    child.stdout.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      output += chunk.toString();
    });
    const done = new Promise<{ code: number | null; signal: string | null }>(
      (resolve) =>
        child.once("exit", (code, signal) => resolve({ code, signal })),
    );
    try {
      const deadline = Date.now() + 12_000;
      let healthy = false;
      while (Date.now() < deadline) {
        if (child.exitCode !== null || child.signalCode !== null)
          throw new Error("Persistent worker exited before heartbeat");
        const status = await getOperationalHealth();
        if (status.checks.worker.status === "healthy") {
          healthy = true;
          break;
        }
        await sleep(100);
      }
      assert.equal(healthy, true);
      const { stdout } = await exec(
        process.execPath,
        ["--import", "tsx", "scripts/worker-health.ts"],
        { timeout: 10_000 },
      );
      assert.equal(JSON.parse(stdout).ok, true);
    } finally {
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGTERM");
    }
    const exit = await done;
    assert.deepEqual(exit, { code: 0, signal: null });
    const logs = parsedLogs(output.trim().split("\n"));
    for (const event of [
      "worker.started",
      "worker.iteration.completed",
      "worker.shutdown.requested",
      "worker.stopped",
    ])
      assert.ok(
        logs.some((row) => row.event === event),
        `missing ${event}`,
      );
    assert.match(
      String(
        logs.find((row) => row.event === "worker.iteration.completed")
          ?.correlationId,
      ),
      UUID,
    );
    assertLogRedacted(output.trim().split("\n"));
    assertNoSensitiveKeys(logs);
  },
);
