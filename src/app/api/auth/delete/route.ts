import { NextResponse } from "next/server";
import { z } from "zod";
import { withRequestScope } from "@/db/tenant-context";
import {
  ApiError,
  clearSessionCookie,
  handleApiError,
  requireAuth,
} from "@/lib/auth";
import { readJson } from "@/lib/http";
import { deleteAccount } from "@/lib/privacy-lifecycle";
import { checkRateLimit } from "@/lib/rate-limit";

const deleteSchema = z
  .object({
    currentPassword: z.string().min(1).max(128),
    confirmationEmail: z.string().email().max(150),
  })
  .strict();

export const POST = withRequestScope(async function POST(request: Request) {
  try {
    const ctx = await requireAuth(request);
    if (
      !(await checkRateLimit(`privacy-delete:${ctx.user.id}`, 5, 3_600_000))
        .allowed
    )
      throw new ApiError(429, "Too many account closure attempts.");
    const body = deleteSchema.parse(await readJson(request));
    const result = await deleteAccount({
      ctx,
      currentPassword: body.currentPassword,
      confirmationEmail: body.confirmationEmail,
    });
    const response = NextResponse.json(result, {
      headers: { "Cache-Control": "no-store" },
    });
    clearSessionCookie(response, request);
    return response;
  } catch (error) {
    return handleApiError(error);
  }
});
