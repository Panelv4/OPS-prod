import { and, eq, gt, lt, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db, type Database } from "@/db";
import { platformAdmins, platformAuditLogs, platformSessions } from "@/db/schema";
import { ApiError, readBytes } from "./http";
import { handleApiError } from "./auth";
import { generateSecureToken, getClientIp, sha256, validatePasswordStrength, verifyPassword } from "./security";
import { checkRateLimit } from "./rate-limit";

export const PLATFORM_COOKIE = "opspilot_platform_session";
export const PLATFORM_SESSION_MS = 8 * 60 * 60 * 1000;
export const PLATFORM_IDLE_MS = 30 * 60 * 1000;
const dummy = "$2b$10$8cO50hW8FebTDmTNQ7bcsOihfF6cgT7t0G1GUly8pH8eB1nyW79d.";

export function platformCookie(request: Request) {
  const cookie = request.headers.get("cookie") || "";
  return cookie.split(";").map((v) => v.trim()).find((v) => v.startsWith(`${PLATFORM_COOKIE}=`))?.slice(PLATFORM_COOKIE.length + 1) || "";
}

export function assertPlatformOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (request.headers.get("sec-fetch-site") === "cross-site") throw new ApiError(403, "Cross-site requests are not allowed.");
  if (!origin) return; // Mutations still require a separate, unguessable CSRF token.
  const allowed = new Set<string>();
  if (process.env.APP_ORIGIN) allowed.add(process.env.APP_ORIGIN);
  allowed.add(new URL(request.url).origin);
  const host = request.headers.get("host");
  if (host) {
    const protocol = new URL(request.url).protocol;
    allowed.add(`${protocol}//${host}`);
    if (host.endsWith(".e2b.app")) allowed.add(`https://${host}`);
  }
  if (process.env.TRUST_PROXY === "1") {
    const forwarded = request.headers.get("x-forwarded-host")?.split(",")[0].trim();
    if (forwarded) allowed.add(`https://${forwarded}`);
  }
  if (!allowed.has(origin)) throw new ApiError(403, "Origin not allowed.");
}

export async function requirePlatformAdmin(request: Request, options: { owner?: boolean; csrf?: boolean } = {}) {
  const raw = platformCookie(request);
  if (!/^[a-f0-9]{64}$/.test(raw)) throw new ApiError(401, "Platform administrator sign-in required.");
  const tokenHash = sha256(raw);
  const [row] = await db.select({ admin: platformAdmins, session: platformSessions })
    .from(platformSessions).innerJoin(platformAdmins, eq(platformSessions.adminId, platformAdmins.id))
    .where(and(eq(platformSessions.tokenHash, tokenHash), eq(platformAdmins.active, true), gt(platformSessions.expiresAt, new Date()), gt(platformSessions.lastSeenAt, new Date(Date.now() - PLATFORM_IDLE_MS))))
    .limit(1);
  if (!row) throw new ApiError(401, "Platform session expired or revoked.");
  if (options.owner && row.admin.role !== "owner") throw new ApiError(403, "Only a platform owner can perform this action.");
  if (options.csrf) {
    assertPlatformOrigin(request);
    const csrf = request.headers.get("x-csrf-token") || "";
    if (!csrf || csrf.length !== row.session.csrfToken.length || !timingEqual(csrf, row.session.csrfToken)) throw new ApiError(403, "Invalid CSRF token.");
  }
  await db.update(platformSessions).set({ lastSeenAt: sql`greatest(${platformSessions.lastSeenAt}, now())` }).where(eq(platformSessions.id, row.session.id));
  return { admin: row.admin, session: row.session, tokenHash };
}

function timingEqual(a: string, b: string) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export function platformPublicAdmin(admin: typeof platformAdmins.$inferSelect) {
  return { id: admin.id, email: admin.email, fullName: admin.fullName, role: admin.role, active: admin.active, lastLoginAt: admin.lastLoginAt };
}

export async function platformLogin(request: Request, email: string, password: string) {
  assertPlatformOrigin(request);
  const ip = getClientIp(request);
  if (!(await checkRateLimit(`platform-login-ip:${ip}`, 20, 60_000)).allowed) throw new ApiError(429, "Too many attempts. Try again later.");
  if (!(await checkRateLimit(`platform-login-account:${email}`, 8, 300_000)).allowed) throw new ApiError(429, "Too many attempts. Try again later.");
  const [admin] = await db.select().from(platformAdmins).where(eq(platformAdmins.email, email)).limit(1);
  const valid = await verifyPassword(password, admin?.passwordHash || dummy);
  if (!valid || !admin?.active) throw new ApiError(401, "Invalid email or password.");
  return db.transaction(async (tx) => {
    const [current] = await tx.select().from(platformAdmins).where(eq(platformAdmins.id, admin.id)).for("update");
    if (!current?.active || current.passwordHash !== admin.passwordHash) throw new ApiError(401, "Invalid email or password.");
    const raw = generateSecureToken(32);
    const csrfToken = generateSecureToken(32);
    const expiresAt = new Date(Date.now() + PLATFORM_SESSION_MS);
    await tx.delete(platformSessions).where(lt(platformSessions.expiresAt, new Date()));
    await tx.insert(platformSessions).values({ adminId: admin.id, tokenHash: sha256(raw), csrfToken, expiresAt, ipAddress: ip, userAgent: (request.headers.get("user-agent") || "").slice(0, 255) });
    await tx.update(platformAdmins).set({ lastLoginAt: new Date() }).where(eq(platformAdmins.id, admin.id));
    await platformAudit(tx, { admin, action: "auth.login", ipAddress: ip });
    return { raw, csrfToken, expiresAt, admin: platformPublicAdmin(current) };
  });
}

export function platformCookieResponse(response: NextResponse, raw: string, expiresAt: Date, request: Request) {
  const secure = new URL(request.url).protocol === "https:" || process.env.APP_ORIGIN?.startsWith("https://") || request.headers.get("x-forwarded-proto") === "https" || request.headers.get("host")?.endsWith(".e2b.app") === true;
  response.cookies.set(PLATFORM_COOKIE, raw, { httpOnly: true, secure, sameSite: "lax", path: "/", expires: expiresAt });
  return response;
}

export function clearPlatformCookie(response: NextResponse, request: Request) {
  return platformCookieResponse(response, "", new Date(0), request);
}

export async function platformAudit(store: Database, params: { admin: Pick<typeof platformAdmins.$inferSelect, "id" | "email" | "fullName">; action: string; tenantId?: number | null; tenantName?: string | null; before?: Record<string, unknown> | null; after?: Record<string, unknown> | null; reason?: string | null; ipAddress?: string | null }) {
  await store.insert(platformAuditLogs).values({ adminId: params.admin.id, adminEmail: params.admin.email, adminName: params.admin.fullName, action: params.action, tenantId: params.tenantId ?? null, tenantName: params.tenantName ?? null, before: params.before ?? null, after: params.after ?? null, reason: params.reason ?? null, ipAddress: params.ipAddress ?? null });
}

export function platformPassword(password: string) {
  const error = validatePasswordStrength(password);
  if (error) throw new ApiError(400, error);
  if (password.length < 12) throw new ApiError(400, "Platform passwords must contain at least 12 characters.");
}

export function platformError(error: unknown) { return handleApiError(error); }

export function platformJson(data: unknown, status = 200) {
  return NextResponse.json(data, { status, headers: { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" } });
}

export async function readPlatformJson(request: Request): Promise<unknown> {
  assertPlatformOrigin(request);
  if (request.headers.get("content-type")?.split(";")[0].trim() !== "application/json") throw new ApiError(415, "Expected application/json.");
  const bytes = await readBytes(request, 128 * 1024);
  try { return JSON.parse(bytes.toString("utf8")); } catch { throw new ApiError(400, "Malformed JSON."); }
}

export async function platformCleanup() {
  await db.delete(platformSessions).where(lt(platformSessions.expiresAt, new Date(Date.now() - 24 * 60 * 60_000)));
}
