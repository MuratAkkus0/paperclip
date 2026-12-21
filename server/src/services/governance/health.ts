/**
 * Governance observability metrics (spec section 13): an owner-only, read-only, deterministic view of governance
 * queue backlog, recovery latency and failures, duplicate suppression, policy denials, approval delays and
 * experiment outcomes. Every number comes from persisted rows (or, for worker run times, this process's memory, as
 * labelled); a value that is not recorded is null, never zero. Task-bound rows (provider recovery incidents and
 * settlements, notifications bound to a task, denial reasons about a task) follow the caller's native issue read access.
 * No LLM, no sampling: the same rows, period and time give the same result.
 */
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lt, sql } from "drizzle-orm";
import {
  activityLog, approvals, governanceExperiments, governanceNotifications, governanceObjectives, governanceRequests,
  issueRecoveryActions, issues, type Db,
} from "@paperclipai/db";
import type { GovernanceHealthMetrics, GovernancePolicy } from "@paperclipai/shared";
import { authorizationService, type AuthorizationActor } from "../authorization.js";
import { NATIVE_PROVIDER_USAGE_LIMIT } from "../native-runtime/provider-limit-resume.js";
import { GOVERNANCE_DENIED_ACTION } from "./denials.js";
import { summarizeForHistory } from "./display-sanitize.js";
import { experimentPendingDecision } from "./experiments.js";
import { GOVERNANCE_EXPERIMENT_DECISION_OVERDUE_MS, GOVERNANCE_NOTIFICATION_INTERVAL_MS } from "./notifications.js";
import { getGovernancePolicy } from "./policy.js";
import { nextAutomaticRetry } from "./recovery.js";
import { GOVERNANCE_DUPLICATE_OPEN_CODE, GOVERNANCE_REPLAYED_ACTION } from "./requests.js";
import { GOVERNANCE_HEALTH_OVERDUE_RECOVERY_MS } from "./summary.js";
import { governanceWorkerLastSuccess } from "./worker-runs.js";

/** Rows one measurement reads at most; beyond it the result is flagged truncated (a lower bound). */
export const GOVERNANCE_HEALTH_ROW_LIMIT = 500;
/** A running experiment this long past its end without moving to evaluation is overdue. */
export const GOVERNANCE_HEALTH_EXPERIMENT_END_GRACE_MS = 15 * 60_000;
/** An open notification not re-observed for this long means its evaluator is behind (two evaluation intervals). */
export const GOVERNANCE_HEALTH_NOTIFICATION_STALE_MS = 2 * GOVERNANCE_NOTIFICATION_INTERVAL_MS;
const DUPLICATE_OPEN_REASON = "This exact action already has an open request.";
const PROVIDER_SETTLED_ACTION = "issue.provider_limit_retry_settled";
/** Settlement rows read (newest first) to find the newest one on a task the caller can read. */
const PROVIDER_SETTLEMENT_SCAN = 100;
/** Denial reason shown in place of the stored text when the denied target refers to a task the caller cannot read. */
export const GOVERNANCE_HEALTH_WITHHELD_REASON = "Withheld: the refused target refers to a task you cannot read.";
/** Denial targets that can refer to a task: the task itself, a governance request bound to it, a recovery incident on it. */
const TASK_BOUND_DENIAL_TARGETS = ["issue", "governance_request", "recovery_incident"];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RULES: GovernanceHealthMetrics["rules"] = {
  objectives: "Open: configured objectives not on hold whose progress is below target and whose deadline is ahead. Overdue: progress "
    + "below target and the deadline passed (not on hold). Oldest overdue is the earliest missed deadline.",
  experiments: "Open: running or evaluating experiments, and closed ones still waiting for a keep or rollback decision. Overdue: running "
    + "more than 15 minutes past its end, or a decision waiting more than 24 hours.",
  notifications: "Open: unresolved owner notification conditions. Overdue: open conditions not re-observed for 30 minutes (two evaluation "
    + "intervals), meaning the evaluator is behind.",
  provider_recovery: "Open: active provider usage-limit incidents with no automatic Retry outcome yet, on tasks the caller can read "
    + "(at most 500 active incidents are read, oldest first; truncated beyond). Overdue: an automatic Retry more than 15 minutes past "
    + "its due time and not requested, as in health.",
  lastSuccess: "process_memory: the last successful check of any entry by this deadline worker for this company in this server process "
    + "(not the end of a full pass; other entries of the company may have failed). activity_log: the newest native provider-recovery "
    + "settlement on a task the caller can read, among the company's 100 newest settlements. Null when not recorded.",
  recoveryLatency: "Provider usage-limit incidents opened in the period whose automatic Retry was requested: time from the incident "
    + "opening to the Retry request. Nearest-rank p50 and p90.",
  recoveryFailures: "Incidents opened in the period whose automatic Retry was not requested, by native reason. Owner cancellations "
    + "are counted apart.",
  duplicateSuppression: "idempotentReplays: governance.request_replayed audit rows. duplicateRequestsRefused: denials because the exact "
    + "action already had an open request. notificationsDeduplicated: notification subjects observed in the period after their last "
    + "send without being sent again; notifications bound to a task count only when the caller can read the task (at most 500 tasks "
    + "checked, a lower bound beyond). Replays count at most one row per request and agent run. Replay and refusal counts are "
    + "company-wide counts.",
  policyDenials: "governance.request_denied rows in the period grouped by recorded reason and status. Reasons are passed through the "
    + "history display sanitizer; a refusal whose target refers to a task the caller cannot read (the task, a request bound to it, "
    + "a recovery incident on it) is counted under a fixed withheld label instead of its text. Total is company-wide.",
  approvalDelays: "Agent requests filed in the period with a native approval: filed to approved or rejected, approved to applied, "
    + "and filed to applied. Nearest-rank p50 and p90.",
  experimentOutcomes: "Experiments whose last update in the period left them kept, rolled back, stopped or with insufficient evidence.",
};

const UNMEASURED = [
  "Worker run times for objectives, experiments and notifications are kept in this server process's memory: null after a restart "
  + "until the worker completes a pass for this company, and passes on other server instances are not seen.",
  "Idempotent replays are counted from governance.request_replayed audit rows, which are written only since this metric exists "
  + "and at most once per request and agent run (repeated replays in the same run are not counted again).",
  "Recovery latency ends at the automatic Retry request; the time until the retried run starts is not included.",
];

/** Nearest-rank percentile over ascending values; null when there are none. */
export function nearestRank(sorted: number[], q: number) {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))]!;
}

export function durationStats(values: number[]) {
  const sorted = values.filter(value => Number.isFinite(value) && value >= 0).sort((a, b) => a - b);
  return { count: sorted.length, p50Ms: nearestRank(sorted, 0.5), p90Ms: nearestRank(sorted, 0.9) };
}

function reasonCounts(values: string[]) {
  const counts = new Map<string, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  return [...counts].map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

const iso = (value: Date | null | undefined) => value ? value.toISOString() : null;
const minDate = (values: Date[]) => values.length ? new Date(Math.min(...values.map(value => value.getTime()))) : null;

/** Ids of the given tasks the actor may read (native issue read rules). */
async function readableIssues(db: Db, actor: AuthorizationActor, companyId: string,
  rows: Array<{ issueId: string; projectId: string | null }>) {
  if (!rows.length) return new Set<string>();
  const decisions = await authorizationService(db).decideReads(actor, rows.map(row => ({
    type: "issue" as const, companyId, issueId: row.issueId, projectId: row.projectId,
  })));
  return new Set(rows.filter((_, index) => decisions[index]?.allowed).map(row => row.issueId));
}

async function objectiveQueue(db: Db, companyId: string, now: Date) {
  const rows = await db.select({ progress: governanceObjectives.progress, target: governanceObjectives.target,
    deadline: governanceObjectives.deadline, holdReason: governanceObjectives.holdReason })
    .from(governanceObjectives).where(eq(governanceObjectives.companyId, companyId))
    .orderBy(asc(governanceObjectives.goalId)).limit(GOVERNANCE_HEALTH_ROW_LIMIT + 1);
  const active = rows.slice(0, GOVERNANCE_HEALTH_ROW_LIMIT).filter(row => !row.holdReason && row.progress < row.target);
  const overdue = active.filter(row => row.deadline <= now);
  return { open: active.length - overdue.length, overdue: overdue.length,
    oldestOverdueSince: minDate(overdue.map(row => row.deadline)), truncated: rows.length > GOVERNANCE_HEALTH_ROW_LIMIT };
}

async function experimentQueue(db: Db, companyId: string, now: Date) {
  const rows = await db.select().from(governanceExperiments).where(and(eq(governanceExperiments.companyId, companyId),
    inArray(governanceExperiments.state, ["running", "evaluating", "insufficient_evidence", "stopped"])))
    .orderBy(asc(governanceExperiments.id)).limit(GOVERNANCE_HEALTH_ROW_LIMIT + 1);
  let open = 0;
  const overdueSince: Date[] = [];
  for (const row of rows.slice(0, GOVERNANCE_HEALTH_ROW_LIMIT)) {
    const decision = experimentPendingDecision(row);
    if (row.state === "running") {
      open += 1;
      if (row.endsAt && row.endsAt.getTime() + GOVERNANCE_HEALTH_EXPERIMENT_END_GRACE_MS < now.getTime()) overdueSince.push(row.endsAt);
    } else if (row.state === "evaluating" || decision) {
      open += 1;
      const since = row.evaluatedAt ?? row.updatedAt;
      if (decision && since.getTime() + GOVERNANCE_EXPERIMENT_DECISION_OVERDUE_MS < now.getTime()) overdueSince.push(since);
    }
  }
  return { open, overdue: overdueSince.length, oldestOverdueSince: minDate(overdueSince), truncated: rows.length > GOVERNANCE_HEALTH_ROW_LIMIT };
}

async function notificationQueue(db: Db, companyId: string, actor: AuthorizationActor, now: Date) {
  const rows = await db.select({ issueId: governanceNotifications.issueId, projectId: issues.projectId,
    lastObservedAt: governanceNotifications.lastObservedAt })
    .from(governanceNotifications)
    .leftJoin(issues, and(eq(issues.companyId, companyId), eq(issues.id, governanceNotifications.issueId)))
    .where(and(eq(governanceNotifications.companyId, companyId), isNull(governanceNotifications.resolvedAt)))
    .orderBy(asc(governanceNotifications.id)).limit(GOVERNANCE_HEALTH_ROW_LIMIT + 1);
  const listed = rows.slice(0, GOVERNANCE_HEALTH_ROW_LIMIT);
  const readable = await readableIssues(db, actor, companyId,
    listed.flatMap(row => row.issueId ? [{ issueId: row.issueId, projectId: row.projectId }] : []));
  const visible = listed.filter(row => !row.issueId || readable.has(row.issueId));
  const stale = visible.filter(row => row.lastObservedAt.getTime() + GOVERNANCE_HEALTH_NOTIFICATION_STALE_MS < now.getTime());
  return { open: visible.length, overdue: stale.length, oldestOverdueSince: minDate(stale.map(row => row.lastObservedAt)),
    truncated: rows.length > GOVERNANCE_HEALTH_ROW_LIMIT };
}

/**
 * Active provider usage-limit incidents with no automatic Retry outcome, read directly (not through the 100-row
 * recovery list, which mixes settled incidents in). The row limit applies before the read filter; truncated follows
 * the raw row count.
 */
async function recoveryQueue(db: Db, companyId: string, actor: AuthorizationActor, now: Date) {
  const { policy } = await getGovernancePolicy(db, companyId);
  const graceSeconds = policy.mode === "policy_autonomy" && policy.recovery ? policy.recovery.graceSeconds : null;
  const rows = await db.select({
    issueId: issues.id, projectId: issues.projectId,
    resetAt: sql<string | null>`${issueRecoveryActions.evidence}->>'providerLimitResetAt'`,
    automatic: sql<boolean>`coalesce(${issueRecoveryActions.evidence}->>'providerLimitAutomatic' = 'true', false)`,
    retryRequestId: sql<string | null>`${issueRecoveryActions.evidence}#>>'{providerLimitResume,requestId}'`,
  }).from(issueRecoveryActions)
    .innerJoin(issues, and(eq(issues.companyId, companyId), eq(issues.id, issueRecoveryActions.sourceIssueId)))
    .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.kind, "active_run_watchdog"),
      eq(issueRecoveryActions.cause, NATIVE_PROVIDER_USAGE_LIMIT), eq(issueRecoveryActions.status, "active"),
      sql`${issueRecoveryActions.evidence}#>>'{providerLimitResume,state}' is null`))
    .orderBy(asc(issueRecoveryActions.createdAt), asc(issueRecoveryActions.id)).limit(GOVERNANCE_HEALTH_ROW_LIMIT + 1);
  const listed = rows.slice(0, GOVERNANCE_HEALTH_ROW_LIMIT);
  const readable = await readableIssues(db, actor, companyId, listed);
  const open = listed.filter(row => readable.has(row.issueId));
  const dueTimes = open.flatMap(row => {
    const next = nextAutomaticRetry({ automatic: row.automatic, state: "active", resetAt: row.resetAt, retryRequestId: row.retryRequestId },
      graceSeconds);
    return next.at && new Date(next.at).getTime() + GOVERNANCE_HEALTH_OVERDUE_RECOVERY_MS < now.getTime() ? [new Date(next.at)] : [];
  });
  return { open: open.length, overdue: dueTimes.length, oldestOverdueSince: minDate(dueTimes),
    truncated: rows.length > GOVERNANCE_HEALTH_ROW_LIMIT };
}

/** Newest native settlement on a task the caller can read, among the company's newest settlements. */
async function lastProviderSettlement(db: Db, companyId: string, actor: AuthorizationActor) {
  const rows = await db.select({ at: activityLog.createdAt, issueId: issues.id, projectId: issues.projectId }).from(activityLog)
    .innerJoin(issues, and(eq(issues.companyId, companyId), sql`${issues.id}::text = ${activityLog.entityId}`))
    .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, PROVIDER_SETTLED_ACTION), eq(activityLog.entityType, "issue")))
    .orderBy(desc(activityLog.createdAt), desc(activityLog.id)).limit(PROVIDER_SETTLEMENT_SCAN);
  const readable = await readableIssues(db, actor, companyId, rows);
  return rows.find(row => readable.has(row.issueId))?.at ?? null;
}

async function recoveryOutcomes(db: Db, companyId: string, actor: AuthorizationActor, range: { from: Date; to: Date }) {
  const rows = await db.select({
    issueId: issueRecoveryActions.sourceIssueId, projectId: issues.projectId, createdAt: issueRecoveryActions.createdAt,
    state: sql<string | null>`${issueRecoveryActions.evidence}#>>'{providerLimitResume,state}'`,
    reason: sql<string | null>`${issueRecoveryActions.evidence}#>>'{providerLimitResume,reason}'`,
    requestedAt: sql<string | null>`${issueRecoveryActions.evidence}#>>'{providerLimitResume,requestedAt}'`,
  }).from(issueRecoveryActions)
    .innerJoin(issues, and(eq(issues.companyId, companyId), eq(issues.id, issueRecoveryActions.sourceIssueId)))
    .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.kind, "active_run_watchdog"),
      eq(issueRecoveryActions.cause, NATIVE_PROVIDER_USAGE_LIMIT),
      gte(issueRecoveryActions.createdAt, range.from), lt(issueRecoveryActions.createdAt, range.to)))
    .orderBy(asc(issueRecoveryActions.createdAt), asc(issueRecoveryActions.id)).limit(GOVERNANCE_HEALTH_ROW_LIMIT + 1);
  const listed = rows.slice(0, GOVERNANCE_HEALTH_ROW_LIMIT);
  const readable = await readableIssues(db, actor, companyId, listed);
  const visible = listed.filter(row => readable.has(row.issueId));
  const latencies = visible.flatMap(row => {
    if (row.state !== "requested" || !row.requestedAt) return [];
    const requested = new Date(row.requestedAt).getTime();
    return Number.isNaN(requested) ? [] : [requested - row.createdAt.getTime()];
  });
  const failed = visible.filter(row => row.state === "not_requested");
  return {
    latency: { ...durationStats(latencies), truncated: rows.length > GOVERNANCE_HEALTH_ROW_LIMIT },
    failures: { total: failed.length, byReason: reasonCounts(failed.map(row => row.reason ?? "unknown")),
      ownerCancelled: visible.filter(row => row.state === "cancelled").length },
  };
}

async function countActivity(db: Db, companyId: string, action: string, range: { from: Date; to: Date }) {
  const [row] = await db.select({ value: sql<number>`count(*)::int` }).from(activityLog).where(and(
    eq(activityLog.companyId, companyId), eq(activityLog.action, action),
    gte(activityLog.createdAt, range.from), lt(activityLog.createdAt, range.to)));
  return Number(row?.value ?? 0);
}

/** Task ids the given denial targets refer to (target id -> task id); missing targets refer to no task. */
async function denialTargetTasks(db: Db, companyId: string, targets: Array<{ type: string; id: string }>) {
  const ids = (type: string) => [...new Set(targets.filter(target => target.type === type).map(target => target.id))];
  const requestIds = ids("governance_request");
  const incidentIds = ids("recovery_incident");
  const [requests, incidents] = await Promise.all([
    requestIds.length ? db.select({ id: governanceRequests.id, issueId: governanceRequests.issueId }).from(governanceRequests)
      .where(and(eq(governanceRequests.companyId, companyId), inArray(governanceRequests.id, requestIds))) : Promise.resolve([]),
    incidentIds.length ? db.select({ id: issueRecoveryActions.id, issueId: issueRecoveryActions.sourceIssueId }).from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), inArray(issueRecoveryActions.id, incidentIds))) : Promise.resolve([]),
  ]);
  const tasks = new Map<string, string>();
  for (const id of ids("issue")) tasks.set(`issue:${id}`, id);
  for (const row of requests) if (row.issueId) tasks.set(`governance_request:${row.id}`, row.issueId);
  for (const row of incidents) tasks.set(`recovery_incident:${row.id}`, row.issueId);
  return tasks;
}

/** Of the given task ids, the ones the caller may read (missing tasks are unreadable). */
async function readableIssueIds(db: Db, actor: AuthorizationActor, companyId: string, ids: Set<string>) {
  if (!ids.size) return new Set<string>();
  const rows = await db.select({ issueId: issues.id, projectId: issues.projectId }).from(issues)
    .where(and(eq(issues.companyId, companyId), inArray(issues.id, [...ids])));
  return readableIssues(db, actor, companyId, rows);
}

/** A stored denial reason as history would display it (native credential sanitizer, length bounded). */
function displayReason(reason: string | null) {
  const shown = (summarizeForHistory({ reason }) as { reason?: unknown }).reason;
  return typeof shown === "string" && shown ? shown : "unknown";
}

async function denials(db: Db, companyId: string, actor: AuthorizationActor, range: { from: Date; to: Date }) {
  const reason = sql<string | null>`${activityLog.details}->>'reason'`;
  const status = sql<number>`coalesce((${activityLog.details}->>'status')::int, 0)`;
  // Inlined constant literals (not bound parameters) so the grouped and selected expressions are identical to Postgres.
  const taskBound = sql.raw(TASK_BOUND_DENIAL_TARGETS.map(type => `'${type}'`).join(", "));
  const targetType = sql<string | null>`case when ${activityLog.entityType} in (${taskBound}) then ${activityLog.entityType} end`;
  const targetId = sql<string | null>`case when ${activityLog.entityType} in (${taskBound}) then ${activityLog.entityId} end`;
  const window = and(eq(activityLog.companyId, companyId), eq(activityLog.action, GOVERNANCE_DENIED_ACTION),
    gte(activityLog.createdAt, range.from), lt(activityLog.createdAt, range.to));
  // Grouped per task-capable target so a withheld target never shows its reason; regrouped by displayed reason below.
  const groups = await db.select({ reason, status, targetType, targetId, count: sql<number>`count(*)::int` }).from(activityLog).where(window)
    .groupBy(reason, status, targetType, targetId).orderBy(sql`count(*) desc`, reason, status, targetType, targetId)
    .limit(GOVERNANCE_HEALTH_ROW_LIMIT + 1);
  const listed = groups.slice(0, GOVERNANCE_HEALTH_ROW_LIMIT);
  const targets = listed.flatMap(row => row.targetType && row.targetId && UUID_RE.test(row.targetId)
    ? [{ type: row.targetType, id: row.targetId }] : []);
  const tasks = await denialTargetTasks(db, companyId, targets);
  const readable = await readableIssueIds(db, actor, companyId, new Set(tasks.values()));
  const merged = new Map<string, { reason: string; status: number; count: number }>();
  for (const row of listed) {
    const task = row.targetType && row.targetId ? tasks.get(`${row.targetType}:${row.targetId}`) : undefined;
    const shown = task && !readable.has(task) ? GOVERNANCE_HEALTH_WITHHELD_REASON : displayReason(row.reason);
    const key = JSON.stringify([shown, Number(row.status)]);
    const entry = merged.get(key) ?? { reason: shown, status: Number(row.status), count: 0 };
    entry.count += Number(row.count);
    merged.set(key, entry);
  }
  const byReason = [...merged.values()].sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason) || a.status - b.status);
  const [total] = await db.select({ value: sql<number>`count(*)::int` }).from(activityLog).where(window);
  const [duplicates] = await db.select({ value: sql<number>`count(*)::int` }).from(activityLog).where(and(window,
    sql`(${activityLog.details}->>'code' = ${GOVERNANCE_DUPLICATE_OPEN_CODE} or ${activityLog.details}->>'reason' = ${DUPLICATE_OPEN_REASON})`));
  return {
    policyDenials: { total: Number(total?.value ?? 0), truncated: byReason.length > 50 || groups.length > GOVERNANCE_HEALTH_ROW_LIMIT,
      byReason: byReason.slice(0, 50) },
    duplicateRequestsRefused: Number(duplicates?.value ?? 0),
  };
}

/** Notification subjects re-observed after their last send; task-bound ones only when the caller can read the task. */
async function deduplicatedNotifications(db: Db, companyId: string, actor: AuthorizationActor, range: { from: Date; to: Date }) {
  const rows = await db.select({ issueId: governanceNotifications.issueId, projectId: issues.projectId, count: sql<number>`count(*)::int` })
    .from(governanceNotifications)
    .leftJoin(issues, and(eq(issues.companyId, companyId), eq(issues.id, governanceNotifications.issueId)))
    .where(and(eq(governanceNotifications.companyId, companyId), isNotNull(governanceNotifications.lastNotifiedAt),
      sql`${governanceNotifications.lastObservedAt} > ${governanceNotifications.lastNotifiedAt}`,
      gte(governanceNotifications.lastObservedAt, range.from), lt(governanceNotifications.lastObservedAt, range.to)))
    .groupBy(governanceNotifications.issueId, issues.projectId)
    .orderBy(sql`${governanceNotifications.issueId} asc nulls first`).limit(GOVERNANCE_HEALTH_ROW_LIMIT + 1);
  const listed = rows.slice(0, GOVERNANCE_HEALTH_ROW_LIMIT);
  const readable = await readableIssues(db, actor, companyId,
    listed.flatMap(row => row.issueId ? [{ issueId: row.issueId, projectId: row.projectId }] : []));
  return listed.reduce((sum, row) => sum + (!row.issueId || readable.has(row.issueId) ? Number(row.count) : 0), 0);
}

async function approvalDelays(db: Db, companyId: string, range: { from: Date; to: Date }) {
  const rows = await db.select({ createdAt: governanceRequests.createdAt, appliedAt: governanceRequests.appliedAt,
    decidedAt: approvals.decidedAt, status: approvals.status })
    .from(governanceRequests)
    .innerJoin(approvals, and(eq(approvals.companyId, companyId), eq(approvals.id, governanceRequests.approvalId)))
    .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.origin, "agent"),
      gte(governanceRequests.createdAt, range.from), lt(governanceRequests.createdAt, range.to)))
    .orderBy(asc(governanceRequests.createdAt), asc(governanceRequests.id)).limit(GOVERNANCE_HEALTH_ROW_LIMIT + 1);
  const listed = rows.slice(0, GOVERNANCE_HEALTH_ROW_LIMIT);
  const decided = listed.filter(row => row.decidedAt && (row.status === "approved" || row.status === "rejected"));
  const applied = decided.filter(row => row.status === "approved" && row.appliedAt);
  return {
    createdToDecision: durationStats(decided.map(row => row.decidedAt!.getTime() - row.createdAt.getTime())),
    decisionToApply: durationStats(applied.map(row => row.appliedAt!.getTime() - row.decidedAt!.getTime())),
    createdToApply: durationStats(applied.map(row => row.appliedAt!.getTime() - row.createdAt.getTime())),
    truncated: rows.length > GOVERNANCE_HEALTH_ROW_LIMIT,
  };
}

async function experimentOutcomes(db: Db, companyId: string, range: { from: Date; to: Date }) {
  const rows = await db.select({ state: governanceExperiments.state, count: sql<number>`count(*)::int` }).from(governanceExperiments)
    .where(and(eq(governanceExperiments.companyId, companyId),
      inArray(governanceExperiments.state, ["kept", "rolled_back", "stopped", "insufficient_evidence"]),
      gte(governanceExperiments.updatedAt, range.from), lt(governanceExperiments.updatedAt, range.to)))
    .groupBy(governanceExperiments.state);
  const of = (state: string) => Number(rows.find(row => row.state === state)?.count ?? 0);
  return { kept: of("kept"), rolledBack: of("rolled_back"), stopped: of("stopped"), insufficientEvidence: of("insufficient_evidence") };
}

/** Owner-only governance health metrics for a period (default the last 7 days, at most 31). Read-only. */
export async function getGovernanceHealthMetrics(db: Db, companyId: string, actor: AuthorizationActor,
  policy: Pick<GovernancePolicy, "mode">, range: { from: Date; to: Date }, now = new Date()): Promise<GovernanceHealthMetrics> {
  const [objectives, experiments, notifications, recovery, providerSettledAt, outcomes, replays, denied, deduplicated,
    delays, experimentCounts] = await Promise.all([
    objectiveQueue(db, companyId, now),
    experimentQueue(db, companyId, now),
    notificationQueue(db, companyId, actor, now),
    recoveryQueue(db, companyId, actor, now),
    lastProviderSettlement(db, companyId, actor),
    recoveryOutcomes(db, companyId, actor, range),
    countActivity(db, companyId, GOVERNANCE_REPLAYED_ACTION, range),
    denials(db, companyId, actor, range),
    deduplicatedNotifications(db, companyId, actor, range),
    approvalDelays(db, companyId, range),
    experimentOutcomes(db, companyId, range),
  ]);
  const memory = (queue: "objectives" | "experiments" | "notifications") => {
    const at = governanceWorkerLastSuccess(queue, companyId);
    return { lastSuccessAt: iso(at), lastSuccessSource: at ? "process_memory" as const : null };
  };
  const queue = (name: GovernanceHealthMetrics["queues"][number]["queue"],
    counts: { open: number; overdue: number; oldestOverdueSince: Date | null; truncated: boolean },
    last: { lastSuccessAt: string | null; lastSuccessSource: "process_memory" | "activity_log" | null }) =>
    ({ queue: name, open: counts.open, overdue: counts.overdue, oldestOverdueSince: iso(counts.oldestOverdueSince), ...last,
      truncated: counts.truncated });
  return {
    generatedAt: now.toISOString(),
    range: { from: range.from.toISOString(), to: range.to.toISOString() },
    mode: policy.mode,
    queues: [
      queue("objectives", objectives, memory("objectives")),
      queue("experiments", experiments, memory("experiments")),
      queue("notifications", notifications, memory("notifications")),
      queue("provider_recovery", recovery,
        { lastSuccessAt: iso(providerSettledAt), lastSuccessSource: providerSettledAt ? "activity_log" : null }),
    ],
    recoveryLatency: outcomes.latency,
    recoveryFailures: outcomes.failures,
    duplicateSuppression: { idempotentReplays: replays, duplicateRequestsRefused: denied.duplicateRequestsRefused,
      notificationsDeduplicated: deduplicated },
    policyDenials: denied.policyDenials,
    approvalDelays: delays,
    experimentOutcomes: experimentCounts,
    unmeasured: UNMEASURED,
    rules: RULES,
  };
}
