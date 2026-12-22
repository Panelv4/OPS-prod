-- Extend the plan-tier check to allow the annual 'founder' deal row.
-- Every other predicate and the constraint name are unchanged from 0014_platform_admin.
ALTER TABLE public.platform_plans DROP CONSTRAINT platform_plan_values_chk;--> statement-breakpoint
ALTER TABLE public.platform_plans ADD CONSTRAINT platform_plan_values_chk CHECK (id in ('community','starter','pro','business','founder','custom') and usd_cents >= 0 and duration_days between 1 and 3650 and max_users between 1 and 100000 and max_workflows between 0 and 100000 and ai_token_limit between 0 and 1000000000 and storage_limit between 0 and 1099511627776);
