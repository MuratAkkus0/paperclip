import { and, asc, desc, eq, gt, inArray, ne, notInArray, or, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, companies, companyMemberships, goals, governanceObjectives, heartbeatRuns, issues, type Db } from "@paperclipai/db";
import type { GovernanceObjective, GovernanceObjectiveInput } from "@paperclipai/shared";
import { conflict, notFound } from "../../errors.js";
import { persistActivity, publishActivity } from "../activity-log.js";
import { budgetServiceInTransaction } from "../budgets.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { agentAssignmentsClosed } from "../agent-assignability.js";
import { issueService } from "../issues.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";
import { assertGovernanceOwner, getGovernancePolicy } from "./policy.js";
import { GOVERNANCE_PLANNING_ORIGIN, notifyGovernanceObjectives } from "./objective-notifications.js";
import { recordGovernanceWorkerSuccess } from "./worker-runs.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Objective = typeof governanceObjectives.$inferSelect;
type Scope = { companyId: string; goalId?: string };
type Entry = { companyId: string; id: string; dueAt: number };

/** Rolling window for an objective's planning task limit. */
const PLANNING_WINDOW_MS = 24 * 60 * 60_000;

function view(row: Objective): GovernanceObjective {
  return {
    goalId: row.goalId, plannerAgentId: row.plannerAgentId, metric: row.metric, target: row.target, progress: row.progress,
    deadline: row.deadline.toISOString(), holdReason: row.holdReason as GovernanceObjective["holdReason"],
    cooldownMinutes: row.cooldownMinutes, maxPlanningTasks: row.maxPlanningTasks, revision: row.revision,
    planningCount: row.planningCount, lastPlanningIssueId: row.lastPlanningIssueId, lastDecision: row.lastDecision,
  };
}

function objectiveScope(companyId: string, goalId: string) {
  return and(eq(governanceObjectives.companyId, companyId), eq(governanceObjectives.goalId, goalId));
}

async function lockCompany(tx: Transaction, companyId: string) {
  const [company] = await tx.select({ status: companies.status }).from(companies)
    .where(eq(companies.id, companyId)).for("no key update");
  return company;
}

export async function listGovernanceObjectives(db: Db, companyId: string) {
  const rows = await db.select().from(governanceObjectives).where(eq(governanceObjectives.companyId, companyId))
    .orderBy(asc(governanceObjectives.goalId)).limit(100);
  return rows.map(view);
}

export async function saveGovernanceObjective(db: Db, input: GovernanceObjectiveInput & {
  companyId: string; goalId: string; userId: string;
}) {
  const { companyId, goalId, userId, expectedRevision, ...settings } = input;
  const result = await db.transaction(async tx => {
    await assertGovernanceOwner(tx, companyId, userId, true);
    if (!await lockCompany(tx, companyId)) throw notFound("Company not found");
    const [goal] = await tx.select({ id: goals.id }).from(goals)
      .where(and(eq(goals.id, goalId), eq(goals.companyId, companyId))).for("key share");
    const [planner] = await tx.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.id, settings.plannerAgentId), eq(agents.companyId, companyId)));
    if (!goal || !planner) throw notFound("Goal or planner not found in this company");
    const [previous] = await tx.select().from(governanceObjectives).where(objectiveScope(companyId, goalId));
    if ((previous?.revision ?? 0) !== expectedRevision) throw conflict("Objective changed. Reload the current revision.");
    // Soft retirement closes new assignments: a retiring agent cannot become a
    // planner. Keeping an unchanged planner saves (the evaluator waits instead).
    if (previous?.plannerAgentId !== settings.plannerAgentId &&
      await agentAssignmentsClosed(tx, companyId, settings.plannerAgentId)) {
      throw conflict("This agent is retiring: the company owner closed its new assignments. Choose another planner.", {
        code: "governance_planner_retiring", plannerAgentId: settings.plannerAgentId,
      });
    }
    const values = { ...settings, deadline: new Date(settings.deadline), ownerUserId: userId,
      revision: expectedRevision + 1, updatedAt: new Date() };
    await notifyGovernanceObjectives(tx, companyId, goalId);
    const [saved] = previous
      ? await tx.update(governanceObjectives).set(values).where(objectiveScope(companyId, goalId)).returning()
      : await tx.insert(governanceObjectives).values({ ...values, companyId, goalId }).returning();
    const audit = await persistActivity(tx as unknown as Db, {
      companyId, actorType: "user", actorId: userId, action: "governance.objective_configured",
      entityType: "goal", entityId: goalId, details: { revision: saved.revision, plannerAgentId: saved.plannerAgentId },
    });
    return { objective: view(saved), publication: audit.publication };
  });
  publishActivity(result.publication);
  return result.objective;
}

export async function evaluateGovernanceObjective(db: Db, companyId: string, goalId: string,
  options: { now?: Date; heartbeat?: IssueAssignmentWakeupDeps } = {}) {
  const now = options.now ?? new Date();
  const result = await db.transaction(async tx => {
    const company = await lockCompany(tx, companyId);
    if (!company) return { reason: "company_missing" };
    const [objective] = await tx.select().from(governanceObjectives).where(objectiveScope(companyId, goalId));
    if (!objective) return { reason: "objective_missing" };

    async function wait(reason: string, until?: Date) {
      if (objective.lastDecision !== reason)
        await tx.update(governanceObjectives).set({ lastDecision: reason }).where(objectiveScope(companyId, goalId));
      return { reason, until };
    }

    const { policy } = await getGovernancePolicy(tx, companyId);
    if (policy.mode !== "policy_autonomy" || policy.emergencyStop) return wait("policy_disabled");
    if (company.status !== "active") return wait("company_inactive");
    const [goal] = await tx.select({ id: goals.id, status: goals.status }).from(goals)
      .where(and(eq(goals.id, goalId), eq(goals.companyId, companyId))).for("no key update");
    if (goal?.status !== "active" || objective.progress >= objective.target) return wait("objective_inactive");
    if (objective.deadline <= now) return wait("objective_deadline");
    if (objective.holdReason) return wait(objective.holdReason);

    const [owner] = await tx.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
      eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
      eq(companyMemberships.principalId, objective.ownerUserId), eq(companyMemberships.status, "active"),
      eq(companyMemberships.membershipRole, "owner"),
    ));
    if (!owner) return wait("owner_unavailable");
    const [planner] = await tx.select({ status: agents.status }).from(agents).where(and(
      eq(agents.companyId, companyId), eq(agents.id, objective.plannerAgentId),
    ));
    if (!planner || !["active", "idle", "running"].includes(planner.status)) return wait("planner_unavailable");
    // A retiring planner takes no new planning task (soft retirement).
    if (await agentAssignmentsClosed(tx, companyId, objective.plannerAgentId)) return wait("planner_unavailable");

    const [planningRun] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).innerJoin(issues, and(
      eq(issues.companyId, companyId), or(eq(issues.id, heartbeatRuns.issueId), eq(issues.id, heartbeatRuns.nativeIssueId),
        sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issues.id}::text`),
    )).where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.status, ["queued", "running", "scheduled_retry"]),
      eq(issues.goalId, goalId), eq(issues.originKind, GOVERNANCE_PLANNING_ORIGIN))).limit(1);
    if (planningRun) return wait("planning_running");
    const open = await tx.select({ id: issues.id, origin: issues.originKind, status: issues.status, assigneeAgentId: issues.assigneeAgentId })
      .from(issues).where(and(
        eq(issues.companyId, companyId), eq(issues.goalId, goalId), notInArray(issues.status, ["done", "cancelled"]),
      )).orderBy(asc(issues.id)).limit(20);
    const pending = open.find(row => row.origin === GOVERNANCE_PLANNING_ORIGIN);
    if (pending) {
      // Reconcile a crash between the planning task commit and its post-commit
      // wake: wake only a still-todo task that never received a wake request.
      if (pending.status !== "todo" || pending.assigneeAgentId !== objective.plannerAgentId) return wait("planning_pending");
      const [requested] = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.agentId, objective.plannerAgentId),
        sql`${agentWakeupRequests.payload}->>'issueId' = ${pending.id}::text`,
      )).limit(1);
      const result = await wait("planning_pending");
      return requested ? result : { ...result, wake: { id: pending.id, assigneeAgentId: objective.plannerAgentId, status: pending.status } };
    }
    if (open.length) return wait(open.some(row => row.status === "blocked") ? "work_blocked" : "work_remaining");

    const windowStart = new Date(now.getTime() - PLANNING_WINDOW_MS);
    const recent = await tx.select({ createdAt: issues.createdAt }).from(issues).where(and(
      eq(issues.companyId, companyId), eq(issues.goalId, goalId), eq(issues.originKind, GOVERNANCE_PLANNING_ORIGIN),
      gt(issues.createdAt, windowStart),
    )).orderBy(asc(issues.createdAt));
    if (recent.length >= objective.maxPlanningTasks) {
      const release = new Date(recent[recent.length - objective.maxPlanningTasks].createdAt.getTime() + PLANNING_WINDOW_MS);
      return wait("planning_limit", release < objective.deadline ? release : objective.deadline);
    }

    if (objective.lastPlannedAt) {
      const [completed] = await tx.select({ id: issues.id }).from(issues).where(and(
        eq(issues.companyId, companyId), eq(issues.goalId, goalId), eq(issues.status, "done"),
        ne(issues.originKind, GOVERNANCE_PLANNING_ORIGIN), gt(issues.completedAt, objective.lastPlannedAt),
      )).orderBy(desc(issues.completedAt), desc(issues.id)).limit(1);
      const progressImproved = objective.progress > (objective.lastPlannedProgress ?? objective.progress);
      if (!completed && !progressImproved) return wait("no_new_progress");
      const due = new Date(objective.lastPlannedAt.getTime() + objective.cooldownMinutes * 60_000);
      if (due > now) return wait("planning_cooldown", due < objective.deadline ? due : objective.deadline);
    }

    const txDb = tx as unknown as Db;
    if (await budgetServiceInTransaction(txDb, [], { evaluate: false }).getInvocationBlock(companyId, objective.plannerAgentId))
      return wait("native_budget_block");
    const issue = await issueService(db).create(companyId, {
      title: "Plan the next work for this objective",
      description: [
        `Objective metric: ${objective.metric}. Progress ${objective.progress} of ${objective.target}, deadline ${objective.deadline.toISOString()}.`,
        "Review this goal's current evidence and create a bounded next mission under this goal with measurable acceptance criteria.",
        "Check dependencies and budget first. If no useful work remains, explain why and close this task without creating work.",
      ].join("\n\n"),
      goalId, status: "todo", assigneeAgentId: objective.plannerAgentId,
      // The owner who configured this objective is verified as an active
      // owner above, in the same transaction, and stays accountable.
      responsibleUserId: objective.ownerUserId, trustExplicitResponsibleUserId: true,
      originKind: GOVERNANCE_PLANNING_ORIGIN, originId: goalId,
      idempotencyKey: `governance-plan:${goalId}:${objective.planningCount + 1}`,
    }, tx);
    await tx.update(governanceObjectives).set({
      planningCount: objective.planningCount + 1, lastPlanningIssueId: issue.id,
      lastPlannedAt: now, lastPlannedProgress: objective.progress, lastDecision: "planning_pending",
    }).where(objectiveScope(companyId, goalId));
    const audit = await persistActivity(txDb, {
      companyId, actorType: "system", actorId: "governance-objectives", action: "governance.planning_task_created",
      entityType: "issue", entityId: issue.id,
      details: { goalId, objectiveRevision: objective.revision, plannerAgentId: objective.plannerAgentId },
    });
    return { reason: "planning_created", issueId: issue.id, publication: audit.publication,
      wake: { id: issue.id, assigneeAgentId: objective.plannerAgentId, status: issue.status } };
  });
  if ("publication" in result && result.publication) publishActivity(result.publication);
  if ("wake" in result && result.wake && options.heartbeat) {
    // Native assignment wake after commit, as other system-created work does.
    // If waking fails, cancel the task so a failed dispatch is not mistaken
    // for pending planning; the next evaluation can plan again.
    try {
      await queueIssueAssignmentWakeup({
        heartbeat: options.heartbeat, issue: result.wake, reason: "issue_assigned",
        mutation: "governance.planning_task_created", contextSource: "governance.objective_planning",
        requestedByActorType: "system", taskKey: `governance-plan:${goalId}`, rethrowOnError: true,
      });
    } catch (error) {
      await issueService(db).update(result.wake.id, { status: "cancelled" });
      throw error;
    }
  }
  return result;
}

export function registerGovernanceObjectiveWork(db: Db, heartbeat: IssueAssignmentWakeupDeps,
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>, canRun: () => boolean) {
  const cursors = new Map<string, string>();
  return registerScopedDeadlineWork<Entry, Scope>(coordinator, {
    queue: DELIVERY_QUEUES.governanceObjectives,
    decodeScope: hint => hint === "*" ? undefined : JSON.parse(hint) as Scope,
    matches: (entry, scope) => !scope || entry.companyId === scope.companyId && (!scope.goalId || entry.id === scope.goalId),
    load: async scope => {
      const key = scope ? JSON.stringify(scope) : "*";
      const cursor = cursors.get(key);
      const rows = await db.select({ id: governanceObjectives.goalId, companyId: governanceObjectives.companyId })
        .from(governanceObjectives).where(and(
          scope ? eq(governanceObjectives.companyId, scope.companyId) : undefined,
          scope?.goalId ? eq(governanceObjectives.goalId, scope.goalId) : undefined,
          cursor ? gt(governanceObjectives.goalId, cursor) : undefined,
        )).orderBy(asc(governanceObjectives.goalId)).limit(100);
      const complete = rows.length < 100;
      if (complete) cursors.delete(key); else cursors.set(key, rows.at(-1)!.id);
      return { rows: rows.map(row => ({ ...row, dueAt: 0 })), complete };
    },
    check: async entry => {
      const result = await evaluateGovernanceObjective(db, entry.companyId, entry.id, { heartbeat });
      recordGovernanceWorkerSuccess("objectives", entry.companyId);
      return "until" in result && result.until ? { ...entry, dueAt: result.until.getTime() } : null;
    },
  }, canRun);
}
