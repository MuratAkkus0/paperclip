import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import {
  activityLog, agents, approvals, companies, companyMemberships, createDb, governanceRequests, heartbeatRuns, issueComments, issues,
  routineRevisions, routines, routineTriggers,
} from "@paperclipai/db";
import { createRoutineSchema, governancePolicySchema, type GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { saveGovernancePolicy, getGovernancePolicy } from "../services/governance/policy.js";
import { minimumCronIntervalMs } from "../services/governance/request-kinds.js";
import { issueService } from "../services/issues.js";
import { searchRunnerApi } from "../services/native-runtime/runner-api-catalog.js";
import { routineService } from "../services/routines.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("governance phase 3A: governed routine changes and task transfer", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-phase3a-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Phase 3A fixture", issuePrefix: `Q${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [worker, helper, paused, outsider] = await db.insert(agents).values([
      { companyId, name: "Worker", status: "idle", adapterType: "process", runtimeConfig: off },
      { companyId, name: "Helper", status: "idle", adapterType: "process", runtimeConfig: off },
      { companyId, name: "Paused", status: "paused", adapterType: "process", runtimeConfig: off },
      { companyId, name: "Outsider", status: "idle", adapterType: "process", runtimeConfig: off },
    ]).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: worker.id, status: "running" }).returning();
    const [outsiderRun] = await db.insert(heartbeatRuns).values({ companyId, agentId: outsider.id, status: "running" }).returning();
    const heartbeat = { wakeup: vi.fn(async () => null) };
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db, { heartbeat }), approvalRoutes(db), errorHandler);
      return request(app);
    };
    return {
      companyId, owner, worker, helper, paused, outsider, run, heartbeat,
      base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
      agentApi: api({ type: "agent", agentId: worker.id, runId: run.id, companyId, source: "agent_jwt" } as Request["actor"]),
      outsiderApi: api({ type: "agent", agentId: outsider.id, runId: outsiderRun.id, companyId, source: "agent_jwt" } as Request["actor"]),
      api,
    };
  }

  type Fixture = Awaited<ReturnType<typeof seed>>;

  const setPolicy = async (f: Fixture, policy: Partial<GovernancePolicy>) => {
    const { revision } = await getGovernancePolicy(db, f.companyId);
    return saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "approval", emergencyStop: false, ...policy } as GovernancePolicy });
  };

  async function makeRoutine(f: Fixture, options: { status?: "active" | "paused"; enabled?: boolean; assignee?: string } = {}) {
    const svc = routineService(db, { heartbeat: f.heartbeat });
    const actor = { userId: f.owner, agentId: null, requester: null };
    const routine = await svc.create(f.companyId, createRoutineSchema.parse({
      title: `Routine ${randomUUID().slice(0, 6)}`, description: "Check the queue.", status: options.status ?? "active",
      assigneeAgentId: options.assignee ?? f.worker.id, goalId: null, concurrencyPolicy: "skip_if_active", catchUpPolicy: "skip_missed",
      activityGatePolicy: "always", activityGateScope: "company", variables: [],
    }), actor);
    const { trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule", cronExpression: "0 9 * * *", timezone: "UTC", label: "Daily", enabled: options.enabled ?? true,
    }, actor);
    const [row] = await db.select().from(routines).where(eq(routines.id, routine.id));
    return { routine: row, trigger };
  }

  const revisionsOf = (routineId: string) => db.select().from(routineRevisions).where(eq(routineRevisions.routineId, routineId));
  const approvalOf = async (id: string) => (await db.select().from(approvals).where(eq(approvals.id, id)))[0];

  it("pauses a routine through native approval and owner apply, once, with native revisions recorded", async () => {
    const f = await seed();
    const { routine } = await makeRoutine(f);
    const proposal = { action: "routine_pause", routineId: routine.id, expectedRevisionId: routine.latestRevisionId, idempotencyKey: randomUUID() };
    await f.agentApi.post(`${f.base}/agent-requests`).send(proposal).expect(403); // governance disabled
    await setPolicy(f, { mode: "approval" });
    await f.agentApi.post(`${f.base}/agent-requests`).send({ ...proposal, extra: true }).expect(400);
    await f.agentApi.post(`${f.base}/agent-requests`).send({ ...proposal, action: "agent_terminate" }).expect(400);

    const submitted = (await f.agentApi.post(`${f.base}/agent-requests`).send(proposal).expect(200)).body;
    expect(submitted).toMatchObject({
      action: "routine_pause", state: "awaiting_approval", target: { type: "routine", id: routine.id },
      params: { routineId: routine.id, expectedRevisionId: routine.latestRevisionId }, issueId: null, incidentId: null,
      expectedRevision: routine.latestRevisionId, appliedBy: null,
    });
    expect(submitted.paramsHash).toMatch(/^[0-9a-f]{64}$/);
    const replay = (await f.agentApi.post(`${f.base}/agent-requests`).send(proposal).expect(200)).body;
    expect(replay.id).toBe(submitted.id);
    // The same exact action with a new key is deduplicated while the first is open.
    await f.agentApi.post(`${f.base}/agent-requests`).send({ ...proposal, idempotencyKey: randomUUID() }).expect(409);
    const card = await approvalOf(submitted.approvalId);
    expect(card).toMatchObject({ type: "request_board_approval", status: "pending", requestedByAgentId: f.worker.id });
    expect(card.payload).toMatchObject({ governanceRequestId: submitted.id, governanceParamsHash: submitted.paramsHash,
      expectedRevision: routine.latestRevisionId, policyRevision: submitted.policyRevision });

    await f.agentApi.post(`/approvals/${submitted.approvalId}/approve`).send({}).expect(403);
    await f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`).expect(409);
    await f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}).expect(200);

    // Another company's owner cannot apply it.
    const other = await seed();
    await other.api({ type: "board", userId: other.owner, source: "session", companyIds: [other.companyId] } as Request["actor"])
      .post(`${f.base}/requests/${submitted.id}/apply`).expect(403);

    const before = await revisionsOf(routine.id);
    const apply = () => f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`).expect(200);
    const results = (await Promise.all([apply(), apply()])).map(response => response.body);
    expect(results.map(body => body.state)).toEqual(["succeeded", "succeeded"]);
    const [after] = await db.select().from(routines).where(eq(routines.id, routine.id));
    expect(after.status).toBe("paused");
    expect(after.latestRevisionId).not.toBe(routine.latestRevisionId);
    expect(await revisionsOf(routine.id)).toHaveLength(before.length + 1);
    expect(results[0]).toMatchObject({ appliedBy: { type: "user", id: f.owner },
      preRevisionId: routine.latestRevisionId, postRevisionId: after.latestRevisionId });
    const audit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.request_applied")));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actorType: "user", actorId: f.owner });
    const routineAudit = await db.select().from(activityLog).where(and(eq(activityLog.entityId, routine.id),
      eq(activityLog.action, "routine.revision_created")));
    expect(routineAudit.at(-1)?.details).toMatchObject({ revisionId: after.latestRevisionId, governanceRequestId: submitted.id });

    // Native rollback: restoring the pre-change revision makes the routine active again.
    const restored = await routineService(db).restoreRevision(routine.id, routine.latestRevisionId!, { userId: f.owner, agentId: null, requester: null });
    expect(restored.routine.status).toBe("active");
  });

  it("refuses stale revisions, modified approval payloads, expired requests and foreign routines", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const submit = (routine: typeof routines.$inferSelect, action = "routine_pause") => f.agentApi.post(`${f.base}/agent-requests`)
      .send({ action, routineId: routine.id, expectedRevisionId: routine.latestRevisionId, idempotencyKey: randomUUID() });

    // A routine the agent does not run is not visible, and a stale revision is refused at submit.
    const foreign = await makeRoutine(f, { assignee: f.helper.id });
    await submit(foreign.routine).expect(404);
    const stale = await makeRoutine(f);
    await f.agentApi.post(`${f.base}/agent-requests`).send({ action: "routine_pause", routineId: stale.routine.id,
      expectedRevisionId: randomUUID(), idempotencyKey: randomUUID() }).expect(409);

    // Drift after approval: native edit moves the revision; apply is refused and the request closed.
    const drift = (await submit(stale.routine).expect(200)).body;
    await f.ownerApi.post(`/approvals/${drift.approvalId}/approve`).send({}).expect(200);
    await routineService(db).update(stale.routine.id, { title: "Renamed natively" }, { userId: f.owner, agentId: null });
    await f.ownerApi.post(`${f.base}/requests/${drift.id}/apply`).expect(409);
    const [closed] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, drift.id));
    expect(closed).toMatchObject({ appliedAt: null, applyResult: { invalidated: "stale_revision" } });
    expect((await db.select().from(routines).where(eq(routines.id, stale.routine.id)))[0].status).toBe("active");

    // A modified approval payload no longer matches the exact request.
    const tampered = await makeRoutine(f);
    const changed = (await submit(tampered.routine).expect(200)).body;
    await f.ownerApi.post(`/approvals/${changed.approvalId}/approve`).send({}).expect(200);
    const approved = await approvalOf(changed.approvalId);
    await db.update(approvals).set({ payload: { ...approved.payload, expectedRevision: randomUUID() } }).where(eq(approvals.id, approved.id));
    await f.ownerApi.post(`${f.base}/requests/${changed.id}/apply`).expect(409);
    expect((await db.select().from(routines).where(eq(routines.id, tampered.routine.id)))[0].status).toBe("active");

    // Expiry: the request is closed and its native card is withdrawn through the native cancel.
    const expiring = await makeRoutine(f);
    const old = (await submit(expiring.routine).expect(200)).body;
    await db.update(governanceRequests).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(governanceRequests.id, old.id));
    const listed = (await f.ownerApi.get(`${f.base}/requests`).expect(200)).body as Array<{ id: string; state: string }>;
    expect(listed.find(row => row.id === old.id)?.state).toBe("expired");
    expect((await approvalOf(old.approvalId)).status).toBe("cancelled");
    expect((await approvalOf(old.approvalId)).decidedByUserId).toBeNull();
    await f.ownerApi.post(`/approvals/${old.approvalId}/approve`).send({}).expect(422);
    await f.ownerApi.post(`${f.base}/requests/${old.id}/apply`).expect(409);
    // The closed request no longer blocks a fresh proposal of the same action.
    const fresh = (await submit(expiring.routine).expect(200)).body;
    expect(fresh.id).not.toBe(old.id);

    // A policy save closes open requests and withdraws their cards.
    await setPolicy(f, { mode: "approval" });
    expect((await approvalOf(fresh.approvalId)).status).toBe("cancelled");

    // Another company's agent cannot reach this company's governance routes.
    const other = await seed();
    await other.agentApi.post(`${f.base}/agent-requests`).send({ action: "routine_pause", routineId: expiring.routine.id,
      expectedRevisionId: expiring.routine.latestRevisionId, idempotencyKey: randomUUID() }).expect(403);
    await setPolicy(other, { mode: "approval" });
    await other.agentApi.post(`${other.base}/agent-requests`).send({ action: "routine_pause", routineId: expiring.routine.id,
      expectedRevisionId: expiring.routine.latestRevisionId, idempotencyKey: randomUUID() }).expect(404);
  });

  it("resumes in the safe order so a stale nextRunAt cannot fire, and native restore undoes it", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const svc = routineService(db, { heartbeat: f.heartbeat });
    const { routine, trigger } = await makeRoutine(f, { status: "paused", enabled: true });
    const stale = new Date(Date.now() - 86_400_000);
    await db.update(routineTriggers).set({ nextRunAt: stale }).where(eq(routineTriggers.id, trigger.id));
    const submitted = (await f.agentApi.post(`${f.base}/agent-requests`).send({
      action: "routine_resume", routineId: routine.id, expectedRevisionId: routine.latestRevisionId, idempotencyKey: randomUUID(),
    }).expect(200)).body;
    await f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}).expect(200);
    const now = new Date();
    const applied = (await f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`).expect(200)).body;
    const [after] = await db.select().from(routines).where(eq(routines.id, routine.id));
    const [afterTrigger] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, trigger.id));
    expect(after.status).toBe("active");
    expect(afterTrigger.enabled).toBe(true);
    expect(afterTrigger.nextRunAt!.getTime()).toBeGreaterThan(now.getTime());
    expect(await svc.nextScheduledTriggerAt()).toBeGreaterThan(now.getTime());
    expect(await svc.tickScheduledTriggers(now)).toMatchObject({ triggered: 0 });
    expect(f.heartbeat.wakeup).not.toHaveBeenCalled();
    expect(applied).toMatchObject({ preRevisionId: routine.latestRevisionId, postRevisionId: after.latestRevisionId });

    const restored = await svc.restoreRevision(routine.id, applied.preRevisionId, { userId: f.owner, agentId: null, requester: null });
    expect(restored.routine.status).toBe("paused");
  });

  it("keeps the proposal discoverable through native search_api", () => {
    for (const query of ["propose governance routine pause", "governance transfer task proposal", "governance routine schedule proposal"]) {
      const operations = searchRunnerApi({ query }).results.map(row => `${row.method} ${row.path}`);
      expect(operations).toContain("POST /api/companies/{companyId}/governance/agent-requests");
    }
  });

  it("changes a schedule within the policy floor and keeps the trigger's enabled state", async () => {
    expect(minimumCronIntervalMs("*/5 * * * *", "UTC")).toBe(5 * 60_000);
    expect(minimumCronIntervalMs("0 9 * * *", "Europe/Berlin")).toBeGreaterThanOrEqual(23 * 3_600_000);
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const { routine, trigger } = await makeRoutine(f, { enabled: false });
    const propose = (cronExpression: string, extra: Record<string, unknown> = {}) => f.agentApi.post(`${f.base}/agent-requests`).send({
      action: "routine_set_schedule", routineId: routine.id, triggerId: trigger.id, cronExpression,
      expectedRevisionId: routine.latestRevisionId, idempotencyKey: randomUUID(), ...extra,
    });
    const floor = await propose("*/5 * * * *").expect(422);
    expect(floor.body.details).toMatchObject({ code: "governance_schedule_floor", minScheduleIntervalMinutes: 15 });
    await propose("not a cron").expect(422);
    await propose("0 10 * * *", { timezone: "Not/AZone" }).expect(422);
    await propose("0 10 * * *", { triggerId: randomUUID() }).expect(404);
    // An owner-set floor is honoured.
    await setPolicy(f, { mode: "approval", routines: { minScheduleIntervalMinutes: 120 } });
    await propose("0 * * * *").expect(422);

    const submitted = (await propose("30 7 * * 1-5", { timezone: "Europe/Berlin" }).expect(200)).body;
    expect(submitted.params).toMatchObject({ cronExpression: "30 7 * * 1-5", timezone: "Europe/Berlin", triggerId: trigger.id });
    await f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}).expect(200);
    const applied = (await f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`).expect(200)).body;
    const [afterTrigger] = await db.select().from(routineTriggers).where(eq(routineTriggers.id, trigger.id));
    expect(afterTrigger).toMatchObject({ cronExpression: "30 7 * * 1-5", timezone: "Europe/Berlin", enabled: false });
    const [after] = await db.select().from(routines).where(eq(routines.id, routine.id));
    expect(applied).toMatchObject({ state: "succeeded", preRevisionId: routine.latestRevisionId, postRevisionId: after.latestRevisionId });
  });

  it("transfers a todo task once, wakes the target once, and refuses unsafe transfers", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const create = (status = "todo") => issueService(db).create(f.companyId, { title: `Task ${randomUUID().slice(0, 6)}`, status,
      assigneeAgentId: f.worker.id });
    const status = async (pending: Promise<request.Response>, code: number) => {
      const response = await pending;
      expect(response.status, JSON.stringify(response.body)).toBe(code);
      return response;
    };
    const propose = async (issue: { id: string }, toAgentId = f.helper.id) => {
      const [current] = await db.select({ statusVersion: issues.statusVersion }).from(issues).where(eq(issues.id, issue.id));
      return f.agentApi.post(`${f.base}/agent-requests`).send({ action: "issue_transfer", issueId: issue.id, toAgentId,
        expectedStatusVersion: current.statusVersion, idempotencyKey: randomUUID() });
    };

    const pausedTarget = await create();
    expect((await status(propose(pausedTarget, f.paused.id), 409)).body.details).toMatchObject({ code: "governance_transfer_target" });
    const review = await create();
    await db.update(issues).set({ status: "in_review" }).where(eq(issues.id, review.id));
    expect((await status(propose(review), 409)).body.details).toMatchObject({ code: "governance_transfer_state" });
    const running = await create();
    await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.worker.id, status: "queued", issueId: running.id });
    expect((await status(propose(running), 409)).body.details).toMatchObject({ code: "governance_transfer_active_run" });
    const chat = await create();
    await db.update(issues).set({ conversationAgentId: f.worker.id, conversationUserId: f.owner, conversationState: "active" })
      .where(eq(issues.id, chat.id));
    expect((await status(propose(chat), 409)).body.details).toMatchObject({ code: "governance_transfer_conversation" });
    // A task the agent neither runs nor created is not visible.
    const foreign = await issueService(db).create(f.companyId, { title: "Not mine", status: "todo", assigneeAgentId: f.helper.id });
    await status(propose(foreign, f.outsider.id), 404);

    const task = await create();
    const submitted = (await status(propose(task), 200)).body;
    expect(submitted).toMatchObject({ action: "issue_transfer", target: { type: "issue", id: task.id }, issueId: task.id,
      params: { issueId: task.id, toAgentId: f.helper.id, expectedStatusVersion: task.statusVersion } });
    await f.agentApi.post(`/approvals/${submitted.approvalId}/approve`).send({}).expect(403);
    await f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}).expect(200);
    const apply = () => f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`).expect(200);
    expect((await Promise.all([apply(), apply()])).map(response => response.body.state)).toEqual(["succeeded", "succeeded"]);
    const [moved] = await db.select().from(issues).where(eq(issues.id, task.id));
    expect(moved).toMatchObject({ assigneeAgentId: f.helper.id, assigneeUserId: null, status: "todo" });
    expect(moved.statusVersion).toBeGreaterThan(task.statusVersion);
    expect(f.heartbeat.wakeup).toHaveBeenCalledTimes(1);
    expect(f.heartbeat.wakeup).toHaveBeenCalledWith(f.helper.id, expect.objectContaining({
      source: "assignment", reason: "issue_assigned", payload: expect.objectContaining({ issueId: task.id }),
    }));
    const comments = await db.select().from(issueComments).where(eq(issueComments.issueId, task.id));
    expect(comments.some(comment => comment.body.includes(submitted.id))).toBe(true);
    const reassigned = await db.select().from(activityLog).where(and(eq(activityLog.entityId, task.id), eq(activityLog.action, "issue.reassigned")));
    expect(reassigned).toHaveLength(1);
    expect(reassigned[0]).toMatchObject({ actorType: "user", actorId: f.owner,
      details: expect.objectContaining({ source: "governance", previousAssigneeAgentId: f.worker.id }) });

    // Drift after approval refuses the apply and changes nothing.
    const later = await create();
    const pending = (await status(propose(later), 200)).body;
    await f.ownerApi.post(`/approvals/${pending.approvalId}/approve`).send({}).expect(200);
    await db.update(issues).set({ statusVersion: later.statusVersion + 1 }).where(eq(issues.id, later.id));
    await f.ownerApi.post(`${f.base}/requests/${pending.id}/apply`).expect(409);
    expect((await db.select().from(issues).where(eq(issues.id, later.id)))[0].assigneeAgentId).toBe(f.worker.id);
    expect(f.heartbeat.wakeup).toHaveBeenCalledTimes(1);
  });

  it("re-runs the owner tasks:assign check at apply and wakes like native reassignment", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const create = async (status: "todo" | "in_progress" | "blocked") => {
      const issue = await issueService(db).create(f.companyId, { title: `Task ${randomUUID().slice(0, 6)}`, status: "todo",
        assigneeAgentId: f.worker.id });
      if (status !== "todo") await db.update(issues).set({ status }).where(eq(issues.id, issue.id));
      return issue;
    };
    const propose = async (issue: { id: string }, toAgentId = f.helper.id) => {
      const [current] = await db.select({ statusVersion: issues.statusVersion }).from(issues).where(eq(issues.id, issue.id));
      const response = await f.agentApi.post(`${f.base}/agent-requests`).send({ action: "issue_transfer", issueId: issue.id,
        toAgentId, expectedStatusVersion: current.statusVersion, idempotencyKey: randomUUID() });
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body as { id: string; approvalId: string };
    };

    // The target is a protected agent, so native reassignment needs an explicit tasks:assign grant.
    // An owner without it (not local_implicit, not instance admin) approves; apply is refused and nothing changes.
    const [protectedAgent] = await db.insert(agents).values({ companyId: f.companyId, name: "Protected", status: "idle",
      adapterType: "process", runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0 } },
      permissions: { authorizationPolicy: { assignmentPolicy: { mode: "protected" } } } }).returning();
    const limitedOwner = `limited-${f.companyId.slice(0, 8)}`;
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "user", principalId: limitedOwner, membershipRole: "owner" });
    const limitedApi = f.api({ type: "board", userId: limitedOwner, source: "session", companyIds: [f.companyId],
      memberships: [{ companyId: f.companyId, membershipRole: "owner", status: "active" }] } as Request["actor"]);
    const guarded = await create("todo");
    const refused = await propose(guarded, protectedAgent.id);
    const approve = await limitedApi.post(`/approvals/${refused.approvalId}/approve`).send({});
    expect(approve.status, JSON.stringify(approve.body)).toBe(200);
    const denied = await limitedApi.post(`${f.base}/requests/${refused.id}/apply`);
    expect(denied.status, JSON.stringify(denied.body)).toBe(403);
    const [unchanged] = await db.select().from(issues).where(eq(issues.id, guarded.id));
    expect(unchanged).toMatchObject({ assigneeAgentId: f.worker.id, status: "todo", statusVersion: guarded.statusVersion });
    expect(f.heartbeat.wakeup).not.toHaveBeenCalled();

    // An in_progress task with no run moves to todo, as in the native reassign_task, and the target wakes.
    const active = await create("in_progress");
    const moving = await propose(active);
    await f.ownerApi.post(`/approvals/${moving.approvalId}/approve`).send({}).expect(200);
    await f.ownerApi.post(`${f.base}/requests/${moving.id}/apply`).expect(200);
    expect((await db.select().from(issues).where(eq(issues.id, active.id)))[0])
      .toMatchObject({ assigneeAgentId: f.helper.id, status: "todo" });
    expect(f.heartbeat.wakeup).toHaveBeenCalledTimes(1);

    // A blocked task keeps its status and, like the native PATCH reassignment, wakes the new assignee.
    const blocked = await create("blocked");
    const parked = await propose(blocked);
    await f.ownerApi.post(`/approvals/${parked.approvalId}/approve`).send({}).expect(200);
    await f.ownerApi.post(`${f.base}/requests/${parked.id}/apply`).expect(200);
    expect((await db.select().from(issues).where(eq(issues.id, blocked.id)))[0])
      .toMatchObject({ assigneeAgentId: f.helper.id, status: "blocked" });
    expect(f.heartbeat.wakeup).toHaveBeenCalledTimes(2);
    expect(f.heartbeat.wakeup).toHaveBeenLastCalledWith(f.helper.id, expect.objectContaining({
      reason: "issue_assigned", payload: expect.objectContaining({ issueId: blocked.id }),
    }));
  });

  it("auto-applies an allowlisted routine pause in policy autonomy as an audited system action, within bounds", async () => {
    expect(governancePolicySchema.safeParse({ schemaVersion: 1, mode: "approval", emergencyStop: false,
      autoApply: { kinds: ["routine_pause"] } }).success).toBe(false);
    // Every kind but the approval-free recovery cancel can be pre-authorized in Policy autonomy.
    expect(governancePolicySchema.safeParse({ schemaVersion: 1, mode: "policy_autonomy", emergencyStop: false,
      autoApply: { kinds: ["routine_resume"] } }).success).toBe(true);
    expect(governancePolicySchema.safeParse({ schemaVersion: 1, mode: "policy_autonomy", emergencyStop: false,
      autoApply: { kinds: ["cancel_provider_recovery"] } }).success).toBe(false);
    const f = await seed();
    await f.ownerApi.patch(f.base).send({ expectedRevision: 0, policy: { schemaVersion: 1, mode: "approval", emergencyStop: false,
      autoApply: { kinds: ["routine_pause"] } } }).expect(400);
    const pause = (routine: typeof routines.$inferSelect) => f.agentApi.post(`${f.base}/agent-requests`)
      .send({ action: "routine_pause", routineId: routine.id, expectedRevisionId: routine.latestRevisionId, idempotencyKey: randomUUID() });

    // Not allowlisted: Policy autonomy alone still goes through native approval.
    await setPolicy(f, { mode: "policy_autonomy" });
    const notListed = await makeRoutine(f);
    expect((await pause(notListed.routine).expect(200)).body).toMatchObject({ state: "awaiting_approval", approvalId: expect.any(String) });

    const policy = await setPolicy(f, { mode: "policy_autonomy", autoApply: { kinds: ["routine_pause"], dailyLimit: 1 } });
    const approvalsBefore = await db.select().from(approvals).where(eq(approvals.companyId, f.companyId));
    const auto = await makeRoutine(f);
    const applied = (await pause(auto.routine).expect(200)).body;
    expect(applied).toMatchObject({ state: "succeeded", approvalId: null, appliedBy: { type: "system", id: "governance-requests" },
      preRevisionId: auto.routine.latestRevisionId });
    const [after] = await db.select().from(routines).where(eq(routines.id, auto.routine.id));
    expect(after.status).toBe("paused");
    expect(applied.postRevisionId).toBe(after.latestRevisionId);
    expect(await db.select().from(approvals).where(eq(approvals.companyId, f.companyId))).toHaveLength(approvalsBefore.length);
    const [audit] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.request_auto_applied")));
    expect(audit).toMatchObject({ actorType: "system", actorId: "governance-requests",
      details: expect.objectContaining({ accountableUserId: f.owner, policyRevision: policy.revision, requestedByAgentId: f.worker.id }) });
    const [revision] = await db.select().from(routineRevisions).where(eq(routineRevisions.id, after.latestRevisionId!));
    expect(revision).toMatchObject({ createdByUserId: null, createdByAgentId: null });

    // Daily cap reached: the next pause falls back to native approval.
    const capped = await makeRoutine(f);
    expect((await pause(capped.routine).expect(200)).body).toMatchObject({ state: "awaiting_approval", approvalId: expect.any(String) });
    expect((await db.select().from(routines).where(eq(routines.id, capped.routine.id)))[0].status).toBe("active");

    // A routine the agent does not run is refused outright.
    const notOwned = await makeRoutine(f, { assignee: f.helper.id });
    await pause(notOwned.routine).expect(404);

    // Emergency stop refuses proposals.
    await setPolicy(f, { mode: "policy_autonomy", emergencyStop: true, autoApply: { kinds: ["routine_pause"] } });
    const stopped = await makeRoutine(f);
    await pause(stopped.routine).expect(403);
    expect((await db.select().from(routines).where(eq(routines.id, stopped.routine.id)))[0].status).toBe("active");

    // The authorizing owner is no longer an active owner: no automatic apply.
    const g = await seed();
    await setPolicy(g, { mode: "policy_autonomy", autoApply: { kinds: ["routine_pause"] } });
    await db.update(companyMemberships).set({ status: "suspended" }).where(and(eq(companyMemberships.companyId, g.companyId),
      eq(companyMemberships.principalId, g.owner)));
    const orphan = await makeRoutine(g);
    const fallback = (await g.agentApi.post(`${g.base}/agent-requests`).send({ action: "routine_pause", routineId: orphan.routine.id,
      expectedRevisionId: orphan.routine.latestRevisionId, idempotencyKey: randomUUID() }).expect(200)).body;
    expect(fallback).toMatchObject({ state: "awaiting_approval" });
    expect((await db.select().from(routines).where(eq(routines.id, orphan.routine.id)))[0].status).toBe("active");
  });
});
