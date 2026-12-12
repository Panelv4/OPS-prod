ALTER TABLE "workspace_invitations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "workspace_members" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "workspace_invitations" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_membership_tenant_write" ON "workspace_members" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
CREATE POLICY "opspilot_membership_self_read" ON "workspace_members" AS PERMISSIVE FOR SELECT TO public USING (user_id = nullif(current_setting('opspilot.user_id', true), '')::integer);--> statement-breakpoint
-- Single-use bootstrap claim: returns only the mapped tenant/role and changes status only.
CREATE FUNCTION public.opspilot_claim_invitation(p_token_hash text, p_email text)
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
  RETURNING i.tenant_id, i.role
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_claim_invitation(text, text) FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='opspilot_runtime') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_claim_invitation(text, text) TO opspilot_runtime';
  END IF;
END $$;
