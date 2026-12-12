CREATE TABLE "idempotency_keys" (
	"id" serial PRIMARY KEY NOT NULL,
	"tenant_id" integer NOT NULL,
	"key" text NOT NULL,
	"operation" text NOT NULL,
	"request_hash" text NOT NULL,
	"response_status" integer,
	"response_body" jsonb,
	"created_by_user_id" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"completed_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "idempotency_expiry_chk" CHECK ("idempotency_keys"."expires_at" > "idempotency_keys"."created_at")
);
--> statement-breakpoint
ALTER TABLE "idempotency_keys" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "idempotency_keys" ADD CONSTRAINT "idempotency_keys_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "idempotency_tenant_key_idx" ON "idempotency_keys" USING btree ("tenant_id","key");--> statement-breakpoint
CREATE INDEX "idempotency_expiry_idx" ON "idempotency_keys" USING btree ("expires_at");--> statement-breakpoint
CREATE UNIQUE INDEX "customers_tenant_email_unique_idx" ON "customers" USING btree ("tenant_id",lower("email"));--> statement-breakpoint
CREATE UNIQUE INDEX "payroll_transaction_once_idx" ON "payroll_runs" USING btree ("tenant_id","transaction_id") WHERE "payroll_runs"."transaction_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "transactions_reversal_once_idx" ON "transactions" USING btree ("tenant_id","reversal_of_id") WHERE "transactions"."reversal_of_id" is not null;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_spend_nonnegative_chk" CHECK ("projects"."spent_cents" >= 0);--> statement-breakpoint
ALTER TABLE "purchase_orders" ADD CONSTRAINT "purchase_orders_settlement_chk" CHECK ("purchase_orders"."total_cents" >= 0 and "purchase_orders"."paid_cents" >= 0 and "purchase_orders"."balance_cents" >= 0 and "purchase_orders"."paid_cents" + "purchase_orders"."balance_cents" = "purchase_orders"."total_cents");--> statement-breakpoint
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_amount_positive_chk" CHECK ("transactions"."amount_cents" > 0);--> statement-breakpoint
CREATE POLICY "opspilot_tenant_isolation" ON "idempotency_keys" AS PERMISSIVE FOR ALL TO public USING (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer) WITH CHECK (tenant_id = nullif(current_setting('opspilot.tenant_id', true), '')::integer);--> statement-breakpoint
-- Serialize with application writes while historical spend is reconciled and triggers install.
LOCK TABLE "projects", "transactions" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
UPDATE "projects" p SET "spent_cents" = COALESCE((
  SELECT SUM(t."amount_cents") FROM "transactions" t
  WHERE t."tenant_id" = p."tenant_id" AND t."project_id" = p."id"
    AND t."status" = 'posted' AND t."direction" = 'debit'
), 0);
--> statement-breakpoint
CREATE FUNCTION opspilot_adjust_project_spend(p_tenant integer, p_project integer, p_delta bigint)
RETURNS void LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF p_project IS NOT NULL AND p_delta <> 0 THEN
    UPDATE projects SET spent_cents = spent_cents + p_delta
    WHERE tenant_id = p_tenant AND id = p_project;
  END IF;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION opspilot_sync_project_spend() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE
  old_debit bigint := 0;
  new_debit bigint := 0;
BEGIN
  IF TG_OP IN ('UPDATE', 'DELETE') AND OLD.project_id IS NOT NULL
     AND OLD.status = 'posted' AND OLD.direction = 'debit' THEN
    old_debit := OLD.amount_cents;
  END IF;
  IF TG_OP IN ('INSERT', 'UPDATE') AND NEW.project_id IS NOT NULL
     AND NEW.status = 'posted' AND NEW.direction = 'debit' THEN
    new_debit := NEW.amount_cents;
  END IF;

  IF TG_OP = 'UPDATE' AND OLD.tenant_id = NEW.tenant_id
     AND OLD.project_id IS NOT DISTINCT FROM NEW.project_id THEN
    PERFORM opspilot_adjust_project_spend(NEW.tenant_id, NEW.project_id, new_debit - old_debit);
  ELSIF old_debit > 0 AND new_debit > 0 THEN
    -- Deterministic (tenant_id, project_id) order prevents opposite move deadlocks.
    IF (OLD.tenant_id, OLD.project_id) < (NEW.tenant_id, NEW.project_id) THEN
      PERFORM opspilot_adjust_project_spend(OLD.tenant_id, OLD.project_id, -old_debit);
      PERFORM opspilot_adjust_project_spend(NEW.tenant_id, NEW.project_id, new_debit);
    ELSE
      PERFORM opspilot_adjust_project_spend(NEW.tenant_id, NEW.project_id, new_debit);
      PERFORM opspilot_adjust_project_spend(OLD.tenant_id, OLD.project_id, -old_debit);
    END IF;
  ELSIF old_debit > 0 THEN
    PERFORM opspilot_adjust_project_spend(OLD.tenant_id, OLD.project_id, -old_debit);
  ELSIF new_debit > 0 THEN
    PERFORM opspilot_adjust_project_spend(NEW.tenant_id, NEW.project_id, new_debit);
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE FUNCTION opspilot_protect_project_spend() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public AS $$
BEGIN
  IF (TG_OP = 'INSERT' AND NEW.spent_cents <> 0) OR
     (TG_OP = 'UPDATE' AND NEW.spent_cents IS DISTINCT FROM OLD.spent_cents) THEN
    RAISE EXCEPTION 'projects.spent_cents is derived from posted project ledger debits';
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER transactions_sync_project_spend
AFTER INSERT OR UPDATE OF tenant_id, project_id, amount_cents, direction, status OR DELETE ON transactions
FOR EACH ROW EXECUTE FUNCTION opspilot_sync_project_spend();
--> statement-breakpoint
CREATE TRIGGER projects_protect_spent_cents
BEFORE INSERT OR UPDATE OF spent_cents ON projects
FOR EACH ROW WHEN (pg_trigger_depth() = 0)
EXECUTE FUNCTION opspilot_protect_project_spend();
--> statement-breakpoint
CREATE FUNCTION opspilot_cleanup_expired_idempotency() RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER SET search_path = pg_catalog, public AS $$
DECLARE deleted_count integer;
BEGIN
  DELETE FROM idempotency_keys WHERE expires_at <= now() AND completed_at IS NOT NULL;
  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_cleanup_expired_idempotency() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_adjust_project_spend(integer, integer, bigint) FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_sync_project_spend() FROM PUBLIC;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_protect_project_spend() FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='opspilot_runtime') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_cleanup_expired_idempotency() TO opspilot_runtime';
  END IF;
END $$;
