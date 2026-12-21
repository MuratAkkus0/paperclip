import { sql } from "drizzle-orm";
import { index, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { governanceRequests } from "./governance_requests.js";

export type GovernanceAgentRetirementState = "retiring" | "retired" | "reinstated";

/** One routine paused by a soft retirement, recorded so reinstatement can restore it. */
export interface GovernanceRetirementRoutineSnapshot {
  routineId: string;
  priorStatus: string;
  priorRevisionId: string | null;
  pausedRevisionId: string | null;
}

/**
 * Governance-owned soft retirement marker. It never changes agents.status or
 * lifecycle state: the agent keeps running its held work, and only new
 * assignments are refused while governance is enabled and a row is open.
 */
export const governanceAgentRetirements = pgTable("governance_agent_retirements", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  /** No foreign key, like governance_requests.agent_id: native agent deletion is unchanged and history is kept. */
  agentId: uuid("agent_id").notNull(),
  state: text("state").$type<GovernanceAgentRetirementState>().notNull().default("retiring"),
  requestId: uuid("request_id").references(() => governanceRequests.id, { onDelete: "set null" }),
  appliedByUserId: text("applied_by_user_id").notNull(),
  appliedAt: timestamp("applied_at", { withTimezone: true }).notNull().defaultNow(),
  reason: text("reason").notNull(),
  routineSnapshot: jsonb("routine_snapshot").$type<GovernanceRetirementRoutineSnapshot[]>().notNull().default([]),
  retiredAt: timestamp("retired_at", { withTimezone: true }),
  reinstatedAt: timestamp("reinstated_at", { withTimezone: true }),
  reinstatedByUserId: text("reinstated_by_user_id"),
  reinstateRequestId: uuid("reinstate_request_id").references(() => governanceRequests.id, { onDelete: "set null" }),
}, table => [
  uniqueIndex("governance_agent_retirement_open_uq")
    .on(table.companyId, table.agentId)
    .where(sql`${table.state} in ('retiring', 'retired')`),
  index("governance_agent_retirement_company_idx").on(table.companyId, table.appliedAt),
]);
