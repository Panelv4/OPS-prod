-- Signup and workspace access no longer require mailbox verification. Cancel
-- queued OTPs and scrub their payloads; leave all other mail kinds untouched.
UPDATE public.mail_jobs
SET status = 'cancelled', payload = NULL, recipient_hash = NULL,
  user_id = NULL, tenant_id = NULL, finished_at = now()
WHERE kind = 'verification' AND status = 'queued';
--> statement-breakpoint
UPDATE public.users
SET verification_token_hash = NULL, verification_expires_at = NULL
WHERE verification_token_hash IS NOT NULL OR verification_expires_at IS NOT NULL;
--> statement-breakpoint
-- Defense in depth for a rolling deploy or an old worker: legacy verification
-- jobs must never be delivered, while recovery, invitations and notifications
-- retain their existing eligibility rules.
CREATE OR REPLACE FUNCTION public.opspilot_mail_delivery_allowed(
  p_kind text, p_email text, p_user_id integer, p_tenant_id integer
) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $$
DECLARE v_email text := lower(trim(p_email));
BEGIN
  IF p_kind = 'verification' THEN
    RETURN false;
  END IF;
  IF p_kind = 'invitation' THEN
    RETURN EXISTS (
      SELECT 1 FROM public.workspace_invitations i
      JOIN public.tenants t ON t.id = i.tenant_id
      WHERE i.email = v_email AND i.status = 'pending' AND i.expires_at > now()
        AND t.lifecycle_status = 'active'
        AND (p_tenant_id IS NULL OR i.tenant_id = p_tenant_id)
    );
  END IF;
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
  IF p_kind NOT IN ('notification', 'billing') THEN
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
