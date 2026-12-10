/**
 * Agent tool surface reads (spec 6: governance_get_policies, governance_list_capabilities, governance_get_metrics).
 *
 * Every read is scoped to the calling agent: its own effective policy view, its own capability row and those of the
 * agents below it in the native reportsTo chain, and its own performance cohorts over tasks it may read. Nothing
 * here returns another agent's proposals, the protected-agent list, adapter or runtime configuration, or secrets.
 * Read-only: nothing is written.
 */
import { and, eq } from "drizzle-orm";
import { agents, type Db } from "@paperclipai/db";
import {
  GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT, governanceProposalLimits, GOVERNANCE_DEFAULT_EXPERIMENTS_MAX_CONCURRENT,
  GOVERNANCE_DEFAULT_HIRE_DAILY_LIMIT,
  GOVERNANCE_DEFAULT_MIN_SCHEDULE_INTERVAL_MINUTES, governanceOwnerDecisionSettings, GOVERNANCE_REQUEST_ACTIONS, GOVERNANCE_REQUEST_RISK, governanceCatalogEntryCoversRuntime,
  governanceHireDisabledReason, governanceModelRuntime,
  governanceRequestKindRefusal,
  type GovernanceAgentCapabilities, type GovernanceAgentMetricsQuery, type GovernanceAgentPolicy, type GovernancePerformance,
  type GovernanceRequestAction,
} from "@paperclipai/shared";
import type { AuthorizationActor } from "../authorization.js";
import { listGovernanceCapabilities } from "./capabilities.js";
import { availableRunnerHireProfiles, governedHireCapUsage } from "./hire-kinds.js";
import { runtimeOfferedModels } from "./model-admission.js";
import { getGovernancePerformance } from "./performance.js";
import { getGovernancePolicy } from "./policy.js";
import { agentProposalsSince, governanceProposalRefusal } from "./requests.js";


/** Who may propose each kind (the server enforces it per target in the kind handlers; see request-kinds.ts). */
export const GOVERNANCE_PROPOSER_SCOPE: Readonly<Record<GovernanceRequestAction, string>> = Object.freeze({
  cancel_provider_recovery: "An active provider-limit recovery incident on a task assigned to you that still awaits its automatic Retry.",
  routine_pause: "Only routines assigned to you.",
  routine_resume: "Only routines assigned to you.",
  routine_set_schedule: "Only routines assigned to you, within the policy schedule floor.",
  issue_transfer: "Only tasks you are assigned to or created and can read, to another invokable agent.",
  agent_soft_retire: "You, or an agent below you in the reportsTo chain. Protected, planner and last agents are refused.",
  agent_reinstate: "You, or an agent below you in the reportsTo chain.",
  experiment_start: "You, or an agent below you in the reportsTo chain, with a candidate from the owner catalog.",
  experiment_rollback: "An experiment on you or an agent below you in the reportsTo chain.",
  experiment_keep: "An experiment on you or an agent below you whose latest evaluation recommends keep.",
  lesson_promote: "A verified lesson whose evidence you can fully read, with an independent signal.",
  agent_set_model: "You, or an agent that reports directly to you, to a model in the owner catalog for its adapter type.",
  agent_set_skills: "You, or an agent that reports directly to you, to skill keys in the owner catalog.",
  worker_hire: "Any agent, for a new worker reporting to you or an agent above you, within the owner's hire caps.",
  agent_delete: "Any agent, for any agent of the company. Built-in, protected, planner, decider and last agents are refused. Always decided, never automatic.",
});

/** Why a kind is refused for every target under this policy, before any target is resolved. Null when it may be proposed. */
function kindUnavailableReason(kind: GovernanceRequestAction, policy: Awaited<ReturnType<typeof getGovernancePolicy>>["policy"]) {
  if (kind === "experiment_start" && !policy.experiments) return "governance_experiment_no_catalog";
  if ((kind === "agent_set_model" || kind === "agent_set_skills") && !policy.experiments) return "governance_agent_change_no_catalog";
  if (kind === "worker_hire") {
    const reason = governanceHireDisabledReason(policy);
    if (reason === "hire_caps") return "governance_hire_disabled";
    if (reason === "catalog") return "governance_agent_change_no_catalog";
  }
  return null;
}

/** GET …/agent-policy: the effective policy as the calling agent may see it. */
export async function getGovernanceAgentPolicy(db: Db, companyId: string, agentId: string): Promise<GovernanceAgentPolicy> {
  const { policy, revision } = await getGovernancePolicy(db, companyId);
  const [caller] = await db.select({ adapterType: agents.adapterType, adapterConfig: agents.adapterConfig, role: agents.role }).from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
  const limits = governanceProposalLimits(policy);
  const used = (await agentProposalsSince(db, companyId, agentId, new Date(), limits.dailyLimitPerAgent)).length;
  const left = limits.dailyLimitPerAgent - used;
  const gate = governanceProposalRefusal(policy);
  const autoKinds = policy.mode === "policy_autonomy" && !policy.emergencyStop ? [...policy.autoApply?.kinds ?? []] : [];
  const kinds = GOVERNANCE_REQUEST_ACTIONS.map(kind => {
    // policy.requestKinds (owner per-kind rules) for the caller: governance_kind_not_allowed or
    // governance_requester_role_not_allowed. The listed roles themselves are not shown. Same order as submit: the
    // kind rule is checked before the daily cap, so the agent sees the reason that outlasts the cap.
    const unavailableReason = gate?.code ?? governanceRequestKindRefusal(policy, kind, caller?.role)
      ?? (left === 0 ? "governance_daily_proposal_limit" : null) ?? kindUnavailableReason(kind, policy);
    return {
      kind, available: unavailableReason === null, unavailableReason, proposerScope: GOVERNANCE_PROPOSER_SCOPE[kind],
      autoApply: unavailableReason === null && (autoKinds as string[]).includes(kind), risk: GOVERNANCE_REQUEST_RISK[kind].risk,
    };
  });
  const adapterType = caller?.adapterType ?? null;
  const callerRuntime = caller ? governanceModelRuntime(caller.adapterType, caller.adapterConfig) : null;
  const catalog = policy.experiments;
  const hireEnabled = governanceHireDisabledReason(policy) === null && policy.hire && catalog;
  const lists = new Map<string, ReturnType<typeof runtimeOfferedModels>>();
  const offeredModels = (runtime: NonNullable<ReturnType<typeof governanceModelRuntime>>) => {
    const pending = lists.get(runtime.modelAdapterType) ?? runtimeOfferedModels(runtime, undefined);
    lists.set(runtime.modelAdapterType, pending);
    return pending;
  };
  const runnerRuntimes = hireEnabled && (policy.hire!.allowedAdapterTypes as string[]).includes("paperclip_runner")
    ? await Promise.all((await availableRunnerHireProfiles(db, companyId)).map(async profile => {
      const runtime = governanceModelRuntime("paperclip_runner", { provider: profile.provider, acpxAgent: profile.acpxAgent ?? undefined });
      // One native list read per model adapter, however many runtimes share it.
      const offered = runtime ? new Set((await offeredModels(runtime)).map(model => model.id)) : new Set<string>();
      return { ...profile, models: runtime ? [...new Set(catalog!.allowedModels
        .filter(entry => governanceCatalogEntryCoversRuntime(entry, runtime) && offered.has(entry.model)).map(entry => entry.model))] : [] };
    })) : [];
  // Delegation only counts while governance is on and not stopped, like every other fork behaviour.
  const delegation = governanceOwnerDecisionSettings(policy);
  const delegationOn = delegation.enabled && policy.mode !== "disabled" && !policy.emergencyStop && delegation.deciderAgentId !== null;
  const ownerDecisionsView = { enabled: delegationOn, isDecider: delegationOn && delegation.deciderAgentId === agentId,
    waitMinutes: delegation.waitMinutes, waitHours: delegation.waitMinutes / 60, kinds: delegation.kinds };
  const hireUsage = hireEnabled ? await governedHireCapUsage(db, companyId, policy, new Date()) : null;
  return {
    revision, mode: policy.mode, emergencyStop: policy.emergencyStop, proposalsOpen: gate === null, kinds,
    autoApply: {
      kinds: autoKinds,
      dailyLimit: autoKinds.length ? policy.autoApply?.dailyLimit ?? GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT : null,
    },
    caps: {
      dailyProposalLimit: limits.dailyLimitPerAgent, dailyProposalsUsed: used, dailyProposalsLeft: left,
      requestExpiryHours: limits.expiryHours,
      minScheduleIntervalMinutes: policy.routines?.minScheduleIntervalMinutes ?? GOVERNANCE_DEFAULT_MIN_SCHEDULE_INTERVAL_MINUTES,
      experimentsMaxConcurrent: catalog ? catalog.maxConcurrent ?? GOVERNANCE_DEFAULT_EXPERIMENTS_MAX_CONCURRENT : null,
    },
    catalog: {
      configured: Boolean(catalog), adapterType,
      // For the caller's own runtime (its adapter, or its Runner provider); an adapter governance does not handle lists by adapter type.
      models: catalog && adapterType ? [...new Set(catalog.allowedModels.filter(entry => callerRuntime
        ? governanceCatalogEntryCoversRuntime(entry, callerRuntime) : entry.adapterType === adapterType).map(entry => entry.model))] : [],
      skillKeys: catalog ? [...catalog.allowedSkillKeys] : [],
      ...(catalog?.allowAllSkills ? { allSkills: true } : {}),
    },
    hire: hireEnabled ? {
      allowedAdapterTypes: [...policy.hire!.allowedAdapterTypes], allowedRoles: [...policy.hire!.allowedRoles],
      maxMonthlyBudgetCents: policy.hire!.maxMonthlyBudgetCents,
      maxHiresPerDay: policy.hire!.maxHiresPerDay ?? GOVERNANCE_DEFAULT_HIRE_DAILY_LIMIT,
      models: catalog!.allowedModels.filter(entry => (policy.hire!.allowedAdapterTypes as string[]).includes(entry.adapterType))
        .map(entry => ({ ...entry })),
      runnerRuntimes,
      ...(hireUsage ? { usage: { activeWorkers: hireUsage.active, maxActiveWorkers: hireUsage.maxActive,
        hiresLastDay: hireUsage.hiredLastDay, openHireRequests: hireUsage.open } } : {}),
    } : null,
    // Same rule as the recovery read: the owner's bounds apply only in Policy autonomy.
    recovery: policy.mode === "policy_autonomy" && policy.recovery ? {
      graceSeconds: policy.recovery.graceSeconds, dailyLimit: policy.recovery.dailyLimit,
      minSpacingSeconds: policy.recovery.minSpacingSeconds ?? null,
      // Only whether the caller is excluded, never the list of excluded agents.
      callerExcluded: (policy.recovery.excludedAgentIds ?? []).includes(agentId),
      ...(policy.recovery.allowedFailureClasses ? { allowedFailureClasses: [...policy.recovery.allowedFailureClasses] } : {}),
      ...(policy.recovery.maxAttemptsPerIncident !== undefined ? { maxAttemptsPerIncident: policy.recovery.maxAttemptsPerIncident } : {}),
      ...(policy.recovery.maxRecoveryAgeHours !== undefined ? { maxRecoveryAgeHours: policy.recovery.maxRecoveryAgeHours } : {}),
      ...(policy.recovery.backoffCeilingSeconds !== undefined ? { backoffCeilingSeconds: policy.recovery.backoffCeilingSeconds } : {}),
      ...(policy.recovery.jitterSeconds !== undefined ? { jitterSeconds: policy.recovery.jitterSeconds } : {}),
    } : null,
    callerProtected: (policy.protectedAgentIds ?? []).includes(agentId),
    ownerDecisions: ownerDecisionsView,
  };
}

/** The caller and every agent below it in the native reportsTo chain (cycles are cut). */
async function callerAndReports(db: Db, companyId: string, agentId: string) {
  const rows = await db.select({ id: agents.id, reportsTo: agents.reportsTo }).from(agents).where(eq(agents.companyId, companyId));
  const children = new Map<string, string[]>();
  for (const row of rows) {
    if (!row.reportsTo) continue;
    const list = children.get(row.reportsTo) ?? [];
    list.push(row.id);
    children.set(row.reportsTo, list);
  }
  const reports = new Set<string>();
  const queue = [...children.get(agentId) ?? []];
  while (queue.length) {
    const next = queue.shift()!;
    if (next === agentId || reports.has(next)) continue;
    reports.add(next);
    queue.push(...children.get(next) ?? []);
  }
  return reports;
}

/** GET …/agent-capabilities: the caller's own capability row and those of agents it manages. No coverage report. */
export async function listGovernanceAgentCapabilities(db: Db, companyId: string, agentId: string,
  actor: AuthorizationActor): Promise<GovernanceAgentCapabilities> {
  const [registry, reports] = await Promise.all([
    listGovernanceCapabilities(db, companyId, actor), callerAndReports(db, companyId, agentId),
  ]);
  return {
    generatedAt: registry.generatedAt, windowStart: registry.windowStart, agentId,
    agents: registry.agents.flatMap((row): GovernanceAgentCapabilities["agents"] => row.agentId === agentId
      ? [{ ...row, relation: "self" }] : reports.has(row.agentId) ? [{ ...row, relation: "report" }] : []),
  };
}

/**
 * GET …/agent-metrics: the caller's own performance cohorts; issue-derived metrics use only tasks it may read.
 * verifiedObjectiveProgress is derived from the owner's objective saves (save counts and timestamps), which are
 * owner data, so it is always empty here; the full list stays on the owner-only /performance route.
 */
export async function getGovernanceAgentMetrics(db: Db, companyId: string, agentId: string, actor: AuthorizationActor,
  query: GovernanceAgentMetricsQuery): Promise<GovernancePerformance> {
  const performance = await getGovernancePerformance(db, companyId, actor, { ...query, agentId });
  return { ...performance, agentId, cohorts: performance.cohorts.filter(cohort => cohort.agentId === agentId),
    verifiedObjectiveProgress: [] };
}
