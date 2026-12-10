/**
 * Per-kind registry for governance requests (Phase 3 increment A).
 *
 * Every kind resolves its target inside the caller's company and checks the
 * requesting agent's visibility, reports the native revision that apply must
 * still observe, builds a deterministic approval text from the bound
 * parameters only, and applies through the native service with the applying
 * actor. Apply re-runs the route-level checks the native services skip.
 *
 * Visibility rules (conservative, documented in doc/governance/README.md):
 * - Routine kinds: only routines assigned to the requesting agent. Native
 *   tasks:assign authority or acting for a responsible person is NOT enough.
 * - issue_transfer: only tasks the requesting agent is assigned to or created,
 *   and that native read authorization lets it read.
 * - agent_soft_retire / agent_reinstate: only the requesting agent itself or an
 *   agent below it in the native reportsTo chain (see retirement-kinds.ts).
 * - agent_set_model / agent_set_skills: only the target agent itself or the agent
 *   it reports to directly (see agent-change-kinds.ts).
 * - agent_delete: any agent, for any agent of the company; always decided, never automatic (see delete-kinds.ts).
 * - worker_hire: any agent, for a new worker reporting to itself or an agent above
 *   it in its reportsTo chain, within the owner's hire caps (see hire-kinds.ts).
 * - lesson_promote: any agent that itself passes the lesson's verification
 *   (reads every evidence task and has an independent signal); the target
 *   skill is fixed (see lesson-kinds.ts).
 */
import { and, eq, inArray, or, sql } from "drizzle-orm";
import {
  agents, caseHandoffs, cases, chatConversations, heartbeatRuns, issues, routines, routineTriggers, type Db,
} from "@paperclipai/db";
import {
  GOVERNANCE_DEFAULT_MIN_SCHEDULE_INTERVAL_MINUTES, isAgentStatusInvokable,
  type GovernancePolicy, type GovernanceRequestAction, type GovernanceRequestInput,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../../errors.js";
import { persistActivity, type ActivityPublication } from "../activity-log.js";
import { assertAssignableAgent } from "../agent-assignability.js";
import { authorizationDeniedDetails, authorizationService } from "../authorization.js";
import { validateCron } from "../cron.js";
import { issueService } from "../issues.js";
import { nextCronTickInTimeZone, routineService } from "../routines.js";
import { assertOwnerCanAssignTasks, auditActor, routineActor } from "./request-kind-helpers.js";
import { agentReinstateHandler, agentSoftRetireHandler } from "./retirement-kinds.js";
import { experimentKeepHandler, experimentRollbackHandler, experimentStartHandler } from "./experiment-kinds.js";
import { lessonPromoteHandler } from "./lesson-kinds.js";
import { agentSetModelHandler, agentSetSkillsHandler } from "./agent-change-kinds.js";
import { workerHireHandler } from "./hire-kinds.js";
import { agentDeleteHandler } from "./delete-kinds.js";
import type { KindPrepared } from "./prepared.js";

export type { KindPrepared } from "./prepared.js";

export type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
export type ReadActor = Parameters<ReturnType<typeof authorizationService>["decideReads"]>[0];
export type ApplyActor = ReadActor & { source?: string; isInstanceAdmin?: boolean };

export type TargetType = "recovery_incident" | "routine" | "issue" | "agent" | "experiment" | "lesson";

export interface ResolvedTarget {
  type: TargetType;
  id: string;
  issueId: string | null;
  projectId: string | null;
  /** Exact bound parameters (agent input without the action and idempotency key). */
  params: Record<string, unknown>;
  expectedRevision: string;
  /** Routine kinds: the routine is assigned to the requesting agent. */
  ownedByRequester: boolean;
}

export interface StoredRequest {
  id: string;
  companyId: string;
  agentId: string;
  action: GovernanceRequestAction;
  targetId: string | null;
  params: Record<string, unknown>;
  expectedRevision: string | null;
  policyRevision: number;
}

export type ApplyBy =
  /**
   * `automatic`: no person clicked apply. The owner pre-authorized the kind in the policy, and the request is applied
   * as that owner (the one who authorized the policy revision, verified as an active owner), so every native
   * permission check still runs for a real user.
   */
  | { type: "user"; userId: string; actor: ApplyActor; automatic?: true }
  | { type: "system"; accountableUserId: string };

export interface ApplyOutcome {
  result: Record<string, unknown>;
  publications: ActivityPublication[];
  /** Post-commit native assignment wake. */
  wake?: { id: string; assigneeAgentId: string; status: string };
  /** Post-commit native lifecycle scheduling after a configuration update of this agent. */
  lifecycleAgentId?: string;
  /** Post-commit native approval of the hire card an automatic worker_hire created, decided as the accountable owner. */
  approveHire?: { approvalId: string; userId: string };
  /** Post-commit native termination and purge of the agent an applied agent_delete names (see delete-kinds.ts). */
  deleteAgent?: { agentId: string; requestId: string; userId: string };
}

export interface KindHandler<A extends GovernanceRequestAction = GovernanceRequestAction> {
  targetType: TargetType;
  /** Optional native reads done before the transaction (see KindPrepared); passed to resolveTarget as ctx.prepared. */
  prepare?(db: Db, ctx: { companyId: string; agentId: string }, params: Record<string, unknown>): Promise<KindPrepared>;
  /** Resolve the target in company scope and check the requesting agent may propose this. */
  resolveTarget(tx: Transaction, ctx: { companyId: string; agentId: string; actor: ReadActor; prepared?: KindPrepared },
    params: Record<string, unknown>, policy: GovernancePolicy): Promise<ResolvedTarget>;
  /** The native revision marker apply compares with the expected one. */
  currentRevision(tx: Transaction, companyId: string, targetId: string): Promise<string | null>;
  /** Deterministic approval text from bound parameters only (never from mutable names). */
  approvalText(params: Record<string, unknown>): { title: string; summary: string };
  /**
   * `context.db` is the root database (not the transaction), for native services that prepare
   * content on a separate connection inside a transaction (lesson_promote: skill packages).
   */
  apply(tx: Transaction, request: StoredRequest, by: ApplyBy, policy: GovernancePolicy, context?: { db?: Db }): Promise<ApplyOutcome>;
  /** Optional kind-owned record written in the same transaction as a new request row. */
  afterSubmit?(tx: Transaction, request: StoredRequest, target: ResolvedTarget): Promise<void>;
  reversible: boolean;
  /** True when apply needs the record afterSubmit writes (experiment_start), so an automatic apply writes it first. */
  recordBeforeApply?: boolean;
  autoApplicable(target: ResolvedTarget): boolean;
  readonly action: A;
}

const ACTIVE_RUN_STATUSES = ["queued", "running", "scheduled_retry"];
const PENDING_CASE_HANDOFF_STATES = ["awaiting_release", "pending_dispatch", "awaiting_completion"] as const;
const TRANSFERABLE_STATUSES = ["todo", "backlog", "blocked"];

/**
 * Native issue route check `assertCanAssignTasks` for a reassignment, re-run
 * because `issueService.update` skips it. It is issue-scoped, so target-agent,
 * project and issue authorization policies (protected or private agents) apply.
 */
async function assertOwnerCanAssignIssue(tx: Transaction, by: Extract<ApplyBy, { type: "user" }>,
  issue: typeof issues.$inferSelect, toAgentId: string) {
  const scope = { issueId: issue.id, projectId: issue.projectId ?? null, parentIssueId: issue.parentId ?? null,
    assigneeAgentId: toAgentId, assigneeUserId: null };
  const decision = await authorizationService(tx as unknown as Db).decide({
    actor: by.actor as Parameters<ReturnType<typeof authorizationService>["decide"]>[0]["actor"],
    action: "tasks:assign", resource: { type: "issue", companyId: issue.companyId, ...scope }, scope,
  });
  if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
}

async function lockRoutine(tx: Transaction, companyId: string, routineId: string) {
  const [routine] = await tx.select().from(routines)
    .where(and(eq(routines.companyId, companyId), eq(routines.id, routineId))).for("update");
  if (!routine) throw notFound("Routine not found");
  return routine;
}

function assertTimeZone(timeZone: string) {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone });
  } catch {
    throw unprocessable(`Invalid timezone: ${timeZone}`);
  }
}

/** Smallest gap between consecutive runs over the next eight days. */
export function minimumCronIntervalMs(cronExpression: string, timeZone: string, from = new Date()) {
  const horizon = from.getTime() + 8 * 86_400_000;
  let previous = nextCronTickInTimeZone(cronExpression, timeZone, from);
  let minimum = Number.POSITIVE_INFINITY;
  for (let i = 0; previous && i < 3000 && previous.getTime() < horizon; i += 1) {
    const next = nextCronTickInTimeZone(cronExpression, timeZone, previous);
    if (!next) break;
    minimum = Math.min(minimum, next.getTime() - previous.getTime());
    previous = next;
  }
  return minimum;
}

function assertScheduleAllowed(cronExpression: string, timeZone: string, policy: GovernancePolicy) {
  const cronError = validateCron(cronExpression);
  if (cronError) throw unprocessable(cronError);
  assertTimeZone(timeZone);
  const floorMinutes = policy.routines?.minScheduleIntervalMinutes ?? GOVERNANCE_DEFAULT_MIN_SCHEDULE_INTERVAL_MINUTES;
  if (minimumCronIntervalMs(cronExpression, timeZone) < floorMinutes * 60_000)
    throw unprocessable(`Governed schedules may run at most once every ${floorMinutes} minutes.`, {
      code: "governance_schedule_floor", minScheduleIntervalMinutes: floorMinutes,
    });
}

async function resolveOwnRoutine(tx: Transaction, companyId: string, agentId: string, routineId: string, expectedRevisionId: string) {
  const [routine] = await tx.select().from(routines).where(and(eq(routines.companyId, companyId), eq(routines.id, routineId)));
  // Deny by default: a routine the agent does not run is reported as missing.
  if (!routine || routine.assigneeAgentId !== agentId) throw notFound("Routine not found");
  if (!routine.latestRevisionId) throw conflict("Routine has no native revision to bind to.");
  if (routine.latestRevisionId !== expectedRevisionId)
    throw conflict("Routine was updated by someone else", { currentRevisionId: routine.latestRevisionId });
  return routine;
}

async function routineRevision(tx: Transaction, companyId: string, routineId: string) {
  const [routine] = await tx.select({ id: routines.latestRevisionId }).from(routines)
    .where(and(eq(routines.companyId, companyId), eq(routines.id, routineId)));
  return routine?.id ?? null;
}

async function routineAudit(tx: Transaction, request: StoredRequest, by: ApplyBy, before: { latestRevisionId: string | null; title: string },
  after: { latestRevisionId: string | null; latestRevisionNumber: number } | null, changeSummary: string) {
  const txDb = tx as unknown as Db;
  const actor = auditActor(by);
  const publications: ActivityPublication[] = [];
  const details = { title: before.title, governanceRequestId: request.id,
    ...(by.type === "system" ? { accountableUserId: by.accountableUserId, policyRevision: request.policyRevision } : {}) };
  publications.push((await persistActivity(txDb, {
    companyId: request.companyId, ...actor, action: "routine.updated", entityType: "routine", entityId: request.targetId!, details,
  })).publication);
  if (after?.latestRevisionId && after.latestRevisionId !== before.latestRevisionId) {
    publications.push((await persistActivity(txDb, {
      companyId: request.companyId, ...actor, action: "routine.revision_created", entityType: "routine", entityId: request.targetId!,
      details: { revisionId: after.latestRevisionId, revisionNumber: after.latestRevisionNumber, changeSummary, triggerCount: null,
        governanceRequestId: request.id },
    })).publication);
  }
  return publications;
}

function routineStatusHandler(action: "routine_pause" | "routine_resume"): KindHandler {
  const pausing = action === "routine_pause";
  return {
    action, targetType: "routine", reversible: true,
    async resolveTarget(tx, { companyId, agentId }, params) {
      const routineId = params.routineId as string;
      const expectedRevisionId = params.expectedRevisionId as string;
      const routine = await resolveOwnRoutine(tx, companyId, agentId, routineId, expectedRevisionId);
      if (routine.status !== (pausing ? "active" : "paused"))
        throw conflict(pausing ? "Only an active routine can be paused." : "Only a paused routine can be resumed.");
      return { type: "routine", id: routineId, issueId: null, projectId: routine.projectId,
        params: { routineId, expectedRevisionId }, expectedRevision: expectedRevisionId, ownedByRequester: true };
    },
    currentRevision: (tx, companyId, targetId) => routineRevision(tx, companyId, targetId),
    approvalText: params => pausing
      ? { title: "Pause one routine", summary: `Pause routine ${params.routineId} at revision ${params.expectedRevisionId}. Native restore of that revision undoes it.` }
      : { title: "Resume one routine", summary: `Resume routine ${params.routineId} at revision ${params.expectedRevisionId} and recompute its schedule from now. Native restore of that revision undoes it.` },
    autoApplicable: target => target.ownedByRequester,
    async apply(tx, request, by) {
      const routineId = request.targetId!;
      const locked = await lockRoutine(tx, request.companyId, routineId);
      if (locked.latestRevisionId !== request.expectedRevision)
        throw conflict("Routine was updated by someone else", { currentRevisionId: locked.latestRevisionId });
      if (locked.assigneeAgentId !== request.agentId) throw conflict("The routine is no longer run by the requesting agent.");
      if (locked.status !== (pausing ? "active" : "paused"))
        throw conflict(pausing ? "Only an active routine can be paused." : "Only a paused routine can be resumed.");
      // Resume needs the same native authority as the PATCH route's activation.
      if (!pausing) await assertOwnerCanAssignTasks(tx, request.companyId, by);
      const txDb = tx as unknown as Db;
      const svc = routineService(txDb);
      const actor = routineActor(by);
      let updated = await svc.update(routineId, { status: pausing ? "paused" : "active", baseRevisionId: locked.latestRevisionId! }, actor);
      if (!updated) throw notFound("Routine not found");
      let triggersRecomputed = 0;
      if (!pausing) {
        // Safe activation order: the routine is active first, then every enabled
        // schedule recomputes nextRunAt from now in the same transaction, so a
        // stale nextRunAt can never fire on resume.
        const enabled = await tx.select({ id: routineTriggers.id, cronExpression: routineTriggers.cronExpression })
          .from(routineTriggers).where(and(eq(routineTriggers.routineId, routineId), eq(routineTriggers.kind, "schedule"),
            eq(routineTriggers.enabled, true), eq(routineTriggers.archived, false)));
        for (const trigger of enabled) {
          if (!trigger.cronExpression) continue;
          await svc.updateTrigger(trigger.id, { cronExpression: trigger.cronExpression }, actor);
          triggersRecomputed += 1;
        }
        const [refreshed] = await tx.select().from(routines).where(eq(routines.id, routineId));
        updated = { ...updated, ...refreshed };
      }
      const publications = await routineAudit(tx, request, by, locked, updated, pausing ? "Paused by governance" : "Resumed by governance");
      return {
        result: { routineId, status: updated.status, preRevisionId: locked.latestRevisionId, postRevisionId: updated.latestRevisionId,
          triggersRecomputed },
        publications,
      };
    },
  };
}

const routineScheduleHandler: KindHandler<"routine_set_schedule"> = {
  action: "routine_set_schedule", targetType: "routine", reversible: true,
  async resolveTarget(tx, { companyId, agentId }, params, policy) {
    const routineId = params.routineId as string;
    const expectedRevisionId = params.expectedRevisionId as string;
    const routine = await resolveOwnRoutine(tx, companyId, agentId, routineId, expectedRevisionId);
    if (routine.status === "archived") throw conflict("Archived routines cannot be changed.");
    const [trigger] = await tx.select().from(routineTriggers)
      .where(and(eq(routineTriggers.id, params.triggerId as string), eq(routineTriggers.routineId, routineId)));
    if (!trigger || trigger.kind !== "schedule" || trigger.archived) throw notFound("Routine schedule trigger not found");
    const timezone = (params.timezone as string | undefined) ?? trigger.timezone;
    if (!timezone) throw unprocessable("Scheduled triggers require timezone");
    assertScheduleAllowed(params.cronExpression as string, timezone, policy);
    return { type: "routine", id: routineId, issueId: null, projectId: routine.projectId,
      params: { routineId, triggerId: trigger.id, cronExpression: params.cronExpression, timezone, expectedRevisionId },
      expectedRevision: expectedRevisionId, ownedByRequester: true };
  },
  currentRevision: (tx, companyId, targetId) => routineRevision(tx, companyId, targetId),
  approvalText: params => ({
    title: "Change one routine schedule",
    summary: `Set schedule trigger ${params.triggerId} of routine ${params.routineId} to "${params.cronExpression}" in ${params.timezone}, `
      + `keeping its enabled state, at revision ${params.expectedRevisionId}. Native restore of that revision undoes it.`,
  }),
  autoApplicable: () => true,
  async apply(tx, request, by, policy) {
    const routineId = request.targetId!;
    const params = request.params;
    const locked = await lockRoutine(tx, request.companyId, routineId);
    if (locked.latestRevisionId !== request.expectedRevision)
      throw conflict("Routine was updated by someone else", { currentRevisionId: locked.latestRevisionId });
    if (locked.assigneeAgentId !== request.agentId) throw conflict("The routine is no longer run by the requesting agent.");
    if (locked.status === "archived") throw conflict("Archived routines cannot be changed.");
    await assertOwnerCanAssignTasks(tx, request.companyId, by);
    const [trigger] = await tx.select().from(routineTriggers)
      .where(and(eq(routineTriggers.id, params.triggerId as string), eq(routineTriggers.routineId, routineId)));
    if (!trigger || trigger.kind !== "schedule" || trigger.archived) throw notFound("Routine schedule trigger not found");
    // Re-check cron, zone and the current policy floor at apply.
    assertScheduleAllowed(params.cronExpression as string, params.timezone as string, policy);
    const svc = routineService(tx as unknown as Db);
    // updateTrigger keeps the trigger's enabled state and recomputes nextRunAt;
    // update({ schedule }) would force-enable a schedule, so it is not used.
    const updated = await svc.updateTrigger(trigger.id, {
      cronExpression: params.cronExpression as string, timezone: params.timezone as string,
    }, routineActor(by));
    if (!updated) throw notFound("Routine schedule trigger not found");
    const [after] = await tx.select().from(routines).where(eq(routines.id, routineId));
    const publications = await routineAudit(tx, request, by, locked, after ?? null, updated.revision.changeSummary ?? "Updated schedule");
    return {
      result: { routineId, triggerId: trigger.id, enabled: updated.trigger.enabled, cronExpression: updated.trigger.cronExpression,
        timezone: updated.trigger.timezone, preRevisionId: locked.latestRevisionId, postRevisionId: after?.latestRevisionId ?? null },
      publications,
    };
  },
};

function transferRevision(issue: { statusVersion: number; assigneeAgentId: string | null }) {
  return `statusVersion:${issue.statusVersion};assignee:${issue.assigneeAgentId ?? "none"}`;
}

/** Deny-by-default transfer preconditions, checked at submit and again under the row lock at apply. */
async function assertTransferable(tx: Transaction, companyId: string, issue: typeof issues.$inferSelect, toAgentId: string) {
  if (issue.workMode !== "standard" || issue.conversationAgentId)
    throw conflict("Conversation tasks cannot be transferred by governance.", { code: "governance_transfer_conversation" });
  const [chat] = await tx.select({ id: chatConversations.id }).from(chatConversations)
    .where(and(eq(chatConversations.companyId, companyId), eq(chatConversations.issueId, issue.id))).limit(1);
  if (chat) throw conflict("Conversation tasks cannot be transferred by governance.", { code: "governance_transfer_conversation" });
  if (issue.assigneeUserId || !issue.assigneeAgentId)
    throw conflict("Only a task assigned to an agent can be transferred.", { code: "governance_transfer_state" });
  if (issue.assigneeAgentId === toAgentId) throw conflict("The task is already assigned to that agent.", { code: "governance_transfer_state" });
  const executionStatus = (issue.executionState as Record<string, unknown> | null)?.status;
  if (executionStatus === "pending") throw conflict("A review or approval stage is pending on this task.", { code: "governance_transfer_state" });
  if (!TRANSFERABLE_STATUSES.includes(issue.status) && issue.status !== "in_progress")
    throw conflict(`A ${issue.status} task cannot be transferred.`, { code: "governance_transfer_state" });
  // Governance never cancels runs: any execution lock or live run refuses the transfer.
  const [run] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.status, ACTIVE_RUN_STATUSES),
    or(eq(heartbeatRuns.issueId, issue.id), eq(heartbeatRuns.nativeIssueId, issue.id),
      sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issue.id}::text`),
  )).limit(1);
  if (issue.executionRunId || issue.checkoutRunId || run)
    throw conflict("The task has an active run. Stop it natively before transferring.", { code: "governance_transfer_active_run" });
  const [handoff] = await tx.select({ id: caseHandoffs.id }).from(caseHandoffs).where(and(
    eq(caseHandoffs.companyId, companyId), eq(caseHandoffs.issueId, issue.id), inArray(caseHandoffs.state, PENDING_CASE_HANDOFF_STATES),
  )).limit(1);
  const [caseRow] = await tx.select({ id: cases.id }).from(cases)
    .where(and(eq(cases.companyId, companyId), eq(cases.workIssueId, issue.id))).limit(1);
  if (handoff || caseRow)
    throw conflict("Case work moves through the native case handoff.", { code: "governance_transfer_case" });
  await assertAssignableAgent(tx as unknown as Db, companyId, toAgentId, { kind: "work" });
  const [target] = await tx.select({ status: agents.status }).from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.id, toAgentId)));
  if (!target || !isAgentStatusInvokable(target.status))
    throw conflict("The target agent cannot run work now (paused, terminated or pending approval).", { code: "governance_transfer_target" });
}

async function canRead(tx: Transaction, actor: ReadActor, companyId: string, issue: { id: string; projectId: string | null }) {
  const [decision] = await authorizationService(tx as unknown as Db)
    .decideReads(actor, [{ type: "issue", companyId, issueId: issue.id, projectId: issue.projectId }]);
  return decision?.allowed === true;
}

const issueTransferHandler: KindHandler<"issue_transfer"> = {
  action: "issue_transfer", targetType: "issue", reversible: false,
  async resolveTarget(tx, { companyId, agentId, actor }, params) {
    const issueId = params.issueId as string;
    const toAgentId = params.toAgentId as string;
    const [issue] = await tx.select().from(issues).where(and(eq(issues.companyId, companyId), eq(issues.id, issueId)));
    if (!issue || (issue.assigneeAgentId !== agentId && issue.createdByAgentId !== agentId) || !await canRead(tx, actor, companyId, issue))
      throw notFound("Task not found");
    if (issue.statusVersion !== params.expectedStatusVersion)
      throw conflict("The task changed. Read it again before proposing a transfer.", { currentStatusVersion: issue.statusVersion });
    await assertTransferable(tx, companyId, issue, toAgentId);
    return { type: "issue", id: issueId, issueId, projectId: issue.projectId,
      params: { issueId, toAgentId, expectedStatusVersion: issue.statusVersion },
      expectedRevision: transferRevision(issue), ownedByRequester: issue.assigneeAgentId === agentId };
  },
  async currentRevision(tx, companyId, targetId) {
    const [issue] = await tx.select({ statusVersion: issues.statusVersion, assigneeAgentId: issues.assigneeAgentId }).from(issues)
      .where(and(eq(issues.companyId, companyId), eq(issues.id, targetId)));
    return issue ? transferRevision(issue) : null;
  },
  approvalText: params => ({
    title: "Transfer one task",
    summary: `Assign task ${params.issueId} to agent ${params.toAgentId} at status version ${params.expectedStatusVersion}. `
      + "Refused while the task has an active run. Not automatically reversible.",
  }),
  autoApplicable: () => true,
  async apply(tx, request, by) {
    if (by.type !== "user") throw forbidden("Task transfer requires an owner apply.");
    const issueId = request.targetId!;
    const toAgentId = request.params.toAgentId as string;
    const [issue] = await tx.select().from(issues)
      .where(and(eq(issues.companyId, request.companyId), eq(issues.id, issueId))).for("update");
    if (!issue) throw notFound("Task not found");
    if (transferRevision(issue) !== request.expectedRevision)
      throw conflict("The task changed since the request was approved.", { code: "governance_stale_revision" });
    // Re-run the native PATCH route's checks: owner may read the task and assign tasks.
    if (!await canRead(tx, by.actor, request.companyId, issue)) throw notFound("Task not found");
    await assertOwnerCanAssignIssue(tx, by, issue, toAgentId);
    await assertTransferable(tx, request.companyId, issue, toAgentId);
    const previousAssigneeAgentId = issue.assigneeAgentId;
    const nextStatus = issue.status === "in_progress" ? "todo" : issue.status;
    const txDb = tx as unknown as Db;
    const publications: ActivityPublication[] = [];
    const updated = await issueService(txDb).update(issueId, {
      companyGuard: request.companyId, assigneeAgentId: toAgentId, assigneeUserId: null, status: nextStatus,
      actorUserId: by.userId,
      expectedExecutionLock: { executionRunId: null, checkoutRunId: null },
      beforeLockedUpdate: async (_lockedTx, lockedIssue) => {
        if (lockedIssue.statusVersion !== issue.statusVersion || lockedIssue.assigneeAgentId !== previousAssigneeAgentId)
          throw conflict("The task changed since the request was approved.", { code: "governance_stale_revision" });
      },
    }, txDb, publications);
    if (!updated) throw notFound("Task not found");
    await issueService(txDb).addComment(issueId,
      `Transferred to another agent through approved governance request ${request.id}.`, { userId: by.userId });
    publications.push((await persistActivity(txDb, {
      companyId: request.companyId, actorType: "user", actorId: by.userId, action: "issue.reassigned",
      entityType: "issue", entityId: issueId,
      details: { source: "governance", governanceRequestId: request.id, previousAssigneeAgentId, assigneeAgentId: toAgentId },
    })).publication);
    return {
      result: { issueId, previousAssigneeAgentId, assigneeAgentId: toAgentId, status: updated.status, statusVersion: updated.statusVersion },
      publications,
      // Same rule as the native PATCH reassignment: wake unless backlog or closed.
      wake: updated.status !== "backlog" && updated.status !== "done" && updated.status !== "cancelled"
        ? { id: issueId, assigneeAgentId: toAgentId, status: updated.status } : undefined,
    };
  },
};

export const GOVERNANCE_KIND_HANDLERS: Partial<Record<GovernanceRequestAction, KindHandler>> = {
  routine_pause: routineStatusHandler("routine_pause"),
  routine_resume: routineStatusHandler("routine_resume"),
  routine_set_schedule: routineScheduleHandler,
  issue_transfer: issueTransferHandler,
  agent_soft_retire: agentSoftRetireHandler,
  agent_reinstate: agentReinstateHandler,
  experiment_start: experimentStartHandler,
  experiment_rollback: experimentRollbackHandler,
  experiment_keep: experimentKeepHandler,
  lesson_promote: lessonPromoteHandler,
  agent_set_model: agentSetModelHandler,
  agent_set_skills: agentSetSkillsHandler,
  worker_hire: workerHireHandler,
  agent_delete: agentDeleteHandler,
};

/** Bound parameters of a proposal: the input without its action and idempotency key. */
export function requestParams(input: GovernanceRequestInput & { companyId?: string; agentId?: string; runId?: string }): Record<string, unknown> {
  // Route context (company, agent, run) is merged into the body by the route; it is not a parameter.
  const { action: _action, idempotencyKey: _key, companyId: _company, agentId: _agent, runId: _run, ...params } = input;
  // Skill lists are sets (duplicates are refused by the input schema) and kinds bind them sorted, so an
  // idempotent replay in a different order compares equal to the bound parameters.
  if (Array.isArray((params as Record<string, unknown>).desiredSkills))
    return { ...params, desiredSkills: [...(params as { desiredSkills: string[] }).desiredSkills].sort() };
  return params;
}
