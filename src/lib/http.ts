export function requestOrigin(request: Request): string {
  const fallback = new URL(request.url).origin;
  const configured = process.env.APP_ORIGIN;
  if (process.env.NODE_ENV === "development") {
    const forwarded = request.headers
      .get("x-forwarded-host")
      ?.split(",")[0]
      .trim();
    const host = forwarded || request.headers.get("host");
    if (
      host &&
      /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+e2b\.app(?::[0-9]{1,5})?$/i.test(
        host,
      )
    )
      return new URL(`https://${host}`).origin;
    if (
      !configured &&
      host &&
      /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::[0-9]{1,5})?$/i.test(host)
    ) {
      const proto = request.headers
        .get("x-forwarded-proto")
        ?.split(",")[0]
        .trim();
      return `${proto === "https" ? "https" : "http"}://${host}`;
    }
  }
  return configured || fallback;
}

/**
 * Whether a browser-sent Origin may make state-changing requests here.
 * Allowed: the canonical APP_ORIGIN, the request's own origin (any
 * deployment alias or custom domain currently serving this host — this is
 * what fixes "Origin not allowed" when the site is opened through a
 * *.vercel.app alias instead of the canonical domain), and in development
 * the loopback/e2b hosts. Cross-site origins remain rejected.
 */
export function isAllowedOrigin(request: Request, origin: string): boolean {
  if (origin === requestOrigin(request)) return true;
  if (origin === new URL(request.url).origin) return true;
  const host = request.headers.get("host");
  if (host) {
    if (origin === `https://${host}`) return true;
    // Plain http only for local loopback hosts (dev servers).
    if (
      /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0)(?::[0-9]{1,5})?$/i.test(host) &&
      origin === `http://${host}`
    )
      return true;
  }
  if (process.env.NODE_ENV === "development") {
    try {
      const hostname = new URL(origin).hostname;
      if (
        hostname === "localhost" ||
        hostname === "127.0.0.1" ||
        hostname === "0.0.0.0"
      )
        return true;
    } catch {
      /* not a valid URL — fall through to reject */
    }
  }
  return false;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function readBytes(
  request: Request,
  limit: number,
): Promise<Buffer> {
  if (Number(request.headers.get("content-length") || 0) > limit)
    throw new ApiError(413, "Request body too large.");
  const reader = request.body?.getReader();
  if (!reader) throw new ApiError(400, "Request body required.");
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        await reader.cancel();
        throw new ApiError(413, "Request body too large.");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    reader.releaseLock();
  }
}

export async function readJson(
  request: Request,
  limit = 128 * 1024,
): Promise<unknown> {
  if (
    request.headers.get("content-type")?.split(";")[0].trim() !==
    "application/json"
  )
    throw new ApiError(415, "Expected application/json.");
  const origin = request.headers.get("origin");
  if (origin && !isAllowedOrigin(request, origin))
    throw new ApiError(403, "Origin not allowed.");
  const bytes = await readBytes(request, limit);
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ApiError(400, "Malformed JSON.");
  }
}
