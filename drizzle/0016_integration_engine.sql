ALTER TABLE "invoices" ADD COLUMN "fulfillment_status" text;--> statement-breakpoint
ALTER TABLE "invoices" ADD CONSTRAINT "invoices_fulfillment_chk" CHECK ("fulfillment_status" is null or "fulfillment_status" in ('unfulfilled','partial','fulfilled','cancelled','returned','unknown'));--> statement-breakpoint
CREATE TABLE "integrations" (
  "id" serial PRIMARY KEY NOT NULL, "tenant_id" integer NOT NULL, "provider" text NOT NULL, "name" text NOT NULL, "mode" text NOT NULL, "status" text DEFAULT 'active' NOT NULL,
  "webhook_token_hash" text, "webhook_token_ciphertext" text, "webhook_secret_ciphertext" text, "credentials_ciphertext" text, "credential_expires_at" timestamp with time zone, "base_url" text,
  "config" jsonb NOT NULL, "sync_interval_minutes" integer DEFAULT 0 NOT NULL, "next_sync_at" timestamp with time zone, "last_sync_at" timestamp with time zone, "last_error_code" text,
  "created_by_user_id" integer, "created_at" timestamp with time zone DEFAULT now() NOT NULL, "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "integrations_provider_chk" CHECK ("provider" in ('custom','shopify','woocommerce','csv')),
  CONSTRAINT "integrations_mode_chk" CHECK ("mode" in ('webhook','api','csv')),
  CONSTRAINT "integrations_status_chk" CHECK ("status" in ('active','disconnected')),
  CONSTRAINT "integrations_interval_chk" CHECK ("sync_interval_minutes" between 0 and 1440)
);--> statement-breakpoint
CREATE TABLE "integration_runs" (
  "id" serial PRIMARY KEY NOT NULL, "tenant_id" integer NOT NULL, "integration_id" integer NOT NULL, "source" text NOT NULL, "status" text DEFAULT 'queued' NOT NULL,
  "resource_index" integer DEFAULT 0 NOT NULL, "page" integer DEFAULT 1 NOT NULL, "cursor_ciphertext" text, "attempts" integer DEFAULT 0 NOT NULL,
  "run_after" timestamp with time zone DEFAULT now() NOT NULL, "lease_token" text, "lease_expires_at" timestamp with time zone, "last_error_code" text,
  "started_at" timestamp with time zone, "finished_at" timestamp with time zone, "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "integration_runs_source_chk" CHECK ("source" in ('manual','scheduled','csv')),
  CONSTRAINT "integration_runs_status_chk" CHECK ("status" in ('queued','running','completed','failed','cancelled')),
  CONSTRAINT "integration_runs_attempts_chk" CHECK ("attempts" >= 0 and "page" >= 1 and "resource_index" >= 0)
);--> statement-breakpoint
CREATE TABLE "integration_events" (
  "id" serial PRIMARY KEY NOT NULL, "tenant_id" integer NOT NULL, "integration_id" integer NOT NULL, "run_id" integer, "event_key" text NOT NULL, "event_type" text NOT NULL,
  "source" text NOT NULL, "row_number" integer, "payload_ciphertext" text, "payload_hash" text NOT NULL, "status" text DEFAULT 'queued' NOT NULL,
  "attempts" integer DEFAULT 0 NOT NULL, "max_attempts" integer DEFAULT 6 NOT NULL, "run_after" timestamp with time zone DEFAULT now() NOT NULL,
  "lease_token" text, "lease_expires_at" timestamp with time zone, "last_error_code" text, "processed_at" timestamp with time zone, "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "integration_events_source_chk" CHECK ("source" in ('webhook','api','csv')),
  CONSTRAINT "integration_events_status_chk" CHECK ("status" in ('queued','processing','processed','skipped','failed')),
  CONSTRAINT "integration_events_attempts_chk" CHECK ("attempts" >= 0 and "max_attempts" between 1 and 20)
);--> statement-breakpoint
CREATE TABLE "integration_objects" (
  "id" serial PRIMARY KEY NOT NULL, "tenant_id" integer NOT NULL, "integration_id" integer NOT NULL, "kind" text NOT NULL, "external_id" text NOT NULL,
  "local_id" integer NOT NULL, "version" text, "fingerprint" text, "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL, "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "integration_objects_kind_chk" CHECK ("kind" in ('customer','product','order','payment','refund','stock'))
);--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "integrations" ADD CONSTRAINT "integrations_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "users"("id") ON DELETE set null;--> statement-breakpoint
CREATE UNIQUE INDEX "integrations_tenant_pair" ON "integrations"("tenant_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "integrations_webhook_hash_idx" ON "integrations"("webhook_token_hash");--> statement-breakpoint
CREATE INDEX "integrations_tenant_idx" ON "integrations"("tenant_id");--> statement-breakpoint
CREATE INDEX "integrations_next_sync_idx" ON "integrations"("next_sync_at") WHERE "status"='active';--> statement-breakpoint
ALTER TABLE "integration_runs" ADD CONSTRAINT "integration_runs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "integration_runs" ADD CONSTRAINT "integration_runs_integration_id_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "integrations"("id") ON DELETE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "integration_runs_tenant_pair" ON "integration_runs"("tenant_id","id");--> statement-breakpoint
ALTER TABLE "integration_runs" ADD CONSTRAINT "integration_runs_integration_tenant_fk" FOREIGN KEY ("tenant_id","integration_id") REFERENCES "integrations"("tenant_id","id");--> statement-breakpoint
CREATE INDEX "integration_runs_tenant_idx" ON "integration_runs"("tenant_id","integration_id","created_at");--> statement-breakpoint
CREATE INDEX "integration_runs_due_idx" ON "integration_runs"("status","run_after");--> statement-breakpoint
ALTER TABLE "integration_events" ADD CONSTRAINT "integration_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "integration_events" ADD CONSTRAINT "integration_events_integration_id_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "integrations"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "integration_events" ADD CONSTRAINT "integration_events_run_id_integration_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "integration_runs"("id") ON DELETE set null;--> statement-breakpoint
ALTER TABLE "integration_events" ADD CONSTRAINT "integration_events_integration_tenant_fk" FOREIGN KEY ("tenant_id","integration_id") REFERENCES "integrations"("tenant_id","id");--> statement-breakpoint
ALTER TABLE "integration_events" ADD CONSTRAINT "integration_events_run_tenant_fk" FOREIGN KEY ("tenant_id","run_id") REFERENCES "integration_runs"("tenant_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_events_key_idx" ON "integration_events"("integration_id","event_key");--> statement-breakpoint
CREATE INDEX "integration_events_tenant_idx" ON "integration_events"("tenant_id","integration_id","created_at");--> statement-breakpoint
CREATE INDEX "integration_events_due_idx" ON "integration_events"("status","run_after");--> statement-breakpoint
CREATE INDEX "integration_events_run_idx" ON "integration_events"("tenant_id","run_id");--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_integration_id_integrations_id_fk" FOREIGN KEY ("integration_id") REFERENCES "integrations"("id") ON DELETE cascade;--> statement-breakpoint
ALTER TABLE "integration_objects" ADD CONSTRAINT "integration_objects_integration_tenant_fk" FOREIGN KEY ("tenant_id","integration_id") REFERENCES "integrations"("tenant_id","id");--> statement-breakpoint
CREATE UNIQUE INDEX "integration_objects_external_idx" ON "integration_objects"("integration_id","kind","external_id");--> statement-breakpoint
CREATE INDEX "integration_objects_tenant_idx" ON "integration_objects"("tenant_id","integration_id","kind");--> statement-breakpoint
ALTER TABLE "integrations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "integration_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "integration_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "integration_objects" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "integrations" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "integration_runs" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "integration_events" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "integration_objects" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE FUNCTION public.opspilot_integration_webhook_route(p_hash text) RETURNS TABLE(integration_id integer,tenant_id integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog,public AS $$
BEGIN
  IF p_hash IS NULL OR p_hash !~ '^[0-9a-f]{64}$' THEN RETURN; END IF;
  RETURN QUERY SELECT i.id,i.tenant_id FROM public.integrations i JOIN public.tenants t ON t.id=i.tenant_id
    WHERE i.webhook_token_hash=p_hash AND i.status='active' AND i.mode<>'csv' AND t.lifecycle_status='active' AND NOT t.platform_suspended;
END;
$$;--> statement-breakpoint
CREATE FUNCTION public.opspilot_due_integration_tenants() RETURNS TABLE(tenant_id integer)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog,public AS $$
BEGIN
  RETURN QUERY SELECT DISTINCT x.tenant_id FROM (
    SELECT e.tenant_id FROM public.integration_events e JOIN public.integrations i ON i.id=e.integration_id AND i.status='active'
      WHERE (e.status='queued' AND e.run_after<=now()) OR (e.status='processing' AND e.lease_expires_at<now())
    UNION SELECT r.tenant_id FROM public.integration_runs r JOIN public.integrations i ON i.id=r.integration_id AND i.status='active'
      WHERE (r.status='queued' AND r.run_after<=now()) OR (r.status='running' AND r.lease_expires_at<now())
    UNION SELECT i.tenant_id FROM public.integrations i WHERE i.status='active' AND i.mode='api' AND i.sync_interval_minutes>0 AND i.next_sync_at<=now()
  ) x JOIN public.tenants t ON t.id=x.tenant_id WHERE t.lifecycle_status='active' AND NOT t.platform_suspended ORDER BY 1;
END;
$$;--> statement-breakpoint
CREATE FUNCTION public.opspilot_cleanup_integration_events() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog,public AS $$
DECLARE n integer;
BEGIN
  DELETE FROM public.integration_events WHERE created_at<now()-interval '30 days' AND status IN ('processed','skipped','failed');
  GET DIAGNOSTICS n=ROW_COUNT;
  DELETE FROM public.integration_runs WHERE created_at<now()-interval '30 days' AND status IN ('completed','failed','cancelled');
  RETURN n;
END;
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_integration_webhook_route(text) FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_due_integration_tenants() FROM PUBLIC;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_cleanup_integration_events() FROM PUBLIC;--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='opspilot_runtime') THEN
    EXECUTE 'GRANT SELECT,INSERT,UPDATE ON public.integrations,public.integration_runs,public.integration_events,public.integration_objects TO opspilot_runtime';
    EXECUTE 'GRANT DELETE ON public.invoice_items TO opspilot_runtime';
    EXECUTE 'GRANT USAGE ON SEQUENCE public.integrations_id_seq,public.integration_runs_id_seq,public.integration_events_id_seq,public.integration_objects_id_seq TO opspilot_runtime';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_integration_webhook_route(text),public.opspilot_due_integration_tenants(),public.opspilot_cleanup_integration_events() TO opspilot_runtime';
  END IF;
END $$;
