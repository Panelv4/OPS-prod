import "dotenv/config";
import { Pool } from "pg";
import { hashPassword, validatePasswordStrength } from "../src/lib/security";

async function main() {
  const url = process.env.MIGRATOR_DATABASE_URL || process.env.DATABASE_URL;
  const email = process.env.PLATFORM_OWNER_EMAIL?.trim().toLowerCase();
  const password = process.env.PLATFORM_OWNER_PASSWORD;
  const name = process.env.PLATFORM_OWNER_NAME?.trim() || "Platform Owner";
  if (!url || !email || !password) throw new Error("Set MIGRATOR_DATABASE_URL (or DATABASE_URL), PLATFORM_OWNER_EMAIL and PLATFORM_OWNER_PASSWORD.");
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 150 || name.length > 100) throw new Error("Invalid platform owner email or name.");
  const strength = validatePasswordStrength(password);
  if (strength || password.length < 12) throw new Error(strength || "Platform owner password must contain at least 12 characters.");
  const rotate = process.argv.includes("--rotate");
  const pool = new Pool({ connectionString: url, max: 1 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const existing = await client.query("select id,role,active from platform_admins where email=$1 for update", [email]);
    if (existing.rowCount && existing.rows[0].role !== "owner") throw new Error("This email already belongs to an explicitly authorized administrator; use a different owner email.");
    if (existing.rowCount && !rotate) {
      if (!existing.rows[0].active) throw new Error("Owner is disabled; use --rotate to restore and revoke sessions.");
      await client.query("COMMIT");
      console.log("Platform owner already bootstrapped; no credentials changed.");
      return;
    }
    const hash = await hashPassword(password);
    const result = existing.rowCount
      ? await client.query("update platform_admins set password_hash=$1,full_name=$2,active=true,updated_at=now() where id=$3 returning id", [hash, name, existing.rows[0].id])
      : await client.query("insert into platform_admins(email,full_name,password_hash,role) values($1,$2,$3,'owner') returning id", [email, name, hash]);
    const id = result.rows[0].id;
    if (rotate) await client.query("delete from platform_sessions where admin_id=$1", [id]);
    await client.query("insert into platform_audit_logs(admin_id,admin_email,admin_name,action,after,reason) values($1,$2,$3,$4,$5,$6)", [id, email, name, existing.rowCount ? "auth.owner_rotated" : "auth.owner_bootstrapped", JSON.stringify({ id, role: "owner" }), "Environment bootstrap"]);
    await client.query("COMMIT");
    console.log(existing.rowCount ? "Platform owner password rotated; sessions revoked." : "Platform owner bootstrapped. Sign in at /platform-admin/login.");
  } catch (error) { await client.query("ROLLBACK"); throw error; }
  finally { client.release(); await pool.end(); }
}
main().catch((error) => { console.error(error instanceof Error ? error.message : "Bootstrap failed."); process.exitCode = 1; });
