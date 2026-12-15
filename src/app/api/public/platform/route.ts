import { withRequestScope } from "@/db/tenant-context";
import { publicPlatformSettings } from "@/lib/platform-settings";
import { handleApiError } from "@/lib/auth";

export const dynamic = "force-dynamic";
export const GET = withRequestScope(async function GET() {
  try { return Response.json(await publicPlatformSettings(), { headers: { "Cache-Control": "no-store" } }); }
  catch (error) { return handleApiError(error); }
});
