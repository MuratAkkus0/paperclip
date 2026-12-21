-- paperclip:migration-compat online_compatible: governance_experiments is a new fork-owned table the previous release never reads. On governance_requests, DROP NOT NULL on requester_run_id only relaxes writes (the previous release always sets it), and origin has a constant default, so the previous release's inserts and reads are unchanged.
CREATE TABLE "governance_experiments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"state" text DEFAULT 'proposed' NOT NULL,
	"hypothesis" text NOT NULL,
	"baseline_revision_id" uuid,
	"candidate_revision_id" uuid,
	"adapter_type" text NOT NULL,
	"candidate_patch" jsonb NOT NULL,
	"baseline_values" jsonb,
	"candidate_hash" text NOT NULL,
	"primary_metric" text NOT NULL,
	"guardrails" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"min_sample" integer NOT NULL,
	"max_duration_hours" integer NOT NULL,
	"max_cost_cents" integer NOT NULL,
	"rollback_plan" text NOT NULL,
	"session_reset_acknowledged" boolean DEFAULT false NOT NULL,
	"started_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"evaluated_at" timestamp with time zone,
	"evaluation" jsonb,
	"restored_at" timestamp with time zone,
	"halt_reason" text,
	"start_request_id" uuid,
	"request_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"proposed_by_agent_id" uuid NOT NULL,
	"started_by_user_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "governance_requests" ALTER COLUMN "requester_run_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "governance_requests" ADD COLUMN "origin" text DEFAULT 'agent' NOT NULL;--> statement-breakpoint
ALTER TABLE "governance_experiments" ADD CONSTRAINT "governance_experiments_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "governance_experiment_active_agent_uq" ON "governance_experiments" USING btree ("company_id","agent_id") WHERE "governance_experiments"."state" in ('running', 'evaluating');--> statement-breakpoint
CREATE UNIQUE INDEX "governance_experiment_start_request_uq" ON "governance_experiments" USING btree ("start_request_id");--> statement-breakpoint
CREATE INDEX "governance_experiment_company_idx" ON "governance_experiments" USING btree ("company_id","created_at");--> statement-breakpoint
CREATE INDEX "governance_experiment_agent_hash_idx" ON "governance_experiments" USING btree ("company_id","agent_id","candidate_hash");