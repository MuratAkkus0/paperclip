import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

export type GovernanceExperimentState =
  | "proposed"
  | "running"
  | "evaluating"
  | "kept"
  | "rolled_back"
  | "stopped"
  | "insufficient_evidence";

/**
 * The only agent configuration keys a governed experiment may change (v1).
 * Values are copied from adapterConfig; secrets, prompts, instructions,
 * permissions and policy are never stored here.
 */
export interface GovernanceExperimentConfigValues {
  model?: string | null;
  /** Candidate: skill keys. Baseline: the agent's explicit entries (key and optional version pin), or null for none. */
  desiredSkills?: Array<string | { key: string; versionId: string | null }> | null;
}

/**
 * One time-sliced before/after experiment on a single existing agent.
 * Governance-owned: no foreign key to agents (like governance_requests.agent_id),
 * so native agent deletion is unchanged and history is kept.
 */
export const governanceExperiments = pgTable("governance_experiments", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  agentId: uuid("agent_id").notNull(),
  state: text("state").$type<GovernanceExperimentState>().notNull().default("proposed"),
  hypothesis: text("hypothesis").notNull(),
  /** The agent's latest agent_config_revisions id when proposed; null when it had none. */
  baselineRevisionId: uuid("baseline_revision_id"),
  /** The revision the native update recorded when the candidate was applied. */
  candidateRevisionId: uuid("candidate_revision_id"),
  /** Adapter type the candidate was validated for; apply refuses if it changed. */
  adapterType: text("adapter_type").notNull(),
  candidatePatch: jsonb("candidate_patch").$type<GovernanceExperimentConfigValues>().notNull(),
  /** Baseline values of exactly the keys the candidate changes, recorded at start apply. */
  baselineValues: jsonb("baseline_values").$type<GovernanceExperimentConfigValues>(),
  candidateHash: text("candidate_hash").notNull(),
  primaryMetric: text("primary_metric").notNull(),
  guardrails: jsonb("guardrails").$type<Record<string, number>>().notNull().default({}),
  minSample: integer("min_sample").notNull(),
  maxDurationHours: integer("max_duration_hours").notNull(),
  maxCostCents: integer("max_cost_cents").notNull(),
  rollbackPlan: text("rollback_plan").notNull(),
  /** The proposer acknowledged that the change resets the agent's task sessions (paperclip_runner model change). */
  sessionResetAcknowledged: boolean("session_reset_acknowledged").notNull().default(false),
  startedAt: timestamp("started_at", { withTimezone: true }),
  endsAt: timestamp("ends_at", { withTimezone: true }),
  evaluatedAt: timestamp("evaluated_at", { withTimezone: true }),
  evaluation: jsonb("evaluation").$type<Record<string, unknown>>(),
  /** Set when the changed keys were restored to their baseline values. */
  restoredAt: timestamp("restored_at", { withTimezone: true }),
  /** Why a rollback halted instead of restoring (the agent changed during the experiment). */
  haltReason: text("halt_reason"),
  startRequestId: uuid("start_request_id"),
  requestIds: jsonb("request_ids").$type<string[]>().notNull().default([]),
  proposedByAgentId: uuid("proposed_by_agent_id").notNull(),
  startedByUserId: text("started_by_user_id"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex("governance_experiment_active_agent_uq")
    .on(table.companyId, table.agentId)
    .where(sql`${table.state} in ('running', 'evaluating')`),
  uniqueIndex("governance_experiment_start_request_uq").on(table.startRequestId),
  index("governance_experiment_company_idx").on(table.companyId, table.createdAt),
  index("governance_experiment_agent_hash_idx").on(table.companyId, table.agentId, table.candidateHash),
]);
