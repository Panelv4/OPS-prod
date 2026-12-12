import { sql } from "drizzle-orm";
import type { Database } from "@/db";
import type { WorkspaceRole } from "@/db/schema";
import { ALL_ROLES } from "@/lib/permissions";
import { sha256 } from "@/lib/security";

/**
 * Narrow bootstrap authority for public/existing-account invitation acceptance.
 * The DB function checks token hash, normalized email, expiry and pending state,
 * and can change only the invitation status. Table RLS stays tenant-only.
 */
export async function claimWorkspaceInvitation(
  tx: Database,
  email: string,
  rawCode: string,
): Promise<{ tenantId: number; role: WorkspaceRole } | null> {
  const result = await tx.execute(
    sql`select tenant_id as "tenantId", role from public.opspilot_claim_invitation(${sha256(rawCode.trim())}, ${email.trim().toLowerCase()})`,
  );
  const row = result.rows[0] as { tenantId: number; role: string } | undefined;
  if (!row) return null;
  if (!ALL_ROLES.some((role) => role.id === row.role))
    throw new Error("Invitation contains an unsupported workspace role");
  return { tenantId: row.tenantId, role: row.role as WorkspaceRole };
}
