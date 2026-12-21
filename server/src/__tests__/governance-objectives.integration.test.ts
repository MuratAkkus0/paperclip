import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { activityLog, agentWakeupRequests, agents, companies, companyMemberships, createDb, issues } from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { governanceRoutes } from "../routes/governance.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { evaluateGovernanceObjective, registerGovernanceObjectiveWork, saveGovernanceObjective } from "../services/governance/objectives.js";
import { GOVERNANCE_PLANNING_ORIGIN } from "../services/governance/objective-notifications.js";
import { saveGovernancePolicy } from "../services/governance/policy.js";
import { goalService } from "../services/goals.js";
import { agentWakesOnItsOwn } from "../services/routine-standing-checks.js";
import { issueService } from "../services/issues.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("governance objective planning", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  const userId = "objective-test-owner";

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-objectives-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Objective fixture", issuePrefix: `GOV${companyId.slice(0, 6)}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: userId, membershipRole: "owner" });
    // Timer heartbeat explicitly off: planning must not depend on a periodic wake.
    const [planner] = await db.insert(agents).values({
      companyId, name: "Planner", status: "idle", adapterType: "process",
      runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0 } },
    }).returning();
    const goal = await goalService(db).create(companyId, { title: "Increase verified outcomes", status: "active" });
    const config = {
      companyId, userId, goalId: goal.id, expectedRevision: 0, plannerAgentId: planner.id,
      metric: "Verified outcomes", target: 10, progress: 1,
      deadline: new Date(Date.now() + 24 * 60 * 60_000).toISOString(),
      holdReason: null, cooldownMinutes: 15, maxPlanningTasks: 2,
    };
    return { companyId, goal, planner, config };
  }

  const enable = (companyId: string) => saveGovernancePolicy(db, {
    companyId, userId, expectedRevision: 0, policy: { schemaVersion: 1, mode: "policy_autonomy", emergencyStop: false },
  });

  const plans = (companyId: string, goalId: string) => db.select().from(issues).where(and(
    eq(issues.companyId, companyId), eq(issues.goalId, goalId), eq(issues.originKind, GOVERNANCE_PLANNING_ORIGIN),
  ));

  /** Records a native wake request the way the heartbeat queue does, without running an agent. */
  const fakeHeartbeat = () => ({
    wakeup: vi.fn(async (agentId: string, opts: { payload?: Record<string, unknown> | null; requestedByActorCompanyId?: string }) => {
      const [agent] = await db.select({ companyId: agents.companyId }).from(agents).where(eq(agents.id, agentId));
      await db.insert(agentWakeupRequests).values({ companyId: agent.companyId, agentId, source: "assignment", payload: opts.payload ?? null });
      return null;
    }),
  });

  const api = (actor: Request["actor"]) => {
    const app = express();
    app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
    app.use(governanceRoutes(db), errorHandler);
    return request(app);
  };

  it("uses the owner route, durable service events and native Task transaction to plan exactly once", async () => {
    const f = await seed();
    const { companyId, userId: _, goalId, ...body } = f.config;
    const owner = api({ type: "board", userId, source: "session", companyIds: [companyId] });
    const agent = api({ type: "agent", agentId: f.planner.id, companyId, source: "agent_jwt" });
    const base = `/companies/${companyId}/governance/objectives`;
    await agent.patch(`${base}/${goalId}`).send(body).expect(403);
    await owner.patch(`${base}/${goalId}`).send(body).expect(200);
    await owner.patch(`${base}/${goalId}`).send(body).expect(409);
    expect(await evaluateGovernanceObjective(db, companyId, goalId)).toMatchObject({ reason: "policy_disabled" });
    const business = await issueService(db).create(companyId, { title: "Verify one outcome", goalId, status: "in_progress", assigneeAgentId: f.planner.id });
    await enable(companyId);

    const onError = vi.fn();
    const heartbeat = fakeHeartbeat();
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError });
    try {
      await registerGovernanceObjectiveWork(db, heartbeat, coordinator, () => true).ready;
      expect(await plans(companyId, goalId)).toHaveLength(0);
      expect(coordinator.nextWakeAt()).toBeNull();
      expect(heartbeat.wakeup).not.toHaveBeenCalled();
      await issueService(db).update(business.id, { status: "done" });
      await vi.waitFor(async () => expect(await plans(companyId, goalId)).toHaveLength(1), { timeout: 4000 });
      const [plan] = await plans(companyId, goalId);
      expect(plan).toMatchObject({ status: "todo", assigneeAgentId: f.planner.id, originId: goalId, responsibleUserId: userId });
      await vi.waitFor(() => expect(heartbeat.wakeup).toHaveBeenCalledTimes(1), { timeout: 4000 });
      expect(heartbeat.wakeup).toHaveBeenCalledWith(f.planner.id, expect.objectContaining({
        source: "assignment", requestedByActorType: "system", payload: expect.objectContaining({ issueId: plan.id }),
      }));
      // Planning ran with the planner's timer heartbeat disabled, and woke it only through the assignment path.
      expect(agentWakesOnItsOwn(f.planner)).toBe(false);
      expect(heartbeat.wakeup.mock.calls.every(([, opts]) => (opts as { source?: string }).source === "assignment")).toBe(true);
      expect(heartbeat.wakeup.mock.calls.some(([, opts]) => (opts as { source?: string }).source === "timer")).toBe(false);
      const [plannerAfter] = await db.select({ runtimeConfig: agents.runtimeConfig }).from(agents).where(eq(agents.id, f.planner.id));
      expect(plannerAfter.runtimeConfig).toEqual({ heartbeat: { enabled: false, intervalSec: 0 } });
      await Promise.all([
        evaluateGovernanceObjective(db, companyId, goalId, { heartbeat }),
        evaluateGovernanceObjective(db, companyId, goalId, { heartbeat }),
      ]);
      expect(await plans(companyId, goalId)).toHaveLength(1);
      expect(heartbeat.wakeup).toHaveBeenCalledTimes(1);
      await issueService(db).update(plan.id, { status: "done" });
      expect(await evaluateGovernanceObjective(db, companyId, goalId)).toMatchObject({ reason: "no_new_progress" });
      expect(await plans(companyId, goalId)).toHaveLength(1);
      expect((await owner.get(base).expect(200)).body).toMatchObject([{ goalId, planningCount: 1, lastPlanningIssueId: plan.id }]);
      const audit = await db.select().from(activityLog).where(and(
        eq(activityLog.companyId, companyId), eq(activityLog.action, "governance.planning_task_created"),
      ));
      expect(audit).toMatchObject([{ actorType: "system", actorId: "governance-objectives", entityId: plan.id }]);
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
    }
    const restarted = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError });
    try {
      await registerGovernanceObjectiveWork(db, heartbeat, restarted, () => true).ready;
      expect(await plans(companyId, goalId)).toHaveLength(1);
      expect(restarted.nextWakeAt()).toBeNull();
      expect(heartbeat.wakeup).toHaveBeenCalledTimes(1);
    } finally {
      await restarted.stop();
    }
  });

  it("keeps external waits and achieved objectives quiet and applies a planning cooldown and limit", async () => {
    const f = await seed();
    const { companyId, goalId } = f.config;
    await enable(companyId);
    await saveGovernanceObjective(db, { ...f.config, holdReason: "external_dependency", maxPlanningTasks: 1 });
    expect(await evaluateGovernanceObjective(db, companyId, goalId)).toMatchObject({ reason: "external_dependency" });
    expect(await plans(companyId, goalId)).toHaveLength(0);
    const blocked = await issueService(db).create(companyId, {
      title: "Waiting for a supplier", status: "blocked", goalId, assigneeAgentId: f.planner.id,
    });
    await saveGovernanceObjective(db, { ...f.config, expectedRevision: 1 });
    expect(await evaluateGovernanceObjective(db, companyId, goalId)).toMatchObject({ reason: "work_blocked" });
    await issueService(db).update(blocked.id, { status: "cancelled" });
    await saveGovernanceObjective(db, { ...f.config, expectedRevision: 2, progress: 10 });
    expect(await evaluateGovernanceObjective(db, companyId, goalId)).toMatchObject({ reason: "objective_inactive" });
    await saveGovernanceObjective(db, { ...f.config, expectedRevision: 3, maxPlanningTasks: 1 });
    // Without a heartbeat this models a crash after the planning task committed but before its wake.
    const outcomes = await Promise.all([evaluateGovernanceObjective(db, companyId, goalId), evaluateGovernanceObjective(db, companyId, goalId)]);
    expect(outcomes.filter(result => result.reason === "planning_created")).toHaveLength(1);
    const [planning] = await plans(companyId, goalId);
    const heartbeat = fakeHeartbeat();
    expect(await evaluateGovernanceObjective(db, companyId, goalId, { heartbeat })).toMatchObject({ reason: "planning_pending" });
    expect(heartbeat.wakeup).toHaveBeenCalledTimes(1);
    expect(heartbeat.wakeup).toHaveBeenCalledWith(f.planner.id, expect.objectContaining({ payload: expect.objectContaining({ issueId: planning.id }) }));
    expect(await evaluateGovernanceObjective(db, companyId, goalId, { heartbeat })).toMatchObject({ reason: "planning_pending" });
    expect(heartbeat.wakeup).toHaveBeenCalledTimes(1);
    await issueService(db).update(planning.id, { status: "done" });
    const limited = await evaluateGovernanceObjective(db, companyId, goalId);
    expect(limited).toMatchObject({ reason: "planning_limit", until: expect.any(Date) });
    expect(await evaluateGovernanceObjective(db, companyId, goalId, { now: new Date(Date.now() + 23 * 60 * 60_000) }))
      .toMatchObject({ reason: "planning_limit" });
    await saveGovernanceObjective(db, { ...f.config, expectedRevision: 4, progress: 2 });
    expect(await evaluateGovernanceObjective(db, companyId, goalId)).toMatchObject({ reason: "planning_cooldown", until: expect.any(Date) });
    expect(await plans(companyId, goalId)).toHaveLength(1);
    await goalService(db).update(goalId, { status: "achieved" });
    expect(await evaluateGovernanceObjective(db, companyId, goalId)).toMatchObject({ reason: "objective_inactive" });

    const other = await seed();
    const { userId: _, companyId: _company, goalId: _goal, ...input } = f.config;
    await api({ type: "board", userId, source: "session", companyIds: [other.companyId] })
      .patch(`/companies/${other.companyId}/governance/objectives/${goalId}`)
      .send(input).expect(404);
  });
});
