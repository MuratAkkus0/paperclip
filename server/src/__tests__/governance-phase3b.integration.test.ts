import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import {
  activityLog, agents, approvals, companies, companyMemberships, createDb, governanceAgentRetirements, governanceObjectives,
  governanceRequests, goals, heartbeatRuns, issueRelations, issues, issueWatchdogs, routineRevisions, routines, routineTriggers,
} from "@paperclipai/db";
import { createRoutineSchema, governancePolicySchema, type GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { assertAssignableAgent } from "../services/agent-assignability.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { assignTask } from "../services/headless-task-workflows.js";
import { claimTask } from "../services/headless-task-queue.js";
import { recoveryService } from "../services/recovery/service.js";
import { taskWatchdogService } from "../services/task-watchdogs.js";
import type { HeadlessActorContext } from "../services/headless-common.js";
import { issueService } from "../services/issues.js";
import { routineService } from "../services/routines.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("governance phase 3B: soft retirement and coverage", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-phase3b-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Phase 3B fixture", issuePrefix: `R${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [manager] = await db.insert(agents).values({ companyId, name: "Manager", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
    const [worker, helper] = await db.insert(agents).values([
      { companyId, name: "Worker", status: "idle", adapterType: "process", runtimeConfig: off, reportsTo: manager.id },
      { companyId, name: "Helper", status: "idle", adapterType: "process", runtimeConfig: off, reportsTo: manager.id },
    ]).returning();
    const [outsider] = await db.insert(agents).values({ companyId, name: "Outsider", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
    const runFor = async (agentId: string) =>
      (await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running" }).returning())[0];
    const [managerRun, workerRun, outsiderRun] = [await runFor(manager.id), await runFor(worker.id), await runFor(outsider.id)];
    const heartbeat = { wakeup: vi.fn(async () => null) };
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db, { heartbeat }), approvalRoutes(db), errorHandler);
      return request(app);
    };
    const agentActor = (agentId: string, runId: string) =>
      ({ type: "agent", agentId, runId, companyId, source: "agent_jwt" } as Request["actor"]);
    return {
      companyId, owner, manager, worker, helper, outsider, workerRun, heartbeat, api,
      base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
      managerApi: api(agentActor(manager.id, managerRun.id)),
      workerApi: api(agentActor(worker.id, workerRun.id)),
      outsiderApi: api(agentActor(outsider.id, outsiderRun.id)),
    };
  }

  type Fixture = Awaited<ReturnType<typeof seed>>;

  const setPolicy = async (f: Fixture, policy: Partial<GovernancePolicy>) => {
    const { revision } = await getGovernancePolicy(db, f.companyId);
    return saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "approval", emergencyStop: false, ...policy } as GovernancePolicy });
  };

  async function makeRoutine(f: Fixture, assignee: string, options: { status?: "active" | "paused" } = {}) {
    const svc = routineService(db, { heartbeat: f.heartbeat });
    const actor = { userId: f.owner, agentId: null, requester: null };
    const routine = await svc.create(f.companyId, createRoutineSchema.parse({
      title: `Routine ${randomUUID().slice(0, 6)}`, description: "Check the queue.", status: options.status ?? "active",
      assigneeAgentId: assignee, goalId: null, concurrencyPolicy: "skip_if_active", catchUpPolicy: "skip_missed",
      activityGatePolicy: "always", activityGateScope: "company", variables: [],
    }), actor);
    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule", cronExpression: "0 9 * * *", timezone: "UTC", label: "Daily", enabled: true,
    }, actor);
    const [row] = await db.select().from(routines).where(eq(routines.id, routine.id));
    return { routine: row, trigger };
  }

  const createIssue = (f: Fixture, assigneeAgentId: string | null, status = "todo") =>
    issueService(db).create(f.companyId, { title: `Task ${randomUUID().slice(0, 6)}`, status, assigneeAgentId });

  const agentRow = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0];
  const routineRow = async (id: string) => (await db.select().from(routines).where(eq(routines.id, id)))[0];

  async function expectStatus(pending: PromiseLike<request.Response>, code: number) {
    const response = await pending;
    expect(response.status, JSON.stringify(response.body)).toBe(code);
    return response;
  }

  const retireBody = (agentId: string, lifecycleVersion: number, extra: Record<string, unknown> = {}) => ({
    action: "agent_soft_retire", targetAgentId: agentId, expectedLifecycleVersion: lifecycleVersion, reason: "Role no longer needed.",
    idempotencyKey: randomUUID(), ...extra,
  });

  /** Manager proposes retiring the worker, the owner approves natively and applies. */
  async function retireWorker(f: Fixture) {
    const worker = await agentRow(f.worker.id);
    const submitted = (await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send(retireBody(worker.id, worker.lifecycleVersion)), 200)).body;
    await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
    const applied = (await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 200)).body;
    return { submitted, applied };
  }

  const closedReason = { status: 409, details: expect.objectContaining({ code: "agent_not_assignable", reason: "assignments_closed" }) };

  it("retires through native approval and owner apply, once, pausing routines with native revisions and an impact plan", async () => {
    const f = await seed();
    const worker = await agentRow(f.worker.id);
    const active = await makeRoutine(f, f.worker.id);
    const alreadyPaused = await makeRoutine(f, f.worker.id, { status: "paused" });
    const todo = await createIssue(f, f.worker.id, "todo");
    const blocked = await createIssue(f, f.worker.id, "todo");
    await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, blocked.id));
    const done = await createIssue(f, f.worker.id, "todo");
    await db.update(issues).set({ status: "done" }).where(eq(issues.id, done.id));

    // Governance disabled: proposals are refused.
    await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send(retireBody(worker.id, worker.lifecycleVersion)), 403);
    await setPolicy(f, { mode: "approval" });
    // Strict schema: unknown keys and an unbounded reason are refused.
    await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send(retireBody(worker.id, worker.lifecycleVersion, { extra: 1 })), 400);
    await expectStatus(f.managerApi.post(`${f.base}/agent-requests`)
      .send(retireBody(worker.id, worker.lifecycleVersion, { reason: "x".repeat(501) })), 400);
    // Only the agent itself or its manager may propose; others see nothing.
    await expectStatus(f.outsiderApi.post(`${f.base}/agent-requests`).send(retireBody(worker.id, worker.lifecycleVersion)), 404);
    await expectStatus(f.workerApi.post(`${f.base}/agent-requests`).send(retireBody(f.manager.id, 0)), 404);
    // A stale native revision marker is refused at submit.
    await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send(retireBody(worker.id, worker.lifecycleVersion + 7)), 409);

    const submitted = (await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send(retireBody(worker.id, worker.lifecycleVersion)), 200)).body;
    expect(submitted).toMatchObject({ action: "agent_soft_retire", state: "awaiting_approval", target: { type: "agent", id: worker.id },
      params: { targetAgentId: worker.id, expectedLifecycleVersion: worker.lifecycleVersion, reason: "Role no longer needed." },
      expectedRevision: `lifecycleVersion:${worker.lifecycleVersion}`, result: null });
    const [card] = await db.select().from(approvals).where(eq(approvals.id, submitted.approvalId));
    expect(card).toMatchObject({ type: "request_board_approval", status: "pending", requestedByAgentId: f.manager.id });
    expect(card.payload).toMatchObject({ governanceAction: "agent_soft_retire", governanceParamsHash: submitted.paramsHash, targetType: "agent" });

    // Agents cannot approve; apply before approval and another company's owner are refused.
    await expectStatus(f.workerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 403);
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 409);
    await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
    const other = await seed();
    await expectStatus(other.api({ type: "board", userId: other.owner, source: "session", companyIds: [other.companyId] } as Request["actor"])
      .post(`${f.base}/requests/${submitted.id}/apply`), 403);

    const revisionsBefore = await db.select().from(routineRevisions).where(eq(routineRevisions.routineId, active.routine.id));
    const apply = () => f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`);
    const results = await Promise.all([apply(), apply()]);
    expect(results.map(response => response.status)).toEqual([200, 200]);
    expect(results.map(response => response.body.state)).toEqual(["succeeded", "succeeded"]);
    const rows = await db.select().from(governanceAgentRetirements).where(eq(governanceAgentRetirements.agentId, worker.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ state: "retiring", requestId: submitted.id, appliedByUserId: f.owner, reason: "Role no longer needed." });

    // Routines: only the active one is paused natively, with a recorded revision; nothing archived or reassigned.
    const pausedRoutine = await routineRow(active.routine.id);
    expect(pausedRoutine).toMatchObject({ status: "paused", assigneeAgentId: worker.id });
    expect(await db.select().from(routineRevisions).where(eq(routineRevisions.routineId, active.routine.id)))
      .toHaveLength(revisionsBefore.length + 1);
    expect(rows[0].routineSnapshot).toEqual([{ routineId: active.routine.id, priorStatus: "active",
      priorRevisionId: active.routine.latestRevisionId, pausedRevisionId: pausedRoutine.latestRevisionId }]);
    expect((await routineRow(alreadyPaused.routine.id)).status).toBe("paused");

    // Impact plan: open tasks by status with ids; done work is not open.
    const result = results[0].body.result;
    expect(result).toMatchObject({ agentId: worker.id, retirementId: rows[0].id, state: "retiring",
      routinesPaused: [{ routineId: active.routine.id, priorRevisionId: active.routine.latestRevisionId, pausedRevisionId: pausedRoutine.latestRevisionId }],
      openIssues: { total: 2, byStatus: expect.objectContaining({
        todo: { count: 1, issueIds: [todo.id], truncated: false }, blocked: { count: 1, issueIds: [blocked.id], truncated: false },
        in_progress: { count: 0, issueIds: [], truncated: false } }) } });

    // The agent itself is never changed.
    const after = await agentRow(worker.id);
    expect(after).toMatchObject({ status: worker.status, lifecycleState: worker.lifecycleState, lifecycleVersion: worker.lifecycleVersion,
      pausedAt: null, pauseReason: null });
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.agent_retired")));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "user", actorId: f.owner, entityType: "agent", entityId: worker.id });

    // The owner list shows the retirement with open work counts.
    const listed = (await expectStatus(f.ownerApi.get(`${f.base}/retirements`), 200)).body;
    expect(listed).toEqual([expect.objectContaining({ id: rows[0].id, agentId: worker.id, agentName: "Worker", state: "retiring",
      openIssues: { total: 2, byStatus: { todo: 1, blocked: 1 } }, activeRoutines: 0, routinesPaused: 1 })]);
  });

  it("refuses new assignments at the native boundary while held work drains, then derives retired", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const held = await createIssue(f, f.worker.id, "todo");
    const second = await createIssue(f, f.worker.id, "todo");
    const workerRoutine = await makeRoutine(f, f.worker.id);
    const helperIssue = await createIssue(f, f.helper.id, "todo");
    const helperRoutine = await makeRoutine(f, f.helper.id);
    const unassigned = await createIssue(f, null, "todo");
    await retireWorker(f);
    const issuesSvc = issueService(db);
    const routinesSvc = routineService(db, { heartbeat: f.heartbeat });
    const actor = { userId: f.owner, agentId: null };

    // New work is refused: issue create, issue reassignment, checkout of someone else's task,
    // routine create, routine reassignment, routine activation and a manual run.
    await expect(createIssue(f, f.worker.id)).rejects.toMatchObject(closedReason);
    await expect(issuesSvc.update(helperIssue.id, { assigneeAgentId: f.worker.id })).rejects.toMatchObject(closedReason);
    await expect(issuesSvc.checkout(unassigned.id, f.worker.id, ["todo"], null)).rejects.toMatchObject(closedReason);
    await expect(routinesSvc.create(f.companyId, createRoutineSchema.parse({
      title: "New", description: "x", status: "active", assigneeAgentId: f.worker.id, goalId: null, concurrencyPolicy: "skip_if_active",
      catchUpPolicy: "skip_missed", activityGatePolicy: "always", activityGateScope: "company", variables: [],
    }), actor)).rejects.toMatchObject(closedReason);
    await expect(routinesSvc.update(helperRoutine.routine.id, { assigneeAgentId: f.worker.id }, actor)).rejects.toMatchObject(closedReason);
    await expect(routinesSvc.update(workerRoutine.routine.id, { status: "active" }, actor)).rejects.toMatchObject(closedReason);
    await expect(routinesSvc.runRoutine(workerRoutine.routine.id, { source: "manual" }, actor)).rejects.toMatchObject(closedReason);
    expect((await db.select().from(issues).where(eq(issues.assigneeAgentId, f.worker.id))).length).toBe(2);

    // Headless channel assignment is patched too.
    const headless: HeadlessActorContext = { companyId: f.companyId, companyName: "Phase 3B fixture", companyPrefix: "R",
      agentIdentityPolicy: "open_local_profiles", principalType: "local_trusted", userId: f.owner,
      agentId: null, agentName: null, agentRole: null, actorProfile: null, scopes: null, isInstanceAdmin: true, responsibleUserId: null };
    await expect(assignTask(db, helperIssue.id, headless, { assigneeAgentId: f.worker.id })).rejects.toMatchObject(closedReason);
    expect((await db.select().from(issues).where(eq(issues.id, helperIssue.id)))[0].assigneeAgentId).toBe(f.helper.id);

    // Held work keeps flowing: edits to its own routine, re-sending its own assignee,
    // checkout and completion of its own tasks.
    await routinesSvc.update(workerRoutine.routine.id, { title: "Renamed while retiring", assigneeAgentId: f.worker.id }, actor);
    await issuesSvc.update(held.id, { assigneeAgentId: f.worker.id, title: "Still mine" });
    const checkedOut = await issuesSvc.checkout(held.id, f.worker.id, ["todo"], f.workerRun.id);
    expect(checkedOut).toMatchObject({ assigneeAgentId: f.worker.id, status: "in_progress" });
    await issuesSvc.update(held.id, { status: "done" });
    let listed = (await expectStatus(f.ownerApi.get(`${f.base}/retirements`), 200)).body;
    expect(listed[0]).toMatchObject({ state: "retiring", openIssues: { total: 1 } });

    // Once the last open task is closed, 'retired' is derived and persisted on read.
    await issuesSvc.update(second.id, { status: "cancelled" });
    listed = (await expectStatus(f.ownerApi.get(`${f.base}/retirements`), 200)).body;
    expect(listed[0]).toMatchObject({ state: "retired", openIssues: { total: 0 }, activeRoutines: 0, retiredAt: expect.any(String) });
    const [row] = await db.select().from(governanceAgentRetirements).where(eq(governanceAgentRetirements.agentId, f.worker.id));
    expect(row.state).toBe("retired");
    // Still refused after retirement; the agent's status is unchanged.
    await expect(createIssue(f, f.worker.id)).rejects.toMatchObject(closedReason);
    expect((await agentRow(f.worker.id)).status).toBe("idle");
  });

  it("goes dormant when governance is disabled, so native behaviour is unchanged", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    await retireWorker(f);
    await expect(createIssue(f, f.worker.id)).rejects.toMatchObject(closedReason);
    await setPolicy(f, { mode: "disabled" });
    const allowed = await createIssue(f, f.worker.id);
    expect(allowed.assigneeAgentId).toBe(f.worker.id);
    await assertAssignableAgent(db, f.companyId, f.worker.id, { kind: "routine" });
    // Observe mode enforces again; the retirement row was never removed.
    await setPolicy(f, { mode: "observe" });
    await expect(createIssue(f, f.worker.id)).rejects.toMatchObject(closedReason);
    // A company that never enabled governance is untouched.
    const plain = await seed();
    expect((await createIssue(plain, plain.worker.id)).assigneeAgentId).toBe(plain.worker.id);
  });

  it("reinstates by restoring only unchanged routines in the safe order, and never fires a stale schedule", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const svc = routineService(db, { heartbeat: f.heartbeat });
    const unchanged = await makeRoutine(f, f.worker.id);
    const edited = await makeRoutine(f, f.worker.id);
    const { applied } = await retireWorker(f);
    const retirementId = applied.result.retirementId as string;
    // Someone edits one paused routine natively; a stale nextRunAt sits on the other.
    await svc.update(edited.routine.id, { title: "Edited during retirement" }, { userId: f.owner, agentId: null });
    await db.update(routineTriggers).set({ nextRunAt: new Date(Date.now() - 86_400_000) }).where(eq(routineTriggers.id, unchanged.trigger.id));

    // The retiring agent may ask to come back; another agent may not.
    const body = { action: "agent_reinstate", targetAgentId: f.worker.id, retirementId, idempotencyKey: randomUUID() };
    await expectStatus(f.outsiderApi.post(`${f.base}/agent-requests`).send(body), 404);
    await expectStatus(f.workerApi.post(`${f.base}/agent-requests`).send({ ...body, retirementId: randomUUID() }), 404);
    const submitted = (await expectStatus(f.workerApi.post(`${f.base}/agent-requests`).send(body), 200)).body;
    expect(submitted).toMatchObject({ action: "agent_reinstate", target: { type: "agent", id: f.worker.id },
      expectedRevision: `retirement:${retirementId};open` });
    await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
    const now = new Date();
    const result = (await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 200)).body.result;
    expect(result).toMatchObject({ agentId: f.worker.id, retirementId,
      routinesRestored: [expect.objectContaining({ routineId: unchanged.routine.id, triggersRecomputed: 1 })],
      routinesSkipped: [{ routineId: edited.routine.id, reason: "changed_since_retirement" }] });
    expect((await routineRow(unchanged.routine.id)).status).toBe("active");
    expect((await routineRow(edited.routine.id)).status).toBe("paused");
    const [trigger] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, unchanged.trigger.id));
    expect(trigger.nextRunAt!.getTime()).toBeGreaterThan(now.getTime());
    expect(await svc.tickScheduledTriggers(now)).toMatchObject({ triggered: 0 });
    expect(f.heartbeat.wakeup).not.toHaveBeenCalled();

    const [row] = await db.select().from(governanceAgentRetirements).where(eq(governanceAgentRetirements.id, retirementId));
    expect(row).toMatchObject({ state: "reinstated", reinstatedByUserId: f.owner, reinstateRequestId: submitted.id });
    expect((await createIssue(f, f.worker.id)).assigneeAgentId).toBe(f.worker.id);
    expect((await agentRow(f.worker.id)).status).toBe("idle");
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.agent_reinstated")));
    expect(audit).toHaveLength(1);
    // History is kept and a closed retirement cannot be reinstated again.
    await expectStatus(f.workerApi.post(`${f.base}/agent-requests`).send({ ...body, idempotencyKey: randomUUID() }), 404);
    const listed = (await expectStatus(f.ownerApi.get(`${f.base}/retirements`), 200)).body;
    expect(listed[0]).toMatchObject({ id: retirementId, state: "reinstated", openIssues: null, activeRoutines: null });
  });

  it("refuses protected, planner, built-in, last-agent and closed agents", async () => {
    const f = await seed();
    const propose = async (fx: Fixture, api: ReturnType<Fixture["api"]>, agentId: string) => {
      const agent = await agentRow(agentId);
      return api.post(`${fx.base}/agent-requests`).send(retireBody(agentId, agent.lifecycleVersion));
    };
    // Protected agents must be company agents.
    const other = await seed();
    await expect(setPolicy(f, { mode: "approval", protectedAgentIds: [other.worker.id] })).rejects.toMatchObject({ status: 422 });
    await expectStatus(f.ownerApi.patch(f.base).send({ expectedRevision: 0, policy: { schemaVersion: 1, mode: "approval",
      emergencyStop: false, protectedAgentIds: [f.worker.id, f.worker.id] } }), 400);
    await setPolicy(f, { mode: "approval", protectedAgentIds: [f.worker.id] });
    expect((await expectStatus(propose(f, f.managerApi, f.worker.id), 409)).body.details).toMatchObject({ code: "governance_retire_protected" });

    // Built-in agents are protected.
    await db.update(agents).set({ metadata: { paperclipBuiltInAgent: { key: "builtin", featureKeys: [] } } }).where(eq(agents.id, f.helper.id));
    expect((await expectStatus(propose(f, f.managerApi, f.helper.id), 409)).body.details).toMatchObject({ code: "governance_retire_protected" });

    // Objective planners are protected, also when they become planners after approval.
    const g = await seed();
    await setPolicy(g, { mode: "approval" });
    const [goal] = await db.insert(goals).values({ companyId: g.companyId, title: "Objective" }).returning();
    const plannerRow = { goalId: goal.id, companyId: g.companyId, plannerAgentId: g.helper.id, metric: "m", target: 1, progress: 0,
      deadline: new Date(Date.now() + 86_400_000), cooldownMinutes: 60, maxPlanningTasks: 1, ownerUserId: g.owner, revision: 1 };
    await db.insert(governanceObjectives).values(plannerRow);
    expect((await expectStatus(propose(g, g.managerApi, g.helper.id), 409)).body.details).toMatchObject({ code: "governance_retire_planner" });
    const pending = (await expectStatus(propose(g, g.managerApi, g.worker.id), 200)).body;
    await expectStatus(g.ownerApi.post(`/approvals/${pending.approvalId}/approve`).send({}), 200);
    await db.update(governanceObjectives).set({ plannerAgentId: g.worker.id }).where(eq(governanceObjectives.goalId, goal.id));
    expect((await expectStatus(g.ownerApi.post(`${g.base}/requests/${pending.id}/apply`), 409)).body.details)
      .toMatchObject({ code: "governance_retire_planner" });
    expect(await db.select().from(governanceAgentRetirements).where(eq(governanceAgentRetirements.companyId, g.companyId))).toHaveLength(0);

    // Terminated agents and the company's last invokable agent are refused.
    const h = await seed();
    await setPolicy(h, { mode: "approval" });
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, h.helper.id));
    expect((await expectStatus(propose(h, h.managerApi, h.helper.id), 409)).body.details).toMatchObject({ code: "governance_retire_state" });
    await db.update(agents).set({ status: "paused" }).where(and(eq(agents.companyId, h.companyId), eq(agents.name, "Outsider")));
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, h.worker.id));
    // Only the manager can still run work: it may not retire itself.
    expect((await expectStatus(propose(h, h.managerApi, h.manager.id), 409)).body.details).toMatchObject({ code: "governance_retire_last_agent" });
    // A paused agent may still be retired (paused is not changed), while the manager stays available.
    await expectStatus(propose(h, h.managerApi, h.worker.id), 200);
  });

  it("binds approvals to exact params and the native revision, keeps retirement approval-only, and isolates companies", async () => {
    // The owner may pre-authorize soft retirement and reinstatement, but only in Policy autonomy.
    for (const kind of ["agent_soft_retire", "agent_reinstate"]) {
      expect(governancePolicySchema.safeParse({ schemaVersion: 1, mode: "policy_autonomy", emergencyStop: false,
        autoApply: { kinds: [kind] } }).success).toBe(true);
      expect(governancePolicySchema.safeParse({ schemaVersion: 1, mode: "approval", emergencyStop: false,
        autoApply: { kinds: [kind] } }).success).toBe(false);
    }
    const f = await seed();
    await setPolicy(f, { mode: "policy_autonomy", autoApply: { kinds: ["routine_pause"] } });
    const worker = await agentRow(f.worker.id);
    // Even in Policy autonomy, retirement waits for native approval.
    const submitted = (await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send(retireBody(worker.id, worker.lifecycleVersion)), 200)).body;
    expect(submitted).toMatchObject({ state: "awaiting_approval", approvalId: expect.any(String), appliedBy: null });
    expect(await db.select().from(governanceAgentRetirements).where(eq(governanceAgentRetirements.companyId, f.companyId))).toHaveLength(0);

    // Tampered approval payload: refused, nothing applied.
    await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
    const [card] = await db.select().from(approvals).where(eq(approvals.id, submitted.approvalId));
    await db.update(approvals).set({ payload: { ...card.payload, governanceParamsHash: "0".repeat(64) } }).where(eq(approvals.id, card.id));
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 409);
    await db.update(approvals).set({ payload: card.payload }).where(eq(approvals.id, card.id));

    // Native lifecycle drift after approval: refused and the request is closed.
    await db.update(agents).set({ lifecycleVersion: worker.lifecycleVersion + 1 }).where(eq(agents.id, worker.id));
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 409);
    const [closed] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, submitted.id));
    expect(closed).toMatchObject({ appliedAt: null, applyResult: { invalidated: "stale_revision" } });
    expect(await db.select().from(governanceAgentRetirements).where(eq(governanceAgentRetirements.companyId, f.companyId))).toHaveLength(0);

    // Another company's agent cannot reach this company, nor retire its agents from its own company.
    const other = await seed();
    await setPolicy(other, { mode: "approval" });
    await expectStatus(other.managerApi.post(`${f.base}/agent-requests`).send(retireBody(worker.id, worker.lifecycleVersion + 1)), 403);
    await expectStatus(other.managerApi.post(`${other.base}/agent-requests`).send(retireBody(worker.id, worker.lifecycleVersion + 1)), 404);
    // Agents cannot read the owner retirement list.
    await expectStatus(f.managerApi.get(`${f.base}/retirements`), 403);
  });

  it("reports coverage with the live worker-creation flag and never changes it", async () => {
    const f = await seed();
    await expectStatus(f.ownerApi.get(`${f.base}/capabilities`), 403);
    await setPolicy(f, { mode: "approval" });
    let coverage = (await expectStatus(f.ownerApi.get(`${f.base}/capabilities`), 200)).body.coverage;
    expect(coverage).toMatchObject({ workerCreationGoverned: false, assignmentsEnforced: true });
    const byKey = Object.fromEntries(coverage.actions.map((action: { key: string }) => [action.key, action]));
    expect(byKey.worker_creation).toMatchObject({ enforcement: "not_covered", bypasses: [expect.stringContaining("agents:create")] });
    expect(byKey.agent_soft_retire).toMatchObject({ enforcement: "server_boundary" });
    expect(byKey.routine_change).toMatchObject({ enforcement: "approval_gated", bypasses: [expect.stringContaining("PATCH /routines")] });
    expect(byKey.issue_transfer.bypasses[0]).toContain("tasks:assign");
    expect((await db.select().from(companies).where(eq(companies.id, f.companyId)))[0].requireBoardApprovalForNewAgents).toBe(false);

    await db.update(companies).set({ requireBoardApprovalForNewAgents: true }).where(eq(companies.id, f.companyId));
    coverage = (await expectStatus(f.ownerApi.get(`${f.base}/capabilities`), 200)).body.coverage;
    expect(coverage.workerCreationGoverned).toBe(true);
    expect(coverage.actions.find((action: { key: string }) => action.key === "worker_creation").enforcement).toBe("approval_gated");
    expect((await db.select().from(companies).where(eq(companies.id, f.companyId)))[0].requireBoardApprovalForNewAgents).toBe(true);
  });

  const headlessActor = (f: Fixture, agentId: string | null): HeadlessActorContext => ({
    companyId: f.companyId, companyName: "Phase 3B fixture", companyPrefix: "R",
    agentIdentityPolicy: "open_local_profiles", principalType: "local_trusted", userId: agentId ? null : f.owner,
    agentId, agentName: null, agentRole: null, actorProfile: null, scopes: null, isInstanceAdmin: true, responsibleUserId: null,
  } as HeadlessActorContext);

  it("keeps native sweeps running: orphan-blocker recovery and task watchdogs skip a retiring agent", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    await retireWorker(f);
    const issuesSvc = issueService(db);
    // Two orphan blockers: one created by the retiring worker, one by the helper.
    const blocked = await createIssue(f, f.manager.id, "todo");
    const workerBlocker = await createIssue(f, null, "todo");
    const helperBlocker = await createIssue(f, null, "todo");
    await db.update(issues).set({ createdByAgentId: f.worker.id }).where(eq(issues.id, workerBlocker.id));
    await db.update(issues).set({ createdByAgentId: f.helper.id }).where(eq(issues.id, helperBlocker.id));
    await db.insert(issueRelations).values([
      { companyId: f.companyId, issueId: workerBlocker.id, relatedIssueId: blocked.id, type: "blocks" },
      { companyId: f.companyId, issueId: helperBlocker.id, relatedIssueId: blocked.id, type: "blocks" },
    ]);
    const wake = vi.fn(async () => ({ id: randomUUID() }));
    const recovery = recoveryService(db, { enqueueWakeup: wake as never });
    const swept = await recovery.reconcileUnassignedBlockingIssues({ companyId: f.companyId });
    expect(swept).toMatchObject({ assigned: 1, skipped: 1 });
    expect((await issuesSvc.getById(workerBlocker.id))?.assigneeAgentId ?? null).toBeNull();
    expect((await issuesSvc.getById(helperBlocker.id))?.assigneeAgentId).toBe(f.helper.id);
    expect(wake).toHaveBeenCalledTimes(1);

    // Task watchdogs: the retiring watchdog agent is skipped, the other watchdog still triggers.
    const old = new Date(Date.now() - 3_600_000);
    const watchedA = await createIssue(f, f.manager.id, "todo");
    const watchedB = await createIssue(f, f.manager.id, "todo");
    await db.update(issues).set({ createdAt: old }).where(eq(issues.id, watchedA.id));
    await db.update(issues).set({ createdAt: old }).where(eq(issues.id, watchedB.id));
    await db.insert(issueWatchdogs).values([
      { companyId: f.companyId, issueId: watchedA.id, watchdogAgentId: f.worker.id, status: "active" },
      { companyId: f.companyId, issueId: watchedB.id, watchdogAgentId: f.helper.id, status: "active" },
    ]);
    const watched = await taskWatchdogService(db).reconcileTaskWatchdogs({ companyId: f.companyId });
    expect(watched).toMatchObject({ triggered: 1, skipped: 1 });
    expect((await db.select().from(issues).where(eq(issues.assigneeAgentId, f.worker.id)))
      .filter(issue => issue.parentId === watchedA.id)).toHaveLength(0);
    expect((await db.select().from(issues).where(eq(issues.parentId, watchedB.id)))[0]?.assigneeAgentId).toBe(f.helper.id);
  });

  it("refuses a queue claim of new work by a retiring agent but keeps its own tasks claimable", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const held = await createIssue(f, f.worker.id, "todo");
    await retireWorker(f);
    const unassigned = await createIssue(f, null, "todo");
    const worker = headlessActor(f, f.worker.id);
    await expect(claimTask(db, f.companyId, worker, { issueId: unassigned.id })).rejects.toMatchObject(closedReason);
    // Ready pop: nothing unassigned is handed out; with assignee "any" only held work is.
    expect(await claimTask(db, f.companyId, worker, { ready: true })).toBeNull();
    const popped = await claimTask(db, f.companyId, worker, { ready: true, assignee: "any" });
    expect(popped?.issue.id).toBe(held.id);
    const [row] = await db.select().from(issues).where(eq(issues.id, unassigned.id));
    expect(row).toMatchObject({ assigneeAgentId: null, claimHolderAgentId: null, status: "todo" });
    // Disabled governance: native claim behaviour returns.
    await setPolicy(f, { mode: "disabled" });
    expect(await claimTask(db, f.companyId, worker, { issueId: unassigned.id })).not.toBeNull();
  });

  it("lets the owner reinstate directly in any mode, closing pending reinstate requests, as the owner", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const routine = await makeRoutine(f, f.worker.id);
    const { applied } = await retireWorker(f);
    const retirementId = applied.result.retirementId as string;
    const pending = (await expectStatus(f.workerApi.post(`${f.base}/agent-requests`).send({
      action: "agent_reinstate", targetAgentId: f.worker.id, retirementId, idempotencyKey: randomUUID() }), 200)).body;
    // Observe: agent-proposed reinstatement cannot be applied, but the owner's direct path works.
    await setPolicy(f, { mode: "observe" });
    // Agents and other companies' owners cannot use the owner path.
    await expectStatus(f.workerApi.post(`${f.base}/retirements/${retirementId}/reinstate`), 403);
    await expectStatus(f.ownerApi.post(`${f.base}/retirements/${randomUUID()}/reinstate`), 404);
    const result = (await expectStatus(f.ownerApi.post(`${f.base}/retirements/${retirementId}/reinstate`), 200)).body;
    expect(result).toMatchObject({ agentId: f.worker.id, retirementId,
      routinesRestored: [expect.objectContaining({ routineId: routine.routine.id })], routinesSkipped: [] });
    expect((await routineRow(routine.routine.id)).status).toBe("active");
    const [row] = await db.select().from(governanceAgentRetirements).where(eq(governanceAgentRetirements.id, retirementId));
    expect(row).toMatchObject({ state: "reinstated", reinstatedByUserId: f.owner, reinstateRequestId: null });
    const [closed] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, pending.id));
    expect(closed).toMatchObject({ appliedAt: null, applyResult: { invalidated: expect.any(String) } });
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.agent_reinstated")));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "user", actorId: f.owner, details: expect.objectContaining({ source: "owner_direct" }) });
    expect((await createIssue(f, f.worker.id)).assigneeAgentId).toBe(f.worker.id);
    expect((await agentRow(f.worker.id)).status).toBe("idle");
    // Idempotent in effect: a second call is refused and changes nothing.
    await expectStatus(f.ownerApi.post(`${f.base}/retirements/${retirementId}/reinstate`), 409);
  });

  it("never blocks Disabled or the emergency stop on a protected agent that was deleted natively", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval", protectedAgentIds: [f.helper.id] });
    await db.delete(agents).where(eq(agents.id, f.helper.id));
    const stopped = await setPolicy(f, { mode: "approval", emergencyStop: true, protectedAgentIds: [f.helper.id] });
    expect(stopped.policy).toMatchObject({ emergencyStop: true, protectedAgentIds: [f.helper.id] });
    const disabled = await setPolicy(f, { mode: "disabled", protectedAgentIds: [f.helper.id] });
    expect(disabled.policy.mode).toBe("disabled");
    // Newly added unknown ids are still refused.
    await expect(setPolicy(f, { mode: "disabled", protectedAgentIds: [f.helper.id, randomUUID()] })).rejects.toMatchObject({ status: 422 });
  });

  it("gives agents impact counts without task ids and audits derived state changes", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const open = await createIssue(f, f.worker.id, "todo");
    const hidden = await createIssue(f, f.worker.id, "todo");
    await db.update(issues).set({ hiddenAt: new Date() }).where(eq(issues.id, hidden.id));
    const { submitted } = await retireWorker(f);
    const owner = (await expectStatus(f.ownerApi.get(`${f.base}/requests`), 200)).body
      .find((row: { id: string }) => row.id === submitted.id);
    expect(owner.result.openIssues).toMatchObject({ total: 1, hiddenOpenTotal: 1, byStatus: expect.objectContaining({
      todo: { count: 1, issueIds: [open.id], truncated: false } }) });
    const agentView = (await expectStatus(f.managerApi.get(`${f.base}/agent-requests`), 200)).body
      .find((row: { id: string }) => row.id === submitted.id);
    expect(agentView.result.openIssues.byStatus.todo).toEqual({ count: 1 });
    expect(JSON.stringify(agentView.result)).not.toContain(open.id);

    // Visible work closed: still retiring because a hidden open task is held.
    await issueService(db).update(open.id, { status: "done" });
    let listed = (await expectStatus(f.ownerApi.get(`${f.base}/retirements`), 200)).body;
    expect(listed[0].state).toBe("retiring");
    await db.update(issues).set({ status: "cancelled" }).where(eq(issues.id, hidden.id));
    listed = (await expectStatus(f.ownerApi.get(`${f.base}/retirements`), 200)).body;
    expect(listed[0].state).toBe("retired");
    // Reading twice audits the change once.
    await expectStatus(f.ownerApi.get(`${f.base}/retirements`), 200);
    const changes = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.agent_retirement_state_changed")));
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ actorType: "system", entityId: f.worker.id,
      details: expect.objectContaining({ fromState: "retiring", toState: "retired" }) });
  });
});
