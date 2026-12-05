import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import {
  activityLog, agentConfigRevisions, agents, approvals, costEvents, governanceObjectives, heartbeatRuns, issueApprovals, issueComments,
  issueExecutionDecisions, issues, type Db,
} from "@paperclipai/db";
import {
  GOVERNANCE_PERFORMANCE_DEFAULT_MIN_SAMPLE, GOVERNANCE_PERFORMANCE_DEFAULT_WINDOW_DAYS,
  type GovernancePerformance, type GovernancePerformanceCohort, type GovernancePerformanceObjectiveProgress,
  type GovernancePerformanceRate, type GovernancePerformanceTaskClass,
} from "@paperclipai/shared";
import { issueReadSqlCondition, type AuthorizationActor } from "../authorization.js";
import { agentRunFailureCause } from "../agent-task-run-telemetry.js";
import { directHumanCommentCondition } from "../issue-participation.js";
import { GOVERNANCE_PLANNING_ORIGIN } from "./objective-notifications.js";
import { readRunAttributionStamp, RUN_ATTRIBUTION_CONTEXT_KEY } from "./run-attribution.js";

const DAY_MS = 24 * 60 * 60_000;
/** Newest runs read per request; older runs in the window are reported as truncated. */
export const GOVERNANCE_PERFORMANCE_RUN_LIMIT = 5000;
const Z95 = 1.959963984540054;
const TERMINAL = new Set(["succeeded", "failed", "timed_out", "interrupted", "cancelled"]);
const FAILED = new Set(["failed", "timed_out", "interrupted"]);
/** Task classes whose runs coordinate work rather than deliver it (coordination overhead). */
const COORDINATION_TASK_CLASSES = new Set<GovernancePerformanceTaskClass>(["governance_planning", "system_recovery"]);
/**
 * Activity a run records while only reading, claiming or commenting on its task. A run that wrote a comment and
 * recorded no activity outside this set is comment-only.
 */
const COMMENT_ONLY_NEUTRAL_ACTIONS = ["issue.read_marked", "issue.checked_out", "issue.checkout_lock_adopted", "issue.released",
  "issue.conversation_opened"];
/** Native approval types that count as Board sign-off on a task's work; budget, hire and strategy approvals do not. */
const COMPLETION_APPROVAL_TYPES = ["request_board_approval"];

/** Wilson score interval at 95%. Null value and bounds when nothing was observed. */
export function wilsonRate(numerator: number, denominator: number): GovernancePerformanceRate {
  if (denominator <= 0) return { numerator, denominator: 0, value: null, lower: null, upper: null };
  const p = numerator / denominator;
  const z2 = Z95 * Z95;
  const centre = p + z2 / (2 * denominator);
  const spread = Z95 * Math.sqrt((p * (1 - p) + z2 / (4 * denominator)) / denominator);
  const scale = 1 + z2 / denominator;
  const clamp = (value: number) => Math.min(1, Math.max(0, value));
  return { numerator, denominator, value: p, lower: clamp((centre - spread) / scale), upper: clamp((centre + spread) / scale) };
}

/** Nearest-rank percentile over a sorted list; null for an empty list. */
export function nearestRankPercentile(sorted: number[], percentile: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.max(1, Math.ceil((percentile / 100) * sorted.length));
  return sorted[Math.min(sorted.length, rank) - 1]!;
}

const CHAT_ORIGINS = new Set([
  "chat_channel", "onboarding_chat", "responsibility_bar", "responsibility_status_update", "responsibility_dashboard",
  "automation_conversation",
]);
const RECOVERY_ORIGINS = new Set([
  "stale_active_run_evaluation", "harness_liveness_escalation", "issue_productivity_review", "stranded_issue_recovery",
  "task_watchdog", "task_watchdog_product_bug",
]);

/** Deterministic task class from the run's issue origin (documented in docs/api/governance.md). */
export function performanceTaskClass(hasIssue: boolean, originKind: string | null): GovernancePerformanceTaskClass {
  if (!hasIssue) return "no_task";
  if (!originKind || originKind === "manual") return "manual";
  if (originKind === "routine_execution") return "routine";
  if (originKind === GOVERNANCE_PLANNING_ORIGIN) return "governance_planning";
  if (CHAT_ORIGINS.has(originKind)) return "chat";
  if (originKind === "onboarding_first_task") return "onboarding";
  if (RECOVERY_ORIGINS.has(originKind)) return "system_recovery";
  if (originKind.startsWith("plugin:")) return "plugin";
  return "other";
}

type FailureBucket = "task" | "provider" | "other";
function failureBucket(errorCode: string | null, providerCategory: string | null): FailureBucket {
  const cause = agentRunFailureCause({ errorCode, providerFailureCategory: providerCategory });
  if (cause === "provider_limit" || cause === "provider_error") return "provider";
  if (cause === "agent_error" || cause === "unknown") return "task";
  return "other";
}

type RevisionRow = { id: string; createdAt: Date; model: string | null };

/** Latest revision created at or before the run start, ties broken by the highest id (the native order). */
function inferRevision(revisions: RevisionRow[] | undefined, start: Date): RevisionRow | null {
  if (!revisions?.length) return null;
  let lo = 0, hi = revisions.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (revisions[mid]!.createdAt.getTime() <= start.getTime()) { found = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return found >= 0 ? revisions[found]! : null;
}

type CohortAcc = {
  agentId: string; configRevisionId: string | null; configuredModel: string | null;
  modelSources: Set<"recorded" | "revision_snapshot" | "run_reported">; taskClass: GovernancePerformanceTaskClass;
  recorded: number; inferred: number; total: number; byStatus: Record<string, number>;
  succeeded: number; taskFailures: number; providerFailures: number; otherFailures: number; nonTerminal: number;
  retryRuns: number; manualRetryRequests: number; wallTimes: number[]; issueIds: Set<string>;
  /** Models the runs reported (usageJson.model), used only as a label when no configured model is known. */
  reportedModels: Map<string, number>;
  runsWithUsage: number; input: number; cached: number; output: number;
  pricedEvents: number; pricedCents: number; unpriced: number; estimated: number; unknownBilling: number; subscription: number;
  runsWithoutCost: number;
  commentOnlyRuns: number;
};

export const GOVERNANCE_PERFORMANCE_RULES: Record<string, string> = {
  window: "Runs whose coalesce(startedAt, createdAt) falls in [from, to). Cost events and retries follow their run. Company-scoped "
    + "runs (no task) are included; task-scoped runs only when their task still exists and the caller can read it (the native run "
    + "read rule), so a run whose private task was deleted or never resolved is left out, never counted as no_task.",
  attribution: "recorded: the run carries contextSnapshot.paperclipRunAttribution written for that run at session preparation. "
    + "inferred: latest agent_config_revisions row with createdAt <= run start (ties: highest id); no row means configRevisionId null.",
  configuredModel: "recorded stamp model; else model in the inferred revision's adapterConfig/runtimeConfig snapshot; else null. "
    + "The agent's current configuration is never used. A model a run reported (usageJson.model) never splits a cohort: when the "
    + "cohort has no configured model, the model its runs reported most often is shown with modelSource run_reported.",
  taskClass: "From the run's issue originKind: manual (or none) -> manual; routine_execution -> routine; governance_planning; chat_channel, "
    + "onboarding_chat and responsibility/automation conversations -> chat; onboarding_first_task -> onboarding; watchdog, stranded, "
    + "liveness and stale-run origins -> system_recovery; plugin:* -> plugin; anything else -> other; no issue -> no_task.",
  failures: "agentRunFailureCause on failed, timed_out and interrupted runs: provider_limit and provider_error are provider failures "
    + "(availability); agent_error and unknown are task failures; missing_access, platform_error, waiting_for_person and task_changed are other.",
  success: "succeeded / (succeeded + task failures). Provider and other failures are excluded so availability does not count against the model.",
  verified: "Issue status done with completedAt in the window AND evidence recorded at or after the issue's last reopen from done "
    + "(any time): the latest issue_execution_decisions row of a stage is approved, by a board user or an agent other than the cohort's "
    + "agent (a later changes_requested on that stage cancels it); OR a board user moved it to done (activity actorType user, "
    + "changes.status.to done); OR a native request_board_approval linked through issue_approvals was approved by a board user "
    + "(hire, budget and strategy approvals do not count).",
  rework: "Issue reopened from done in the window: issue.updated activity with changes.status from done to another status, or reopened "
    + "true with reopenedFrom done. Rate = reworked / (completed or reworked).",
  humanIntervention: "In the window a board user changed the issue's status or assignee (activity actorType user) or wrote a direct "
    + "human comment (native directHumanCommentCondition: no agent, derived agent or run author, not channel or provider relayed; "
    + "deleted comments excluded). "
    + "Rate = intervened / touched issues.",
  retries: "Retry runs: runs with retryOfRunId, automatic and user-requested alike (native user retries also set it). Manual retry "
    + "requests: issue.retry_requested activity naming one of the cohort's runs; a user retry can therefore appear in both counts.",
  cost: "cost_events joined by heartbeatRunId. Known cost sums reported and estimated events except subscription_included, whose monetary "
    + "cost is unknown and counted separately. No priced event means null, never zero. No money is derived from tokens. When completeness "
    + "is not complete, known cost and cost per verified outcome are lower bounds.",
  sample: "Cohorts with fewer runs than minSample are flagged insufficient_sample. Every rate carries a Wilson 95% interval.",
  timeToOutcome: "For the cohort's verified issues (rule verified): issue createdAt -> completedAt (the verified done), nearest-rank p50 and "
    + "p90 in milliseconds. A duration, so no Wilson interval. Null percentiles when no issue was verified in the window.",
  coordinationOverhead: "Runs of the cohort that coordinate rather than deliver / runs of the cohort. Coordinating: runs on "
    + "governance_planning or system_recovery tasks, or comment-only runs: a run on a task that wrote at least one non-deleted "
    + "comment (issue_comments.createdByRunId) and whose own agent activity (actorType agent) has no action other than "
    + "issue.comment* actions, read marks, checkout, release or conversation opening; system rows tied to the run are ignored. Work outside Paperclip activity (for example repository commits) is not visible, so a run "
    + "that only commented here may still have delivered elsewhere. Wilson 95% interval.",
  verifiedObjectiveProgress: "Per governance objective (company-wide, or the objectives the agent plans when agentId is given): the sum of "
    + "progress - previousProgress over the owner's objective saves in the window (governance.objective_configured activity by a "
    + "user; only the company owner can save objectives). A save without recorded progress or previousProgress (the first save, "
    + "or saves made before progress was recorded) is not counted. delta null when no counted save is in the window.",
  revenueProfit: "Revenue and profit are not recorded natively, so both are always null (missingReason not_available_natively). "
    + "No value is estimated from cost or tokens.",
};

type PerformanceOptions = { windowDays?: number; agentId?: string; minSample?: number; now?: Date; from?: Date; to?: Date };

/** Issue-level outcome in a window, for one agent's cohorts (verification by the agent itself does not count). */
export type GovernancePerformanceIssueOutcome = { completed: boolean; verified: boolean; reworked: boolean; humanIntervened: boolean };

/**
 * Internal per-issue detail for callers that merge cohorts (the experiment evaluator): which issues each cohort
 * touched, and each issue's outcome keyed `${agentId}:${issueId}`. Merging by issue counts an issue touched by
 * runs of several cohorts once.
 */
export type GovernancePerformanceIssueDetail = {
  cohortIssues: Record<string, string[]>;
  outcomes: Record<string, GovernancePerformanceIssueOutcome>;
  /**
   * Models the provider actually billed (cost_events.model) per cohort key: model -> number of the cohort's runs
   * with at least one cost event for it. Used to confirm that a changed model was really used (Phase 5C).
   */
  observedModels?: Record<string, Record<string, number>>;
};

/**
 * Read-only performance registry over native runs, issues, cost events, configuration
 * revisions and activity. Issue-derived metrics only use issues the caller may read.
 */
export async function getGovernancePerformance(db: Db, companyId: string, actor: AuthorizationActor,
  options: PerformanceOptions = {}): Promise<GovernancePerformance> {
  return (await getGovernancePerformanceWithIssues(db, companyId, actor, options)).performance;
}

export async function getGovernancePerformanceWithIssues(db: Db, companyId: string, actor: AuthorizationActor,
  options: PerformanceOptions = {}): Promise<{ performance: GovernancePerformance; issues: GovernancePerformanceIssueDetail }> {
  // An explicit [from, to) window (experiment evaluation) overrides the trailing windowDays window.
  const now = options.to ?? options.now ?? new Date();
  const days = options.from ? Math.max(1, Math.ceil((now.getTime() - options.from.getTime()) / DAY_MS))
    : options.windowDays ?? GOVERNANCE_PERFORMANCE_DEFAULT_WINDOW_DAYS;
  const minSample = options.minSample ?? GOVERNANCE_PERFORMANCE_DEFAULT_MIN_SAMPLE;
  const from = options.from ?? new Date(now.getTime() - days * DAY_MS);
  const fromIso = from.toISOString(), toIso = now.toISOString();
  const readCondition = await issueReadSqlCondition(db, actor);
  const runStart = sql`coalesce(${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt})`;
  const agentFilter = options.agentId ? eq(heartbeatRuns.agentId, options.agentId) : undefined;

  const [runRowsRaw, agentRows, revisionRows] = await Promise.all([
    db.select({
      id: heartbeatRuns.id, agentId: heartbeatRuns.agentId, status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode,
      providerCategory: sql<string | null>`${heartbeatRuns.resultJson} -> 'providerFailure' ->> 'category'`,
      startedAt: heartbeatRuns.startedAt, finishedAt: heartbeatRuns.finishedAt, createdAt: heartbeatRuns.createdAt,
      retryOfRunId: heartbeatRuns.retryOfRunId, issueId: issues.id, originKind: issues.originKind,
      stamp: sql<unknown>`${heartbeatRuns.contextSnapshot} -> ${RUN_ATTRIBUTION_CONTEXT_KEY}::text`,
      reportedModel: sql<string | null>`${heartbeatRuns.usageJson} ->> 'model'`,
    }).from(heartbeatRuns)
      .leftJoin(issues, and(eq(issues.id, heartbeatRuns.issueId), eq(issues.companyId, heartbeatRuns.companyId)))
      .where(and(
        eq(heartbeatRuns.companyId, companyId), agentFilter,
        sql`${runStart} >= ${fromIso}::timestamptz and ${runStart} < ${toIso}::timestamptz`,
        // The native run read rule: company-scoped runs, or task-scoped runs whose task exists and is readable. A task-scoped
        // run whose task was deleted (issue_id set null) or never resolved stays private and is left out entirely.
        sql`(${heartbeatRuns.scopeKind} = 'company' or (${issues.id} is not null and ${readCondition}))`,
      ))
      .orderBy(desc(runStart), desc(heartbeatRuns.id)).limit(GOVERNANCE_PERFORMANCE_RUN_LIMIT + 1),
    db.select({ id: agents.id, name: agents.name }).from(agents).where(eq(agents.companyId, companyId)),
    db.select({
      id: agentConfigRevisions.id, agentId: agentConfigRevisions.agentId, createdAt: agentConfigRevisions.createdAt,
      model: sql<string | null>`coalesce(nullif(${agentConfigRevisions.afterConfig} -> 'adapterConfig' ->> 'model', ''),
        nullif(${agentConfigRevisions.afterConfig} -> 'runtimeConfig' ->> 'model', ''))`,
    }).from(agentConfigRevisions).where(and(
      eq(agentConfigRevisions.companyId, companyId),
      options.agentId ? eq(agentConfigRevisions.agentId, options.agentId) : undefined,
      sql`${agentConfigRevisions.createdAt} < ${toIso}::timestamptz`,
    )).orderBy(asc(agentConfigRevisions.agentId), asc(agentConfigRevisions.createdAt), asc(agentConfigRevisions.id)),
  ]);

  const truncated = runRowsRaw.length > GOVERNANCE_PERFORMANCE_RUN_LIMIT;
  const runRows = truncated ? runRowsRaw.slice(0, GOVERNANCE_PERFORMANCE_RUN_LIMIT) : runRowsRaw;
  const runIds = runRows.map(row => row.id);
  const issueIds = [...new Set(runRows.flatMap(row => row.issueId ? [row.issueId] : []))];
  const agentName = new Map(agentRows.map(row => [row.id, row.name]));
  const revisionsByAgent = new Map<string, RevisionRow[]>();
  for (const row of revisionRows) {
    const list = revisionsByAgent.get(row.agentId) ?? [];
    list.push({ id: row.id, createdAt: row.createdAt, model: row.model });
    revisionsByAgent.set(row.agentId, list);
  }
  const revisionModel = new Map(revisionRows.map(row => [row.id, row.model]));

  const none = Promise.resolve([] as never[]);
  const inWindow = (column: typeof activityLog.createdAt | typeof issueComments.createdAt) =>
    sql`${column} >= ${fromIso}::timestamptz and ${column} < ${toIso}::timestamptz`;
  const issueEntity = and(eq(activityLog.companyId, companyId), eq(activityLog.entityType, "issue"),
    inArray(activityLog.entityId, issueIds.length ? issueIds : [""]));
  const reopenCondition = sql`((${activityLog.details} -> 'changes' -> 'status' ->> 'from' = 'done'
    and coalesce(${activityLog.details} -> 'changes' -> 'status' ->> 'to', 'done') <> 'done')
    or (${activityLog.details} ->> 'reopened' = 'true' and ${activityLog.details} ->> 'reopenedFrom' = 'done'))`;
  const [costRows, manualRetries, issueRows, decisions, userClosed, approvedLinks, reopened, userEdits, userComments, lastReopens] =
  await Promise.all([
    runIds.length ? db.select({
      runId: costEvents.heartbeatRunId,
      priced: sql<number>`count(*) filter (where ${costEvents.costStatus} in ('reported', 'estimated') and ${costEvents.billingType} <> 'subscription_included')::int`,
      pricedCents: sql<string | null>`sum(${costEvents.costCents}) filter (where ${costEvents.costStatus} in ('reported', 'estimated') and ${costEvents.billingType} <> 'subscription_included')`,
      unpriced: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'unpriced' and ${costEvents.billingType} <> 'subscription_included')::int`,
      estimated: sql<number>`count(*) filter (where ${costEvents.costStatus} = 'estimated')::int`,
      unknownBilling: sql<number>`count(*) filter (where ${costEvents.billingType} = 'unknown')::int`,
      subscription: sql<number>`count(*) filter (where ${costEvents.billingType} = 'subscription_included')::int`,
      input: sql<string>`coalesce(sum(${costEvents.inputTokens}), 0)`,
      cached: sql<string>`coalesce(sum(${costEvents.cachedInputTokens}), 0)`,
      output: sql<string>`coalesce(sum(${costEvents.outputTokens}), 0)`,
      models: sql<string[] | null>`array_agg(distinct ${costEvents.model}) filter (where ${costEvents.model} <> '' and ${costEvents.model} <> 'unknown')`,
    }).from(costEvents).where(and(eq(costEvents.companyId, companyId), inArray(costEvents.heartbeatRunId, runIds)))
      .groupBy(costEvents.heartbeatRunId) : none,
    runIds.length ? db.select({ runId: activityLog.runId, count: sql<number>`count(*)::int` }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.action, "issue.retry_requested"), inArray(activityLog.runId, runIds),
    )).groupBy(activityLog.runId) : none,
    issueIds.length ? db.select({ id: issues.id, status: issues.status, completedAt: issues.completedAt, createdAt: issues.createdAt }).from(issues)
      .where(and(eq(issues.companyId, companyId), inArray(issues.id, issueIds))) : none,
    // Every decision (any outcome): only the latest one per stage counts as the stage's verdict.
    issueIds.length ? db.select({ id: issueExecutionDecisions.id, issueId: issueExecutionDecisions.issueId,
      stageId: issueExecutionDecisions.stageId, outcome: issueExecutionDecisions.outcome, createdAt: issueExecutionDecisions.createdAt,
      actorAgentId: issueExecutionDecisions.actorAgentId, actorUserId: issueExecutionDecisions.actorUserId })
      .from(issueExecutionDecisions).where(and(
        eq(issueExecutionDecisions.companyId, companyId), inArray(issueExecutionDecisions.issueId, issueIds))) : none,
    issueIds.length ? db.select({ issueId: activityLog.entityId, at: sql<string>`max(${activityLog.createdAt})` }).from(activityLog)
      .where(and(issueEntity, eq(activityLog.actorType, "user"), eq(activityLog.action, "issue.updated"),
        sql`${activityLog.details} -> 'changes' -> 'status' ->> 'to' = 'done'`)).groupBy(activityLog.entityId) : none,
    issueIds.length ? db.select({ issueId: issueApprovals.issueId, at: sql<string>`max(${approvals.decidedAt})` }).from(issueApprovals)
      .innerJoin(approvals, eq(approvals.id, issueApprovals.approvalId)).where(and(
        eq(issueApprovals.companyId, companyId), inArray(issueApprovals.issueId, issueIds), eq(approvals.companyId, companyId),
        inArray(approvals.type, COMPLETION_APPROVAL_TYPES), eq(approvals.status, "approved"),
        isNotNull(approvals.decidedByUserId), isNotNull(approvals.decidedAt))).groupBy(issueApprovals.issueId) : none,
    issueIds.length ? db.selectDistinct({ issueId: activityLog.entityId }).from(activityLog).where(and(issueEntity,
      eq(activityLog.action, "issue.updated"), inWindow(activityLog.createdAt), reopenCondition)) : none,
    issueIds.length ? db.selectDistinct({ issueId: activityLog.entityId }).from(activityLog).where(and(issueEntity,
      eq(activityLog.actorType, "user"), eq(activityLog.action, "issue.updated"), inWindow(activityLog.createdAt),
      sql`(${activityLog.details} -> 'changes' -> 'status' is not null or ${activityLog.details} -> 'changes' -> 'assigneeAgentId' is not null
        or ${activityLog.details} -> 'changes' -> 'assigneeUserId' is not null)`)) : none,
    issueIds.length ? db.selectDistinct({ issueId: issueComments.issueId }).from(issueComments).where(and(
      eq(issueComments.companyId, companyId), inArray(issueComments.issueId, issueIds), isNotNull(issueComments.authorUserId),
      isNull(issueComments.deletedAt), directHumanCommentCondition(), inWindow(issueComments.createdAt))) : none,
    // Last reopen from done at any time: verification evidence older than it belongs to the earlier completion.
    issueIds.length ? db.select({ issueId: activityLog.entityId, at: sql<string>`max(${activityLog.createdAt})` }).from(activityLog)
      .where(and(issueEntity, eq(activityLog.action, "issue.updated"), reopenCondition)).groupBy(activityLog.entityId) : none,
  ]);

  const [commentRunRows, workRunRows, objectiveRows, objectiveSaves] = await Promise.all([
    runIds.length ? db.selectDistinct({ runId: issueComments.createdByRunId }).from(issueComments).where(and(
      eq(issueComments.companyId, companyId), inArray(issueComments.createdByRunId, runIds), isNull(issueComments.deletedAt))) : none,
    runIds.length ? db.selectDistinct({ runId: activityLog.runId }).from(activityLog).where(and(
      // Only the run's own actions (actorType agent): system rows tied to a run (deferred comment wakes, trace capture
      // requests) are not delivery work by the run.
      eq(activityLog.companyId, companyId), inArray(activityLog.runId, runIds), eq(activityLog.actorType, "agent"),
      sql`${activityLog.action} not like 'issue.comment%'`,
      sql`${activityLog.action} not in (${sql.join(COMMENT_ONLY_NEUTRAL_ACTIONS.map(action => sql`${action}`), sql`, `)})`)) : none,
    db.select({ goalId: governanceObjectives.goalId, metric: governanceObjectives.metric, target: governanceObjectives.target,
      progress: governanceObjectives.progress }).from(governanceObjectives).where(and(
      eq(governanceObjectives.companyId, companyId),
      options.agentId ? eq(governanceObjectives.plannerAgentId, options.agentId) : undefined,
    )).orderBy(asc(governanceObjectives.goalId)).limit(100),
    db.select({ goalId: activityLog.entityId, createdAt: activityLog.createdAt,
      progress: sql<unknown>`${activityLog.details} -> 'progress'`, previousProgress: sql<unknown>`${activityLog.details} -> 'previousProgress'` })
      .from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "governance.objective_configured"),
        eq(activityLog.actorType, "user"), eq(activityLog.entityType, "goal"), inWindow(activityLog.createdAt)))
      .orderBy(asc(activityLog.createdAt), asc(activityLog.id)),
  ]);
  const commentRuns = new Set(commentRunRows.flatMap(row => row.runId ? [row.runId] : []));
  const workRuns = new Set(workRunRows.flatMap(row => row.runId ? [row.runId] : []));

  const costByRun = new Map(costRows.map(row => [row.runId, row]));
  const manualByRun = new Map(manualRetries.map(row => [row.runId, row.count]));
  const issueById = new Map(issueRows.map(row => [row.id, row]));
  const time = (value: string | Date | null) => (value === null ? null : new Date(value).getTime());
  const lastReopenAt = new Map(lastReopens.map(row => [row.issueId, time(row.at)!]));
  const sinceReopen = (issueId: string, at: number | null) => at !== null && at >= (lastReopenAt.get(issueId) ?? -Infinity);
  const latestByStage = new Map<string, (typeof decisions)[number]>();
  for (const row of decisions) {
    const key = `${row.issueId}|${row.stageId}`;
    const current = latestByStage.get(key);
    if (!current || row.createdAt.getTime() > current.createdAt.getTime()
      || (row.createdAt.getTime() === current.createdAt.getTime() && row.id > current.id)) latestByStage.set(key, row);
  }
  const approvedBy = new Map<string, Array<{ actorAgentId: string | null; actorUserId: string | null }>>();
  for (const row of latestByStage.values())
    if (row.outcome === "approved" && sinceReopen(row.issueId, row.createdAt.getTime()))
      approvedBy.set(row.issueId, [...(approvedBy.get(row.issueId) ?? []), row]);
  const boardVerified = new Set([...userClosed, ...approvedLinks]
    .filter(row => sinceReopen(row.issueId, time(row.at))).map(row => row.issueId));
  const reopenedSet = new Set(reopened.map(row => row.issueId));
  const intervened = new Set([...userEdits.map(row => row.issueId), ...userComments.map(row => row.issueId)]);

  const cohorts = new Map<string, CohortAcc>();
  const observedModels: Record<string, Record<string, number>> = {};
  for (const run of runRows) {
    const start = run.startedAt ?? run.createdAt;
    const stamp = readRunAttributionStamp({ [RUN_ATTRIBUTION_CONTEXT_KEY]: run.stamp }, run.id);
    let configRevisionId: string | null;
    let configuredModel: string | null = null;
    let modelSource: "recorded" | "revision_snapshot" | "run_reported" | null = null;
    if (stamp) {
      configRevisionId = stamp.agentConfigRevisionId;
      if (stamp.configuredModel) { configuredModel = stamp.configuredModel; modelSource = "recorded"; }
      else if (configRevisionId && revisionModel.get(configRevisionId)) {
        configuredModel = revisionModel.get(configRevisionId)!; modelSource = "revision_snapshot";
      }
    } else {
      const revision = inferRevision(revisionsByAgent.get(run.agentId), start);
      configRevisionId = revision?.id ?? null;
      if (revision?.model) { configuredModel = revision.model; modelSource = "revision_snapshot"; }
    }
    const taskClass = performanceTaskClass(Boolean(run.issueId), run.originKind);
    const key = [run.agentId, configRevisionId ?? "baseline", configuredModel ?? "unknown_model", taskClass].join("|");
    let acc = cohorts.get(key);
    if (!acc) {
      acc = {
        agentId: run.agentId, configRevisionId, configuredModel, modelSources: new Set(), taskClass,
        recorded: 0, inferred: 0, total: 0, byStatus: {}, succeeded: 0, taskFailures: 0, providerFailures: 0, otherFailures: 0,
        nonTerminal: 0, retryRuns: 0, manualRetryRequests: 0, wallTimes: [], issueIds: new Set(), reportedModels: new Map(),
        runsWithUsage: 0, input: 0, cached: 0, output: 0, pricedEvents: 0, pricedCents: 0, unpriced: 0, estimated: 0,
        unknownBilling: 0, subscription: 0, runsWithoutCost: 0, commentOnlyRuns: 0,
      };
      cohorts.set(key, acc);
    }
    if (modelSource) acc.modelSources.add(modelSource);
    if (run.reportedModel && run.reportedModel !== "unknown")
      acc.reportedModels.set(run.reportedModel, (acc.reportedModels.get(run.reportedModel) ?? 0) + 1);
    if (stamp) acc.recorded += 1; else acc.inferred += 1;
    acc.total += 1;
    acc.byStatus[run.status] = (acc.byStatus[run.status] ?? 0) + 1;
    if (run.status === "succeeded") acc.succeeded += 1;
    else if (FAILED.has(run.status)) {
      const bucket = failureBucket(run.errorCode, run.providerCategory);
      if (bucket === "provider") acc.providerFailures += 1;
      else if (bucket === "task") acc.taskFailures += 1;
      else acc.otherFailures += 1;
    } else if (run.status === "cancelled") acc.otherFailures += 1;
    else acc.nonTerminal += 1;
    if (run.retryOfRunId) acc.retryRuns += 1;
    acc.manualRetryRequests += manualByRun.get(run.id) ?? 0;
    if (TERMINAL.has(run.status) && run.startedAt && run.finishedAt)
      acc.wallTimes.push(Math.max(0, run.finishedAt.getTime() - run.startedAt.getTime()));
    if (run.issueId) acc.issueIds.add(run.issueId);
    if (run.issueId && commentRuns.has(run.id) && !workRuns.has(run.id)) acc.commentOnlyRuns += 1;
    const cost = costByRun.get(run.id);
    if (cost) {
      const observed = observedModels[key] ??= {};
      for (const model of cost.models ?? []) observed[model] = (observed[model] ?? 0) + 1;
      acc.runsWithUsage += 1;
      acc.input += Number(cost.input); acc.cached += Number(cost.cached); acc.output += Number(cost.output);
      acc.pricedEvents += cost.priced; acc.pricedCents += Number(cost.pricedCents ?? 0);
      acc.unpriced += cost.unpriced; acc.estimated += cost.estimated;
      acc.unknownBilling += cost.unknownBilling; acc.subscription += cost.subscription;
    } else if (TERMINAL.has(run.status)) acc.runsWithoutCost += 1;
  }

  const outcomes: Record<string, GovernancePerformanceIssueOutcome> = {};
  const issueOutcome = (agentId: string, issueId: string): GovernancePerformanceIssueOutcome => {
    const cached = outcomes[`${agentId}:${issueId}`];
    if (cached) return cached;
    const issue = issueById.get(issueId);
    const completed = Boolean(issue && issue.status === "done" && issue.completedAt
      && issue.completedAt.getTime() >= from.getTime() && issue.completedAt.getTime() < now.getTime());
    // The cohort's own agent approving its work is a self-rating and does not verify it.
    const reviewed = (approvedBy.get(issueId) ?? []).some(row => row.actorUserId || (row.actorAgentId && row.actorAgentId !== agentId));
    const outcome = { completed, verified: completed && (reviewed || boardVerified.has(issueId)), reworked: reopenedSet.has(issueId),
      humanIntervened: intervened.has(issueId) };
    outcomes[`${agentId}:${issueId}`] = outcome;
    return outcome;
  };
  const cohortIssues: Record<string, string[]> = {};

  const result: GovernancePerformanceCohort[] = [...cohorts.entries()].map(([key, acc]): GovernancePerformanceCohort => {
    const missing: Array<{ metric: string; reason: string }> = [];
    let completed = 0, verified = 0, reworked = 0, everDone = 0, humanIntervened = 0;
    const outcomeTimes: number[] = [];
    cohortIssues[key] = [...acc.issueIds];
    for (const issueId of acc.issueIds) {
      const outcome = issueOutcome(acc.agentId, issueId);
      if (outcome.completed) completed += 1;
      if (outcome.verified) {
        verified += 1;
        const issue = issueById.get(issueId);
        if (issue?.completedAt) outcomeTimes.push(Math.max(0, issue.completedAt.getTime() - issue.createdAt.getTime()));
      }
      if (outcome.reworked) reworked += 1;
      if (outcome.completed || outcome.reworked) everDone += 1;
      if (outcome.humanIntervened) humanIntervened += 1;
    }
    if (!acc.configuredModel && acc.reportedModels.size) {
      // Label only: the most often reported model (ties: alphabetical), never part of the cohort key.
      acc.configuredModel = [...acc.reportedModels.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]![0];
      acc.modelSources.add("run_reported");
    }
    const terminal = acc.total - acc.nonTerminal;
    const rates = {
      success: wilsonRate(acc.succeeded, acc.succeeded + acc.taskFailures),
      providerFailureShare: wilsonRate(acc.providerFailures, terminal),
      retry: wilsonRate(acc.retryRuns, acc.total),
      verified: wilsonRate(verified, completed),
      rework: wilsonRate(reworked, everDone),
      humanIntervention: wilsonRate(humanIntervened, acc.issueIds.size),
    };
    if (rates.success.denominator === 0) missing.push({ metric: "rates.success", reason: "no_succeeded_or_task_failed_runs" });
    if (terminal === 0) missing.push({ metric: "rates.providerFailureShare", reason: "no_terminal_runs" });
    if (acc.issueIds.size === 0) missing.push({ metric: "issues", reason: "no_readable_issues" });
    else {
      if (completed === 0) missing.push({ metric: "rates.verified", reason: "no_completed_issues" });
      if (everDone === 0) missing.push({ metric: "rates.rework", reason: "no_completed_issues" });
    }
    const sortedWall = [...acc.wallTimes].sort((a, b) => a - b);
    if (sortedWall.length === 0) missing.push({ metric: "wallTimeMs", reason: "no_finished_runs_with_timestamps" });
    if (acc.runsWithUsage === 0) missing.push({ metric: "tokens", reason: "no_cost_events" });
    const knownCostCents = acc.pricedEvents > 0 ? Math.round(acc.pricedCents * 1e7) / 1e7 : null;
    if (knownCostCents === null)
      missing.push({ metric: "cost.knownCostCents", reason: acc.subscription > 0 ? "subscription_usage_monetary_cost_unknown" : "no_priced_cost_events" });
    const costPerVerifiedOutcomeCents = knownCostCents !== null && verified > 0 ? knownCostCents / verified : null;
    if (costPerVerifiedOutcomeCents === null)
      missing.push({ metric: "cost.costPerVerifiedOutcomeCents", reason: knownCostCents === null ? "cost_unknown" : "no_verified_outcomes" });
    if (!acc.configuredModel) missing.push({ metric: "configuredModel", reason: "model_unknown" });
    if (!acc.configRevisionId) missing.push({ metric: "configRevisionId", reason: "no_revision_recorded_before_run" });
    const sortedOutcome = outcomeTimes.sort((a, b) => a - b);
    if (sortedOutcome.length === 0) missing.push({ metric: "timeToOutcomeMs", reason: "no_verified_outcomes" });
    const planningOrRecoveryRuns = COORDINATION_TASK_CLASSES.has(acc.taskClass) ? acc.total : 0;
    // Planning and recovery runs already count whole; comment-only runs are added only for other task classes.
    const coordinating = planningOrRecoveryRuns > 0 ? acc.total : acc.commentOnlyRuns;
    const coordinationOverhead = { ...wilsonRate(coordinating, acc.total), planningOrRecoveryRuns, commentOnlyRuns: acc.commentOnlyRuns };
    const sources = [...acc.modelSources];
    const modelSource = !acc.configuredModel ? null : sources.includes("run_reported") ? "run_reported"
      : sources.includes("revision_snapshot") ? "revision_snapshot" : "recorded";
    return {
      key, agentId: acc.agentId, agentName: agentName.get(acc.agentId) ?? null, configRevisionId: acc.configRevisionId,
      attribution: acc.inferred > 0 ? "inferred" : "recorded",
      attributionCounts: { recorded: acc.recorded, inferred: acc.inferred },
      configuredModel: acc.configuredModel, modelSource, taskClass: acc.taskClass,
      sample: acc.total < minSample ? "insufficient_sample" : "ok",
      runs: {
        total: acc.total, byStatus: acc.byStatus, succeeded: acc.succeeded, taskFailures: acc.taskFailures,
        providerFailures: acc.providerFailures, otherFailures: acc.otherFailures, nonTerminal: acc.nonTerminal,
        retryRuns: acc.retryRuns, manualRetryRequests: acc.manualRetryRequests,
      },
      rates,
      wallTimeMs: { sampleSize: sortedWall.length, p50: nearestRankPercentile(sortedWall, 50), p90: nearestRankPercentile(sortedWall, 90) },
      issues: { touched: acc.issueIds.size, completed, verified, reworked, humanIntervened },
      tokens: acc.runsWithUsage > 0
        ? { input: acc.input, cachedInput: acc.cached, output: acc.output, runsWithUsage: acc.runsWithUsage }
        : { input: null, cachedInput: null, output: null, runsWithUsage: 0 },
      cost: {
        knownCostCents, pricedEventCount: acc.pricedEvents, unpricedEventCount: acc.unpriced, estimatedEventCount: acc.estimated,
        unknownBillingEventCount: acc.unknownBilling, subscriptionEventCount: acc.subscription, runsWithoutCostEvents: acc.runsWithoutCost,
        completeness: knownCostCents === null ? "unknown"
          : acc.unpriced > 0 || acc.unknownBilling > 0 || acc.subscription > 0 || acc.runsWithoutCost > 0 ? "partial" : "complete",
        costPerVerifiedOutcomeCents,
      },
      timeToOutcomeMs: { sampleSize: sortedOutcome.length, p50: nearestRankPercentile(sortedOutcome, 50),
        p90: nearestRankPercentile(sortedOutcome, 90) },
      coordinationOverhead,
      missing,
    };
  }).sort((a, b) => (a.agentName ?? "").localeCompare(b.agentName ?? "") || a.agentId.localeCompare(b.agentId)
    || b.runs.total - a.runs.total || a.key.localeCompare(b.key));

  const savesByGoal = new Map<string, { saves: number; delta: number; lastSavedAt: Date }>();
  for (const row of objectiveSaves) {
    if (typeof row.progress !== "number" || typeof row.previousProgress !== "number") continue;
    const entry = savesByGoal.get(row.goalId) ?? { saves: 0, delta: 0, lastSavedAt: row.createdAt };
    entry.saves += 1;
    entry.delta += row.progress - row.previousProgress;
    entry.lastSavedAt = row.createdAt;
    savesByGoal.set(row.goalId, entry);
  }
  const verifiedObjectiveProgress = objectiveRows.map((row): GovernancePerformanceObjectiveProgress => {
    const entry = savesByGoal.get(row.goalId);
    const delta = entry ? Math.round(entry.delta * 1e9) / 1e9 : null;
    return {
      goalId: row.goalId, metric: row.metric, target: row.target, currentProgress: row.progress, delta,
      deltaShareOfTarget: delta === null || row.target <= 0 ? null : delta / row.target,
      saves: entry?.saves ?? 0, lastSavedAt: entry ? entry.lastSavedAt.toISOString() : null,
      missingReason: entry ? null : "no_owner_progress_saves_in_window",
    };
  });

  const performance: GovernancePerformance = {
    generatedAt: now.toISOString(),
    window: { from: fromIso, to: toIso, days },
    agentId: options.agentId ?? null,
    minSample,
    cohorts: result,
    verifiedObjectiveProgress,
    revenueProfit: { revenueCents: null, profitCents: null, missingReason: "not_available_natively" },
    provenance: {
      sources: ["heartbeat_runs", "agent_config_revisions", "issues", "cost_events", "activity_log", "issue_comments",
        "issue_execution_decisions", "issue_approvals", "approvals", "governance_objectives"],
      rules: GOVERNANCE_PERFORMANCE_RULES,
      runsConsidered: runRows.length,
      runLimit: GOVERNANCE_PERFORMANCE_RUN_LIMIT,
      truncated,
      notes: [
        "Runs on issues you cannot read are excluded; issue metrics only use issues you can read.",
        "An issue touched by runs of several cohorts counts in each of them (the experiment evaluator merges cohorts by issue, "
          + "so it counts each issue once).",
        "Self-reported ratings are never used; an approval by the cohort's own agent does not verify its work.",
        ...(truncated ? [`Only the newest ${GOVERNANCE_PERFORMANCE_RUN_LIMIT} runs in the window were read.`] : []),
      ],
    },
  };
  return { performance, issues: { cohortIssues, outcomes, observedModels } };
}
