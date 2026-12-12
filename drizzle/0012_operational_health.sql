CREATE TABLE "worker_heartbeats" (
	"worker_id" text PRIMARY KEY NOT NULL,
	"service" text DEFAULT 'worker' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"heartbeat_at" timestamp with time zone DEFAULT now() NOT NULL,
	"state" text DEFAULT 'starting' NOT NULL,
	"iteration_started_at" timestamp with time zone,
	"last_success_at" timestamp with time zone,
	"last_failure_at" timestamp with time zone,
	"last_failure_code" text,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"iterations" integer DEFAULT 0 NOT NULL,
	"poll_interval_ms" integer NOT NULL,
	"shutting_down" boolean DEFAULT false NOT NULL,
	CONSTRAINT "worker_heartbeat_counters_chk" CHECK ("worker_heartbeats"."consecutive_failures" >= 0 and "worker_heartbeats"."iterations" >= 0 and "worker_heartbeats"."poll_interval_ms" between 100 and 300000),
	CONSTRAINT "worker_heartbeat_state_chk" CHECK ("worker_heartbeats"."state" in ('starting', 'running', 'idle', 'stopping')),
	CONSTRAINT "worker_heartbeat_identity_chk" CHECK ("worker_heartbeats"."service" = 'worker' and "worker_heartbeats"."worker_id" ~ '^[0-9a-f]{16,64}$'),
	CONSTRAINT "worker_heartbeat_failure_class_chk" CHECK ("worker_heartbeats"."last_failure_code" is null or "worker_heartbeats"."last_failure_code" in ('Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'URIError', 'EvalError', 'AggregateError', 'AbortError', 'TimeoutError', 'ApiError', 'ZodError') or "worker_heartbeats"."last_failure_code" ~ '^PostgreSQL:[0-9A-Z]{5}$')
);
--> statement-breakpoint
CREATE INDEX "worker_heartbeat_idx" ON "worker_heartbeats" USING btree ("heartbeat_at");
--> statement-breakpoint
CREATE INDEX "gateway_events_created_idx" ON "gateway_events" USING btree ("created_at");
--> statement-breakpoint
CREATE INDEX "mail_finished_idx" ON "mail_jobs" USING btree ("status","finished_at");
--> statement-breakpoint
CREATE INDEX "workflow_exec_completed_idx" ON "workflow_executions" USING btree ("status","completed_at");
--> statement-breakpoint
-- Pre-0012 terminal failures did not stamp completed_at. Their retry timestamp
-- is the closest persisted transition marker; cap it at migration time so a
-- just-failed row with a future retry marker is still counted in the 24h window.
UPDATE public.workflow_executions
SET completed_at = LEAST(run_after, now())
WHERE status = 'failed' AND completed_at IS NULL;
--> statement-breakpoint
-- Aggregate-only operational view. Scalar aggregates use status/time indexes
-- rather than repeatedly scanning retained terminal history. No tenant/user IDs,
-- payloads, recipient hashes, event IDs or error text are returned. Synchronous
-- webhook retries remain provider-owned, so internal durable backlog is null.
CREATE FUNCTION public.opspilot_operational_queue_snapshot()
RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path TO pg_catalog, public
SET TimeZone TO 'UTC'
AS $$
  SELECT jsonb_build_object(
    'mail', jsonb_build_object(
      'queued', (SELECT count(*) FROM public.mail_jobs WHERE status = 'queued'),
      'due', (SELECT count(*) FROM public.mail_jobs WHERE status = 'queued' AND run_after <= now()),
      'retrying', (SELECT count(*) FROM public.mail_jobs WHERE status = 'queued' AND attempts > 0),
      'sent24h', (SELECT count(*) FROM public.mail_jobs WHERE status = 'sent' AND finished_at >= now() - interval '24 hours'),
      'failed24h', (SELECT count(*) FROM public.mail_jobs WHERE status = 'failed' AND finished_at >= now() - interval '24 hours'),
      'oldestDueAgeSeconds', COALESCE((
        SELECT floor(extract(epoch FROM (now() - min(run_after))))::bigint
        FROM public.mail_jobs WHERE status = 'queued' AND run_after <= now()
      ), 0)
    ),
    'workflows', jsonb_build_object(
      'pending', (SELECT count(*) FROM public.workflow_executions w JOIN public.tenants t ON t.id = w.tenant_id WHERE t.lifecycle_status = 'active' AND w.status IN ('queued','scheduled')),
      'due', (SELECT count(*) FROM public.workflow_executions w JOIN public.tenants t ON t.id = w.tenant_id WHERE t.lifecycle_status = 'active' AND w.status IN ('queued','scheduled') AND w.run_after <= now()),
      'retrying', (SELECT count(*) FROM public.workflow_executions w JOIN public.tenants t ON t.id = w.tenant_id WHERE t.lifecycle_status = 'active' AND w.status IN ('queued','scheduled') AND w.attempt_count > 0),
      'awaitingApproval', (SELECT count(*) FROM public.workflow_executions w JOIN public.tenants t ON t.id = w.tenant_id WHERE t.lifecycle_status = 'active' AND w.status = 'awaiting_approval'),
      'completed24h', (SELECT count(*) FROM public.workflow_executions w JOIN public.tenants t ON t.id = w.tenant_id WHERE t.lifecycle_status = 'active' AND w.status = 'completed' AND w.completed_at >= now() - interval '24 hours'),
      'failed24h', (SELECT count(*) FROM public.workflow_executions w JOIN public.tenants t ON t.id = w.tenant_id WHERE t.lifecycle_status = 'active' AND w.status = 'failed' AND w.completed_at >= now() - interval '24 hours'),
      'oldestDueAgeSeconds', COALESCE((
        SELECT floor(extract(epoch FROM (now() - min(w.run_after))))::bigint
        FROM public.workflow_executions w JOIN public.tenants t ON t.id = w.tenant_id
        WHERE t.lifecycle_status = 'active' AND w.status IN ('queued','scheduled') AND w.run_after <= now()
      ), 0)
    ),
    'webhooks', jsonb_build_object(
      'deliveryMode', 'synchronous_provider_retries',
      'backlogDepth', NULL,
      'processed24h', (SELECT count(*) FROM public.gateway_events WHERE created_at >= now() - interval '24 hours'),
      'lastProcessedAt', (SELECT to_char(max(created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') FROM public.gateway_events)
    )
  );
$$;
--> statement-breakpoint
-- Bounded control-plane retention without granting runtime DELETE on heartbeats.
CREATE FUNCTION public.opspilot_prune_worker_heartbeats()
RETURNS integer
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path TO pg_catalog, public
AS $$
DECLARE v_count integer;
BEGIN
  DELETE FROM public.worker_heartbeats
  WHERE heartbeat_at < now() - interval '24 hours'
    OR (shutting_down AND heartbeat_at < now() - interval '1 hour');
  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.opspilot_operational_queue_snapshot() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.opspilot_prune_worker_heartbeats() FROM PUBLIC;
REVOKE ALL ON TABLE public.worker_heartbeats FROM PUBLIC;
--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname = 'opspilot_runtime') THEN
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_operational_queue_snapshot() TO opspilot_runtime';
    EXECUTE 'GRANT EXECUTE ON FUNCTION public.opspilot_prune_worker_heartbeats() TO opspilot_runtime';
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON public.worker_heartbeats TO opspilot_runtime';
  END IF;
END $$;
