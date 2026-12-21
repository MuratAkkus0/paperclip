-- paperclip:migration-compat online_compatible: governance_requests is a small fork-owned table. The columns are nullable or have constant defaults, DROP NOT NULL only relaxes writes, and the partial unique index covers only rows with params_hash set, which the previous release never writes, so its inserts cannot violate it.
ALTER TABLE "governance_requests" ALTER COLUMN "issue_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "governance_requests" ALTER COLUMN "source_run_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "governance_requests" ALTER COLUMN "incident_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "governance_requests" ADD COLUMN "target_type" text DEFAULT 'recovery_incident' NOT NULL;--> statement-breakpoint
ALTER TABLE "governance_requests" ADD COLUMN "target_id" uuid;--> statement-breakpoint
ALTER TABLE "governance_requests" ADD COLUMN "params" jsonb DEFAULT '{}'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "governance_requests" ADD COLUMN "params_hash" text;--> statement-breakpoint
ALTER TABLE "governance_requests" ADD COLUMN "expected_revision" text;--> statement-breakpoint
ALTER TABLE "governance_requests" ADD COLUMN "applied_by_type" text;--> statement-breakpoint
ALTER TABLE "governance_requests" ADD COLUMN "applied_by_id" text;--> statement-breakpoint
ALTER TABLE "governance_requests" ADD COLUMN "apply_result" jsonb;--> statement-breakpoint
ALTER TABLE "governance_requests" ADD COLUMN "invalidated_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "governance_request_open_params_uq" ON "governance_requests" USING btree ("company_id","agent_id","action","params_hash") WHERE "governance_requests"."applied_at" is null and "governance_requests"."invalidated_at" is null and "governance_requests"."params_hash" is not null;