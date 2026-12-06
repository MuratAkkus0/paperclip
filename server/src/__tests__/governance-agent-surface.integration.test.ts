import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, eq, sql } from "drizzle-orm";
import {
  activityLog, agents, approvals, companies, companyMemberships, costEvents, createDb, governanceLessons, governanceRequests, heartbeatRuns,
  issueRecoveryActions, issues, routines,
} from "@paperclipai/db";
import {
  createRoutineSchema, GOVERNANCE_REQUEST_ACTIONS, governanceAgentCapabilitiesSchema, governanceAgentPolicySchema,
  governancePerformanceSchema, governanceRequestCheckSchema, type GovernancePolicy,
} from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { governanceRoutes } from "../routes/governance.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { routineService } from "../services/routines.js";
import { NATIVE_PROVIDER_USAGE_LIMIT } from "../services/native-runtime/provider-limit-resume.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("governance agent tool surface: dry-run check, effective policy, capabilities and metrics", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-agent-surface-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Agent surface fixture", issuePrefix: `S${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [worker] = await db.insert(agents).values({ companyId, name: "Worker", status: "idle", adapterType: "process", runtimeConfig: off }).returning();
    const [report, peer] = await db.insert(agents).values([
      { companyId, name: "Report", status: "idle", adapterType: "process", runtimeConfig: off, reportsTo: worker.id },
      { companyId, name: "Peer", status: "idle", adapterType: "process", runtimeConfig: off },
    ]).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: worker.id, status: "running" }).returning();
    const [reportRun] = await db.insert(heartbeatRuns).values({ companyId, agentId: report.id, status: "running" }).returning();
    const heartbeat = { wakeup: vi.fn(async () => null) };
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db, { heartbeat }), errorHandler);
      return request(app);
    };
    return {
      companyId, owner, worker, report, peer, run, heartbeat, api,
      base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
      agentApi: api({ type: "agent", agentId: worker.id, runId: run.id, companyId, source: "agent_jwt" } as Request["actor"]),
      reportApi: api({ type: "agent", agentId: report.id, runId: reportRun.id, companyId, source: "agent_jwt" } as Request["actor"]),
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const setPolicy = async (f: Fixture, policy: Partial<GovernancePolicy>) => {
    const { revision } = await getGovernancePolicy(db, f.companyId);
    return saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "approval", emergencyStop: false, ...policy } as GovernancePolicy });
  };

  async function makeRoutine(f: Fixture, assignee = f.worker.id) {
    const svc = routineService(db, { heartbeat: f.heartbeat });
    const actor = { userId: f.owner, agentId: null };
    const routine = await svc.create(f.companyId, createRoutineSchema.parse({
      title: `Routine ${randomUUID().slice(0, 6)}`, description: "Check the queue.", status: "active",
      assigneeAgentId: assignee, goalId: null, concurrencyPolicy: "skip_if_active", catchUpPolicy: "skip_missed",
      activityGatePolicy: "always", activityGateScope: "company", variables: [],
    }), actor);
    const [row] = await db.select().from(routines).where(eq(routines.id, routine.id));
    return row;
  }

  /** Rows a check must never write: requests, approvals and activity of the company. */
  async function footprint(companyId: string) {
    const count = async (table: typeof governanceRequests | typeof approvals | typeof activityLog) =>
      (await db.select({ n: sql<number>`count(*)::int` }).from(table).where(eq(table.companyId, companyId)))[0]!.n;
    return { requests: await count(governanceRequests), approvals: await count(approvals), activity: await count(activityLog) };
  }

  /** Runs check, then submit with the same body, and asserts the check predicted the submit. */
  async function checkThenSubmit(f: Fixture, body: Record<string, unknown>, agentApi = f.agentApi) {
    const before = await footprint(f.companyId);
    const check = governanceRequestCheckSchema.parse((await agentApi.post(`${f.base}/agent-requests/check`).send(body).expect(200)).body);
    expect(await footprint(f.companyId)).toEqual(before);
    const submit = await agentApi.post(`${f.base}/agent-requests`).send(body);
    expect(submit.status, JSON.stringify({ check, submit: submit.body })).toBe(check.submitStatus);
    return { check, submit };
  }

  const pause = (routine: typeof routines.$inferSelect, idempotencyKey = randomUUID()) =>
    ({ action: "routine_pause", routineId: routine.id, expectedRevisionId: routine.latestRevisionId, idempotencyKey });

  it("answers disabled while governance is off, writes nothing, and keeps the other agent reads refused", async () => {
    const f = await seed();
    const routine = await makeRoutine(f);
    const { check } = await checkThenSubmit(f, pause(routine));
    expect(check).toMatchObject({ outcome: "disabled", kind: "routine_pause", wouldAutoApply: false, submitStatus: 403, policyRevision: 0 });
    expect(check.reasons[0]).toMatchObject({ code: "governance_disabled" });
    // An action that is not a kind: Disabled wins the outcome, but a submit validates the body first and answers 400.
    const unknown = await checkThenSubmit(f, { action: "agent_terminate", targetAgentId: f.peer.id, idempotencyKey: randomUUID() });
    expect(unknown.check).toMatchObject({ outcome: "disabled", kind: null, submitStatus: 400 });
    expect(unknown.check.reasons.map(reason => reason.code)).toEqual(["governance_disabled", "governance_kind_unsupported"]);
    expect(JSON.stringify(unknown.check)).not.toContain("agent_terminate");
    for (const path of ["agent-policy", "agent-capabilities", "agent-metrics"]) await f.agentApi.get(`${f.base}/${path}`).expect(403);
    expect(await footprint(f.companyId)).toMatchObject({ requests: 0, approvals: 0 });
    // Owners and Board sessions are not agent runs.
    await f.ownerApi.post(`${f.base}/agent-requests/check`).send(pause(routine)).expect(403);
    await f.ownerApi.get(`${f.base}/agent-policy`).expect(403);
  });

  it("predicts the submit result for approval, replay, duplicate, scope, drift, schema, unsupported and observe cases", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const routine = await makeRoutine(f);
    const body = pause(routine);

    const first = await checkThenSubmit(f, body);
    expect(first.check).toMatchObject({ outcome: "requires_human_approval", wouldAutoApply: false, submitStatus: 200, replayOfRequestId: null });
    expect(first.submit.body).toMatchObject({ state: "awaiting_approval" });

    // Same idempotency key: a replay of the stored request.
    const replay = await checkThenSubmit(f, body);
    expect(replay.check).toMatchObject({ outcome: "requires_human_approval", replayOfRequestId: first.submit.body.id });
    expect(replay.submit.body.id).toBe(first.submit.body.id);

    // Same exact action under a new key: refused as a duplicate of the open request.
    const duplicate = await checkThenSubmit(f, pause(routine));
    expect(duplicate.check).toMatchObject({ outcome: "denied", submitStatus: 409 });
    expect(duplicate.check.reasons[0]).toMatchObject({ code: "governance_request_duplicate_open", details: { requestId: first.submit.body.id } });

    // A routine of another agent is outside the proposer scope (reported as missing).
    const foreign = await checkThenSubmit(f, pause(await makeRoutine(f, f.peer.id)));
    expect(foreign.check).toMatchObject({ outcome: "denied", submitStatus: 404 });
    expect(foreign.check.reasons[0]!.code).toBe("target_not_found");

    // A drifted revision is refused.
    const fresh = await makeRoutine(f);
    const drift = await checkThenSubmit(f, { ...pause(fresh), expectedRevisionId: randomUUID() });
    expect(drift.check).toMatchObject({ outcome: "denied", submitStatus: 409 });

    // Schema failures are 400 on both routes; an action that is not a kind is answered as unsupported.
    await f.agentApi.post(`${f.base}/agent-requests/check`).send({ ...pause(fresh), extra: true }).expect(400);
    await f.agentApi.post(`${f.base}/agent-requests/check`).send({ action: 7 }).expect(400);
    const unsupported = await checkThenSubmit(f, { action: "agent_terminate", targetAgentId: f.peer.id, idempotencyKey: randomUUID() });
    expect(unsupported.check).toMatchObject({ outcome: "unsupported", kind: null, submitStatus: 400 });
    expect(JSON.stringify(unsupported.check)).not.toContain("agent_terminate");

    // A candidate lesson must pass verification before a promotion.
    const [lesson] = await db.insert(governanceLessons).values({
      companyId: f.companyId, title: "T", statement: "S", kind: "observed_fact", applicability: { text: "A" }, evidence: [],
      idempotencyKey: randomUUID(), createdByAgentId: f.worker.id,
    }).returning();
    const promote = await checkThenSubmit(f, { action: "lesson_promote", lessonId: lesson.id, expectedRevision: 1, idempotencyKey: randomUUID() });
    expect(promote.check).toMatchObject({ outcome: "requires_verification", submitStatus: 409 });

    // A lesson whose evidence the caller cannot read is missing (404) on both routes, before its revision or state can leak.
    const [hiddenTask] = await db.insert(issues).values({ companyId: f.companyId, title: "Private", status: "done",
      originKind: "responsibility_dashboard", originId: "someone-else" }).returning();
    const [hiddenLesson] = await db.insert(governanceLessons).values({
      companyId: f.companyId, title: "H", statement: "S", kind: "observed_fact", applicability: { text: "A" },
      evidence: [{ type: "issue", id: hiddenTask.id, issueId: hiddenTask.id }], idempotencyKey: randomUUID(), createdByAgentId: f.peer.id,
    }).returning();
    for (const expectedRevision of [1, 99]) {
      const hidden = await checkThenSubmit(f, { action: "lesson_promote", lessonId: hiddenLesson.id, expectedRevision,
        idempotencyKey: randomUUID() });
      expect(hidden.check).toMatchObject({ outcome: "denied", submitStatus: 404 });
      expect(hidden.check.reasons[0]!.code).toBe("target_not_found");
      expect(JSON.stringify(hidden.check)).not.toMatch(/candidate|currentRevision|governance_lesson_state/);
    }

    // Observe mode refuses proposals; the check names the reason. The policy save closed the open request.
    await setPolicy(f, { mode: "observe" });
    const observe = await checkThenSubmit(f, pause(fresh));
    expect(observe.check).toMatchObject({ outcome: "denied", submitStatus: 403, policyRevision: 2 });
    expect(observe.check.reasons[0]!.code).toBe("governance_observe");
    await setPolicy(f, { mode: "approval", emergencyStop: true });
    const stopped = await checkThenSubmit(f, pause(fresh));
    expect(stopped.check.reasons[0]!.code).toBe("governance_emergency_stop");
  });

  it("predicts an automatic apply under Policy autonomy without applying anything at check", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "policy_autonomy", autoApply: { kinds: ["routine_pause"] } });
    const routine = await makeRoutine(f);
    const body = pause(routine);
    const before = await footprint(f.companyId);
    const check = (await f.agentApi.post(`${f.base}/agent-requests/check`).send(body).expect(200)).body;
    expect(check).toMatchObject({ outcome: "allowed", wouldAutoApply: true, submitStatus: 200 });
    expect((await db.select().from(routines).where(eq(routines.id, routine.id)))[0]!.status).toBe("active");
    expect(await footprint(f.companyId)).toEqual(before);
    const submitted = (await f.agentApi.post(`${f.base}/agent-requests`).send(body).expect(200)).body;
    expect(submitted).toMatchObject({ state: "succeeded", approvalId: null });
    expect((await db.select().from(routines).where(eq(routines.id, routine.id)))[0]!.status).toBe("paused");
    // The replay of an applied request is reported as allowed with its id.
    const replay = (await f.agentApi.post(`${f.base}/agent-requests/check`).send(body).expect(200)).body;
    expect(replay).toMatchObject({ outcome: "allowed", wouldAutoApply: false, replayOfRequestId: submitted.id });
  });

  it("refuses at the daily proposal cap on both routes and shows the remaining proposals in agent-policy", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const policy = governanceAgentPolicySchema.parse((await f.agentApi.get(`${f.base}/agent-policy`).expect(200)).body);
    expect(policy.caps).toMatchObject({ dailyProposalLimit: 5, dailyProposalsUsed: 0, dailyProposalsLeft: 5 });
    const now = new Date();
    await db.insert(governanceRequests).values(Array.from({ length: 5 }, () => {
      const id = randomUUID();
      return {
        id, companyId: f.companyId, agentId: f.worker.id, requesterRunId: f.run.id, action: "routine_pause" as const, actionHash: id,
        idempotencyKey: randomUUID(), policyRevision: 1, expiresAt: new Date(now.getTime() + 3_600_000), createdAt: now,
        targetType: "routine", targetId: randomUUID(), params: {}, paramsHash: id, invalidatedAt: now,
      };
    }));
    const capped = await checkThenSubmit(f, pause(await makeRoutine(f)));
    expect(capped.check).toMatchObject({ outcome: "denied", submitStatus: 403 });
    expect(capped.check.reasons[0]!.code).toBe("governance_daily_proposal_limit");
    const after = governanceAgentPolicySchema.parse((await f.agentApi.get(`${f.base}/agent-policy`).expect(200)).body);
    expect(after.caps).toMatchObject({ dailyProposalsUsed: 5, dailyProposalsLeft: 0 });
    expect(after.kinds.every(kind => !kind.available && kind.unavailableReason === "governance_daily_proposal_limit")).toBe(true);
    // Another agent's cap is its own.
    const other = governanceAgentPolicySchema.parse((await f.reportApi.get(`${f.base}/agent-policy`).expect(200)).body);
    expect(other.caps.dailyProposalsLeft).toBe(5);
  });

  it("returns the caller-visible effective policy without other agents' data", async () => {
    const f = await seed();
    await setPolicy(f, {
      mode: "policy_autonomy", autoApply: { kinds: ["routine_pause"], dailyLimit: 2 },
      recovery: { graceSeconds: 30, dailyLimit: 4 }, routines: { minScheduleIntervalMinutes: 60 },
      protectedAgentIds: [f.worker.id, f.peer.id],
      experiments: { allowedModels: [{ adapterType: "process", model: "proc-model" }, { adapterType: "claude_local", model: "secretless-claude" }],
        allowedSkillKeys: [] },
    });
    const body = (await f.agentApi.get(`${f.base}/agent-policy`).expect(200)).body;
    const policy = governanceAgentPolicySchema.parse(body);
    expect(policy).toMatchObject({
      revision: 1, mode: "policy_autonomy", emergencyStop: false, proposalsOpen: true, callerProtected: true,
      autoApply: { kinds: ["routine_pause"], dailyLimit: 2 },
      caps: { minScheduleIntervalMinutes: 60, experimentsMaxConcurrent: 1, requestExpiryHours: 24 },
      catalog: { configured: true, adapterType: "process", models: ["proc-model"], skillKeys: [] },
      hire: null, recovery: { graceSeconds: 30, dailyLimit: 4, minSpacingSeconds: null },
    });
    expect(policy.kinds.map(kind => kind.kind)).toEqual([...GOVERNANCE_REQUEST_ACTIONS]);
    const byKind = new Map(policy.kinds.map(kind => [kind.kind, kind]));
    expect(byKind.get("routine_pause")).toMatchObject({ available: true, autoApply: true, risk: "low" });
    expect(byKind.get("experiment_rollback")).toMatchObject({ available: true, autoApply: false });
    expect(byKind.get("worker_hire")).toMatchObject({ available: false, unavailableReason: "governance_hire_disabled" });
    expect(byKind.get("issue_transfer")!.proposerScope).toContain("assigned to or created");
    // Never the protected list, other agents' ids, or catalog entries for other adapters.
    const text = JSON.stringify(body);
    for (const leaked of [f.peer.id, f.report.id, "secretless-claude", "protectedAgentIds", f.owner]) expect(text).not.toContain(leaked);
    const report = governanceAgentPolicySchema.parse((await f.reportApi.get(`${f.base}/agent-policy`).expect(200)).body);
    expect(report.callerProtected).toBe(false);

    // Approval mode: no automatic apply and no recovery bounds; a missing catalog disables the catalog kinds.
    await setPolicy(f, { mode: "approval" });
    const approval = governanceAgentPolicySchema.parse((await f.agentApi.get(`${f.base}/agent-policy`).expect(200)).body);
    expect(approval).toMatchObject({ autoApply: { kinds: [], dailyLimit: null }, recovery: null, catalog: { configured: false, models: [] } });
    expect(approval.kinds.find(kind => kind.kind === "experiment_start")).toMatchObject({ available: false,
      unavailableReason: "governance_experiment_no_catalog" });
    expect(approval.kinds.find(kind => kind.kind === "agent_set_model")!.unavailableReason).toBe("governance_agent_change_no_catalog");
    await setPolicy(f, { mode: "observe" });
    const observe = governanceAgentPolicySchema.parse((await f.agentApi.get(`${f.base}/agent-policy`).expect(200)).body);
    expect(observe.proposalsOpen).toBe(false);
    expect(observe.kinds.every(kind => kind.unavailableReason === "governance_observe")).toBe(true);
    // Without the optional recovery fields the view carries only the original bounds (native behaviour unchanged).
    expect(policy.recovery).toEqual({ graceSeconds: 30, dailyLimit: 4, minSpacingSeconds: null, callerExcluded: false });

    // Recovery configuration that affects the caller: whether it is excluded (never the list) and the configured bounds.
    await setPolicy(f, { mode: "policy_autonomy", recovery: { graceSeconds: 30, dailyLimit: 4, excludedAgentIds: [f.worker.id, f.peer.id],
      allowedFailureClasses: ["rate_limit"], maxAttemptsPerIncident: 2, maxRecoveryAgeHours: 12, backoffCeilingSeconds: 600, jitterSeconds: 5 } });
    const configuredBody = (await f.agentApi.get(`${f.base}/agent-policy`).expect(200)).body;
    expect(governanceAgentPolicySchema.parse(configuredBody).recovery).toEqual({ graceSeconds: 30, dailyLimit: 4, minSpacingSeconds: null,
      callerExcluded: true, allowedFailureClasses: ["rate_limit"], maxAttemptsPerIncident: 2, maxRecoveryAgeHours: 12,
      backoffCeilingSeconds: 600, jitterSeconds: 5 });
    expect(JSON.stringify(configuredBody)).not.toContain(f.peer.id);
    expect(JSON.stringify(configuredBody)).not.toContain("excludedAgentIds");
    const reportConfigured = governanceAgentPolicySchema.parse((await f.reportApi.get(`${f.base}/agent-policy`).expect(200)).body);
    expect(reportConfigured.recovery!.callerExcluded).toBe(false);
  });

  it("predicts the submit result for cancel_provider_recovery: pending incident, replay and duplicate under one revision", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const [task] = await db.insert(issues).values({ companyId: f.companyId, title: "Limited", status: "blocked",
      assigneeAgentId: f.worker.id }).returning();
    const [failed] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.worker.id, status: "failed",
      scopeKind: "issue", issueId: task.id, errorCode: NATIVE_PROVIDER_USAGE_LIMIT }).returning();
    const [incident] = await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: task.id,
      kind: "active_run_watchdog", ownerType: "system", cause: NATIVE_PROVIDER_USAGE_LIMIT, fingerprint: failed.id,
      evidence: { runId: failed.id }, nextAction: "Wait for provider reset" }).returning();
    const body = { action: "cancel_provider_recovery", incidentId: incident.id, idempotencyKey: randomUUID() };

    const pending = await checkThenSubmit(f, body);
    expect(pending.check).toMatchObject({ outcome: "requires_human_approval", kind: "cancel_provider_recovery", submitStatus: 200 });
    expect(pending.submit.body).toMatchObject({ state: "awaiting_approval" });
    const replay = await checkThenSubmit(f, body);
    expect(replay.check).toMatchObject({ outcome: "requires_human_approval", replayOfRequestId: pending.submit.body.id });
    // A new key for the same incident and failed run under the same policy revision is a duplicate.
    const duplicate = await checkThenSubmit(f, { ...body, idempotencyKey: randomUUID() });
    expect(duplicate.check).toMatchObject({ outcome: "denied", submitStatus: 409 });
    expect(duplicate.check.reasons[0]!.details).toMatchObject({ requestId: pending.submit.body.id });
    // Another agent's incident is reported as missing.
    const foreign = await checkThenSubmit(f, { ...body, idempotencyKey: randomUUID() }, f.reportApi);
    expect(foreign.check).toMatchObject({ outcome: "denied", submitStatus: 404 });
  });

  it("limits capabilities to the caller and its reports, and metrics to the caller's own cohorts", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "observe" });
    const capabilities = governanceAgentCapabilitiesSchema.parse((await f.agentApi.get(`${f.base}/agent-capabilities`).expect(200)).body);
    expect(capabilities.agentId).toBe(f.worker.id);
    expect(capabilities.agents.map(row => [row.agentId, row.relation]).sort()).toEqual([[f.worker.id, "self"], [f.report.id, "report"]].sort());
    expect(JSON.stringify(capabilities)).not.toContain(f.peer.id);
    expect(capabilities).not.toHaveProperty("coverage");
    const reportView = governanceAgentCapabilitiesSchema.parse((await f.reportApi.get(`${f.base}/agent-capabilities`).expect(200)).body);
    expect(reportView.agents.map(row => row.agentId)).toEqual([f.report.id]);

    const startedAt = new Date(Date.now() - 3_600_000);
    await db.insert(heartbeatRuns).values([f.worker.id, f.report.id, f.peer.id].map(agentId => ({
      companyId: f.companyId, agentId, status: "succeeded", startedAt, createdAt: startedAt, finishedAt: new Date(startedAt.getTime() + 60_000),
    })));
    const metrics = governancePerformanceSchema.parse((await f.agentApi.get(`${f.base}/agent-metrics?windowDays=7&minSample=1`).expect(200)).body);
    expect(metrics.agentId).toBe(f.worker.id);
    expect(metrics.cohorts.length).toBeGreaterThan(0);
    expect(metrics.cohorts.every(cohort => cohort.agentId === f.worker.id)).toBe(true);
    const metricsText = JSON.stringify(metrics);
    expect(metricsText).not.toContain(f.peer.id);
    expect(metricsText).not.toContain(f.report.id);
    // Naming another agent is not accepted.
    await f.agentApi.get(`${f.base}/agent-metrics?agentId=${f.peer.id}`).expect(400);
    await f.agentApi.get(`${f.base}/agent-metrics?windowDays=0`).expect(400);

    // A task-scoped run on a task the caller can read is counted; one on a task it cannot read is left out entirely.
    const runsConsidered = async () => governancePerformanceSchema.parse((await f.agentApi
      .get(`${f.base}/agent-metrics?windowDays=7&minSample=1`).expect(200)).body);
    const baseline = (await runsConsidered()).provenance.runsConsidered;
    const [readable, hidden] = await db.insert(issues).values([
      { companyId: f.companyId, title: "Mine", status: "done", assigneeAgentId: f.worker.id },
      { companyId: f.companyId, title: "Private", status: "done", originKind: "responsibility_dashboard", originId: "someone-else" },
    ]).returning();
    const taskRun = async (issueId: string) => (await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.worker.id,
      status: "succeeded", scopeKind: "issue", issueId, startedAt, createdAt: startedAt,
      finishedAt: new Date(startedAt.getTime() + 60_000) }).returning())[0]!;
    await taskRun(readable.id);
    const hiddenRun = await taskRun(hidden.id);
    await db.insert(costEvents).values({ companyId: f.companyId, agentId: f.worker.id, heartbeatRunId: hiddenRun.id, provider: "anthropic",
      biller: "anthropic", billingType: "metered_api", costStatus: "reported", model: "hidden-model", inputTokens: 1, cachedInputTokens: 0,
      outputTokens: 1, costCents: 99_900, occurredAt: startedAt });
    const withTasks = await runsConsidered();
    expect(withTasks.provenance.runsConsidered).toBe(baseline + 1);
    const withTasksText = JSON.stringify(withTasks);
    for (const leaked of [hidden.id, hiddenRun.id, "hidden-model", "99900"]) expect(withTasksText).not.toContain(leaked);
  });

  it("isolates companies: another company's agent is refused on every agent surface route", async () => {
    const f = await seed();
    const other = await seed();
    await setPolicy(f, { mode: "approval" });
    await setPolicy(other, { mode: "approval" });
    const routine = await makeRoutine(f);
    const before = await footprint(f.companyId);
    await other.agentApi.post(`${f.base}/agent-requests/check`).send(pause(routine)).expect(403);
    await other.agentApi.post(`${f.base}/agent-requests/check`).send({ action: "agent_terminate" }).expect(403);
    for (const path of ["agent-policy", "agent-capabilities", "agent-metrics"]) await other.agentApi.get(`${f.base}/${path}`).expect(403);
    // A target of another company is reported as missing, inside the caller's own company.
    const cross = await checkThenSubmit(other, pause(routine), other.agentApi);
    expect(cross.check).toMatchObject({ outcome: "denied", submitStatus: 404 });
    expect(await footprint(f.companyId)).toEqual(before);
    // An agent whose run is not running is refused.
    await db.update(heartbeatRuns).set({ status: "succeeded" }).where(and(eq(heartbeatRuns.id, f.run.id)));
    await f.agentApi.post(`${f.base}/agent-requests/check`).send(pause(routine)).expect(403);
  });
});
