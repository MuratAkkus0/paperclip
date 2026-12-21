import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import {
  activityLog, agents, companies, companyMemberships, createDb, goals, governanceAgentRetirements, governanceObjectives,
  governancePolicyRevisions, issues, routineRuns, routines, routineTriggers,
} from "@paperclipai/db";
import { createRoutineSchema } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { issueRoutes } from "../routes/issues.js";
import { evaluateGovernanceObjective, saveGovernanceObjective } from "../services/governance/objectives.js";
import { heartbeatService } from "../services/heartbeat.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { issueService } from "../services/issues.js";
import { routineService } from "../services/routines.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/**
 * Soft retirement closes new work intake only. These paths continue existing
 * work or run as native automation, and must never break, loop or lose work.
 */
describe("governance phase 3B continuity: native automation around a retiring agent", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-phase3b-continuity-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    vi.unstubAllEnvs();
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Continuity fixture", issuePrefix: `C${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [manager] = await db.insert(agents).values({ companyId, name: "Manager", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
    const [worker, helper] = await db.insert(agents).values([
      { companyId, name: "Worker", status: "idle", adapterType: "process", runtimeConfig: off, reportsTo: manager.id },
      { companyId, name: "Helper", status: "idle", adapterType: "process", runtimeConfig: off, reportsTo: manager.id },
    ]).returning();
    let revision = 0;
    const setMode = async (mode: "approval" | "observe" | "policy_autonomy" | "disabled") => {
      revision += 1;
      await db.insert(governancePolicyRevisions).values({ companyId, revision, authorizedBy: owner,
        policy: { schemaVersion: 1, mode, emergencyStop: false } as never });
    };
    /** The retirement row an applied soft retirement leaves (apply itself is covered by the Phase 3B suite). */
    const retire = (agentId: string) => db.insert(governanceAgentRetirements).values({
      companyId, agentId, appliedByUserId: owner, reason: "Role ends.",
    });
    const heartbeat = { wakeup: vi.fn(async () => null) };
    return { companyId, owner, manager, worker, helper, setMode, retire, heartbeat };
  }

  type Fixture = Awaited<ReturnType<typeof seed>>;

  async function makeRoutine(f: Fixture, assignee: string) {
    const svc = routineService(db, { heartbeat: f.heartbeat });
    const actor = { userId: f.owner, agentId: null, requester: null };
    const routine = await svc.create(f.companyId, createRoutineSchema.parse({
      title: `Routine ${randomUUID().slice(0, 6)}`, description: "Check the queue.", status: "active",
      assigneeAgentId: assignee, goalId: null, concurrencyPolicy: "always_enqueue", catchUpPolicy: "skip_missed",
      activityGatePolicy: "always", activityGateScope: "company", variables: [],
    }), actor);
    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule", cronExpression: "0 9 * * *", timezone: "UTC", label: "Daily", enabled: true,
    }, actor);
    return { routine, trigger };
  }

  const closedReason = { status: 409, details: expect.objectContaining({ code: "agent_not_assignable", reason: "assignments_closed" }) };

  it("keeps the scheduler tick running: a retiring assignee's firing is recorded as suppressed, others still dispatch", async () => {
    const f = await seed();
    const svc = routineService(db, { heartbeat: f.heartbeat });
    // Retirement pauses active routines; this one became active again while
    // governance was off, then governance was re-enabled.
    const retiring = await makeRoutine(f, f.worker.id);
    const other = await makeRoutine(f, f.helper.id);
    await f.setMode("approval");
    await f.retire(f.worker.id);
    const due = new Date(Date.now() - 60_000);
    // The retiring routine's trigger sorts first, so a throw would abort the tick before the other one.
    await db.update(routineTriggers).set({ nextRunAt: new Date(due.getTime() - 1_000) }).where(eq(routineTriggers.id, retiring.trigger.id));
    await db.update(routineTriggers).set({ nextRunAt: due }).where(eq(routineTriggers.id, other.trigger.id));

    const now = new Date();
    expect(await svc.tickScheduledTriggers(now)).toEqual({ triggered: 1 });
    const [suppressed] = await db.select().from(routineRuns).where(eq(routineRuns.routineId, retiring.routine.id));
    expect(suppressed).toMatchObject({ status: "skipped", failureReason: "assignments_closed", source: "schedule", linkedIssueId: null });
    const [advanced] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, retiring.trigger.id));
    expect(advanced.nextRunAt!.getTime()).toBeGreaterThan(now.getTime());
    expect(advanced.lastResult).toContain("retiring");
    const [dispatched] = await db.select().from(routineRuns).where(eq(routineRuns.routineId, other.routine.id));
    expect(dispatched.status).not.toBe("skipped");
    const skippedAudit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "routine.run_skipped")));
    expect(skippedAudit[0]?.details).toMatchObject({ reason: "assignments_closed", assigneeAgentId: f.worker.id });
    // The suppressed firing is never replayed.
    expect(await svc.tickScheduledTriggers(now)).toEqual({ triggered: 0 });
    expect(await db.select().from(routineRuns).where(eq(routineRuns.routineId, retiring.routine.id))).toHaveLength(1);

    // Webhook: a received delivery is recorded truthfully and becomes a suppressed run, not a 409 after receipt.
    vi.stubEnv("PAPERCLIP_API_URL", "http://paperclip.test");
    const { trigger: hook } = await svc.createTrigger(retiring.routine.id, { kind: "webhook", signingMode: "none", replayWindowSec: 300, label: "Hook", enabled: true },
      { userId: f.owner, agentId: null, requester: null });
    await db.update(routineTriggers).set({ setupPending: false }).where(eq(routineTriggers.id, hook.id));
    const fired = await svc.firePublicTrigger(hook.publicId!, { payload: { hello: "world" } });
    expect(fired).toMatchObject({ status: "skipped", failureReason: "assignments_closed", source: "webhook" });
    const [hookRow] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, hook.id));
    expect(hookRow.lastWebhookDelivery).toMatchObject({ status: "received" });

    // Governance disabled: the native scheduler dispatches the routine again.
    await f.setMode("disabled");
    await db.update(routineTriggers).set({ nextRunAt: due }).where(eq(routineTriggers.id, retiring.trigger.id));
    expect(await svc.tickScheduledTriggers(new Date())).toEqual({ triggered: 1 });
    const runs = await db.select().from(routineRuns).where(eq(routineRuns.routineId, retiring.routine.id));
    expect(runs.filter(run => run.status !== "skipped")).toHaveLength(1);
  });

  async function seedMonitoredIssue(f: Fixture) {
    const nextCheckAt = new Date("2026-04-11T12:30:00.000Z");
    const monitor = { nextCheckAt: nextCheckAt.toISOString(), notes: "Check deploy", scheduledBy: "assignee",
      timeoutAt: "2026-04-11T12:00:00.000Z", recoveryPolicy: "create_recovery_issue" };
    const [issue] = await db.insert(issues).values({
      companyId: f.companyId, title: "Watch external deploy", status: "in_progress", priority: "medium", assigneeAgentId: f.worker.id,
      executionPolicy: { mode: "normal", commentRequired: true, stages: [], monitor },
      executionState: { status: "idle", currentStageId: null, currentStageIndex: null, currentStageType: null, currentParticipant: null,
        returnAssignee: null, completedStageIds: [], lastDecisionId: null, lastDecisionOutcome: null,
        monitor: { status: "scheduled", nextCheckAt: nextCheckAt.toISOString(), lastTriggeredAt: null, attemptCount: 0, notes: "Check deploy",
          scheduledBy: "assignee", serviceName: null, externalRef: null, timeoutAt: monitor.timeoutAt, maxAttempts: null,
          recoveryPolicy: "create_recovery_issue", clearedAt: null, clearReason: null } },
      monitorNextCheckAt: nextCheckAt, monitorAttemptCount: 0, monitorNotes: "Check deploy", monitorScheduledBy: "assignee",
    }).returning();
    return issue;
  }

  const recoveryFor = async (issueId: string) => (await db.select().from(issues).where(eq(issues.originId, issueId)))
    .find(row => row.originKind === "stranded_issue_recovery") ?? null;

  it("assigns the monitor recovery issue to its retiring assignee as continuation, so the recovery path is not lost", async () => {
    const f = await seed();
    await f.setMode("approval");
    const issue = await seedMonitoredIssue(f);
    await f.retire(f.worker.id);
    await heartbeatService(db).tickTimers(new Date("2026-04-11T12:31:00.000Z"));
    const recovery = await recoveryFor(issue.id);
    // Recovery of the agent's own held task is continuation: assigned to it, not a stalled unassigned child.
    expect(recovery).toMatchObject({ parentId: issue.id, assigneeAgentId: f.worker.id, priority: "high" });
    const [cleared] = await db.select().from(issues).where(eq(issues.id, issue.id));
    expect(cleared.monitorNextCheckAt).toBeNull();
    const [audit] = await db.select().from(activityLog).where(and(eq(activityLog.entityId, issue.id),
      eq(activityLog.action, "issue.monitor_recovery_issue_created")));
    expect(audit.details).toMatchObject({ recoveryIssueId: recovery!.id, recoveryAssignee: "continuation",
      recoveryAssigneeReason: "assignments_closed", retiringAgentId: f.worker.id });

    // Governance disabled: native behaviour assigns the recovery issue to the assignee.
    const g = await seed();
    await g.setMode("approval");
    await g.retire(g.worker.id);
    await g.setMode("disabled");
    const nativeIssue = await seedMonitoredIssue(g);
    await heartbeatService(db).tickTimers(new Date("2026-04-11T12:31:00.000Z"));
    expect(await recoveryFor(nativeIssue.id)).toMatchObject({ assigneeAgentId: g.worker.id });
  });

  it("waits with planner_unavailable for a retiring planner and refuses a retiring agent as a new planner", async () => {
    const f = await seed();
    await f.setMode("policy_autonomy");
    const [goal] = await db.insert(goals).values({ companyId: f.companyId, title: "Grow", status: "active" }).returning();
    const settings = { plannerAgentId: f.helper.id, metric: "signups", target: 10, progress: 0,
      deadline: new Date(Date.now() + 7 * 86_400_000).toISOString(), cooldownMinutes: 60, maxPlanningTasks: 1 };
    await saveGovernanceObjective(db, { companyId: f.companyId, goalId: goal.id, userId: f.owner, expectedRevision: 0, ...settings } as never);
    // The planner becomes retiring (for example while it was not yet a planner); the evaluator waits.
    await f.retire(f.helper.id);
    expect(await evaluateGovernanceObjective(db, f.companyId, goal.id)).toMatchObject({ reason: "planner_unavailable" });
    expect(await db.select().from(issues).where(eq(issues.goalId, goal.id))).toHaveLength(0);
    const [objective] = await db.select().from(governanceObjectives).where(eq(governanceObjectives.goalId, goal.id));
    expect(objective.lastDecision).toBe("planner_unavailable");
    // Keeping the same planner still saves; choosing a retiring agent as a new planner is refused.
    await saveGovernanceObjective(db, { companyId: f.companyId, goalId: goal.id, userId: f.owner, expectedRevision: 1, ...settings, target: 12 } as never);
    await f.retire(f.worker.id);
    await expect(saveGovernanceObjective(db, { companyId: f.companyId, goalId: goal.id, userId: f.owner, expectedRevision: 2,
      ...settings, plannerAgentId: f.worker.id } as never))
      .rejects.toMatchObject({ status: 409, details: expect.objectContaining({ code: "governance_planner_retiring" }) });
    // Governance disabled: the retirement is dormant and the save is native.
    await f.setMode("disabled");
    const saved = await saveGovernanceObjective(db, { companyId: f.companyId, goalId: goal.id, userId: f.owner, expectedRevision: 2,
      ...settings, plannerAgentId: f.worker.id } as never);
    expect(saved.plannerAgentId).toBe(f.worker.id);
  });

  function issueApi(f: Fixture) {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.actor = { type: "board", userId: f.owner, source: "local_implicit", isInstanceAdmin: true } as Request["actor"];
      next();
    });
    app.use("/api", issueRoutes(db, {} as never));
    app.use(errorHandler);
    return request(app);
  }

  it("hands a review stage of the task's existing execution policy to a retiring reviewer; request bodies cannot claim continuation", async () => {
    const f = await seed();
    await f.setMode("approval");
    const policy = { mode: "normal", commentRequired: false, stages: [{ id: randomUUID(), type: "review", approvalsNeeded: 1,
      participants: [{ id: randomUUID(), type: "agent", agentId: f.worker.id }] }] };
    const task = await issueService(db).create(f.companyId, { title: "Ship", status: "todo", assigneeAgentId: f.helper.id, executionPolicy: policy });
    const other = await issueService(db).create(f.companyId, { title: "Other", status: "todo", assigneeAgentId: f.helper.id });
    await db.update(issues).set({ status: "in_progress" }).where(eq(issues.id, task.id));
    await f.retire(f.worker.id);
    const api = issueApi(f);

    // A direct reassignment stays refused, also when the body tries to claim continuation.
    const direct = await api.patch(`/api/issues/${other.id}`).send({ assigneeAgentId: f.worker.id,
      assignmentContinuation: { source: "execution_policy", agentId: f.worker.id } });
    expect([400, 409]).toContain(direct.status);
    expect((await issueService(db).getById(other.id))?.assigneeAgentId).toBe(f.helper.id);
    // A policy authored in the same request is a new assignment and stays strict.
    const authored = await api.patch(`/api/issues/${other.id}`).send({ status: "done", executionPolicy: policy });
    expect(authored.status, JSON.stringify(authored.body)).toBe(409);
    expect(authored.body.details).toMatchObject({ reason: "assignments_closed" });
    expect((await issueService(db).getById(other.id))?.assigneeAgentId).toBe(f.helper.id);
    // The service refuses the same handoff without the internal option.
    await expect(issueService(db).update(task.id, { assigneeAgentId: f.worker.id })).rejects.toMatchObject(closedReason);

    // Completing the task starts its configured review stage with the retiring reviewer.
    const done = await api.patch(`/api/issues/${task.id}`).send({ status: "done" });
    expect(done.status, JSON.stringify(done.body)).toBe(200);
    expect(await issueService(db).getById(task.id)).toMatchObject({ status: "in_review", assigneeAgentId: f.worker.id });
  });

  it("refuses a retiring agent newly added as a policy participant at policy write, so a later stage cannot be continuation", async () => {
    const f = await seed();
    await f.setMode("approval");
    const stage = (agentId: string) => ({ id: randomUUID(), type: "review", approvalsNeeded: 1,
      participants: [{ id: randomUUID(), type: "agent", agentId }] });
    const kept = { mode: "normal", commentRequired: false, stages: [stage(f.worker.id)] };
    const task = await issueService(db).create(f.companyId, { title: "Kept", status: "todo", assigneeAgentId: f.helper.id, executionPolicy: kept });
    const other = await issueService(db).create(f.companyId, { title: "Other", status: "todo", assigneeAgentId: f.helper.id });
    await db.update(issues).set({ status: "in_progress" }).where(inArray(issues.id, [task.id, other.id]));
    await f.retire(f.worker.id);
    const api = issueApi(f);

    // Request 1 of the two-request bypass: naming the retiring agent as a new reviewer is refused at write.
    const added = await api.patch(`/api/issues/${other.id}`).send({ executionPolicy: { ...kept, stages: [stage(f.worker.id)] } });
    expect(added.status, JSON.stringify(added.body)).toBe(409);
    expect(added.body.details).toMatchObject({ reason: "assignments_closed", assigneeAgentId: f.worker.id });
    expect((await issueService(db).getById(other.id))?.executionPolicy).toBeNull();
    // Request 2 therefore has no policy to continue: completing finishes natively, no handoff.
    const completed = await api.patch(`/api/issues/${other.id}`).send({ status: "done" });
    expect(completed.status, JSON.stringify(completed.body)).toBe(200);
    expect(await issueService(db).getById(other.id)).toMatchObject({ status: "done", assigneeAgentId: f.helper.id });
    // Same at create time.
    await expect(issueService(db).create(f.companyId, { title: "New", status: "todo", assigneeAgentId: f.helper.id,
      executionPolicy: { ...kept, stages: [stage(f.worker.id)] } })).rejects.toMatchObject(closedReason);
    // A participant admitted before the retirement stays: editing other policy fields still saves.
    const edited = await api.patch(`/api/issues/${task.id}`).send({ executionPolicy: { ...kept, commentRequired: true,
      stages: [stage(f.worker.id), stage(f.manager.id)] } });
    expect(edited.status, JSON.stringify(edited.body)).toBe(200);
    // Governance disabled: the retirement is dormant and the policy write is native.
    await f.setMode("disabled");
    const native = await api.patch(`/api/issues/${other.id}`).send({ executionPolicy: { ...kept, stages: [stage(f.worker.id)] } });
    expect(native.status, JSON.stringify(native.body)).toBe(200);
  });

  it("returns an accepted confirmation to its retiring creator agent", async () => {
    const f = await seed();
    await f.setMode("approval");
    const [goal] = await db.insert(goals).values({ companyId: f.companyId, title: "Confirm", status: "active" }).returning();
    const [task] = await db.insert(issues).values({ companyId: f.companyId, goalId: goal.id, title: "Review the plan",
      status: "in_review", priority: "medium", assigneeUserId: f.owner }).returning();
    const interactions = issueThreadInteractionService(db);
    const created = await interactions.create({ id: task.id, companyId: f.companyId }, {
      kind: "request_confirmation", continuationPolicy: "wake_assignee_on_accept",
      payload: { version: 1, prompt: "Approve this plan?", acceptLabel: "Approve", rejectLabel: "Change" },
    }, { agentId: f.worker.id });
    await f.retire(f.worker.id);
    const accepted = await interactions.acceptInteraction({ id: task.id, companyId: f.companyId, goalId: goal.id, projectId: null },
      created.id, {}, { userId: f.owner });
    expect(accepted.continuationIssue).toMatchObject({ id: task.id, assigneeAgentId: f.worker.id, assigneeUserId: null, status: "todo" });
    expect(await issueService(db).getById(task.id)).toMatchObject({ assigneeAgentId: f.worker.id, status: "todo" });
  });

  it("keeps routine intake for other agents native when governance is disabled", async () => {
    const f = await seed();
    await f.retire(f.worker.id);
    // A company that never enabled governance: the dormant row changes nothing.
    const routine = await makeRoutine(f, f.worker.id);
    await db.update(routineTriggers).set({ nextRunAt: new Date(Date.now() - 60_000) }).where(eq(routineTriggers.id, routine.trigger.id));
    expect(await routineService(db, { heartbeat: f.heartbeat }).tickScheduledTriggers(new Date())).toEqual({ triggered: 1 });
    expect((await db.select().from(routines).where(eq(routines.id, routine.routine.id)))[0].status).toBe("active");
  });
});
