CREATE TABLE "platform_revenue" (
	"invoice_key_hash" text PRIMARY KEY NOT NULL,
	"occurred_at" timestamp with time zone NOT NULL,
	"amount_cents" integer NOT NULL,
	"refunded_cents" integer DEFAULT 0 NOT NULL,
	"currency" text NOT NULL,
	"plan" text NOT NULL,
	CONSTRAINT "platform_revenue_amount_chk" CHECK ("platform_revenue"."amount_cents" >= 0 and "platform_revenue"."refunded_cents" between 0 and "platform_revenue"."amount_cents")
);
--> statement-breakpoint
CREATE INDEX "platform_revenue_date_idx" ON "platform_revenue" USING btree ("occurred_at");--> statement-breakpoint
INSERT INTO public.platform_revenue (invoice_key_hash,occurred_at,amount_cents,refunded_cents,currency,plan)
SELECT encode(sha256(convert_to(i.invoice_id,'UTF8')),'hex'),i.created_at,i.amount_cents,i.refunded_cents,i.currency,i.plan FROM public.subscription_invoices i
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Explicit platform erasure is separate from the migrator-only workspace grace-period purge.
CREATE FUNCTION public.opspilot_platform_delete_account(p_hash text,p_tenant_id integer,p_confirmation text,p_reason text) RETURNS boolean
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path TO pg_catalog,public AS $$
DECLARE v_t public.tenants%ROWTYPE; v_admin integer; v_users integer[]; v_hashes text[];
BEGIN
  IF NOT public.opspilot_platform_authorized(p_hash) THEN RAISE EXCEPTION 'Platform authorization required' USING ERRCODE='42501'; END IF;
  SELECT admin_id INTO v_admin FROM public.platform_sessions WHERE token_hash=p_hash;
  SELECT * INTO v_t FROM public.tenants WHERE id=p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION 'Account not found' USING ERRCODE='P0002'; END IF;
  IF p_confirmation <> 'DELETE '||v_t.slug THEN RAISE EXCEPTION 'Confirmation does not match' USING ERRCODE='22023'; END IF;
  IF length(trim(coalesce(p_reason,'')))<8 THEN RAISE EXCEPTION 'A deletion reason is required' USING ERRCODE='22023'; END IF;
  IF v_t.legal_hold THEN RAISE EXCEPTION 'Account is under legal hold' USING ERRCODE='P0001'; END IF;
  IF v_t.stripe_customer_id IS NOT NULL AND coalesce(v_t.provider_status,v_t.billing_status) NOT IN ('canceled','cancelled','incomplete_expired') THEN
    RAISE EXCEPTION 'Cancel the provider subscription before permanent deletion' USING ERRCODE='P0001';
  END IF;
  SELECT array_agg(um.user_id),array_agg(encode(sha256(convert_to(lower(u.email),'UTF8')),'hex')) INTO v_users,v_hashes
  FROM public.workspace_members um JOIN public.users u ON u.id=um.user_id
  WHERE um.tenant_id=p_tenant_id AND u.account_status='active' AND NOT EXISTS (SELECT 1 FROM public.workspace_members other WHERE other.user_id=um.user_id AND other.tenant_id<>p_tenant_id);
  UPDATE public.mail_jobs mj SET payload=NULL,recipient_hash=NULL,user_id=NULL,tenant_id=NULL,status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,finished_at=coalesce(finished_at,now()) WHERE mj.tenant_id=p_tenant_id;
  IF coalesce(array_length(v_users,1),0)>0 THEN
    UPDATE public.mail_jobs mj SET payload=NULL,recipient_hash=NULL,user_id=NULL,tenant_id=NULL,status=CASE WHEN mj.status='queued' THEN 'cancelled' ELSE mj.status END,finished_at=coalesce(mj.finished_at,now()) WHERE mj.user_id=ANY(v_users) OR mj.recipient_hash=ANY(v_hashes);
    DELETE FROM public.sessions s WHERE s.user_id=ANY(v_users);
    UPDATE public.workspace_invitations wi SET status='revoked' WHERE wi.status='pending' AND lower(wi.email) IN (SELECT lower(u.email) FROM public.users u WHERE u.id=ANY(v_users));
    UPDATE public.users u SET email='deleted-'||u.id||'@users.deleted.invalid',full_name='Deleted user',phone=NULL,avatar_url=NULL,password_hash='',email_verified=false,verification_token_hash=NULL,verification_expires_at=NULL,reset_token_hash=NULL,reset_token_expires_at=NULL,notification_prefs='{"inApp":false,"email":false,"invoiceAlerts":false,"leadAlerts":false,"stockAlerts":false,"hrAlerts":false,"taskAlerts":false,"automationAlerts":false}'::jsonb,last_login_at=NULL,account_status='deleted',deleted_at=clock_timestamp(),updated_at=clock_timestamp() WHERE u.id=ANY(v_users);
  END IF;
  DELETE FROM public.transactions WHERE tenant_id=p_tenant_id;
  DELETE FROM public.purchase_orders WHERE tenant_id=p_tenant_id;
  DELETE FROM public.invoices WHERE tenant_id=p_tenant_id;
  DELETE FROM public.subscription_invoices WHERE tenant_id=p_tenant_id;
  PERFORM set_config('opspilot.purge_tenant_id',p_tenant_id::text,true);
  DELETE FROM public.tenants WHERE id=p_tenant_id;
  INSERT INTO public.workspace_purge_receipts(tenant_id,slug_sha256,approval_ref,purged_by) VALUES(p_tenant_id,encode(sha256(convert_to(v_t.slug,'UTF8')),'hex'),'platform-admin:'||v_admin||':'||p_tenant_id,'platform-admin:'||v_admin) ON CONFLICT DO NOTHING;
  PERFORM set_config('opspilot.purge_tenant_id','',true);
  RETURN true;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_platform_delete_account(text,integer,text,text) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON TABLE public.platform_revenue FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='opspilot_runtime') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_platform_delete_account(text,integer,text,text) TO opspilot_runtime';
  END IF;
END $$;
