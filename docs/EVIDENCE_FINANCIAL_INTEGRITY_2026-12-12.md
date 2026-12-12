# Financial integrity, CRM conversion and payroll confidentiality evidence · 2026-12-12

## Decision and scope

**Local implementation gate: GREEN for P0-03, P0-04, P0-05, P0-09 and P1-02 on synthetic PostgreSQL 16 fixtures. Customer-data and paid-launch decision: NO-GO.** This report is executable engineering evidence, not an accounting certification, penetration test or production deployment approval.

Reviewed baseline: `c36d002`. Prior committed gates: `0b3aac0` (baseline), `c1992ee` (compatible dependency remediation), and `7457644` (P0-01 RLS/control-plane isolation). This change adds migration `0009_financial_integrity.sql` and keeps every applied migration immutable.

Environment used for this evidence:

- Node `v22.22.3`, npm `10.9.8`, Next.js `16.4.6`.
- Embedded PostgreSQL server `16.16` via disposable local `embedded-postgres@16.16.0-beta.19` tooling, split `opspilot_migrator` / restricted `NOINHERIT NOBYPASSRLS opspilot_runtime` roles.
- Private fixture database and loopback fixture-mail verification only. No production credentials, customer data, live Stripe calls or external AI calls.
- Docker Engine and Chromium are not installed in this sandbox. Native PG/API/process-restart evidence below does not claim Compose, managed PostgreSQL, browser/E2E or hosted recovery evidence.

## Findings closed by this change

| Backlog ID | Implemented control | Executable proof |
|---|---|---|
| P0-03 | Transactional seven-day idempotency receipts for manual ledger post/reversal, invoice payment/refund, PO vendor payout, payroll disbursement and AI receipt-to-expense posting; stable browser keys and one same-key transport retry | Ten-way concurrent ledger replay, invoice/payroll/project/PO/AI replay, hash conflicts, failed-transaction key release, pre-replay permission checks, column ACLs, expiry/reuse, and committed-response replay after `SIGKILL` and a fresh server process |
| P0-04 | Real email required for lead conversion; lead row lock + case-insensitive `(tenant_id, lower(email))` customer identity index; no invented `.com` address or tenant-wide conversion lock | Concurrent conversion creates one customer, repeat conversion returns the linked customer, missing-email conversion is a recoverable 400 |
| P0-05 | `projects.spent_cents` is maintained only by signed-delta ledger triggers over posted project debits; direct API/SQL spend edits rejected; legacy spend reconciled once during `0009` | API and restricted-SQL tamper rejection, concurrent debits, opposite-direction project moves, credit exclusion, status transitions and reversal; zero post-cleanup/rehearsal drift |
| P0-09 | Payroll rows and amounts are excluded **before** Finance, Dashboard and AI aggregation unless the caller has `hrms:payroll` or `hrms:confidential` | Manager HTTP assertions across all three surfaces match an independent non-payroll SQL aggregate; UI states the exclusion |
| P1-02 | Locked PO settlement rejects overpayment instead of clamping; exact minor units + expected-paid stale check; deterministic stock lock ordering in PO receipt and final invoice posting | Overpayment returns 400 with complete rollback; valid payout replays once; stale payout returns 409; reversed-order concurrent writers preserve both stock counts |

## Durable idempotency contract

Protected operations require `Idempotency-Key` matching `^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$` (8–128 characters). The server hashes `method:path:operation:canonical-json-payload` with SHA-256. Object keys are sorted; array order remains significant.

1. Authentication, CSRF, JSON/schema validation and operation-specific permission checks run before receipt lookup/replay. For example, refund still requires `sales:refund`, vendor payout `finance:write`, payroll payout `hrms:payroll`, and AI expense save `finance:write`.
2. One database transaction reserves `(tenant_id, key)` with `INSERT … ON CONFLICT DO NOTHING`, performs the business writes and audit records, and stores the JSON response/status. Concurrent claims wait on the unique key and then read the committed receipt.
3. Same key + same canonical request returns the stored status/body with `Idempotency-Replayed: true`. Same key + different operation/hash returns 409. Missing/malformed keys return 400.
4. A rejected business mutation rolls back both its writes and reservation. A corrected request can therefore reuse the key; a failed 404 lookup followed by a corrected post is tested.
5. Receipts receive a seven-day expiry. The worker invokes `opspilot_cleanup_expired_idempotency()` at most once per minute and deletes only **completed, expired** receipts; after deletion the key can be reused. If the worker is stopped, retention and replay protection fail safe by lasting longer, while immediate reuse of that old key remains blocked until cleanup.
6. The shared browser client generates a UUID when a protected call has no explicit key. It retries only an explicitly keyed or recognized protected financial mutation, at most once after a network failure or 5xx, using the identical key/body. It does not broadly retry non-idempotent business creation or 4xx responses. Non-saving AI extraction needs no key.

Replay comparison in tests parses JSON before deep equality; PostgreSQL `jsonb` object key order is not a response contract.

### Receipt least privilege

`opspilot_runtime` has table SELECT, INSERT only on reservation columns, and UPDATE only on `response_status,response_body,completed_at`. It cannot forge a completed INSERT, rewrite key/hash/tenant/expiry identity, or directly DELETE receipts. The cleanup function is pinned `SECURITY DEFINER SET search_path = pg_catalog, public`; PUBLIC execution and direct spend-helper execution are revoked. Receipt rows also use the tenant RLS policy.

## Ledger-derived project spend

The only spend source is `transactions` where `tenant_id` and `project_id` match, `status='posted'`, and `direction='debit'`. Credits, drafts and reversed pairs do not count as cost. `transactions.amount_cents > 0`, `projects.spent_cents >= 0`, and one reversal per original transaction are database invariants.

| Ledger event | Spend delta |
|---|---:|
| Insert posted project debit | `+amount_cents` |
| Insert credit / non-posted row | `0` |
| Non-posted debit becomes posted | `+amount_cents` |
| Posted debit becomes reversed or is deleted | `-amount_cents` |
| Posted debit changes amount | `new - old` |
| Posted debit moves between projects | Subtract old project and add new project in deterministic `(tenant_id, project_id)` order |
| Direct runtime INSERT with nonzero `projects.spent_cents` or UPDATE of that column | Rejected (`P0001`) |

`opspilot_sync_project_spend()` is a pinned `SECURITY DEFINER` trigger function; its adjustment helper and trigger functions are not executable directly by runtime/PUBLIC. The project protection trigger runs only at outer trigger depth, allowing the ledger trigger's signed adjustment while rejecting application/runtime writes. Project PATCH accepts only `entity,id,status` for project updates.

`0009` takes `SHARE ROW EXCLUSIVE` locks on `projects` and `transactions`, reconciles historical spend to posted debits, and installs triggers in the same migration. **Historical hand-entered spend is not an immutable ledger source and is overwritten by that reconciliation.** Export/review differences and post actual missing expenses as ledger entries before migration; the migration deliberately does not invent financial transactions. See the preflight in [Deployment](DEPLOYMENT.md).

## Settlement, payroll and CRM details

- **Invoices:** existing settlement arithmetic remains authoritative inside the document transaction; payment and refund posting now share the durable receipt transaction. Verified final state: paid `1000`, refunded `400`, balance `400`, customer net spend `600`, with one payment and one refund ledger entry.
- **Purchase orders:** `pay_vendor` locks the PO, verifies `expectedPaidCents` when supplied (409 on staleness), accepts exact `amountCents` (legacy decimal `amount` remains supported), rejects payment above balance (400), and enforces `paid + balance = total` in SQL. The browser sends the displayed paid/balance snapshot. The vendor row is not mutated or unnecessarily locked. PO goods receipt and invoice stock posting sort product/item locks identically.
- **Payroll:** a partial unique index permits at most one non-null `(tenant_id, transaction_id)` payroll posting; the payslip row lock and durable receipt serialize payout. Payroll remains a record/estimate, not a bank transfer or statutory filing.
- **Confidentiality:** Finance previously filtered payroll only from the returned transaction array after computing totals; Dashboard and AI also read all ledger rows. All three now filter SQL reads before aggregating for unauthorized roles and disclose `payrollExcluded` where applicable. This removes totals as a payroll side channel without giving non-HR users access to HR routes.
- **CRM:** conversion requires a supplied/stored valid email, locks the lead, and relies on the case-insensitive tenant/email index to arbitrate concurrent creates. Already-linked leads return their customer without duplicate audit events. CSV import no longer serializes the whole tenant; normalized emails plus `ON CONFLICT DO NOTHING` make preview-to-commit races skip conflicts and report actual inserted/skipped counts.

## Verification results

### Full native gate

`npm test` (with the production build running against the restricted runtime role):

| Suite | Result |
|---|---:|
| Existing unit + API + security + tenancy (`tests/opspilot.test.ts`) | **29 / 29** |
| Launch/worker (`tests/launch.test.ts`) | **6 / 6** |
| RLS, concurrent scope and receipt ACL/expiry (`tests/rls.test.ts`) | **7 / 7** |
| Financial integrity (`tests/financial.test.ts`) | **10 / 10** |
| Durable process-restart replay (`tests/financial-restart.test.ts`) | **1 / 1** |
| **Total** | **53 / 53** |

Notable adversarial/concurrency observations:

- 10 simultaneous manual-expense requests with semantically identical reordered JSON produced one ledger row, one audit row and nine replay headers.
- A 10-way concurrent financial replay and all module replay tests compare full parsed responses, not just row counts.
- Eight rounds of reversed-order PO/invoice stock writers left both test SKUs at `1008`, with no lost updates/deadlocks.
- Six simultaneous payroll payouts and four simultaneous project-expense reversals each posted exactly once.
- Restricted-runtime direct spend tampering failed; spend-helper invocation failed with SQLSTATE `42501`; forged receipt insert/update/delete failed with `42501`; cross-tenant receipt reads returned zero rows.
- A real committed HTTP expense was followed by `SIGKILL` of the Next process group and launch of a fresh server on the same DB. Replaying the same key/body returned HTTP 201 with the identical parsed response and replay header, one ledger row, and a receipt TTL of seven days; a changed payload returned 409.
- A short-lived completed fixture receipt was removed by the restricted runtime through the definer-only cleanup function; an HTTP mutation then reused the key and posted exactly one new transaction.

### Migration and schema rehearsal

On a newly created `*_demo` database:

1. `npm run db:migrate -- --grant-runtime` applied `0000`–`0009` (10 journal rows); running the same command again was a no-op and reapplied explicit grants safely.
2. Demo seed succeeded; a second seed returned `{ seeded: false }` without duplication. Demo project costs are now three explicit posted `Project Delivery` expenses (`74000000`, `41000000`, `46500000` cents), so project costs are also visible in workspace cash expenses.
3. Restricted-runtime `npm run worker -- --once` and `npm run metrics` succeeded.
4. Catalog: **40 application tables**, **33 with `tenant_id`**, **34 with RLS** (the additional table is per-user `notification_reads`), **0 unprotected tenant-ID tables**. The six global/root tables without tenant RLS remain `users`, `tenants`, `sessions`, `rate_windows`, `mail_jobs`, and `gateway_events`, subject to their separate controls.
5. Reconciliation query found zero project-spend drift across all projects. Demo project totals matched the three posted debits exactly.
6. Deliberately altering the disposable DB's migration journal hash caused the migrator to refuse further migration.
7. `npx drizzle-kit generate --name drift_probe` reported **“No schema changes, nothing to migrate”** and created no `0010` migration; TypeScript schema, snapshot `0009` and SQL agree.

### Static/build/dependency gates

- `npm run typecheck`, `npm run lint`, and `git diff --check`: pass.
- Secret-free clean production build (`env -u DATABASE_URL -u OPSPILOT_SECRET_KEY NEXT_TELEMETRY_DISABLED=1 npm run build`): **44 / 44** static pages generated.
- Production audit remains **0 vulnerabilities** (`npm audit --omit=dev --audit-level=low`); four moderate development-only Drizzle/esbuild transitive advisories remain documented under P0-02 without a force downgrade.

## Remaining boundaries / not claimed

- At this financial-integrity checkpoint, P0-06 remained open; it was subsequently implemented and verified in [the SQL reporting/pagination evidence](EVIDENCE_P0_06_REPORTING_2026-12-12.md). Neither report claims production-scale load evidence.
- Protected financial DB mutations are atomic with their receipts. This is not exactly-once SMTP, Stripe, banking, tax filing or external-AI delivery, and invoice/PO/customer creation outside the listed settlement mutations is not given a general idempotency guarantee.
- Browser client retry coverage is unit/integration-tested at the HTTP classification and server layers; real multi-browser double-click/offline/accessibility testing remains P2-03/P2-01 external work.
- Hosted session-pooler behavior, managed PG upgrades/PITR, encrypted off-site restore, container rehearsal, synthetic load/worker soak, structured observability, privacy export/delete, HR time rules, provider-lock separation and credential/encryption improvements remain open in `ENGINEERING_BACKLOG.md`.
