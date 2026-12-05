CREATE TABLE "governance_policy_revisions" (
	"company_id" uuid NOT NULL,
	"revision" integer NOT NULL,
	"policy" jsonb NOT NULL,
	"authorized_by" text NOT NULL,
	"authorized_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "governance_policy_revisions_company_id_revision_pk" PRIMARY KEY("company_id","revision"),
	CONSTRAINT "governance_policy_revision_positive" CHECK ("governance_policy_revisions"."revision" > 0)
);
--> statement-breakpoint
ALTER TABLE "governance_policy_revisions" ADD CONSTRAINT "governance_policy_revisions_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;