import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, agents, agentWakeupRequests, approvals, companies, companyMemberships, connectionGrants, createDb, heartbeatRuns, issueRecoveryActions, issues, toolApplications, toolConnections } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { agentProviderLimitCooldown, planNativeStartupRetry } from "./native-startup-retry.js";
import { NATIVE_PROVIDER_USAGE_LIMIT, registerProviderLimitResumeWork, requestProviderLimitResumeRetry } from "./provider-limit-resume.js";
import { approvalRoutes } from "../../routes/approvals.js";
import { governanceRoutes } from "../../routes/governance.js";
import { errorHandler } from "../../middleware/error-handler.js";
import { saveGovernancePolicy } from "../governance/policy.js";
import { heartbeatService } from "../heartbeat.js";
import { getServerAdapter, registerServerAdapter } from "../../adapters/index.js";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";

const HOUR_MS = 60 * 60_000;
/** These agents sign in with the host's own account. */
const HOST = { kind: "host" } as const;
const DAY_MS = 24 * HOUR_MS;

/** Claude ACP wording for an exhausted weekly allowance, such as "resets Nov 10, 3pm (UTC)". */
function weeklyLimitMessage(at: Date) {
  const month = at.toLocaleString("en-US", { month: "short", timeZone: "UTC" });
  const hour = at.getUTCHours();
  return `ACP agent reported a terminal limit failure.\nYou've hit your weekly limit · resets ${month} ${at.getUTCDate()}, ${
    hour % 12 || 12}${hour < 12 ? "am" : "pm"} (UTC)`;
}

describe("native provider limit cooldown", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  const ownerId = "governance-test-owner";

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("native-provider-limit-cooldown-");
    db = createDb(temporary.connectionString);
  });

  beforeEach(async () => {
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Native provider limit", issuePrefix: `NPL${companyId.slice(0, 8)}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: ownerId, membershipRole: "owner" });
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  /** An agent whose latest native run failed on an exhausted weekly allowance. */
  async function limitedAgent(resetAt: Date) {
    const agentId = randomUUID();
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: `Limited agent ${agentId.slice(0, 8)}`,
      status: "active",
      adapterType: "paperclip_runner",
      adapterConfig: { provider: "acpx", agent: "claude" },
    });
    const limitedAt = new Date(Date.now() - 5 * 60_000);
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      runtimeMode: "native",
      invocationSource: "assignment",
      triggerDetail: "system",
      status: "failed",
      startedAt: new Date(limitedAt.getTime() - 60_000),
      finishedAt: limitedAt,
      errorCode: "native_provider_usage_limit",
      resultJson: {
        providerFailure: {
          schema: "paperclip.provider-failure.v1",
          provider: "anthropic",
          phase: "turn",
          category: "quota_exhausted",
          message: weeklyLimitMessage(resetAt),
          retryability: "requires_action",
        },
      },
    });
    return agentId;
  }

  it("holds an agent until a dated weekly-limit reset instead of the one-hour default", async () => {
    const resetAt = new Date(Math.ceil((Date.now() + 20 * HOUR_MS) / HOUR_MS) * HOUR_MS);
    const agentId = await limitedAgent(resetAt);
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential: HOST, now: new Date() }))
      .toMatchObject({ resetAt, resetReported: true, category: "quota_exhausted" });
  });

  it("does not invent a reset for an account quota that needs billing action", async () => {
    const agentId = await limitedAgent(new Date(Date.now() + HOUR_MS));
    const [prior] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, agentId));
    // A prior weekly reset must not resurrect a wait after a newer billing refusal.
    await db.insert(heartbeatRuns).values({ ...prior, id: randomUUID(), startedAt: new Date(), finishedAt: new Date(),
      resultJson: { providerFailure: {
        schema: "paperclip.provider-failure.v1", provider: "openai", phase: "turn",
        category: "quota_exhausted", providerCode: "insufficient_quota",
        message: "Check your plan and billing details.", retryability: "requires_action",
      } } });
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential: HOST, now: new Date() })).toBeNull();
  });

  it("keeps the default cooldown for a rate limit without a reset", async () => {
    const agentId = await limitedAgent(new Date(Date.now() + HOUR_MS));
    await db.update(heartbeatRuns).set({ resultJson: { providerFailure: {
      schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "startup",
      category: "rate_limit", message: "Try again later.", retryability: "unknown",
    } } }).where(eq(heartbeatRuns.agentId, agentId));
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential: HOST, now: new Date() }))
      .toMatchObject({ resetReported: false, category: "rate_limit" });
  });

  it("never plans a startup retry for a billing refusal even when the caller allows retries", async () => {
    const agentId = await limitedAgent(new Date(Date.now() + HOUR_MS));
    const plan = await planNativeStartupRetry({ db, binding: { companyId, agentId, runId: randomUUID() },
      attempt: 1, retryable: true, now: new Date(), failure: {
        schema: "paperclip.provider-failure.v1", provider: "openai", phase: "startup",
        category: "quota_exhausted", message: "Check your billing details.", retryability: "requires_action",
      } });
    expect(plan).toEqual({ nextAttemptAt: null, providerCooldownAt: null });
  });

  it("re-checks a dated reset days away within one day", async () => {
    const agentId = await limitedAgent(new Date(Math.ceil((Date.now() + 3 * DAY_MS) / HOUR_MS) * HOUR_MS));
    const now = new Date();
    const cooldown = await agentProviderLimitCooldown(db, { companyId, agentId, credential: HOST, now });
    expect(cooldown).toMatchObject({ resetReported: true });
    expect(cooldown!.resetAt.getTime()).toBe(now.getTime() + DAY_MS);
  });

  async function seedRecovery(observedAt: Date, resetAt: Date, message: string, visibility = "open") {
    const agentId = await limitedAgent(resetAt);
    const [issue] = await db.insert(issues).values({
      companyId, title: "Resume after a provider reset", status: "blocked", assigneeAgentId: agentId, visibility,
    }).returning();
    const [run] = await db.update(heartbeatRuns).set({
      issueId: issue.id,
      contextSnapshot: { issueId: issue.id },
      responsibleUserId: "local-board",
      finishedAt: observedAt,
      resultJson: { providerFailure: {
        schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "startup",
        category: "quota_exhausted", retryability: "requires_action",
        message,
        ...(message === "Provider reported an allowance reset" ? { retryAt: resetAt.toISOString() } : {}),
      } },
    }).where(eq(heartbeatRuns.agentId, agentId)).returning();
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issue.id, kind: "active_run_watchdog", ownerType: "system",
      cause: NATIVE_PROVIDER_USAGE_LIMIT, fingerprint: run.id, evidence: { runId: run.id },
      nextAction: "Wait for provider reset",
    }).returning();
    return { agentId, issue, run, action, input: { companyId, actionId: action.id } };
  }

  it("creates one durable Retry intent after a five-hour allowance resets, even with concurrent workers", async () => {
    const observedAt = new Date("2030-07-01T14:00:00Z");
    const resetAt = new Date("2030-07-01T19:20:00Z"); // 9:20 pm in Europe/Berlin
    const { agentId, issue, run, input } = await seedRecovery(observedAt, resetAt,
      "You've hit your 5-hour limit · resets 9:20pm (Europe/Berlin)");

    expect(await requestProviderLimitResumeRetry(db, input, observedAt)).toEqual({ requested: false, waitUntil: resetAt });
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId))).toEqual([]);
    expect(await requestProviderLimitResumeRetry(db, { ...input, companyId: randomUUID() }, resetAt))
      .toEqual({ requested: false, reason: "not_waiting" });

    const outcomes = await Promise.all([
      requestProviderLimitResumeRetry(db, input, resetAt),
      requestProviderLimitResumeRetry(db, input, resetAt),
    ]);
    const [request] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId));
    expect(outcomes).toContainEqual({ requested: true, requestId: request.id });
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, agentId))).toEqual([request]);
    expect(request).toMatchObject({ companyId, status: "deferred_issue_execution", reason: "task_retry",
      payload: { issueId: issue.id, taskRetry: { initiatedBy: "provider_limit_reset", sourceRunId: run.id } } });
    const audit = await db.select().from(activityLog).where(eq(activityLog.entityId, issue.id));
    expect(audit.filter(event => event.action === "issue.retry_requested")).toMatchObject([
      { actorType: "system", actorId: "provider-limit-reset", companyId, runId: run.id },
    ]);
    expect(await requestProviderLimitResumeRetry(db, input, resetAt)).toEqual({ requested: false, reason: "not_waiting" });
  });

  it("limits owner policy changes to one revision and filters Observe evidence through native issue access", async () => {
    function api(actor: Request["actor"]) {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db), errorHandler);
      return request(app);
    }
    const owner = api({ type: "board", userId: ownerId, source: "session", companyIds: [companyId] });
    const agent = api({ type: "agent", agentId: randomUUID(), companyId, source: "agent_key" });
    const nonOwner = api({ type: "board", userId: "member", source: "session", companyIds: [companyId] });
    const key = api({ type: "board", userId: ownerId, source: "board_key", companyIds: [companyId] });
    const path = `/companies/${companyId}/governance`;
    const patch = { expectedRevision: 0, policy: { schemaVersion: 1, mode: "observe", emergencyStop: false } };
    expect((await owner.get(path).expect(200)).body).toMatchObject({ revision: 0, policy: { mode: "disabled" } });
    await owner.get(`${path}/recovery`).expect(403);
    await agent.patch(path).send(patch).expect(403);
    await nonOwner.patch(path).send(patch).expect(403);
    await key.patch(path).send(patch).expect(403);
    await owner.patch(`/companies/${randomUUID()}/governance`).send(patch).expect(403);
    await owner.patch(path).send({ ...patch, userId: ownerId }).expect(400);
    const writes = await Promise.all([owner.patch(path).send(patch), owner.patch(path).send(patch)]);
    expect(writes.map(response => response.status).sort()).toEqual([200, 409]);
    expect((await owner.get(`${path}/revisions`).expect(200)).body).toMatchObject([
      { revision: 1, authorizedBy: ownerId, policy: { mode: "observe" } },
    ]);
    const now = new Date();
    const hidden = await seedRecovery(now, new Date(now.getTime() + HOUR_MS), "Provider reported an allowance reset", "private");
    const visible = await seedRecovery(now, new Date(now.getTime() + HOUR_MS), "Provider reported an allowance reset");
    await db.update(heartbeatRuns).set({ status: "running", finishedAt: null }).where(eq(heartbeatRuns.id, hidden.run.id));
    const activeAgent = { type: "agent", companyId, agentId: hidden.agentId, runId: hidden.run.id, source: "agent_jwt" } as const;
    expect((await api(activeAgent).get(`${path}/agent-policy`).expect(200)).body)
      .toMatchObject({ revision: 1, mode: "observe", emergencyStop: false, proposalsOpen: false });
    await api({ ...activeAgent, runId: visible.run.id }).get(`${path}/agent-policy`).expect(403);
    await api(activeAgent).get(`/companies/${randomUUID()}/governance/agent-policy`).expect(403);
    await api(activeAgent).get(`${path}/recovery`).expect(403);
    const incidentIds = (await owner.get(`${path}/recovery`).expect(200)).body.map((row: { id: string }) => row.id);
    expect(incidentIds).toContain(visible.action.id);
    expect(incidentIds).not.toContain(hidden.action.id);
    await owner.post(`${path}/recovery/${hidden.action.id}/cancel`).expect(404);
    await agent.post(`${path}/recovery/${visible.action.id}/cancel`).expect(403);
    await owner.post(`${path}/recovery/${visible.action.id}/cancel`).expect(204);
    await owner.post(`${path}/recovery/${visible.action.id}/cancel`).expect(204);
    expect(await requestProviderLimitResumeRetry(db, visible.input, new Date(now.getTime() + HOUR_MS)))
      .toEqual({ requested: false, reason: "not_waiting" });
    const audit = await db.select().from(activityLog).where(eq(activityLog.entityId, visible.issue.id));
    expect(audit.filter(event => event.action === "governance.recovery_cancelled")).toMatchObject([{ actorId: ownerId }]);
  });

  it("rejects pending automatic recovery across a stop and re-enable while allowing fresh incidents", async () => {
    const userId = ownerId;
    const observedAt = new Date(Date.now() - 60_000);
    const resetAt = new Date(Date.now() + HOUR_MS);
    const twoWaiting = await Promise.all([0, 1].map(() => seedRecovery(observedAt, resetAt, "Provider reported an allowance reset")));
    const activePolicy = { schemaVersion: 1, mode: "observe", emergencyStop: true } as const;
    await saveGovernancePolicy(db, { companyId, userId, expectedRevision: 0, policy: activePolicy });
    expect(await requestProviderLimitResumeRetry(db, twoWaiting[0].input, resetAt))
      .toEqual({ requested: false, reason: "governance_recovery_stopped" });
    const observedWhileStopped = await seedRecovery(new Date(), resetAt, "Provider reported an allowance reset");
    await saveGovernancePolicy(db, { companyId, userId, expectedRevision: 1, policy: { ...activePolicy, emergencyStop: false } });
    expect(await requestProviderLimitResumeRetry(db, twoWaiting[1].input, resetAt))
      .toEqual({ requested: false, reason: "governance_recovery_stopped" });
    expect(await requestProviderLimitResumeRetry(db, observedWhileStopped.input, resetAt))
      .toEqual({ requested: false, reason: "governance_recovery_stopped" });
    for (const waiting of [...twoWaiting, observedWhileStopped]) {
      expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, waiting.agentId))).toEqual([]);
    }
    const fresh = await seedRecovery(new Date(), resetAt, "Provider reported an allowance reset");
    expect(await requestProviderLimitResumeRetry(db, fresh.input, resetAt)).toMatchObject({ requested: true });
  });

  it("reconstructs a persisted provider deadline on worker startup and dispatches its native Retry once", async () => {
    const resetAt = new Date(Date.now() - 60_000);
    const seeded = await seedRecovery(new Date(resetAt.getTime() - 5 * HOUR_MS), resetAt,
      "Provider reported an allowance reset");
    const resume = vi.fn(async (_companyId: string, _requestId: string) => {});
    const onError = vi.fn();
    async function startAndStopWorker() {
      const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError });
      try {
        const worker = registerProviderLimitResumeWork(db, coordinator, {
          resume, schedulingSuppressed: async () => false,
        }, () => true);
        await worker.ready;
      } finally {
        await coordinator.stop();
      }
    }
    await startAndStopWorker();
    const [receipt] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, seeded.agentId));
    expect(receipt).toMatchObject({ status: "deferred_issue_execution", reason: "task_retry" });
    expect(resume).toHaveBeenCalledWith(companyId, receipt.id);
    await startAndStopWorker();
    expect(resume).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });
  it("binds a proposal to native Board approval, rejects stale revisions, and applies once", async () => {
    const now = new Date();
    const reset = new Date(now.getTime() + HOUR_MS);
    const incident = await seedRecovery(now, reset, "Provider reported an allowance reset");
    const [active] = await db.insert(heartbeatRuns).values({
      companyId, agentId: incident.agentId, status: "running",
    }).returning();
    function api(actor: Request["actor"]) {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db), approvalRoutes(db), errorHandler);
      return request(app);
    }
    const owner = api({ type: "board", userId: ownerId, source: "local_implicit" });
    const agent = api({ type: "agent", agentId: incident.agentId, runId: active.id, companyId, source: "agent_jwt" });
    const policy = { schemaVersion: 1, mode: "approval", emergencyStop: false } as const;
    const base = `/companies/${companyId}/governance`;
    const proposal = { action: "cancel_provider_recovery", incidentId: incident.action.id, idempotencyKey: randomUUID() };
    await agent.post(`${base}/agent-requests`).send(proposal).expect(403);
    await owner.patch(base).send({ expectedRevision: 0, policy }).expect(200);
    const submitted = await Promise.all([0, 1].map(() => agent.post(`${base}/agent-requests`).send(proposal).expect(200)));
    const [first, duplicate] = submitted.map(response => response.body);
    expect(duplicate.id).toBe(first.id);
    expect(first).toMatchObject({ state: "awaiting_approval", sourceRunId: incident.run.id });
    await agent.post(`/approvals/${first.approvalId}/approve`).send({}).expect(403);
    await owner.post(`${base}/requests/${first.id}/apply`).expect(409);
    await owner.post(`/approvals/${first.approvalId}/approve`).send({}).expect(200);
    await owner.patch(base).send({ expectedRevision: 1, policy }).expect(200);
    await owner.post(`${base}/requests/${first.id}/apply`).expect(409);

    const refreshed = (await agent.post(`${base}/agent-requests`).send({ ...proposal, idempotencyKey: randomUUID() }).expect(200)).body;
    await owner.post(`/approvals/${refreshed.approvalId}/approve`).send({}).expect(200);
    const [approved] = await db.select().from(approvals).where(eq(approvals.id, refreshed.approvalId));
    await db.update(approvals).set({ payload: { ...approved.payload, issueId: randomUUID() } }).where(eq(approvals.id, approved.id));
    await owner.post(`${base}/requests/${refreshed.id}/apply`).expect(409);
    await db.update(approvals).set({ payload: approved.payload }).where(eq(approvals.id, approved.id));
    const apply = () => owner.post(`${base}/requests/${refreshed.id}/apply`).expect(200);
    expect((await Promise.all([apply(), apply()])).map(response => response.body.state)).toEqual(["succeeded", "succeeded"]);
    expect(await requestProviderLimitResumeRetry(db, incident.input, reset)).toEqual({ requested: false, reason: "not_waiting" });
    const audit = await db.select().from(activityLog).where(eq(activityLog.entityId, refreshed.approvalId));
    expect(audit.filter(event => event.action === "governance.request_applied")).toHaveLength(1);
  });

  it("enforces opted-in grace and a shared daily limit across concurrent incidents", async () => {
    const reset = new Date(Date.now() - 60_000);
    const observed = new Date(reset.getTime() - 5 * HOUR_MS);
    const first = await seedRecovery(observed, reset, "Provider reported an allowance reset");
    const second = await seedRecovery(observed, reset, "Provider reported an allowance reset");
    await saveGovernancePolicy(db, { companyId, userId: ownerId, expectedRevision: 0, policy: {
      schemaVersion: 1, mode: "policy_autonomy", emergencyStop: false, recovery: { graceSeconds: 30, dailyLimit: 1 },
    } });
    const ready = new Date(reset.getTime() + 30_000);
    expect(await requestProviderLimitResumeRetry(db, first.input, reset)).toEqual({ requested: false, waitUntil: ready });
    const outcomes = await Promise.all([first, second].map(item => requestProviderLimitResumeRetry(db, item.input, ready)));
    expect(outcomes.filter(item => item.requested)).toHaveLength(1);
    expect(outcomes).toContainEqual({ requested: false, reason: "governance_recovery_daily_limit" });
  });

  it("admits a native provider-reset receipt and completes the retry through a mocked model adapter", async () => {
    const reset = new Date(Date.now() - 60_000);
    const incident = await seedRecovery(new Date(reset.getTime() - 5 * HOUR_MS), reset, "Provider reported an allowance reset");
    const directory = await mkdtemp(join(tmpdir(), "governance-retry-workspace-"));
    const adapter = getServerAdapter("codex_local");
    const execute = vi.fn(async () => ({ exitCode: 0, signal: null, timedOut: false, summary: "Recovered after reset" }));
    const heartbeat = heartbeatService(db);
    const failures: unknown[] = [];
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError: error => failures.push(error) });
    registerServerAdapter({ ...adapter, supportsLocalAgentJwt: false, execute });
    try {
      await db.update(agents).set({ adapterType: "codex_local", status: "idle",
        adapterConfig: { cwd: directory }, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      }).where(eq(agents.id, incident.agentId));
      const worker = heartbeat.registerProviderLimitResumeWork(coordinator, () => true);
      await worker.ready;
      await heartbeat.drainActiveRunExecutions();
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, incident.agentId));
      expect(runs.filter(run => run.id !== incident.run.id)).toMatchObject([{ status: "succeeded", issueId: incident.issue.id }]);
      expect(execute).toHaveBeenCalledTimes(1);
      expect(failures).toEqual([]);
    } finally {
      await coordinator.stop();
      await heartbeat.drainActiveRunExecutions();
      registerServerAdapter(adapter);
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("keeps a billing refusal manual even when its failure includes a future retry timestamp", async () => {
    const now = new Date();
    const reset = new Date(now.getTime() + HOUR_MS);
    const incident = await seedRecovery(now, reset, "Provider reported an allowance reset");
    const result = incident.run.resultJson?.providerFailure as Record<string, unknown>;
    await db.update(heartbeatRuns).set({ resultJson: { providerFailure: { ...result, providerCode: "insufficient_quota" } } })
      .where(eq(heartbeatRuns.id, incident.run.id));
    expect(await requestProviderLimitResumeRetry(db, incident.input, reset)).toEqual({ requested: false, reason: "reset_unknown" });
  });

  it("clears prior quota-exhaustion cooldown on a grant after paid credits are enabled", async () => {
    const now = new Date();
    const failedAt = new Date(now.getTime() - 60_000);
    const resetAt = new Date(now.getTime() + 4 * HOUR_MS);
    const agentId = randomUUID();
    const appId = randomUUID();
    const connectionId = randomUUID();
    const grantId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: `agent-${agentId.slice(0, 6)}`, role: "engineer" });
    await db.insert(toolApplications).values({ id: appId, companyId, applicationKey: `app-${appId}`, name: "Google Antigravity", type: "mcp_http" });
    await db.insert(toolConnections).values({
      id: connectionId,
      companyId,
      applicationId: appId,
      name: "Google Antigravity",
      uid: `ai-${connectionId}`,
      connectionPurpose: "ai",
      transport: "runtime_auth",
      authKind: "oauth",
      credentialPolicy: "shared",
      status: "active",
      enabled: true,
      healthStatus: "ok",
      config: { ai: { provider: "google", method: "subscription", usePaidCredits: false } },
    });
    await db.insert(connectionGrants).values({
      id: grantId,
      companyId,
      connectionId,
      kind: "user",
      subjectUserId: "user-1",
      status: "active",
    });
    await db.insert(heartbeatRuns).values({
      id: randomUUID(),
      companyId,
      agentId,
      invocationSource: "assignment",
      status: "failed",
      startedAt: failedAt,
      finishedAt: failedAt,
      contextSnapshot: { aiConnection: { connectionId, grantId, provider: "google", method: "subscription" } },
      resultJson: {
        providerFailure: {
          schema: "paperclip.provider-failure.v1",
          provider: "antigravity",
          phase: "turn",
          category: "quota_exhausted",
          message: "Google Antigravity reached its quota limit.",
          retryAt: resetAt.toISOString(),
          retryability: "requires_action",
        },
      },
    });
    const credential = { kind: "grants" as const, grantIds: [grantId] };
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential, now })).toMatchObject({
      category: "quota_exhausted",
      grantId,
    });
    await db.update(toolConnections).set({
      config: {
        ai: { provider: "google", method: "subscription", usePaidCredits: true },
        aiPaidCreditsEnabledAt: now.toISOString(),
      },
    }).where(eq(toolConnections.id, connectionId));
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential, now })).toBeNull();
    await db.update(toolConnections).set({
      config: {
        ai: { provider: "google", method: "subscription", usePaidCredits: false },
        aiPaidCreditsEnabledAt: now.toISOString(),
      },
    }).where(eq(toolConnections.id, connectionId));
    expect(await agentProviderLimitCooldown(db, { companyId, agentId, credential, now })).toMatchObject({
      category: "quota_exhausted",
      grantId,
    });
  });
});
