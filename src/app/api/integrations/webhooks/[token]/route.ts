import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { integrationEvents } from "@/db/schema";
import { withRequestScope, withTenantScope } from "@/db/tenant-context";
import { readBytes } from "@/lib/http";
import { checkRateLimit } from "@/lib/rate-limit";
import { sha256 } from "@/lib/security";
import {
  normalizeProvider,
  providerEventId,
  providerTopic,
} from "@/lib/integrations/providers";
import {
  enqueueEvent,
  getIntegration,
  lookupWebhook,
  secretOf,
} from "@/lib/integrations/service";
import {
  IntegrationError,
  signatureMatches,
} from "@/lib/integrations/security";
import { integrationError } from "@/lib/integrations/http";

type Context = { params: Promise<{ token: string }> };
async function rejected(
  tenantId: number,
  integrationId: number,
  key: string,
  code: string,
  topic: string,
) {
  await db
    .insert(integrationEvents)
    .values({
      tenantId,
      integrationId,
      eventKey: `reject:${key}`,
      eventType:
        topic.replace(/[^a-zA-Z0-9_.-]/g, "").slice(0, 80) || "authentication",
      source: "webhook",
      payloadHash: key,
      status: "failed",
      lastErrorCode: code,
      processedAt: new Date(),
    })
    .onConflictDoNothing();
}
export const POST = withRequestScope(async function POST(
  request: Request,
  context: Context,
) {
  try {
    const token = (await context.params).token;
    if (!/^[0-9a-f]{64}$/.test(token))
      return NextResponse.json(
        { error: "Webhook not found." },
        { status: 404 },
      );
    const rate = await checkRateLimit(
      `integration:webhook:${sha256(token)}`,
      60,
      60_000,
    );
    if (!rate.allowed)
      return NextResponse.json(
        { error: "Too many webhook requests." },
        { status: 429, headers: { "Retry-After": String(rate.retryAfterSec) } },
      );
    const route = await lookupWebhook(token);
    if (!route)
      return NextResponse.json(
        { error: "Webhook not found." },
        { status: 404 },
      );
    return await withTenantScope({ tenantId: route.tenantId }, async () => {
      const integration = await getIntegration(
        route.tenantId,
        route.integrationId,
      );
      if (!integration || integration.status !== "active")
        return NextResponse.json(
          { error: "Webhook not found." },
          { status: 404 },
        );
      const raw = await readBytes(request, 256 * 1024);
      const hash = createHash("sha256").update(raw).digest("hex");
      const secret = secretOf(integration);
      if (
        !secret ||
        !signatureMatches(integration.provider, secret, raw, request.headers)
      ) {
        await rejected(
          route.tenantId,
          route.integrationId,
          sha256(`auth:${Math.floor(Date.now() / 60_000)}`),
          "invalid_signature",
          "authentication",
        );
        return NextResponse.json(
          { error: "Invalid webhook signature." },
          { status: 401 },
        );
      }
      if (
        request.headers.get("content-type")?.split(";")[0].trim() !==
        "application/json"
      )
        return NextResponse.json(
          { error: "Expected application/json." },
          { status: 415 },
        );
      let payload: unknown;
      try {
        payload = JSON.parse(raw.toString("utf8"));
      } catch {
        await rejected(
          route.tenantId,
          route.integrationId,
          hash,
          "validation",
          "payload",
        );
        return NextResponse.json({ error: "Malformed JSON." }, { status: 400 });
      }
      const topic = providerTopic(
        integration.provider,
        request.headers,
        payload,
      );
      let entities;
      try {
        entities = normalizeProvider(integration.provider, topic, payload);
      } catch {
        await rejected(
          route.tenantId,
          route.integrationId,
          sha256(`${topic}:${hash}`),
          "validation",
          topic,
        );
        return NextResponse.json(
          { error: "Unsupported or invalid webhook payload." },
          { status: 400 },
        );
      }
      const delivery = providerEventId(integration.provider, request.headers);
      const base = delivery
        ? `webhook:${delivery}`
        : `webhook:${sha256(`${topic}:${hash}`)}`;
      const ids: number[] = [];
      let duplicates = 0;
      for (let i = 0; i < entities.length; i++) {
        const result = await enqueueEvent({
          integration,
          entity: entities[i],
          source: "webhook",
          eventKey: entities.length > 1 ? `${base}:${i}` : base,
          payloadHash: hash,
        });
        if (result.duplicate) duplicates++;
        if (result.row) ids.push(result.row.id);
      }
      return NextResponse.json(
        {
          accepted: entities.length - duplicates,
          duplicate: duplicates,
          eventIds: ids,
        },
        { status: duplicates === entities.length ? 200 : 202 },
      );
    });
  } catch (error) {
    if (error instanceof IntegrationError) return integrationError(error);
    return integrationError(error);
  }
});
