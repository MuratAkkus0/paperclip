/**
 * Governance demonstration (spec section 16, final deliverable): five readable end-to-end scenarios
 * over real services, real routes and a disposable embedded PostgreSQL. Each scenario seeds its own
 * company, so they are independent. Detailed edge cases live in the per-phase suites
 * (governance-objectives, native-provider-limit-cooldown, governance-phase3b, governance-phase5a,
 * governance-phase4b); this file shows the happy path and the main safety boundary of each.
 */
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import express, { type Request } from "express";
import request from "supertest";
import { and, desc, eq } from "drizzle-orm";
import {
  activityLog, agentConfigRevisions, agentWakeupRequests, agents, approvals, companies, companyMemberships, createDb,
  governanceAgentRetirements, governanceExperiments, governanceRequests, heartbeatRuns, issueRecoveryActions, issues,
} from "@paperclipai/db";
import type { GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getServerAdapter, registerServerAdapter } from "../adapters/index.js";
import { agentConfigurationRevision } from "../lib/agent-configuration-revision.js";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { agentService } from "../services/agents.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { evaluateGovernanceExperiment } from "../services/governance/experiments.js";
import { GOVERNANCE_PLANNING_ORIGIN } from "../services/governance/objective-notifications.js";
import { evaluateGovernanceObjective, registerGovernanceObjectiveWork } from "../services/governance/objectives.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { goalService } from "../services/goals.js";
import { heartbeatService } from "../services/heartbeat.js";
import { issueService } from "../services/issues.js";
import { NATIVE_PROVIDER_USAGE_LIMIT, requestProviderLimitResumeRetry } from "../services/native-runtime/provider-limit-resume.js";
import { agentWakesOnItsOwn } from "../services/routine-standing-checks.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const TIMER_OFF = { heartbeat: { enabled: false, intervalSec: 0 } };

describe("governance demonstration", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-demonstration-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  // ---- Shared fixture: one company with an active owner and HTTP clients over the real routes. ----

  async function company(name: string) {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name, issuePrefix: `D${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db), approvalRoutes(db), errorHandler);
      return request(app);
    };
    /** An agent client bound to a fresh running run, as the native agent JWT is. */
    const agentApi = async (agentId: string) => {
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running" }).returning();
      return api({ type: "agent", agentId, runId: run!.id, companyId, source: "agent_jwt" } as Request["actor"]);
    };
    const setPolicy = async (policy: Partial<GovernancePolicy>) => {
      const { revision } = await getGovernancePolicy(db, companyId);
      return saveGovernancePolicy(db, { companyId, userId: owner, expectedRevision: revision,
        policy: { schemaVersion: 1, mode: "approval", emergencyStop: false, ...policy } as GovernancePolicy });
    };
    return {
      companyId, owner, api, agentApi, setPolicy,
      base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
    };
  }

  async function expectStatus(pending: PromiseLike<request.Response>, status: number) {
    const response = await pending;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }

  const agentRow = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0]!;
  const latestRevision = async (agentId: string) =>
    (await db.select().from(agentConfigRevisions).where(eq(agentConfigRevisions.agentId, agentId))
      .orderBy(desc(agentConfigRevisions.createdAt), desc(agentConfigRevisions.id)).limit(1))[0]!;
  const auditActions = async (companyId: string) =>
    (await db.select({ action: activityLog.action }).from(activityLog).where(eq(activityLog.companyId, companyId))).map(row => row.action);

  /** A manager and a codex_local worker whose current configuration is recorded by a native revision. */
  async function team(f: Awaited<ReturnType<typeof company>>, models: { current: string }) {
    const [manager] = await db.insert(agents).values({ companyId: f.companyId, name: "Manager", status: "idle", adapterType: "process",
      runtimeConfig: TIMER_OFF }).returning();
    const [worker] = await db.insert(agents).values({ companyId: f.companyId, name: "Worker", role: "general", status: "idle",
      adapterType: "codex_local", runtimeConfig: TIMER_OFF, reportsTo: manager!.id, adapterConfig: { model: "gpt-5.6-luna", cwd: "/srv/work" } })
      .returning();
    await agentService(db).update(worker!.id, { adapterConfig: { model: models.current, cwd: "/srv/work" } },
      { recordRevision: { createdByUserId: f.owner, createdByAgentId: null, source: "patch" } });
    return { manager: manager!, worker: worker!, baseline: await latestRevision(worker!.id) };
  }

  it("1. objective continuity: plans without a timer heartbeat and continues after the work completes", async () => {
    const f = await company("Demo: objective continuity");
    // The planner's timer heartbeat is off: nothing wakes it periodically.
    const [planner] = await db.insert(agents).values({ companyId: f.companyId, name: "Planner", status: "idle", adapterType: "process",
      runtimeConfig: TIMER_OFF }).returning();
    expect(agentWakesOnItsOwn(planner!)).toBe(false);
    const goal = await goalService(db).create(f.companyId, { title: "Ship verified outcomes", status: "active" });
    await f.setPolicy({ mode: "policy_autonomy" });
    await expectStatus(f.ownerApi.patch(`${f.base}/objectives/${goal.id}`).send({
      expectedRevision: 0, plannerAgentId: planner!.id, metric: "Verified outcomes", target: 10, progress: 1,
      deadline: new Date(Date.now() + 48 * HOUR).toISOString(), holdReason: null, cooldownMinutes: 15, maxPlanningTasks: 3,
    }), 200);
    const planning = () => db.select().from(issues).where(and(eq(issues.companyId, f.companyId), eq(issues.goalId, goal.id),
      eq(issues.originKind, GOVERNANCE_PLANNING_ORIGIN))).orderBy(issues.createdAt);
    // Records native wake requests the way the heartbeat queue does, without running a model.
    const heartbeat = {
      wakeup: vi.fn(async (agentId: string, opts: { source?: string; payload?: Record<string, unknown> | null }) => {
        await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId, source: opts.source ?? "assignment", payload: opts.payload ?? null });
        return null;
      }),
    };
    const business = await issueService(db).create(f.companyId, { title: "Verify the first outcome", goalId: goal.id, status: "in_progress",
      assigneeAgentId: planner!.id });

    // Event driven: completing the native task is what triggers planning (durable work owner, no timer).
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError });
    try {
      await registerGovernanceObjectiveWork(db, heartbeat, coordinator, () => true).ready;
      expect(await planning()).toHaveLength(0);
      await issueService(db).update(business.id, { status: "done" });
      await vi.waitFor(async () => expect(await planning()).toHaveLength(1), { timeout: 4000 });
      await vi.waitFor(() => expect(heartbeat.wakeup).toHaveBeenCalledTimes(1), { timeout: 4000 });
    } finally {
      await coordinator.stop();
    }
    const [firstPlan] = await planning();
    expect(firstPlan).toMatchObject({ status: "todo", assigneeAgentId: planner!.id, responsibleUserId: f.owner });
    expect(heartbeat.wakeup).toHaveBeenCalledWith(planner!.id, expect.objectContaining({ source: "assignment",
      payload: expect.objectContaining({ issueId: firstPlan!.id }) }));

    // The planner does its job: it creates the next mission and closes the planning task.
    const mission = await issueService(db).create(f.companyId, { title: "Second outcome", goalId: goal.id, status: "todo",
      assigneeAgentId: planner!.id });
    await issueService(db).update(firstPlan!.id, { status: "done" });
    // A finished planning task alone is no evidence: no planning storm while the mission is open or after it.
    expect(await evaluateGovernanceObjective(db, f.companyId, goal.id, { heartbeat })).toMatchObject({ reason: "work_remaining" });
    await issueService(db).update(mission.id, { status: "done" });

    // Continuity: the completed mission is new evidence; after the cooldown the next planning task is created and woken.
    expect(await evaluateGovernanceObjective(db, f.companyId, goal.id, { heartbeat })).toMatchObject({ reason: "planning_cooldown" });
    const afterCooldown = new Date(Date.now() + 16 * MINUTE);
    expect(await evaluateGovernanceObjective(db, f.companyId, goal.id, { heartbeat, now: afterCooldown }))
      .toMatchObject({ reason: "planning_created" });
    const plans = await planning();
    expect(plans).toHaveLength(2);
    expect(heartbeat.wakeup).toHaveBeenCalledTimes(2);
    expect(heartbeat.wakeup.mock.calls.every(([, opts]) => opts.source === "assignment")).toBe(true);
    // The planner's configuration was never touched to make this work.
    expect((await agentRow(planner!.id)).runtimeConfig).toEqual(TIMER_OFF);
    expect((await auditActions(f.companyId)).filter(action => action === "governance.planning_task_created")).toHaveLength(2);
    expect(onError).not.toHaveBeenCalled();
  });

  it("2. transient provider recovery: waits for the reported reset, then resumes the task once through native Retry", async () => {
    const f = await company("Demo: provider recovery");
    // Policy autonomy with bounded recovery: 30 s grace after the reset, at most one automatic Retry per UTC day.
    await f.setPolicy({ mode: "policy_autonomy", recovery: { graceSeconds: 30, dailyLimit: 1 } });

    /** A task whose native run failed on a provider allowance with a reported reset, plus the native hold. */
    async function providerLimitIncident(resetAt: Date) {
      const [agent] = await db.insert(agents).values({ companyId: f.companyId, name: `Coder ${randomUUID().slice(0, 4)}`, status: "active",
        adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", agent: "claude" } }).returning();
      const [issue] = await db.insert(issues).values({ companyId: f.companyId, title: "Finish after the provider reset", status: "blocked",
        assigneeAgentId: agent!.id }).returning();
      const failedAt = new Date(resetAt.getTime() - 5 * HOUR);
      const [run] = await db.insert(heartbeatRuns).values({
        companyId: f.companyId, agentId: agent!.id, issueId: issue!.id, contextSnapshot: { issueId: issue!.id },
        responsibleUserId: "local-board", runtimeMode: "native", invocationSource: "assignment", triggerDetail: "system", status: "failed",
        startedAt: new Date(failedAt.getTime() - MINUTE), finishedAt: failedAt, errorCode: "native_provider_usage_limit",
        resultJson: { providerFailure: {
          schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "startup", category: "quota_exhausted",
          retryability: "requires_action", message: "Provider reported an allowance reset", retryAt: resetAt.toISOString(),
        } },
      }).returning();
      const [hold] = await db.insert(issueRecoveryActions).values({
        companyId: f.companyId, sourceIssueId: issue!.id, kind: "active_run_watchdog", ownerType: "system",
        cause: NATIVE_PROVIDER_USAGE_LIMIT, fingerprint: run!.id, evidence: { runId: run!.id }, nextAction: "Wait for provider reset",
      }).returning();
      return { agent: agent!, issue: issue!, run: run!, input: { companyId: f.companyId, actionId: hold!.id } };
    }

    const resetAt = new Date(Date.now() - MINUTE);
    const incident = await providerLimitIncident(resetAt);
    // Before reset plus grace nothing is requested; the deadline is reported instead.
    expect(await requestProviderLimitResumeRetry(db, incident.input, resetAt))
      .toEqual({ requested: false, waitUntil: new Date(resetAt.getTime() + 30_000) });
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, incident.agent.id))).toEqual([]);
    // The owner's view lists the incident (Observe evidence through native task access).
    expect((await expectStatus(f.ownerApi.get(`${f.base}/recovery`), 200)).map((row: { id: string }) => row.id))
      .toContain(incident.input.actionId);

    // After the reset the native deadline owner requests one Retry, and a (mocked) model adapter completes the task.
    const directory = await mkdtemp(join(tmpdir(), "governance-demo-retry-"));
    const adapter = getServerAdapter("codex_local");
    const execute = vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, summary: "Finished after the reset" }));
    const heartbeat = heartbeatService(db);
    const failures: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => failures.push(error) });
    registerServerAdapter({ ...adapter, supportsLocalAgentJwt: false, execute });
    try {
      await db.update(agents).set({ adapterType: "codex_local", status: "idle", adapterConfig: { cwd: directory },
        runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } }).where(eq(agents.id, incident.agent.id));
      await heartbeat.registerProviderLimitResumeWork(coordinator, () => true).ready;
      await heartbeat.drainActiveRunExecutions();
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, incident.agent.id));
      expect(runs.filter(run => run.id !== incident.run.id)).toMatchObject([{ status: "succeeded", issueId: incident.issue.id }]);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(failures).toEqual([]);
    } finally {
      await coordinator.stop();
      await heartbeat.drainActiveRunExecutions();
      registerServerAdapter(adapter);
      await rm(directory, { recursive: true, force: true });
    }
    const retryAudit = await db.select().from(activityLog).where(and(eq(activityLog.entityId, incident.issue.id),
      eq(activityLog.action, "issue.retry_requested")));
    expect(retryAudit).toMatchObject([{ actorType: "system", actorId: "provider-limit-reset", runId: incident.run.id }]);

    // Bounded: the daily limit sends the next incident to human review instead of retrying again.
    const second = await providerLimitIncident(new Date(Date.now() - MINUTE));
    expect(await requestProviderLimitResumeRetry(db, second.input, new Date()))
      .toEqual({ requested: false, reason: "governance_recovery_daily_limit" });
  });

  it("3. denied unauthorized operations: a proposer cannot approve, apply or change policy, a protected agent cannot be retired; refusals are audited", async () => {
    const f = await company("Demo: denied operations");
    const { manager, worker } = await team(f, { current: "gpt-5.6-terra" });
    await f.setPolicy({ experiments: { allowedModels: [{ adapterType: "codex_local", model: "gpt-6-sol" }], allowedSkillKeys: [] },
      protectedAgentIds: [worker.id] });
    const managerApi = await f.agentApi(manager.id);
    const submitted = await expectStatus(managerApi.post(`${f.base}/agent-requests`).send({
      action: "agent_set_model", targetAgentId: worker.id, harness: "codex_local", model: "gpt-6-sol", expectedModel: "gpt-5.6-terra",
      expectedConfigurationRevision: agentConfigurationRevision(await agentRow(worker.id)), reason: "Try the newer model.",
      idempotencyKey: randomUUID(),
    }), 409);
    // The protected worker is refused for model changes too (deny by default).
    expect(submitted.details).toMatchObject({ code: "governance_agent_change_protected" });

    // Unprotect it, propose again, then try to approve and apply as the proposer and as the subject agent.
    await f.setPolicy({ experiments: { allowedModels: [{ adapterType: "codex_local", model: "gpt-6-sol" }], allowedSkillKeys: [] } });
    const proposal = await expectStatus(managerApi.post(`${f.base}/agent-requests`).send({
      action: "agent_set_model", targetAgentId: worker.id, harness: "codex_local", model: "gpt-6-sol", expectedModel: "gpt-5.6-terra",
      expectedConfigurationRevision: agentConfigurationRevision(await agentRow(worker.id)), reason: "Try the newer model.",
      idempotencyKey: randomUUID(),
    }), 200);
    await expectStatus(managerApi.post(`/approvals/${proposal.approvalId}/approve`).send({}), 403);
    await expectStatus(managerApi.post(`${f.base}/requests/${proposal.id}/apply`), 403);
    const workerApi = await f.agentApi(worker.id);
    await expectStatus(workerApi.post(`/approvals/${proposal.approvalId}/approve`).send({}), 403);
    await expectStatus(workerApi.post(`${f.base}/requests/${proposal.id}/apply`), 403);
    // Even the owner cannot apply before the native approval exists.
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${proposal.id}/apply`), 409);
    // Another company's owner is refused by governance. Here it is a local-trusted Board, which passes native company access
    // for every company, so its refusal is recorded in this company's log (an authenticated non-member is refused natively).
    const other = await company("Demo: other company");
    await expectStatus(other.ownerApi.post(`${f.base}/requests/${proposal.id}/apply`), 403);

    // A protected agent cannot be soft-retired, by its own manager either.
    await f.setPolicy({ protectedAgentIds: [worker.id] });
    const retire = await expectStatus(managerApi.post(`${f.base}/agent-requests`).send({
      action: "agent_soft_retire", targetAgentId: worker.id, expectedLifecycleVersion: (await agentRow(worker.id)).lifecycleVersion,
      reason: "Role no longer needed.", idempotencyKey: randomUUID(),
    }), 409);
    expect(retire.details).toMatchObject({ code: "governance_retire_protected" });

    // An agent cannot change the governance policy (here: lift the protection), even with a well-formed body.
    const before = await getGovernancePolicy(db, f.companyId);
    await expectStatus(managerApi.patch(f.base).send({ expectedRevision: before.revision,
      policy: { ...before.policy, protectedAgentIds: [] } }), 403);
    // An agent of another company is refused by native company access on the agent route and writes nothing into either log.
    const [stranger] = await db.insert(agents).values({ companyId: other.companyId, name: "Stranger", status: "idle", adapterType: "process",
      runtimeConfig: TIMER_OFF }).returning();
    const strangerRefusal = await expectStatus((await other.agentApi(stranger!.id)).post(`${f.base}/agent-requests`).send({
      action: "agent_soft_retire", targetAgentId: worker.id, expectedLifecycleVersion: (await agentRow(worker.id)).lifecycleVersion,
      reason: "Cross-company attempt.", idempotencyKey: randomUUID(),
    }), 403);
    expect(strangerRefusal.error).toBe("Agent key cannot access another company");

    // Nothing changed: same model, no retirement, same policy, the request was never applied (the later policy save closed it).
    expect((await agentRow(worker.id)).adapterConfig).toMatchObject({ model: "gpt-5.6-terra" });
    expect(await db.select().from(governanceAgentRetirements).where(eq(governanceAgentRetirements.agentId, worker.id))).toEqual([]);
    const after = await getGovernancePolicy(db, f.companyId);
    expect(after.revision).toBe(before.revision);
    expect(after.policy.protectedAgentIds).toEqual([worker.id]);
    const [row] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, proposal.id));
    expect(row).toMatchObject({ appliedAt: null, appliedById: null });
    // The audit trail shows who proposed, that nothing was decided or applied, and one append-only
    // governance.request_denied row per refused governance call (actor, attempt, target, status, reason code,
    // policy revision). Refusals on the native approval route stay native behaviour (403, no governance row).
    const audit = await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId)).orderBy(activityLog.createdAt);
    expect(audit.filter(event => event.action === "governance.request_submitted"))
      .toMatchObject([{ actorType: "agent", actorId: manager.id }]);
    expect(audit.map(event => event.action)).not.toContain("governance.request_applied");
    expect(audit.map(event => event.action)).not.toContain("approval.approved");
    const denied = audit.filter(event => event.action === "governance.request_denied")
      .map(({ actorType, actorId, entityType, entityId, details }) => ({ actorType, actorId, entityType, entityId, details }));
    const request = { entityType: "governance_request", entityId: proposal.id };
    expect(denied).toMatchObject([
      { actorType: "agent", actorId: manager.id, entityType: "company", entityId: f.companyId,
        details: { attempt: "request_submit", status: 409, code: "governance_agent_change_protected" } },
      { actorType: "agent", actorId: manager.id, ...request, details: { attempt: "request_apply", status: 403 } },
      { actorType: "agent", actorId: worker.id, ...request, details: { attempt: "request_apply", status: 403 } },
      { actorType: "user", actorId: f.owner, ...request, details: { attempt: "request_apply", status: 409 } },
      { actorType: "user", actorId: other.owner, ...request, details: { attempt: "request_apply", status: 403 } },
      { actorType: "agent", actorId: manager.id, entityType: "company",
        details: { attempt: "request_submit", status: 409, code: "governance_retire_protected" } },
      { actorType: "agent", actorId: manager.id, entityType: "company", entityId: f.companyId,
        details: { attempt: "policy_update", status: 403, policyRevision: before.revision } },
    ]);
    expect(denied.every(event => typeof event.details?.reason === "string" && typeof event.details?.policyRevision === "number")).toBe(true);
    expect(audit.some(event => event.actorId === stranger!.id)).toBe(false);
    expect((await auditActions(other.companyId)).filter(action => action === "governance.request_denied")).toEqual([]);
  });

  it("4. approved reversible change: a model change applied by the owner and undone through native rollback", async () => {
    const f = await company("Demo: reversible change");
    const { manager, worker, baseline } = await team(f, { current: "gpt-5.6-terra" });
    await f.setPolicy({ experiments: { allowedModels: [{ adapterType: "codex_local", model: "gpt-6-sol" }], allowedSkillKeys: [] } });
    const proposal = await expectStatus((await f.agentApi(manager.id)).post(`${f.base}/agent-requests`).send({
      action: "agent_set_model", targetAgentId: worker.id, harness: "codex_local", model: "gpt-6-sol", expectedModel: "gpt-5.6-terra",
      expectedConfigurationRevision: agentConfigurationRevision(await agentRow(worker.id)), reason: "The review backlog needs the newer model.",
      idempotencyKey: randomUUID(),
    }), 200);
    expect(proposal).toMatchObject({ state: "awaiting_approval", target: { type: "agent", id: worker.id } });
    const [card] = await db.select().from(approvals).where(eq(approvals.id, proposal.approvalId));
    expect(card).toMatchObject({ status: "pending", requestedByAgentId: manager.id });
    expect((card!.payload as Record<string, unknown>).governanceParamsHash).toBe(proposal.paramsHash);

    // The owner approves the native card and applies; the change goes through the native agent update.
    await expectStatus(f.ownerApi.post(`/approvals/${proposal.approvalId}/approve`).send({}), 200);
    const applied = await expectStatus(f.ownerApi.post(`${f.base}/requests/${proposal.id}/apply`), 200);
    expect(applied).toMatchObject({ state: "succeeded", appliedBy: { type: "user", id: f.owner }, preRevisionId: baseline.id });
    expect((await agentRow(worker.id)).adapterConfig).toMatchObject({ model: "gpt-6-sol", cwd: "/srv/work" });
    expect(await latestRevision(worker.id)).toMatchObject({ id: applied.postRevisionId, source: `governance:request:${proposal.id}`,
      createdByUserId: f.owner });
    // Idempotent: applying again changes nothing.
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${proposal.id}/apply`), 200);
    expect((await latestRevision(worker.id)).id).toBe(applied.postRevisionId);

    // Undo with the native rollback to the recorded pre-change revision: only the model changes back.
    await agentService(db).rollbackConfigRevision(worker.id, applied.preRevisionId, { userId: f.owner });
    expect((await agentRow(worker.id)).adapterConfig).toMatchObject({ model: "gpt-5.6-terra", cwd: "/srv/work" });
    expect(await latestRevision(worker.id)).toMatchObject({ source: "rollback", rolledBackFromRevisionId: baseline.id });
    expect(await auditActions(f.companyId)).toEqual(expect.arrayContaining([
      "governance.request_submitted", "approval.approved", "agent.updated", "governance.request_applied",
    ]));
  });

  it("5. verified optimization experiment: start, evaluate on measured runs, keep", async () => {
    const f = await company("Demo: optimization experiment");
    const BASE = "gpt-5";
    const CANDIDATE = "gpt-5-mini";
    const [manager] = await db.insert(agents).values({ companyId: f.companyId, name: "Manager", status: "idle", adapterType: "process",
      runtimeConfig: TIMER_OFF }).returning();
    const [worker] = await db.insert(agents).values({ companyId: f.companyId, name: "Worker", status: "idle", adapterType: "codex_local",
      runtimeConfig: TIMER_OFF, reportsTo: manager!.id, adapterConfig: { model: BASE } }).returning();
    const [baseline] = await db.insert(agentConfigRevisions).values({
      companyId: f.companyId, agentId: worker!.id, createdByUserId: f.owner, source: "patch", changedKeys: ["adapterConfig"],
      beforeConfig: {}, afterConfig: { adapterType: "codex_local", adapterConfig: { model: BASE }, runtimeConfig: {} },
      createdAt: new Date(Date.now() - 10 * 24 * HOUR),
    }).returning();
    await f.setPolicy({ experiments: { allowedModels: [{ adapterType: "codex_local", model: CANDIDATE }], allowedSkillKeys: [] } });

    // Start: hypothesis, metric, sample, time and cost limits; native approval by the owner, then apply.
    const proposal = await expectStatus((await f.agentApi(manager!.id)).post(`${f.base}/agent-requests`).send({
      action: "experiment_start", targetAgentId: worker!.id, expectedBaselineRevisionId: baseline!.id,
      hypothesis: "The smaller model keeps quality on routine manual tasks.", candidate: { model: CANDIDATE },
      primaryMetric: "success_rate", minSample: 10, maxDurationHours: 24, maxCostCents: 5000,
      rollbackPlan: "Restore the previous model through experiment_rollback.", idempotencyKey: randomUUID(),
    }), 200);
    await expectStatus(f.ownerApi.post(`/approvals/${proposal.approvalId}/approve`).send({}), 200);
    const started = await expectStatus(f.ownerApi.post(`${f.base}/requests/${proposal.id}/apply`), 200);
    const experimentId = started.result.experimentId as string;
    const [running] = await db.select().from(governanceExperiments).where(eq(governanceExperiments.id, experimentId));
    expect(running).toMatchObject({ state: "running", baselineValues: { model: BASE } });
    expect((await agentRow(worker!.id)).adapterConfig).toMatchObject({ model: CANDIDATE });

    // Measured runs on one manual task: baseline 10/20 succeeded before the start, candidate 20/20 after.
    const [task] = await db.insert(issues).values({ companyId: f.companyId, title: "Manual work", status: "todo",
      assigneeAgentId: worker!.id, originKind: "manual" }).returning();
    const runsAt = async (from: number, count: number, status: "succeeded" | "failed") => {
      for (let i = 1; i <= count; i++) {
        const startedAt = new Date(from + i * 30 * MINUTE);
        await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: worker!.id, issueId: task!.id, status, startedAt,
          createdAt: startedAt, finishedAt: new Date(startedAt.getTime() + MINUTE), ...(status === "failed" ? { errorCode: "adapter_failed" } : {}) });
      }
    };
    const startMs = running!.startedAt!.getTime();
    await runsAt(startMs - 20 * HOUR, 10, "succeeded");
    await runsAt(startMs - 10 * HOUR, 10, "failed");
    await runsAt(startMs, 20, "succeeded");

    // Evaluate at the deadline: deterministic statistics, guardrails, recommendation keep.
    const outcome = await evaluateGovernanceExperiment(db, f.companyId, experimentId, { now: new Date(running!.endsAt!.getTime() + MINUTE) });
    expect(outcome).toMatchObject({ reason: "awaiting_decision", state: "evaluating" });
    const listed = await expectStatus(f.ownerApi.get(`${f.base}/experiments`), 200);
    const evaluation = listed.find((row: { id: string }) => row.id === experimentId).evaluation;
    expect(evaluation).toMatchObject({ recommendation: "keep", notConclusive: false, primary: { metric: "success_rate", improved: true },
      baseline: { runs: 20, rates: { success: { numerator: 10, denominator: 20 } } },
      candidate: { runs: 20, rates: { success: { numerator: 20, denominator: 20 }, }, knownCostCents: null } });
    expect(evaluation.candidate.rates.success.lower).toBeGreaterThan(evaluation.baseline.rates.success.upper);

    // The evaluator filed a system keep request; only the owner can apply it.
    const [keep] = await db.select().from(governanceRequests).where(and(eq(governanceRequests.companyId, f.companyId),
      eq(governanceRequests.action, "experiment_keep")));
    expect(keep).toMatchObject({ origin: "system", approvalId: null });
    await expectStatus((await f.agentApi(worker!.id)).post(`${f.base}/requests/${keep!.id}/apply`), 403);
    const kept = await expectStatus(f.ownerApi.post(`${f.base}/requests/${keep!.id}/apply`), 200);
    expect(kept).toMatchObject({ state: "succeeded", result: { state: "kept" } });
    expect((await db.select().from(governanceExperiments).where(eq(governanceExperiments.id, experimentId)))[0]!.state).toBe("kept");
    expect((await agentRow(worker!.id)).adapterConfig).toMatchObject({ model: CANDIDATE });
    expect(await auditActions(f.companyId)).toEqual(expect.arrayContaining([
      "governance.experiment_started", "governance.experiment_evaluated", "governance.experiment_kept",
    ]));
  });
});
