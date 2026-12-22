import { withRequestScope } from "@/db/tenant-context";
import { handleApiError } from "@/lib/auth";
import { getPlatformCatalog, getPlatformSettings } from "@/lib/platform-settings";
import { db } from "@/db";
import { pricingOverrides } from "@/db/schema";
import { detectCountry } from "@/lib/pricing/geo";
import { loadExchangeRates } from "@/lib/pricing/exchange-rates";
import { buildLocalizedPricing } from "@/lib/pricing/resolve";

export const dynamic = "force-dynamic";

/**
 * Localized pricing for the visitor's country, resolved entirely server-side.
 * Country comes from trusted hosting headers (never from the query string),
 * exchange rates never come from the browser, and responses are private-cached
 * per user so no cross-country leakage is possible through shared caches.
 */
export const GET = withRequestScope(async function GET(request: Request) {
  try {
    const country = detectCountry(request);
    const [catalog, settings, overrides, rates] = await Promise.all([
      getPlatformCatalog(),
      getPlatformSettings(),
      db.select().from(pricingOverrides),
      loadExchangeRates(),
    ]);
    const pricing = buildLocalizedPricing(catalog, {
      country,
      overrides,
      rates,
      roundingRules: settings.roundingRules,
      pricingVersion: settings.pricingVersion,
    });
    return Response.json(pricing, {
      headers: {
        "Cache-Control": "private, max-age=60, must-revalidate",
        Vary: "x-vercel-ip-country, cf-ipcountry, x-country-code",
      },
    });
  } catch (error) {
    return handleApiError(error);
  }
});
