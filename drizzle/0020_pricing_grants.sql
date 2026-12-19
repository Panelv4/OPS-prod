DO $$ BEGIN
  -- Global pricing tables (no tenant column → no RLS; same pattern as
  -- support_tickets). The runtime role needs direct access so the public
  -- pricing endpoint, admin pricing panel and rate refresh work.
  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON public.exchange_rates TO opspilot_runtime';
  EXECUTE 'GRANT SELECT, INSERT, UPDATE, DELETE ON public.pricing_overrides TO opspilot_runtime';
  EXECUTE 'GRANT USAGE ON SEQUENCE public.pricing_overrides_id_seq TO opspilot_runtime';
  -- UPI review function signature is unchanged by 0019; re-assert the grant
  -- so a fresh environment that ran only the replaced definition still works.
  EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_platform_review_upi_claim(text,integer,text,text,text) TO opspilot_runtime';
END $$;--> statement-breakpoint
