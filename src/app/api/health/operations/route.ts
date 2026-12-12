import { withRequestScope } from "@/db/tenant-context";
import {
  getOperationalHealth,
  isOperationsHealthAuthorized,
  isOperationsHealthConfigured,
} from "@/lib/operations-health";

export const dynamic = "force-dynamic";

export const GET = withRequestScope(async function GET(request: Request) {
  if (!isOperationsHealthConfigured())
    return Response.json(
      { error: "Not found." },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  if (!isOperationsHealthAuthorized(request))
    return Response.json(
      { error: "Unauthorized." },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  const snapshot = await getOperationalHealth({ http: true });
  return Response.json(snapshot, {
    status: snapshot.ok ? 200 : 503,
    headers: { "Cache-Control": "no-store" },
  });
});
