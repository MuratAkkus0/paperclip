CREATE TABLE "governance_lessons" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"state" text DEFAULT 'candidate' NOT NULL,
	"title" text NOT NULL,
	"statement" text NOT NULL,
	"kind" text NOT NULL,
	"applicability" jsonb NOT NULL,
	"evidence" jsonb NOT NULL,
	"backing_lesson_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"confidence" double precision,
	"confidence_basis" jsonb,
	"revision" integer DEFAULT 1 NOT NULL,
	"supersedes_lesson_id" uuid,
	"superseded_by_lesson_id" uuid,
	"correction_note" text,
	"idempotency_key" uuid NOT NULL,
	"created_by_agent_id" uuid,
	"created_by_run_id" uuid,
	"created_by_user_id" text,
	"verified_at" timestamp with time zone,
	"promoted_at" timestamp with time zone,
	"promoted_skill_ref" jsonb,
	"rejected_at" timestamp with time zone,
	"rejected_by_user_id" text,
	"rejected_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "governance_lessons" ADD CONSTRAINT "governance_lessons_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "governance_lesson_idempotency_uq" ON "governance_lessons" USING btree ("company_id","idempotency_key");--> statement-breakpoint
CREATE UNIQUE INDEX "governance_lesson_supersedes_uq" ON "governance_lessons" USING btree ("supersedes_lesson_id") WHERE "governance_lessons"."supersedes_lesson_id" is not null;--> statement-breakpoint
CREATE INDEX "governance_lesson_company_idx" ON "governance_lessons" USING btree ("company_id","created_at");--> statement-breakpoint
CREATE INDEX "governance_lesson_company_state_idx" ON "governance_lessons" USING btree ("company_id","state");