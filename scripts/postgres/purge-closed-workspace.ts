import "dotenv/config";
import { Client } from "pg";

function argument(name: string): string | undefined {
  const prefix = `--${name}=`;
  return process.argv
    .find((arg) => arg.startsWith(prefix))
    ?.slice(prefix.length);
}

async function main() {
  const tenantId = Number(argument("tenant-id"));
  const slug = argument("slug") || "";
  const confirmation = argument("confirm") || "";
  const approvalRef =
    argument("approval-ref") || process.env.PURGE_APPROVAL_REF || "";
  const connectionString = process.env.MIGRATOR_DATABASE_URL;
  if (!connectionString)
    throw new Error(
      "MIGRATOR_DATABASE_URL is required; runtime credentials are not accepted.",
    );
  if (!Number.isInteger(tenantId) || tenantId <= 0 || !slug || !approvalRef)
    throw new Error(
      "Usage: tsx scripts/postgres/purge-closed-workspace.ts --tenant-id=<id> --slug=<exact-slug> --confirm='PURGE <exact-slug>' --approval-ref=<ticket>",
    );
  if (confirmation !== `PURGE ${slug}`)
    throw new Error(
      "Use an exact quoted confirmation such as --confirm='PURGE acme-123'.",
    );

  const client = new Client({
    connectionString,
    application_name: "opspilot-workspace-purge",
    connectionTimeoutMillis: 5_000,
    statement_timeout: 120_000,
    lock_timeout: 10_000,
    query_timeout: 125_000,
  });
  await client.connect();
  try {
    const identity = await client.query<{
      current_user: string;
      session_user: string;
    }>("select current_user, session_user");
    if (
      identity.rows[0]?.current_user !== "opspilot_migrator" ||
      identity.rows[0]?.session_user !== "opspilot_migrator"
    )
      throw new Error(
        "Connect with the dedicated opspilot_migrator login role.",
      );
    await client.query("BEGIN");
    const result = await client.query<{
      tenant_id: number;
      purged_at: Date;
      receipt_id: string;
    }>("select * from public.opspilot_purge_closed_workspace($1, $2, $3, $4)", [
      tenantId,
      slug,
      confirmation,
      approvalRef,
    ]);
    await client.query("COMMIT");
    console.log(
      JSON.stringify({
        ok: true,
        tenantId: result.rows[0].tenant_id,
        purgedAt: result.rows[0].purged_at.toISOString(),
        receiptId: result.rows[0].receipt_id,
        scope: "primary_database_only",
        followUp:
          "Verify hosted Stripe/AI/SMTP cancellation and documented backup expiry separately; this command makes no external-provider or backup-erasure claim.",
      }),
    );
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.end();
  }
}

main().catch((error) => {
  const message =
    error instanceof Error
      ? error.message.replace(/postgres(?:ql)?:\/\/\S+/gi, "[database-url]")
      : "Unknown failure";
  console.error(`Workspace purge failed: ${message}`);
  process.exitCode = 1;
});
