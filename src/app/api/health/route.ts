import { withRequestScope } from "@/db/tenant-context";
import { ensureDatabaseReady } from "@/db/bootstrap";
import { captureRequestError, currentRequestId } from "@/lib/observability";

export const dynamic = "force-dynamic";

export const GET = withRequestScope(async function GET() {
  try {
    await ensureDatabaseReady();
    return Response.json(
      { ok: true, requestId: currentRequestId() },
      { headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    captureRequestError(error);
    return Response.json(
      { ok: false, requestId: currentRequestId() },
      { status: 503, headers: { "Cache-Control": "no-store" } },
    );
  }
});
