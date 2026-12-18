CREATE TABLE "support_tickets" (
  "id" serial PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "email" text NOT NULL,
  "topic" text DEFAULT 'other' NOT NULL,
  "message" text NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "response_note" text,
  "responded_at" timestamp,
  "created_at" timestamp DEFAULT now() NOT NULL,
  "updated_at" timestamp DEFAULT now() NOT NULL,
  CONSTRAINT "support_tickets_topic_chk" CHECK ("topic" in ('billing','payments','account','technical','other')),
  CONSTRAINT "support_tickets_status_chk" CHECK ("status" in ('open','responded','closed'))
);--> statement-breakpoint
CREATE INDEX "support_tickets_status_idx" ON "support_tickets"("status");--> statement-breakpoint
CREATE INDEX "support_tickets_created_idx" ON "support_tickets"("created_at");--> statement-breakpoint
DO $$ BEGIN
  IF EXISTS (SELECT FROM pg_roles WHERE rolname='opspilot_runtime') THEN
    EXECUTE 'GRANT SELECT, INSERT, UPDATE ON public.support_tickets TO opspilot_runtime';
    EXECUTE 'GRANT USAGE ON SEQUENCE public.support_tickets_id_seq TO opspilot_runtime';
  END IF;
END $$;
