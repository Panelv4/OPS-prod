# Deployment documentation

Do not deploy the historical ZIP or use its auto-bootstrap instructions. See [local setup](../ENVIRONMENT_SETUP.md), [proposed architecture](../PRODUCTION_ARCHITECTURE.md), [release gates](../PRODUCTION_READINESS.md), [staged runbook](../DEPLOYMENT_RUNBOOK.md) and [restore drill](../BACKUP_AND_RECOVERY.md). No production deployment has been performed or authorized.

**RLS upgrade requirement (0007–0008):** run `npm run db:migrate -- --grant-runtime` as `opspilot_migrator` before starting web/worker, keep runtime `NOBYPASSRLS`, and connect directly or through a **session** pooler. Transaction/statement pooling is not supported by the session-GUC binding; see [RLS evidence and deployment constraints](EVIDENCE_P0_01_RLS_2026-12-12.md).
