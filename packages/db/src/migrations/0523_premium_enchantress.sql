CREATE TABLE "governance_objectives" (
	"goal_id" uuid PRIMARY KEY NOT NULL,
	"company_id" uuid NOT NULL,
	"planner_agent_id" uuid NOT NULL,
	"metric" text NOT NULL,
	"target" double precision NOT NULL,
	"progress" double precision NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"hold_reason" text,
	"cooldown_minutes" integer NOT NULL,
	"max_planning_tasks" integer NOT NULL,
	"owner_user_id" text NOT NULL,
	"revision" integer NOT NULL,
	"planning_count" integer DEFAULT 0 NOT NULL,
	"last_planning_issue_id" uuid,
	"last_planned_at" timestamp with time zone,
	"last_planned_progress" double precision,
	"last_decision" text,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "governance_objectives" ADD CONSTRAINT "governance_objectives_goal_id_goals_id_fk" FOREIGN KEY ("goal_id") REFERENCES "public"."goals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "governance_objectives" ADD CONSTRAINT "governance_objectives_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "governance_objectives_company_idx" ON "governance_objectives" USING btree ("company_id");