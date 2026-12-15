import { NextResponse } from "next/server";
import { z } from "zod";
import { desc, eq } from "drizzle-orm";
import { db } from "@/db";
import { integrations } from "@/db/schema";
import { withRequestScope } from "@/db/tenant-context";
import { ApiError, requireAuth } from "@/lib/auth";
import { readJson } from "@/lib/http";
import {
  credentialsSchema,
  integrationConfigSchema,
} from "@/lib/integrations/model";
import {
  createIntegration,
  publicIntegration,
} from "@/lib/integrations/service";
import { IntegrationError, validateBaseUrl } from "@/lib/integrations/security";
import { integrationError, originFor } from "@/lib/integrations/http";

const createSchema = z
  .object({
    provider: z.enum(["custom", "shopify", "woocommerce", "csv"]),
    name: z.string().trim().min(2).max(100),
    mode: z.enum(["webhook", "api", "csv"]),
    baseUrl: z.string().trim().max(2048).optional(),
    credentials: credentialsSchema.optional(),
    webhookSecret: z.string().trim().min(16).max(512).optional(),
    config: integrationConfigSchema.optional(),
    syncIntervalMinutes: z.number().int().min(0).max(1440).optional(),
  })
  .strict();

export const GET = withRequestScope(async function GET(request: Request) {
  try {
    const ctx = await requireAuth(request, "integrations:view");
    const rows = await db
      .select()
      .from(integrations)
      .where(eq(integrations.tenantId, ctx.tenantId))
      .orderBy(desc(integrations.createdAt));
    return NextResponse.json({
      integrations: rows.map((r) => publicIntegration(r, originFor(request))),
    });
  } catch (error) {
    return integrationError(error);
  }
});

export const POST = withRequestScope(async function POST(request: Request) {
  try {
    const ctx = await requireAuth(request, "integrations:manage");
    const body = createSchema.parse(await readJson(request));
    if ((body.provider === "csv") !== (body.mode === "csv"))
      throw new ApiError(
        400,
        "CSV provider must use CSV mode; other providers use webhook or API mode.",
      );
    if (body.mode === "api") {
      if (!body.baseUrl)
        throw new ApiError(
          400,
          "API integrations require a public HTTPS base URL.",
        );
      validateBaseUrl(body.provider, body.baseUrl);
      if (
        body.provider === "woocommerce"
          ? !body.credentials?.consumerKey || !body.credentials?.consumerSecret
          : !body.credentials?.accessToken
      )
        throw new IntegrationError("credentials_missing");
    }
    if (
      body.mode === "webhook" &&
      (body.provider === "shopify" || body.provider === "woocommerce") &&
      !body.webhookSecret
    )
      throw new ApiError(400, "Enter the provider webhook signing secret.");
    if (
      body.config?.resources.includes("stock") &&
      body.provider === "shopify" &&
      !body.config.locationId
    )
      throw new ApiError(400, "Shopify stock sync requires a locationId.");
    if (
      body.config?.resources.includes("stock") &&
      body.provider === "woocommerce"
    )
      throw new ApiError(
        400,
        "WooCommerce stock is read from products; remove the stock resource.",
      );
    if (body.baseUrl) validateBaseUrl(body.provider, body.baseUrl);
    if (body.credentials?.tokenUrl)
      validateBaseUrl("custom", body.credentials.tokenUrl);
    const result = await createIntegration({
      tenantId: ctx.tenantId,
      userId: ctx.user.id,
      provider: body.provider,
      name: body.name,
      mode: body.mode,
      baseUrl: body.baseUrl,
      credentials: body.credentials,
      webhookSecret: body.webhookSecret,
      config: body.config,
      syncIntervalMinutes:
        body.syncIntervalMinutes ?? (body.mode === "api" ? 15 : 0),
    });
    return NextResponse.json(
      {
        integration: publicIntegration(result.row, originFor(request)),
        webhookSecret: result.webhookSecret,
      },
      { status: 201 },
    );
  } catch (error) {
    return integrationError(error);
  }
});
