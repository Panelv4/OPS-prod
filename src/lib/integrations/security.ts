import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns/promises";
import https from "node:https";
import type { IntegrationProvider } from "@/db/schema";
import type { IntegrationCredentials } from "./model";
import { SHOPIFY_VERSION, type Resource } from "./providers";

export class IntegrationError extends Error {
  constructor(
    public code: string,
    public retryable = false,
    public retryAfterSeconds?: number,
  ) {
    super(code);
  }
}

export function integrationCronConfigured(
  expected = process.env.CRON_SECRET || "",
) {
  return expected.length >= 32 && expected.length <= 256;
}

export function integrationCronAuthorized(
  request: Request,
  expected = process.env.CRON_SECRET || "",
) {
  if (!integrationCronConfigured(expected)) return false;
  const match = /^Bearer ([^\s]+)$/.exec(
    request.headers.get("authorization") || "",
  );
  if (!match || match[1].length > 256) return false;
  return timingSafeEqual(
    createHash("sha256").update(expected).digest(),
    createHash("sha256").update(match[1]).digest(),
  );
}

export function signatureMatches(
  provider: IntegrationProvider,
  secret: string,
  raw: Buffer,
  headers: Headers,
): boolean {
  const header =
    provider === "shopify"
      ? headers.get("x-shopify-hmac-sha256")
      : provider === "woocommerce"
        ? headers.get("x-wc-webhook-signature")
        : headers.get("x-opspilot-signature");
  if (!header || header.length > 256 || !secret) return false;
  const expected = createHmac("sha256", secret).update(raw).digest();
  if (provider === "custom") {
    const hex = header.replace(/^sha256=/i, "");
    if (!/^[0-9a-f]{64}$/i.test(hex)) return false;
    return timingSafeEqual(expected, Buffer.from(hex, "hex"));
  }
  if (!/^[A-Za-z0-9+/]{43}=$/.test(header)) return false;
  const supplied = Buffer.from(header, "base64");
  return (
    supplied.length === expected.length && timingSafeEqual(expected, supplied)
  );
}

export function validateBaseUrl(
  provider: IntegrationProvider,
  value: string,
): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new IntegrationError("invalid_url");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.port && url.port !== "443")
  )
    throw new IntegrationError("invalid_url");
  const hostname = url.hostname.toLowerCase().replace(/\.$/, "");
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal") ||
    isIP(hostname) ||
    !hostname.includes(".")
  )
    throw new IntegrationError("invalid_url");
  if (
    provider === "shopify" &&
    (!/^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(hostname) ||
      (url.pathname !== "/" && url.pathname !== ""))
  )
    throw new IntegrationError("invalid_url");
  if (url.pathname.split("/").some((part) => part === ".." || part === "."))
    throw new IntegrationError("invalid_url");
  const pathname =
    provider === "woocommerce"
      ? url.pathname.replace(/\/wp-json\/wc\/v3\/?$/i, "")
      : url.pathname;
  return `${url.origin}${pathname.replace(/\/$/, "")}`;
}

function ipv4Private(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || b === 0)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51) ||
    (a === 203 && b === 0)
  );
}
function ipv6Private(ip: string): boolean {
  const lower = ip.toLowerCase();
  if (lower.startsWith("::ffff:")) {
    const mapped = lower.slice(7);
    if (mapped.includes(".")) return ipv4Private(mapped);
    const tail = mapped.split(":");
    if (tail.length >= 2)
      return ipv4Private(
        `${parseInt(tail[tail.length - 2].slice(0, 2), 16)}.${parseInt(tail[tail.length - 2].slice(2, 4), 16)}.${parseInt(tail[tail.length - 1].slice(0, 2), 16)}.${parseInt(tail[tail.length - 1].slice(2, 4), 16)}`,
      );
    return true;
  }
  if (
    lower === "::" ||
    lower === "::1" ||
    lower.startsWith("fc") ||
    lower.startsWith("fd") ||
    lower.startsWith("fe8") ||
    lower.startsWith("fe9") ||
    lower.startsWith("fea") ||
    lower.startsWith("feb") ||
    lower.startsWith("ff")
  )
    return true;
  const first = parseInt(lower.split(":")[0], 16);
  return !(first >= 0x2000 && first <= 0x3fff);
}
export function isPrivateAddress(address: string): boolean {
  const version = isIP(address);
  return version === 4
    ? ipv4Private(address)
    : version === 6
      ? ipv6Private(address)
      : true;
}
export type Lookup = (hostname: string) => Promise<string[]>;
const defaultLookup: Lookup = async (hostname) =>
  (await dnsLookup(hostname, { all: true, verbatim: true })).map(
    (v) => v.address,
  );
export async function validatePublicOrigin(
  value: string,
  lookup: Lookup = defaultLookup,
) {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    (url.port && url.port !== "443")
  )
    throw new IntegrationError("invalid_url");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host)) {
    if (isPrivateAddress(host)) throw new IntegrationError("invalid_url");
    return [host];
  }
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  )
    throw new IntegrationError("invalid_url");
  let addresses: string[];
  try {
    addresses = await lookup(host);
  } catch {
    throw new IntegrationError("provider_dns", true);
  }
  if (!addresses.length || addresses.some(isPrivateAddress))
    throw new IntegrationError("invalid_url");
  return addresses;
}

async function boundedText(res: Response, limit: number): Promise<string> {
  const reader = res.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new IntegrationError("provider_payload_large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export type Fetcher = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;
export interface ProviderPage {
  data: unknown;
  nextCursor?: string;
  nextPage?: number;
  hasMore?: boolean;
  credentials?: IntegrationCredentials;
}

function nextFromLink(
  link: string | null,
  origin: string,
): { cursor?: string; page?: number } {
  if (!link) return {};
  for (const entry of link.split(",")) {
    const match = entry.match(/<([^>]+)>;\s*rel="?next"?/i);
    if (!match) continue;
    const next = new URL(match[1], origin);
    if (next.origin !== origin) throw new IntegrationError("invalid_redirect");
    return {
      cursor:
        next.searchParams.get("page_info") ||
        next.searchParams.get("cursor") ||
        undefined,
      page: next.searchParams.get("page")
        ? Number(next.searchParams.get("page"))
        : undefined,
    };
  }
  return {};
}
function retryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const seconds = /^\d+$/.test(value)
    ? Number(value)
    : (Date.parse(value) - Date.now()) / 1000;
  return Number.isFinite(seconds)
    ? Math.max(1, Math.min(3600, Math.ceil(seconds)))
    : undefined;
}

async function pinnedFetch(
  url: string,
  init: RequestInit,
  address: string,
): Promise<Response> {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    const body =
      init.body instanceof URLSearchParams
        ? init.body.toString()
        : typeof init.body === "string"
          ? init.body
          : undefined;
    if (body !== undefined)
      headers["content-length"] = String(Buffer.byteLength(body));
    const req = https.request(
      target,
      {
        method: init.method || "GET",
        headers,
        servername: target.hostname,
        agent: false,
        lookup: (_hostname, opts, callback) => {
          if (opts.all) callback(null, [{ address, family: isIP(address) }]);
          else callback(null, address, isIP(address));
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let oversized = false;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > 2 * 1024 * 1024) {
            oversized = true;
            res.destroy();
          } else chunks.push(chunk);
        });
        res.on("end", () => {
          const h = new Headers();
          for (const [key, value] of Object.entries(res.headers))
            if (value !== undefined)
              h.set(key, Array.isArray(value) ? value.join(", ") : value);
          resolve(
            new Response(Buffer.concat(chunks), {
              status: res.statusCode || 502,
              headers: h,
            }),
          );
        });
        res.on("error", () =>
          reject(
            new IntegrationError(
              oversized ? "provider_payload_large" : "provider_network",
              !oversized,
            ),
          ),
        );
      },
    );
    req.on("error", () =>
      reject(new IntegrationError("provider_network", true)),
    );
    req.setTimeout(10_000, () => req.destroy(new Error("timeout")));
    if (body !== undefined) req.write(body);
    req.end();
  });
}

export async function safeFetch(
  url: string,
  init: RequestInit,
  options: { fetcher?: Fetcher; lookup?: Lookup } = {},
): Promise<Response> {
  const origin = new URL(url).origin;
  let current = url;
  for (let hop = 0; hop <= 3; hop += 1) {
    const addresses = await validatePublicOrigin(current, options.lookup);
    const res = options.fetcher
      ? await options.fetcher(current, {
          ...init,
          redirect: "manual",
          signal: AbortSignal.timeout(10_000),
        })
      : await pinnedFetch(current, init, addresses[0]);
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const target = res.headers.get("location");
      if (!target || hop === 3) throw new IntegrationError("invalid_redirect");
      const next = new URL(target, current);
      if (next.origin !== origin)
        throw new IntegrationError("invalid_redirect");
      current = next.toString();
      continue;
    }
    return res;
  }
  throw new IntegrationError("invalid_redirect");
}

export function providerPageUrl(
  provider: IntegrationProvider,
  baseUrl: string,
  resource: Resource,
  page: number,
  cursor: string | undefined,
  pageSize: number,
  locationId?: string,
): string {
  const base = validateBaseUrl(provider, baseUrl);
  const suffix =
    resource === "stock" && provider === "shopify"
      ? "inventory_levels"
      : resource;
  const path =
    provider === "shopify"
      ? `/admin/api/${SHOPIFY_VERSION}/${suffix}.json`
      : provider === "woocommerce"
        ? `/wp-json/wc/v3/${suffix}`
        : `/${suffix}`;
  const url = new URL(`${base}${path}`);
  if (provider === "shopify") {
    url.searchParams.set("limit", String(Math.min(pageSize, 250)));
    if (cursor) url.searchParams.set("page_info", cursor);
    if (resource === "orders") url.searchParams.set("status", "any");
    if (resource === "stock" && locationId)
      url.searchParams.set("location_ids", locationId);
  } else if (provider === "woocommerce") {
    url.searchParams.set("per_page", String(Math.min(pageSize, 100)));
    url.searchParams.set("page", String(page));
    if (resource === "orders") url.searchParams.set("status", "any");
  } else {
    url.searchParams.set("limit", String(pageSize));
    if (cursor) url.searchParams.set("cursor", cursor);
    else if (page > 1) url.searchParams.set("page", String(page));
  }
  return url.toString();
}

export async function fetchProviderPage(input: {
  provider: IntegrationProvider;
  baseUrl: string;
  credentials: IntegrationCredentials;
  resource: Resource;
  page: number;
  cursor?: string;
  pageSize: number;
  locationId?: string;
  fetcher?: Fetcher;
  lookup?: Lookup;
}): Promise<ProviderPage> {
  if (input.provider === "csv") throw new IntegrationError("unsupported_event");
  if (
    input.credentials.expiresAt &&
    Date.parse(input.credentials.expiresAt) <= Date.now() + 60_000
  )
    throw new IntegrationError("credentials_expired");
  const url = providerPageUrl(
    input.provider,
    input.baseUrl,
    input.resource,
    input.page,
    input.cursor,
    input.pageSize,
    input.locationId,
  );
  const headers = new Headers({
    Accept: "application/json",
    "User-Agent": "OpsPilot-Integration/1.0",
  });
  if (input.provider === "shopify" && input.credentials.accessToken)
    headers.set("X-Shopify-Access-Token", input.credentials.accessToken);
  else if (
    input.provider === "woocommerce" &&
    input.credentials.consumerKey &&
    input.credentials.consumerSecret
  )
    headers.set(
      "Authorization",
      `Basic ${Buffer.from(`${input.credentials.consumerKey}:${input.credentials.consumerSecret}`).toString("base64")}`,
    );
  else if (input.credentials.accessToken)
    headers.set("Authorization", `Bearer ${input.credentials.accessToken}`);
  else throw new IntegrationError("credentials_missing");
  let res: Response;
  try {
    res = await safeFetch(url, { headers, method: "GET" }, input);
  } catch (error) {
    if (error instanceof IntegrationError) throw error;
    throw new IntegrationError("provider_network", true);
  }
  if (res.status === 429)
    throw new IntegrationError(
      "provider_rate_limited",
      true,
      retryAfter(res.headers.get("retry-after")) ?? 60,
    );
  if (res.status === 401 || res.status === 403)
    throw new IntegrationError("provider_auth");
  if (res.status >= 500)
    throw new IntegrationError(
      "provider_unavailable",
      true,
      retryAfter(res.headers.get("retry-after")) ?? 60,
    );
  if (!res.ok) throw new IntegrationError("provider_invalid");
  const raw = await boundedText(res, 2 * 1024 * 1024);
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new IntegrationError("provider_invalid");
  }
  const link = nextFromLink(res.headers.get("link"), new URL(url).origin);
  const total = Number(res.headers.get("x-wp-totalpages") || 0);
  let nextPage =
    link.page ??
    (input.provider === "woocommerce" && total > input.page
      ? input.page + 1
      : undefined);
  let nextCursor = link.cursor;
  if (
    input.provider === "custom" &&
    data &&
    typeof data === "object" &&
    !Array.isArray(data)
  ) {
    const d = data as Record<string, unknown>;
    if (typeof d.nextCursor === "string") nextCursor = d.nextCursor;
    if (
      typeof d.nextPage === "number" &&
      Number.isInteger(d.nextPage) &&
      d.nextPage > input.page
    )
      nextPage = d.nextPage;
  }
  return {
    data,
    nextCursor,
    nextPage,
    hasMore: Boolean(nextCursor || nextPage),
  };
}

export async function refreshAccessToken(
  credentials: IntegrationCredentials,
  options: { fetcher?: Fetcher; lookup?: Lookup } = {},
): Promise<IntegrationCredentials> {
  if (!credentials.refreshToken || !credentials.tokenUrl)
    throw new IntegrationError("credentials_expired");
  validateBaseUrl("custom", credentials.tokenUrl);
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    refresh_token: credentials.refreshToken,
  });
  if (credentials.clientId) body.set("client_id", credentials.clientId);
  if (credentials.clientSecret)
    body.set("client_secret", credentials.clientSecret);
  let res: Response;
  try {
    res = await safeFetch(
      credentials.tokenUrl,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      },
      options,
    );
  } catch (error) {
    if (error instanceof IntegrationError) throw error;
    throw new IntegrationError("provider_network", true);
  }
  if (res.status === 429)
    throw new IntegrationError(
      "provider_rate_limited",
      true,
      retryAfter(res.headers.get("retry-after")) ?? 60,
    );
  if (res.status === 401 || res.status === 403)
    throw new IntegrationError("provider_auth");
  if (!res.ok) throw new IntegrationError("provider_unavailable", true);
  const data = (await boundedText(res, 64 * 1024)
    .then((v) => JSON.parse(v))
    .catch((error) => {
      if (error instanceof IntegrationError) throw error;
      return null;
    })) as {
    access_token?: unknown;
    refresh_token?: unknown;
    expires_in?: unknown;
  } | null;
  if (!data || typeof data.access_token !== "string" || !data.access_token)
    throw new IntegrationError("provider_invalid");
  const expires =
    typeof data.expires_in === "number" && Number.isFinite(data.expires_in)
      ? new Date(Date.now() + Math.max(1, data.expires_in) * 1000).toISOString()
      : undefined;
  return {
    ...credentials,
    accessToken: data.access_token,
    refreshToken:
      typeof data.refresh_token === "string"
        ? data.refresh_token
        : credentials.refreshToken,
    expiresAt: expires,
  };
}
