import { NextResponse } from "next/server";
import { z } from "zod";
import { and, desc, eq, inArray } from "drizzle-orm";
import { db } from "@/db";
import { integrationEvents, integrationRuns, integrations } from "@/db/schema";
import { withRequestScope } from "@/db/tenant-context";
import { ApiError, requireAuth } from "@/lib/auth";
import { readJson } from "@/lib/http";
import { recordAuditLog } from "@/lib/audit";
import {
  decryptSecret,
  encryptSecret,
  generateSecureToken,
  sha256,
} from "@/lib/security";
import {
  credentialsSchema,
  integrationConfigSchema,
  integrationConfigPatchSchema,
} from "@/lib/integrations/model";
import {
  eventCounts,
  getIntegration,
  publicIntegration,
} from "@/lib/integrations/service";
import { IntegrationError, validateBaseUrl } from "@/lib/integrations/security";
import { integrationError, originFor } from "@/lib/integrations/http";

type Context = { params: Promise<{ id: string }> };
const patchSchema = z
  .object({
    action: z
      .enum(["update", "disconnect", "reconnect", "rotate_secret"])
      .default("update"),
    name: z.string().trim().min(2).max(100).optional(),
    baseUrl: z.string().trim().max(2048).optional(),
    credentials: credentialsSchema.optional(),
    webhookSecret: z.string().trim().min(16).max(512).optional(),
    config: integrationConfigPatchSchema.optional(),
    syncIntervalMinutes: z.number().int().min(0).max(1440).optional(),
  })
  .strict();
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
    const row = await getIntegration(ctx.tenantId, id);
    if (!row) throw new ApiError(404, "Integration not found.");
    const runs = await db
      .select({
        id: integrationRuns.id,
        source: integrationRuns.source,
        status: integrationRuns.status,
        attempts: integrationRuns.attempts,
        lastErrorCode: integrationRuns.lastErrorCode,
        startedAt: integrationRuns.startedAt,
        finishedAt: integrationRuns.finishedAt,
        createdAt: integrationRuns.createdAt,
      })
      .from(integrationRuns)
      .where(
        and(
          eq(integrationRuns.tenantId, ctx.tenantId),
          eq(integrationRuns.integrationId, id),
        ),
      )
      .orderBy(desc(integrationRuns.createdAt))
      .limit(10);
    return NextResponse.json({
      integration: publicIntegration(row, originFor(request)),
      runs,
      counts: await eventCounts(ctx.tenantId, id),
    });
  } catch (error) {
    return integrationError(error);
  }
});

export const PATCH = withRequestScope(async function PATCH(
  request: Request,
  context: Context,
) {
  try {
    const ctx = await requireAuth(request, "integrations:manage");
    const id = idOf((await context.params).id);
    const body = patchSchema.parse(await readJson(request));
    const result = await db.transaction(async (tx) => {
      const [row] = await tx
        .select()
        .from(integrations)
        .where(
          and(eq(integrations.id, id), eq(integrations.tenantId, ctx.tenantId)),
        )
        .for("update");
      if (!row) throw new ApiError(404, "Integration not found.");
      if (body.baseUrl) validateBaseUrl(row.provider, body.baseUrl);
      if (body.credentials?.tokenUrl)
        validateBaseUrl("custom", body.credentials.tokenUrl);
      const updates: Partial<typeof integrations.$inferInsert> = {
        updatedAt: new Date(),
      };
      let generatedSecret: string | null = null;
      if (body.action === "disconnect") {
        if (row.status === "disconnected")
          return { row, generatedSecret: null };
        Object.assign(updates, {
          status: "disconnected",
          webhookTokenHash: null,
          webhookTokenCiphertext: null,
          webhookSecretCiphertext: null,
          credentialsCiphertext: null,
          credentialExpiresAt: null,
          nextSyncAt: null,
          lastErrorCode: null,
        });
        await tx
          .update(integrationRuns)
          .set({
            status: "cancelled",
            finishedAt: new Date(),
            lastErrorCode: "disconnected",
            leaseToken: null,
            leaseExpiresAt: null,
          })
          .where(
            and(
              eq(integrationRuns.tenantId, ctx.tenantId),
              eq(integrationRuns.integrationId, id),
              inArray(integrationRuns.status, ["queued", "running"]),
            ),
          );
        await tx
          .update(integrationEvents)
          .set({
            status: "skipped",
            payloadCiphertext: null,
            lastErrorCode: "disconnected",
            processedAt: new Date(),
            leaseToken: null,
            leaseExpiresAt: null,
          })
          .where(
            and(
              eq(integrationEvents.tenantId, ctx.tenantId),
              eq(integrationEvents.integrationId, id),
              inArray(integrationEvents.status, ["queued", "processing"]),
            ),
          );
      } else if (body.action === "reconnect") {
        if (row.status === "active")
          throw new ApiError(409, "Integration is already active.");
        if (row.mode === "api") {
          const available =
            body.credentials ||
            (row.credentialsCiphertext
              ? JSON.parse(decryptSecret(row.credentialsCiphertext) || "{}")
              : {});
          if (
            row.provider === "woocommerce"
              ? !available.consumerKey || !available.consumerSecret
              : !available.accessToken
          )
            throw new IntegrationError("credentials_missing");
        }
        if (
          row.mode === "webhook" &&
          row.provider === "shopify" &&
          !body.webhookSecret
        )
          throw new ApiError(400, "Enter the Shopify webhook signing secret.");
        if (
          row.mode === "webhook" &&
          row.provider === "woocommerce" &&
          !body.webhookSecret
        )
          throw new ApiError(
            400,
            "Enter the WooCommerce webhook signing secret.",
          );
        const token = generateSecureToken(32);
        generatedSecret =
          row.provider === "custom" && row.mode !== "csv" && !body.webhookSecret
            ? generateSecureToken(32)
            : null;
        Object.assign(updates, {
          status: "active",
          lastErrorCode: null,
          webhookTokenHash: row.mode === "csv" ? null : sha256(token),
          webhookTokenCiphertext:
            row.mode === "csv" ? null : encryptSecret(token),
          webhookSecretCiphertext: body.webhookSecret
            ? encryptSecret(body.webhookSecret)
            : generatedSecret
              ? encryptSecret(generatedSecret)
              : null,
          nextSyncAt:
            row.mode === "api" && row.syncIntervalMinutes > 0
              ? new Date()
              : null,
        });
        if (body.baseUrl)
          updates.baseUrl = validateBaseUrl(row.provider, body.baseUrl);
        if (body.credentials)
          Object.assign(updates, {
            credentialsCiphertext: encryptSecret(
              JSON.stringify(body.credentials),
            ),
            credentialExpiresAt: body.credentials.expiresAt
              ? new Date(body.credentials.expiresAt)
              : null,
          });
      } else if (body.action === "rotate_secret") {
        if (row.mode === "csv")
          throw new ApiError(
            400,
            "CSV integrations do not use webhook secrets.",
          );
        if (row.status !== "active") throw new IntegrationError("disconnected");
        if (
          (row.provider === "shopify" || row.provider === "woocommerce") &&
          !body.webhookSecret
        )
          throw new ApiError(
            400,
            "Enter the provider webhook secret; it cannot be generated here.",
          );
        generatedSecret = body.webhookSecret ? null : generateSecureToken(32);
        updates.webhookSecretCiphertext = encryptSecret(
          body.webhookSecret ?? generatedSecret!,
        );
      } else {
        if (row.status !== "active") throw new IntegrationError("disconnected");
        if (body.name) updates.name = body.name;
        if (body.baseUrl)
          updates.baseUrl = validateBaseUrl(row.provider, body.baseUrl);
        if (body.credentials) {
          let previous = {};
          if (row.credentialsCiphertext) {
            try {
              previous = JSON.parse(
                decryptSecret(row.credentialsCiphertext) || "{}",
              );
            } catch {
              previous = {};
            }
          }
          const merged = credentialsSchema.parse({
            ...previous,
            ...body.credentials,
          });
          updates.credentialsCiphertext = encryptSecret(JSON.stringify(merged));
          updates.credentialExpiresAt = merged.expiresAt
            ? new Date(merged.expiresAt)
            : null;
          updates.lastErrorCode = null;
        }
        if (body.webhookSecret)
          updates.webhookSecretCiphertext = encryptSecret(body.webhookSecret);
        if (body.config) {
          const merged = integrationConfigSchema.parse({
            ...row.config,
            ...body.config,
          });
          if (
            merged.resources.includes("stock") &&
            row.provider === "shopify" &&
            !merged.locationId
          )
            throw new ApiError(
              400,
              "Shopify stock sync requires a locationId.",
            );
          if (
            merged.resources.includes("stock") &&
            row.provider === "woocommerce"
          )
            throw new ApiError(400, "WooCommerce stock is read from products.");
          updates.config = merged;
        }
        if (body.syncIntervalMinutes !== undefined) {
          if (row.mode !== "api" && body.syncIntervalMinutes > 0)
            throw new ApiError(400, "Scheduled sync requires API mode.");
          updates.syncIntervalMinutes = body.syncIntervalMinutes;
          updates.nextSyncAt =
            body.syncIntervalMinutes > 0
              ? new Date(Date.now() + body.syncIntervalMinutes * 60_000)
              : null;
        }
      }
      const [updated] = await tx
        .update(integrations)
        .set(updates)
        .where(
          and(eq(integrations.id, id), eq(integrations.tenantId, ctx.tenantId)),
        )
        .returning();
      await recordAuditLog(
        {
          tenantId: ctx.tenantId,
          userId: ctx.user.id,
          actorName: ctx.user.fullName,
          action: `integration.${body.action}`,
          module: "integrations",
          entityType: "integration",
          entityId: id,
          summary: `Integration ${body.action}`,
        },
        tx,
      );
      return { row: updated, generatedSecret };
    });
    return NextResponse.json({
      integration: publicIntegration(result.row, originFor(request)),
      webhookSecret: result.generatedSecret,
    });
  } catch (error) {
    return integrationError(error);
  }
});
