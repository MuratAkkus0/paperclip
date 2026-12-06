/**
 * Governed experiments (Phase 4 increment B): deterministic evaluator, owner
 * list and owner stop, and the durable deadline owner.
 *
 * The evaluator is server code, independent of the proposing agent. It never
 * calls a model. At endsAt, or earlier when the known candidate cost reaches
 * maxCostCents (unknown cost can never prove that), it compares the baseline
 * window [startedAt - maxDurationHours, startedAt) with the candidate window
 * [startedAt, min(now, endsAt)) for the same agent using the Phase 4A
 * performance registry, and records numbers, intervals, sample sizes and a
 * not-conclusive flag. It then files a system-origin request for its
 * recommendation: experiment_keep (owner applies) or experiment_rollback
 * (applied automatically only when the owner pre-authorized it in Policy
 * autonomy, under the daily cap; otherwise it waits for the owner).
 */
import { createHash } from "node:crypto";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";
import { agents, approvals, costEvents, governanceExperiments, governanceRequests, type Db } from "@paperclipai/db";
import {
  GOVERNANCE_EXPERIMENT_DEFAULT_GUARDRAIL, type GovernanceExperiment, type GovernanceExperimentEvaluation, type GovernanceExperimentMetric,
  type GovernancePerformance, type GovernancePerformanceCohort, type GovernancePerformanceRate,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound } from "../../errors.js";
import { persistActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import type { AuthorizationActor } from "../authorization.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { scheduleAgentLifecycle } from "../agent-lifecycle.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";
import { experimentRollbackOpen, linkExperimentRequest } from "./experiment-kinds.js";
import { getGovernancePerformanceWithIssues, wilsonRate, type GovernancePerformanceIssueDetail } from "./performance.js";
import { assertGovernanceOwner, getGovernancePolicy } from "./policy.js";
import { invalidateGovernanceRequest } from "./request-invalidation.js";
import { activeOwner, createSystemGovernanceRequest, lockCompany, settleOpenGovernanceRequests } from "./requests.js";
import { recordGovernanceWorkerSuccess } from "./worker-runs.js";

type ExperimentRow = typeof governanceExperiments.$inferSelect;
type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Entry = { companyId: string; id: string; dueAt: number };
type Scope = { companyId: string; experimentId?: string };

const HOUR_MS = 3_600_000;
/** How often a running experiment's known cost is re-checked against its ceiling. */
const COST_CHECK_INTERVAL_MS = 15 * 60_000;
/** Total variation distance between the windows' task class mixes above which the comparison is confounded. */
export const EXPERIMENT_TASK_MIX_THRESHOLD = 0.25;

export const GOVERNANCE_EXPERIMENT_RULES: Record<string, string> = {
  windows: "Baseline [startedAt - maxDurationHours, startedAt); candidate [startedAt, min(evaluation time, endsAt)). Same agent; runs are "
    + "attributed by the Phase 4A registry (recorded stamp, else latest revision at run start).",
  cohorts: "Candidate runs count only when attributed to the candidate revision; other candidate-window runs are excluded and reported. "
    + "Only task classes present in both windows are compared. Issue rates (verified, rework, human intervention) count each issue "
    + "once per window, even when runs of several cohorts touched it.",
  sample: "Fewer runs than minSample in either window: insufficient_evidence, keep the baseline (rollback recommended).",
  guardrails: "success: breached when the candidate Wilson upper bound is below the baseline lower bound. rework, human intervention and "
    + "provider failure share: breached when the candidate rate exceeds the baseline rate by more than the threshold (default 0.1). "
    + "A guardrail is evaluated only when both windows have a denominator. cost: breached when the known candidate cost reached "
    + "maxCostCents (unknown cost never breaches it).",
  primary: "Compared per comparable task class, so a shift in task mix alone never shows as an improvement. Improved only when at least "
    + "one class has non-overlapping Wilson 95% intervals in the better direction (success and verified: higher; rework and human "
    + "intervention: lower) and no class with data in both windows is worse by point estimate.",
  decision: "insufficient sample -> insufficient_evidence; any guardrail breach -> guardrail_breach (rollback); primary improved, no breach "
    + "and no confounder -> keep (owner approves); otherwise inconclusive -> keep the baseline (rollback).",
  confounders: "task_mix_differs (distance >= 0.25), candidate_config_changed (candidate-window runs on another revision), "
    + "baseline_mixed_revisions, no_comparable_task_classes, registry_truncated, no_accountable_reader. Any confounder marks the "
    + "result not conclusive.",
  reader: "Issue metrics use only issues readable by the accountable owner: the owner who started the experiment, else the owner "
    + "who authorized the current policy, verified as an active company owner at evaluation time. When neither is, no issue data "
    + "is read and the result is not conclusive (no_accountable_reader).",
  cost: "Known cost = priced, non-subscription cost_events of the agent since startedAt. Unknown cost never proves the ceiling; the "
    + "experiment then ends at endsAt. No money is derived from tokens.",
  wallTime: "wallTimeP50Ms is reported only when a window has a single cohort (percentiles cannot be merged).",
};

const METRIC_RATE: Record<GovernanceExperimentMetric, "success" | "verified" | "rework" | "humanIntervention"> = {
  success_rate: "success", verified_rate: "verified", rework_rate: "rework", human_intervention_rate: "humanIntervention",
};

function iso(value: Date | null) {
  return value ? value.toISOString() : null;
}

export function experimentView(row: ExperimentRow, agentName: string | null): GovernanceExperiment {
  return {
    id: row.id, agentId: row.agentId, agentName, state: row.state, hypothesis: row.hypothesis, adapterType: row.adapterType,
    candidate: row.candidatePatch as GovernanceExperiment["candidate"],
    baselineValues: (row.baselineValues ?? null) as GovernanceExperiment["baselineValues"],
    candidateHash: row.candidateHash, baselineRevisionId: row.baselineRevisionId, candidateRevisionId: row.candidateRevisionId,
    primaryMetric: row.primaryMetric as GovernanceExperimentMetric, guardrails: row.guardrails, minSample: row.minSample,
    maxDurationHours: row.maxDurationHours, maxCostCents: row.maxCostCents, rollbackPlan: row.rollbackPlan,
    sessionResetAcknowledged: row.sessionResetAcknowledged, startedAt: iso(row.startedAt), endsAt: iso(row.endsAt),
    evaluatedAt: iso(row.evaluatedAt), evaluation: (row.evaluation ?? null) as GovernanceExperimentEvaluation | null,
    restoredAt: iso(row.restoredAt), haltReason: row.haltReason, proposedByAgentId: row.proposedByAgentId,
    startedByUserId: row.startedByUserId, requestIds: row.requestIds, createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Deterministic uuid from a seed, for idempotent system requests. */
function seededUuid(seed: string) {
  const hex = createHash("sha256").update(seed).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

type Merged = GovernanceExperimentEvaluation["baseline"];

function sumRate(cohorts: GovernancePerformanceCohort[], key: keyof GovernancePerformanceCohort["rates"]): GovernancePerformanceRate {
  const numerator = cohorts.reduce((total, cohort) => total + cohort.rates[key].numerator, 0);
  const denominator = cohorts.reduce((total, cohort) => total + cohort.rates[key].denominator, 0);
  return wilsonRate(numerator, denominator);
}

type WindowRates = Merged["rates"];

/**
 * Rates over a set of cohorts. Run rates add up (every run is in exactly one cohort). Issue rates count each
 * issue once over the union of the cohorts' issues when per-issue detail is available; without it (pure
 * callers) they fall back to adding the cohort rates.
 */
function windowRates(included: GovernancePerformanceCohort[], detail?: GovernancePerformanceIssueDetail): WindowRates {
  const run = { success: sumRate(included, "success"), providerFailureShare: sumRate(included, "providerFailureShare") };
  if (!detail) return { ...run, verified: sumRate(included, "verified"), rework: sumRate(included, "rework"),
    humanIntervention: sumRate(included, "humanIntervention") };
  const keys = new Set(included.flatMap(cohort => (detail.cohortIssues[cohort.key] ?? []).map(issueId => `${cohort.agentId}:${issueId}`)));
  let touched = 0, completed = 0, verified = 0, reworked = 0, everDone = 0, intervened = 0;
  for (const key of keys) {
    const outcome = detail.outcomes[key];
    if (!outcome) continue;
    touched += 1;
    if (outcome.completed) completed += 1;
    if (outcome.verified) verified += 1;
    if (outcome.reworked) reworked += 1;
    if (outcome.completed || outcome.reworked) everDone += 1;
    if (outcome.humanIntervened) intervened += 1;
  }
  return { ...run, verified: wilsonRate(verified, completed), rework: wilsonRate(reworked, everDone),
    humanIntervention: wilsonRate(intervened, touched) };
}

/** Merged window metrics over registry cohorts. Also used by the Phase 5C before/after measurement. */
export function mergeWindow(from: Date, to: Date, all: GovernancePerformanceCohort[], included: GovernancePerformanceCohort[],
  detail?: GovernancePerformanceIssueDetail): Merged {
  const priced = included.filter(cohort => cohort.cost.knownCostCents !== null);
  const knownCostCents = priced.length ? priced.reduce((total, cohort) => total + cohort.cost.knownCostCents!, 0) : null;
  const complete = included.length > 0 && included.every(cohort => cohort.cost.completeness === "complete");
  const runs = included.reduce((total, cohort) => total + cohort.runs.total, 0);
  const taskClassRuns: Record<string, number> = {};
  for (const cohort of all) taskClassRuns[cohort.taskClass] = (taskClassRuns[cohort.taskClass] ?? 0) + cohort.runs.total;
  return {
    from: from.toISOString(), to: to.toISOString(), runs,
    excludedRuns: all.reduce((total, cohort) => total + cohort.runs.total, 0) - runs,
    rates: windowRates(included, detail),
    knownCostCents, costCompleteness: knownCostCents === null ? "unknown" : complete ? "complete" : "partial",
    wallTimeP50Ms: included.length === 1 ? included[0]!.wallTimeMs.p50 : null,
    taskClassRuns,
  };
}

function mixDistance(a: Record<string, number>, b: Record<string, number>) {
  const totalA = Object.values(a).reduce((x, y) => x + y, 0);
  const totalB = Object.values(b).reduce((x, y) => x + y, 0);
  if (!totalA || !totalB) return null;
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  let distance = 0;
  for (const key of keys) distance += Math.abs((a[key] ?? 0) / totalA - (b[key] ?? 0) / totalB);
  return Math.round((distance / 2) * 1e6) / 1e6;
}

/** Pure, deterministic comparison of the two windows. Exported for tests. */
export function buildExperimentEvaluation(experiment: Pick<ExperimentRow, "candidateRevisionId" | "baselineRevisionId" | "minSample"
  | "primaryMetric" | "guardrails" | "maxCostCents">, input: {
  baseline: GovernancePerformance; candidate: GovernancePerformance; baselineFrom: Date; baselineTo: Date; candidateFrom: Date;
  candidateTo: Date; trigger: "deadline" | "cost_limit"; evaluatedAt: Date;
  cost: { knownCents: number | null; completeness: "unknown" | "partial" | "complete" };
  confounders?: string[];
  /** Per-issue detail from the registry, so an issue touched by several cohorts counts once. */
  issues?: { baseline?: GovernancePerformanceIssueDetail; candidate?: GovernancePerformanceIssueDetail };
}): GovernanceExperimentEvaluation {
  const confounders: string[] = [...(input.confounders ?? [])];
  const baseAll = input.baseline.cohorts;
  const candAll = input.candidate.cohorts;
  const candOnRevision = candAll.filter(cohort => cohort.configRevisionId === experiment.candidateRevisionId);
  if (candOnRevision.length !== candAll.length) confounders.push("candidate_config_changed");
  if (baseAll.some(cohort => cohort.configRevisionId !== experiment.baselineRevisionId)) confounders.push("baseline_mixed_revisions");
  if (input.baseline.provenance.truncated || input.candidate.provenance.truncated) confounders.push("registry_truncated");
  const classes = (cohorts: GovernancePerformanceCohort[]) => new Set(cohorts.filter(c => c.runs.total > 0).map(c => c.taskClass));
  const candidateClasses = classes(candOnRevision);
  const comparable = [...classes(baseAll)].filter(taskClass => candidateClasses.has(taskClass)).sort();
  if (!comparable.length) confounders.push("no_comparable_task_classes");
  const baseIncluded = baseAll.filter(cohort => comparable.includes(cohort.taskClass));
  const candIncluded = candOnRevision.filter(cohort => comparable.includes(cohort.taskClass));
  const baseline = mergeWindow(input.baselineFrom, input.baselineTo, baseAll, baseIncluded, input.issues?.baseline);
  const candidate = mergeWindow(input.candidateFrom, input.candidateTo, candAll, candIncluded, input.issues?.candidate);
  const candidateMix: Record<string, number> = {};
  for (const cohort of candOnRevision) candidateMix[cohort.taskClass] = (candidateMix[cohort.taskClass] ?? 0) + cohort.runs.total;
  const taskMixDistance = mixDistance(baseline.taskClassRuns, candidateMix);
  if (taskMixDistance !== null && taskMixDistance >= EXPERIMENT_TASK_MIX_THRESHOLD) confounders.push("task_mix_differs");

  const thresholds = experiment.guardrails as Record<string, number | undefined>;
  const increase = (key: "rework" | "humanIntervention" | "providerFailureShare", threshold: number) => {
    const b = baseline.rates[key], c = candidate.rates[key];
    const evaluated = b.denominator > 0 && c.denominator > 0;
    return { evaluated, breached: evaluated && c.value! - b.value! > threshold };
  };
  const successEvaluated = baseline.rates.success.denominator > 0 && candidate.rates.success.denominator > 0;
  const reworkThreshold = thresholds.maxReworkIncrease ?? GOVERNANCE_EXPERIMENT_DEFAULT_GUARDRAIL;
  const interventionThreshold = thresholds.maxHumanInterventionIncrease ?? GOVERNANCE_EXPERIMENT_DEFAULT_GUARDRAIL;
  const providerThreshold = thresholds.maxProviderFailureIncrease ?? GOVERNANCE_EXPERIMENT_DEFAULT_GUARDRAIL;
  const guardrails = [
    { metric: "success", rule: "candidate.upper < baseline.lower", threshold: null, evaluated: successEvaluated,
      breached: successEvaluated && candidate.rates.success.upper! < baseline.rates.success.lower! },
    { metric: "rework", rule: "candidate.value - baseline.value > threshold", threshold: reworkThreshold, ...increase("rework", reworkThreshold) },
    { metric: "humanIntervention", rule: "candidate.value - baseline.value > threshold", threshold: interventionThreshold,
      ...increase("humanIntervention", interventionThreshold) },
    { metric: "providerFailureShare", rule: "candidate.value - baseline.value > threshold", threshold: providerThreshold,
      ...increase("providerFailureShare", providerThreshold) },
    // The cost ceiling is a stop criterion, not only an early-evaluation trigger: reaching it recommends rollback.
    { metric: "cost", rule: "knownCandidateCostCents >= maxCostCents", threshold: experiment.maxCostCents, evaluated: input.cost.knownCents !== null,
      breached: input.cost.knownCents !== null && input.cost.knownCents >= experiment.maxCostCents },
  ];
  const metric = experiment.primaryMetric as GovernanceExperimentMetric;
  const rateKey = METRIC_RATE[metric];
  const direction = rateKey === "rework" || rateKey === "humanIntervention" ? "lower_is_better" as const : "higher_is_better" as const;
  // Stratified by task class: pooling classes with different base rates would let a mix shift alone look like an
  // improvement (Simpson's paradox). Each comparable class is compared on its own.
  const better = (b: GovernancePerformanceRate, c: GovernancePerformanceRate) => b.denominator > 0 && c.denominator > 0
    && (direction === "higher_is_better" ? c.lower! > b.upper! : c.upper! < b.lower!);
  const worse = (b: GovernancePerformanceRate, c: GovernancePerformanceRate) => b.denominator > 0 && c.denominator > 0
    && (direction === "higher_is_better" ? c.value! < b.value! : c.value! > b.value!);
  const byTaskClass = comparable.map(taskClass => {
    const b = windowRates(baseIncluded.filter(cohort => cohort.taskClass === taskClass), input.issues?.baseline)[rateKey];
    const c = windowRates(candIncluded.filter(cohort => cohort.taskClass === taskClass), input.issues?.candidate)[rateKey];
    return { taskClass, baseline: b, candidate: c, improved: better(b, c), worse: worse(b, c) };
  });
  const improved = byTaskClass.some(row => row.improved) && !byTaskClass.some(row => row.worse);
  const insufficient = baseline.runs < experiment.minSample || candidate.runs < experiment.minSample;
  const decision = insufficient ? "insufficient_evidence" as const
    : guardrails.some(rule => rule.breached) ? "guardrail_breach" as const
    : improved && confounders.length === 0 ? "keep" as const : "inconclusive" as const;
  return {
    evaluatedAt: input.evaluatedAt.toISOString(), trigger: input.trigger, decision,
    recommendation: decision === "keep" ? "keep" : "rollback",
    notConclusive: insufficient || confounders.length > 0,
    confounders, comparableTaskClasses: comparable, taskMixDistance, minSample: experiment.minSample,
    baseline, candidate, primary: { metric, direction, improved, byTaskClass }, guardrails,
    costLimit: { maxCostCents: experiment.maxCostCents, knownCandidateCostCents: input.cost.knownCents,
      reached: input.cost.knownCents !== null && input.cost.knownCents >= experiment.maxCostCents, costCompleteness: input.cost.completeness },
    rules: GOVERNANCE_EXPERIMENT_RULES,
  };
}

/** Known spend of the agent since the experiment started: priced, non-subscription events only. */
async function candidateCost(db: Pick<Db, "select">, row: ExperimentRow, until: Date) {
  const [cost] = await db.select({
    priced: sql<number>`count(*) filter (where ${costEvents.costStatus} in ('reported', 'estimated') and ${costEvents.billingType} <> 'subscription_included')::int`,
    cents: sql<string | null>`sum(${costEvents.costCents}) filter (where ${costEvents.costStatus} in ('reported', 'estimated') and ${costEvents.billingType} <> 'subscription_included')`,
    other: sql<number>`count(*) filter (where not (${costEvents.costStatus} in ('reported', 'estimated') and ${costEvents.billingType} <> 'subscription_included'))::int`,
  }).from(costEvents).where(and(eq(costEvents.companyId, row.companyId), eq(costEvents.agentId, row.agentId),
    sql`${costEvents.occurredAt} >= ${row.startedAt!.toISOString()}::timestamptz and ${costEvents.occurredAt} < ${until.toISOString()}::timestamptz`));
  const knownCents = cost && cost.priced > 0 ? Number(cost.cents ?? 0) : null;
  const completeness = knownCents === null ? "unknown" as const : cost!.other > 0 ? "partial" as const : "complete" as const;
  return { knownCents, completeness };
}

/**
 * The accountable reader whose issue privacy scope the evaluation uses: the
 * owner who started the experiment, else the owner who authorized the current
 * policy, each verified as an active owner of this company now. Never a
 * session or a forged Board login: the returned principal is a read-only
 * privacy scope (user id plus the verified membership) passed only to the
 * read-only performance registry.
 */
async function accountableReader(db: Db, companyId: string, startedByUserId: string | null, authorizedBy: string | null) {
  for (const [userId, basis] of [[startedByUserId, "experiment_starter"], [authorizedBy, "policy_owner"]] as const) {
    if (!userId || !await activeOwner(db, companyId, userId)) continue;
    const principal: AuthorizationActor = { type: "board", userId, ignoreInstanceAdmin: true, companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }] };
    return { userId, basis, principal };
  }
  return null;
}

/** An empty registry result: used when no accountable reader exists, so no issue data is read. */
function noReaderPerformance(agentId: string, from: Date, to: Date, minSample: number): GovernancePerformance {
  return { generatedAt: new Date().toISOString(), agentId, minSample, cohorts: [], verifiedObjectiveProgress: [],
    revenueProfit: { revenueCents: null, profitCents: null, missingReason: "not_available_natively" },
    window: { from: from.toISOString(), to: to.toISOString(), days: Math.max(1, Math.ceil((to.getTime() - from.getTime()) / (24 * HOUR_MS))) },
    provenance: { sources: [], rules: {}, runsConsidered: 0, runLimit: 1, truncated: false,
      notes: ["No active accountable owner: no issue data was read."] } };
}

/**
 * Ensure the experiment's pending decision has a request that can still be
 * applied, and file a new system request when an earlier one expired, was
 * rejected or cancelled natively, or a policy save closed it (those are closed
 * now, never reused). ownerDecision (the owner's stop): an agent's pending
 * proposal for the same decision is superseded, so the owner gets a system
 * request that the owner can apply directly.
 */
async function ensureDecisionRequest(tx: Transaction, row: ExperimentRow, action: "experiment_keep" | "experiment_rollback", now: Date,
  options: { ownerDecision?: boolean } = {}) {
  const { policy, revision, authorizedBy } = await getGovernancePolicy(tx, row.companyId);
  const linked = row.requestIds.length ? await tx.select({ request: governanceRequests, approval: approvals }).from(governanceRequests)
    .leftJoin(approvals, and(eq(approvals.companyId, row.companyId), eq(approvals.id, governanceRequests.approvalId)))
    .where(and(eq(governanceRequests.companyId, row.companyId), inArray(governanceRequests.id, row.requestIds),
      eq(governanceRequests.action, action)))
    .for("update", { of: governanceRequests }) : [];
  let pending = linked;
  if (options.ownerDecision) {
    for (const { request } of linked)
      if (request.origin !== "system" && !request.appliedAt && !request.invalidatedAt) await invalidateGovernanceRequest(tx, request, "superseded");
    pending = linked.filter(({ request }) => request.origin === "system");
  }
  // A still-applicable request counts, including an agent's own proposal awaiting native approval.
  const open = await settleOpenGovernanceRequests(tx, pending, revision, now);
  if (open) return { request: open, publications: [] as ActivityPublication[], lifecycleAgentId: undefined as string | undefined };
  const created = await createSystemGovernanceRequest(tx, {
    companyId: row.companyId, agentId: row.agentId, action, params: { experimentId: row.id },
    idempotencyKey: seededUuid(`${row.id}:${action}:${linked.length}`), policy, revision, authorizedBy, now,
  });
  await linkExperimentRequest(tx, row.id, created.request.id);
  return created;
}

async function subjectAgentExists(tx: Transaction, row: ExperimentRow) {
  const [agent] = await tx.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, row.companyId), eq(agents.id, row.agentId)));
  return Boolean(agent);
}

/**
 * The subject agent no longer exists: nothing can be restored and no request can target it. Halt like a rollback
 * that found the agent gone (state stopped, haltReason agent_missing, review required), close pending decisions, and
 * record it. The experiment then stops counting toward the company cap and the deadline owner stops checking it.
 */
async function haltForMissingAgent(tx: Transaction, row: ExperimentRow, now: Date,
  actor: { actorType: "system" | "user"; actorId: string }) {
  const pending = row.requestIds.length ? await tx.select().from(governanceRequests).where(and(
    eq(governanceRequests.companyId, row.companyId), inArray(governanceRequests.id, row.requestIds))) : [];
  for (const request of pending)
    if (!request.appliedAt && !request.invalidatedAt) await invalidateGovernanceRequest(tx, request, "superseded");
  await tx.update(governanceExperiments).set({ state: "stopped", haltReason: "agent_missing", updatedAt: now })
    .where(eq(governanceExperiments.id, row.id));
  return (await persistActivity(tx as unknown as Db, {
    companyId: row.companyId, ...actor, action: "governance.experiment_rollback_halted", entityType: "agent", entityId: row.agentId,
    details: { experimentId: row.id, governanceRequestId: null, haltReason: "agent_missing", currentRevisionId: null,
      candidateRevisionId: row.candidateRevisionId, reviewRequired: true },
  })).publication;
}

/**
 * The decision an experiment is waiting for: keep (owner applies) or rollback (pre-authorized automatic apply or
 * owner), or null. Shared by the evaluator and the policy dry-run preview.
 */
export function experimentPendingDecision(row: Pick<ExperimentRow, "state" | "evaluation" | "restoredAt" | "haltReason" | "candidateRevisionId">) {
  const recommendation = (row.evaluation as { recommendation?: string } | null)?.recommendation;
  return row.state === "evaluating" && recommendation === "keep" ? "experiment_keep" as const
    : experimentRollbackOpen(row) && row.state !== "running" ? "experiment_rollback" as const : null;
}

export async function evaluateGovernanceExperiment(db: Db, companyId: string, experimentId: string, options: { now?: Date } = {}) {
  const now = options.now ?? new Date();
  const [snapshot] = await db.select().from(governanceExperiments)
    .where(and(eq(governanceExperiments.companyId, companyId), eq(governanceExperiments.id, experimentId)));
  if (!snapshot) return { reason: "experiment_missing" as const };
  const { policy } = await getGovernancePolicy(db, companyId);
  // Disabled governance or the emergency stop: dormant. Nothing changes automatically.
  if (policy.mode === "disabled") return { reason: "governance_disabled" as const };
  if (policy.emergencyStop) return { reason: "emergency_stop" as const };

  let evaluation: GovernanceExperimentEvaluation | null = null;
  let readerAudit: { userId: string; basis: string } | null = null;
  if (snapshot.state === "running" && snapshot.startedAt && snapshot.endsAt) {
    const cost = await candidateCost(db, snapshot, now);
    const costReached = cost.knownCents !== null && cost.knownCents >= snapshot.maxCostCents;
    if (now < snapshot.endsAt && !costReached) {
      const next = new Date(Math.min(snapshot.endsAt.getTime(), now.getTime() + COST_CHECK_INTERVAL_MS));
      return { reason: "running" as const, until: next };
    }
    const candidateTo = now < snapshot.endsAt ? now : snapshot.endsAt;
    const baselineFrom = new Date(snapshot.startedAt.getTime() - snapshot.maxDurationHours * HOUR_MS);
    // Issue metrics use exactly what a verified, still-active accountable owner could read in the performance registry.
    const reader = await accountableReader(db, companyId, snapshot.startedByUserId, (await getGovernancePolicy(db, companyId)).authorizedBy);
    const window = (from: Date, to: Date) => reader
      ? getGovernancePerformanceWithIssues(db, companyId, reader.principal, { agentId: snapshot.agentId, minSample: snapshot.minSample, from, to })
      : Promise.resolve({ performance: noReaderPerformance(snapshot.agentId, from, to, snapshot.minSample), issues: undefined });
    const [baseline, candidate] = await Promise.all([window(baselineFrom, snapshot.startedAt), window(snapshot.startedAt, candidateTo)]);
    evaluation = buildExperimentEvaluation(snapshot, {
      baseline: baseline.performance, candidate: candidate.performance, issues: { baseline: baseline.issues, candidate: candidate.issues },
      baselineFrom, baselineTo: snapshot.startedAt, candidateFrom: snapshot.startedAt, candidateTo,
      trigger: costReached && now < snapshot.endsAt ? "cost_limit" : "deadline", evaluatedAt: now, cost,
      confounders: reader ? [] : ["no_accountable_reader"],
    });
    readerAudit = reader ? { userId: reader.userId, basis: reader.basis } : null;
  }

  const result = await db.transaction(async tx => {
    await lockCompany(tx, companyId);
    const [row] = await tx.select().from(governanceExperiments)
      .where(and(eq(governanceExperiments.companyId, companyId), eq(governanceExperiments.id, experimentId))).for("update");
    if (!row) return { reason: "experiment_missing" as const };
    const publications: ActivityPublication[] = [];
    let lifecycleAgentId: string | undefined;
    let current = row;
    if (row.state === "running" && evaluation) {
      // Idempotent: a concurrent or repeated evaluation finds the experiment already evaluated.
      const state = evaluation.decision === "insufficient_evidence" ? "insufficient_evidence" as const : "evaluating" as const;
      [current] = await tx.update(governanceExperiments).set({ state, evaluation, evaluatedAt: now, updatedAt: now })
        .where(eq(governanceExperiments.id, row.id)).returning();
      publications.push((await persistActivity(tx as unknown as Db, {
        companyId, actorType: "system", actorId: "governance-experiments", action: "governance.experiment_evaluated",
        entityType: "agent", entityId: row.agentId,
        details: { experimentId: row.id, decision: evaluation.decision, recommendation: evaluation.recommendation,
          notConclusive: evaluation.notConclusive, confounders: evaluation.confounders, trigger: evaluation.trigger,
          baselineRuns: evaluation.baseline.runs, candidateRuns: evaluation.candidate.runs, issueReader: readerAudit },
      })).publication);
    } else if (row.state === "running") {
      return { reason: "running" as const };
    }
    // Pending decision: keep (owner applies) or rollback (pre-authorized automatic apply or owner).
    const action = experimentPendingDecision(current);
    if (!action) return { reason: "closed" as const, publications };
    // Observe is read-only: the evaluation is recorded, but no decision request is filed. Switching
    // the mode is a policy save, which wakes this queue to file it.
    const { policy: currentPolicy } = await getGovernancePolicy(tx, companyId);
    if (currentPolicy.mode === "observe") return { reason: "observe_only" as const, publications, state: current.state };
    // The subject agent was purged natively: no request can target it. Halt for owner review instead of retrying forever.
    if (!await subjectAgentExists(tx, current)) {
      publications.push(await haltForMissingAgent(tx, current, now, { actorType: "system", actorId: "governance-experiments" }));
      return { reason: "closed" as const, publications, state: "stopped" as const };
    }
    const decision = await ensureDecisionRequest(tx, current, action, now);
    publications.push(...decision.publications);
    lifecycleAgentId = decision.lifecycleAgentId;
    const [after] = await tx.select().from(governanceExperiments).where(eq(governanceExperiments.id, row.id));
    const awaiting = !decision.request.appliedAt;
    // Re-check at the request's expiry (never in the past). An agent proposal can be rejected natively
    // before it expires, so it is re-checked at least every COST_CHECK_INTERVAL_MS.
    const recheck = decision.request.origin === "system" ? decision.request.expiresAt.getTime()
      : Math.min(decision.request.expiresAt.getTime(), now.getTime() + COST_CHECK_INTERVAL_MS);
    return { reason: awaiting ? "awaiting_decision" as const : "decided" as const, publications, lifecycleAgentId,
      requestId: decision.request.id, state: after!.state,
      until: awaiting ? new Date(Math.max(recheck, now.getTime() + 1000)) : undefined };
  });
  if ("publications" in result && result.publications) for (const publication of result.publications) publishActivity(publication);
  if ("lifecycleAgentId" in result && result.lifecycleAgentId) scheduleAgentLifecycle(db, result.lifecycleAgentId);
  return result;
}

export async function listGovernanceExperiments(db: Db, companyId: string) {
  // A proposal whose start request closed without being applied never started: record it as stopped.
  await db.transaction(async tx => {
    await lockCompany(tx, companyId);
    const proposed = await tx.select({ id: governanceExperiments.id, startRequestId: governanceExperiments.startRequestId })
      .from(governanceExperiments).where(and(eq(governanceExperiments.companyId, companyId), eq(governanceExperiments.state, "proposed")));
    const startIds = proposed.flatMap(row => row.startRequestId ? [row.startRequestId] : []);
    if (!startIds.length) return;
    const requests = await tx.select().from(governanceRequests)
      .where(and(eq(governanceRequests.companyId, companyId), inArray(governanceRequests.id, startIds)));
    const now = new Date();
    for (const row of proposed) {
      const request = requests.find(candidate => candidate.id === row.startRequestId);
      if (request && !request.invalidatedAt && !request.appliedAt && request.expiresAt > now) continue;
      if (request?.appliedAt) continue;
      await tx.update(governanceExperiments).set({ state: "stopped", updatedAt: now }).where(eq(governanceExperiments.id, row.id));
    }
  });
  const rows = await db.select({ experiment: governanceExperiments, agentName: agents.name }).from(governanceExperiments)
    .leftJoin(agents, and(eq(agents.companyId, companyId), eq(agents.id, governanceExperiments.agentId)))
    .where(eq(governanceExperiments.companyId, companyId))
    .orderBy(sql`${governanceExperiments.createdAt} desc`).limit(100);
  return rows.map(row => experimentView(row.experiment, row.agentName ?? null));
}

/**
 * Owner-only stop: records state stopped, closes pending keep or start
 * requests, and files a system rollback request for a live candidate (applied
 * automatically only when pre-authorized; otherwise the owner applies it).
 */
export async function stopGovernanceExperiment(db: Db, input: { companyId: string; userId: string; experimentId: string }) {
  const { companyId, userId, experimentId } = input;
  const result = await db.transaction(async tx => {
    await assertGovernanceOwner(tx, companyId, userId, true);
    await lockCompany(tx, companyId);
    const { policy } = await getGovernancePolicy(tx, companyId);
    // Observe is read-only: stopping changes state and files a rollback, so it needs Approval or Policy autonomy.
    if (policy.mode !== "approval" && policy.mode !== "policy_autonomy")
      throw forbidden("Stopping an experiment requires Approval or Policy autonomy mode. Switch the mode, or edit the agent natively.");
    const [row] = await tx.select().from(governanceExperiments)
      .where(and(eq(governanceExperiments.companyId, companyId), eq(governanceExperiments.id, experimentId))).for("update");
    if (!row) throw notFound("Experiment not found");
    if (!["proposed", "running", "evaluating"].includes(row.state))
      throw conflict("This experiment is already closed.", { code: "governance_experiment_closed" });
    const now = new Date();
    const pending = row.requestIds.length ? await tx.select().from(governanceRequests).where(and(
      eq(governanceRequests.companyId, companyId), inArray(governanceRequests.id, row.requestIds),
      inArray(governanceRequests.action, ["experiment_start", "experiment_keep"]),
    )) : [];
    for (const request of pending)
      if (!request.appliedAt && !request.invalidatedAt) await invalidateGovernanceRequest(tx, request, "superseded");
    const [stopped] = await tx.update(governanceExperiments).set({ state: "stopped", updatedAt: now })
      .where(eq(governanceExperiments.id, row.id)).returning();
    const publications: ActivityPublication[] = [(await persistActivity(tx as unknown as Db, {
      companyId, actorType: "user", actorId: userId, action: "governance.experiment_stopped", entityType: "agent", entityId: row.agentId,
      details: { experimentId: row.id, previousState: row.state },
    })).publication];
    let rollbackRequestId: string | null = null;
    let lifecycleAgentId: string | undefined;
    if (experimentRollbackOpen(stopped!) && !await subjectAgentExists(tx, stopped!)) {
      publications.push(await haltForMissingAgent(tx, stopped!, now, { actorType: "user", actorId: userId }));
    } else if (experimentRollbackOpen(stopped!)) {
      const decision = await ensureDecisionRequest(tx, stopped!, "experiment_rollback", now, { ownerDecision: true });
      publications.push(...decision.publications);
      rollbackRequestId = decision.request.id;
      lifecycleAgentId = decision.lifecycleAgentId;
    }
    const [after] = await tx.select({ experiment: governanceExperiments, agentName: agents.name }).from(governanceExperiments)
      .leftJoin(agents, and(eq(agents.companyId, companyId), eq(agents.id, governanceExperiments.agentId)))
      .where(eq(governanceExperiments.id, row.id));
    return { experiment: experimentView(after!.experiment, after!.agentName ?? null), rollbackRequestId, publications, lifecycleAgentId };
  });
  for (const publication of result.publications) publishActivity(publication);
  if (result.lifecycleAgentId) scheduleAgentLifecycle(db, result.lifecycleAgentId);
  return { experiment: result.experiment, rollbackRequestId: result.rollbackRequestId };
}

const OPEN_DECISION_STATES = ["running", "evaluating", "insufficient_evidence", "stopped"] as const;

export function registerGovernanceExperimentWork(db: Db, coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  canRun: () => boolean) {
  const cursors = new Map<string, string>();
  return registerScopedDeadlineWork<Entry, Scope>(coordinator, {
    queue: DELIVERY_QUEUES.governanceExperiments,
    decodeScope: hint => hint === "*" ? undefined : JSON.parse(hint) as Scope,
    matches: (entry, scope) => !scope || entry.companyId === scope.companyId && (!scope.experimentId || entry.id === scope.experimentId),
    load: async scope => {
      const key = scope ? JSON.stringify(scope) : "*";
      const cursor = cursors.get(key);
      const rows = await db.select({ id: governanceExperiments.id, companyId: governanceExperiments.companyId, state: governanceExperiments.state,
        restoredAt: governanceExperiments.restoredAt, haltReason: governanceExperiments.haltReason,
        candidateRevisionId: governanceExperiments.candidateRevisionId })
        .from(governanceExperiments).where(and(
          inArray(governanceExperiments.state, [...OPEN_DECISION_STATES]),
          scope ? eq(governanceExperiments.companyId, scope.companyId) : undefined,
          scope?.experimentId ? eq(governanceExperiments.id, scope.experimentId) : undefined,
          cursor ? gt(governanceExperiments.id, cursor) : undefined,
        )).orderBy(asc(governanceExperiments.id)).limit(100);
      const complete = rows.length < 100;
      if (complete) cursors.delete(key); else cursors.set(key, rows.at(-1)!.id);
      // Kept, rolled back and halted experiments need no further work.
      const open = rows.filter(row => row.state === "running" || row.state === "evaluating" || experimentRollbackOpen(row));
      return { rows: open.map(row => ({ id: row.id, companyId: row.companyId, dueAt: 0 })), complete };
    },
    check: async entry => {
      const result = await evaluateGovernanceExperiment(db, entry.companyId, entry.id);
      recordGovernanceWorkerSuccess("experiments", entry.companyId);
      return "until" in result && result.until ? { ...entry, dueAt: result.until.getTime() } : null;
    },
  }, canRun);
}
