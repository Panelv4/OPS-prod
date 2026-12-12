CREATE TABLE "workspace_purge_receipts" (
	"receipt_id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" integer NOT NULL,
	"slug_sha256" text NOT NULL,
	"approval_ref" text NOT NULL,
	"purged_by" text NOT NULL,
	"purged_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "workspace_purge_receipts_tenant_id_unique" UNIQUE("tenant_id")
);
--> statement-breakpoint
ALTER TABLE "mail_jobs" ADD COLUMN "recipient_hash" text;--> statement-breakpoint
ALTER TABLE "mail_jobs" ADD COLUMN "user_id" integer;--> statement-breakpoint
ALTER TABLE "mail_jobs" ADD COLUMN "tenant_id" integer;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "lifecycle_status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "closure_requested_at" timestamp;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "purge_after" timestamp;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "closure_requested_by" integer;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "legal_hold" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "account_status" text DEFAULT 'active' NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "deleted_at" timestamp;--> statement-breakpoint
ALTER TABLE "mail_jobs" ADD CONSTRAINT "mail_jobs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "mail_jobs" ADD CONSTRAINT "mail_jobs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_closure_requested_by_users_id_fk" FOREIGN KEY ("closure_requested_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "mail_recipient_idx" ON "mail_jobs" USING btree ("recipient_hash","status");--> statement-breakpoint
CREATE INDEX "mail_tenant_idx" ON "mail_jobs" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "tenants_closing_purge_idx" ON "tenants" USING btree ("lifecycle_status","purge_after") WHERE "tenants"."lifecycle_status" = 'closing';--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_lifecycle_chk" CHECK (("tenants"."lifecycle_status" = 'active' and "tenants"."closure_requested_at" is null and "tenants"."purge_after" is null) or ("tenants"."lifecycle_status" = 'closing' and "tenants"."closure_requested_at" is not null and "tenants"."purge_after" > "tenants"."closure_requested_at"));--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_account_lifecycle_chk" CHECK (("users"."account_status" = 'active' and "users"."deleted_at" is null) or ("users"."account_status" = 'deleted' and "users"."deleted_at" is not null));--> statement-breakpoint
-- Closing workspaces never accept an outstanding invitation.
CREATE OR REPLACE FUNCTION public.opspilot_claim_invitation(p_token_hash text, p_email text)
RETURNS TABLE(tenant_id integer, role text)
LANGUAGE sql VOLATILE SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $$
  UPDATE public.workspace_invitations AS i
  SET status = 'accepted'
  WHERE i.token_hash = p_token_hash
    AND length(p_token_hash) = 64
    AND i.email = lower(trim(p_email))
    AND i.status = 'pending'
    AND i.expires_at > now()
    AND EXISTS (
      SELECT 1 FROM public.tenants t
      WHERE t.id = i.tenant_id AND t.lifecycle_status = 'active'
    )
  RETURNING i.tenant_id, i.role
$$;
--> statement-breakpoint
-- Due-workflow discovery is control-plane work and must not revive closing tenants.
CREATE OR REPLACE FUNCTION public.opspilot_due_workflow_tenants()
RETURNS TABLE(tenant_id integer)
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $$
  SELECT w.tenant_id FROM public.workflow_executions w
  JOIN public.tenants t ON t.id = w.tenant_id
  WHERE t.lifecycle_status = 'active'
    AND w.status IN ('queued','scheduled') AND w.run_after <= now()
  GROUP BY w.tenant_id ORDER BY min(w.run_after), min(w.id) LIMIT 32
$$;
--> statement-breakpoint
-- Account closure may revoke invitations across workspaces, including one the
-- invitee has not joined yet. Only pending rows for the exact address change.
CREATE FUNCTION public.opspilot_revoke_invitations_for_email(p_email text)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $$
DECLARE v_count integer;
BEGIN
  UPDATE public.workspace_invitations
  SET status = 'revoked'
  WHERE email = lower(trim(p_email)) AND status = 'pending';
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
--> statement-breakpoint
-- Self-service account erasure can scrub only direct notifications bound to
-- the caller's GUCs; runtime still has no UPDATE grant on notifications.
CREATE FUNCTION public.opspilot_scrub_own_notifications(p_tenant_id integer, p_user_id integer)
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $$
DECLARE v_count integer;
BEGIN
  IF current_setting('opspilot.tenant_id', true) <> p_tenant_id::text
    OR current_setting('opspilot.user_id', true) <> p_user_id::text THEN
    RAISE EXCEPTION 'Notification scrub scope mismatch';
  END IF;
  UPDATE public.notifications
  SET title = 'Deleted notification', message = '', link = NULL, email_queued = false
  WHERE tenant_id = p_tenant_id AND user_id = p_user_id;
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
--> statement-breakpoint
-- Recheck lifecycle and membership after decrypting one claimed mail job. This
-- also suppresses legacy jobs which predate recipient_hash/user_id/tenant_id.
CREATE FUNCTION public.opspilot_mail_delivery_allowed(
  p_kind text, p_email text, p_user_id integer, p_tenant_id integer
) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $$
DECLARE v_email text := lower(trim(p_email));
BEGIN
  IF p_kind = 'invitation' THEN
    RETURN EXISTS (
      SELECT 1 FROM public.workspace_invitations i
      JOIN public.tenants t ON t.id = i.tenant_id
      WHERE i.email = v_email AND i.status = 'pending' AND i.expires_at > now()
        AND t.lifecycle_status = 'active'
        AND (p_tenant_id IS NULL OR i.tenant_id = p_tenant_id)
    );
  END IF;
  -- Recovery belongs to the login identity, not to workspace availability.
  -- Closing-only users must still be able to recover their password and use
  -- restricted export/deletion/cancellation self-service. A consumed or
  -- replaced recovery token makes older queued recovery mail ineligible.
  IF p_kind = 'recovery' THEN
    RETURN p_tenant_id IS NULL AND EXISTS (
      SELECT 1 FROM public.users u
      WHERE u.account_status = 'active'
        AND u.email = v_email
        AND (p_user_id IS NULL OR u.id = p_user_id)
        AND u.reset_token_hash IS NOT NULL
        AND u.reset_token_expires_at > now()
    );
  END IF;
  IF p_kind NOT IN ('verification', 'notification', 'billing') THEN
    RETURN false;
  END IF;
  IF p_tenant_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.tenants t
    WHERE t.id = p_tenant_id AND t.lifecycle_status = 'active'
  ) THEN RETURN false; END IF;
  RETURN EXISTS (
    SELECT 1 FROM public.users u
    JOIN public.workspace_members m ON m.user_id = u.id AND m.status = 'active'
    JOIN public.tenants t ON t.id = m.tenant_id AND t.lifecycle_status = 'active'
    WHERE u.account_status = 'active'
      AND u.email = v_email
      AND (p_user_id IS NULL OR u.id = p_user_id)
      AND (p_tenant_id IS NULL OR m.tenant_id = p_tenant_id)
  );
END;
$$;
--> statement-breakpoint
-- Audit entries remain append-only to direct statements. The sole exception is
-- the internal FK cascade from the guarded whole-tenant purge below.
CREATE OR REPLACE FUNCTION public.opspilot_audit_readonly()
RETURNS trigger LANGUAGE plpgsql
SET search_path TO pg_catalog, public
AS $$
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1
    AND current_setting('opspilot.purge_tenant_id', true) = OLD.tenant_id::text THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'Audit entries are append only';
END;
$$;
--> statement-breakpoint
-- Migrator-only final erasure after the owner grace period. No runtime grant is
-- provided; session_user also prevents a SECURITY DEFINER delegation mistake.
CREATE FUNCTION public.opspilot_purge_closed_workspace(
  p_tenant_id integer, p_slug text, p_confirmation text, p_approval_ref text
) RETURNS TABLE(tenant_id integer, purged_at timestamptz, receipt_id uuid)
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $$
DECLARE v_tenant public.tenants%ROWTYPE;
DECLARE v_receipt uuid;
DECLARE v_user_ids integer[];
DECLARE v_recipient_hashes text[];
BEGIN
  IF session_user <> 'opspilot_migrator' THEN
    RAISE EXCEPTION 'Workspace purge requires the migrator login role';
  END IF;
  IF coalesce(p_approval_ref, '') !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{7,199}$' THEN
    RAISE EXCEPTION 'A ticket-format approval reference (8-200 characters) is required';
  END IF;
  SELECT * INTO v_tenant FROM public.tenants WHERE id = p_tenant_id FOR UPDATE;
  IF NOT FOUND OR v_tenant.lifecycle_status <> 'closing' THEN
    RAISE EXCEPTION 'Workspace is not in closing state';
  END IF;
  IF v_tenant.slug <> p_slug OR p_confirmation <> 'PURGE ' || p_slug THEN
    RAISE EXCEPTION 'Workspace slug and purge confirmation must match exactly';
  END IF;
  IF v_tenant.purge_after > now() THEN
    RAISE EXCEPTION 'Workspace closure grace period has not elapsed';
  END IF;
  IF v_tenant.legal_hold THEN
    RAISE EXCEPTION 'Workspace has a legal hold; purge is prohibited';
  END IF;
  IF (v_tenant.stripe_customer_id IS NOT NULL AND v_tenant.billing_status <> 'canceled')
    OR (v_tenant.paid_through IS NOT NULL AND v_tenant.paid_through > now()) THEN
    RAISE EXCEPTION 'Workspace hosted billing is not terminal or remains paid through';
  END IF;
  -- Preserve identities with any other membership. Active identities whose
  -- sole membership is this workspace are tombstoned before the tenant cascade,
  -- never left as unreachable logins. Their outstanding email invitations are
  -- revoked so a future, unrelated registration cannot inherit them.
  SELECT array_agg(um.user_id),
    array_agg(encode(sha256(convert_to(lower(u.email), 'utf8')), 'hex'))
  INTO v_user_ids, v_recipient_hashes
  FROM public.workspace_members um
  JOIN public.users u ON u.id = um.user_id
  WHERE um.tenant_id = p_tenant_id
    AND u.account_status = 'active'
    AND NOT EXISTS (
      SELECT 1 FROM public.workspace_members other
      WHERE other.user_id = um.user_id AND other.tenant_id <> p_tenant_id
    );
  -- Remove all retained payload/address metadata before releasing the tenant FK.
  UPDATE public.mail_jobs AS mj SET payload = NULL, recipient_hash = NULL,
    user_id = NULL, tenant_id = NULL,
    status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE status END,
    finished_at = coalesce(finished_at, now())
  WHERE mj.tenant_id = p_tenant_id;
  IF coalesce(array_length(v_user_ids, 1), 0) > 0 THEN
    -- Also erase account-scoped verification/recovery/notification jobs for
    -- identities tombstoned by this purge, including jobs with no tenant FK.
    UPDATE public.mail_jobs AS mj SET payload = NULL, recipient_hash = NULL,
      user_id = NULL, tenant_id = NULL,
      status = CASE WHEN mj.status = 'queued' THEN 'cancelled' ELSE mj.status END,
      finished_at = coalesce(mj.finished_at, now())
    WHERE mj.user_id = any(v_user_ids)
      OR mj.recipient_hash = any(v_recipient_hashes);
    DELETE FROM public.sessions AS s WHERE s.user_id = any(v_user_ids);
    UPDATE public.workspace_invitations AS wi SET status = 'revoked'
    WHERE wi.status = 'pending' AND lower(wi.email) IN (
      SELECT lower(u.email) FROM public.users u WHERE u.id = any(v_user_ids)
    );
    UPDATE public.users AS u
    SET email = 'deleted-' || u.id || '@users.deleted.invalid',
      full_name = 'Deleted user', phone = NULL, avatar_url = NULL,
      password_hash = '', email_verified = false,
      verification_token_hash = NULL, verification_expires_at = NULL,
      reset_token_hash = NULL, reset_token_expires_at = NULL,
      notification_prefs = '{"inApp":false,"email":false,"invoiceAlerts":false,"leadAlerts":false,"stockAlerts":false,"hrAlerts":false,"taskAlerts":false,"automationAlerts":false}'::jsonb,
      last_login_at = NULL, account_status = 'deleted',
      deleted_at = clock_timestamp(), updated_at = clock_timestamp()
    WHERE u.id = any(v_user_ids);
  END IF;
  -- ON DELETE RESTRICT protects financial counterparties during normal product
  -- use. Remove their dependent documents explicitly only in this final purge.
  DELETE FROM public.transactions AS d WHERE d.tenant_id = p_tenant_id;
  DELETE FROM public.purchase_orders AS d WHERE d.tenant_id = p_tenant_id;
  DELETE FROM public.invoices AS d WHERE d.tenant_id = p_tenant_id;
  DELETE FROM public.subscription_invoices AS d WHERE d.tenant_id = p_tenant_id;
  PERFORM set_config('opspilot.purge_tenant_id', p_tenant_id::text, true);
  DELETE FROM public.tenants AS t WHERE t.id = p_tenant_id;
  INSERT INTO public.workspace_purge_receipts
    (tenant_id, slug_sha256, approval_ref, purged_by)
  VALUES
    (p_tenant_id, encode(sha256(convert_to(p_slug, 'utf8')), 'hex'), p_approval_ref, session_user)
  RETURNING workspace_purge_receipts.receipt_id INTO v_receipt;
  PERFORM set_config('opspilot.purge_tenant_id', '', true);
  RETURN QUERY SELECT p_tenant_id, now(), v_receipt;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_revoke_invitations_for_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.opspilot_mail_delivery_allowed(text, text, integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.opspilot_scrub_own_notifications(integer, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.opspilot_purge_closed_workspace(integer, text, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.opspilot_claim_invitation(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.opspilot_due_workflow_tenants() FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'opspilot_runtime') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_revoke_invitations_for_email(text) TO opspilot_runtime';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_mail_delivery_allowed(text, text, integer, integer) TO opspilot_runtime';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_scrub_own_notifications(integer, integer) TO opspilot_runtime';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_claim_invitation(text, text) TO opspilot_runtime';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_due_workflow_tenants() TO opspilot_runtime';
  END IF;
END $$;

--> statement-breakpoint
REVOKE ALL ON TABLE public.workspace_purge_receipts FROM PUBLIC;