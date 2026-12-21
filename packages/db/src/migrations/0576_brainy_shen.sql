CREATE TABLE "governance_agent_retirements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"state" text DEFAULT 'retiring' NOT NULL,
	"request_id" uuid,
	"applied_by_user_id" text NOT NULL,
	"applied_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reason" text NOT NULL,
	"routine_snapshot" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"retired_at" timestamp with time zone,
	"reinstated_at" timestamp with time zone,
	"reinstated_by_user_id" text,
	"reinstate_request_id" uuid
);
--> statement-breakpoint
ALTER TABLE "governance_agent_retirements" ADD CONSTRAINT "governance_agent_retirements_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_agent_retirements" ADD CONSTRAINT "governance_agent_retirements_request_id_governance_requests_id_fk" FOREIGN KEY ("request_id") REFERENCES "public"."governance_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_agent_retirements" ADD CONSTRAINT "governance_agent_retirements_reinstate_request_id_governance_requests_id_fk" FOREIGN KEY ("reinstate_request_id") REFERENCES "public"."governance_requests"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "governance_agent_retirement_open_uq" ON "governance_agent_retirements" USING btree ("company_id","agent_id") WHERE "governance_agent_retirements"."state" in ('retiring', 'retired');--> statement-breakpoint
CREATE INDEX "governance_agent_retirement_company_idx" ON "governance_agent_retirements" USING btree ("company_id","applied_at");