import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { activityLog, agents, agentWakeupRequests, companies, companyMemberships, createDb, heartbeatRuns, issueRecoveryActions, issues } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { startEmbeddedPostgresTestDatabase } from "../../__tests__/helpers/embedded-postgres.js";
import { agentProviderLimitCooldown, planNativeStartupRetry } from "./native-startup-retry.js";
import { NATIVE_PROVIDER_USAGE_LIMIT, registerProviderLimitResumeWork, requestProviderLimitResumeRetry } from "./provider-limit-resume.js";
import { governanceRoutes } from "../../routes/governance.js";
import { errorHandler } from "../../middleware/error-handler.js";
import { saveGovernancePolicy } from "../governance/policy.js";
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
      .toEqual({ revision: 1, mode: "observe", emergencyStop: false });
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
});
