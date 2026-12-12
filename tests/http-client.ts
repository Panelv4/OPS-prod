import { randomUUID } from "node:crypto";
import { isFinancialMutation } from "../src/lib/client-idempotency";

export interface TestClient {
  cookie: string;
  csrfToken: string;
  tenantId: number;
  request: <T = Record<string, unknown>>(
    path: string,
    init?: RequestInit & { skipCsrf?: boolean },
  ) => Promise<{ status: number; data: T; raw: Response }>;
}

export function makeClient(
  baseUrl = process.env.TEST_BASE_URL || "http://127.0.0.1:3000",
): TestClient {
  const client: TestClient = {
    cookie: "",
    csrfToken: "",
    tenantId: 0,
    async request<T = Record<string, unknown>>(
      path: string,
      init?: RequestInit & { skipCsrf?: boolean },
    ) {
      const headers = new Headers(init?.headers || {});
      if (init?.body && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
      if (client.cookie) headers.set("Cookie", client.cookie);
      if (!init?.skipCsrf && client.csrfToken) {
        headers.set("x-csrf-token", client.csrfToken);
      }
      // Mirror the browser client while still allowing explicit replay keys.
      if (isFinancialMutation(path, init) && !headers.has("Idempotency-Key")) {
        headers.set("Idempotency-Key", randomUUID());
      }
      const res = await fetch(`${baseUrl}${path}`, { ...init, headers });
      const setCookie = res.headers.get("set-cookie");
      if (setCookie) {
        const pair = setCookie.split(";")[0];
        if (pair.startsWith("opspilot_session=")) client.cookie = pair;
      }
      const data = (await res.json().catch(() => ({}))) as T;
      if (
        data &&
        typeof data === "object" &&
        "csrfToken" in data &&
        typeof (data as { csrfToken?: unknown }).csrfToken === "string"
      ) {
        client.csrfToken = (data as { csrfToken: string }).csrfToken;
      }
      if (
        data &&
        typeof data === "object" &&
        "tenantId" in data &&
        typeof (data as { tenantId?: unknown }).tenantId === "number"
      ) {
        client.tenantId = (data as { tenantId: number }).tenantId;
      }
      return { status: res.status, data, raw: res };
    },
  };
  return client;
}
