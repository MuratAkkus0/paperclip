/**
 * Soft retirement request kinds (Phase 3 increment B): agent_soft_retire and
 * agent_reinstate. Both are approval-only: never auto-applicable, and the
 * policy schema refuses them in autoApply.
 *
 * Who may propose (conservative): the agent itself, or an agent above it in
 * the native reportsTo chain (the shared org-chain helper that native
 * assignability uses). Anything else is reported as not found.
 *
 * Neither kind ever changes agents.status or lifecycle state, never archives,
 * deletes or reassigns anything. Retire closes new assignments and pauses the
 * agent's active routines through native routineService.update with the base
 * revision; reinstate restores only routines that nobody changed since.
 */
import { and, eq, inArray, isNull, ne } from "drizzle-orm";
import { agents, companies, governanceAgentRetirements, governanceObjectives, governanceRequests, routines, routineTriggers, type Db } from "@paperclipai/db";
import { getAgentWorkEligibility, isAgentStatusInvokable, type GovernancePolicy } from "@paperclipai/shared";
import { conflict, forbidden, notFound } from "../../errors.js";
import { readBuiltInAgentMarker } from "../../lib/built-in-agent-metadata.js";
import { persistActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { assertAssignableAgent } from "../agent-assignability.js";
import { routineService } from "../routines.js";
import { assertOwnerCanAssignTasks, routineActor } from "./request-kind-helpers.js";
import type { ApplyActor, ApplyBy, KindHandler, StoredRequest, Transaction } from "./request-kinds.js";
import { assertGovernanceOwner } from "./policy.js";
import { invalidateGovernanceRequest } from "./request-invalidation.js";
import {
  OPEN_RETIREMENT_STATES, findOpenRetirement, matchesRequiredCoverage, reconcileRetirements, requiredCoverageStatus, retirementImpactPlan,
} from "./retirement-state.js";

type AgentRow = typeof agents.$inferSelect;

function retireRevision(agent: { lifecycleVersion: number }) {
  return `lifecycleVersion:${agent.lifecycleVersion}`;
}

async function loadAgent(tx: Transaction, companyId: string, agentId: string) {
  const [agent] = await tx.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
  return agent ?? null;
}

/** The proposer is the agent itself or a manager above it in the native reportsTo chain. */
export async function assertProposerScope(tx: Transaction, companyId: string, proposerId: string, target: AgentRow) {
  if (proposerId === target.id) return;
  const companyAgents = await tx.select({ id: agents.id, companyId: agents.companyId, name: agents.name, status: agents.status,
    reportsTo: agents.reportsTo }).from(agents).where(eq(agents.companyId, companyId));
  const chain = getAgentWorkEligibility({ agent: target, agents: companyAgents }).orgChainHealth.fullChain;
  const manages = chain.some(entry => entry.relation === "ancestor" && entry.id === proposerId
    && entry.status !== "missing" && entry.status !== "cycle");
  if (!manages) throw notFound("Agent not found");
}

/**
 * Deny-by-default protections, checked at submit and again at apply: native
 * terminated or pending-approval agents, owner-protected agents, built-in
 * agents, objective planners, an agent already retiring, the company's
 * last invokable agent that is not retiring, and an agent whose retirement would
 * leave a policy.requiredCoverage entry with no other available agent.
 */
async function assertRetirable(tx: Transaction, companyId: string, agent: AgentRow, policy: GovernancePolicy) {
  if (agent.status === "terminated" || agent.status === "pending_approval")
    throw conflict(`A ${agent.status.replaceAll("_", " ")} agent cannot be soft-retired.`, { code: "governance_retire_state" });
  if (policy.protectedAgentIds?.includes(agent.id))
    throw conflict("The company owner protected this agent from retirement.", { code: "governance_retire_protected" });
  if (readBuiltInAgentMarker(agent.metadata))
    throw conflict("Built-in agents cannot be soft-retired by governance.", { code: "governance_retire_protected" });
  const [planner] = await tx.select({ goalId: governanceObjectives.goalId }).from(governanceObjectives)
    .where(and(eq(governanceObjectives.companyId, companyId), eq(governanceObjectives.plannerAgentId, agent.id))).limit(1);
  if (planner)
    throw conflict("This agent plans a governance objective. Choose another planner first.", { code: "governance_retire_planner" });
  if (await findOpenRetirement(tx, companyId, agent.id))
    throw conflict("This agent is already retiring.", { code: "governance_retire_exists" });
  const others = await tx.select({ id: agents.id, status: agents.status }).from(agents)
    .where(and(eq(agents.companyId, companyId), ne(agents.id, agent.id)));
  const retiring = new Set((await tx.select({ agentId: governanceAgentRetirements.agentId }).from(governanceAgentRetirements)
    .where(and(eq(governanceAgentRetirements.companyId, companyId),
      inArray(governanceAgentRetirements.state, [...OPEN_RETIREMENT_STATES])))).map(row => row.agentId));
  if (!others.some(other => isAgentStatusInvokable(other.status) && !retiring.has(other.id)))
    throw conflict("This is the company's only agent that can run work.", { code: "governance_retire_last_agent" });
  // Required functional coverage (owner policy, optional): refuse when this agent matches an entry and no other
  // agent that can run work and is not retiring would still cover it.
  const entries = (policy.requiredCoverage ?? []).filter(entry => matchesRequiredCoverage(entry, agent));
  const uncovered = (await requiredCoverageStatus(tx, companyId, entries, agent.id))
    .filter(entry => entry.status === "uncovered").map(entry => entry.label);
  if (uncovered.length)
    throw conflict("Retiring this agent would leave required coverage without an available agent.", {
      code: "governance_required_coverage", labels: uncovered,
    });
}

async function routineChangeAudit(tx: Transaction, request: { companyId: string; id: string | null }, by: Extract<ApplyBy, { type: "user" }>, routine: {
  id: string; title: string; latestRevisionId: string | null; latestRevisionNumber: number;
}, changeSummary: string) {
  const txDb = tx as unknown as Db;
  const actor = { actorType: "user" as const, actorId: by.userId };
  return [
    (await persistActivity(txDb, { companyId: request.companyId, ...actor, action: "routine.updated", entityType: "routine",
      entityId: routine.id, details: { title: routine.title, governanceRequestId: request.id } })).publication,
    (await persistActivity(txDb, { companyId: request.companyId, ...actor, action: "routine.revision_created", entityType: "routine",
      entityId: routine.id, details: { revisionId: routine.latestRevisionId, revisionNumber: routine.latestRevisionNumber, changeSummary,
        triggerCount: null, governanceRequestId: request.id } })).publication,
  ];
}

export const agentSoftRetireHandler: KindHandler<"agent_soft_retire"> = {
  action: "agent_soft_retire", targetType: "agent", reversible: true,
  async resolveTarget(tx, { companyId, agentId }, params, policy) {
    const target = await loadAgent(tx, companyId, params.targetAgentId as string);
    if (!target) throw notFound("Agent not found");
    await assertProposerScope(tx, companyId, agentId, target);
    if (target.lifecycleVersion !== params.expectedLifecycleVersion)
      throw conflict("The agent changed. Read it again before proposing retirement.", { currentLifecycleVersion: target.lifecycleVersion });
    await assertRetirable(tx, companyId, target, policy);
    return { type: "agent", id: target.id, issueId: null, projectId: null,
      params: { targetAgentId: target.id, expectedLifecycleVersion: target.lifecycleVersion, reason: params.reason },
      expectedRevision: retireRevision(target), ownedByRequester: target.id === agentId };
  },
  async currentRevision(tx, companyId, targetId) {
    const agent = await loadAgent(tx, companyId, targetId);
    return agent ? retireRevision(agent) : null;
  },
  approvalText: params => ({
    title: "Soft-retire one agent",
    summary: `Close new assignments to agent ${params.targetAgentId} at lifecycle version ${params.expectedLifecycleVersion} and pause its active routines. `
      + "Its open tasks stay with it so it can finish them; nothing is reassigned, archived or deleted, and the agent's status is not changed. "
      + `Reinstate through an approved agent_reinstate request. Reason: ${params.reason}`,
  }),
  // Approval-only. The policy schema also refuses this kind in autoApply.
  autoApplicable: () => false,
  async apply(tx, request, by, policy) {
    if (by.type !== "user") throw forbidden("Soft retirement requires an owner apply.");
    const agentId = request.targetId!;
    const agent = await loadAgent(tx, request.companyId, agentId);
    if (!agent) throw notFound("Agent not found");
    if (retireRevision(agent) !== request.expectedRevision)
      throw conflict("The agent changed since the request was approved.", { code: "governance_stale_revision" });
    await assertRetirable(tx, request.companyId, agent, policy);
    const txDb = tx as unknown as Db;
    const svc = routineService(txDb);
    const actor = routineActor(by);
    const publications: ActivityPublication[] = [];
    // Pause every active routine the agent runs, in a stable order, through the
    // native update with its base revision. Never archive, delete or reassign.
    const active = await tx.select().from(routines).where(and(eq(routines.companyId, request.companyId),
      eq(routines.assigneeAgentId, agentId), eq(routines.status, "active"))).orderBy(routines.id).for("update");
    const snapshot = [];
    for (const routine of active) {
      const updated = await svc.update(routine.id, { status: "paused", baseRevisionId: routine.latestRevisionId ?? undefined }, actor);
      if (!updated) throw notFound("Routine not found");
      snapshot.push({ routineId: routine.id, priorStatus: routine.status, priorRevisionId: routine.latestRevisionId,
        pausedRevisionId: updated.latestRevisionId ?? null });
      publications.push(...await routineChangeAudit(tx, request, by, {
        id: routine.id, title: routine.title, latestRevisionId: updated.latestRevisionId ?? null,
        latestRevisionNumber: updated.latestRevisionNumber ?? 0,
      }, "Paused by governance soft retirement"));
    }
    const [retirement] = await tx.insert(governanceAgentRetirements).values({
      companyId: request.companyId, agentId, state: "retiring", requestId: request.id, appliedByUserId: by.userId,
      reason: String(request.params.reason ?? ""), routineSnapshot: snapshot,
    }).returning();
    const { result: reconciled, publications: stateChanges } = await reconcileRetirements(tx, request.companyId, [retirement]);
    publications.push(...stateChanges);
    const state = reconciled.get(retirement.id)?.state ?? "retiring";
    const impact = await retirementImpactPlan(tx, request.companyId, agentId);
    const result = {
      agentId, retirementId: retirement.id, state, agentStatus: agent.status,
      routinesPaused: snapshot.map(({ routineId, priorRevisionId, pausedRevisionId }) => ({ routineId, priorRevisionId, pausedRevisionId })),
      openIssues: impact,
    };
    publications.push((await persistActivity(txDb, {
      companyId: request.companyId, actorType: "user", actorId: by.userId, action: "governance.agent_retired",
      entityType: "agent", entityId: agentId,
      details: { governanceRequestId: request.id, retirementId: retirement.id, state, reason: retirement.reason,
        routinesPaused: snapshot.length, openIssues: impact.total, requestedByAgentId: request.agentId },
    })).publication);
    return { result, publications };
  },
};

function reinstateRevision(retirement: { id: string } | null) {
  return retirement ? `retirement:${retirement.id};open` : "retirement:none";
}

export const agentReinstateHandler: KindHandler<"agent_reinstate"> = {
  action: "agent_reinstate", targetType: "agent", reversible: false,
  async resolveTarget(tx, { companyId, agentId }, params) {
    const target = await loadAgent(tx, companyId, params.targetAgentId as string);
    if (!target) throw notFound("Agent not found");
    await assertProposerScope(tx, companyId, agentId, target);
    const open = await findOpenRetirement(tx, companyId, target.id);
    if (!open || open.id !== params.retirementId) throw notFound("Open retirement not found");
    return { type: "agent", id: target.id, issueId: null, projectId: null,
      params: { targetAgentId: target.id, retirementId: open.id }, expectedRevision: reinstateRevision(open),
      ownedByRequester: target.id === agentId };
  },
  async currentRevision(tx, companyId, targetId) {
    return reinstateRevision(await findOpenRetirement(tx, companyId, targetId));
  },
  approvalText: params => ({
    title: "Reinstate one retiring agent",
    summary: `Reopen new assignments to agent ${params.targetAgentId} by closing retirement ${params.retirementId}. `
      + "Routines it paused are resumed only if nobody changed them since; their schedules are recomputed from now. The agent's status is not changed.",
  }),
  autoApplicable: () => false,
  async apply(tx, request, by) {
    if (by.type !== "user") throw forbidden("Reinstatement requires an owner apply.");
    return reinstateRetirement(tx, {
      companyId: request.companyId, agentId: request.targetId!, retirementId: request.params.retirementId as string,
      by, governanceRequestId: request.id, requestedByAgentId: request.agentId,
    });
  },
};

/**
 * Close one open retirement and restore the routines it paused that nobody
 * changed since. Shared by the approved agent_reinstate request and the owner's
 * direct reinstatement; both run as the authenticated company owner through
 * native routine services. Never touches agents.status or lifecycle state.
 */
export async function reinstateRetirement(tx: Transaction, input: {
  companyId: string; agentId: string; retirementId: string; by: Extract<ApplyBy, { type: "user" }>;
  governanceRequestId: string | null; requestedByAgentId: string | null;
}) {
  const { companyId, agentId, retirementId, by } = input;
  const request = { companyId, id: input.governanceRequestId };
  const [retirement] = await tx.select().from(governanceAgentRetirements).where(and(
    eq(governanceAgentRetirements.companyId, companyId), eq(governanceAgentRetirements.id, retirementId),
    eq(governanceAgentRetirements.agentId, agentId))).for("update");
  if (!retirement || (retirement.state !== "retiring" && retirement.state !== "retired"))
    throw conflict("The retirement is no longer open.", { code: "governance_stale_revision" });

  // Decide which routines can be restored before writing anything.
  const restorable: Array<{ routine: typeof routines.$inferSelect; pausedRevisionId: string }> = [];
  const skipped: Array<{ routineId: string; reason: string }> = [];
  for (const entry of retirement.routineSnapshot) {
    const [routine] = await tx.select().from(routines)
      .where(and(eq(routines.companyId, companyId), eq(routines.id, entry.routineId))).for("update");
    if (!routine) skipped.push({ routineId: entry.routineId, reason: "missing" });
    else if (entry.priorStatus !== "active") skipped.push({ routineId: entry.routineId, reason: "not_active_before" });
    else if (!entry.pausedRevisionId || routine.latestRevisionId !== entry.pausedRevisionId)
      skipped.push({ routineId: entry.routineId, reason: "changed_since_retirement" });
    else if (routine.status !== "paused" || routine.assigneeAgentId !== agentId)
      skipped.push({ routineId: entry.routineId, reason: "changed_since_retirement" });
    else restorable.push({ routine, pausedRevisionId: entry.pausedRevisionId });
  }
  // Reopen assignments first, so native activation's assignability check sees no open retirement.
  const now = new Date();
  await tx.update(governanceAgentRetirements).set({
    state: "reinstated", reinstatedAt: now, reinstatedByUserId: by.userId, reinstateRequestId: input.governanceRequestId,
  }).where(eq(governanceAgentRetirements.id, retirement.id));

  const txDb = tx as unknown as Db;
  const publications: ActivityPublication[] = [];
  const restored: Array<{ routineId: string; preRevisionId: string; postRevisionId: string | null; triggersRecomputed: number }> = [];
  if (restorable.length) {
    // Same authority as the native routine activation route.
    await assertOwnerCanAssignTasks(tx, companyId, by);
    let assignable = true;
    try {
      await assertAssignableAgent(txDb, companyId, agentId, { kind: "routine" });
    } catch {
      assignable = false;
    }
    const svc = routineService(txDb);
    const actor = routineActor(by);
    for (const { routine, pausedRevisionId } of restorable) {
      if (!assignable) {
        skipped.push({ routineId: routine.id, reason: "agent_not_assignable" });
        continue;
      }
      // Safe activation order (Phase 3A): resume first, then recompute every
      // enabled schedule from now, so a stale nextRunAt cannot fire.
      await svc.update(routine.id, { status: "active", baseRevisionId: pausedRevisionId }, actor);
      const enabled = await tx.select({ id: routineTriggers.id, cronExpression: routineTriggers.cronExpression })
        .from(routineTriggers).where(and(eq(routineTriggers.routineId, routine.id), eq(routineTriggers.kind, "schedule"),
          eq(routineTriggers.enabled, true), eq(routineTriggers.archived, false)));
      let triggersRecomputed = 0;
      for (const trigger of enabled) {
        if (!trigger.cronExpression) continue;
        await svc.updateTrigger(trigger.id, { cronExpression: trigger.cronExpression }, actor);
        triggersRecomputed += 1;
      }
      const [after] = await tx.select().from(routines).where(eq(routines.id, routine.id));
      restored.push({ routineId: routine.id, preRevisionId: pausedRevisionId, postRevisionId: after?.latestRevisionId ?? null,
        triggersRecomputed });
      publications.push(...await routineChangeAudit(tx, request, by, {
        id: routine.id, title: routine.title, latestRevisionId: after?.latestRevisionId ?? null,
        latestRevisionNumber: after?.latestRevisionNumber ?? 0,
      }, "Resumed by governance reinstatement"));
    }
  }
  const result = { agentId, retirementId, routinesRestored: restored, routinesSkipped: skipped };
  publications.push((await persistActivity(txDb, {
    companyId, actorType: "user", actorId: by.userId, action: "governance.agent_reinstated",
    entityType: "agent", entityId: agentId,
    details: { governanceRequestId: input.governanceRequestId, retirementId, routinesRestored: restored.length,
      routinesSkipped: skipped.length, requestedByAgentId: input.requestedByAgentId,
      source: input.governanceRequestId ? "governance_request" : "owner_direct" },
  })).publication);
  return { result, publications };
}

/**
 * Owner-only direct reinstatement: the company owner closes an open
 * retirement without an agent proposal, so a drained top-level agent can
 * always be reversed. Allowed in every governance mode (closing a retirement
 * only removes a restriction). Pending agent_reinstate requests for the same
 * retirement are closed as stale and their native approval cards withdrawn.
 */
export async function ownerReinstateRetirement(db: Db, input: {
  companyId: string; userId: string; retirementId: string; actor: ApplyActor;
}) {
  const outcome = await db.transaction(async tx => {
    await assertGovernanceOwner(tx, input.companyId, input.userId, true);
    const [company] = await tx.select({ id: companies.id }).from(companies)
      .where(eq(companies.id, input.companyId)).for("no key update");
    if (!company) throw notFound("Company not found");
    const [retirement] = await tx.select({ agentId: governanceAgentRetirements.agentId }).from(governanceAgentRetirements)
      .where(and(eq(governanceAgentRetirements.companyId, input.companyId), eq(governanceAgentRetirements.id, input.retirementId)));
    if (!retirement) throw notFound("Retirement not found");
    const applied = await reinstateRetirement(tx, {
      companyId: input.companyId, agentId: retirement.agentId, retirementId: input.retirementId,
      by: { type: "user", userId: input.userId, actor: input.actor }, governanceRequestId: null, requestedByAgentId: null,
    });
    const pending = await tx.select({ id: governanceRequests.id, companyId: governanceRequests.companyId,
      approvalId: governanceRequests.approvalId, params: governanceRequests.params })
      .from(governanceRequests).where(and(eq(governanceRequests.companyId, input.companyId),
        eq(governanceRequests.action, "agent_reinstate"), eq(governanceRequests.targetId, retirement.agentId),
        isNull(governanceRequests.appliedAt), isNull(governanceRequests.invalidatedAt))).for("update");
    for (const row of pending)
      if (row.params.retirementId === input.retirementId) await invalidateGovernanceRequest(tx, row, "stale_revision");
    return applied;
  });
  for (const publication of outcome.publications) publishActivity(publication);
  return outcome.result;
}
