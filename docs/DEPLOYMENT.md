# Deployment documentation

Do not deploy the historical ZIP or use its auto-bootstrap instructions. See [local setup](../ENVIRONMENT_SETUP.md), [proposed architecture](../PRODUCTION_ARCHITECTURE.md), [release gates](../PRODUCTION_READINESS.md), [staged runbook](../DEPLOYMENT_RUNBOOK.md) and [restore drill](../BACKUP_AND_RECOVERY.md). No production deployment has been performed or authorized.

**RLS upgrade requirement (0007–0009):** run `npm run db:migrate -- --grant-runtime` as `opspilot_migrator` before starting web/worker, keep runtime `NOBYPASSRLS`, and connect directly or through a **session** pooler. Transaction/statement pooling is not supported by the session-GUC binding; see [RLS evidence and deployment constraints](EVIDENCE_P0_01_RLS_2026-12-12.md) and [financial integrity evidence](EVIDENCE_FINANCIAL_INTEGRITY_2026-12-12.md).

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

## Cutover and verification

1. Apply `npm run db:migrate -- --grant-runtime` once in the migrator-only environment. Never give migrator credentials to web/worker. Re-running the command verifies journal hashes and reapplies reviewed runtime grants. `0010` adds five report/pagination indexes; schedule its short table-write locks with the same maintenance window on large legacy tables.
2. Verify all 11 journal entries exist, all 33 `tenant_id` tables have `relrowsecurity=true`, and runtime remains `NOINHERIT NOBYPASSRLS` with no schema/database CREATE privilege.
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

4. Start web and worker with runtime-only credentials. The worker performs completed/expired receipt cleanup every minute; monitor worker health so receipt retention does not grow without bound. Keep runtime receipt column grants narrow; do not grant table-wide INSERT/UPDATE/DELETE on `idempotency_keys`.
5. Run the native API/financial/RLS gates against an isolated staging fixture and perform the authorized browser, load, backup/restore and managed-postgreSQL checks before considering real customer data.
