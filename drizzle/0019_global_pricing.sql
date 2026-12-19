-- Global pricing, currency conversion and subscription terms (0019).
-- Only new objects: snapshots stop at 0015; 0016-0018 are hand-written.

CREATE TABLE "exchange_rates" (
	"currency" text PRIMARY KEY NOT NULL,
	"rate" numeric(18, 8) NOT NULL,
	"fetched_at" timestamp with time zone NOT NULL,
	"source" text NOT NULL,
	CONSTRAINT "exchange_rates_value_chk" CHECK (length("exchange_rates"."currency") = 3 and upper("exchange_rates"."currency") = "exchange_rates"."currency" and "exchange_rates"."rate" > 0)
);
--> statement-breakpoint
CREATE TABLE "pricing_overrides" (
	"id" serial PRIMARY KEY NOT NULL,
	"scope_type" text NOT NULL,
	"scope_value" text NOT NULL,
	"plan_id" text NOT NULL,
	"currency" text NOT NULL,
	"amount_minor" integer NOT NULL,
	"active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "pricing_overrides_scope_chk" CHECK ("pricing_overrides"."scope_type" in ('country','region') and length("pricing_overrides"."scope_value") between 2 and 16 and upper("pricing_overrides"."scope_value") = "pricing_overrides"."scope_value"),
	CONSTRAINT "pricing_overrides_amount_chk" CHECK ("pricing_overrides"."amount_minor" >= 0),
	CONSTRAINT "pricing_overrides_currency_chk" CHECK (length("pricing_overrides"."currency") = 3 and upper("pricing_overrides"."currency") = "pricing_overrides"."currency")
);
--> statement-breakpoint
CREATE UNIQUE INDEX "pricing_overrides_scope_plan_idx" ON "pricing_overrides" USING btree ("scope_type","scope_value","plan_id");--> statement-breakpoint
CREATE INDEX "pricing_overrides_plan_idx" ON "pricing_overrides" USING btree ("plan_id");--> statement-breakpoint
ALTER TABLE "platform_settings" DROP CONSTRAINT "platform_settings_singleton_chk";--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "rounding_rules" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD COLUMN "pricing_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_settings" ADD CONSTRAINT "platform_settings_singleton_chk" CHECK ("platform_settings"."id" = 1 and "platform_settings"."trial_days" between 0 and 365 and "platform_settings"."pricing_version" >= 1);--> statement-breakpoint
ALTER TABLE "platform_plans" ADD COLUMN "inr_price" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_plans" ADD COLUMN "max_clients" integer DEFAULT 3 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_plans" ADD COLUMN "max_active_projects" integer DEFAULT 2 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_plans" ADD COLUMN "ai_ops_per_month" integer DEFAULT 10 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_plans" ADD COLUMN "automation_execs_per_month" integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "platform_plans" ADD CONSTRAINT "platform_plan_pricing_chk" CHECK ("platform_plans"."inr_price" >= 0 and "platform_plans"."max_clients" >= 0 and "platform_plans"."max_active_projects" >= 0 and "platform_plans"."ai_ops_per_month" >= 0 and "platform_plans"."automation_execs_per_month" >= 0);--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "billing_currency" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "billing_country" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "agreed_price_minor" integer;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "exchange_rate_used" numeric(18, 8);--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "exchange_rate_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "pricing_version" integer;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "ai_ops_used" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "ai_ops_month" text DEFAULT '' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "automation_execs_used" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "automation_execs_month" text DEFAULT '' NOT NULL;--> statement-breakpoint
--> statement-breakpoint
-- Catalog seed: centralized USD base prices + India INR prices + plan entitlements.
UPDATE "platform_plans" SET
  "usd_cents" = v.usd, "inr_price" = v.inr, "max_users" = v.users, "max_clients" = v.clients,
  "max_active_projects" = v.projects, "max_workflows" = v.workflows, "ai_token_limit" = v.aitokens,
  "ai_ops_per_month" = v.aiops, "automation_execs_per_month" = v.autoexecs, "storage_limit" = v.storage,
  "features" = v.features, "updated_at" = now()
FROM (VALUES
  ('community', 0,    0,    1,   3,   2,   5,   50000,    10,   20,    52428800,     '["1 user, 3 clients, 2 active projects","50 MB storage","Basic CRM, project management, invoicing & dashboard","10 AI operations/month","20 automation executions/month"]'::jsonb),
  ('starter',   3900, 999,  3,   20,  10,  15,   150000,  100,   500,  2147483648,   '["3 users, 20 clients, 10 active projects","2 GB storage","CRM & sales pipeline, quotes, invoices, expenses","Basic finance, automation & reports","100 AI operations/month","500 automation executions/month"]'::jsonb),
  ('pro',       7900, 1999, 10,  100, 40,  50,   500000,  500,   2500, 10737418240,  '["10 users, 100 clients, 40 active projects","10 GB storage","Full CRM, advanced invoicing & collections","Finance ledger, project budgets & advanced reporting","Advanced automation & OpsPilot Intelligence","500 AI operations/month","2,500 automation executions/month"]'::jsonb),
  ('business',  14900, 3999, 25,  500, 150, 100,  1000000, 2000,  10000, 53687091200, '["25 users, 500 clients, 150 active projects","50 GB storage","All Growth features","Advanced permissions, workflows & analytics","Priority support","2,000 AI operations/month","10,000 automation executions/month"]'::jsonb)
) AS v(id, usd, inr, users, clients, projects, workflows, aitokens, aiops, autoexecs, storage, features)
WHERE "platform_plans"."id" = v.id;
--> statement-breakpoint
-- UPI activation: include the new entitlement keys and lock the agreed terms
-- (amount recorded on the claim, INR, India) at verification time.
CREATE OR REPLACE FUNCTION public.opspilot_platform_review_upi_claim(p_hash text,p_claim_id integer,p_status text,p_reason text,p_admin_name text) RETURNS jsonb
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog,public AS $$
DECLARE
  v_claim public.upi_payment_claims%ROWTYPE;
  v_plan public.platform_plans%ROWTYPE;
  v_tenant public.tenants%ROWTYPE;
  v_started timestamp;
  v_expires timestamp;
  v_reason text := nullif(btrim(coalesce(p_reason,'')),'');
BEGIN
  IF NOT public.opspilot_platform_authorized(p_hash) THEN
    RETURN jsonb_build_object('error','Platform authorization required');
  END IF;
  IF p_status NOT IN ('verified','rejected') THEN
    RETURN jsonb_build_object('error','Invalid review status');
  END IF;
  IF p_status='rejected' AND (v_reason IS NULL OR length(v_reason)<8) THEN
    RETURN jsonb_build_object('error','Rejection reason must be at least 8 characters');
  END IF;
  SELECT * INTO v_claim FROM public.upi_payment_claims WHERE id=p_claim_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','Payment claim not found'); END IF;
  IF v_claim.status<>'pending' THEN RETURN jsonb_build_object('error','Payment claim already reviewed'); END IF;
  SELECT * INTO v_tenant FROM public.tenants WHERE id=v_claim.tenant_id FOR UPDATE;
  IF NOT FOUND THEN RETURN jsonb_build_object('error','Account not found'); END IF;
  IF p_status='verified' THEN
    SELECT * INTO v_plan FROM public.platform_plans WHERE id=v_claim.plan;
    IF NOT FOUND OR NOT v_plan.active THEN RETURN jsonb_build_object('error','Plan is not available'); END IF;
  END IF;
  UPDATE public.upi_payment_claims
    SET status=p_status, review_reason=v_reason, reviewed_at=(now() AT TIME ZONE 'UTC')
    WHERE id=p_claim_id;
  IF p_status='verified' THEN
    v_started := (now() AT TIME ZONE 'UTC');
    v_expires := v_started + make_interval(days => v_plan.duration_days);
    UPDATE public.tenants SET
      plan=v_claim.plan,
      subscription_status='active',
      subscription_started_at=v_started,
      paid_through=v_expires,
      trial_ends_at=NULL,
      subscription_duration_days=v_plan.duration_days,
      renewal_mode='manual',
      manual_override=TRUE,
      subscription_source='manual',
      billing_status='active',
      plan_entitlements=jsonb_build_object(
        'planId',v_plan.id,'usdCents',v_plan.usd_cents,'durationDays',v_plan.duration_days,
        'maxUsers',v_plan.max_users,'maxClients',v_plan.max_clients,'maxActiveProjects',v_plan.max_active_projects,
        'maxWorkflows',v_plan.max_workflows,
        'aiTokenLimit',v_plan.ai_token_limit,'aiOpsPerMonth',v_plan.ai_ops_per_month,
        'automationExecsPerMonth',v_plan.automation_execs_per_month,'storageLimit',v_plan.storage_limit,
        'features',v_plan.features,'enabledModules',v_plan.enabled_modules),
      ai_token_limit=v_plan.ai_token_limit,
      billing_currency='INR',
      billing_country='IN',
      agreed_price_minor=(v_claim.amount_inr * 100),
      exchange_rate_used=NULL,
      exchange_rate_at=NULL,
      pricing_version=(SELECT pricing_version FROM public.platform_settings WHERE id=1),
      updated_at=(now() AT TIME ZONE 'UTC')
    WHERE id=v_claim.tenant_id;
    INSERT INTO public.billing_events(tenant_id,previous_plan,new_plan,amount_inr,description,actor_name)
      VALUES (v_claim.tenant_id, v_tenant.plan, v_claim.plan, v_claim.amount_inr,
        'UPI payment verified · reference '||v_claim.reference,
        coalesce(nullif(p_admin_name,''),'Platform administrator'));
  END IF;
  RETURN jsonb_build_object('id',v_claim.id,'status',p_status,'tenantId',v_claim.tenant_id,
    'accountName',v_tenant.name,'plan',v_claim.plan,'amountInr',v_claim.amount_inr,'reference',v_claim.reference);
END;
$$;
