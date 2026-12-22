# OpsPilot platform owner / administrator panel

The platform control plane is separate from the workspace application. It is intended for OpsPilot operators, not agency owners. It does not use ordinary workspace sessions, roles or invitations. The initial platform owner is bootstrapped from environment credentials; an owner may explicitly authorize other platform administrators from the panel.

## Setup

1. Use an isolated PostgreSQL 16 database and the separate `opspilot_migrator` and `opspilot_runtime` roles described in [deployment](DEPLOYMENT.md). The runtime role must be `NOINHERIT NOBYPASSRLS`.
2. Apply the journaled migrations and explicit runtime grants: `npm run db:migrate -- --grant-runtime`. Migrations `0014_platform_admin.sql` and `0015_platform_revenue.sql` seed the default catalog and settings and backfill existing tenants without charging them.
3. In a secure operator shell, set `MIGRATOR_DATABASE_URL` (or `DATABASE_URL` for a local disposable database), `PLATFORM_OWNER_EMAIL`, `PLATFORM_OWNER_PASSWORD` and optionally `PLATFORM_OWNER_NAME`. The password must pass the application strength rules and be at least 12 characters. Do not put bootstrap credentials in a web/worker environment or repository. Use a password manager or secret-injection shell; do not put credentials in chat or URLs.
4. Run `npm run platform:bootstrap`. This is idempotent for an existing active owner: it does not change the password. `npm run platform:bootstrap -- --rotate` explicitly rotates the owner password and revokes its sessions. An environment bootstrap creates an immutable audit event; rotating an existing owner is audited separately.
5. Open `/platform-admin/login` (or `/platform-admin`). The panel and API are `noindex/nofollow`. Sign in with the separate administrator identity. Workspace credentials cannot sign in here, and workspace owner/admin roles cannot grant platform privileges.
6. From **Platform Settings → Platform administrators**, an environment owner can authorize/revoke administrators. The owner cannot be revoked through the UI. Revocation disables the account and deletes all its sessions. Bootstrap credentials are not needed by the running application.

## Navigation and capabilities

| Section | Behavior |
| --- | --- |
| Overview | Global account counts, lifecycle-active vs effective subscription-active counts, free/paid/trial/expired/suspended/complimentary, plan distribution, registrations, conversion, MRR and verified net revenue. Date filters apply to registrations and the period revenue chart. |
| All Accounts | Global, database-filtered and paginated account list; search by account name, slug, numeric ID, primary owner name or email. Filters include plan, subscription state and account lifecycle; sort by name, owner, email, ID, registration, plan, state, expiration and last login. |
| Account detail | Business information and primary owner; owner contact edits revoke ordinary sessions if the email changes. Tabs cover overview, subscription, payment history, usage, members, login history and administrator audit. |
| Subscriptions | Account-level subscription state and manual management; view or edit plan, start/expiration, renewal mode, custom price and entitlements. |
| Payments | Stripe **test-mode** verified subscription settlements only, with plan, account, amount, refund, date and provider invoice/charge IDs. No manual complimentary invoice is generated. |
| Support | Inbox of messages submitted from the public Support & Contact page: search, status filter (open/responded/closed), reply (notifies workspace owners by email), close and reopen with audit. |
| Usage & Analytics | Aggregate active workspace seats, workflows, document storage (version bytes), AI token usage and API activity by module. No request payloads or individual activity is shown. |
| Audit Logs | Immutable platform actions with administrator, account, before/after snapshots, reason and time. Search, date and account filters are database-side. |
| Platform Settings | Registration gate, maintenance mode, announcement, default registration plan/trial days, catalog pricing/durations/quotas/modules and explicit administrator authorization. |
| Technical Requirements | Authenticated operational health plus stack and bootstrap guidance. The public health endpoint remains unauthenticated and returns only a minimal state. |

## Subscription rules

- A manual override is authoritative and separate from Stripe/provider state. It can upgrade, downgrade, activate, extend, cancel or grant complimentary access immediately. Manual complimentary access has price `0` and never writes an invoice or fabricated revenue.
- Active paid plans require an end date; trials use their end date. Complimentary access can be open-ended or bounded. A paid default registration plan grants a bounded trial using the configured trial days; it does not charge or create an invoice. A paid default requires at least one trial day. Expiry is calculated in both SQL and application code, so stale paid access is not retained. Free accounts get the Free plan entitlements.
- A plan snapshot (ID, price, duration, quotas, features and modules) is stored on assignment; changing the catalog does not retroactively rewrite an existing account. Reassigning a plan captures the latest catalog snapshot. A paid subscription that expires falls back to Free limits.
- `release_override` restores the separately tracked provider state; without a verified active provider it returns to Free. Checkout is blocked while an override is active. The ordinary billing page explains why and does not pretend that a manual grant is a Stripe charge.
- Stripe remains **test mode only**. Checkout can use configured baseline prices or creates a managed Stripe price when the catalog price changes. Reconciliation verifies invoice and charge details, amount, currency, quantity, subscription and provider identity; it tracks provider state separately while an override exists. Failed/void/unpaid events never become verified revenue. Refunds are clamped to the original amount; signed subscription refund events that include the invoice reference can still update anonymized revenue after account erasure.
- MRR is an estimate of active recurring assignments, not booked cash. Complimentary, Free and accounts with no renewal are excluded. `priceOverrideCents` is an override for the display/estimate only and does not manufacture a charge. Revenue totals are net of verified refunds in USD; no currency conversion is implied.
- Account suspension is distinct from subscription cancellation. It immediately revokes ordinary sessions with that tenant active and prevents access, module use and due workflow execution. Reactivation restores access without inventing a subscription. A suspended account remains suspended even if a provider event arrives.

## UPI QR payments

When `UPI_ID` is set (with a positive `UPI_INR_PER_USD` rate, plus optional `UPI_INR_STARTER` / `UPI_INR_PRO` / `UPI_INR_BUSINESS` overrides), the workspace billing page shows a static UPI QR (`public/upi-qr.png`, encoding `upi://pay?pa=<UPI_ID>&cu=INR`) with the exact INR price per plan. A workspace owner pays in any UPI app and submits the transaction reference (UTR); that creates a `pending` claim, visible to the owner on the billing page. Claims are tenant-isolated, limited to three pending submissions per workspace, and a reference can only be used once.

Verification is manual: on **Payments → UPI payment claims**, an administrator checks the transfer in the bank app and chooses Verify or Reject (rejection requires a reason of at least 8 characters). Verify marks the claim reviewed, activates the claimed plan for one catalog period from now with `subscription_source=manual` and `manual_override=true`, inserts a tenant `billing_events` row for the owner-visible history, and appends an immutable platform audit event. The QR is static (no amount encoded), so the displayed INR amount is authoritative; keep `UPI_INR_PER_USD` aligned with the price actually expected.

## Support and contact

The public `/support` page (linked from the site footer and the billing page) collects name, email, topic and message through `POST /api/support`, rate-limited per client and per address, and stores rows in `support_tickets`. Messages are deliberately not tenant-linked: anyone can write in, including visitors without a workspace.

On **Support → Support inbox**, administrators search and filter the queue and can Respond (a note of at least 8 characters is required), Close (optional note) or Reopen. Responding to a sender whose email belongs to an active workspace member queues a `notification` email to that address through the regular mail pipeline; anonymous senders get no automatic email, and the console says so — reply to their address directly. Every status change writes a `support.*` platform audit event. `support_tickets` is intentionally without RLS (like other platform-managed tables) and is only reachable through the server-side APIs.

## Account deletion

Deletion requires a reason and exact `DELETE <account-slug>` confirmation. It is blocked by legal hold or an active/nonterminal Stripe customer subscription. It is an explicit platform-owner/administrator operation, not ordinary workspace deletion. The guarded DB function checks current platform session authorization again, locks the target, writes the pre-deletion audit event and purges tenant data, ordinary sessions, members and identities where safe. It preserves anonymized verified revenue and audit history. Anonymized revenue has no tenant FK and contains only a SHA-256 pseudonymous invoice reference plus payment facts; it contains no workspace name, email or Stripe customer ID.

The ordinary privacy close/purge workflow remains distinct and subject to its existing 30-day grace and migrator-only controls; see [privacy operations](PRIVACY_OPERATIONS.md).

## Security model

- `opspilot_platform_session` is a separate HttpOnly, `SameSite=Lax` cookie; the value is a random opaque token and only its SHA-256 hash is stored. Sessions have an 8-hour absolute lifetime and a 30-minute idle limit; they are stored in `platform_sessions` and checked on every request.
- Mutations require CSRF and an allowed origin (including the configured preview origin); same-site requests without `Origin` still need the token. Login and account-based attempts are rate-limited. Passwords use bcrypt and validated strength; there is no default platform account.
- Ordinary workspace-owner roles are never used to grant global access. The API performs server-side authorization and owner-only administrator management checks. SQL functions for global RLS-protected usage/members/login/payments and deletion revalidate the active platform session hash under `SECURITY DEFINER`; ordinary tenant requests cannot obtain global data simply by knowing an ID.
- Platform audit rows are append-only for the runtime role. A PostgreSQL trigger rejects update/delete and truncation is blocked with an explicit trigger. Audit records retain actor identity, timestamp, reason and before/after snapshots. Platform settings and plan changes are audited as well.
- The platform UI is not linked from the workspace shell and has separate route metadata/robots directives. It remains a protected control plane rather than relying on URL secrecy.

## API reference

All endpoints below are under `/api/platform`; mutations require the separate cookie and `x-csrf-token` obtained at login/session check. JSON bodies are limited to 128 KiB. Ordinary workspace sessions are not accepted.

| Method | Path | Purpose |
| --- | --- | --- |
| POST / GET / DELETE | `/auth` | Separate login (`email`,`password`), session/CSRF check, logout |
| GET | `/overview` | Global metrics; optional `from`,`to` (UTC `YYYY-MM-DD`) |
| GET | `/accounts`, `/subscriptions` | Global account list; `q`,`plan`,`status`,`accountStatus`,`sort`,`direction`,`page`,`pageSize` |
| GET / PATCH | `/accounts/:id` | Detail or business/primary-owner edit; edit requires `reason` |
| POST | `/accounts/:id/subscription` | `action`: `set`,`extend`,`activate`,`cancel`,`release_override`; `reason` required |
| POST | `/accounts/:id/action` | `action`: `suspend`,`reactivate`,`delete`; `reason` required; deletion also needs exact `confirmation` |
| GET | `/payments` | Verified payment history; `q`,`plan`,`status`,`from`,`to`,`page`,`pageSize` |
| GET | `/upi-claims` | UPI QR payment claims; `q`,`status`,`from`,`to`,`page`,`pageSize` |
| PATCH | `/upi-claims/:id` | Review a claim (`status`: `verified` or `rejected`); `reason` required for rejection. Verifying activates the claimed plan for one period and writes tenant billing history plus a platform audit event |
| GET | `/support-tickets` | Support inbox; `q`,`status`,`from`,`to`,`page`,`pageSize` |
| PATCH | `/support-tickets/:id` | Update a ticket (`status`: `open`, `responded`, `closed`); `responseNote` (≥8 chars) required for `responded`, optional otherwise. Responding notifies a workspace-owner sender and writes a platform audit event |
| GET | `/usage` | Aggregate usage and activity; optional `from`,`to` |
| GET | `/audit` | Immutable audit; `q`,`tenantId`,`action`,`from`,`to`,`page`,`pageSize` |
| GET / PATCH | `/settings` | Platform flags, announcement, trial, default plan; patch requires `reason` |
| PATCH | `/settings/plans/:id` | Plan price/duration/quotas/features/modules/active; requires `reason` |
| GET / POST | `/admins` | Owner-only list/authorization |
| PATCH | `/admins/:id` | Owner-only administrator activation/revocation; requires `reason` |
| GET | `/technical` | Authenticated operational health and stack metadata |

`GET /api/public/platform` provides only public registration/maintenance/announcement and active-plan catalog flags; it has no global accounts, audit or administrator information.

## Verification

Use a disposable `*_test` database and a running local server. Fixture tests create and delete synthetic accounts, bootstrap test-only owner identities and restore changed settings. Do not point them at customer data.

```bash
npm run lint
npm run typecheck
npm run db:migrate -- --grant-runtime
npm test
# Browser: set CHROMIUM_PATH if Chromium is not in Playwright's default location.
CHROMIUM_PATH=/path/to/chromium npm run test:browser
```

The native platform test covers separate auth/owner-only authorization, CSRF/origin checks, account filters, manual overrides/expiry and Stripe event separation, verified invoice deduplication, suspension/reactivation, settings/snapshots, guarded deletion and audit immutability. The browser test covers platform login, account search/detail, complimentary overrides, audit, catalog/settings, technical status, theme and mobile navigation. PostgreSQL RLS tests separately verify tenant isolation and restricted runtime grants.
