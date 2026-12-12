# P0-06 SQL reporting and bounded-list evidence · 2026-12-12

## Decision and scope

**Local P0-06 implementation gate: GREEN on synthetic PostgreSQL 16 fixtures.** Finance, Dashboard and deterministic AI business snapshots no longer transfer complete tenant tables to Node for filtering/aggregation. Customer-data and paid-launch approval remain **NO-GO** under `PRODUCTION_READINESS.md`; this is correctness/boundedness evidence, not a production load benchmark.

Prior slices: `7457644` (RLS) and `4160f1e` (financial integrity). This slice adds migration `0010_report_pagination.sql`, shared SQL report helpers, explicit Finance paging/UI, bounded Dashboard/AI previews, and `tests/reporting.test.ts`.

## What changed

| Surface | Previous behavior | Current contract |
|---|---|---|
| `GET /api/finance` | Read every ledger row, open invoice and open PO; summed, grouped and filtered in JavaScript | SQL `SUM FILTER`, monthly `GROUP BY`, ranked category rollups, open-document count/sum aggregates; independent paginated ledger/AR/AP queries with stable ID tie-breakers |
| Finance UI | Rendered the entire returned ledger; page/filter loads also refetched modal reference lists | 50-row pager for ledger, receivables and payables independently; project/document selector data loads separately from report page changes |
| `GET /api/dashboard` | Read complete transaction, invoice, customer, lead, employee, attendance, task, project and product tables | Scalar/grouped SQL KPIs, six-month ledger/customer groups, seven-stage lead groups, and a 25-row low-stock preview with exact total/truncation metadata; recent audit remains capped at 10 |
| AI business snapshot | Read all posted transactions and open invoices; several lists/counts were materialized as ID/row arrays | SQL totals/current month/top five categories/outlier debits; SQL counts plus bounded previews; every prompt/count uses exact totals rather than preview length |
| Payroll confidentiality | SQL predicate added by `4160f1e` | Same `canViewPayroll` predicate is passed into every shared ledger aggregate and verified at higher cardinality for Finance, Dashboard and AI |

### Finance pagination contract

Query parameters:

- `page`: ledger page, integer `1..10000`, default `1`.
- `receivablesPage`, `payablesPage`: independent AR/AP pages with the same bounds/default.
- `pageSize`: shared page size, integer `1..100`, default `50`.
- `direction`: `all | credit | debit`, default `all`.
- `category`: `all` or a trimmed 1–80 character exact category, default `all`.

Malformed/out-of-range values return 400. Responses retain `transactions`, `receivables`, `payables`, `summary`, `profitAndLoss`, and `monthlyReport`, and add `pagination`, `receivablesPagination`, and `payablesPagination`:

```json
{
  "page": 1,
  "pageSize": 50,
  "total": 180,
  "totalPages": 4,
  "hasNextPage": true,
  "hasPreviousPage": false
}
```

Filters affect only the ledger list/count. Summary, category and monthly reports always cover **all** authorized posted rows, not just the current page/filter. Receivable/payable summary cents similarly cover all open documents. Pages beyond the result set return an empty list with the real total metadata.

To bound chart/category payloads without dropping money:

- Finance returns the top 20 categories per direction plus one summed `Other` row when needed.
- Dashboard returns the top 12 expense categories plus summed `Other`.
- Finance monthly buckets remain complete and SQL-grouped; Dashboard requests only its displayed six-month range.

### Bounded AI facts and action safety

| AI fact | SQL-exact total/count | Maximum preview rows |
|---|---:|---:|
| Posted cash totals/current month/top expense categories | Full authorized ledger | 5 categories |
| Above-average debit outliers (`> 1.75 × AVG`) | Average computed over all authorized posted debits | 3 entries |
| Overdue invoices | All open overdue count + balance sum; all open receivables sum | 10 largest balances |
| Low-stock SKUs | All qualifying active product SKUs | 20 (zero-stock first) |
| Priority lead follow-ups | All qualifying active leads | 8 highest estimated value |
| Delayed/overdue/over-budget projects | All qualifying open projects | 20 earliest deadlines |
| Overdue tasks, active employees, pending leave, pending POs | SQL `COUNT(*)` | Scalar only |

AI responses add explicit counts/truncation fields in structured data and label partial previews in prose. **When more than 10 invoices are overdue, AI does not offer a bulk reminder confirmation built from only those 10 IDs.** The answer shows the exact full count/sum and directs per-invoice follow-up to Sales; complete small sets retain the existing confirmation workflow.

## Supporting indexes (`0010`)

Existing indexes such as `leads(tenant_id,stage)` and `transactions(tenant_id,transaction_date)` were retained rather than duplicated. Five targeted indexes were added:

- `transactions_list_page_idx (tenant_id, transaction_date, id)` — deterministic forward/reverse ledger paging (backward B-tree scan supplies `DESC,DESC`).
- `customers_tenant_created_idx (tenant_id, created_at)` — six-month acquisition/baseline counts.
- `invoices_open_report_idx (tenant_id, due_date, id) WHERE doc_type='invoice' AND balance_cents>0 AND status<>'cancelled'`.
- `purchase_orders_open_report_idx (tenant_id, expected_date, id) WHERE balance_cents>0 AND status<>'cancelled'`.
- `tasks_open_due_idx (tenant_id, due_date) WHERE status<>'done'`.

All SQL/schema/snapshot definitions agree; `drizzle-kit generate` reports no further changes.

## Executable evidence

Environment: Node `22.22.3`, PostgreSQL `16.16`, restricted `NOINHERIT NOBYPASSRLS opspilot_runtime`, private loopback fixture DB, no external AI/mail/payment calls.

`tests/reporting.test.ts` creates an isolated owner + manager workspace with:

- **180** ledger entries across 25 categories and more than the dashboard's six-month window, mixing income, expense, payroll, posted and reversed rows;
- **12** past-due invoices and **7** open POs created through their HTTP APIs;
- **30** active low-stock SKUs.

Four groups verify:

1. Default 50/max 100/invalid paging, independent ledger/AR/AP second pages without ID overlap, stable filtered page IDs against an independent SQL query, unchanged all-row summaries across pages/filters, category `Other` conservation, all-time monthly conservation, and exact open AR/AP totals.
2. Dashboard all-time/current-month KPI equivalence to independent SQL, exact six-month chart buckets, category conservation, customer acquisition, all five catalog indexes, and `{total:30,returned:25,truncated:true}` low-stock metadata.
3. AI 10-of-12 overdue preview with exact count, no partial bulk pending action, 20-of-30 stock preview, exact top-five expense ranking against independent SQL, and exact SQL-computed >1.75× average outlier rows.
4. Manager (no payroll permission) equivalence to independent non-payroll SQL across high-cardinality Finance, Dashboard and AI reads.

Combined native gate:

| Suite | Passed |
|---|---:|
| Original unit/API/security/tenancy | 29 / 29 |
| Launch/worker | 6 / 6 |
| RLS/receipt ACL | 7 / 7 |
| Financial integrity | 10 / 10 |
| SQL reporting/pagination | 4 / 4 |
| SIGKILL durable replay | 1 / 1 |
| **Total** | **57 / 57** |

A newly provisioned `*_demo` database applied `0000`–`0010` (**11** journal rows), accepted grants twice, seeded/reseeded idempotently, ran restricted worker/metrics, contained all five new indexes, and had zero project-spend drift. Typecheck, ESLint, `git diff --check`, and the secret-free **44/44** production build pass; production audit remains zero vulnerabilities.

## Remaining scale boundaries

- Offset pagination is bounded and correct, but very deep offsets are not a substitute for keyset/cursor pagination. The `page<=10000` guard caps pathological offsets; synthetic p50/p95/p99, memory and pool-saturation benchmarks remain P2-01.
- CRM, Projects, Sales, Procurement, Inventory, Documents and HRMS workspace list screens are outside P0-06's financial/report scope and still need their own cursor/page contracts before large-tenant scale claims (tracked as P2-04).
- Planner index selection depends on tenant cardinality/selectivity and managed PostgreSQL statistics. Catalog/index correctness is verified here; production `EXPLAIN ANALYZE` and load evidence are not claimed.
