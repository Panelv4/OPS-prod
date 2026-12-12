import { pool } from "@/db";

function readinessTimeoutMs() {
  const raw = process.env.DB_HEALTH_TIMEOUT_MS;
  const value = raw === undefined ? 2_500 : Number(raw);
  if (!Number.isInteger(value) || value < 100 || value > 10_000)
    throw new Error(
      "DB_HEALTH_TIMEOUT_MS must be an integer between 100 and 10000.",
    );
  return value;
}

/** A bounded read-only readiness check. Never create tables, users, or fixtures. */
export async function ensureDatabaseReady() {
  const timeoutMs = readinessTimeoutMs();
  let expired = false;
  const deadlineError = new Error("Database readiness deadline exceeded");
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
        [String(timeoutMs)],
      );
      await client.query(
        "select i.project_id from invoices i, notification_reads r limit 1",
      );
      await client.query("COMMIT");
      transactionOpen = false;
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
        failed ? new Error("Readiness connection discarded") : undefined,
      );
    }
  })();
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          reject(deadlineError);
        }, timeoutMs);
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
