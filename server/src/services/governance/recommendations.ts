/**
 * Read-only evolution recommendations (Phase 5 increment C). No automatic action and no new mutation
 * kind: each recommendation names the existing path to act on it (an approval-gated governance request
 * kind, a native Board-only control, or proposal text only) and cites its evidence and sample size.
 * Deterministic: the same native records give the same recommendations, ids and order.
 *
 * Inputs are the existing read models: the capability registry (skills, open assignments, 30-day run and
 * cost samples), the Phase 4A performance registry (per agent and task class outcomes), native agent rows
 * (role, budget, spend), open soft retirements, routines and routine runs.
 */
import { and, eq, gte, inArray, isNotNull, isNull, lt, ne, notInArray, sql } from "drizzle-orm";
import { agents, governanceAgentRetirements, issues, routineRuns, routines, routineTriggers, type Db } from "@paperclipai/db";
import {
  GOVERNANCE_PERFORMANCE_DEFAULT_MIN_SAMPLE, GOVERNANCE_PERFORMANCE_DEFAULT_WINDOW_DAYS,
  type GovernancePolicy, type GovernanceRecommendation, type GovernanceRecommendations,
} from "@paperclipai/shared";
import type { AuthorizationActor } from "../authorization.js";
import { listGovernanceCapabilities } from "./capabilities.js";
import { getGovernancePerformance, wilsonRate } from "./performance.js";

const DAY_MS = 24 * 60 * 60_000;
/** At most this many recommendations of one kind are returned (strongest evidence first). */
export const GOVERNANCE_RECOMMENDATIONS_PER_KIND = 20;
export const RECOMMENDATION_SKILL_OVERLAP = 0.5;
export const RECOMMENDATION_MIN_TASK_FAILURES = 3;
export const RECOMMENDATION_SUCCESS_UPPER = 0.5;
export const RECOMMENDATION_ROUTINE_IDLE_SHARE = 0.5;
export const RECOMMENDATION_BUDGET_SHARE = 0.8;

export const GOVERNANCE_RECOMMENDATION_THRESHOLDS: Record<string, string> = {
  window: `Last ${GOVERNANCE_PERFORMANCE_DEFAULT_WINDOW_DAYS} days. minSample: policy.evolution.minSample, default ${GOVERNANCE_PERFORMANCE_DEFAULT_MIN_SAMPLE}.`,
  eligibleAgents: "Not terminated, not pending approval, not in an open soft retirement.",
  consolidation_candidate: `Two eligible agents with the same role, each with at least one resolved skill, skill overlap (Jaccard) >= `
    + `${RECOMMENDATION_SKILL_OVERLAP}, and each with fewer than minSample runs in the window (low utilization). Proposal only: `
    + "merging agents is unsupported; the owner can move work with issue_transfer and retire one with agent_soft_retire.",
  specialization_candidate: `One eligible agent and task class (all its revisions merged) with at least minSample runs, at least `
    + `${RECOMMENDATION_MIN_TASK_FAILURES} task failures and a success Wilson 95% upper bound below ${RECOMMENDATION_SUCCESS_UPPER}. `
    + "Act with agent_set_skills (catalog skills) or issue_transfer. Provider failures are excluded.",
  unused_worker: "An eligible agent, not protected, created before the window, with no runs in the window, no open assignments "
    + "(including tasks the caller cannot read, checked without revealing them), no active routines assigned and no active direct reports. Act with agent_soft_retire (reversible).",
  routine_frequency: `An active routine with an enabled schedule trigger whose runs in the window number at least minSample and of `
    + `which at least ${RECOMMENDATION_ROUTINE_IDLE_SHARE * 100}% were skipped or coalesced (the schedule fires more often than work `
    + "completes). Act with routine_set_schedule (owner schedule floor applies).",
  resource_allocation: `An eligible agent with a positive monthly budget whose spend reached at least ${RECOMMENDATION_BUDGET_SHARE * 100}% `
    + "of it, or that is paused by its budget. Governance never raises budgets: the native Board-only budget control decides.",
};

export const GOVERNANCE_UNSUPPORTED_CHANGES: Array<{ key: string; reason: string }> = [
  { key: "budget_raise", reason: "Budgets and company limits change only through native Board-only controls; never automatic." },
  { key: "permission_or_grant_change", reason: "Permissions, grants and canCreateAgents are outside governance authority." },
  { key: "agent_termination_without_deletion", reason: "Governance deletes an agent for good through agent_delete (always decided); terminating without deleting stays a native Board action." },
  { key: "adapter_harness_environment_connection_change", reason: "Changing adapter, harness, environment or AI connection could evade provider limits; not measurable." },
  { key: "router_pool_change", reason: "Router pools are refused; no measurement exists for pooled routing." },
  { key: "agent_merge", reason: "Merging agents is proposal text only (consolidation candidates)." },
  { key: "auto_apply_structural_change", reason: "Model, skill, hire, retirement and schedule changes are applied automatically only when the owner listed that kind in autoApply (Policy autonomy)." },
  { key: "instructions_persona_secrets_policy", reason: "Instructions, persona, secrets, policy, audit and owners are outside the optimizer's authority." },
];

function jaccard(a: Set<string>, b: Set<string>) {
  const union = new Set([...a, ...b]);
  if (!union.size) return 0;
  let shared = 0;
  for (const key of a) if (b.has(key)) shared += 1;
  return shared / union.size;
}

function round(value: number) {
  return Math.round(value * 1e6) / 1e6;
}

export async function getGovernanceRecommendations(db: Db, companyId: string, actor: AuthorizationActor, policy: GovernancePolicy,
  options: { now?: Date } = {}): Promise<GovernanceRecommendations> {
  const now = options.now ?? new Date();
  const days = GOVERNANCE_PERFORMANCE_DEFAULT_WINDOW_DAYS;
  const from = new Date(now.getTime() - days * DAY_MS);
  const minSample = policy.evolution?.minSample ?? GOVERNANCE_PERFORMANCE_DEFAULT_MIN_SAMPLE;
  const protectedIds = new Set(policy.protectedAgentIds ?? []);

  const [capabilities, performance, agentRows, openRetirements, routineRows, triggerRows, runRows, assignedRows] = await Promise.all([
    listGovernanceCapabilities(db, companyId, actor, { now }),
    getGovernancePerformance(db, companyId, actor, { windowDays: days, minSample, now }),
    db.select({ id: agents.id, name: agents.name, role: agents.role, status: agents.status, pauseReason: agents.pauseReason,
      reportsTo: agents.reportsTo, createdAt: agents.createdAt, budgetMonthlyCents: agents.budgetMonthlyCents,
      spentMonthlyCents: agents.spentMonthlyCents }).from(agents).where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated"))),
    db.select({ agentId: governanceAgentRetirements.agentId }).from(governanceAgentRetirements).where(and(
      eq(governanceAgentRetirements.companyId, companyId), inArray(governanceAgentRetirements.state, ["retiring", "retired"]))),
    db.select({ id: routines.id, title: routines.title, assigneeAgentId: routines.assigneeAgentId, status: routines.status })
      .from(routines).where(eq(routines.companyId, companyId)),
    db.select({ routineId: routineTriggers.routineId, cronExpression: routineTriggers.cronExpression, timezone: routineTriggers.timezone })
      .from(routineTriggers).where(and(eq(routineTriggers.companyId, companyId), eq(routineTriggers.kind, "schedule"), eq(routineTriggers.enabled, true))),
    db.select({
      routineId: routineRuns.routineId, total: sql<number>`count(*)::int`,
      skipped: sql<number>`count(*) filter (where ${routineRuns.status} = 'skipped')::int`,
      coalesced: sql<number>`count(*) filter (where ${routineRuns.status} = 'coalesced')::int`,
    }).from(routineRuns).where(and(eq(routineRuns.companyId, companyId), gte(routineRuns.createdAt, from), lt(routineRuns.createdAt, now)))
      .groupBy(routineRuns.routineId),
    // Which agents hold any open assignment, read rules aside (agent ids only; no task ids, titles or counts leave the server).
    // The capability counts follow the caller's read rules, so an agent whose only open work the owner cannot read shows 0 there.
    db.selectDistinct({ agentId: issues.assigneeAgentId }).from(issues).where(and(
      eq(issues.companyId, companyId), isNotNull(issues.assigneeAgentId), isNull(issues.hiddenAt), notInArray(issues.status, ["done", "cancelled"]))),
  ]);
  const holdsOpenWork = new Set(assignedRows.map(row => row.agentId));

  const retiring = new Set(openRetirements.map(row => row.agentId));
  const agentById = new Map(agentRows.map(row => [row.id, row]));
  const eligible = (id: string) => {
    const agent = agentById.get(id);
    return Boolean(agent && agent.status !== "pending_approval" && !retiring.has(id));
  };
  const capabilityById = new Map(capabilities.agents.map(row => [row.agentId, row]));
  const activeRoutinesByAgent = new Map<string, number>();
  for (const routine of routineRows)
    if (routine.status === "active" && routine.assigneeAgentId)
      activeRoutinesByAgent.set(routine.assigneeAgentId, (activeRoutinesByAgent.get(routine.assigneeAgentId) ?? 0) + 1);
  const activeReports = new Map<string, number>();
  for (const agent of agentRows)
    if (agent.reportsTo && agent.status !== "pending_approval") activeReports.set(agent.reportsTo, (activeReports.get(agent.reportsTo) ?? 0) + 1);

  const consolidation: GovernanceRecommendation[] = [];
  const candidates = capabilities.agents.filter(row => eligible(row.agentId)).sort((a, b) => a.agentId.localeCompare(b.agentId));
  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const a = candidates[i]!, b = candidates[j]!;
      const roleA = agentById.get(a.agentId)!.role, roleB = agentById.get(b.agentId)!.role;
      if (roleA !== roleB) continue;
      const skillsA = new Set(a.skills.filter(skill => skill.resolved).map(skill => skill.key));
      const skillsB = new Set(b.skills.filter(skill => skill.resolved).map(skill => skill.key));
      if (!skillsA.size || !skillsB.size) continue;
      const overlap = jaccard(skillsA, skillsB);
      if (overlap < RECOMMENDATION_SKILL_OVERLAP) continue;
      if (a.runs.sampleSize >= minSample || b.runs.sampleSize >= minSample) continue;
      const shared = [...skillsA].filter(key => skillsB.has(key)).sort();
      consolidation.push({
        id: `consolidation_candidate:${a.agentId}:${b.agentId}`, kind: "consolidation_candidate",
        title: `${a.name} and ${b.name} overlap and are both lightly used`,
        detail: `Both have role "${roleA}" and share ${shared.length} skill(s) (overlap ${round(overlap)}), with ${a.runs.sampleSize} and `
          + `${b.runs.sampleSize} runs in ${days} days. Consider moving work to one of them; merging agents is not supported.`,
        agentIds: [a.agentId, b.agentId], routineId: null,
        via: { type: "proposal_only", action: null, path: null },
        sampleSize: a.runs.sampleSize + b.runs.sampleSize,
        evidence: { role: roleA, sharedSkills: shared, skillOverlap: round(overlap),
          runs: { [a.agentId]: a.runs.sampleSize, [b.agentId]: b.runs.sampleSize },
          openAssignments: { [a.agentId]: a.openAssignments, [b.agentId]: b.openAssignments }, windowDays: days },
        rule: GOVERNANCE_RECOMMENDATION_THRESHOLDS.consolidation_candidate!,
      });
    }
  }

  const specialization: GovernanceRecommendation[] = [];
  const byAgentClass = new Map<string, { agentId: string; agentName: string | null; taskClass: string; runs: number; succeeded: number;
    taskFailures: number; providerFailures: number }>();
  for (const cohort of performance.cohorts) {
    const key = `${cohort.agentId}|${cohort.taskClass}`;
    const acc = byAgentClass.get(key) ?? { agentId: cohort.agentId, agentName: cohort.agentName, taskClass: cohort.taskClass, runs: 0,
      succeeded: 0, taskFailures: 0, providerFailures: 0 };
    acc.runs += cohort.runs.total; acc.succeeded += cohort.runs.succeeded; acc.taskFailures += cohort.runs.taskFailures;
    acc.providerFailures += cohort.runs.providerFailures;
    byAgentClass.set(key, acc);
  }
  for (const acc of byAgentClass.values()) {
    if (!eligible(acc.agentId) || acc.runs < minSample || acc.taskFailures < RECOMMENDATION_MIN_TASK_FAILURES) continue;
    const success = wilsonRate(acc.succeeded, acc.succeeded + acc.taskFailures);
    if (success.upper === null || success.upper >= RECOMMENDATION_SUCCESS_UPPER) continue;
    specialization.push({
      id: `specialization_candidate:${acc.agentId}:${acc.taskClass}`, kind: "specialization_candidate",
      title: `${acc.agentName ?? acc.agentId} repeatedly fails ${acc.taskClass.replaceAll("_", " ")} work`,
      detail: `${acc.taskFailures} task failures and ${acc.succeeded} successes in ${acc.runs} runs (${days} days); success at most `
        + `${Math.round(success.upper * 100)}% at 95% confidence. Consider catalog skills for this work, or moving it to a better-suited agent.`,
      agentIds: [acc.agentId], routineId: null,
      via: { type: "governance_request", action: "agent_set_skills", path: null },
      sampleSize: acc.runs,
      evidence: { taskClass: acc.taskClass, runs: acc.runs, succeeded: acc.succeeded, taskFailures: acc.taskFailures,
        providerFailuresExcluded: acc.providerFailures, success, windowDays: days, truncated: performance.provenance.truncated },
      rule: GOVERNANCE_RECOMMENDATION_THRESHOLDS.specialization_candidate!,
    });
  }

  const unused: GovernanceRecommendation[] = [];
  for (const capability of candidates) {
    const agent = agentById.get(capability.agentId)!;
    if (protectedIds.has(agent.id) || agent.createdAt >= from) continue;
    if (capability.runs.sampleSize > 0 || capability.openAssignments > 0 || holdsOpenWork.has(agent.id)) continue;
    const routinesAssigned = activeRoutinesByAgent.get(agent.id) ?? 0;
    const reports = activeReports.get(agent.id) ?? 0;
    if (routinesAssigned > 0 || reports > 0) continue;
    unused.push({
      id: `unused_worker:${agent.id}`, kind: "unused_worker",
      title: `${agent.name} did no work in ${days} days`,
      detail: `No runs, no open assignments, no active routines and no direct reports in the last ${days} days. A soft retirement `
        + "closes new assignments and is reversible.",
      agentIds: [agent.id], routineId: null,
      via: { type: "governance_request", action: "agent_soft_retire", path: null },
      sampleSize: 0,
      evidence: { runs: 0, openAssignments: 0, activeRoutines: 0, directReports: 0, status: agent.status,
        createdAt: agent.createdAt.toISOString(), windowDays: days },
      rule: GOVERNANCE_RECOMMENDATION_THRESHOLDS.unused_worker!,
    });
  }

  const routineFrequency: GovernanceRecommendation[] = [];
  const schedules = new Map<string, Array<{ cronExpression: string | null; timezone: string | null }>>();
  for (const trigger of triggerRows)
    schedules.set(trigger.routineId, [...(schedules.get(trigger.routineId) ?? []), { cronExpression: trigger.cronExpression, timezone: trigger.timezone }]);
  const runsByRoutine = new Map(runRows.map(row => [row.routineId, row]));
  for (const routine of [...routineRows].sort((a, b) => a.id.localeCompare(b.id))) {
    const triggers = schedules.get(routine.id);
    const runs = runsByRoutine.get(routine.id);
    if (routine.status !== "active" || !triggers?.length || !runs || runs.total < minSample) continue;
    const idle = runs.skipped + runs.coalesced;
    const share = idle / runs.total;
    if (share < RECOMMENDATION_ROUTINE_IDLE_SHARE) continue;
    routineFrequency.push({
      id: `routine_frequency:${routine.id}`, kind: "routine_frequency",
      title: `"${routine.title}" fires more often than its work completes`,
      detail: `${idle} of ${runs.total} runs in ${days} days were skipped or coalesced into a live execution. A less frequent schedule `
        + "would likely do the same work with fewer wakes.",
      agentIds: routine.assigneeAgentId ? [routine.assigneeAgentId] : [], routineId: routine.id,
      via: { type: "governance_request", action: "routine_set_schedule", path: null },
      sampleSize: runs.total,
      evidence: { runs: runs.total, skipped: runs.skipped, coalesced: runs.coalesced, idleShare: round(share),
        schedules: [...triggers].sort((a, b) => String(a.cronExpression).localeCompare(String(b.cronExpression))), windowDays: days },
      rule: GOVERNANCE_RECOMMENDATION_THRESHOLDS.routine_frequency!,
    });
  }

  const resources: GovernanceRecommendation[] = [];
  for (const capability of candidates) {
    const agent = agentById.get(capability.agentId)!;
    const budgetPaused = agent.status === "paused" && agent.pauseReason === "budget";
    const share = agent.budgetMonthlyCents > 0 ? Number(agent.spentMonthlyCents) / agent.budgetMonthlyCents : null;
    if (!budgetPaused && (share === null || share < RECOMMENDATION_BUDGET_SHARE)) continue;
    resources.push({
      id: `resource_allocation:${agent.id}`, kind: "resource_allocation",
      title: budgetPaused ? `${agent.name} is paused by its budget` : `${agent.name} used ${Math.round(share! * 100)}% of its monthly budget`,
      detail: "Governance never raises budgets. Review the agent's budget with the native Board-only budget control, or move work to "
        + "an agent with headroom (issue_transfer).",
      agentIds: [agent.id], routineId: null,
      via: { type: "native_board_control", action: null, path: `PATCH /api/agents/${agent.id}/budgets` },
      sampleSize: capability.cost.eventCount,
      evidence: { budgetMonthlyCents: agent.budgetMonthlyCents, spentMonthlyCents: Number(agent.spentMonthlyCents),
        spendShare: share === null ? null : round(share), budgetPaused, costEvents: capability.cost.eventCount,
        costCompleteness: capability.cost.completeness, windowDays: days },
      rule: GOVERNANCE_RECOMMENDATION_THRESHOLDS.resource_allocation!,
    });
  }

  const strongest = (list: GovernanceRecommendation[]) => list
    .sort((a, b) => b.sampleSize - a.sampleSize || a.id.localeCompare(b.id)).slice(0, GOVERNANCE_RECOMMENDATIONS_PER_KIND);
  const all = [consolidation, specialization, unused, routineFrequency, resources];
  return {
    generatedAt: now.toISOString(),
    window: { from: from.toISOString(), to: now.toISOString(), days },
    minSample,
    recommendations: all.flatMap(strongest),
    thresholds: GOVERNANCE_RECOMMENDATION_THRESHOLDS,
    unsupported: GOVERNANCE_UNSUPPORTED_CHANGES,
    truncated: all.some(list => list.length > GOVERNANCE_RECOMMENDATIONS_PER_KIND) || performance.provenance.truncated,
  };
}
