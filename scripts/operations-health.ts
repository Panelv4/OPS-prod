import "dotenv/config";

process.env.OPSPILOT_SERVICE ||= "opspilot-health-cli";

async function main() {
  const [{ pool }, { getOperationalHealth }] = await Promise.all([
    import("../src/db"),
    import("../src/lib/operations-health"),
  ]);
  try {
    const snapshot = await getOperationalHealth();
    console.log(JSON.stringify(snapshot, null, 2));
    if (!snapshot.ok) process.exitCode = 1;
  } catch {
    console.error(
      JSON.stringify({ ok: false, event: "operations.healthcheck.failed" }),
    );
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

void main();
