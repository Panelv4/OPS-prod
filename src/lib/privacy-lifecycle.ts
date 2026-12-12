import { createHash, randomBytes } from "node:crypto";
import { and, count, eq, inArray, ne, sql } from "drizzle-orm";
import { db, type Database } from "@/db";
import {
  aiMessages,
  employees,
  mailJobs,
  notificationReads,
  sessions,
  tenants,
  users,
  workspaceInvitations,
  workspaceMembers,
  workflowExecutions,
  workflows,
} from "@/db/schema";
import { withTenantScope } from "@/db/tenant-context";
import { recordAuditLog } from "@/lib/audit";
import type { AuthContext } from "@/lib/auth";
import { ApiError } from "@/lib/http";
import { hashPassword, verifyPassword } from "@/lib/security";

export const WORKSPACE_CLOSURE_GRACE_DAYS = 30;

const disabledPrefs: typeof users.$inferInsert.notificationPrefs = {
  inApp: false,
  email: false,
  invoiceAlerts: false,
  leadAlerts: false,
  stockAlerts: false,
  hrAlerts: false,
  taskAlerts: false,
  automationAlerts: false,
};

export async function verifyIdentityPassword(
  store: Database,
  userId: number,
  password: string,
) {
  const [user] = await store
    .select()
    .from(users)
    .where(eq(users.id, userId))
    .limit(1)
    .for("update");
  if (
    !user ||
    user.accountStatus !== "active" ||
    !(await verifyPassword(password, user.passwordHash))
  ) {
    throw new ApiError(403, "Current password is incorrect.");
  }
  return user;
}

export async function deleteAccount(params: {
  ctx: AuthContext;
  currentPassword: string;
  confirmationEmail: string;
  controls?: { failAfterWorkspaces?: number };
}) {
  const { ctx } = params;
  if (
    params.confirmationEmail.trim().toLowerCase() !==
    ctx.user.email.toLowerCase()
  ) {
    throw new ApiError(
      400,
      "Type your current account email exactly to confirm deletion.",
    );
  }

  return db.transaction(async (tx) => {
    const user = await verifyIdentityPassword(
      tx,
      ctx.user.id,
      params.currentPassword,
    );
    const memberships = await tx
      .select({
        id: workspaceMembers.id,
        tenantId: workspaceMembers.tenantId,
        role: workspaceMembers.role,
        memberStatus: workspaceMembers.status,
        lifecycleStatus: tenants.lifecycleStatus,
        workspaceName: tenants.name,
      })
      .from(workspaceMembers)
      .innerJoin(tenants, eq(tenants.id, workspaceMembers.tenantId))
      .where(eq(workspaceMembers.userId, user.id))
      .orderBy(workspaceMembers.tenantId);

    // Serialize ownership transitions per tenant. Another active owner must
    // remain after this identity is tombstoned; closing tenants already have a
    // scheduled terminal lifecycle and do not trap their last owner.
    // Lock every affected workspace in deterministic order after the user row.
    // Ownership transfer uses the same user-before-tenant ordering.
    for (const membership of memberships) {
      await tx
        .select({ id: tenants.id })
        .from(tenants)
        .where(eq(tenants.id, membership.tenantId))
        .for("update");
    }

    const blockers: Array<{ tenantId: number; name: string }> = [];
    for (const membership of memberships) {
      if (
        membership.role !== "owner" ||
        membership.memberStatus !== "active" ||
        membership.lifecycleStatus !== "active"
      )
        continue;
      const otherOwners = await withTenantScope(
        { tenantId: membership.tenantId, userId: user.id },
        async () => {
          const rows = await tx
            .select({ value: count() })
            .from(workspaceMembers)
            .innerJoin(users, eq(users.id, workspaceMembers.userId))
            .where(
              and(
                eq(workspaceMembers.tenantId, membership.tenantId),
                eq(workspaceMembers.role, "owner"),
                eq(workspaceMembers.status, "active"),
                eq(users.accountStatus, "active"),
                ne(workspaceMembers.userId, user.id),
              ),
            );
          return rows[0]?.value ?? 0;
        },
      );
      if (otherOwners === 0) {
        blockers.push({
          tenantId: membership.tenantId,
          name: membership.workspaceName,
        });
      }
    }
    if (blockers.length > 0) {
      throw new ApiError(
        409,
        `Transfer ownership or request workspace closure before deleting your account: ${blockers.map((b) => b.name).join(", ")}`,
      );
    }

    let processedWorkspaces = 0;
    for (const membership of memberships) {
      await withTenantScope(
        { tenantId: membership.tenantId, userId: user.id },
        async () => {
          await recordAuditLog(
            {
              tenantId: membership.tenantId,
              userId: user.id,
              actorName: user.fullName,
              action: "privacy.account_deleted",
              module: "privacy",
              entityType: "user",
              entityId: user.id,
              summary: "",
              ipAddress: ctx.ipAddress,
            },
            tx,
          );
          await tx
            .update(workspaceMembers)
            .set({ status: "deleted" })
            .where(
              and(
                eq(workspaceMembers.id, membership.id),
                eq(workspaceMembers.tenantId, membership.tenantId),
              ),
            );
          await tx.execute(
            sql`select public.opspilot_scrub_own_notifications(${membership.tenantId}, ${user.id})`,
          );
          await tx
            .delete(notificationReads)
            .where(eq(notificationReads.userId, user.id));
          await tx
            .update(aiMessages)
            .set({
              content: "[Removed on account closure]",
              toolsUsed: [],
              structuredData: null,
              pendingAction: null,
              tokensUsed: 0,
            })
            .where(
              and(
                eq(aiMessages.tenantId, membership.tenantId),
                eq(aiMessages.userId, user.id),
              ),
            );
          // Employment records may have a statutory retention basis; unlink
          // the login identity without falsifying employment history.
          await tx
            .update(employees)
            .set({ userId: null, updatedAt: new Date() })
            .where(
              and(
                eq(employees.tenantId, membership.tenantId),
                eq(employees.userId, user.id),
              ),
            );
        },
      );
      processedWorkspaces += 1;
      if (processedWorkspaces === params.controls?.failAfterWorkspaces)
        throw new Error("Injected account deletion failure");
    }

    const revokedInvitations = await tx.execute<{ revoked: number }>(
      sql`select public.opspilot_revoke_invitations_for_email(${user.email}) as revoked`,
    );
    const recipientHash = createHash("sha256")
      .update(user.email.toLowerCase())
      .digest("hex");
    await tx
      .update(mailJobs)
      .set({
        payload: null,
        recipientHash: null,
        userId: null,
        tenantId: null,
        status: sql`case when status = 'queued' then 'cancelled' else status end`,
        finishedAt: sql`coalesce(finished_at, now())`,
      })
      .where(
        sql`(${mailJobs.userId} = ${user.id} or ${mailJobs.recipientHash} = ${recipientHash})`,
      );
    await tx.delete(sessions).where(eq(sessions.userId, user.id));

    // Preserve referential history while making the credential and direct
    // identity unusable. The original address becomes available for a new,
    // unrelated registration; it is never linked back to this tombstone.
    const tombstonePassword = await hashPassword(
      randomBytes(48).toString("base64url"),
    );
    const now = new Date();
    await tx
      .update(users)
      .set({
        email: `deleted-${user.id}@users.deleted.invalid`,
        fullName: "Deleted user",
        phone: null,
        avatarUrl: null,
        passwordHash: tombstonePassword,
        emailVerified: false,
        verificationTokenHash: null,
        verificationExpiresAt: null,
        resetTokenHash: null,
        resetTokenExpiresAt: null,
        notificationPrefs: disabledPrefs,
        lastLoginAt: null,
        accountStatus: "deleted",
        deletedAt: now,
        updatedAt: now,
      })
      .where(eq(users.id, user.id));

    return {
      ok: true,
      accountStatus: "deleted" as const,
      deletedAt: now.toISOString(),
      revokedWorkspaces: memberships.length,
      revokedInvitations: Number(revokedInvitations.rows[0]?.revoked ?? 0),
      retained: [
        "Append-only workspace audit attribution and immutable financial records remain under the workspace controller's retention policy.",
        "Employment, project, CRM and other tenant-controller business records are not erased by closing an individual login.",
        "Encrypted backup expiry and external subprocessors follow their own verified retention schedules; immediate erasure there is not claimed.",
      ],
    };
  });
}

async function lockOwnedWorkspace(
  tx: Database,
  ctx: AuthContext,
  currentPassword: string,
) {
  if (ctx.role !== "owner")
    throw new ApiError(403, "Only the workspace owner can manage closure.");
  const user = await verifyIdentityPassword(tx, ctx.user.id, currentPassword);
  const [tenant] = await tx
    .select()
    .from(tenants)
    .where(eq(tenants.id, ctx.tenantId))
    .for("update");
  if (!tenant) throw new ApiError(404, "Workspace not found.");
  return { user, tenant };
}

export async function requestWorkspaceClosure(params: {
  ctx: AuthContext;
  currentPassword: string;
  confirmationSlug: string;
}) {
  const { ctx } = params;
  return db.transaction(async (tx) => {
    const { user, tenant } = await lockOwnedWorkspace(
      tx,
      ctx,
      params.currentPassword,
    );
    if (tenant.lifecycleStatus !== "active")
      throw new ApiError(409, "Workspace closure has already been requested.");
    if (tenant.slug !== params.confirmationSlug)
      throw new ApiError(
        400,
        "Type the exact workspace slug to confirm closure.",
      );
    const now = new Date();
    if (
      (tenant.stripeCustomerId && tenant.billingStatus !== "canceled") ||
      (tenant.paidThrough && tenant.paidThrough > now)
    ) {
      throw new ApiError(
        409,
        "Cancel the hosted subscription, wait for terminal reconciliation and the end of any paid-through period before closing this workspace.",
      );
    }

    const purgeAfter = new Date(
      now.getTime() + WORKSPACE_CLOSURE_GRACE_DAYS * 86_400_000,
    );
    await tx
      .update(tenants)
      .set({
        lifecycleStatus: "closing",
        closureRequestedAt: now,
        purgeAfter,
        closureRequestedBy: user.id,
        updatedAt: now,
      })
      .where(eq(tenants.id, tenant.id));
    await tx
      .update(workflows)
      .set({ isEnabled: false, updatedAt: now })
      .where(eq(workflows.tenantId, tenant.id));
    await tx
      .update(workflowExecutions)
      .set({ status: "cancelled", completedAt: now })
      .where(
        and(
          eq(workflowExecutions.tenantId, tenant.id),
          inArray(workflowExecutions.status, ["queued", "scheduled"]),
        ),
      );
    await tx
      .update(aiMessages)
      .set({ pendingAction: null })
      .where(eq(aiMessages.tenantId, tenant.id));
    await tx
      .update(workspaceInvitations)
      .set({ status: "revoked" })
      .where(
        and(
          eq(workspaceInvitations.tenantId, tenant.id),
          eq(workspaceInvitations.status, "pending"),
        ),
      );
    await tx
      .update(mailJobs)
      .set({
        payload: null,
        recipientHash: null,
        userId: null,
        tenantId: null,
        status: "cancelled",
        finishedAt: now,
      })
      .where(
        and(eq(mailJobs.tenantId, tenant.id), eq(mailJobs.status, "queued")),
      );
    await tx
      .delete(sessions)
      .where(
        and(
          eq(sessions.activeTenantId, tenant.id),
          ne(sessions.userId, user.id),
        ),
      );
    await recordAuditLog(
      {
        tenantId: tenant.id,
        userId: user.id,
        actorName: user.fullName,
        action: "privacy.workspace_closure_requested",
        module: "privacy",
        entityType: "tenant",
        entityId: tenant.id,
        summary: "",
        ipAddress: ctx.ipAddress,
      },
      tx,
    );
    return {
      ok: true,
      lifecycleStatus: "closing" as const,
      closureRequestedAt: now.toISOString(),
      purgeAfter: purgeAfter.toISOString(),
      notice:
        "Only an owner may now export this workspace or cancel closure. Workflows and invitations were not restored automatically if reopened; physical purge requires a separate migrator-run operator procedure after the grace period.",
    };
  });
}

export async function cancelWorkspaceClosure(params: {
  ctx: AuthContext;
  currentPassword: string;
}) {
  const { ctx } = params;
  return db.transaction(async (tx) => {
    const { user, tenant } = await lockOwnedWorkspace(
      tx,
      ctx,
      params.currentPassword,
    );
    if (tenant.lifecycleStatus !== "closing")
      throw new ApiError(409, "Workspace is not closing.");
    const now = new Date();
    await tx
      .update(tenants)
      .set({
        lifecycleStatus: "active",
        closureRequestedAt: null,
        purgeAfter: null,
        closureRequestedBy: null,
        updatedAt: now,
      })
      .where(eq(tenants.id, tenant.id));
    await recordAuditLog(
      {
        tenantId: tenant.id,
        userId: user.id,
        actorName: user.fullName,
        action: "privacy.workspace_closure_cancelled",
        module: "privacy",
        entityType: "tenant",
        entityId: tenant.id,
        summary: "",
        ipAddress: ctx.ipAddress,
      },
      tx,
    );
    return {
      ok: true,
      lifecycleStatus: "active" as const,
      notice:
        "Workspace access is restored. Members can sign in again; review and re-enable workflows and issue new invitations as needed.",
    };
  });
}
