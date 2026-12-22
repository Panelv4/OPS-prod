import { NextResponse } from "next/server";
import { withRequestScope } from "@/db/tenant-context";
import { ApiError, requireAuth } from "@/lib/auth";
import { queueSync } from "@/lib/integrations/service";
import { integrationError } from "@/lib/integrations/http";

type Context = { params: Promise<{ id: string }> };
export const POST = withRequestScope(async function POST(
  request: Request,
  context: Context,
) {
  try {
    const ctx = await requireAuth(request, "integrations:manage");
    const id = Number((await context.params).id);
    if (!Number.isInteger(id) || id <= 0)
      throw new ApiError(400, "Invalid integration ID.");
    const result = await queueSync(ctx.tenantId, id);
    return NextResponse.json(
      {
        run: {
          id: result.row.id,
          status: result.row.status,
          source: result.row.source,
        },
        existing: result.existing,
      },
      { status: 202 },
    );
  } catch (error) {
    return integrationError(error);
  }
});
