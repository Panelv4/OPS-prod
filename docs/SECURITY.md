# Security documentation

The evidence-bearing [security register](../SECURITY_AUDIT.md) replaces the claims in the archive. For the 2026-12-12 database hardening, see [P0-01 RLS implementation and adversarial evidence](EVIDENCE_P0_01_RLS_2026-12-12.md): all 32 tables carrying `tenant_id` plus notification receipts now enforce RLS under the restricted runtime role, with explicit request/worker scope and concurrent A/B tests. Global identity/root tables, the session-pooling requirement and the non-SQL-sandbox boundary are documented there.

The [financial integrity evidence](EVIDENCE_FINANCIAL_INTEGRITY_2026-12-12.md) covers migration `0009`: tenant-scoped financial replay receipts with column ACLs and definer-only expiry, trigger-owned project spend, atomic customer conversion, PO settlement/stock invariants, and payroll exclusion before Finance/Dashboard/AI aggregation. Receipt keys are not authentication credentials; normal session, CSRF and operation permissions are checked before replay.

See [release gates](../PRODUCTION_READINESS.md), [data-handling drafts](../PRIVACY_AND_DATA.md) and [incident procedures](../INCIDENT_RESPONSE.md). Use only synthetic data in isolated fixtures. Do not send credentials, dumps, personal records or raw request bodies with a report. This is not a certification or a guarantee of isolation.
