# Deployment documentation

Do not deploy the historical ZIP or use its auto-bootstrap instructions. See [local setup](../ENVIRONMENT_SETUP.md), [proposed architecture](../PRODUCTION_ARCHITECTURE.md), [release gates](../PRODUCTION_READINESS.md), [staged runbook](../DEPLOYMENT_RUNBOOK.md) and [restore drill](../BACKUP_AND_RECOVERY.md). No production deployment has been performed or authorized.

**RLS/privacy upgrade requirement (0007–0011):** run `npm run db:migrate -- --grant-runtime` as `opspilot_migrator` before starting web/worker, keep runtime `NOBYPASSRLS`, and connect directly or through a **session** pooler. Transaction/statement pooling is not supported by the session-GUC binding; see [RLS evidence and deployment constraints](EVIDENCE_P0_01_RLS_2026-12-12.md), [financial integrity evidence](EVIDENCE_FINANCIAL_INTEGRITY_2026-12-12.md) and [P0-07 privacy lifecycle evidence](EVIDENCE_P0_07_PRIVACY_LIFECYCLE_2026-12-12.md).

## Mandatory preflight for `0009_financial_integrity`

Use a synthetic/staging copy first. Take and verify a restorable backup, stop web/worker writes for a short maintenance window, and run the following read-only checks as the migration/operator role. **Every violation count must be zero** before applying `0009`; PostgreSQL will otherwise reject the new constraint/index and roll back the journaled migration.

```sql
WITH duplicate_customer_emails AS (
  SELECT tenant_id, lower(email) FROM customers
  GROUP BY tenant_id, lower(email) HAVING count(*) > 1
), invalid_purchase_orders AS (
  SELECT id FROM purchase_orders
  WHERE total_cents < 0 OR paid_cents < 0 OR balance_cents < 0
     OR paid_cents + balance_cents <> total_cents
), invalid_transactions AS (
  SELECT id FROM transactions WHERE amount_cents <= 0
), negative_legacy_spend AS (
  SELECT id FROM projects WHERE spent_cents < 0
), duplicate_payroll_postings AS (
  SELECT tenant_id, transaction_id FROM payroll_runs
  WHERE transaction_id IS NOT NULL
  GROUP BY tenant_id, transaction_id HAVING count(*) > 1
), duplicate_reversals AS (
  SELECT tenant_id, reversal_of_id FROM transactions
  WHERE reversal_of_id IS NOT NULL
  GROUP BY tenant_id, reversal_of_id HAVING count(*) > 1
)
SELECT 'duplicate_customer_emails' AS check_name, count(*) AS violations FROM duplicate_customer_emails
UNION ALL SELECT 'invalid_purchase_orders', count(*) FROM invalid_purchase_orders
UNION ALL SELECT 'invalid_transactions', count(*) FROM invalid_transactions
UNION ALL SELECT 'negative_legacy_spend', count(*) FROM negative_legacy_spend
UNION ALL SELECT 'duplicate_payroll_postings', count(*) FROM duplicate_payroll_postings
UNION ALL SELECT 'duplicate_reversals', count(*) FROM duplicate_reversals;
```

Resolve duplicates/invalid rows explicitly with the business owner; do not drop audit/financial history to make a migration pass. Preserve case-insensitive customer-email uniqueness when merging CRM records.

### Review the intentional project-spend reconciliation

Before `0009`, `projects.spent_cents` could be typed independently of the ledger. `0009` locks `projects` and `transactions` in `SHARE ROW EXCLUSIVE` mode and replaces each project's value with the sum of its **posted debit** ledger entries. It does not invent backfill transactions. Export and review this report first:

```sql
SELECT tenant_id, project_id, code, legacy_spent_cents, ledger_spent_cents,
       ledger_spent_cents - legacy_spent_cents AS change_cents
FROM (
  SELECT p.tenant_id, p.id AS project_id, p.code,
         p.spent_cents AS legacy_spent_cents,
         COALESCE(SUM(t.amount_cents) FILTER (
           WHERE t.status = 'posted' AND t.direction = 'debit'
         ), 0)::bigint AS ledger_spent_cents
  FROM projects p
  LEFT JOIN transactions t
    ON t.tenant_id = p.tenant_id AND t.project_id = p.id
  GROUP BY p.tenant_id, p.id, p.code, p.spent_cents
) reconciliation
WHERE legacy_spent_cents IS DISTINCT FROM ledger_spent_cents
ORDER BY tenant_id, project_id;
```

If a nonzero difference is legitimate historical cost, have the finance owner reconcile it to existing posted project debits (or an explicitly approved, correctly dated accounting adjustment) before cutover. Do not blindly create a second cash expense when the cost is already in the ledger. After `0009`, allocate project expenses through Finance/approved settlement flows; project PATCH no longer accepts arbitrary spend.

## Privacy lifecycle upgrade (`0011_privacy_lifecycle`)

Use the same synthetic-copy backup/maintenance-window discipline as `0009`. `0011` adds lifecycle columns/checks to `tenants` and `users`, nullable user/tenant/recipient-hash routing to `mail_jobs`, the migrator-only `workspace_purge_receipts` table, and narrowly scoped lifecycle/mail/self-scrub/purge functions. Existing rows default to active accounts/workspaces with null closure/tombstone fields, satisfying the new checks; there is no financial backfill in `0011`.

- Legacy queued mail has null routing columns. Before any SMTP send, the worker decrypts one claimed job and calls `opspilot_mail_delivery_allowed`; stale legacy jobs for deleted accounts, inactive memberships/workspaces or revoked invitations are suppressed/scrubbed rather than delivered on legacy assumptions.
- Runtime receives `EXECUTE` only on the reviewed invitation, due-workflow, mail-eligibility and GUC-checked self-notification scrub helpers. It receives **no** notification `UPDATE`, purge `EXECUTE` or receipt-table privilege. Final purge remains a separate operator action ([Privacy operations](PRIVACY_OPERATIONS.md)).
- Do not rename a seeded `*_demo` database to evade safety checks. Runtime production config rejects `*_demo` DSNs, and the migrator refuses seeded demo slugs under `NODE_ENV=production`. The public `/demo` walkthrough is tab-local fictional data and needs no seed.

## Operational health upgrade (`0012_operational_health`)

`0012` adds the non-tenant `worker_heartbeats` control-plane table, three status/timestamp indexes on bounded-window mail/workflow/webhook health history plus a heartbeat-time index, an aggregate-only `opspilot_operational_queue_snapshot()` function and a fixed-retention `opspilot_prune_worker_heartbeats()` function. There is no financial/business-record backfill; legacy failed workflow rows with null `completed_at` receive a capped persisted retry-marker timestamp so recent failures remain visible in the 24-hour window. Reapply `--grant-runtime`: the serving role needs explicit heartbeat `SELECT/INSERT/UPDATE` and execution on both reviewed functions; it receives no heartbeat `DELETE`, and both functions are revoked from `PUBLIC`. New workers require this migration before startup. Schedule index-creation write locks during the maintenance window on large existing tables. See [operations telemetry and health](OBSERVABILITY.md) for token, threshold and monitoring rollout.

## Cutover and verification

1. Apply `npm run db:migrate -- --grant-runtime` once in the migrator-only environment. Never give migrator credentials to web/worker. Re-running the command verifies journal hashes and reapplies reviewed runtime grants. `0010` adds five report/pagination indexes, `0011` adds lifecycle/FK/helper definitions, `0012` adds heartbeat/indexed-health definitions, and `0013` retires queued signup verification mail/tokens; schedule their table-write locks with the same maintenance window on large legacy tables.
2. Verify all **14** journal entries exist and runtime remains `NOINHERIT NOBYPASSRLS` with no schema/database CREATE privilege. On the fresh P0-08 catalog there are **42** public tables: **35** carry `tenant_id`, comprising **33** tenant-owned RLS tables plus exactly two reviewed non-RLS control-plane exceptions (`mail_jobs`, `workspace_purge_receipts`); user-scoped `notification_reads` brings total RLS-enabled tables to **34**. Non-tenant `worker_heartbeats` is a restricted control-plane table and does not change the tenant-owned RLS contract. Verify rather than assume:

   ```sql
   SELECT count(*) AS journals FROM drizzle.__drizzle_migrations;

   SELECT c.relname
   FROM pg_class c
   JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r'
     AND EXISTS (
       SELECT 1 FROM pg_attribute a
       WHERE a.attrelid = c.oid AND a.attname = 'tenant_id'
         AND a.attnum > 0 AND NOT a.attisdropped
     )
     AND NOT c.relrowsecurity
   ORDER BY c.relname;

   SELECT
     has_function_privilege('opspilot_runtime',
       'public.opspilot_purge_closed_workspace(integer,text,text,text)', 'EXECUTE')
       AS runtime_can_purge,
     has_table_privilege('opspilot_runtime', 'public.notifications', 'UPDATE')
       AS runtime_can_update_notifications,
     has_table_privilege('opspilot_runtime',
       'public.workspace_purge_receipts', 'SELECT') AS runtime_can_read_receipts,
     has_table_privilege('opspilot_runtime',
       'public.worker_heartbeats', 'DELETE') AS runtime_can_delete_heartbeats;
   ```

   The first catalog query must return only `mail_jobs` and `workspace_purge_receipts`; every privilege in the second query must be `false`. Separately confirm runtime `EXECUTE` is `true` for `opspilot_operational_queue_snapshot()` and `opspilot_prune_worker_heartbeats()`, and `PUBLIC` has no execute ACL item for either.

3. Verify project drift is zero:

   ```sql
   SELECT count(*) AS drifted_projects
   FROM projects p
   WHERE p.spent_cents <> COALESCE((
     SELECT SUM(t.amount_cents) FROM transactions t
     WHERE t.tenant_id = p.tenant_id AND t.project_id = p.id
       AND t.status = 'posted' AND t.direction = 'debit'
   ), 0);
   ```

4. Start web and worker with runtime-only credentials. The worker performs completed/expired receipt cleanup every minute and prunes old heartbeat rows at startup. Check `/api/health`, `npm run health:worker` and (when `OPSPILOT_HEALTH_TOKEN` is configured) Bearer-authenticated `/api/health/operations`; do not treat an open TCP port as readiness. Keep runtime receipt column grants narrow; do not grant table-wide INSERT/UPDATE/DELETE on `idempotency_keys`.
5. Run the complete native API/financial/RLS/reporting/privacy/observability gates against an isolated `*_test` fixture, including export stream failure/cancellation, ownership/membership races, guarded purge, canary log redaction, pool deadlines and worker stale/stuck/failure/recovery transitions. Then perform the authorized browser, load, encrypted off-site/PITR recovery and managed-PostgreSQL checks before considering real customer data.
6. For an approved closure, follow [Privacy operations](PRIVACY_OPERATIONS.md): never add a runtime tenant-delete route/cron or treat the 30-day grace date as automatic statutory-retention clearance.
