import { withRequestScope } from "@/db/tenant-context";
import { db } from "@/db";
import { recordAuditLog } from "@/lib/audit";
import { ApiError, handleApiError, requireAuth } from "@/lib/auth";
import { readJson } from "@/lib/http";
import { createPrivacyExportResponse } from "@/lib/privacy-export";
import { verifyIdentityPassword } from "@/lib/privacy-lifecycle";
import { checkRateLimit } from "@/lib/rate-limit";
import { z } from "zod";

const exportSchema = z
  .object({ currentPassword: z.string().min(1).max(128) })
  .strict();

export const POST = withRequestScope(async function POST(request: Request) {
  try {
    const ctx = await requireAuth(request);
    if (
      !(
        await checkRateLimit(
          `privacy-export-user:${ctx.user.id}`,
          10,
          3_600_000,
        )
      ).allowed
    )
      throw new ApiError(429, "Account export rate limit reached.");
    const body = exportSchema.parse(await readJson(request));
    await db.transaction((tx) =>
      verifyIdentityPassword(tx, ctx.user.id, body.currentPassword),
    );
    return await createPrivacyExportResponse({
      scope: "account",
      ctx,
      controls: {
        onComplete: async () => {
          await recordAuditLog({
            tenantId: ctx.tenantId,
            userId: ctx.user.id,
            actorName: ctx.user.fullName,
            action: "privacy.account_exported",
            module: "privacy",
            entityType: "user",
            entityId: ctx.user.id,
            summary: "",
            ipAddress: ctx.ipAddress,
          });
        },
      },
    });
  } catch (error) {
    return handleApiError(error);
  }
});
