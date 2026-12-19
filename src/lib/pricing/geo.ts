import { normalizeCountry } from "./config";

/**
 * Server-side country detection from trusted hosting/CDN headers.
 * Order matters: hosting-injected headers first, then common proxy headers.
 * Never trusts browser-supplied signals (language/timezone) and never blocks
 * a request when detection fails — the caller falls back to USD.
 */
const COUNTRY_HEADERS = [
  "x-vercel-ip-country", // Vercel edge
  "cf-ipcountry", // Cloudflare
  "x-country-code", // Common proxies (Fly, Render, Fastly)
  "x-geoip-country",
  "x-appengine-country",
  "cloudfront-viewer-country", // AWS CloudFront
  "x-azure-client-ip-country",
];

export function detectCountry(request: Request): string | null {
  for (const name of COUNTRY_HEADERS) {
    const raw = request.headers.get(name);
    const code = normalizeCountry(raw);
    if (code) return code;
  }
  return null;
}
