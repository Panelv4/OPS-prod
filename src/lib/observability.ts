import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SQLSTATE_PATTERN = /^[0-9A-Z]{5}$/;
const SQLSTATE_CLASSES = new Set([
  "00",
  "01",
  "02",
  "03",
  "08",
  "09",
  "0A",
  "0B",
  "0F",
  "0L",
  "0P",
  "0Z",
  "20",
  "21",
  "22",
  "23",
  "24",
  "25",
  "26",
  "27",
  "28",
  "2B",
  "2D",
  "2F",
  "34",
  "38",
  "39",
  "3B",
  "3D",
  "3F",
  "40",
  "42",
  "44",
  "53",
  "54",
  "55",
  "57",
  "58",
  "F0",
  "HV",
  "P0",
  "XX",
]);
const LATENCY_BUCKETS = [
  10, 25, 50, 100, 250, 500, 1_000, 2_500, 5_000, 10_000, 30_000,
];
const KNOWN_ROUTES = new Set([
  "/api/ai",
  "/api/auth/delete",
  "/api/auth/export",
  "/api/auth/login",
  "/api/auth/logout",
  "/api/auth/me",
  "/api/auth/password-reset",
  "/api/auth/register",
  "/api/automations",
  "/api/billing",
  "/api/billing/webhook",
  "/api/crm/customers",
  "/api/crm/customers/import",
  "/api/crm/leads",
  "/api/dashboard",
  "/api/documents",
  "/api/finance",
  "/api/health",
  "/api/health/operations",
  "/api/hrms",
  "/api/inventory",
  "/api/integrations",
  "/api/integrations/worker",
  "/api/notifications",
  "/api/platform/[[...path]]",
  "/api/public/platform",
  "/api/public/pricing",
  "/api/procurement",
  "/api/projects",
  "/api/sales/invoices",
  "/api/search",
  "/api/support",
  "/api/workspace",
  "/api/workspace/export",
  "/api/workspace/members",
]);
const SAFE_ERROR_NAMES = new Set([
  "Error",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "EvalError",
  "AggregateError",
  "AbortError",
  "TimeoutError",
  "ApiError",
  "ZodError",
]);

interface ErrorTelemetry {
  errorClass: string;
  errorCode?: string;
}

interface RequestTelemetry {
  requestId: string;
  route: string;
  method: string;
  startedAt: number;
  error?: ErrorTelemetry;
}

interface RouteTelemetry {
  requests: number;
  status2xx: number;
  status3xx: number;
  status4xx: number;
  status5xx: number;
  durationTotalMs: number;
  durationMaxMs: number;
  buckets: number[];
}

const storage = new AsyncLocalStorage<RequestTelemetry>();
const backgroundStorage = new AsyncLocalStorage<{ correlationId: string }>();
const globalTelemetry = globalThis as typeof globalThis & {
  __opspilotTelemetryInstanceId?: string;
  __opspilotTelemetryStartedAt?: string;
  __opspilotRouteTelemetry?: Map<string, RouteTelemetry>;
};
const instanceId =
  globalTelemetry.__opspilotTelemetryInstanceId ?? randomUUID();
const processStartedAt =
  globalTelemetry.__opspilotTelemetryStartedAt ?? new Date().toISOString();
const routes =
  globalTelemetry.__opspilotRouteTelemetry ?? new Map<string, RouteTelemetry>();
globalTelemetry.__opspilotTelemetryInstanceId = instanceId;
globalTelemetry.__opspilotTelemetryStartedAt = processStartedAt;
globalTelemetry.__opspilotRouteTelemetry = routes;

function serviceName() {
  const value = process.env.OPSPILOT_SERVICE || "opspilot-web";
  return /^[a-z0-9][a-z0-9-]{0,47}$/.test(value) ? value : "opspilot-web";
}

export function sanitizeErrorTelemetry(error: unknown): ErrorTelemetry {
  const candidate = error as {
    name?: unknown;
    code?: unknown;
    cause?: { code?: unknown } | null;
  } | null;
  const rawCode = candidate?.cause?.code ?? candidate?.code;
  const errorCode =
    typeof rawCode === "string" &&
    SQLSTATE_PATTERN.test(rawCode) &&
    SQLSTATE_CLASSES.has(rawCode.slice(0, 2))
      ? rawCode
      : undefined;
  if (errorCode) return { errorClass: "PostgreSQL", errorCode };
  const name =
    error instanceof Error &&
    SAFE_ERROR_NAMES.has(error.name) &&
    error.name !== "Error"
      ? error.name
      : "Error";
  return { errorClass: name };
}

/** Single-line JSON only. Callers must pass classified fields, never messages. */
export function writeStructuredLog(
  level: "info" | "error",
  event: string,
  fields: Record<string, string | number | boolean | null> = {},
) {
  const background = backgroundStorage.getStore();
  const line = JSON.stringify({
    timestamp: new Date().toISOString(),
    level,
    service: serviceName(),
    instanceId,
    event,
    ...(!("requestId" in fields) && background
      ? { correlationId: background.correlationId }
      : {}),
    ...fields,
  });
  if (level === "error") console.error(line);
  else console.log(line);
}

export function logServiceError(
  event: string,
  error: unknown,
  fields: Record<string, string | number | boolean | null> = {},
) {
  writeStructuredLog("error", event, {
    ...fields,
    ...sanitizeErrorTelemetry(error),
  });
}

export function routeTemplate(url: string): string {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return "/api/unmatched";
  }
  const normalized =
    pathname.length > 1 && pathname.endsWith("/")
      ? pathname.slice(0, -1)
      : pathname;
  if (normalized === "/api/platform" || normalized.startsWith("/api/platform/"))
    return "/api/platform/[[...path]]";
  if (KNOWN_ROUTES.has(normalized)) return normalized;
  if (normalized.startsWith("/api/integrations/webhooks/"))
    return "/api/integrations/webhooks/[token]";
  if (/^\/api\/integrations\/[^/]+\/(sync|events|csv)$/.test(normalized))
    return normalized.replace(/\/[^/]+\/(sync|events|csv)$/, "/[id]/$1");
  if (/^\/api\/integrations\/[^/]+$/.test(normalized))
    return "/api/integrations/[id]";
  return "/api/unmatched";
}

function requestId(request: Request) {
  const supplied = request.headers.get("x-request-id") || "";
  return UUID_PATTERN.test(supplied) ? supplied.toLowerCase() : randomUUID();
}

function attachRequestId(response: Response, id: string): Response {
  try {
    response.headers.set("X-Request-ID", id);
    response.headers.set(
      "Cache-Control",
      response.headers.get("Cache-Control") || "private, no-store",
    );
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.set("X-Request-ID", id);
    if (!headers.has("Cache-Control"))
      headers.set("Cache-Control", "private, no-store");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

function recordRoute(
  route: string,
  status: number,
  durationMs: number,
): RouteTelemetry {
  const metric = routes.get(route) ?? {
    requests: 0,
    status2xx: 0,
    status3xx: 0,
    status4xx: 0,
    status5xx: 0,
    durationTotalMs: 0,
    durationMaxMs: 0,
    buckets: Array.from({ length: LATENCY_BUCKETS.length + 1 }, () => 0),
  };
  metric.requests += 1;
  if (status >= 200 && status < 300) metric.status2xx += 1;
  else if (status >= 300 && status < 400) metric.status3xx += 1;
  else if (status >= 400 && status < 500) metric.status4xx += 1;
  else if (status >= 500) metric.status5xx += 1;
  metric.durationTotalMs += durationMs;
  metric.durationMaxMs = Math.max(metric.durationMaxMs, durationMs);
  const bucket = LATENCY_BUCKETS.findIndex((bound) => durationMs <= bound);
  metric.buckets[bucket === -1 ? LATENCY_BUCKETS.length : bucket] += 1;
  routes.set(route, metric);
  return metric;
}

function percentileUpperBound(metric: RouteTelemetry, percentile: number) {
  if (metric.requests === 0) return 0;
  const target = Math.ceil(metric.requests * percentile);
  let seen = 0;
  for (let index = 0; index < metric.buckets.length; index += 1) {
    seen += metric.buckets[index];
    if (seen >= target)
      return LATENCY_BUCKETS[index] ?? Math.ceil(metric.durationMaxMs);
  }
  return Math.ceil(metric.durationMaxMs);
}

function metricSummary(metric: RouteTelemetry) {
  return {
    requests: metric.requests,
    status2xx: metric.status2xx,
    status3xx: metric.status3xx,
    status4xx: metric.status4xx,
    status5xx: metric.status5xx,
    averageMs:
      metric.requests > 0
        ? Math.round((metric.durationTotalMs / metric.requests) * 100) / 100
        : 0,
    maxMs: Math.ceil(metric.durationMaxMs),
    histogramUpperBoundsMs: {
      p50: percentileUpperBound(metric, 0.5),
      p95: percentileUpperBound(metric, 0.95),
      p99: percentileUpperBound(metric, 0.99),
    },
  };
}

export function currentRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}

export function withBackgroundCorrelation<T>(fn: () => T): T {
  return backgroundStorage.run({ correlationId: randomUUID() }, fn);
}

export function captureRequestError(error: unknown) {
  const context = storage.getStore();
  if (context) context.error = sanitizeErrorTelemetry(error);
}

export function captureRequestTelemetry(): RequestTelemetry | undefined {
  const context = storage.getStore();
  return context ? { ...context, error: undefined } : undefined;
}

export function runInRequestTelemetry<T>(
  context: RequestTelemetry | undefined,
  fn: () => T,
): T {
  return context ? storage.run(context, fn) : fn();
}

export function logDeferredRequestError(
  context: RequestTelemetry | undefined,
  event: string,
  error: unknown,
  fields: Record<string, string | number | boolean | null> = {},
) {
  writeStructuredLog("error", event, {
    ...(context ? { requestId: context.requestId, route: context.route } : {}),
    ...fields,
    ...sanitizeErrorTelemetry(error),
  });
}

export function getHttpTelemetrySnapshot() {
  const perRoute = [...routes.entries()]
    .map(([route, metric]) => ({ route, ...metricSummary(metric) }))
    .sort((a, b) => a.route.localeCompare(b.route));
  const aggregate: RouteTelemetry = {
    requests: 0,
    status2xx: 0,
    status3xx: 0,
    status4xx: 0,
    status5xx: 0,
    durationTotalMs: 0,
    durationMaxMs: 0,
    buckets: Array.from({ length: LATENCY_BUCKETS.length + 1 }, () => 0),
  };
  for (const metric of routes.values()) {
    aggregate.requests += metric.requests;
    aggregate.status2xx += metric.status2xx;
    aggregate.status3xx += metric.status3xx;
    aggregate.status4xx += metric.status4xx;
    aggregate.status5xx += metric.status5xx;
    aggregate.durationTotalMs += metric.durationTotalMs;
    aggregate.durationMaxMs = Math.max(
      aggregate.durationMaxMs,
      metric.durationMaxMs,
    );
    metric.buckets.forEach((count, index) => {
      aggregate.buckets[index] += count;
    });
  }
  return {
    scope: "web_process_since_start",
    instanceId,
    startedAt: processStartedAt,
    uptimeSeconds: Math.max(
      0,
      Math.floor((Date.now() - Date.parse(processStartedAt)) / 1000),
    ),
    ...metricSummary(aggregate),
    routes: perRoute,
  };
}

export async function withRequestTelemetry(
  request: Request,
  fn: () => Promise<Response> | Response,
): Promise<Response> {
  const context: RequestTelemetry = {
    requestId: requestId(request),
    route: routeTemplate(request.url),
    method: request.method.toUpperCase(),
    startedAt: performance.now(),
  };
  return storage.run(context, async () => {
    let response: Response;
    try {
      response = await fn();
      if (!(response instanceof Response))
        throw new TypeError("Route handler did not return a Response");
    } catch (error) {
      captureRequestError(error);
      response = Response.json(
        {
          error: "An unexpected server error occurred.",
          requestId: context.requestId,
        },
        { status: 500, headers: { "Cache-Control": "no-store" } },
      );
    }
    response = attachRequestId(response, context.requestId);
    const durationMs = Math.max(
      0,
      Math.round((performance.now() - context.startedAt) * 100) / 100,
    );
    recordRoute(context.route, response.status, durationMs);
    if (response.status >= 500) {
      writeStructuredLog("error", "http.request.error", {
        requestId: context.requestId,
        method: context.method,
        route: context.route,
        status: response.status,
        durationMs,
        ...(context.error ?? { errorClass: "HTTP_5XX" }),
      });
    } else if (process.env.OPSPILOT_LOG_REQUESTS === "1") {
      writeStructuredLog("info", "http.request", {
        requestId: context.requestId,
        method: context.method,
        route: context.route,
        status: response.status,
        durationMs,
      });
    }
    return response;
  });
}
