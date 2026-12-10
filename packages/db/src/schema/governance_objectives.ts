import { doublePrecision, index, integer, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";
import { goals } from "./goals.js";

export const governanceObjectives = pgTable("governance_objectives", {
  goalId: uuid("goal_id").primaryKey().references(() => goals.id, { onDelete: "cascade" }),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  plannerAgentId: uuid("planner_agent_id").notNull(),
  metric: text("metric").notNull(),
  target: doublePrecision("target").notNull(),
  progress: doublePrecision("progress").notNull(),
  deadline: timestamp("deadline", { withTimezone: true }).notNull(),
  holdReason: text("hold_reason"),
  cooldownMinutes: integer("cooldown_minutes").notNull(),
  maxPlanningTasks: integer("max_planning_tasks").notNull(),
  /** Optional objective fields (spec 8). Null when unset. */
  priority: text("priority"),
  successCriteria: text("success_criteria"),
  stopCriteria: text("stop_criteria"),
  budgetCents: integer("budget_cents"),
  ownerUserId: text("owner_user_id").notNull(),
  revision: integer("revision").notNull(),
  planningCount: integer("planning_count").notNull().default(0),
  lastPlanningIssueId: uuid("last_planning_issue_id"),
  lastPlannedAt: timestamp("last_planned_at", { withTimezone: true }),
  lastPlannedProgress: doublePrecision("last_planned_progress"),
  lastDecision: text("last_decision"),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [index("governance_objectives_company_idx").on(table.companyId)]);
