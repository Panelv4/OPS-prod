import type { Database } from "@/db";
import { mailJobs } from "@/db/schema";
import { encryptSecret, sha256 } from "./security";

// Signup verification is retired; legacy rows are recognized only by the worker/migration.
export type MailKind = "recovery" | "invitation" | "notification" | "billing";
export async function enqueueMail(
  store: Database,
  kind: MailKind,
  to: string,
  text: string,
  expiresAt: Date,
  routing: { userId?: number | null; tenantId?: number | null } = {},
) {
  const normalized = to.trim().toLowerCase();
  await store.insert(mailJobs).values({
    kind,
    payload: encryptSecret(JSON.stringify({ to: normalized, text })),
    recipientHash: sha256(normalized),
    userId: routing.userId ?? null,
    tenantId: routing.tenantId ?? null,
    expiresAt,
  });
}
