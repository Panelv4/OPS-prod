import { NextResponse } from "next/server";
import { sql } from "drizzle-orm";
import { db } from "@/db";
import { withRequestScope } from "@/db/tenant-context";
import { integrationError } from "@/lib/integrations/http";
import {
  integrationCronAuthorized,
  integrationCronConfigured,
} from "@/lib/integrations/security";
import { runIntegrationWorker } from "@/lib/integrations/service";

export const dynamic = "force-dynamic";

/** Optional serverless trigger; the dedicated worker remains the primary scheduler. */
export const GET = withRequestScope(async function GET(request: Request) {
  const headers = { "Cache-Control": "no-store" };
  if (!integrationCronConfigured())
    return NextResponse.json({ error: "Not found." }, { status: 404, headers });
  if (!integrationCronAuthorized(request))
    return NextResponse.json(
      { error: "Unauthorized." },
      { status: 401, headers },
    );
  try {
    await db.execute(sql`select public.opspilot_cleanup_integration_events()`);
    const processed = await runIntegrationWorker(5, { tenantLimit: 5 });
    return NextResponse.json({ processed }, { headers });
  } catch (error) {
    return integrationError(error);
  }
});
