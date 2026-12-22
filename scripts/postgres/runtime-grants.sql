-- Opt-in after migrations, on the dedicated OpsPilot DB as its schema migrator.
-- No default privileges: new tables and new destructive operations require review.
BEGIN;
SET LOCAL search_path TO pg_catalog, public;
DO $$ BEGIN
  IF current_user <> 'opspilot_migrator'
    OR NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'opspilot_runtime' AND rolcanlogin
      AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls))
    OR EXISTS (SELECT FROM pg_auth_members WHERE member = 'opspilot_runtime'::regrole)
    OR EXISTS (SELECT FROM pg_tables WHERE schemaname = 'public' AND tableowner <> current_user)
    OR has_schema_privilege('opspilot_runtime', 'public', 'CREATE')
    OR has_database_privilege('opspilot_runtime', current_database(), 'CREATE') THEN
    RAISE EXCEPTION 'Unexpected database ownership or runtime role provisioning';
  END IF;
END $$;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM opspilot_runtime;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM opspilot_runtime;
GRANT SELECT, INSERT ON
  ai_messages, attendance_records, audit_logs, billing_events, customer_communications,
  customers, document_versions, documents, employees, gateway_events, invoice_items,
  invoices, leads, leave_requests, mail_jobs, notification_reads, notifications,
  payroll_runs, products, project_time, projects, purchase_order_items, purchase_orders,
  rate_windows, sessions, stock_movements, subscription_invoices, task_comments, tasks,
  tenants, transactions, users, vendors, workflow_executions, workflows, workspace_activity,
  workspace_invitations, workspace_members, workspace_milestones,
  integrations, integration_runs, integration_events, integration_objects,
  upi_payment_claims
TO opspilot_runtime;
GRANT SELECT ON idempotency_keys TO opspilot_runtime;
GRANT INSERT (tenant_id, key, operation, request_hash, created_by_user_id, expires_at)
  ON idempotency_keys TO opspilot_runtime;
GRANT UPDATE (response_status, response_body, completed_at)
  ON idempotency_keys TO opspilot_runtime;
GRANT UPDATE ON
  ai_messages, attendance_records, customers, documents, employees, invoices, leads,
  leave_requests, mail_jobs, payroll_runs, products, projects, purchase_order_items,
  purchase_orders, rate_windows, subscription_invoices, tasks, tenants, transactions,
  users, workflow_executions, workflows, workspace_activity, workspace_invitations, workspace_members,
  integrations, integration_runs, integration_events, integration_objects
TO opspilot_runtime;
GRANT DELETE ON invoice_items, customers, documents, leads, mail_jobs, notification_reads, rate_windows, sessions, tasks, workflows TO opspilot_runtime;
GRANT SELECT, INSERT, UPDATE ON worker_heartbeats TO opspilot_runtime;
-- Global pricing tables (0020): public localized pricing + admin overrides/rates.
GRANT SELECT, INSERT, UPDATE, DELETE ON exchange_rates, pricing_overrides TO opspilot_runtime;
-- Global platform identities/settings are control-plane tables, never exposed by customer APIs.
GRANT SELECT, INSERT, UPDATE ON platform_admins, platform_sessions, platform_settings, platform_plans TO opspilot_runtime;
GRANT DELETE ON platform_sessions TO opspilot_runtime;
-- Audit is append-only even if a runtime credential is compromised.
GRANT SELECT, INSERT ON platform_audit_logs TO opspilot_runtime;
-- Anonymized accounting totals are append/update only; no tenant/user identifier is stored.
GRANT SELECT, INSERT, UPDATE ON platform_revenue TO opspilot_runtime;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_operational_queue_snapshot() TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_prune_worker_heartbeats() TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_due_workflow_tenants() TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_claim_invitation(text, text) TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_cleanup_expired_idempotency() TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_integration_webhook_route(text) TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_due_integration_tenants() TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_cleanup_integration_events() TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_revoke_invitations_for_email(text) TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_mail_delivery_allowed(text, text, integer, integer) TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_scrub_own_notifications(integer, integer) TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_account_status(boolean,text,text,timestamp,timestamp,timestamp) TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_platform_authorized(text) TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_platform_data(text,text,integer,integer,integer,timestamptz,timestamptz,text,text,text) TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_platform_review_upi_claim(text,integer,text,text,text) TO opspilot_runtime;
GRANT EXECUTE ON FUNCTION opspilot_platform_delete_account(text,integer,text,text) TO opspilot_runtime;
REVOKE ALL ON FUNCTION opspilot_purge_closed_workspace(integer, text, text, text) FROM opspilot_runtime;
COMMIT;
