CREATE TABLE "governance_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"requester_run_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"source_run_id" uuid NOT NULL,
	"incident_id" uuid NOT NULL,
	"approval_id" uuid,
	"action" text NOT NULL,
	"action_hash" text NOT NULL,
	"idempotency_key" uuid NOT NULL,
	"policy_revision" integer NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"applied_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "governance_requests" ADD CONSTRAINT "governance_requests_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_requests" ADD CONSTRAINT "governance_requests_approval_id_approvals_id_fk" FOREIGN KEY ("approval_id") REFERENCES "public"."approvals"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "governance_request_caller_key_uq" ON "governance_requests" USING btree ("company_id","agent_id","idempotency_key");--> statement-breakpoint
CREATE INDEX "governance_request_company_created_idx" ON "governance_requests" USING btree ("company_id","created_at");