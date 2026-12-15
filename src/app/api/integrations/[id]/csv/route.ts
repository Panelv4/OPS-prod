import { NextResponse } from "next/server";
import { z } from "zod";
import { and, eq } from "drizzle-orm";
import { db } from "@/db";
import { integrationEvents, integrationRuns } from "@/db/schema";
import { withRequestScope } from "@/db/tenant-context";
import { ApiError, requireAuth } from "@/lib/auth";
import { readJson } from "@/lib/http";
import { sha256 } from "@/lib/security";
import {
  autoMapping,
  CSV_FIELDS,
  csvHeaders,
  previewCsv,
} from "@/lib/integrations/csv";
import { entityId } from "@/lib/integrations/model";
import {
  enqueueEvent,
  eventCounts,
  getIntegration,
  processIntegrationEvent,
  reconcileCsvRuns,
} from "@/lib/integrations/service";
import { integrationError } from "@/lib/integrations/http";

type Context = { params: Promise<{ id: string }> };
const schema = z
  .object({
    csv: z
      .string()
      .min(1)
      .max(64 * 1024),
    entity: z.enum(["orders", "products", "customers", "stock"]),
    mapping: z.record(z.string(), z.string()).optional(),
    confirm: z.boolean().default(false),
  })
  .strict();
export const POST = withRequestScope(async function POST(
  request: Request,
  context: Context,
) {
  try {
    const ctx = await requireAuth(request, "integrations:manage");
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0)
      throw new ApiError(400, "Invalid integration ID.");
    const integration = await getIntegration(ctx.tenantId, id);
    if (!integration) throw new ApiError(404, "Integration not found.");
    if (integration.mode !== "csv" || integration.status !== "active")
      throw new ApiError(409, "CSV import requires an active CSV integration.");
    const body = schema.parse(await readJson(request, 256 * 1024));
    const headers = csvHeaders(body.csv);
    const mapping = body.mapping ?? autoMapping(body.entity, headers);
    const preview = previewCsv(body.csv, body.entity, mapping);
    if (!body.confirm)
      return NextResponse.json({
        fields: CSV_FIELDS[body.entity],
        mapping,
        headers: preview.headers,
        rows: preview.rows.slice(0, 10),
        errors: preview.errors,
        invalidRows: preview.invalidRows,
        validCount: preview.validCount,
        invalidCount: preview.invalidCount,
        total: preview.total,
      });
    const batch = sha256(
      `${body.entity}:${JSON.stringify(mapping)}:${body.csv}`,
    );
    const [run] = await db
      .insert(integrationRuns)
      .values({
        tenantId: ctx.tenantId,
        integrationId: id,
        source: "csv",
        status: "running",
        startedAt: new Date(),
      })
      .returning();
    let duplicates = 0;
    const inserted: number[] = [];
    for (const row of preview.rows) {
      const key = `csv:${batch}:${sha256(entityId(row.entity))}:${sha256(JSON.stringify(row.entity))}`;
      const result = await enqueueEvent({
        integration,
        entity: row.entity,
        source: "csv",
        eventKey: key,
        runId: run.id,
        rowNumber: row.row,
      });
      if (result.duplicate) duplicates++;
      else if (result.row) inserted.push(result.row.id);
    }
    for (const row of preview.invalidRows) {
      const key = `csv:${batch}:invalid:${row}`;
      const [created] = await db
        .insert(integrationEvents)
        .values({
          tenantId: ctx.tenantId,
          integrationId: id,
          runId: run.id,
          eventKey: key,
          eventType: body.entity,
          source: "csv",
          rowNumber: row,
          payloadHash: sha256(`${batch}:${row}`),
          status: "failed",
          lastErrorCode: "validation",
          processedAt: new Date(),
        })
        .onConflictDoNothing()
        .returning({ id: integrationEvents.id });
      if (!created) duplicates++;
    }
    for (const eventId of inserted.slice(0, 50))
      await processIntegrationEvent(ctx.tenantId, eventId);
    await reconcileCsvRuns(ctx.tenantId);
    const counts = await eventCounts(ctx.tenantId, id, run.id);
    counts.skipped += duplicates;
    counts.total += duplicates;
    return NextResponse.json(
      {
        runId: run.id,
        counts,
        successful: counts.successful,
        skipped: counts.skipped,
        failed: counts.failed,
        queued: counts.queued,
        errors: preview.errors,
      },
      { status: 202 },
    );
  } catch (error) {
    return integrationError(error);
  }
});
