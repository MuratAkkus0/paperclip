/**
 * Permanent agent deletion request kind: agent_delete. Any agent of the company may propose it for any agent of the
 * company, itself included. It is never applied automatically: a decision is always made, by the company's decider
 * agent in the owner's name when governance requests are delegated, otherwise by the owner.
 *
 * Refused at submit and again at apply: built-in agents, the decider agent, agents the owner protected, objective
 * planners, agents waiting for hire approval, and the company's last agent that can run work.
 *
 * Apply only validates and records the decision inside the transaction. The native termination and purge need the
 * root database and are asynchronous, so they run after commit (completeGovernedAgentDeletion). A deletion that was
 * decided but not finished (a restart in between) is finished by resumeGovernedAgentDeletions at server start.
 *
 * Native Paperclip keeps the record of an agent that cost history refers to. For such an agent the outcome is final
 * at termination: it can no longer run and is hidden from the agent list, its record stays (`deletion: "record_kept"`).
 */
import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import { agents, governanceObjectives, governanceRequests, type Db } from "@paperclipai/db";
import { governanceOwnerDecisionSettings, isAgentStatusInvokable, type GovernancePolicy } from "@paperclipai/shared";
import { conflict, forbidden, HttpError, notFound } from "../../errors.js";
import { readBuiltInAgentMarker } from "../../lib/built-in-agent-metadata.js";
import { logger } from "../../middleware/logger.js";
import { logActivity, persistActivity } from "../activity-log.js";
import { createAgentLifecycle, processAgentLifecycle } from "../agent-lifecycle.js";
import { AGENT_TERMINATED_STOP_REASON } from "../governance-pause-stop.js";
import type { KindHandler, Transaction } from "./request-kinds.js";

type AgentRow = typeof agents.$inferSelect;

const deleteRevision = (agent: { lifecycleVersion: number }) => `lifecycleVersion:${agent.lifecycleVersion}`;

async function loadAgent(tx: Transaction, companyId: string, agentId: string) {
  const [agent] = await tx.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
  return agent ?? null;
}

async function assertDeletable(tx: Transaction, companyId: string, agent: AgentRow, policy: GovernancePolicy) {
  if (agent.status === "pending_approval")
    throw conflict("This agent is waiting for hire approval. Its hire is rejected natively, not deleted.", { code: "governance_delete_state" });
  if (readBuiltInAgentMarker(agent.metadata))
    throw conflict("Built-in agents cannot be deleted.", { code: "governance_delete_protected" });
  if (policy.protectedAgentIds?.includes(agent.id))
    throw conflict("The company owner protected this agent.", { code: "governance_delete_protected" });
  if (governanceOwnerDecisionSettings(policy).deciderAgentId === agent.id)
    throw conflict("This agent decides the company's governance requests. Name another decider first.", { code: "governance_delete_decider" });
  const [planner] = await tx.select({ goalId: governanceObjectives.goalId }).from(governanceObjectives)
    .where(and(eq(governanceObjectives.companyId, companyId), eq(governanceObjectives.plannerAgentId, agent.id))).limit(1);
  if (planner)
    throw conflict("This agent plans a governance objective. Choose another planner first.", { code: "governance_delete_planner" });
  const others = await tx.select({ status: agents.status }).from(agents)
    .where(and(eq(agents.companyId, companyId), ne(agents.id, agent.id)));
  if (!others.some(other => isAgentStatusInvokable(other.status)))
    throw conflict("This is the company's only agent that can run work.", { code: "governance_delete_last_agent" });
}

export const agentDeleteHandler: KindHandler<"agent_delete"> = {
  action: "agent_delete", targetType: "agent", reversible: false,
  async resolveTarget(tx, { companyId, agentId }, params, policy) {
    const target = await loadAgent(tx, companyId, params.targetAgentId as string);
    if (!target) throw notFound("Agent not found");
    if (target.lifecycleVersion !== params.expectedLifecycleVersion)
      throw conflict("The agent changed. Read it again before proposing deletion.", { currentLifecycleVersion: target.lifecycleVersion });
    await assertDeletable(tx, companyId, target, policy);
    return { type: "agent", id: target.id, issueId: null, projectId: null,
      params: { targetAgentId: target.id, expectedLifecycleVersion: target.lifecycleVersion, reason: params.reason },
      expectedRevision: deleteRevision(target), ownedByRequester: target.id === agentId };
  },
  async currentRevision(tx, companyId, targetId) {
    const agent = await loadAgent(tx, companyId, targetId);
    return agent ? deleteRevision(agent) : null;
  },
  approvalText: params => ({
    title: "Permanently delete one agent",
    summary: `Terminate agent ${params.targetAgentId} at lifecycle version ${params.expectedLifecycleVersion} and delete it for good, `
      + "with its runs, sessions, keys and instruction files. Its running work is cancelled and agents that reported to it report to nobody. "
      + "An agent with cost history is terminated for good and only its record is kept, so the company's cost history stays complete. "
      + `This cannot be undone. Reason: ${params.reason}`,
  }),
  // A decision is always made; the policy schema also refuses this kind in autoApply.
  autoApplicable: () => false,
  async apply(tx, request, by, policy) {
    if (by.type !== "user") throw forbidden("Agent deletion is applied in the owner's name.");
    const agent = await loadAgent(tx, request.companyId, request.targetId!);
    if (!agent) throw notFound("Agent not found");
    if (deleteRevision(agent) !== request.expectedRevision)
      throw conflict("The agent changed since the request was approved.", { code: "governance_stale_revision" });
    await assertDeletable(tx, request.companyId, agent, policy);
    const audit = await persistActivity(tx as unknown as Db, {
      companyId: request.companyId, actorType: "user", actorId: by.userId, action: "governance.agent_delete_decided",
      entityType: "agent", entityId: agent.id,
      details: { governanceRequestId: request.id, agentName: agent.name, reason: String(request.params.reason ?? ""),
        requestedByAgentId: request.agentId },
    });
    return {
      result: { agentId: agent.id, agentName: agent.name, deletion: "pending" },
      publications: [audit.publication],
      deleteAgent: { agentId: agent.id, requestId: request.id, userId: by.userId },
    };
  },
};

export type GovernedAgentDeletionDeps = {
  /** The heartbeat service's cancellation of an agent's queued and running work. */
  cancelInvocationsForAgents?: (agentIds: string[], reason: string) => Promise<unknown>;
};

async function recordDeletion(db: Db, requestId: string, patch: Record<string, unknown>) {
  await db.update(governanceRequests)
    .set({ applyResult: sql`coalesce(${governanceRequests.applyResult}, '{}'::jsonb) || ${JSON.stringify(patch)}::jsonb` })
    .where(eq(governanceRequests.id, requestId));
}

/**
 * Carries out a decided agent_delete with the native lifecycle: terminate, cancel the agent's work, wait for the
 * native cleanup, purge. Safe to repeat. A failure leaves the request marked pending for the next attempt.
 */
export async function completeGovernedAgentDeletion(db: Db,
  input: { companyId: string; agentId: string; requestId: string; userId: string }, deps: GovernedAgentDeletionDeps = {}) {
  const { companyId, agentId, requestId, userId } = input;
  const actor = { companyId, actorType: "user" as const, actorId: userId, entityType: "agent" as const, entityId: agentId };
  try {
    const [agent] = await db.select({ id: agents.id, name: agents.name, lifecycleState: agents.lifecycleState }).from(agents)
      .where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
    if (agent) {
      const lifecycle = createAgentLifecycle(db);
      if (!["terminated", "rejected"].includes(agent.lifecycleState)) {
        await lifecycle.terminateAgent(agentId);
        await deps.cancelInvocationsForAgents?.([agentId], AGENT_TERMINATED_STOP_REASON);
        await logActivity(db, { ...actor, action: "agent.terminated", details: { governanceRequestId: requestId } });
        await processAgentLifecycle(db, agentId);
      }
      await lifecycle.purgeAgent(agentId);
      await logActivity(db, { ...actor, action: "agent.deleted", details: { governanceRequestId: requestId, name: agent.name } });
    }
    await recordDeletion(db, requestId, { deletion: "completed", deletedAt: new Date().toISOString(), deletionError: null });
    return true;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    // Final, not a failure: the agent is terminated and native accounting keeps its record. Never retried.
    if (error instanceof HttpError && (error.details as { code?: unknown } | undefined)?.code === "agent_cost_history_retained") {
      await recordDeletion(db, requestId, { deletion: "record_kept", terminatedAt: new Date().toISOString(), deletionError: null,
        deletionNote: "Terminated for good. The agent record is kept because the company's cost history refers to it." });
      await logActivity(db, { ...actor, action: "governance.agent_delete_record_kept",
        details: { governanceRequestId: requestId, reason: "agent_cost_history_retained" } }).catch(() => {});
      return true;
    }
    logger.warn({ err: error, companyId, agentId, requestId }, "governance: agent deletion did not finish; it is retried at the next server start");
    await recordDeletion(db, requestId, { deletion: "pending", deletionError: message.slice(0, 500) }).catch(() => {});
    return false;
  }
}

/** Finishes decided agent deletions that did not complete (server start). */
export async function resumeGovernedAgentDeletions(db: Db, deps: GovernedAgentDeletionDeps = {}) {
  const pending = await db.select({ id: governanceRequests.id, companyId: governanceRequests.companyId,
    targetId: governanceRequests.targetId, appliedById: governanceRequests.appliedById }).from(governanceRequests)
    .where(and(eq(governanceRequests.action, "agent_delete"), isNotNull(governanceRequests.appliedAt),
      sql`${governanceRequests.applyResult}->>'deletion' = 'pending'`));
  for (const row of pending) {
    if (!row.targetId || !row.appliedById) continue;
    await completeGovernedAgentDeletion(db, { companyId: row.companyId, agentId: row.targetId, requestId: row.id, userId: row.appliedById }, deps);
  }
  return pending.length;
}
