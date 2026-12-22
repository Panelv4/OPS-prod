import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:net";
import { after, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { pool } from "../src/db";
import { withTenantScope } from "../src/db/tenant-context";
import { assertPrivateFixture } from "./fixture-mail";
import { makeClient } from "./http-client";

let child: ChildProcess | null = null;
let childDone: Promise<void> | null = null;
let logTail = "";

async function freePort(): Promise<number> {
  const listener = createServer();
  await new Promise<void>((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => resolve());
  });
  const address = listener.address();
  assert.ok(address && typeof address === "object");
  const port = address.port;
  await new Promise<void>((resolve) => listener.close(() => resolve()));
  return port;
}

async function startServer(port: number) {
  logTail = "";
  const launched = spawn(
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
      env: { ...process.env, OPSPILOT_SERVICE: "opspilot-restart-test" },
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child = launched;
  childDone = new Promise<void>((resolve) =>
    launched.once("exit", () => resolve()),
  );
  const capture = (chunk: Buffer) => {
    logTail = `${logTail}${chunk.toString()}`.slice(-12_000);
  };
  launched.stdout.on("data", capture);
  launched.stderr.on("data", capture);

  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    if (launched.exitCode !== null || launched.signalCode !== null)
      throw new Error(`Restart test server exited early: ${logTail}`);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      if (res.ok) return;
    } catch {
      // Process is still starting.
    }
    await sleep(100);
  }
  throw new Error(`Restart test server did not become healthy: ${logTail}`);
}

async function stopServer(signal: NodeJS.Signals) {
  if (!child) return;
  const current = child;
  if (current.exitCode === null && current.signalCode === null && current.pid) {
    try {
      process.kill(-current.pid, signal);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  await childDone;
  child = null;
  childDone = null;
}

after(async () => {
  await stopServer("SIGKILL");
  await pool.end();
});

test(
  "Durable replay survives a SIGKILL process restart without a second ledger write",
  { timeout: 60_000 },
  async () => {
    assertPrivateFixture();
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const client = makeClient(baseUrl);
    const tag = randomUUID();
    const email = `restart-${tag}@example.test`;

    try {
      await startServer(port);
      const registered = await client.request("/api/auth/register", {
        method: "POST",
        body: JSON.stringify({
          fullName: "Restart Fixture Owner",
          email,
          password: "RestartPass!2026",
          workspaceName: `Restart Fixture ${tag}`,
          currency: "INR",
          jurisdiction: "IN",
        }),
      });
      assert.equal(registered.status, 201);
      const session = await client.request<{
        authenticated: boolean;
        user: { emailVerified: boolean };
      }>("/api/auth/me");
      assert.equal(session.status, 200);
      assert.equal(session.data.authenticated, true);
      assert.equal(session.data.user.emailVerified, false);

      const key = `restart-replay-${tag}`;
      const body = JSON.stringify({
        type: "expense",
        category: "Restart Durability",
        description: `Committed before SIGKILL ${tag}`,
        amountCents: 777,
        transactionDate: "2026-12-12",
      });
      const first = await client.request<{ transaction: { id: number } }>(
        "/api/finance",
        {
          method: "POST",
          headers: { "Idempotency-Key": key },
          body,
        },
      );
      assert.equal(first.status, 201);
      assert.equal(first.raw.headers.get("Idempotency-Replayed"), null);

      // A committed response followed by an abrupt process loss is the ambiguous
      // client outcome durable idempotency must resolve.
      await stopServer("SIGKILL");
      await startServer(port);

      const replay = await client.request<{ transaction: { id: number } }>(
        "/api/finance",
        {
          method: "POST",
          headers: { "Idempotency-Key": key },
          body,
        },
      );
      assert.equal(replay.status, 201);
      assert.equal(replay.raw.headers.get("Idempotency-Replayed"), "true");
      assert.deepEqual(replay.data, first.data);

      const conflict = await client.request("/api/finance", {
        method: "POST",
        headers: { "Idempotency-Key": key },
        body: JSON.stringify({ ...JSON.parse(body), amountCents: 778 }),
      });
      assert.equal(conflict.status, 409);

      await withTenantScope({ tenantId: client.tenantId }, async () => {
        const ledger = await pool.query(
          "select id from transactions where tenant_id=$1 and description=$2",
          [client.tenantId, `Committed before SIGKILL ${tag}`],
        );
        assert.equal(ledger.rowCount, 1);
        const receipt = await pool.query<{
          response_status: number;
          completed_at: Date;
          created_at: Date;
          expires_at: Date;
        }>(
          "select response_status,completed_at,created_at,expires_at from idempotency_keys where tenant_id=$1 and key=$2",
          [client.tenantId, key],
        );
        assert.equal(receipt.rowCount, 1);
        assert.equal(receipt.rows[0].response_status, 201);
        assert.ok(receipt.rows[0].completed_at);
        const ttlMs =
          receipt.rows[0].expires_at.getTime() -
          receipt.rows[0].created_at.getTime();
        assert.ok(Math.abs(ttlMs - 7 * 86_400_000) < 5_000);
      });
    } finally {
      await stopServer("SIGTERM");
    }
  },
);
