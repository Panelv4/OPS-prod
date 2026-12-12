import "dotenv/config";

process.env.OPSPILOT_SERVICE ||= "opspilot-worker-health";

async function main() {
  const [{ pool }, { getOperationalHealth }] = await Promise.all([
    import("../src/db"),
    import("../src/lib/operations-health"),
  ]);
  try {
    const snapshot = await getOperationalHealth();
    const result = {
      ok:
        snapshot.checks.database.status === "healthy" &&
        snapshot.checks.worker.status === "healthy",
      status: snapshot.status,
      database: snapshot.checks.database,
      worker: snapshot.checks.worker,
      pool: snapshot.checks.pool,
    };
    console.log(JSON.stringify(result));
    if (!result.ok) process.exitCode = 1;
  } catch {
    console.error(
      JSON.stringify({ ok: false, event: "worker.healthcheck.failed" }),
    );
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

void main();
