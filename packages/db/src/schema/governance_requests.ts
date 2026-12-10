import { sql } from "drizzle-orm";
import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { approvals } from "./approvals.js";

export type GovernanceRequestAction =
  | "cancel_provider_recovery"
  | "routine_pause"
  | "routine_resume"
  | "routine_set_schedule"
  | "issue_transfer"
  | "agent_soft_retire"
  | "agent_reinstate"
  | "experiment_start"
  | "experiment_rollback"
  | "experiment_keep"
  | "lesson_promote"
  | "agent_set_model"
  | "agent_set_skills"
  | "worker_hire"
  | "agent_delete";

export const governanceRequests = pgTable("governance_requests", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  agentId: uuid("agent_id").notNull(),
  /** The proposing agent's run. Null only for origin 'system' (a governance evaluator or owner stop created the request). */
  requesterRunId: uuid("requester_run_id"),
  /** Provider recovery only (and the transferred task for issue_transfer). */
  issueId: uuid("issue_id"),
  sourceRunId: uuid("source_run_id"),
  incidentId: uuid("incident_id"),
  approvalId: uuid("approval_id").references(() => approvals.id, { onDelete: "set null" }),
  action: text("action").$type<GovernanceRequestAction>().notNull(),
  actionHash: text("action_hash").notNull(),
  idempotencyKey: uuid("idempotency_key").notNull(),
  policyRevision: integer("policy_revision").notNull(),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  appliedAt: timestamp("applied_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  /** recovery_incident | routine | issue | agent | experiment | lesson. Plain text, no Postgres enum. */
  targetType: text("target_type").notNull().default("recovery_incident"),
  targetId: uuid("target_id"),
  params: jsonb("params").$type<Record<string, unknown>>().notNull().default({}),
  paramsHash: text("params_hash"),
  expectedRevision: text("expected_revision"),
  appliedByType: text("applied_by_type").$type<"user" | "system">(),
  appliedById: text("applied_by_id"),
  applyResult: jsonb("apply_result").$type<Record<string, unknown>>(),
  /** Set when an open request is closed without being applied (expired, stale, rejected, policy changed). */
  invalidatedAt: timestamp("invalidated_at", { withTimezone: true }),
  /**
   * agent: proposed by an agent run and bound to a native approval.
   * system: created by deterministic governance code (experiment evaluator or owner stop); no native
   * approval is ever written for it, and only the company owner's own apply (or a pre-authorized
   * automatic apply) can carry it out. agentId is then the experiment's agent, never a proposer.
   */
  origin: text("origin").$type<"agent" | "system">().notNull().default("agent"),
}, table => [
  uniqueIndex("governance_request_caller_key_uq").on(table.companyId, table.agentId, table.idempotencyKey),
  index("governance_request_company_created_idx").on(table.companyId, table.createdAt),
  uniqueIndex("governance_request_open_params_uq")
    .on(table.companyId, table.agentId, table.action, table.paramsHash)
    .where(sql`${table.appliedAt} is null and ${table.invalidatedAt} is null and ${table.paramsHash} is not null`),
]);
