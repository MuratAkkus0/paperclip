import { index, integer, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { approvals } from "./approvals.js";

export const governanceRequests = pgTable("governance_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  agentId: uuid("agent_id").notNull(),
  requesterRunId: uuid("requester_run_id").notNull(),
  issueId: uuid("issue_id").notNull(),
  sourceRunId: uuid("source_run_id").notNull(),
  incidentId: uuid("incident_id").notNull(),
  approvalId: uuid("approval_id").references(() => approvals.id, { onDelete: "set null" }),
  action: text("action").$type<"cancel_provider_recovery">().notNull(),
  actionHash: text("action_hash").notNull(),
  idempotencyKey: uuid("idempotency_key").notNull(),
  policyRevision: integer("policy_revision").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  appliedAt: timestamp("applied_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, table => [
  uniqueIndex("governance_request_caller_key_uq").on(table.companyId, table.agentId, table.idempotencyKey),
  index("governance_request_company_created_idx").on(table.companyId, table.createdAt),
]);
