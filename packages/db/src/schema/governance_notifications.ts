import { index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

/**
 * Deduplicated owner notifications for conditions where governance limits keep work from progressing
 * (spec sections 10 and 13). One row per company, condition and subject: it records when the condition was
 * first observed, when the owner was last notified and how often, so a restart never resends inside the
 * cooldown. Governance-owned, no foreign key to the subject, so native deletes are unchanged.
 */
export const governanceNotifications = pgTable("governance_notifications", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  condition: text("condition").notNull(),
  subjectType: text("subject_type").notNull(),
  subjectId: text("subject_id").notNull(),
  /** The task the condition concerns, for native issue read checks; null when none. */
  issueId: uuid("issue_id"),
  severity: text("severity").notNull(),
  message: text("message").notNull(),
  details: jsonb("details").$type<Record<string, unknown>>().notNull().default({}),
  /** Start of the current continuous observation; reset when the condition recurs after it cleared. */
  observedSince: timestamp("observed_since", { withTimezone: true }).notNull(),
  lastObservedAt: timestamp("last_observed_at", { withTimezone: true }).notNull(),
  /** Set when an evaluation no longer observes the condition. */
  resolvedAt: timestamp("resolved_at", { withTimezone: true }),
  firstNotifiedAt: timestamp("first_notified_at", { withTimezone: true }),
  lastNotifiedAt: timestamp("last_notified_at", { withTimezone: true }),
  notifyCount: integer("notify_count").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex("governance_notification_subject_uq").on(table.companyId, table.condition, table.subjectId),
  index("governance_notification_company_open_idx").on(table.companyId, table.resolvedAt),
]);
