import { NextResponse } from "next/server";
import { z } from "zod";
import { and, desc, eq, lt } from "drizzle-orm";
import { db } from "@/db";
import { integrationEvents } from "@/db/schema";
import { withRequestScope } from "@/db/tenant-context";
import { ApiError, requireAuth } from "@/lib/auth";
import { readJson } from "@/lib/http";
import {
  eventCounts,
  getIntegration,
  retryIntegrationEvent,
} from "@/lib/integrations/service";
import { integrationError } from "@/lib/integrations/http";

type Context = { params: Promise<{ id: string }> };
function idOf(value: string) {
  const id = Number(value);
  if (!Number.isInteger(id) || id <= 0)
    throw new ApiError(400, "Invalid integration ID.");
  return id;
}
export const GET = withRequestScope(async function GET(
  request: Request,
  context: Context,
) {
  try {
    const ctx = await requireAuth(request, "integrations:view");
    const id = idOf((await context.params).id);
    if (!(await getIntegration(ctx.tenantId, id)))
      throw new ApiError(404, "Integration not found.");
    const url = new URL(request.url);
    const integer = (
      name: string,
      fallback: number,
      min: number,
      max: number,
    ) => {
      const raw = url.searchParams.get(name);
      if (raw === null) return fallback;
      if (!/^\d+$/.test(raw)) throw new ApiError(400, `Invalid ${name}.`);
      const value = Number(raw);
      if (!Number.isSafeInteger(value) || value < min || value > max)
        throw new ApiError(400, `Invalid ${name}.`);
      return value;
    };
    const limit = integer("limit", 25, 1, 100);
    const cursor = integer("cursor", 0, 0, Number.MAX_SAFE_INTEGER);
    const status = url.searchParams.get("status");
    if (
      status &&
      !["queued", "processing", "processed", "skipped", "failed"].includes(
        status,
      )
    )
      throw new ApiError(400, "Invalid status.");
    const runId = integer("runId", 0, 0, Number.MAX_SAFE_INTEGER);
    const rows = await db
      .select({
        id: integrationEvents.id,
        eventType: integrationEvents.eventType,
        source: integrationEvents.source,
        rowNumber: integrationEvents.rowNumber,
        status: integrationEvents.status,
        attempts: integrationEvents.attempts,
        lastErrorCode: integrationEvents.lastErrorCode,
        processedAt: integrationEvents.processedAt,
        createdAt: integrationEvents.createdAt,
        runId: integrationEvents.runId,
      })
      .from(integrationEvents)
      .where(
        and(
          eq(integrationEvents.tenantId, ctx.tenantId),
          eq(integrationEvents.integrationId, id),
          cursor > 0 ? lt(integrationEvents.id, cursor) : undefined,
          status ? eq(integrationEvents.status, status) : undefined,
          runId > 0 ? eq(integrationEvents.runId, runId) : undefined,
        ),
      )
      .orderBy(desc(integrationEvents.id))
      .limit(limit);
    return NextResponse.json({
      events: rows,
      nextCursor: rows.length === limit ? rows.at(-1)?.id : null,
      counts: await eventCounts(
        ctx.tenantId,
        id,
        runId > 0 ? runId : undefined,
      ),
    });
  } catch (error) {
    return integrationError(error);
  }
});
export const POST = withRequestScope(async function POST(
  request: Request,
  context: Context,
) {
  try {
    const ctx = await requireAuth(request, "integrations:manage");
    const id = idOf((await context.params).id);
    const body = z
      .object({
        action: z.literal("retry"),
        eventId: z.number().int().positive(),
      })
      .strict()
      .parse(await readJson(request));
    if (!(await getIntegration(ctx.tenantId, id)))
      throw new ApiError(404, "Integration not found.");
    const row = await retryIntegrationEvent(ctx.tenantId, id, body.eventId);
    if (!row) throw new ApiError(404, "Event not found.");
    return NextResponse.json(
      { event: { id: row.id, status: row.status } },
      { status: 202 },
    );
  } catch (error) {
    return integrationError(error);
  }
});
