CREATE TABLE "upi_payment_claims" (
  "id" serial PRIMARY KEY NOT NULL,
  "tenant_id" integer NOT NULL,
  "plan" text NOT NULL,
  "amount_inr" integer NOT NULL,
  "reference" text NOT NULL,
  "note" text,
  "status" text DEFAULT 'pending' NOT NULL,
  "review_reason" text,
  "reviewed_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "upi_claims_plan_chk" CHECK ("plan" in ('starter','pro','business')),
  CONSTRAINT "upi_claims_amount_chk" CHECK ("amount_inr" > 0),
  CONSTRAINT "upi_claims_status_chk" CHECK ("status" in ('pending','verified','rejected')),
  CONSTRAINT "upi_claims_reviewed_chk" CHECK (("status" = 'pending' AND "reviewed_at" IS NULL) OR ("status" <> 'pending' AND "reviewed_at" IS NOT NULL))
);--> statement-breakpoint
ALTER TABLE "upi_payment_claims" ADD CONSTRAINT "upi_payment_claims_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "tenants"("id") ON DELETE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "upi_claims_reference_idx" ON "upi_payment_claims"("reference");--> statement-breakpoint
CREATE INDEX "upi_claims_tenant_idx" ON "upi_payment_claims"("tenant_id");--> statement-breakpoint
CREATE INDEX "upi_claims_status_idx" ON "upi_payment_claims"("status");--> statement-breakpoint
ALTER TABLE "upi_payment_claims" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "upi_payment_claims" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.opspilot_platform_data(p_hash text,p_kind text,p_tenant_id integer DEFAULT NULL,p_limit integer DEFAULT 50,p_offset integer DEFAULT 0,p_from timestamptz DEFAULT NULL,p_to timestamptz DEFAULT NULL,p_search text DEFAULT NULL,p_plan text DEFAULT NULL,p_status text DEFAULT NULL) RETURNS jsonb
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
  ELSIF p_kind='upi_claims' THEN
    SELECT count(*) INTO v_total FROM public.upi_payment_claims c JOIN public.tenants t ON t.id=c.tenant_id
      WHERE (p_tenant_id IS NULL OR c.tenant_id=p_tenant_id)
        AND (p_from IS NULL OR c.created_at>=p_from) AND (p_to IS NULL OR c.created_at<p_to)
        AND (p_status IS NULL OR c.status=p_status)
        AND (p_search IS NULL OR (c.reference ILIKE '%'||p_search||'%' OR t.name ILIKE '%'||p_search||'%'));
    SELECT coalesce(jsonb_agg(to_jsonb(x) ORDER BY x."createdAt" DESC,x.id DESC),'[]') INTO v_items FROM (
      SELECT c.id,c.tenant_id AS "tenantId",t.name AS "accountName",c.plan,c.amount_inr AS "amountInr",c.reference,c.note,c.status,
        c.review_reason AS "reviewReason",c.reviewed_at AS "reviewedAt",c.created_at AS "createdAt"
      FROM public.upi_payment_claims c JOIN public.tenants t ON t.id=c.tenant_id
      WHERE (p_tenant_id IS NULL OR c.tenant_id=p_tenant_id)
        AND (p_from IS NULL OR c.created_at>=p_from) AND (p_to IS NULL OR c.created_at<p_to)
        AND (p_status IS NULL OR c.status=p_status)
        AND (p_search IS NULL OR (c.reference ILIKE '%'||p_search||'%' OR t.name ILIKE '%'||p_search||'%'))
      ORDER BY c.created_at DESC,c.id DESC LIMIT p_limit OFFSET p_offset
    ) x; v:=jsonb_build_object('items',v_items,'total',v_total);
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
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_platform_data(text,text,integer,integer,integer,timestamptz,timestamptz,text,text,text) FROM PUBLIC;--> statement-breakpoint
CREATE FUNCTION public.opspilot_platform_review_upi_claim(p_hash text,p_claim_id integer,p_status text,p_reason text,p_admin_name text) RETURNS jsonb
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
        'maxUsers',v_plan.max_users,'maxWorkflows',v_plan.max_workflows,
        'aiTokenLimit',v_plan.ai_token_limit,'storageLimit',v_plan.storage_limit,
        'features',v_plan.features,'enabledModules',v_plan.enabled_modules),
      ai_token_limit=v_plan.ai_token_limit,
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
$$;--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_platform_review_upi_claim(text,integer,text,text,text) FROM PUBLIC;--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='opspilot_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT ON public.upi_payment_claims TO opspilot_runtime';
    EXECUTE 'GRANT USAGE ON SEQUENCE public.upi_payment_claims_id_seq TO opspilot_runtime';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_platform_data(text,text,integer,integer,integer,timestamptz,timestamptz,text,text,text) TO opspilot_runtime';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_platform_review_upi_claim(text,integer,text,text,text) TO opspilot_runtime';
  END IF;
END $$;
