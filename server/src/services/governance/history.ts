/**
 * Organizational history with measured before/after results (Phase 5 increment C). Read-only.
 *
 * Primary ledger: governance_requests that were applied or invalidated, with their bound parameters
 * (sanitized), who applied them and the native pre/post revision ids. Joined in one timeline with the
 * relevant native activity_log rows of the same company and period (governance.*, agent.updated,
 * agent.config_rolled_back, agent.skills_synced, agent.hire_created, approval.*). The native activity
 * route is not extended.
 *
 * Audit-log filters (spec section 14): actor type/id, action/kind, entity type/id, agent, outcome (applied, invalidated,
 * denied) and a bounded, parameterized ILIKE text search, applied in SQL before cursor pagination. Refused writes appear as
 * governance.request_denied activity rows. Filters never match on data an entry withholds (see GOVERNANCE_HISTORY_RULES).
 *
 * Each applied structural change (agent_set_model, agent_set_skills, routine schedule/pause/resume,
 * soft retirement, hire activation) carries a before/after measurement computed by the Phase 4A
 * performance registry (no duplicate run or cost SQL): equal-length windows split at the native change
 * point, excluding the 12 hours on each side of it. It reports sample sizes, Wilson intervals, cost
 * completeness and the models actually billed, marks results below the minimum sample as
 * insufficient_sample (each rate delta also needs its own denominator at the minimum), never shows a cost
 * delta when either side's cost is incomplete (in-flight runs make it partial), and marks the result
 * confounded when another configuration revision or governed change (task transfers included) landed
 * anywhere from the start of the before window to the end of the after window, exclusion gaps included.
 */
import { and, desc, eq, gte, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import {
  activityLog, agentConfigRevisions, approvals, governanceRequests, issueApprovals, issues, routineRevisions, routines, type Db,
} from "@paperclipai/db";
import {
  GOVERNANCE_EVOLUTION_DEFAULT_WINDOW_DAYS, GOVERNANCE_EVOLUTION_EXCLUSION_HOURS, GOVERNANCE_HISTORY_DEFAULT_DAYS,
  GOVERNANCE_HISTORY_DEFAULT_LIMIT, GOVERNANCE_HISTORY_MAX_DAYS, GOVERNANCE_MEASURED_ACTIONS, GOVERNANCE_PERFORMANCE_DEFAULT_MIN_SAMPLE,
  type GovernanceHistory, type GovernanceHistoryActivity, type GovernanceHistoryEntry, type GovernanceHistoryFilters, type GovernanceHistoryRequest,
  type GovernanceMeasurement, type GovernanceMeasurementWindow, type GovernancePolicy,
} from "@paperclipai/shared";
import { badRequest } from "../../errors.js";
import { sanitizeRecord } from "../../redaction.js";
import { authorizationService, type AuthorizationActor } from "../authorization.js";
import { GOVERNANCE_DENIED_ACTION } from "./denials.js";
import { mergeWindow } from "./experiments.js";
import { getGovernancePerformanceWithIssues } from "./performance.js";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Requests expire 24 hours after creation (requests.ts); 2 days bounds the created_at index scan with slack. */
const REQUEST_LIFETIME_BOUND_MS = 2 * DAY_MS;
const RELATED_ACTIVITY_LIMIT = 500;
/** Largest batch the filtered scan reads per round while it looks for limit + 1 visible entries. */
const SCAN_BATCH_MAX = 500;
const STRING_MAX = 300;
const ARRAY_MAX = 50;
const DEPTH_MAX = 4;
const MEASURED = new Set<string>(GOVERNANCE_MEASURED_ACTIONS);
const NATIVE_ACTIONS = ["agent.updated", "agent.config_rolled_back", "agent.skills_synced", "agent.hire_created"];
/** Apply-result fields shown in history: ids, models, skills, schedules and states. Nested plans (task lists) are left out. */
const RESULT_FIELDS = [
  "agentId", "routineId", "approvalId", "status", "preRevisionId", "postRevisionId", "revisionSource", "previousModel", "model",
  "previousSkills", "desiredSkills", "cronExpression", "timezone", "adapterType", "harness", "role", "name", "budgetMonthlyCents",
  "invalidated", "experimentId", "lessonId", "toAgentId", "fromAgentId",
];

export const GOVERNANCE_HISTORY_RULES: Record<string, string> = {
  ledger: "governance_requests applied or invalidated in [from, to). Entry time: appliedAt, else least(invalidatedAt, expiresAt) "
    + "(a request cannot stay open past expiry, so a lazily recorded invalidation is dated no later than the expiry).",
  activity: "activity_log rows of the company in [from, to) whose action starts with governance. or approval., or is agent.updated, "
    + "agent.config_rolled_back, agent.skills_synced or agent.hire_created. relatedActivity lists rows naming the request "
    + "(details.governanceRequestId or details.requestId) from the request's creation until `to`.",
  pagination: "Newest first by (time, id). nextCursor resumes strictly after the last entry; null on the last page.",
  privacy: "An entry that references a task the caller cannot read (or that no longer exists) keeps its kind, state and time, "
    + "but its parameters, result, details and task id are withheld (redacted true). Task references: the issue entity, every "
    + "top-level detail key issueId/issueIds or ending in IssueId/IssueIds (e.g. linkedIssueIds on approval rows), the named "
    + "request's task, and the current issue_approvals links of approval rows. Parameters and details are sanitized "
    + "(credential-shaped keys and values removed, long strings and lists truncated).",
  changePoint: "agent_set_model/agent_set_skills: createdAt of the post-change native config revision; routine kinds: createdAt of the "
    + "post-change routine revision (else the apply time); agent_soft_retire: the apply time; worker_hire: the native hire approval's "
    + "decision time, only once approved (activation).",
  windows: "before = [change - 12h - L, change - 12h), after = [change + 12h, change + 12h + L), L = min(window days, time elapsed "
    + "since change + 12h), so both sides have the same length. Subject: the changed agent; for routines the assignee in the post-change "
    + "routine revision (the assignee at the change point; the current assignee only when that revision is missing).",
  metrics: "Each window is the Phase 4A performance registry for the subject agent (all its cohorts merged by time): runs, success, "
    + "verified and provider failure rates with Wilson 95% intervals, known cost and completeness, billed models (cost_events.model). "
    + "agent_set_model also reports modelShare: the new model's share of the after window's billed (run, model) pairs.",
  sample: "Fewer runs than minSample on either side (policy.evolution.minSample, default 10): insufficient_sample, no deltas. "
    + "Each rate delta is also withheld (<rate>_insufficient_sample) when that rate's own denominator is below minSample on either side.",
  cost: "costPerRunCents delta only when both sides' cost completeness is complete; otherwise withheld (cost_incomplete). A window "
    + "holding queued or running runs is partial, since those runs have no (or only part of their) cost yet.",
  confounded: "Another native config revision of the subject agent, another revision of the same routine, or another applied governance "
    + "request on the subject agent, the same routine or a routine assigned to the subject, or a task transfer onto or off the subject, "
    + "dated anywhere from the start of the before window to the end of the after window (the 12-hour gaps around the change "
    + "included; for a hire, from activation to the end of the after window); the registry "
    + "truncated a window (registry_truncated); or, for model/skills changes, runs the registry attributes (governance stamp, else "
    + "inferred) to another revision in the after window or to the post-change revision in the before window (revision_mismatch). "
    + "Confounded deltas are still reported but are not attributable to this change alone: deltaWithheld contains confounded.",
  hire: "A hire has no before window (no_baseline); the after window still reports what the new worker did.",
  filters: "Optional audit-log filters, combined with AND, applied in the database before pagination (parameterized; the cursor "
    + "keeps working with the same filters). actorType/actorId: on activity rows the recorded actor; on requests the proposer "
    + "(origin agent: type agent, id the agent; origin system: type system, no id) or the applier (type user or system, id "
    + "appliedBy.id), either party matching both given values. action: the exact request kind or activity action. entityType/"
    + "entityId: the request target (target.type, target id or recovery incident id) or the activity entity. agentId: requests "
    + "of that agent (agentId column) or targeting it; activity rows recorded for it, by it as actor, or about it as entity. "
    + "outcome: applied or invalidated keeps request entries only; denied keeps governance.request_denied rows only. q: "
    + "case-insensitive substring of the action/kind, the request state, and the reason/summary text (params.reason, "
    + "params.summary; details.summary, details.reason, details.attempt) as displayed: reason/summary text is matched up to "
    + "the same 300-character cut the entry shows. actorType plugin selects activity rows recorded by a plugin (for example "
    + "plugin-managed hires); no request has a plugin proposer or applier.",
  filterPrivacy: "Filters never reveal withheld data: on a redacted entry q matches only the action/kind and state, and entityId "
    + "never matches a withheld task id; credential-shaped text removed by the sanitizer is never matched. Rows that match "
    + "only on withheld text are skipped before the page is cut: the scan continues until limit entries the caller may see "
    + "are found, and nextCursor and whether more pages exist depend on visible entries only.",
};

/** The filter keys of a history query, in a fixed order. */
const FILTER_KEYS = ["actorType", "actorId", "action", "entityType", "entityId", "agentId", "outcome", "q"] as const;

export function pickGovernanceHistoryFilters(input: Partial<Record<string, unknown>>): GovernanceHistoryFilters {
  const out: Record<string, unknown> = {};
  for (const key of FILTER_KEYS) if (input[key] !== undefined) out[key] = input[key];
  return out as GovernanceHistoryFilters;
}

/** ILIKE pattern for a literal substring: the LIKE wildcards and the escape character are escaped. */
function containsPattern(term: string) {
  return `%${term.replace(/[\\%_]/g, char => `\\${char}`)}%`;
}

function ilike(expr: SQL, pattern: string) {
  return sql`coalesce(${expr}, '') ilike ${pattern} escape '\\'`;
}

const requestStateSql = sql`case when ${governanceRequests.appliedAt} is not null then 'applied'
  else coalesce(${governanceRequests.applyResult} ->> 'invalidated', 'invalidated') end`;

/** Database conditions for request entries; null when the filters exclude every request. */
function requestFilterConditions(filters: GovernanceHistoryFilters): SQL[] | null {
  const parts: SQL[] = [];
  const { actorType: type, actorId: id } = filters;
  // Requests are proposed by agents or the system and applied by users or the system; never by a plugin.
  if (type === "plugin") return null;
  if (type || id) {
    const proposer = type === undefined || type === "agent"
      ? and(eq(governanceRequests.origin, "agent"), id ? sql`${governanceRequests.agentId}::text = ${id}` : undefined)
      : type === "system" && !id ? eq(governanceRequests.origin, "system") : undefined;
    const applier = type === "agent" ? undefined : and(isNotNull(governanceRequests.appliedAt),
      type ? sql`coalesce(${governanceRequests.appliedByType}, 'user') = ${type}` : undefined,
      id ? sql`coalesce(${governanceRequests.appliedById}, 'unknown') = ${id}` : undefined);
    const either = or(proposer, applier);
    if (!either) return null;
    parts.push(either);
  }
  if (filters.action) parts.push(sql`${governanceRequests.action} = ${filters.action}`);
  if (filters.entityType) parts.push(eq(governanceRequests.targetType, filters.entityType));
  if (filters.entityId) parts.push(sql`coalesce(${governanceRequests.targetId}, ${governanceRequests.incidentId})::text = ${filters.entityId}`);
  if (filters.agentId) parts.push(or(eq(governanceRequests.agentId, filters.agentId),
    and(eq(governanceRequests.targetType, "agent"), eq(governanceRequests.targetId, filters.agentId)))!);
  if (filters.outcome === "denied") return null;
  if (filters.outcome === "applied") parts.push(isNotNull(governanceRequests.appliedAt));
  if (filters.outcome === "invalidated") parts.push(isNull(governanceRequests.appliedAt));
  if (filters.q) {
    const pattern = containsPattern(filters.q);
    parts.push(or(ilike(sql`${governanceRequests.action}`, pattern), ilike(requestStateSql, pattern),
      ilike(sql`${governanceRequests.params} ->> 'reason'`, pattern), ilike(sql`${governanceRequests.params} ->> 'summary'`, pattern))!);
  }
  return parts;
}

/** Database conditions for activity entries; null when the filters exclude every activity row. */
function activityFilterConditions(filters: GovernanceHistoryFilters): SQL[] | null {
  if (filters.outcome === "applied" || filters.outcome === "invalidated") return null;
  const parts: SQL[] = [];
  if (filters.actorType) parts.push(eq(activityLog.actorType, filters.actorType));
  if (filters.actorId) parts.push(eq(activityLog.actorId, filters.actorId));
  if (filters.action) parts.push(eq(activityLog.action, filters.action));
  if (filters.entityType) parts.push(eq(activityLog.entityType, filters.entityType));
  if (filters.entityId) parts.push(eq(activityLog.entityId, filters.entityId));
  if (filters.agentId) parts.push(or(eq(activityLog.agentId, filters.agentId),
    and(eq(activityLog.actorType, "agent"), eq(activityLog.actorId, filters.agentId)),
    and(eq(activityLog.entityType, "agent"), eq(activityLog.entityId, filters.agentId)))!);
  if (filters.outcome === "denied") parts.push(eq(activityLog.action, GOVERNANCE_DENIED_ACTION));
  if (filters.q) {
    const pattern = containsPattern(filters.q);
    parts.push(or(ilike(sql`${activityLog.action}`, pattern), ilike(sql`${activityLog.details} ->> 'summary'`, pattern),
      ilike(sql`${activityLog.details} ->> 'reason'`, pattern), ilike(sql`${activityLog.details} ->> 'attempt'`, pattern))!);
  }
  return parts;
}

/**
 * Text q may match on an entry: exactly what the entry displays (sanitized and cut by summarizeForHistory), and only the
 * kind and state when redacted.
 */
function visibleSearchText(fields: string[], free: Record<string, unknown>, redacted: boolean) {
  const texts = [...fields];
  if (!redacted) for (const value of Object.values(summarizeForHistory(free) as Record<string, unknown>)) if (typeof value === "string") texts.push(value);
  return texts.map(text => text.toLowerCase());
}

type RequestRow = typeof governanceRequests.$inferSelect;
type ActivityRow = typeof activityLog.$inferSelect;
type Cursor = { micros: bigint; id: string };

export function resolveGovernanceHistoryRange(input: { from?: string; to?: string }, now = new Date()) {
  const to = input.to ? new Date(input.to) : now;
  const from = input.from ? new Date(input.from) : new Date(to.getTime() - GOVERNANCE_HISTORY_DEFAULT_DAYS * DAY_MS);
  if (Number.isNaN(to.getTime()) || Number.isNaN(from.getTime())) throw badRequest("Invalid history period");
  if (from >= to) throw badRequest("The history period must start before it ends");
  if (to.getTime() - from.getTime() > GOVERNANCE_HISTORY_MAX_DAYS * DAY_MS)
    throw badRequest(`The history period can cover at most ${GOVERNANCE_HISTORY_MAX_DAYS} days`);
  return { from, to };
}

function encodeCursor(cursor: Cursor) {
  return Buffer.from(`${cursor.micros.toString()}|${cursor.id}`, "utf8").toString("base64url");
}

function decodeCursor(value: string | undefined): Cursor | null {
  if (!value) return null;
  const decoded = Buffer.from(value, "base64url").toString("utf8");
  const match = /^(\d{1,20})\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(decoded);
  if (!match) throw badRequest("Invalid history cursor");
  return { micros: BigInt(match[1]!), id: match[2]! };
}

function microsToIso(micros: bigint) {
  return new Date(Number(micros / 1000n)).toISOString();
}

/** Credential-shaped keys and values removed (native sanitizer), strings and lists truncated, depth bounded. */
export function summarizeForHistory(value: unknown, depth = 0): unknown {
  if (typeof value === "string") return value.length > STRING_MAX ? `${value.slice(0, STRING_MAX)}…` : value;
  if (value === null || typeof value !== "object") return value;
  if (depth >= DEPTH_MAX) return "[truncated]";
  if (Array.isArray(value)) {
    const items = value.slice(0, ARRAY_MAX).map(item => summarizeForHistory(item, depth + 1));
    return value.length > ARRAY_MAX ? [...items, `[${value.length - ARRAY_MAX} more]`] : items;
  }
  const sanitized = sanitizeRecord(value as Record<string, unknown>);
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(sanitized)) {
    // Soft-retirement impact plans list task ids per status; history keeps the counts only.
    if (key === "openIssues" && entry && typeof entry === "object" && !Array.isArray(entry)) {
      const plan = entry as { total?: unknown; byStatus?: Record<string, { count?: unknown }> };
      out[key] = { total: plan.total ?? null, byStatus: Object.fromEntries(Object.entries(plan.byStatus ?? {})
        .map(([status, item]) => [status, { count: item?.count ?? 0 }])) };
      continue;
    }
    out[key] = summarizeForHistory(entry, depth + 1);
  }
  return out;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringField(source: Record<string, unknown>, key: string) {
  return typeof source[key] === "string" ? source[key] as string : null;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function uuidOrNull(value: unknown) {
  return typeof value === "string" && UUID_RE.test(value) ? value : null;
}

/** The request id an activity row names: details.governanceRequestId, or details.requestId on governance.* rows. */
function activityRequestId(row: Pick<ActivityRow, "action" | "details">) {
  const details = record(row.details);
  return uuidOrNull(details.governanceRequestId) ?? (row.action.startsWith("governance.") ? uuidOrNull(details.requestId) : null);
}

/** Detail keys that name tasks: issueId, issueIds and any key ending in IssueId/IssueIds (sourceIssueId, linkedIssueIds, ...). */
const ISSUE_KEY_RE = /^(?:issue|.+Issue)Ids?$/;

/** Task ids an activity row references directly (entity, or any task-id detail key at the top level of details). */
export function activityIssueIds(row: Pick<ActivityRow, "entityType" | "entityId" | "details">) {
  const details = record(row.details);
  const ids = new Set<string>();
  if (row.entityType === "issue" && uuidOrNull(row.entityId)) ids.add(row.entityId);
  for (const [key, value] of Object.entries(details)) {
    if (!ISSUE_KEY_RE.test(key)) continue;
    for (const item of Array.isArray(value) ? value : [value]) { const id = uuidOrNull(item); if (id) ids.add(id); }
  }
  return ids;
}

/** Of the given task ids, the ones the caller may read (missing tasks are unreadable). Native read rules. */
async function readableIssueIds(db: Db, companyId: string, actor: AuthorizationActor, ids: Set<string>) {
  if (!ids.size) return new Set<string>();
  const rows = await db.select({ id: issues.id, projectId: issues.projectId }).from(issues)
    .where(and(eq(issues.companyId, companyId), inArray(issues.id, [...ids])));
  if (!rows.length) return new Set<string>();
  const decisions = await authorizationService(db).decideReads(actor as Parameters<ReturnType<typeof authorizationService>["decideReads"]>[0],
    rows.map(row => ({ type: "issue" as const, companyId, issueId: row.id, projectId: row.projectId })));
  return new Set(rows.filter((_row, index) => decisions[index]?.allowed === true).map(row => row.id));
}

type MeasureContext = { db: Db; companyId: string; actor: AuthorizationActor; minSample: number; windowDays: number; now: Date };

function round(value: number) {
  return Math.round(value * 1e6) / 1e6;
}

type MeasuredWindow = GovernanceMeasurementWindow & {
  /** Runs per attributed configuration revision (Phase 4A stamp, else inferred); key "" = no revision. Internal. */
  revisionRuns: Map<string, number>;
};

async function measureWindow(ctx: MeasureContext, agentId: string, from: Date, to: Date): Promise<MeasuredWindow> {
  const { performance, issues: detail } = await getGovernancePerformanceWithIssues(ctx.db, ctx.companyId, ctx.actor,
    { agentId, from, to, minSample: ctx.minSample });
  const merged = mergeWindow(from, to, performance.cohorts, performance.cohorts, detail);
  const observedModels: Record<string, number> = {};
  const revisionRuns = new Map<string, number>();
  let nonTerminal = 0;
  for (const cohort of performance.cohorts) {
    nonTerminal += cohort.runs.nonTerminal;
    for (const [model, runs] of Object.entries(detail.observedModels?.[cohort.key] ?? {}))
      observedModels[model] = (observedModels[model] ?? 0) + runs;
    const revisionKey = cohort.configRevisionId ?? "";
    revisionRuns.set(revisionKey, (revisionRuns.get(revisionKey) ?? 0) + cohort.runs.total);
  }
  // Queued or running runs have no (or only part of their) cost yet: the window's cost is not complete.
  const costCompleteness = merged.costCompleteness === "complete" && nonTerminal > 0 ? "partial" : merged.costCompleteness;
  return { ...merged, costCompleteness, sample: merged.runs < ctx.minSample ? "insufficient_sample" : "ok", observedModels,
    truncated: performance.provenance.truncated, revisionRuns };
}

function publicWindow(window: MeasuredWindow | null): GovernanceMeasurementWindow | null {
  if (!window) return null;
  const { revisionRuns: _revisionRuns, ...rest } = window;
  return rest;
}

type ChangePoint = { subjectAgentId: string | null; routineId: string | null; changeAt: Date | null;
  changeSource: GovernanceMeasurement["changeSource"]; ownRevisionId: string | null; blocked?: { status: GovernanceMeasurement["status"]; reason: string } };

async function changePoint(db: Db, request: RequestRow): Promise<ChangePoint> {
  const result = record(request.applyResult);
  const appliedAt = request.appliedAt!;
  const postRevisionId = uuidOrNull(result.postRevisionId);
  switch (request.action) {
    case "agent_set_model":
    case "agent_set_skills": {
      const [revision] = postRevisionId ? await db.select({ createdAt: agentConfigRevisions.createdAt }).from(agentConfigRevisions)
        .where(and(eq(agentConfigRevisions.companyId, request.companyId), eq(agentConfigRevisions.id, postRevisionId))) : [];
      return { subjectAgentId: request.targetId, routineId: null, changeAt: revision?.createdAt ?? appliedAt,
        changeSource: revision ? "config_revision" : "applied_at", ownRevisionId: postRevisionId };
    }
    case "routine_set_schedule":
    case "routine_pause":
    case "routine_resume": {
      const routineId = request.targetId;
      const [routine] = routineId ? await db.select({ assigneeAgentId: routines.assigneeAgentId }).from(routines)
        .where(and(eq(routines.companyId, request.companyId), eq(routines.id, routineId))) : [];
      const [revision] = postRevisionId ? await db.select({ createdAt: routineRevisions.createdAt, snapshot: routineRevisions.snapshot })
        .from(routineRevisions)
        .where(and(eq(routineRevisions.companyId, request.companyId), eq(routineRevisions.id, postRevisionId))) : [];
      // The assignee at the change point (post-change revision snapshot), not the routine's current assignee.
      const snapshotRoutine = revision ? record(record(revision.snapshot).routine) : null;
      const assignee = snapshotRoutine && "assigneeAgentId" in snapshotRoutine ? uuidOrNull(snapshotRoutine.assigneeAgentId)
        : routine?.assigneeAgentId ?? null;
      const point: ChangePoint = { subjectAgentId: assignee, routineId, changeAt: revision?.createdAt ?? appliedAt,
        changeSource: revision ? "routine_revision" : "applied_at", ownRevisionId: postRevisionId };
      if (!routine) return { ...point, blocked: { status: "not_measurable", reason: "The routine no longer exists." } };
      if (!assignee) return { ...point, blocked: { status: "not_measurable", reason: "The routine had no assigned agent to measure." } };
      return point;
    }
    case "agent_soft_retire":
      return { subjectAgentId: request.targetId, routineId: null, changeAt: appliedAt, changeSource: "applied_at", ownRevisionId: null };
    case "worker_hire": {
      const approvalId = uuidOrNull(result.approvalId);
      const [approval] = approvalId ? await db.select({ status: approvals.status, decidedAt: approvals.decidedAt }).from(approvals)
        .where(and(eq(approvals.companyId, request.companyId), eq(approvals.id, approvalId))) : [];
      if (approval?.status === "approved" && approval.decidedAt)
        return { subjectAgentId: request.targetId, routineId: null, changeAt: approval.decidedAt, changeSource: "hire_approval", ownRevisionId: null };
      return { subjectAgentId: request.targetId, routineId: null, changeAt: null, changeSource: "none", ownRevisionId: null,
        blocked: { status: "not_activated", reason: `The native hire approval is ${approval?.status ?? "missing"}; the worker is not active.` } };
    }
    default:
      return { subjectAgentId: null, routineId: null, changeAt: null, changeSource: "none", ownRevisionId: null,
        blocked: { status: "not_measurable", reason: "This kind is not measured." } };
  }
}

/**
 * Other changes dated anywhere in the measured span [from, to), the exclusion gap around the change included (a change in
 * the gap shapes the whole after window): native config revisions, routine revisions and applied governance requests.
 */
async function confounders(db: Db, request: RequestRow, point: ChangePoint, span: [Date, Date]) {
  const inWindows = (column: typeof agentConfigRevisions.createdAt | typeof routineRevisions.createdAt | typeof governanceRequests.appliedAt) =>
    and(gte(column, span[0]), lt(column, span[1]));
  const subject = point.subjectAgentId!;
  const [configRows, routineRows, requestRows] = await Promise.all([
    db.select({ id: agentConfigRevisions.id, at: agentConfigRevisions.createdAt }).from(agentConfigRevisions).where(and(
      eq(agentConfigRevisions.companyId, request.companyId), eq(agentConfigRevisions.agentId, subject), inWindows(agentConfigRevisions.createdAt),
      point.ownRevisionId ? ne(agentConfigRevisions.id, point.ownRevisionId) : undefined)),
    point.routineId ? db.select({ id: routineRevisions.id, at: routineRevisions.createdAt }).from(routineRevisions).where(and(
      eq(routineRevisions.companyId, request.companyId), eq(routineRevisions.routineId, point.routineId), inWindows(routineRevisions.createdAt),
      point.ownRevisionId ? ne(routineRevisions.id, point.ownRevisionId) : undefined)) : Promise.resolve([]),
    db.select({ id: governanceRequests.id, at: governanceRequests.appliedAt }).from(governanceRequests)
      .leftJoin(routines, and(eq(routines.companyId, request.companyId), eq(routines.id, governanceRequests.targetId)))
      .where(and(
        eq(governanceRequests.companyId, request.companyId), ne(governanceRequests.id, request.id), isNotNull(governanceRequests.appliedAt),
        inWindows(governanceRequests.appliedAt),
        or(eq(governanceRequests.targetId, subject), eq(routines.assigneeAgentId, subject),
          point.routineId ? eq(governanceRequests.targetId, point.routineId) : undefined,
          // Task transfers onto or off the subject change its workload.
          sql`${governanceRequests.params} ->> 'toAgentId' = ${subject}`,
          sql`${governanceRequests.applyResult} ->> 'fromAgentId' = ${subject}`),
      )),
  ]);
  return [
    ...configRows.map(row => ({ kind: "agent_config_revision", id: row.id, at: row.at.toISOString() })),
    ...routineRows.map(row => ({ kind: "routine_revision", id: row.id, at: row.at.toISOString() })),
    ...requestRows.map(row => ({ kind: "governance_request", id: row.id, at: row.at!.toISOString() })),
  ].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
}

/** Before/after measurement of one applied structural change. Exported for tests. */
export async function measureGovernanceChange(ctx: MeasureContext, request: RequestRow): Promise<GovernanceMeasurement> {
  const exclusionMs = GOVERNANCE_EVOLUTION_EXCLUSION_HOURS * HOUR_MS;
  const point = await changePoint(ctx.db, request);
  const base: GovernanceMeasurement = {
    status: "pending", statusReason: "", subjectAgentId: point.subjectAgentId, changeAt: point.changeAt?.toISOString() ?? null,
    changeSource: point.changeSource, windowDays: 0, exclusionHours: GOVERNANCE_EVOLUTION_EXCLUSION_HOURS, minSample: ctx.minSample,
    before: null, after: null, confounders: [], modelConfirmed: null, modelShare: null,
    delta: { successRate: null, providerFailureShare: null, verifiedRate: null, costPerRunCents: null }, deltaWithheld: [],
  };
  if (point.blocked) return { ...base, status: point.blocked.status, statusReason: point.blocked.reason, deltaWithheld: [point.blocked.status] };
  const changeAt = point.changeAt!;
  const afterFrom = new Date(changeAt.getTime() + exclusionMs);
  const lengthMs = Math.min(ctx.windowDays * DAY_MS, ctx.now.getTime() - afterFrom.getTime());
  if (lengthMs <= 0)
    return { ...base, statusReason: `The after window opens ${GOVERNANCE_EVOLUTION_EXCLUSION_HOURS} hours after the change.`,
      deltaWithheld: ["pending"] };
  const afterTo = new Date(afterFrom.getTime() + lengthMs);
  const beforeTo = new Date(changeAt.getTime() - exclusionMs);
  const beforeFrom = new Date(beforeTo.getTime() - lengthMs);
  const hire = request.action === "worker_hire";
  // A hire has no before window: its span starts after the activation itself.
  const span: [Date, Date] = hire ? [new Date(changeAt.getTime() + 1), afterTo] : [beforeFrom, afterTo];
  const [before, after, found] = await Promise.all([
    hire ? Promise.resolve(null) : measureWindow(ctx, point.subjectAgentId!, beforeFrom, beforeTo),
    measureWindow(ctx, point.subjectAgentId!, afterFrom, afterTo),
    confounders(ctx.db, request, point, span),
  ]);
  const confounderList: GovernanceMeasurement["confounders"] = [...found];
  if (before?.truncated || after.truncated) confounderList.push({ kind: "registry_truncated", id: request.id, at: changeAt.toISOString() });
  // Model/skills changes: the registry attributes each run to a configuration revision (governance stamp, else inferred).
  // After-window runs on another revision, or before-window runs already on the post-change revision, break the split.
  if (point.changeSource === "config_revision" && point.ownRevisionId) {
    const own = point.ownRevisionId;
    const afterOther = [...after.revisionRuns].reduce((total, [id, runs]) => total + (id === own ? 0 : runs), 0);
    const beforeOwn = before?.revisionRuns.get(own) ?? 0;
    if (afterOther + beforeOwn > 0)
      confounderList.push({ kind: "revision_mismatch", id: own, at: changeAt.toISOString(), runs: afterOther + beforeOwn });
  }
  const withheld: string[] = [];
  const delta = { ...base.delta };
  const insufficient = after.sample === "insufficient_sample" || before?.sample === "insufficient_sample";
  if (!before) withheld.push("no_baseline");
  else if (insufficient) withheld.push("insufficient_sample");
  else {
    const rateDelta = (key: "success" | "providerFailureShare" | "verified", name: string) => {
      const b = before.rates[key], a = after.rates[key];
      if (b.value === null || a.value === null) { withheld.push(`${name}_no_data`); return null; }
      // Each rate has its own denominator (terminal runs, completed tasks, ...): gate it on minSample too.
      if (b.denominator < ctx.minSample || a.denominator < ctx.minSample) { withheld.push(`${name}_insufficient_sample`); return null; }
      return round(a.value - b.value);
    };
    delta.successRate = rateDelta("success", "success_rate");
    delta.providerFailureShare = rateDelta("providerFailureShare", "provider_failure_share");
    delta.verifiedRate = rateDelta("verified", "verified_rate");
    if (before.costCompleteness !== "complete" || after.costCompleteness !== "complete" || before.runs === 0 || after.runs === 0)
      withheld.push("cost_incomplete");
    else delta.costPerRunCents = round(after.knownCostCents! / after.runs - before.knownCostCents! / before.runs);
  }
  let modelConfirmed: boolean | null = null;
  let modelShare: number | null = null;
  if (request.action === "agent_set_model") {
    const billed = Object.values(after.observedModels).reduce((total, runs) => total + runs, 0);
    const newModelRuns = after.observedModels[String(record(request.params).model)] ?? 0;
    modelConfirmed = billed ? newModelRuns > 0 : null;
    modelShare = billed ? round(newModelRuns / billed) : null;
  }
  const status: GovernanceMeasurement["status"] = insufficient ? "insufficient_sample" : !before ? "no_baseline"
    : confounderList.length ? "confounded" : "measured";
  // Confounded deltas are still reported (flagged, not hidden) but marked as not attributable.
  if (status === "confounded") withheld.push("confounded");
  const reasons: Record<GovernanceMeasurement["status"], string> = {
    insufficient_sample: `Fewer than ${ctx.minSample} runs on ${before && before.runs < ctx.minSample && after.runs < ctx.minSample ? "both sides"
      : after.runs < ctx.minSample ? "the after side" : "the before side"}; no deltas are shown.`,
    no_baseline: "A new worker has no before window; only the after window is reported.",
    confounded: `${confounderList.length} other change(s) landed in or between the windows; the comparison is not attributable to this change alone.`,
    measured: "Both windows have enough runs and no other change landed between the start of the before window and the end of the after window.",
    pending: "", not_activated: "", not_measurable: "",
  };
  return { ...base, status, statusReason: reasons[status], windowDays: round(lengthMs / DAY_MS), before: publicWindow(before),
    after: publicWindow(after), confounders: confounderList, modelConfirmed, modelShare, delta, deltaWithheld: withheld };
}

function requestState(request: RequestRow) {
  if (request.appliedAt) return "applied";
  return stringField(record(request.applyResult), "invalidated") ?? "invalidated";
}

function resultSummary(request: RequestRow) {
  if (!request.appliedAt) return null;
  const result = record(request.applyResult);
  const picked: Record<string, unknown> = {};
  for (const key of RESULT_FIELDS) if (key in result) picked[key] = result[key];
  if (result.withdrawn) picked.withdrawn = result.withdrawn;
  return summarizeForHistory(picked) as Record<string, unknown>;
}

/**
 * One page of organizational history for the company owner. Read-only: unlike the request list, it
 * never closes stale requests or withdraws approval cards.
 */
export async function getGovernanceHistory(db: Db, companyId: string, actor: AuthorizationActor, policy: GovernancePolicy,
  input: { from: Date; to: Date; cursor?: string; limit?: number; now?: Date; filters?: GovernanceHistoryFilters }): Promise<GovernanceHistory> {
  const now = input.now ?? new Date();
  const limit = input.limit ?? GOVERNANCE_HISTORY_DEFAULT_LIMIT;
  const cursor = decodeCursor(input.cursor);
  const fromIso = input.from.toISOString(), toIso = input.to.toISOString();
  const filters = pickGovernanceHistoryFilters(input.filters ?? {});
  const requestFilters = requestFilterConditions(filters);
  const activityFilters = activityFilterConditions(filters);

  const requestAt = sql`coalesce(${governanceRequests.appliedAt}, least(${governanceRequests.invalidatedAt}, ${governanceRequests.expiresAt}))`;
  const requestMicros = sql<string>`floor(extract(epoch from ${requestAt}) * 1000000)::bigint::text`;
  const activityMicros = sql<string>`floor(extract(epoch from ${activityLog.createdAt}) * 1000000)::bigint::text`;
  const actionFilter = or(sql`${activityLog.action} like 'governance.%'`, sql`${activityLog.action} like 'approval.%'`,
    inArray(activityLog.action, NATIVE_ACTIONS));

  type Item = { micros: bigint; id: string; redacted: boolean }
    & ({ type: "request"; request: RequestRow } | { type: "activity"; row: ActivityRow });
  /** The next `size` matching rows of both sources after `after`, newest first. */
  const scanBatch = async (after: Cursor | null, size: number): Promise<Item[]> => {
    const [requestRows, activityRows] = await Promise.all([
      !requestFilters ? Promise.resolve([]) : db.select({ request: governanceRequests, micros: requestMicros }).from(governanceRequests).where(and(
        ...requestFilters,
        eq(governanceRequests.companyId, companyId),
        // created_at index bound: an entry's time is at most a request lifetime after its creation.
        gte(governanceRequests.createdAt, new Date(input.from.getTime() - REQUEST_LIFETIME_BOUND_MS)), lt(governanceRequests.createdAt, input.to),
        or(isNotNull(governanceRequests.appliedAt), isNotNull(governanceRequests.invalidatedAt)),
        sql`${requestAt} >= ${fromIso}::timestamptz and ${requestAt} < ${toIso}::timestamptz`,
        after ? sql`(floor(extract(epoch from ${requestAt}) * 1000000)::bigint, ${governanceRequests.id}) < (${after.micros.toString()}::bigint, ${after.id}::uuid)` : undefined,
      )).orderBy(desc(requestAt), desc(governanceRequests.id)).limit(size),
      !activityFilters ? Promise.resolve([]) : db.select({ row: activityLog, micros: activityMicros }).from(activityLog).where(and(
        ...activityFilters, eq(activityLog.companyId, companyId), gte(activityLog.createdAt, input.from), lt(activityLog.createdAt, input.to), actionFilter,
        after ? sql`(floor(extract(epoch from ${activityLog.createdAt}) * 1000000)::bigint, ${activityLog.id}) < (${after.micros.toString()}::bigint, ${after.id}::uuid)` : undefined,
      )).orderBy(desc(activityLog.createdAt), desc(activityLog.id)).limit(size),
    ]);
    return [
      ...requestRows.map((row): Item => ({ type: "request", micros: BigInt(row.micros), id: row.request.id, request: row.request, redacted: false })),
      ...activityRows.map((row): Item => ({ type: "activity", micros: BigInt(row.micros), id: row.row.id, row: row.row, redacted: false })),
    ].sort((a, b) => (a.micros === b.micros ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.micros < b.micros ? 1 : -1)).slice(0, size);
  };

  /** Marks each item redacted when it references a task the caller may not read (native read rules). */
  const markRedacted = async (items: Item[]) => {
    const batchRequests = items.flatMap(item => item.type === "request" ? [item.request] : []);
    const batchActivity = items.flatMap(item => item.type === "activity" ? [item.row] : []);
    const referencedRequestIds = [...new Set(batchActivity.flatMap(row => { const id = activityRequestId(row); return id ? [id] : []; }))];
    const approvalIds = [...new Set(batchActivity.filter(row => row.entityType === "approval" && uuidOrNull(row.entityId)).map(row => row.entityId))];
    const [referenced, approvalLinks] = await Promise.all([
      referencedRequestIds.length ? db.select({ id: governanceRequests.id, issueId: governanceRequests.issueId }).from(governanceRequests)
        .where(and(eq(governanceRequests.companyId, companyId), inArray(governanceRequests.id, referencedRequestIds))) : Promise.resolve([]),
      approvalIds.length ? db.select({ approvalId: issueApprovals.approvalId, issueId: issueApprovals.issueId }).from(issueApprovals)
        .where(and(eq(issueApprovals.companyId, companyId), inArray(issueApprovals.approvalId, approvalIds))) : Promise.resolve([]),
    ]);
    const requestIssue = new Map(referenced.map(row => [row.id, row.issueId]));
    const issuesByApproval = new Map<string, string[]>();
    for (const link of approvalLinks) issuesByApproval.set(link.approvalId, [...(issuesByApproval.get(link.approvalId) ?? []), link.issueId]);
    const activityIssues = new Map(batchActivity.map(row => {
      const ids = activityIssueIds(row);
      const requestId = activityRequestId(row);
      const linked = requestId ? requestIssue.get(requestId) : null;
      if (linked) ids.add(linked);
      if (row.entityType === "approval") for (const id of issuesByApproval.get(row.entityId) ?? []) ids.add(id);
      return [row.id, ids];
    }));
    const allIssueIds = new Set<string>([...batchRequests.flatMap(row => row.issueId ? [row.issueId] : []),
      ...[...activityIssues.values()].flatMap(ids => [...ids])]);
    const readable = await readableIssueIds(db, companyId, actor, allIssueIds);
    for (const item of items) item.redacted = item.type === "request"
      ? Boolean(item.request.issueId && !readable.has(item.request.issueId))
      : [...(activityIssues.get(item.row.id) ?? [])].some(id => !readable.has(id));
  };

  // Filters never match on withheld data (rules.filterPrivacy): q and entityId are re-checked against what the caller sees.
  const term = filters.q?.toLowerCase();
  const matchesVisible = (item: Item) => {
    if (filters.entityId && item.redacted && (item.type === "request" ? item.request.targetType : item.row.entityType) === "issue") return false;
    if (!term) return true;
    const texts = item.type === "request"
      ? visibleSearchText([item.request.action, requestState(item.request)],
        { reason: record(item.request.params).reason, summary: record(item.request.params).summary }, item.redacted)
      : visibleSearchText([item.row.action],
        { summary: record(item.row.details).summary, reason: record(item.row.details).reason, attempt: record(item.row.details).attempt }, item.redacted);
    return texts.some(text => text.includes(term));
  };

  // Rows the re-check drops never count toward the page: the scan continues until limit + 1 visible entries are found or the
  // range is exhausted, and hasMore and the cursor come from visible entries only, so a dropped row never shapes the response.
  const visible: Item[] = [];
  let scanAfter = cursor;
  let batchSize = limit + 1;
  for (;;) {
    const batch = await scanBatch(scanAfter, batchSize);
    if (batch.length) {
      await markRedacted(batch);
      for (const item of batch) if (matchesVisible(item)) visible.push(item);
      const tail = batch[batch.length - 1]!;
      scanAfter = { micros: tail.micros, id: tail.id };
    }
    if (visible.length > limit || batch.length < batchSize) break;
    batchSize = Math.min(batchSize * 2, SCAN_BATCH_MAX);
  }
  const page = visible.slice(0, limit);
  const hasMore = visible.length > limit;

  const pageRequests = page.flatMap(item => item.type === "request" ? [item.request] : []);
  const requestIds = pageRequests.map(row => row.id);
  const earliestCreated = pageRequests.reduce<Date | null>((min, row) => (!min || row.createdAt < min ? row.createdAt : min), null);
  const related = requestIds.length ? await db.select({ id: activityLog.id, action: activityLog.action, at: activityLog.createdAt,
    governanceRequestId: sql<string | null>`${activityLog.details} ->> 'governanceRequestId'`,
    requestId: sql<string | null>`${activityLog.details} ->> 'requestId'` })
    .from(activityLog).where(and(eq(activityLog.companyId, companyId), gte(activityLog.createdAt, earliestCreated!),
      lt(activityLog.createdAt, input.to),
      or(sql`${activityLog.details} ->> 'governanceRequestId' in (${sql.join(requestIds.map(id => sql`${id}`), sql`, `)})`,
        and(sql`${activityLog.action} like 'governance.%'`,
          sql`${activityLog.details} ->> 'requestId' in (${sql.join(requestIds.map(id => sql`${id}`), sql`, `)})`)),
    )).orderBy(activityLog.createdAt, activityLog.id).limit(RELATED_ACTIVITY_LIMIT) : [];

  const relatedByRequest = new Map<string, Array<{ id: string; action: string; at: string }>>();
  for (const row of related) {
    const id = row.governanceRequestId ?? (row.action.startsWith("governance.") ? row.requestId : null);
    if (!id) continue;
    relatedByRequest.set(id, [...(relatedByRequest.get(id) ?? []), { id: row.id, action: row.action, at: row.at.toISOString() }]);
  }

  const ctx: MeasureContext = { db, companyId, actor, now,
    minSample: policy.evolution?.minSample ?? GOVERNANCE_PERFORMANCE_DEFAULT_MIN_SAMPLE,
    windowDays: policy.evolution?.measurementWindowDays ?? GOVERNANCE_EVOLUTION_DEFAULT_WINDOW_DAYS };
  const measurements = new Map(await Promise.all(page
    .flatMap(item => item.type === "request" && item.request.appliedAt && MEASURED.has(item.request.action) ? [item.request] : [])
    .map(async row => [row.id, await measureGovernanceChange(ctx, row)] as const)));

  const entries: GovernanceHistoryEntry[] = page.map((item): GovernanceHistoryEntry => {
    const at = microsToIso(item.micros);
    const redacted = item.redacted;
    if (item.type === "request") {
      const row = item.request;
      const result = record(row.applyResult);
      const request: GovernanceHistoryRequest = {
        id: row.id, action: row.action, origin: row.origin, outcome: row.appliedAt ? "applied" : "invalidated", state: requestState(row),
        at, createdAt: row.createdAt.toISOString(), proposedByAgentId: row.origin === "agent" ? row.agentId : null,
        appliedBy: row.appliedAt ? { type: row.appliedByType ?? "user", id: row.appliedById ?? "unknown" } : null,
        target: { type: row.targetType, id: redacted && row.targetType === "issue" ? null : (row.targetId ?? row.incidentId) },
        policyRevision: row.policyRevision, approvalId: row.approvalId,
        preRevisionId: uuidOrNull(result.preRevisionId), postRevisionId: uuidOrNull(result.postRevisionId),
        params: redacted ? null : summarizeForHistory(row.params ?? {}) as Record<string, unknown>,
        result: redacted ? null : resultSummary(row),
        relatedActivity: relatedByRequest.get(row.id) ?? [],
        measurement: measurements.get(row.id) ?? null,
        redacted,
      };
      return { type: "request", at, request };
    }
    const row = item.row;
    const activity: GovernanceHistoryActivity = {
      id: row.id, action: row.action, at, actorType: row.actorType, actorId: row.actorId ?? null, entityType: row.entityType,
      entityId: redacted && row.entityType === "issue" ? null : row.entityId,
      governanceRequestId: activityRequestId(row),
      details: redacted ? null : row.details ? summarizeForHistory(row.details) as Record<string, unknown> : null,
      redacted,
    };
    return { type: "activity", at, activity };
  });

  const last = page[page.length - 1];
  return {
    generatedAt: now.toISOString(), range: { from: fromIso, to: toIso }, limit, filters, entries,
    nextCursor: hasMore && last ? encodeCursor({ micros: last.micros, id: last.id }) : null,
    rules: GOVERNANCE_HISTORY_RULES,
  };
}
