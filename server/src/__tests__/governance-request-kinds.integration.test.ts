import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  activityLog, agents, approvals, companies, companyMemberships, createDb, governancePolicyRevisions, governanceRequests, heartbeatRuns,
  routines,
} from "@paperclipai/db";
import {
  createRoutineSchema, governanceAgentPolicySchema, governancePolicyPreviewSchema, governanceRequestCheckSchema, type GovernancePolicy,
} from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { routineService } from "../services/routines.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

/** Owner per-kind rules (policy.requestKinds, spec 5.1): allowed action kinds and authorized requester roles. */
describe("governance request kind rules", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-request-kinds-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Request kinds fixture", issuePrefix: `K${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [worker, engineer] = await db.insert(agents).values([
      { companyId, name: "Worker", role: "general", status: "idle", adapterType: "process", runtimeConfig: off },
      { companyId, name: "Engineer", role: "engineer", status: "idle", adapterType: "process", runtimeConfig: off },
    ]).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: worker.id, status: "running" }).returning();
    const [engineerRun] = await db.insert(heartbeatRuns).values({ companyId, agentId: engineer.id, status: "running" }).returning();
    const heartbeat = { wakeup: vi.fn(async () => null) };
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db, { heartbeat }), approvalRoutes(db), errorHandler);
      return request(app);
    };
    return {
      companyId, owner, worker, engineer, heartbeat,
      base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
      workerApi: api({ type: "agent", agentId: worker.id, runId: run.id, companyId, source: "agent_jwt" } as Request["actor"]),
      engineerApi: api({ type: "agent", agentId: engineer.id, runId: engineerRun.id, companyId, source: "agent_jwt" } as Request["actor"]),
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const policyOf = (policy: Partial<GovernancePolicy>) =>
    ({ schemaVersion: 1, mode: "approval", emergencyStop: false, ...policy }) as GovernancePolicy;

  const setPolicy = async (f: Fixture, policy: Partial<GovernancePolicy>) => {
    const { revision } = await getGovernancePolicy(db, f.companyId);
    return saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision, policy: policyOf(policy) });
  };

  async function makeRoutine(f: Fixture, assignee: string) {
    const svc = routineService(db, { heartbeat: f.heartbeat });
    const routine = await svc.create(f.companyId, createRoutineSchema.parse({
      title: `Routine ${randomUUID().slice(0, 6)}`, description: "Check the queue.", status: "active",
      assigneeAgentId: assignee, goalId: null, concurrencyPolicy: "skip_if_active", catchUpPolicy: "skip_missed",
      activityGatePolicy: "always", activityGateScope: "company", variables: [],
    }), { userId: f.owner, agentId: null });
    return (await db.select().from(routines).where(eq(routines.id, routine.id)))[0]!;
  }

  const pause = (routine: typeof routines.$inferSelect) =>
    ({ action: "routine_pause", routineId: routine.id, expectedRevisionId: routine.latestRevisionId, idempotencyKey: randomUUID() });

  async function check(api: Fixture["workerApi"], f: Fixture, body: Record<string, unknown>) {
    return governanceRequestCheckSchema.parse((await api.post(`${f.base}/agent-requests/check`).send(body).expect(200)).body);
  }

  async function agentKind(api: Fixture["workerApi"], f: Fixture, kind: string) {
    const policy = governanceAgentPolicySchema.parse((await api.get(`${f.base}/agent-policy`).expect(200)).body);
    return policy.kinds.find(entry => entry.kind === kind)!;
  }

  it("keeps today's behaviour when the field is absent or the kind is not listed", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const routine = await makeRoutine(f, f.worker.id);
    expect(await check(f.workerApi, f, pause(routine))).toMatchObject({ outcome: "requires_human_approval", submitStatus: 200 });
    expect(await agentKind(f.workerApi, f, "routine_pause")).toMatchObject({ available: true, unavailableReason: null });
    // A rule for another kind leaves routine_pause unchanged.
    await setPolicy(f, { mode: "approval", requestKinds: { issue_transfer: { allowed: false } } });
    expect(await check(f.workerApi, f, pause(routine))).toMatchObject({ outcome: "requires_human_approval", submitStatus: 200 });
    await f.workerApi.post(`${f.base}/agent-requests`).send(pause(routine)).expect(200);
    expect(await agentKind(f.workerApi, f, "routine_pause")).toMatchObject({ available: true });
    expect(await agentKind(f.workerApi, f, "issue_transfer")).toMatchObject({ available: false, unavailableReason: "governance_kind_not_allowed" });
    // An empty rule (no allowed, no roles) refuses nothing.
    await setPolicy(f, { mode: "approval", requestKinds: { routine_pause: {} } });
    expect(await check(f.workerApi, f, pause(routine))).toMatchObject({ outcome: "requires_human_approval", submitStatus: 200 });
  });

  it("refuses a disallowed kind at check and submit with governance_kind_not_allowed, writing nothing", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval", requestKinds: { routine_pause: { allowed: false } } });
    const routine = await makeRoutine(f, f.worker.id);
    const result = await check(f.workerApi, f, pause(routine));
    expect(result).toMatchObject({ outcome: "denied", submitStatus: 403, kind: "routine_pause" });
    expect(result.reasons[0]).toMatchObject({ code: "governance_kind_not_allowed" });
    const submit = await f.workerApi.post(`${f.base}/agent-requests`).send(pause(routine)).expect(403);
    expect(submit.body.details).toMatchObject({ code: "governance_kind_not_allowed" });
    expect(await db.select().from(governanceRequests).where(eq(governanceRequests.companyId, f.companyId))).toHaveLength(0);
    // allowed: true is the same as no rule.
    await setPolicy(f, { mode: "approval", requestKinds: { routine_pause: { allowed: true } } });
    expect(await check(f.workerApi, f, pause(routine))).toMatchObject({ outcome: "requires_human_approval" });
  });

  it("narrows requesters by exact native role, never widening the per-target proposer scope", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval", requestKinds: { routine_pause: { requesterRoles: ["engineer"] } } });
    const workerRoutine = await makeRoutine(f, f.worker.id);
    const engineerRoutine = await makeRoutine(f, f.engineer.id);
    const refused = await check(f.workerApi, f, pause(workerRoutine));
    expect(refused).toMatchObject({ outcome: "denied", submitStatus: 403 });
    expect(refused.reasons[0]).toMatchObject({ code: "governance_requester_role_not_allowed" });
    const submit = await f.workerApi.post(`${f.base}/agent-requests`).send(pause(workerRoutine)).expect(403);
    expect(submit.body.details).toMatchObject({ code: "governance_requester_role_not_allowed" });
    expect(await agentKind(f.workerApi, f, "routine_pause"))
      .toMatchObject({ available: false, unavailableReason: "governance_requester_role_not_allowed" });
    // The listed roles are not shown to agents.
    expect(JSON.stringify((await f.workerApi.get(`${f.base}/agent-policy`).expect(200)).body)).not.toContain("engineer");
    // The engineer may propose for its own routine, but the role does not widen scope to the worker's routine.
    expect(await agentKind(f.engineerApi, f, "routine_pause")).toMatchObject({ available: true });
    expect(await check(f.engineerApi, f, pause(engineerRoutine))).toMatchObject({ outcome: "requires_human_approval", submitStatus: 200 });
    expect(await check(f.engineerApi, f, pause(workerRoutine))).toMatchObject({ outcome: "denied", submitStatus: 404 });
    // Matching is exact: a different case is not the same role.
    await setPolicy(f, { mode: "approval", requestKinds: { routine_pause: { requesterRoles: ["Engineer"] } } });
    expect((await check(f.engineerApi, f, pause(engineerRoutine))).reasons[0]).toMatchObject({ code: "governance_requester_role_not_allowed" });
  });

  it("reports the kind rule before the daily cap in agent-policy, the same order as submit", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    for (let i = 0; i < 5; i += 1)
      await f.workerApi.post(`${f.base}/agent-requests`).send(pause(await makeRoutine(f, f.worker.id))).expect(200);
    await setPolicy(f, { mode: "approval", requestKinds: { routine_pause: { allowed: false } } });
    const policy = governanceAgentPolicySchema.parse((await f.workerApi.get(`${f.base}/agent-policy`).expect(200)).body);
    expect(policy.caps.dailyProposalsLeft).toBe(0);
    expect(policy.kinds.find(entry => entry.kind === "routine_pause"))
      .toMatchObject({ available: false, unavailableReason: "governance_kind_not_allowed" });
    expect(policy.kinds.find(entry => entry.kind === "issue_transfer"))
      .toMatchObject({ available: false, unavailableReason: "governance_daily_proposal_limit" });
    const submit = await f.workerApi.post(`${f.base}/agent-requests`).send(pause(await makeRoutine(f, f.worker.id))).expect(403);
    expect(submit.body.details).toMatchObject({ code: "governance_kind_not_allowed" });
  });

  it("re-checks the rules at apply: a disabled kind closes the request, a role mismatch refuses without closing", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval", requestKinds: { routine_pause: { requesterRoles: ["engineer"] } } });
    const routine = await makeRoutine(f, f.engineer.id);
    const submitted = (await f.engineerApi.post(`${f.base}/agent-requests`).send(pause(routine)).expect(200)).body;
    await f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}).expect(200);
    // The agent's native role changed after approval: refused, the request stays open.
    await db.update(agents).set({ role: "general" }).where(eq(agents.id, f.engineer.id));
    const roleRefusal = await f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`).expect(403);
    expect(roleRefusal.body.details).toMatchObject({ code: "governance_requester_role_not_allowed" });
    const [stillOpen] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, submitted.id));
    expect(stillOpen).toMatchObject({ appliedAt: null, invalidatedAt: null });

    // The kind is disabled in the current revision (written in place here: a normal save already closes every open
    // request, so this exercises the apply re-check itself).
    await db.update(agents).set({ role: "engineer" }).where(eq(agents.id, f.engineer.id));
    const [latest] = await db.select().from(governancePolicyRevisions).where(eq(governancePolicyRevisions.companyId, f.companyId))
      .orderBy(desc(governancePolicyRevisions.revision)).limit(1);
    await db.update(governancePolicyRevisions).set({ policy: policyOf({ mode: "approval", requestKinds: { routine_pause: { allowed: false } } }) })
      .where(and(eq(governancePolicyRevisions.companyId, f.companyId), eq(governancePolicyRevisions.revision, latest!.revision)));
    const kindRefusal = await f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`).expect(403);
    expect(kindRefusal.body.details).toMatchObject({ code: "governance_kind_not_allowed" });
    const [closed] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, submitted.id));
    expect(closed!.appliedAt).toBeNull();
    expect(closed!.invalidatedAt).not.toBeNull();
    expect((await db.select().from(routines).where(eq(routines.id, routine.id)))[0]!.status).toBe("active");
    // Closed for good.
    await f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`).expect(409);
  });

  it("refuses unknown kind keys with 422 on save, reports them in the preview, and audits a non-identifying summary", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const { revision } = await getGovernancePolicy(db, f.companyId);
    const unknown = policyOf({ mode: "approval", requestKinds: { agent_terminate: { allowed: false } } });
    const saved = await f.ownerApi.patch(`${f.base}`).send({ expectedRevision: revision, policy: unknown }).expect(422);
    expect(saved.body.details).toMatchObject({ unknownKinds: ["agent_terminate"] });
    const preview = governancePolicyPreviewSchema.parse((await f.ownerApi.post(`${f.base}/policy/preview`)
      .send({ expectedRevision: revision, policy: unknown }).expect(200)).body);
    expect(preview.valid).toBe(false);
    expect(preview.issues).toEqual([expect.objectContaining({ code: "unknown_request_kinds", path: "requestKinds",
      details: { unknownKinds: ["agent_terminate"] } })]);
    // Duplicate roles are a schema error.
    await f.ownerApi.patch(`${f.base}`).send({ expectedRevision: revision,
      policy: policyOf({ requestKinds: { routine_pause: { requesterRoles: ["a", "a"] } } }) }).expect(400);

    await f.ownerApi.patch(`${f.base}`).send({ expectedRevision: revision,
      policy: policyOf({ mode: "approval", requestKinds: { routine_pause: { requesterRoles: ["engineer", "qa"] }, worker_hire: { allowed: false } } }) })
      .expect(200);
    const [audit] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.policy_revised"))).orderBy(desc(activityLog.createdAt)).limit(1);
    expect(audit!.details).toMatchObject({
      requestKinds: [
        { kind: "routine_pause", allowed: true, requesterRoleCount: 2 },
        { kind: "worker_hire", allowed: false, requesterRoleCount: 0 },
      ],
      requestKindsChanged: true,
    });
    expect(JSON.stringify(audit!.details)).not.toContain("engineer");
  });

  it("leaves the audit details without requestKinds when no revision has the field", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const rows = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.policy_revised")));
    expect(rows).toHaveLength(1);
    expect(rows[0]!.details).not.toHaveProperty("requestKinds");
    expect(rows[0]!.details).not.toHaveProperty("requestKindsChanged");
  });

  it("changes nothing while governance is disabled", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "disabled", requestKinds: { routine_pause: { allowed: false } } });
    const routine = await makeRoutine(f, f.worker.id);
    const result = await check(f.workerApi, f, pause(routine));
    expect(result).toMatchObject({ outcome: "disabled", submitStatus: 403 });
    expect(result.reasons.map(reason => reason.code)).toEqual(["governance_disabled"]);
    const submit = await f.workerApi.post(`${f.base}/agent-requests`).send(pause(routine)).expect(403);
    expect(submit.body.details).toMatchObject({ code: "governance_disabled" });
    await f.workerApi.get(`${f.base}/agent-policy`).expect(403);
    const count = (await db.select({ n: sql<number>`count(*)::int` }).from(approvals).where(eq(approvals.companyId, f.companyId)))[0]!.n;
    expect(count).toBe(0);
  });
});
