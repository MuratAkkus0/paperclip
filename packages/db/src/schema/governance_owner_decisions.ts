import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";

/**
 * Owner decision delegation: one row per delegable item (an issue-thread interaction or a decision card) that was
 * created while the owner had named a decider agent. It records the routing state native tables cannot carry: when the
 * item is due for the decider, whether it was routed, answered, handed back (escalated), refused or skipped, and the
 * rationale. Governance-owned, no foreign key to the item, so native deletes are unchanged.
 */
export const governanceOwnerDecisions = pgTable("governance_owner_decisions", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  /** "interaction" (issue_thread_interactions) or "decision" (decisions). */
  itemType: text("item_type").notNull(),
  itemId: uuid("item_id").notNull(),
  /** The task the item belongs to; null when none. */
  issueId: uuid("issue_id"),
  /** The agent that created the item: it is never the one asked to decide it. */
  createdByAgentId: uuid("created_by_agent_id"),
  /**
   * waiting (the owner's wait, or the decider is unavailable), routed (decider woken), answering (an answer is being applied),
   * answered, escalated, refused, skipped.
   */
  state: text("state").notNull().default("waiting"),
  /** Decider unavailability retries while waiting; decider wakes (first wake included) once routed. */
  attempts: integer("attempts").notNull().default(0),
  /** Why the item left the delegation without an answer (skip, refusal or escalation reason). */
  reason: text("reason"),
  rationale: text("rationale"),
  deciderAgentId: uuid("decider_agent_id").references(() => agents.id, { onDelete: "set null" }),
  /** The owner the answer was given in the name of (decisions); null for interaction answers. */
  accountableUserId: text("accountable_user_id"),
  runId: uuid("run_id"),
  outcome: jsonb("outcome").$type<Record<string, unknown>>(),
  /** When the worker next looks at the row: the end of the wait, the next availability retry, or the next follow-up. */
  dueAt: timestamp("due_at", { withTimezone: true }).notNull(),
  routedAt: timestamp("routed_at", { withTimezone: true }),
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex("governance_owner_decision_item_uq").on(table.companyId, table.itemType, table.itemId),
  index("governance_owner_decision_company_state_idx").on(table.companyId, table.state, table.dueAt),
]);
