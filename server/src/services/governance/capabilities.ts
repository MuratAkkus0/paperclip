import { and, eq, gte, isNotNull, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import { agents, companySkills, costEvents, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import { readPaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import type { GovernanceCapabilities, GovernanceCapability, GovernanceTimerHeartbeatClass } from "@paperclipai/shared";
import { issueReadSqlCondition, type AuthorizationActor } from "../authorization.js";
import { resolveAgentConfiguredModel } from "../company-skills.js";
import { costService } from "../costs.js";
import { supportsUnscopedTimerHeartbeat } from "../heartbeat-policy.js";
import { heartbeatTimerPolicyIsWellFormed, parseHeartbeatPolicy } from "../heartbeat/timer-policy.js";
import { agentWakesOnItsOwn } from "../routine-standing-checks.js";
import { governanceCoverage } from "./coverage.js";
import { getGovernancePolicy } from "./policy.js";

const WINDOW_DAYS = 30;
const DAY_MS = 24 * 60 * 60_000;
type AgentRow = typeof agents.$inferSelect;
const SILENT_STATUSES = new Set(["paused", "terminated", "pending_approval"]);

/**
 * Classifies an agent's periodic timer heartbeat with the native predicates only.
 * - idle_llm_risk: the scheduler wakes it on a timer even when no task is assigned.
 * - timer_guarded: timer on, but native policy skips ticks without actionable assigned work.
 * - inert_config: timer configured, but the adapter takes no task-less timer wake (native Runner).
 * - off: timer disabled, a zero interval or zero daily cap, or the agent does not take work.
 */
export function classifyTimerHeartbeat(agent: AgentRow): GovernanceCapability["timerHeartbeat"] {
  const policy = parseHeartbeatPolicy(agent);
  const configured = policy.enabled && policy.intervalSec > 0 && policy.maxDailyRuns !== 0 && policy.maxDailyCostCents !== 0;
  let classification: GovernanceTimerHeartbeatClass = "off";
  if (configured && agentWakesOnItsOwn(agent))
    classification = policy.skipTimerWhenNoActionableWork ? "timer_guarded" : "idle_llm_risk";
  // Silent statuses (paused, pending approval, terminated) never wake, whatever the adapter.
  else if (configured && !SILENT_STATUSES.has(agent.status) && !supportsUnscopedTimerHeartbeat(agent)) classification = "inert_config";
  return {
    classification, enabled: policy.enabled, intervalSec: policy.intervalSec,
    skipWhenNoActionableWork: policy.skipTimerWhenNoActionableWork,
    maxDailyRuns: policy.maxDailyRuns, maxDailyCostCents: policy.maxDailyCostCents,
    wellFormed: heartbeatTimerPolicyIsWellFormed(agent),
  };
}

function plainRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * Read-only capability registry. Composes native agent rows, skill library rows,
 * issue, run and cost aggregates. Configuration objects stay on the server.
 */
export async function listGovernanceCapabilities(db: Db, companyId: string, actor: AuthorizationActor,
  options: { now?: Date } = {}): Promise<GovernanceCapabilities> {
  const now = options.now ?? new Date();
  const windowStart = new Date(now.getTime() - WINDOW_DAYS * DAY_MS);
  // Assignment counts follow the caller's native issue read rules, like the owner summary.
  const readCondition = await issueReadSqlCondition(db, actor);
  const window = windowStart.toISOString();
  // Run samples are windowed by start; cost-accounting-pending runs by finish, as native costService.summary does.
  const startedInWindow = sql`coalesce(${heartbeatRuns.startedAt}, ${heartbeatRuns.createdAt}) >= ${window}::timestamptz`;
  const finishedInWindow = sql`coalesce(${heartbeatRuns.finishedAt}, ${heartbeatRuns.createdAt}) >= ${window}::timestamptz`;
  const [agentRows, skills, assignments, runs, costs, unknownBilling, coverage] = await Promise.all([
    db.select().from(agents).where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated")))
      .orderBy(agents.name, agents.id),
    // Direct library read: companySkillService.list lazily reconciles bundled skills, which writes.
    db.select({ key: companySkills.key, slug: companySkills.slug, name: companySkills.name })
      .from(companySkills).where(eq(companySkills.companyId, companyId)),
    db.select({ agentId: issues.assigneeAgentId, count: sql<number>`count(*)::int` }).from(issues).where(and(
      eq(issues.companyId, companyId), isNotNull(issues.assigneeAgentId), isNull(issues.hiddenAt),
      notInArray(issues.status, ["done", "cancelled"]), readCondition,
    )).groupBy(issues.assigneeAgentId),
    db.select({
      agentId: heartbeatRuns.agentId,
      total: sql<number>`count(*) filter (where ${startedInWindow})::int`,
      succeeded: sql<number>`count(*) filter (where ${startedInWindow} and ${heartbeatRuns.status} = 'succeeded')::int`,
      failed: sql<number>`count(*) filter (where ${startedInWindow} and ${heartbeatRuns.status} in ('failed', 'timed_out'))::int`,
      pending: sql<number>`count(*) filter (where ${finishedInWindow} and ${heartbeatRuns.costAccountingPending}
        and ${heartbeatRuns.status} in ('succeeded', 'failed', 'timed_out', 'cancelled', 'interrupted'))::int`,
    }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), or(startedInWindow, finishedInWindow),
    )).groupBy(heartbeatRuns.agentId),
    costService(db).byAgent(companyId, { from: windowStart, to: now }),
    db.select({ agentId: costEvents.agentId, count: sql<number>`count(*)::int` }).from(costEvents).where(and(
      eq(costEvents.companyId, companyId), eq(costEvents.billingType, "unknown"),
      gte(costEvents.occurredAt, windowStart), sql`${costEvents.occurredAt} <= ${now.toISOString()}::timestamptz`,
    )).groupBy(costEvents.agentId),
    getGovernancePolicy(db, companyId).then(({ policy }) => governanceCoverage(db, companyId, policy)),
  ]);

  const skillByRef = new Map<string, { key: string; name: string }>();
  for (const skill of skills) {
    skillByRef.set(skill.key, skill);
    if (skill.slug && !skillByRef.has(skill.slug)) skillByRef.set(skill.slug, skill);
  }
  const openByAgent = new Map(assignments.map(row => [row.agentId, row.count]));
  const runsByAgent = new Map(runs.map(row => [row.agentId, row]));
  const costByAgent = new Map(costs.map(row => [row.agentId, row]));
  const unknownByAgent = new Map(unknownBilling.map(row => [row.agentId, row.count]));

  return {
    generatedAt: now.toISOString(),
    windowStart: windowStart.toISOString(),
    agents: agentRows.map((agent): GovernanceCapability => {
      const seen = new Set<string>();
      const desired = readPaperclipSkillSyncPreference(plainRecord(agent.adapterConfig)).desiredSkillEntries
        .flatMap(entry => {
          const match = skillByRef.get(entry.key);
          const key = match?.key ?? entry.key;
          if (seen.has(key)) return [];
          seen.add(key);
          return [{ key, name: match?.name ?? null, resolved: Boolean(match) }];
        });
      const run = runsByAgent.get(agent.id);
      const cost = costByAgent.get(agent.id);
      const eventCount = cost?.eventCount ?? 0;
      const unknownBillingEventCount = unknownByAgent.get(agent.id) ?? 0;
      const pendingRunCount = run?.pending ?? 0;
      const unpricedEventCount = cost?.unpricedEventCount ?? 0;
      return {
        agentId: agent.id, name: agent.name, status: agent.status, pauseReason: agent.pauseReason ?? null,
        adapterType: agent.adapterType, model: resolveAgentConfiguredModel(agent), skills: desired,
        openAssignments: openByAgent.get(agent.id) ?? 0,
        runs: {
          windowDays: WINDOW_DAYS, sampleSize: run?.total ?? 0, succeeded: run?.succeeded ?? 0, failed: run?.failed ?? 0,
          other: (run?.total ?? 0) - (run?.succeeded ?? 0) - (run?.failed ?? 0),
        },
        cost: {
          windowDays: WINDOW_DAYS,
          costCents: eventCount > 0 ? Number(cost?.costCents ?? 0) : null,
          eventCount, unpricedEventCount, unknownBillingEventCount,
          estimatedEventCount: cost?.estimatedEventCount ?? 0, pendingRunCount,
          completeness: eventCount === 0 ? "unknown"
            : unpricedEventCount > 0 || unknownBillingEventCount > 0 || pendingRunCount > 0 ? "partial" : "complete",
        },
        timerHeartbeat: classifyTimerHeartbeat(agent),
      };
    }),
    coverage,
  };
}
