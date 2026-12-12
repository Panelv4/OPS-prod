# Privacy export, closure and purge operations

**Synthetic/local engineering runbook. Not legal approval or a production-completion claim.** Read [the counsel-review draft](../PRIVACY_AND_DATA.md) and [P0-07 evidence](EVIDENCE_P0_07_PRIVACY_LIFECYCLE_2026-12-12.md). Real customer data remains **NO-GO** until counsel, retention, hosted infrastructure, provider and recovery gates are approved.

## 1. Control and credential boundaries

| Operation                               | Identity / credential                                                                                              | Where it runs                                        |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------- |
| Account export or closure               | Signed-in user + current password + CSRF; closure also requires exact current email                                | Settings → Privacy & Data, or same-origin API        |
| Active-workspace export                 | Signed-in verified member + current password + CSRF; every dataset is filtered by effective permissions/visibility | Settings → Privacy & Data, or same-origin API        |
| Closing-workspace export / cancellation | Workspace **owner** + current password + CSRF; closure request also requires exact slug                            | Settings → Privacy & Data, or `/api/workspace*`      |
| Legal-hold set/release                  | Reviewed `opspilot_migrator` SQL plus an external legal/ticket record                                              | One-shot operator environment only; no web API/grant |
| Final workspace purge                   | `MIGRATOR_DATABASE_URL` for `opspilot_migrator`, exact confirmations and ticket reference                          | One-shot operator environment only; never web/worker |

Never place `DATABASE_URL` for the migrator, `MIGRATOR_DATABASE_URL`, vault keys, session cookies, CSRF tokens, export contents or raw SQL error parameters in web/worker environments, logs, tickets or chat. The runtime role intentionally has **no** `EXECUTE` on the purge function, no `SELECT` on purge receipts, and no `UPDATE` on `notifications` or `audit_logs`.

## 2. Endpoint summary

All endpoints use same-origin JSON and require `x-csrf-token` unless noted. Schemas are `.strict()` where shown.

| Endpoint                       | Body / action                                                                               | Throttle                            | Result                                                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------- | ----------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `POST /api/auth/export`        | `{ "currentPassword": "…" }`                                                                | 10/hour/user                        | NDJSON account stream                                                                                                |
| `POST /api/workspace/export`   | `{ "currentPassword": "…" }`                                                                | 10/hour/tenant/user                 | NDJSON permission-scoped workspace stream                                                                            |
| `POST /api/auth/delete`        | `{ "currentPassword": "…", "confirmationEmail": "person@example.test" }`                    | 5/hour/user                         | Tombstone/revocation summary; clears session cookie                                                                  |
| `PATCH /api/workspace`         | `{ "action": "request_closure", "currentPassword": "…", "confirmationSlug": "exact-slug" }` | 5/hour/tenant for lifecycle actions | Enters 30-day `closing` state                                                                                        |
| `PATCH /api/workspace`         | `{ "action": "cancel_closure", "currentPassword": "…" }`                                    | Same lifecycle throttle             | Returns workspace to `active`; does not restore cancelled work                                                       |
| `PATCH /api/workspace/members` | `{ "action": "transfer_ownership", "memberId": 123, "currentPassword": "…" }`               | 5/hour/user                         | Active verified target becomes owner; caller becomes administrator; caller/target sessions for that workspace rotate |

### NDJSON export contract (`opspilot-privacy-ndjson/v1`)

- Response headers include `Content-Type: application/x-ndjson; charset=utf-8`, an attachment filename, `Cache-Control: private, no-store, max-age=0`, `X-OpsPilot-Export-Id` and `X-OpsPilot-Export-Schema`.
- Reads use one dedicated runtime connection and `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY`, with keyset pages of at most **500** rows. RLS remains enabled; migrator credentials are never used.
- Line 1 is `type:"export_header"`. Every following data line is `type:"record"` with consecutive `sequence`, `dataset`, `key` and allowlisted `data`.
- The final line of a valid export is `type:"manifest", status:"complete"` with matching `export_id`, timestamps, `total_records`, every dataset's `rows`/`chunks` (including zero-row datasets), and `content_sha256`.
- Digest rule: SHA-256 over the exact UTF-8 bytes of **every line before the manifest**, including each trailing `\n`; exclude the manifest line itself.
- A mid-stream failure can occur after HTTP 200 headers. The terminal `type:"export_error", status:"incomplete"` line is **not** a valid export. Missing final newline, truncated JSON, absent manifest, wrong ID/schema, sequence/count/chunk inconsistency or digest mismatch means discard the entire file.
- Settings verifies framing, IDs, sequence, all counts and digest **before** creating a download, but buffers the response in browser memory. Use a streaming NDJSON verifier for large exports; no large-export size/latency SLA is claimed.
- `privacy.account_exported` / `privacy.workspace_exported` is recorded only after complete server-side generation. It is not proof that a browser or requester saved/received the file.

Exports exclude password/session/CSRF hashes, verification/reset/invitation secrets, encrypted provider keys, Stripe customer IDs, mail payloads, idempotency response bodies, internal telemetry/provider counters and transient workflow payloads/logs. Document/version entries contain metadata and decoded-byte SHA-256 only, not file content or extracted text previews.

## 3. Individual account closure checklist

1. Offer/confirm an export first when requested. Account closure is irreversible for that user ID.
2. Identify every membership. If the user is the last active owner of any **active** workspace, closure returns 409. Transfer ownership to another active, email-verified member or request workspace closure first.
3. Confirm with current password and exact email. On success the transaction:
   - marks all memberships `deleted` and deletes all user sessions;
   - revokes pending invitations addressed to that email across workspaces;
   - scrubs direct notification content, deletes per-user read receipts, and replaces own AI message content/pending structured data;
   - unlinks `employees.user_id` without falsifying employment history;
   - cancels and clears applicable queued/account mail metadata;
   - replaces the email/name/credential/contact fields with an unusable `deleted-<id>@users.deleted.invalid` tombstone and clears verification/recovery tokens.
4. Explain retained data: finance/audit history, employment records and other tenant-controller records may retain names/attribution under the workspace controller's lawful retention basis. This is not total erasure.
5. A later registration with the same email creates a new unrelated user ID and inherits neither memberships nor revoked invitations.

If any step fails, the whole account-closure transaction rolls back; injected mid-sequence failure is covered in `tests/privacy.test.ts`.

## 4. Closing-workspace access matrix

Requesting closure requires an owner, exact slug and password. When a Stripe customer exists, every status other than `canceled` (including `canceling` and `payment_pending`) blocks closure with 409; any future `paidThrough` also blocks it. Wait for final cancellation reconciliation and the end of paid entitlement.

Existing non-requesting sessions for that workspace are revoked. New login prefers an active membership; a user with only a closing membership receives a restricted session.

| Request while active tenant is `closing`                                                                     |                                        Owner |         Non-owner active member |
| ------------------------------------------------------------------------------------------------------------ | -------------------------------------------: | ------------------------------: |
| `GET /api/auth/me` (notification count forced to 0)                                                          |                                          200 |                             200 |
| Logout / account export / account closure                                                                    |                                      Allowed |                         Allowed |
| `GET /api/workspace`                                                                                         |                                          200 |                             423 |
| `POST /api/workspace/export`                                                                                 |                                          200 |                             423 |
| Ordinary module, notification, search, billing or mutation APIs                                              |                                          423 |                             423 |
| `PATCH /api/workspace` to mutate closing settings/RBAC/AI/widgets                                            |                                          423 |                             423 |
| `PATCH /api/workspace` `cancel_closure`                                                                      |                      200 with valid password |                             403 |
| `PATCH /api/workspace` `switch_workspace`, `accept_invitation`, `create_workspace` to/in an active workspace |              Allowed after normal validation | Allowed after normal validation |
| Switch **into** a closing target workspace                                                                   | Allowed only if target membership is `owner` |                             403 |

A closing tenant is excluded from scheduled sweeps, due-workflow discovery and workspace-mail eligibility. Account-scoped password recovery (`tenant_id = null`) remains eligible for an active user with an unexpired reset token so a closing-only identity can regain self-service. Every routed job must match both its user ID and normalized payload email. Legacy mail rows without routing columns are decrypted only after claim and still undergo the security-definer eligibility recheck before any SMTP send.

Cancellation makes the tenant active and lets members sign in normally again. It does **not** re-enable workflows, restore revoked invitations, cancelled executions/mail or cleared pending AI actions. Review and recreate them deliberately.

**Owner-warning:** account closure does not treat a `closing` workspace as an active-ownership blocker. If its only owner closes their account, the scheduled lifecycle continues but no owner remains to export/cancel unless another active owner exists.

## 5. Legal holds and retention review

`legal_hold` is a hard purge prohibition, not an automated jurisdiction-retention calculator. Before holding real data, counsel must approve per-record retention schedules. Before every purge, two reviewers must confirm that finance, tax, audit, HR/payroll and contractual retention periods have expired or that anonymization/retention instructions permit the requested scope.

To place or release a hold today, use a reviewed one-shot migrator transaction with the legal ticket ID recorded externally:

```sql
BEGIN;
UPDATE public.tenants
SET legal_hold = TRUE
WHERE id = $1 AND lifecycle_status = 'closing';
COMMIT;
```

There is currently no dedicated legal-hold API or automatic audit event for this SQL; the external ticket/approval record is therefore mandatory. Never clear a hold merely to make the CLI succeed. Never shorten `purge_after` on real data; timestamp aging in tests is fixture-only.

## 6. Guarded final purge

Prerequisites:

1. Tenant is still `closing`, `purge_after <= now()`, and `legal_hold = false`; hosted billing is terminal (`canceled` if a Stripe customer exists) and no future `paid_through` remains.
2. Two-person scope/retention approval and a ticket reference of 8–200 characters matching `[A-Za-z0-9][A-Za-z0-9._:/-]{7,199}`.
3. Requested owner/member exports are complete; hosted Stripe/AI/SMTP/provider cancellations are separately reconciled.
4. A verified recovery procedure and approved erasure-reapplication record exist for backups. The CLI does not erase backups or providers.
5. Run from a one-shot migrator environment, using the secret manager to populate `MIGRATOR_DATABASE_URL` without printing it.

Read-only precheck as migrator:

```sql
SELECT id, slug, lifecycle_status, closure_requested_at, purge_after,
       legal_hold, billing_status, paid_through,
       stripe_customer_id IS NOT NULL AS has_stripe_customer
FROM public.tenants
WHERE id = $1;
```

Run (example identifiers are fictional):

```bash
npx tsx scripts/postgres/purge-closed-workspace.ts \
  --tenant-id=123 \
  --slug='acme-a1b2c3' \
  --confirm='PURGE acme-a1b2c3' \
  --approval-ref='PRIVACY-2026-0042'
```

Success emits one JSON object containing `ok`, `tenantId`, `purgedAt`, `receiptId`, `scope:"primary_database_only"` and external follow-up guidance. The function and CLI run in one transaction; any guard/FK/error rolls everything back.

The ordered operation clears retained mail payload/routing, resolves restrictive financial-document FKs, deletes tenant-owned rows under the narrowly scoped audit-cascade exception, tombstones active identities whose only membership was this workspace, revokes those tombstoned emails' pending invitations, and preserves users with another membership and all unrelated tenants. It writes a migrator-only receipt containing a UUID, numeric tenant ID, SHA-256 of the slug, approval reference, operator role and timestamp—not the plaintext slug.

Verify as migrator:

```sql
SELECT receipt_id, tenant_id, slug_sha256, approval_ref, purged_by, purged_at
FROM public.workspace_purge_receipts
WHERE receipt_id = $1;

SELECT count(*) AS remaining_tenant FROM public.tenants WHERE id = $2;
SELECT count(*) AS remaining_audit FROM public.audit_logs WHERE tenant_id = $2;
```

Expected: receipt `purged_by = 'opspilot_migrator'`, matching slug hash/ticket, and zero remaining tenant/audit rows. `tests/privacy.test.ts` additionally iterates every public table with a `tenant_id` column (except the receipt table) and verifies zero rows for the purged ID, shared-user survival, sole-user tombstoning/mail erasure, and runtime receipt/purge denial.

Do not grant runtime `DELETE` on `tenants`, `EXECUTE` on `opspilot_purge_closed_workspace`, or broad audit privileges as a shortcut. Ordinary audit update/delete triggers remain enforced; only the internal FK cascade under the transaction-local purge GUC is allowed.

## 7. External completion record

Record separately: primary-DB receipt ID, requester/controller instructions, exports delivered, retained record classes/legal basis, legal-hold release (if any), hosted subscription/AI/SMTP status, backup expiry/reapply date, support-ticket disposition, reviewer identities and exceptions. Do not mark a request “everything erased everywhere” based only on the CLI's primary-database receipt.
