import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { agents, governanceAgentRetirements, governancePolicyRevisions } from "@paperclipai/db";
import {
  getAgentWorkEligibility,
  type AgentEligibilityAgent,
  type AgentOrgChainHealth,
} from "@paperclipai/shared";
import { conflict, notFound, unprocessable } from "../errors.js";

type AgentAssignmentKind = "work" | "routine";

type AssignabilityAgent = AgentEligibilityAgent;

type AgentAssignmentConflictReason =
  | "pending_approval"
  | "assignee_terminated"
  | "assignee_unknown_status"
  | "ancestor_terminated"
  | "ancestor_missing"
  | "ancestor_cross_company"
  | "ancestor_cycle"
  | "ancestor_depth_exceeded"
  | "assignments_closed";

function assignmentMessage(kind: AgentAssignmentKind, reason: AgentAssignmentConflictReason) {
  if (reason === "assignments_closed") {
    return kind === "routine"
      ? "Cannot assign routines to an agent that is retiring: the company owner closed its new assignments"
      : "Cannot assign new work to an agent that is retiring: the company owner closed its new assignments";
  }
  if (reason === "pending_approval") {
    return kind === "routine"
      ? "Cannot assign routines to pending approval agents"
      : "Cannot assign work to pending approval agents";
  }
  if (reason === "assignee_terminated") {
    return kind === "routine"
      ? "Cannot assign routines to terminated agents"
      : "Cannot assign work to terminated agents";
  }
  if (reason === "assignee_unknown_status") {
    return kind === "routine"
      ? "Cannot assign routines to agents with an unsupported lifecycle status"
      : "Cannot assign work to agents with an unsupported lifecycle status";
  }
  return kind === "routine"
    ? "Cannot assign routines to agents with an invalid org chain"
    : "Cannot assign work to agents with an invalid org chain";
}

function conflictDetails(input: {
  companyId: string;
  assigneeAgentId: string;
  reason: AgentAssignmentConflictReason;
  chain: AssignabilityAgent[];
  invalidAncestorAgentId?: string | null;
  missingAncestorAgentId?: string | null;
}) {
  return {
    code: "agent_not_assignable",
    reason: input.reason,
    companyId: input.companyId,
    assigneeAgentId: input.assigneeAgentId,
    invalidAncestorAgentId: input.invalidAncestorAgentId ?? null,
    missingAncestorAgentId: input.missingAncestorAgentId ?? null,
    ancestorChain: input.chain.map((agent) => ({
      id: agent.id,
      companyId: agent.companyId,
      status: agent.status,
      reportsTo: agent.reportsTo,
    })),
  };
}

async function getAgent(db: Db, agentId: string): Promise<AssignabilityAgent | null> {
  return db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      status: agents.status,
      reportsTo: agents.reportsTo,
    })
    .from(agents)
    .where(eq(agents.id, agentId))
    .then((rows) => rows[0] ?? null);
}

async function listCompanyAgents(db: Db, companyId: string): Promise<AssignabilityAgent[]> {
  return db
    .select({
      id: agents.id,
      companyId: agents.companyId,
      name: agents.name,
      status: agents.status,
      reportsTo: agents.reportsTo,
    })
    .from(agents)
    .where(eq(agents.companyId, companyId));
}

function assignmentReasonFromHealth(health: AgentOrgChainHealth): AgentAssignmentConflictReason {
  if (health.reason === "terminated_ancestor") return "ancestor_terminated";
  if (health.reason === "missing_manager") return "ancestor_missing";
  if (health.reason === "cycle") return "ancestor_cycle";
  return "ancestor_missing";
}

/**
 * Fork governance (soft retirement): true when the company owner closed new
 * assignments to this agent and governance is not disabled. One indexed
 * lookup on the open-retirement partial unique index; the policy subquery runs
 * only when a row exists. Disabled governance leaves native behaviour unchanged.
 */
export async function agentAssignmentsClosed(db: Pick<Db, "select">, companyId: string, agentId: string) {
  const latestMode = db.select({ mode: sql<string>`${governancePolicyRevisions.policy}->>'mode'` })
    .from(governancePolicyRevisions)
    .where(eq(governancePolicyRevisions.companyId, companyId))
    .orderBy(desc(governancePolicyRevisions.revision))
    .limit(1);
  const [row] = await db
    .select({ id: governanceAgentRetirements.id })
    .from(governanceAgentRetirements)
    .where(and(
      eq(governanceAgentRetirements.companyId, companyId),
      eq(governanceAgentRetirements.agentId, agentId),
      inArray(governanceAgentRetirements.state, ["retiring", "retired"]),
      sql`coalesce((${latestMode}), 'disabled') <> 'disabled'`,
    ))
    .limit(1);
  return Boolean(row);
}

/**
 * Refuse a NEW assignment to a retiring agent. Work the agent already holds
 * (agentId === currentAssigneeAgentId) stays allowed so it can drain.
 */
export async function assertAgentAcceptsNewAssignment(
  db: Pick<Db, "select">,
  companyId: string,
  agentId: string,
  options: { kind?: AgentAssignmentKind; currentAssigneeAgentId?: string | null } = {},
) {
  if (options.currentAssigneeAgentId && options.currentAssigneeAgentId === agentId) return;
  if (!(await agentAssignmentsClosed(db, companyId, agentId))) return;
  const kind = options.kind ?? "work";
  throw conflict(assignmentMessage(kind, "assignments_closed"),
    conflictDetails({ companyId, assigneeAgentId: agentId, reason: "assignments_closed", chain: [] }));
}

function executionPolicyAgentParticipantIds(policy: unknown): Set<string> {
  const ids = new Set<string>();
  const stages = (policy as { stages?: unknown } | null | undefined)?.stages;
  if (!Array.isArray(stages)) return ids;
  for (const stage of stages) {
    const participants = (stage as { participants?: unknown } | null | undefined)?.participants;
    if (!Array.isArray(participants)) continue;
    for (const participant of participants) {
      const entry = participant as { type?: unknown; agentId?: unknown } | null | undefined;
      if (entry?.type === "agent" && typeof entry.agentId === "string" && entry.agentId) ids.add(entry.agentId);
    }
  }
  return ids;
}

/**
 * Fork governance (soft retirement): naming an agent as an execution-policy
 * stage participant is new work for that agent. Refuse each agent participant
 * that the next policy adds compared with the previous one when that agent's
 * assignments are closed. Participants already in the policy stay (admitted
 * before the retirement), so a later stage handoff to them is continuation.
 * Disabled governance leaves native behaviour unchanged.
 */
export async function assertExecutionPolicyParticipantsAcceptAssignment(
  db: Pick<Db, "select">,
  companyId: string,
  previousPolicy: unknown,
  nextPolicy: unknown,
) {
  const previous = executionPolicyAgentParticipantIds(previousPolicy);
  for (const agentId of executionPolicyAgentParticipantIds(nextPolicy)) {
    if (previous.has(agentId)) continue;
    await assertAgentAcceptsNewAssignment(db, companyId, agentId);
  }
}

export async function assertAssignableAgent(
  db: Db,
  companyId: string,
  agentId: string | null | undefined,
  options: {
    kind?: AgentAssignmentKind;
    /**
     * The agent that already holds the work being re-checked. When it equals
     * agentId the soft-retirement check is skipped so held work can drain.
     */
    currentAssigneeAgentId?: string | null;
    /**
     * Server-internal continuation of existing work (an execution-policy stage
     * handoff or return, or a confirmation return to the task creator). Skips
     * ONLY the soft-retirement check; every native assignability rule still
     * runs. Never derived from request input.
     */
    retirementContinuation?: boolean;
  } = {},
) {
  if (!agentId) return;
  const kind = options.kind ?? "work";
  const assignee = await getAgent(db, agentId);
  if (!assignee) throw notFound("Assignee agent not found");
  if (assignee.companyId !== companyId) {
    throw unprocessable("Assignee must belong to same company");
  }

  const companyAgents = await listCompanyAgents(db, companyId);
  const eligibility = getAgentWorkEligibility({ agent: assignee, agents: companyAgents });
  const chain = eligibility.orgChainHealth.fullChain.map((entry) => ({
    id: entry.id,
    companyId: entry.companyId,
    name: entry.name,
    status: entry.status,
    reportsTo: entry.reportsTo,
  }));

  if (eligibility.assignable) {
    if (options.retirementContinuation) return;
    await assertAgentAcceptsNewAssignment(db, companyId, agentId, {
      kind,
      currentAssigneeAgentId: options.currentAssigneeAgentId,
    });
    return;
  }

  if (eligibility.assignabilityReason === "pending_approval") {
    throw conflict(assignmentMessage(kind, "pending_approval"), conflictDetails({
      companyId,
      assigneeAgentId: agentId,
      reason: "pending_approval",
      chain,
    }));
  }
  if (eligibility.assignabilityReason === "terminated") {
    throw conflict(assignmentMessage(kind, "assignee_terminated"), conflictDetails({
      companyId,
      assigneeAgentId: agentId,
      reason: "assignee_terminated",
      chain,
    }));
  }
  if (eligibility.assignabilityReason === "unknown_status") {
    throw conflict(assignmentMessage(kind, "assignee_unknown_status"), conflictDetails({
      companyId,
      assigneeAgentId: agentId,
      reason: "assignee_unknown_status",
      chain,
    }));
  }

  const reason = assignmentReasonFromHealth(eligibility.orgChainHealth);
  const firstInvalidAncestor = eligibility.orgChainHealth.firstInvalidAncestor;
  throw conflict(assignmentMessage(kind, reason), conflictDetails({
    companyId,
    assigneeAgentId: agentId,
    reason,
    chain,
    invalidAncestorAgentId:
      firstInvalidAncestor && firstInvalidAncestor.status !== "missing"
        ? firstInvalidAncestor.id
        : null,
    missingAncestorAgentId:
      firstInvalidAncestor?.status === "missing"
        ? firstInvalidAncestor.id
        : null,
  }));
}
