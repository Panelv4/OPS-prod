import "dotenv/config";

process.env.OPSPILOT_SERVICE ||= "opspilot-worker";

async function main() {
  const [
    { pool },
    { validateRuntimeConfig },
    { logServiceError },
    { runWorkerLoop },
  ] = await Promise.all([
    import("../src/db"),
    import("../src/lib/config"),
    import("../src/lib/observability"),
    import("../src/lib/worker-runtime"),
  ]);
  try {
    validateRuntimeConfig();
    await runWorkerLoop({ once: process.argv.includes("--once") });
  } catch (error) {
    logServiceError("worker.stopped_with_error", error);
    process.exitCode = 1;
  } finally {
    await pool.end();
  }
}

void main();
