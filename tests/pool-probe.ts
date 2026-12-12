import assert from "node:assert/strict";
import { setTimeout as sleep } from "node:timers/promises";
import { getPoolTelemetrySnapshot, pool } from "../src/db";
import { ensureDatabaseReady } from "../src/db/bootstrap";

function sqlState(error: unknown) {
  const candidate = error as {
    code?: string;
    cause?: { code?: string };
  } | null;
  return candidate?.cause?.code || candidate?.code;
}

async function main() {
  const held = await pool.connect();
  await held.query("select set_config('statement_timeout', '0', false)");
  const sleeping = held.query("select pg_sleep(0.4)");
  await sleep(40);
  const acquireStarted = Date.now();
  let acquisitionTimedOut = false;
  try {
    await pool.query("select 1");
  } catch (error) {
    acquisitionTimedOut =
      error instanceof Error &&
      /timeout exceeded when trying to connect/i.test(error.message);
  }
  const acquisitionElapsedMs = Date.now() - acquireStarted;
  await sleeping;
  held.release(true);

  let statementCode: string | undefined;
  const statementStarted = Date.now();
  try {
    await pool.query("select pg_sleep(0.35)");
  } catch (error) {
    statementCode = sqlState(error);
  }
  const statementElapsedMs = Date.now() - statementStarted;

  const heldForReadiness = await pool.connect();
  await heldForReadiness.query(
    "select set_config('statement_timeout', '0', false)",
  );
  const readinessSleep = heldForReadiness.query("select pg_sleep(0.4)");
  await sleep(30);
  const readinessStarted = Date.now();
  let readinessTimedOut = false;
  try {
    await ensureDatabaseReady();
  } catch {
    readinessTimedOut = true;
  }
  const readinessElapsedMs = Date.now() - readinessStarted;
  await readinessSleep;
  heldForReadiness.release(true);
  await sleep(30);

  const telemetry = getPoolTelemetrySnapshot();
  assert.equal(acquisitionTimedOut, true);
  assert.ok(acquisitionElapsedMs >= 100 && acquisitionElapsedMs < 1_000);
  assert.equal(statementCode, "57014");
  assert.ok(statementElapsedMs >= 100 && statementElapsedMs < 1_000);
  assert.equal(readinessTimedOut, true);
  assert.ok(readinessElapsedMs >= 75 && readinessElapsedMs < 1_000);
  assert.equal(telemetry.limits.max, 1);
  assert.ok(telemetry.waitingHighWaterMark >= 1);
  assert.ok(telemetry.acquisitionTimeouts >= 1);
  console.log(
    JSON.stringify({
      acquisitionTimedOut,
      acquisitionElapsedMs,
      statementCode,
      statementElapsedMs,
      readinessTimedOut,
      readinessElapsedMs,
      telemetry,
    }),
  );
}

main()
  .catch(() => {
    console.error("pool probe failed");
    process.exitCode = 1;
  })
  .finally(() => pool.end());
