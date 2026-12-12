ALTER TABLE "ai_messages" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "attendance_records" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "audit_logs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "billing_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "customer_communications" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "customers" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "document_versions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "documents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "employees" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "invoice_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "invoices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "leads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "leave_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspace_milestones" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "notification_reads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "notifications" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payroll_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "products" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "project_time" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "projects" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "purchase_order_items" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "purchase_orders" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "stock_movements" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "subscription_invoices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "task_comments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "tasks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "transactions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "vendors" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workflow_executions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workflows" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspace_activity" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "ai_messages" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer and user_id = nullif(current_setting('opspilot.user_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer and user_id = nullif(current_setting('opspilot.user_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "attendance_records" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "audit_logs" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "billing_events" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "customer_communications" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "customers" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "document_versions" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "documents" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "employees" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "invoice_items" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "invoices" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "leads" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "leave_requests" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "workspace_milestones" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "notification_reads" AS PERMISSIVE FOR ALL TO public USING (user_id = nullif(current_setting('opspilot.user_id', true), '')::integer and exists (select 1 from notifications n where n.id = notification_id and n.tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer)) WITH CHECK (user_id = nullif(current_setting('opspilot.user_id', true), '')::integer and exists (select 1 from notifications n where n.id = notification_id and n.tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer));--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "notifications" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "payroll_runs" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "products" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "project_time" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "projects" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "purchase_order_items" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "purchase_orders" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "stock_movements" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "subscription_invoices" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "task_comments" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "tasks" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "transactions" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "vendors" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "workflow_executions" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "workflows" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "workspace_activity" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
-- Narrow worker discovery: exposes due tenant IDs only, never another tenant's rows or payloads.
CREATE FUNCTION public.opspilot_due_workflow_tenants()
RETURNS TABLE(tenant_id integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $$
  SELECT w.tenant_id FROM public.workflow_executions w
  WHERE w.status IN ('queued','scheduled') AND w.run_after <= now()
  GROUP BY w.tenant_id ORDER BY min(w.run_after), min(w.id) LIMIT 32
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_due_workflow_tenants() FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='opspilot_runtime') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_due_workflow_tenants() TO opspilot_runtime';
  END IF;
END $$;
