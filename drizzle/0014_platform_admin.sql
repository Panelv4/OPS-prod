CREATE TABLE "platform_admins" (
	"id" serial PRIMARY KEY NOT NULL,
	"email" text NOT NULL,
	"full_name" text NOT NULL,
	"password_hash" text NOT NULL,
	"role" text DEFAULT 'administrator' NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_login_at" timestamp with time zone,
	CONSTRAINT "platform_admins_email_unique" UNIQUE("email"),
	CONSTRAINT "platform_admin_role_chk" CHECK ("platform_admins"."role" in ('owner','administrator'))
);
--> statement-breakpoint
CREATE TABLE "platform_audit_logs" (
	"id" serial PRIMARY KEY NOT NULL,
	"admin_id" integer,
	"admin_email" text NOT NULL,
	"admin_name" text NOT NULL,
	"tenant_id" integer,
	"tenant_name" text,
	"action" text NOT NULL,
	"before" jsonb,
	"after" jsonb,
	"reason" text,
	"ip_address" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "platform_plans" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"usd_cents" integer NOT NULL,
	"duration_days" integer DEFAULT 30 NOT NULL,
	"max_users" integer NOT NULL,
	"max_workflows" integer NOT NULL,
	"ai_token_limit" integer NOT NULL,
	"storage_limit" bigint NOT NULL,
	"features" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"enabled_modules" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "platform_plan_values_chk" CHECK ("platform_plans"."id" in ('community','starter','pro','business','custom') and "platform_plans"."usd_cents" >= 0 and "platform_plans"."duration_days" between 1 and 3650 and "platform_plans"."max_users" between 1 and 100000 and "platform_plans"."max_workflows" between 0 and 100000 and "platform_plans"."ai_token_limit" between 0 and 1000000000 and "platform_plans"."storage_limit" between 0 and 1099511627776)
);
--> statement-breakpoint
CREATE TABLE "platform_sessions" (
	"id" serial PRIMARY KEY NOT NULL,
	"admin_id" integer NOT NULL,
	"token_hash" text NOT NULL,
	"csrf_token" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ip_address" text,
	"user_agent" text,
	CONSTRAINT "platform_sessions_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "platform_settings" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"registration_enabled" boolean DEFAULT true NOT NULL,
	"maintenance_mode" boolean DEFAULT false NOT NULL,
	"announcement_enabled" boolean DEFAULT false NOT NULL,
	"announcement" text DEFAULT '' NOT NULL,
	"trial_days" integer DEFAULT 14 NOT NULL,
	"default_plan" text DEFAULT 'community' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_by_admin_id" integer,
	CONSTRAINT "platform_settings_singleton_chk" CHECK ("platform_settings"."id" = 1 and "platform_settings"."trial_days" between 0 and 365)
);
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "stripe_subscription_id" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "primary_owner_user_id" integer;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "subscription_status" text DEFAULT 'free' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "subscription_source" text DEFAULT 'legacy' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "manual_override" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "subscription_started_at" timestamp;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "trial_ends_at" timestamp;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "subscription_duration_days" integer;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "renewal_mode" text DEFAULT 'none' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "price_override_cents" integer;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "provider_plan" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "provider_status" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "provider_paid_through" timestamp;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "plan_entitlements" jsonb;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "platform_suspended" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "suspended_at" timestamp;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "suspension_reason" text;--> statement-breakpoint
ALTER TABLE "platform_audit_logs" ADD CONSTRAINT "platform_audit_logs_admin_id_platform_admins_id_fk" FOREIGN KEY ("admin_id") REFERENCES "public"."platform_admins"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_sessions" ADD CONSTRAINT "platform_sessions_admin_id_platform_admins_id_fk" FOREIGN KEY ("admin_id") REFERENCES "public"."platform_admins"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_updated_by_admin_id_platform_admins_id_fk" FOREIGN KEY ("updated_by_admin_id") REFERENCES "public"."platform_admins"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "platform_audit_tenant_idx" ON "platform_audit_logs" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "platform_audit_admin_idx" ON "platform_audit_logs" USING btree ("admin_id","created_at");--> statement-breakpoint
CREATE INDEX "platform_audit_created_idx" ON "platform_audit_logs" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "platform_sessions_admin_idx" ON "platform_sessions" USING btree ("admin_id");--> statement-breakpoint
CREATE INDEX "platform_sessions_expiry_idx" ON "platform_sessions" USING btree ("expires_at");--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_primary_owner_user_id_users_id_fk" FOREIGN KEY ("primary_owner_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "tenants_primary_owner_idx" ON "tenants" USING btree ("primary_owner_user_id");--> statement-breakpoint
CREATE INDEX "tenants_subscription_status_idx" ON "tenants" USING btree ("subscription_status");--> statement-breakpoint
CREATE INDEX "tenants_created_at_idx" ON "tenants" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_platform_subscription_chk" CHECK ("tenants"."subscription_status" in ('free','trial','active','past_due','expired','cancelled','suspended','complimentary') and "tenants"."subscription_source" in ('legacy','provider','manual') and "tenants"."renewal_mode" in ('none','auto','manual'));--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_platform_price_chk" CHECK ("tenants"."price_override_cents" is null or "tenants"."price_override_cents" >= 0);--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_platform_duration_chk" CHECK ("tenants"."subscription_duration_days" is null or "tenants"."subscription_duration_days" between 1 and 3650);--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_platform_suspension_chk" CHECK (("tenants"."platform_suspended" = false and "tenants"."suspended_at" is null) or ("tenants"."platform_suspended" = true and "tenants"."suspended_at" is not null));--> statement-breakpoint
INSERT INTO public.platform_settings (id) VALUES (1) ON CONFLICT DO NOTHING;
--> statement-breakpoint
INSERT INTO public.platform_plans (id,name,usd_cents,duration_days,max_users,max_workflows,ai_token_limit,storage_limit,features,enabled_modules,active) VALUES
('community','Free',0,30,5,5,50000,52428800,'["5 included seats","5 workflows","50 MiB versioned files","50,000 AI usage units/month"]','["dashboard","crm","sales","finance","hrms","inventory","procurement","projects","documents","ai","automations","reports"]',true),
('starter','Starter',2900,30,10,15,150000,262144000,'["10 included seats","15 workflows","250 MiB versioned files","150,000 AI usage units/month"]','["dashboard","crm","sales","finance","hrms","inventory","procurement","projects","documents","ai","automations","reports"]',true),
('pro','Growth',5900,30,20,50,500000,786432000,'["20 included seats","50 workflows","750 MiB versioned files","500,000 AI usage units/month"]','["dashboard","crm","sales","finance","hrms","inventory","procurement","projects","documents","ai","automations","reports"]',true),
('business','Scale',11900,30,30,100,1000000,1572864000,'["30 included seats","100 workflows","1500 MiB versioned files","1,000,000 AI usage units/month"]','["dashboard","crm","sales","finance","hrms","inventory","procurement","projects","documents","ai","automations","reports"]',true),
('custom','Custom',0,30,30,100,1000000,1572864000,'[]','["dashboard","crm","sales","finance","hrms","inventory","procurement","projects","documents","ai","automations","reports"]',false)
ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE public.tenants t SET primary_owner_user_id = o.user_id FROM (
  SELECT DISTINCT ON (m.tenant_id) m.tenant_id,m.user_id FROM public.workspace_members m
  JOIN public.users u ON u.id=m.user_id AND u.account_status='active'
  WHERE m.role='owner' AND m.status='active' ORDER BY m.tenant_id,m.id
) o WHERE o.tenant_id=t.id;
--> statement-breakpoint
UPDATE public.tenants t SET
  subscription_status=CASE WHEN t.billing_status IN ('canceled','cancelled') THEN 'cancelled'
    WHEN t.billing_status='past_due' THEN 'past_due'
    WHEN t.billing_status IN ('trialing','trial') THEN CASE WHEN t.paid_through IS NOT NULL AND t.paid_through <= now() AT TIME ZONE 'UTC' THEN 'expired' ELSE 'trial' END
    WHEN t.plan='community' THEN 'free'
    WHEN t.paid_through IS NULL THEN CASE WHEN t.stripe_customer_id IS NOT NULL THEN 'expired' ELSE 'free' END
    WHEN t.paid_through <= now() AT TIME ZONE 'UTC' THEN 'expired' ELSE 'active' END,
  subscription_source=CASE WHEN t.stripe_customer_id IS NOT NULL THEN 'provider' ELSE 'legacy' END,
  subscription_started_at=CASE WHEN t.plan <> 'community' AND t.paid_through IS NOT NULL THEN t.created_at ELSE NULL END,
  provider_plan=CASE WHEN t.stripe_customer_id IS NOT NULL THEN t.plan ELSE NULL END,
  provider_status=CASE WHEN t.stripe_customer_id IS NOT NULL THEN t.billing_status ELSE NULL END,
  provider_paid_through=CASE WHEN t.stripe_customer_id IS NOT NULL THEN t.paid_through ELSE NULL END,
  renewal_mode=CASE WHEN t.stripe_customer_id IS NOT NULL AND t.billing_status IN ('active','trialing') THEN 'auto' ELSE 'none' END,
  plan_entitlements=jsonb_build_object('planId',p.id,'usdCents',p.usd_cents,'durationDays',p.duration_days,'maxUsers',p.max_users,'maxWorkflows',p.max_workflows,'aiTokenLimit',p.ai_token_limit,'storageLimit',p.storage_limit,'features',p.features,'enabledModules',p.enabled_modules)
FROM public.platform_plans p WHERE p.id=CASE WHEN t.plan='custom' THEN 'custom' ELSE t.plan END;
--> statement-breakpoint
-- Resolve expiry at read time, so no scheduler or cached UI can extend access.
CREATE FUNCTION public.opspilot_account_status(p_suspended boolean,p_status text,p_plan text,p_paid_through timestamp,p_trial_ends timestamp,p_now timestamp DEFAULT (now() AT TIME ZONE 'UTC')) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE WHEN p_suspended THEN 'suspended'
    WHEN p_status IN ('free','past_due','expired','cancelled','suspended') THEN p_status
    WHEN p_status='trial' THEN CASE WHEN coalesce(p_trial_ends,p_paid_through) IS NOT NULL AND coalesce(p_trial_ends,p_paid_through) <= p_now THEN 'expired' WHEN p_plan='community' THEN 'free' ELSE 'trial' END
    WHEN p_status='complimentary' THEN CASE WHEN p_paid_through IS NOT NULL AND p_paid_through <= p_now THEN 'expired' WHEN p_plan='community' THEN 'free' ELSE 'complimentary' END
    WHEN p_status='active' THEN CASE WHEN p_plan='community' THEN 'free' WHEN p_paid_through IS NULL OR p_paid_through <= p_now THEN 'expired' ELSE 'active' END
    ELSE 'free' END
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_account_status(boolean,text,text,timestamp,timestamp,timestamp) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.opspilot_platform_audit_readonly() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'Platform audit entries are immutable'; END; $$;
--> statement-breakpoint
CREATE TRIGGER platform_audit_no_change BEFORE UPDATE OR DELETE ON public.platform_audit_logs FOR EACH ROW EXECUTE FUNCTION public.opspilot_platform_audit_readonly();
--> statement-breakpoint
CREATE TRIGGER platform_audit_no_truncate BEFORE TRUNCATE ON public.platform_audit_logs FOR EACH STATEMENT EXECUTE FUNCTION public.opspilot_platform_audit_readonly();
--> statement-breakpoint
-- Global tenant data is available only to an unexpired, explicitly authorized platform session.
CREATE FUNCTION public.opspilot_platform_authorized(p_hash text) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog,public AS $$
  SELECT EXISTS (SELECT 1 FROM public.platform_sessions s JOIN public.platform_admins a ON a.id=s.admin_id
    WHERE s.token_hash=p_hash AND length(p_hash)=64 AND a.active AND s.expires_at>now()
      AND s.last_seen_at>now()-interval '30 minutes')
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_platform_authorized(text) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.opspilot_platform_data(p_hash text,p_kind text,p_tenant_id integer DEFAULT NULL,p_limit integer DEFAULT 50,p_offset integer DEFAULT 0,p_from timestamptz DEFAULT NULL,p_to timestamptz DEFAULT NULL,p_search text DEFAULT NULL,p_plan text DEFAULT NULL,p_status text DEFAULT NULL) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog,public AS $$
DECLARE v jsonb; v_total integer; v_items jsonb;
BEGIN
  IF NOT public.opspilot_platform_authorized(p_hash) THEN RAISE EXCEPTION 'Platform authorization required' USING ERRCODE='42501'; END IF;
  IF p_limit NOT BETWEEN 1 AND 100 OR p_offset < 0 OR p_offset>1000000 THEN RAISE EXCEPTION 'Invalid pagination'; END IF;
  IF p_kind='usage' THEN
    SELECT jsonb_build_object('seats', (SELECT count(*) FROM public.workspace_members m WHERE (p_tenant_id IS NULL OR m.tenant_id=p_tenant_id) AND m.status='active'),
      'workflows', (SELECT count(*) FROM public.workflows w WHERE p_tenant_id IS NULL OR w.tenant_id=p_tenant_id),
      'storageBytes', (SELECT coalesce(sum(v.size_bytes),0) FROM public.document_versions v WHERE p_tenant_id IS NULL OR v.tenant_id=p_tenant_id),
      'documents', (SELECT count(*) FROM public.documents d WHERE p_tenant_id IS NULL OR d.tenant_id=p_tenant_id),
      'aiTokens', (SELECT coalesce(sum(t.ai_tokens_used),0) FROM public.tenants t WHERE p_tenant_id IS NULL OR t.id=p_tenant_id),
      'apiCalls', (SELECT coalesce(sum(t.api_calls_count),0) FROM public.tenants t WHERE p_tenant_id IS NULL OR t.id=p_tenant_id)) INTO v;
  ELSIF p_kind='conversions' THEN
    SELECT jsonb_build_object('count',(SELECT count(DISTINCT i.tenant_id) FROM public.subscription_invoices i JOIN public.tenants t ON t.id=i.tenant_id)) INTO v;
  ELSIF p_kind='members' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id),'[]') INTO v FROM (
      SELECT m.id,m.user_id AS "userId",u.full_name AS name,u.email,m.role,m.status,m.created_at AS "joinedAt",u.last_login_at AS "lastLoginAt"
      FROM public.workspace_members m JOIN public.users u ON u.id=m.user_id WHERE m.tenant_id=p_tenant_id ORDER BY m.id LIMIT p_limit OFFSET p_offset
    ) x;
  ELSIF p_kind='logins' THEN
    SELECT count(*) INTO v_total FROM public.audit_logs a WHERE a.tenant_id=p_tenant_id AND a.action='auth.login' AND (p_from IS NULL OR a.created_at>=p_from) AND (p_to IS NULL OR a.created_at<p_to);
    SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id DESC),'[]') INTO v_items FROM (
      SELECT a.id,a.user_id AS "userId",a.actor_name AS "actorName",a.ip_address AS "ipAddress",a.created_at AS "createdAt"
      FROM public.audit_logs a WHERE a.tenant_id=p_tenant_id AND a.action='auth.login' AND (p_from IS NULL OR a.created_at>=p_from) AND (p_to IS NULL OR a.created_at<p_to)
      ORDER BY a.id DESC LIMIT p_limit OFFSET p_offset
    ) x; v:=jsonb_build_object('items',v_items,'total',v_total);
  ELSIF p_kind='billing_history' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.id DESC),'[]') INTO v FROM (
      SELECT b.id,b.previous_plan AS "previousPlan",b.new_plan AS "newPlan",b.amount_inr AS "amountInr",b.description,b.actor_name AS "actorName",b.created_at AS "createdAt"
      FROM public.billing_events b WHERE b.tenant_id=p_tenant_id ORDER BY b.id DESC LIMIT p_limit OFFSET p_offset
    ) x;
  ELSIF p_kind='payments' THEN
    SELECT count(*) INTO v_total FROM public.subscription_invoices i JOIN public.tenants t ON t.id=i.tenant_id
      WHERE (p_tenant_id IS NULL OR i.tenant_id=p_tenant_id) AND (p_from IS NULL OR i.created_at>=p_from) AND (p_to IS NULL OR i.created_at<p_to)
        AND (p_plan IS NULL OR i.plan=p_plan) AND (p_search IS NULL OR (i.invoice_id ILIKE '%'||p_search||'%' OR t.name ILIKE '%'||p_search||'%'))
        AND (p_status IS NULL OR (p_status='paid' AND i.refunded_cents=0) OR (p_status='refunded' AND i.refunded_cents>=i.amount_cents) OR (p_status='partial' AND i.refunded_cents>0 AND i.refunded_cents<i.amount_cents));
    SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x."createdAt" DESC,x."invoiceId"),'[]') INTO v_items FROM (
      SELECT i.invoice_id AS "invoiceId",i.tenant_id AS "tenantId",t.name AS "accountName",i.subscription_id AS "subscriptionId",i.charge_id AS "chargeId",i.plan,i.amount_cents AS "amountCents",i.refunded_cents AS "refundedCents",i.currency,i.period_end AS "periodEnd",i.created_at AS "createdAt",
        CASE WHEN i.refunded_cents>=i.amount_cents THEN 'refunded' WHEN i.refunded_cents>0 THEN 'partial' ELSE 'paid' END AS status
      FROM public.subscription_invoices i JOIN public.tenants t ON t.id=i.tenant_id
      WHERE (p_tenant_id IS NULL OR i.tenant_id=p_tenant_id) AND (p_from IS NULL OR i.created_at>=p_from) AND (p_to IS NULL OR i.created_at<p_to)
        AND (p_plan IS NULL OR i.plan=p_plan) AND (p_search IS NULL OR (i.invoice_id ILIKE '%'||p_search||'%' OR t.name ILIKE '%'||p_search||'%'))
        AND (p_status IS NULL OR (p_status='paid' AND i.refunded_cents=0) OR (p_status='refunded' AND i.refunded_cents>=i.amount_cents) OR (p_status='partial' AND i.refunded_cents>0 AND i.refunded_cents<i.amount_cents))
      ORDER BY i.created_at DESC,i.invoice_id LIMIT p_limit OFFSET p_offset
    ) x; v:=jsonb_build_object('items',v_items,'total',v_total);
  ELSIF p_kind='activity_summary' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.module),'[]') INTO v FROM (
      SELECT ''::text AS day,a.module,sum(a.requests)::bigint AS requests FROM public.workspace_activity a
      WHERE (p_tenant_id IS NULL OR a.tenant_id=p_tenant_id) AND (p_from IS NULL OR a.day>=to_char(p_from AT TIME ZONE 'UTC','YYYY-MM-DD')) AND (p_to IS NULL OR a.day<to_char(p_to AT TIME ZONE 'UTC','YYYY-MM-DD'))
      GROUP BY a.module ORDER BY a.module
    ) x;
  ELSIF p_kind='activity' THEN
    SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x.day,x.module),'[]') INTO v FROM (
      SELECT a.day,a.module,sum(a.requests)::bigint AS requests FROM public.workspace_activity a
      WHERE (p_tenant_id IS NULL OR a.tenant_id=p_tenant_id) AND (p_from IS NULL OR a.day>=to_char(p_from AT TIME ZONE 'UTC','YYYY-MM-DD')) AND (p_to IS NULL OR a.day<to_char(p_to AT TIME ZONE 'UTC','YYYY-MM-DD'))
      GROUP BY a.day,a.module ORDER BY a.day,a.module LIMIT p_limit OFFSET p_offset
    ) x;
  ELSE RAISE EXCEPTION 'Unknown platform data kind'; END IF;
  RETURN v;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_platform_data(text,text,integer,integer,integer,timestamptz,timestamptz,text,text,text) FROM PUBLIC;
--> statement-breakpoint
-- Revoke runtime access to any accidentally created platform role; only explicit DB grants below are needed.
REVOKE ALL ON TABLE public.platform_admins,public.platform_sessions,public.platform_audit_logs,public.platform_settings,public.platform_plans FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='opspilot_runtime') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_account_status(boolean,text,text,timestamp,timestamp,timestamp) TO opspilot_runtime';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_platform_authorized(text) TO opspilot_runtime';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_platform_data(text,text,integer,integer,integer,timestamptz,timestamptz,text,text,text) TO opspilot_runtime';
  END IF;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.opspilot_due_workflow_tenants() RETURNS TABLE(tenant_id integer)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path TO pg_catalog,public AS $$
  SELECT w.tenant_id FROM public.workflow_executions w JOIN public.tenants t ON t.id=w.tenant_id
  WHERE t.lifecycle_status='active' AND NOT t.platform_suspended AND w.status IN ('queued','scheduled') AND w.run_after<=now()
  GROUP BY w.tenant_id ORDER BY min(w.run_after),min(w.id) LIMIT 32
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.opspilot_mail_delivery_allowed(p_kind text,p_email text,p_user_id integer,p_tenant_id integer) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path TO pg_catalog,public AS $$
DECLARE v_email text:=lower(trim(p_email));
BEGIN
  IF p_kind='verification' THEN RETURN false; END IF;
  IF p_kind='invitation' THEN RETURN EXISTS (SELECT 1 FROM public.workspace_invitations i JOIN public.tenants t ON t.id=i.tenant_id WHERE i.email=v_email AND i.status='pending' AND i.expires_at>now() AND t.lifecycle_status='active' AND NOT t.platform_suspended AND (p_tenant_id IS NULL OR i.tenant_id=p_tenant_id)); END IF;
  IF p_kind='recovery' THEN RETURN p_tenant_id IS NULL AND EXISTS (SELECT 1 FROM public.users u WHERE u.account_status='active' AND u.email=v_email AND (p_user_id IS NULL OR u.id=p_user_id) AND u.reset_token_hash IS NOT NULL AND u.reset_token_expires_at>now()); END IF;
  IF p_kind NOT IN ('notification','billing') THEN RETURN false; END IF;
  IF p_tenant_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id=p_tenant_id AND t.lifecycle_status='active' AND NOT t.platform_suspended) THEN RETURN false; END IF;
  RETURN EXISTS (SELECT 1 FROM public.users u JOIN public.workspace_members m ON m.user_id=u.id AND m.status='active' JOIN public.tenants t ON t.id=m.tenant_id AND t.lifecycle_status='active' AND NOT t.platform_suspended WHERE u.account_status='active' AND u.email=v_email AND (p_user_id IS NULL OR u.id=p_user_id) AND (p_tenant_id IS NULL OR m.tenant_id=p_tenant_id));
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_due_workflow_tenants() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.opspilot_mail_delivery_allowed(text,text,integer,integer) FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN IF EXISTS (SELECT FROM pg_roles WHERE rolname='opspilot_runtime') THEN
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_due_workflow_tenants() TO opspilot_runtime';
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_mail_delivery_allowed(text,text,integer,integer) TO opspilot_runtime';
END IF; END $$;
