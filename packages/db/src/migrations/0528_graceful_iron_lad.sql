CREATE TABLE "governance_owner_decisions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"item_type" text NOT NULL,
	"item_id" uuid NOT NULL,
	"issue_id" uuid,
	"created_by_agent_id" uuid,
	"state" text DEFAULT 'waiting' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"reason" text,
	"rationale" text,
	"decider_agent_id" uuid,
	"accountable_user_id" text,
	"run_id" uuid,
	"outcome" jsonb,
	"due_at" timestamp with time zone NOT NULL,
	"routed_at" timestamp with time zone,
	"resolved_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "governance_owner_decisions" ADD CONSTRAINT "governance_owner_decisions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_owner_decisions" ADD CONSTRAINT "governance_owner_decisions_decider_agent_id_agents_id_fk" FOREIGN KEY ("decider_agent_id") REFERENCES "public"."agents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "governance_owner_decision_item_uq" ON "governance_owner_decisions" USING btree ("company_id","item_type","item_id");--> statement-breakpoint
CREATE INDEX "governance_owner_decision_company_state_idx" ON "governance_owner_decisions" USING btree ("company_id","state","due_at");