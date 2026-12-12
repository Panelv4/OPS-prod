import { and, eq, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db, type Database } from "@/db";
import { idempotencyKeys } from "@/db/schema";
import { ApiError, type AuthContext } from "@/lib/auth";
import { sha256 } from "@/lib/security";

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/;
const RECEIPT_TTL_MS = 7 * 86_400_000;

function canonical(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`);
  return `{${entries.join(",")}}`;
}

export function financialRequestHash(
  request: Request,
  operation: string,
  payload: unknown,
): string {
  return sha256(
    `${request.method}:${new URL(request.url).pathname}:${operation}:${canonical(payload)}`,
  );
}

/**
 * Claim, execute and record a financial mutation atomically. Concurrent claims
 * block on (tenant_id,key) until the winner commits, then replay its response.
 * A failed transaction rolls back both its business effects and reservation.
 */
export async function withFinancialIdempotency(
  ctx: AuthContext,
  request: Request,
  operation: string,
  payload: unknown,
  work: (tx: Database) => Promise<NextResponse>,
): Promise<NextResponse> {
  const key = request.headers.get("Idempotency-Key")?.trim() || "";
  if (!KEY_PATTERN.test(key))
    throw new ApiError(
      400,
      "A unique Idempotency-Key header (8–128 letters, digits, . _ : -) is required for financial mutations.",
    );
  const requestHash = financialRequestHash(request, operation, payload);

  return db.transaction(async (tx) => {
    // List only reservation columns: runtime deliberately has no INSERT grant
    // on response/completion fields (Drizzle's all-column DEFAULT insert would
    // otherwise require those broader privileges).
    const claimed = await tx.execute(
      sql`insert into idempotency_keys
        (tenant_id, key, operation, request_hash, created_by_user_id, expires_at)
        values (${ctx.tenantId}, ${key}, ${operation}, ${requestHash}, ${ctx.user.id}, ${new Date(Date.now() + RECEIPT_TTL_MS)})
        on conflict (tenant_id, key) do nothing
        returning id`,
    );
    const claim = claimed.rows[0] as { id: number } | undefined;

    if (!claim) {
      const [existing] = await tx
        .select()
        .from(idempotencyKeys)
        .where(
          and(
            eq(idempotencyKeys.tenantId, ctx.tenantId),
            eq(idempotencyKeys.key, key),
          ),
        )
        .limit(1);
      if (
        !existing ||
        existing.operation !== operation ||
        existing.requestHash !== requestHash
      )
        throw new ApiError(
          409,
          "This Idempotency-Key was already used for a different request.",
        );
      if (!existing.responseStatus || !existing.responseBody)
        throw new ApiError(
          409,
          "The original financial request is still being processed; retry with the same key.",
        );
      return NextResponse.json(existing.responseBody, {
        status: existing.responseStatus,
        headers: { "Idempotency-Key": key, "Idempotency-Replayed": "true" },
      });
    }

    const response = await work(tx);
    const body = (await response.clone().json()) as unknown;
    if (!body || typeof body !== "object" || Array.isArray(body))
      throw new Error("Financial idempotency requires a JSON object response");
    await tx
      .update(idempotencyKeys)
      .set({
        responseStatus: response.status,
        responseBody: body as Record<string, unknown>,
        completedAt: new Date(),
      })
      .where(
        and(
          eq(idempotencyKeys.tenantId, ctx.tenantId),
          eq(idempotencyKeys.key, key),
        ),
      );
    response.headers.set("Idempotency-Key", key);
    return response;
  });
}
