function actionFromBody(body: BodyInit | null | undefined): string | null {
  if (typeof body !== "string") return null;
  try {
    const parsed = JSON.parse(body) as { action?: unknown } | null;
    return typeof parsed?.action === "string" ? parsed.action : null;
  } catch {
    return null;
  }
}

/** Keep automatic transport retries limited to server-protected mutations. */
export function isFinancialMutation(url: string, init?: RequestInit): boolean {
  const method = (init?.method || "GET").toUpperCase();
  const path = new URL(url, "https://opspilot.local").pathname;
  const action = actionFromBody(init?.body);
  if (path === "/api/finance") return method === "POST" || method === "PATCH";
  if (path === "/api/sales/invoices" && method === "PATCH")
    return action === "record_payment" || action === "refund";
  if (path === "/api/procurement" && method === "PATCH")
    return action === "pay_vendor";
  if (path === "/api/hrms" && method === "PATCH")
    return action === "pay_payslip";
  if (path === "/api/ai" && method === "POST" && action === "extract_receipt") {
    if (typeof init?.body !== "string") return false;
    try {
      return Boolean(
        (JSON.parse(init.body) as { saveAsExpense?: unknown }).saveAsExpense,
      );
    } catch {
      return false;
    }
  }
  return false;
}

export function newClientIdempotencyKey(): string {
  return crypto.randomUUID();
}
