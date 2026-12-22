import { isReservedDemoEmail } from "./demo";
import { checkRateLimit } from "./rate-limit";
import { effectivePlan, effectiveSubscriptionStatus, moduleForPath } from "./plans";
import { getPlatformSettings } from "./platform-settings";
import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { and, eq, gt, inArray } from "drizzle-orm";
import { ApiError } from "./http";
import { ZodError } from "zod";
import { captureRequestError, currentRequestId } from "./observability";
export { ApiError } from "./http";
import { db, type Database } from "@/db";
import {
  sessions,
  tenants,
  users,
  workspaceMembers,
  type WorkspaceRole,
} from "@/db/schema";
import {
  generateSecureToken,
  getClientIp,
  sha256,
  verifyCsrf,
} from "@/lib/security";
import {
  hasPermission,
  resolveUserPermissions,
  type Permission,
} from "@/lib/permissions";
import { trackTenantApiCall } from "@/lib/audit";
import {
  bindTenantScope,
  clearBoundTenantScope,
  withTenantScope,
} from "@/db/tenant-context";

export const SESSION_COOKIE_NAME = "opspilot_session";
const SESSION_TTL_DAYS = 14;

export interface AuthContext {
  user: {
    id: number;
    email: string;
    fullName: string;
    phone: string | null;
    emailVerified: boolean;
    notificationPrefs: typeof users.$inferSelect.notificationPrefs;
  };
  tenant: typeof tenants.$inferSelect;
  tenantId: number;
  role: WorkspaceRole;
  permissions: Set<string>;
  sessionId: number;
  csrfToken: string;
  ipAddress: string;
}

function parseSessionTokenFromRequest(request: Request): string | null {
  const cookieHeader = request.headers.get("cookie");
  if (cookieHeader) {
    const pairs = cookieHeader.split(";");
    for (const pair of pairs) {
      const idx = pair.indexOf("=");
      if (idx === -1) continue;
      const key = pair.slice(0, idx).trim();
      if (key === SESSION_COOKIE_NAME) {
        const val = pair.slice(idx + 1).trim();
        if (/^[a-f0-9]{64}$/.test(val)) return val;
      }
    }
  }
  return null;
}

interface CreateSessionParams {
  userId: number;
  tenantId: number;
  request: Request;
  allowClosingTenant?: boolean;
}

async function issueSession(
  params: CreateSessionParams,
  store: Database,
): Promise<{ rawToken: string; csrfToken: string; expiresAt: Date }> {
  // Callers hold these locks through session insertion and any prior session
  // revocation. Account/workspace closure takes explicit UPDATE locks; member
  // suspension also UPDATE-locks the membership before deleting its sessions.
  const [eligible] = await store
    .select({ userId: users.id })
    .from(users)
    .innerJoin(tenants, eq(tenants.id, params.tenantId))
    .where(
      and(
        eq(users.id, params.userId),
        eq(users.accountStatus, "active"),
        eq(tenants.platformSuspended, false),
        params.allowClosingTenant
          ? inArray(tenants.lifecycleStatus, ["active", "closing"])
          : eq(tenants.lifecycleStatus, "active"),
      ),
    )
    .for("key share");
  if (!eligible) throw new ApiError(401, "Authentication is no longer active.");

  const membershipPredicate = and(
    eq(workspaceMembers.tenantId, params.tenantId),
    eq(workspaceMembers.userId, params.userId),
    eq(workspaceMembers.status, "active"),
  );
  // First prove self-membership under the caller's original (often user-only)
  // RLS scope. This also prevents an unscoped caller from minting a session by
  // supplying arbitrary IDs to this server-side helper.
  const [candidate] = await store
    .select({ id: workspaceMembers.id })
    .from(workspaceMembers)
    .where(membershipPredicate)
    .limit(1);
  if (!candidate)
    throw new ApiError(401, "Workspace membership is no longer active.");

  return withTenantScope(
    { tenantId: params.tenantId, userId: params.userId },
    async () => {
      // PostgreSQL row-locking reads also enforce the FOR ALL tenant policy as
      // a one-time filter, so lock only after entering the verified tenant
      // scope. SHARE conflicts with ordinary status/role UPDATEs (unlike KEY
      // SHARE): concurrent suspension either deletes this session after commit
      // or makes this locked re-evaluation return no active row.
      const [membership] = await store
        .select({ id: workspaceMembers.id })
        .from(workspaceMembers)
        .where(membershipPredicate)
        .limit(1)
        .for("share");
      if (!membership)
        throw new ApiError(401, "Workspace membership is no longer active.");

      const rawToken = generateSecureToken(32);
      const tokenHash = sha256(rawToken);
      const csrfToken = generateSecureToken(24);
      const expiresAt = new Date(
        Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000,
      );

      await store.insert(sessions).values({
        userId: params.userId,
        activeTenantId: params.tenantId,
        tokenHash,
        csrfToken,
        ipAddress: getClientIp(params.request),
        userAgent: (params.request.headers.get("user-agent") || "").slice(
          0,
          250,
        ),
        expiresAt,
      });

      await store
        .update(users)
        .set({ lastLoginAt: new Date() })
        .where(eq(users.id, params.userId));

      return { rawToken, csrfToken, expiresAt };
    },
  );
}

export async function createSession(
  params: CreateSessionParams,
  store?: Database,
): Promise<{ rawToken: string; csrfToken: string; expiresAt: Date }> {
  // Existing lifecycle callers pass their surrounding transaction. Keep the
  // default safe as well: row locks are useless if released before insertion.
  if (store) return issueSession(params, store);
  return db.transaction((tx) => issueSession(params, tx));
}

export function attachSessionCookie(
  response: NextResponse,
  rawToken: string,
  expiresAt: Date,
  request?: Request,
): void {
  const isHttps =
    process.env.NODE_ENV === "production" ||
    request?.url.startsWith("https://") === true;

  response.cookies.set(SESSION_COOKIE_NAME, rawToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
    path: "/",
    expires: expiresAt,
  });
}

export function clearSessionCookie(
  response: NextResponse,
  request?: Request,
): void {
  const isHttps =
    process.env.NODE_ENV === "production" ||
    request?.url.startsWith("https://") === true;

  response.cookies.set(SESSION_COOKIE_NAME, "", {
    httpOnly: true,
    sameSite: "lax",
    secure: isHttps,
    path: "/",
    maxAge: 0,
  });
}

export async function getAuthContext(
  request?: Request,
): Promise<AuthContext | null> {
  clearBoundTenantScope();
  let rawToken: string | null = null;
  if (request) {
    rawToken = parseSessionTokenFromRequest(request);
  } else {
    const store = await cookies();
    rawToken = store.get(SESSION_COOKIE_NAME)?.value ?? null;
  }
  if (!rawToken) return null;

  const tokenHash = sha256(rawToken);
  const now = new Date();

  const [sessionRow] = await db
    .select()
    .from(sessions)
    .where(and(eq(sessions.tokenHash, tokenHash), gt(sessions.expiresAt, now)))
    .limit(1);

  if (!sessionRow) return null;

  const [userRow] = await db
    .select()
    .from(users)
    .where(eq(users.id, sessionRow.userId))
    .limit(1);
  if (
    !userRow ||
    userRow.accountStatus !== "active" ||
    isReservedDemoEmail(userRow.email)
  )
    return null;

  // The opaque session authenticates the user before tenant membership is
  // checked. User-only binding permits self membership reads, never writes.
  bindTenantScope(null, userRow.id);
  const [memberRow] = await db
    .select()
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.tenantId, sessionRow.activeTenantId),
        eq(workspaceMembers.userId, userRow.id),
        eq(workspaceMembers.status, "active"),
      ),
    )
    .limit(1);
  if (!memberRow) return null;

  const [tenantRow] = await db
    .select()
    .from(tenants)
    .where(eq(tenants.id, sessionRow.activeTenantId))
    .limit(1);
  if (!tenantRow) return null;
  if (tenantRow.platformSuspended) throw new ApiError(403, "This workspace has been suspended. Contact platform support.");
  const permissions = resolveUserPermissions({
    role: memberRow.role,
    tenantRolePermissions: tenantRow.rolePermissions,
    customPermissions: memberRow.customPermissions,
  });

  const plan = effectivePlan(tenantRow);
  bindTenantScope(tenantRow.id, userRow.id);
  return {
    user: {
      id: userRow.id,
      email: userRow.email,
      fullName: userRow.fullName,
      phone: userRow.phone,
      emailVerified: userRow.emailVerified,
      notificationPrefs: userRow.notificationPrefs,
    },
    tenant: {
      ...tenantRow,
      plan: plan.id,
      aiTokenLimit: plan.aiTokenLimit,
      subscriptionStatus: effectiveSubscriptionStatus(tenantRow),
      aiTokensUsed:
        tenantRow.aiUsageMonth === new Date().toISOString().slice(0, 7)
          ? tenantRow.aiTokensUsed
          : 0,
    },
    tenantId: tenantRow.id,
    role: memberRow.role,
    permissions,
    sessionId: sessionRow.id,
    csrfToken: sessionRow.csrfToken,
    ipAddress: request ? getClientIp(request) : "127.0.0.1",
  };
}

export async function requireAuth(
  request: Request,
  requiredPermission?: Permission,
): Promise<AuthContext> {
  const ctx = await getAuthContext(request);
  if (!ctx) {
    throw new ApiError(401, "Authentication required. Please sign in.");
  }

  if (!verifyCsrf(request, ctx.csrfToken)) {
    throw new ApiError(403, "Invalid or missing CSRF verification token.");
  }

  const pathname = new URL(request.url).pathname;
  if (pathname.startsWith("/api/") && !["/api/auth/me", "/api/auth/logout", "/api/auth/export", "/api/auth/delete", "/api/auth/password-reset"].includes(pathname)) {
    const settings = await getPlatformSettings();
    if (settings.maintenanceMode) throw new ApiError(503, "The platform is in maintenance mode. Please try again shortly.");
  }
  const enabledModule = moduleForPath(pathname);
  const plan = effectivePlan(ctx.tenant);
  if (enabledModule && !plan.enabledModules.includes(enabledModule)) throw new ApiError(403, "This module is not enabled for your current plan.");

  if (ctx.tenant.lifecycleStatus === "closing") {
    const method = request.method.toUpperCase();
    const accountSelfService =
      (method === "GET" && pathname === "/api/auth/me") ||
      (method === "POST" &&
        ["/api/auth/logout", "/api/auth/export", "/api/auth/delete"].includes(
          pathname,
        ));
    // /api/workspace PATCH applies a second, action-level lifecycle guard:
    // non-owners may only transition to another active workspace, never mutate
    // the closing tenant. Keeping body parsing in that route avoids authorizing
    // broad endpoints from untrusted request JSON here.
    const workspaceTransition =
      method === "PATCH" && pathname === "/api/workspace";
    const ownerWorkspaceControl =
      ctx.role === "owner" &&
      ((method === "GET" && pathname === "/api/workspace") ||
        (method === "POST" && pathname === "/api/workspace/export"));
    if (!accountSelfService && !workspaceTransition && !ownerWorkspaceControl)
      throw new ApiError(
        423,
        "This workspace is closing. Account export/deletion remains available; only the owner may export workspace data or cancel closure.",
      );
  }

  if (
    requiredPermission &&
    !hasPermission(ctx.permissions, requiredPermission)
  ) {
    throw new ApiError(
      403,
      `Access denied: your role (${ctx.role}) does not have '${requiredPermission}' permission.`,
    );
  }

  if (
    !(await checkRateLimit(`api:${ctx.tenantId}:${ctx.user.id}`, 360, 60_000))
      .allowed
  )
    throw new ApiError(
      429,
      "Too many workspace requests. Please wait a minute.",
    );
  // Non-blocking tenant usage telemetry
  withTenantScope({ tenantId: ctx.tenantId, userId: ctx.user.id }, () =>
    trackTenantApiCall(
      ctx.tenantId,
      new URL(request.url).pathname.split("/")[2],
    ),
  ).catch(() => undefined);

  return ctx;
}

export function handleApiError(error: unknown): NextResponse {
  captureRequestError(error);
  const requestId = currentRequestId();
  const errorPayload = (message: string) =>
    requestId ? { error: message, requestId } : { error: message };
  if (error instanceof ApiError) {
    return NextResponse.json(errorPayload(error.message), {
      status: error.status,
    });
  }
  if (error instanceof ZodError) {
    const first = error.issues[0];
    return NextResponse.json(
      errorPayload(`${first.path.join(".") || "Request"}: ${first.message}`),
      { status: 400 },
    );
  }
  // Do not reflect SQL, bound parameters, provider errors, or stack traces.
  const e = error as { code?: string; cause?: { code?: string } } | null;
  const code = e?.cause?.code || e?.code;
  if (code === "23505")
    return NextResponse.json(errorPayload("Record already exists."), {
      status: 409,
    });
  if (code === "23503")
    return NextResponse.json(
      errorPayload("Related record unavailable in this workspace."),
      { status: 400 },
    );
  return NextResponse.json(
    errorPayload("An unexpected server error occurred."),
    { status: 500 },
  );
}
