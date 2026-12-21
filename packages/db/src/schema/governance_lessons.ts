import { sql } from "drizzle-orm";
import { doublePrecision, index, integer, jsonb, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { companies } from "./companies.js";

export type GovernanceLessonState = "candidate" | "verified" | "promoted" | "superseded" | "rejected";
export type GovernanceLessonKind = "observed_fact" | "hypothesis" | "interpretation";
export type GovernanceLessonEvidenceType = "issue" | "run" | "artifact" | "document";

/** One evidence reference as resolved at intake: the native record and the task (issue) it belongs to. */
export interface GovernanceLessonEvidenceRef {
  type: GovernanceLessonEvidenceType;
  id: string;
  /** The task the record belongs to (the issue itself for type issue). Every accepted reference has one. */
  issueId: string;
}

export interface GovernanceLessonApplicability {
  text: string;
  agentId?: string | null;
  taskClass?: string | null;
}

/** Where a promotion published the lesson: the shared governance lessons company skill and its native version. */
export interface GovernanceLessonSkillRef {
  skillId: string;
  skillKey: string;
  versionId: string;
  revisionNumber: number | null;
  requestId: string;
}

/**
 * A lesson drafted by an agent or an owner and checked by deterministic
 * governance code (no LLM). Content (title, statement, kind, applicability,
 * evidence) never changes after intake; a correction is a new row that
 * supersedes this one. revision counts every state change, so an approval
 * bound to a revision binds both the content and the state.
 *
 * The body stays in this table: native documents are reachable only through
 * one issue, while a lesson spans at least two issues and may have no host
 * issue. Promotion renders lessons into a native company skill version.
 * Governance-owned: no foreign keys to agents or issues, so native deletion is
 * unchanged; deleted evidence fails the next verification of a candidate or
 * verified lesson. Promoted lessons are not re-verified: the owner list keeps
 * showing them with the evidence withheld so they can be superseded.
 */
export const governanceLessons = pgTable("governance_lessons", {
  id: uuid("id").primaryKey().defaultRandom(),
  companyId: uuid("company_id").notNull().references(() => companies.id, { onDelete: "cascade" }),
  state: text("state").$type<GovernanceLessonState>().notNull().default("candidate"),
  title: text("title").notNull(),
  /** Untrusted agent or owner text after secret redaction. Rendered only as quoted data. */
  statement: text("statement").notNull(),
  kind: text("kind").$type<GovernanceLessonKind>().notNull(),
  applicability: jsonb("applicability").$type<GovernanceLessonApplicability>().notNull(),
  evidence: jsonb("evidence").$type<GovernanceLessonEvidenceRef[]>().notNull(),
  /** Observed-fact lessons that back a hypothesis or interpretation (required to promote those kinds). */
  backingLessonIds: jsonb("backing_lesson_ids").$type<string[]>().notNull().default([]),
  /** Server-computed score in [0, 1]; null until the lesson passes verification. Never self-reported. */
  confidence: doublePrecision("confidence"),
  /** Inputs, rules and the latest verification outcome behind the confidence. */
  confidenceBasis: jsonb("confidence_basis").$type<Record<string, unknown>>(),
  revision: integer("revision").notNull().default(1),
  supersedesLessonId: uuid("supersedes_lesson_id"),
  supersededByLessonId: uuid("superseded_by_lesson_id"),
  /** Owner's human-visible reason for a correction (set on the correcting lesson). */
  correctionNote: text("correction_note"),
  idempotencyKey: uuid("idempotency_key").notNull(),
  createdByAgentId: uuid("created_by_agent_id"),
  createdByRunId: uuid("created_by_run_id"),
  createdByUserId: text("created_by_user_id"),
  verifiedAt: timestamp("verified_at", { withTimezone: true }),
  promotedAt: timestamp("promoted_at", { withTimezone: true }),
  promotedSkillRef: jsonb("promoted_skill_ref").$type<GovernanceLessonSkillRef>(),
  rejectedAt: timestamp("rejected_at", { withTimezone: true }),
  rejectedByUserId: text("rejected_by_user_id"),
  rejectedReason: text("rejected_reason"),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
}, table => [
  uniqueIndex("governance_lesson_idempotency_uq").on(table.companyId, table.idempotencyKey),
  uniqueIndex("governance_lesson_supersedes_uq").on(table.supersedesLessonId).where(sql`${table.supersedesLessonId} is not null`),
  index("governance_lesson_company_idx").on(table.companyId, table.createdAt),
  index("governance_lesson_company_state_idx").on(table.companyId, table.state),
]);
