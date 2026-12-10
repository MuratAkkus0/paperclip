import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import {
  agents, agentWakeupRequests, companies, companyMemberships, createDb, governanceRequests, heartbeatRuns, issueRecoveryActions, issues, routines,
} from "@paperclipai/db";
import {
  createRoutineSchema, GOVERNANCE_AUTO_APPLY_KINDS, GOVERNANCE_REQUEST_RISK, governancePolicyRevisionHistoryEntrySchema,
  governanceRecoveryIncidentSchema, governanceRequestSchema, governanceSummarySchema, type GovernancePolicy, type GovernanceRequest,
} from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { NATIVE_PROVIDER_USAGE_LIMIT } from "../services/native-runtime/provider-limit-resume.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { previewGovernancePolicy } from "../services/governance/policy-preview.js";
import { nextAutomaticRetry } from "../services/governance/recovery.js";
import { GOVERNANCE_KIND_HANDLERS } from "../services/governance/request-kinds.js";
import { computeGovernanceHealth } from "../services/governance/summary.js";
import { routineService } from "../services/routines.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const HOUR = 60 * 60_000;

describe("governance owner UI data: request details, recovery details, health and policy revisions", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-owner-ui-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Owner UI fixture", issuePrefix: `U${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [worker] = await db.insert(agents).values({ companyId, name: "Worker", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: worker!.id, status: "running" }).returning();
    const heartbeat = { wakeup: vi.fn(async () => null) };
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db, { heartbeat }), approvalRoutes(db), errorHandler);
      return request(app);
    };
    return {
      companyId, owner, worker: worker!, run: run!, heartbeat, base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
      agentApi: api({ type: "agent", agentId: worker!.id, runId: run!.id, companyId, source: "agent_jwt" } as Request["actor"]),
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const setPolicy = async (f: Fixture, policy: Partial<GovernancePolicy>) => {
    const { revision } = await getGovernancePolicy(db, f.companyId);
    return saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "approval", emergencyStop: false, ...policy } as GovernancePolicy });
  };

  async function makeRoutine(f: Fixture) {
    const svc = routineService(db, { heartbeat: f.heartbeat });
    const actor = { userId: f.owner, agentId: null };
    const routine = await svc.create(f.companyId, createRoutineSchema.parse({
      title: `Routine ${randomUUID().slice(0, 6)}`, description: "Check the queue.", status: "active", assigneeAgentId: f.worker.id,
      goalId: null, concurrencyPolicy: "skip_if_active", catchUpPolicy: "skip_missed", activityGatePolicy: "always",
      activityGateScope: "company", variables: [],
    }), actor);
    const [row] = await db.select().from(routines).where(eq(routines.id, routine.id));
    return row!;
  }

  const ownerRequests = async (f: Fixture) =>
    ((await f.ownerApi.get(`${f.base}/requests`).expect(200)).body as unknown[]).map(item => governanceRequestSchema.parse(item));

  it("keeps the risk map in step with the kind handlers", () => {
    for (const [action, handler] of Object.entries(GOVERNANCE_KIND_HANDLERS)) {
      const risk = GOVERNANCE_REQUEST_RISK[action as GovernanceRequest["action"]];
      expect(risk.reversible, action).toBe(handler!.reversible);
      if (!handler!.reversible) expect(risk.risk, action).toBe("high");
    }
    // The owner may pre-authorize any kind an approval card exists for, whatever its risk; agent_delete is always decided.
    expect([...GOVERNANCE_AUTO_APPLY_KINDS].sort()).toEqual(Object.keys(GOVERNANCE_REQUEST_RISK)
      .filter(kind => kind !== "cancel_provider_recovery" && kind !== "agent_delete").sort());
  });

  it("shows the bound description, evidence, sanitized params and the rejection reason with the native decision note", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const routine = await makeRoutine(f);
    const proposal = { action: "routine_pause", routineId: routine.id, expectedRevisionId: routine.latestRevisionId };
    const submitted = governanceRequestSchema.parse((await f.agentApi.post(`${f.base}/agent-requests`)
      .send({ ...proposal, idempotencyKey: randomUUID() }).expect(200)).body);
    expect(submitted).toMatchObject({
      state: "awaiting_approval", requestedByAgentId: f.worker.id, requesterRunId: f.run.id, appliedAt: null, closure: null,
      displayParams: submitted.params,
    });
    expect(submitted.description?.title).toBeTruthy();
    expect(Date.parse(submitted.createdAt)).not.toBeNaN();

    await f.ownerApi.post(`/approvals/${submitted.approvalId}/reject`).send({ decisionNote: "Not this week." }).expect(200);
    const [rejected] = await ownerRequests(f);
    expect(rejected).toMatchObject({ id: submitted.id, state: "rejected",
      closure: { reason: "rejected", source: "derived", closedAt: null, decisionNote: "Not this week." } });
    // The proposing agent sees the reason code but not the owner's decision note.
    const [agentView] = (await f.agentApi.get(`${f.base}/agent-requests`).expect(200)).body as GovernanceRequest[];
    expect(agentView!.closure).toMatchObject({ reason: "rejected", decisionNote: null });

    // A new proposal for the same action closes the rejected one for good: the reason is now recorded.
    const second = governanceRequestSchema.parse((await f.agentApi.post(`${f.base}/agent-requests`)
      .send({ ...proposal, idempotencyKey: randomUUID() }).expect(200)).body);
    const afterSecond = await ownerRequests(f);
    expect(afterSecond.find(item => item.id === submitted.id)!.closure).toMatchObject({ reason: "rejected", source: "recorded" });
    expect(afterSecond.find(item => item.id === submitted.id)!.closure!.closedAt).not.toBeNull();

    // A policy save closes the open request with policy_changed.
    await setPolicy(f, { mode: "approval", emergencyStop: false, protectedAgentIds: [] });
    const afterSave = await ownerRequests(f);
    expect(afterSave.find(item => item.id === second.id)).toMatchObject({ state: "canceled",
      closure: { reason: "policy_changed", source: "recorded", decisionNote: null } });
  });

  async function rejectedRoutineRequest(f: Fixture) {
    await setPolicy(f, { mode: "approval" });
    const routine = await makeRoutine(f);
    const submitted = governanceRequestSchema.parse((await f.agentApi.post(`${f.base}/agent-requests`).send({
      action: "routine_pause", routineId: routine.id, expectedRevisionId: routine.latestRevisionId, idempotencyKey: randomUUID(),
    }).expect(200)).body);
    await f.ownerApi.post(`/approvals/${submitted.approvalId}/reject`).send({ decisionNote: "Not this week." }).expect(200);
    return submitted;
  }

  it("records a rejected request as rejected when it is read after its expiry, with the owner's decision note", async () => {
    const f = await seed();
    const submitted = await rejectedRoutineRequest(f);
    // Before it is recorded the derived reason is rejected even once the expiry has passed.
    await db.update(governanceRequests).set({ expiresAt: new Date(Date.now() - 60_000) }).where(eq(governanceRequests.id, submitted.id));
    const [read] = await ownerRequests(f);
    expect(read).toMatchObject({ id: submitted.id, state: "rejected",
      closure: { reason: "rejected", source: "recorded", decisionNote: "Not this week." } });
    expect(read!.closure!.closedAt).not.toBeNull();
    const [row] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, submitted.id));
    expect(row!.applyResult).toEqual({ invalidated: "rejected" });
  });

  it("keeps a rejected request rejected across a policy save, in the preview and in the recorded closure", async () => {
    const f = await seed();
    const submitted = await rejectedRoutineRequest(f);
    const { revision } = await getGovernancePolicy(db, f.companyId);
    const next = { schemaVersion: 1, mode: "approval", emergencyStop: false, protectedAgentIds: [] };
    const preview = await previewGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision, policy: next });
    expect(preview.invalidatedRequests).toEqual([expect.objectContaining({ id: submitted.id, reason: "rejected" })]);
    await setPolicy(f, next as Partial<GovernancePolicy>);
    const [read] = await ownerRequests(f);
    expect(read).toMatchObject({ id: submitted.id, state: "rejected",
      closure: { reason: "rejected", source: "recorded", decisionNote: "Not this week." } });
  });

  it("sanitizes displayed params, tolerates params its text builder cannot describe and flags a stuck request in health", async () => {
    const f = await seed();
    const saved = await setPolicy(f, { mode: "approval" });
    const routine = await makeRoutine(f);
    const createdAt = new Date(Date.now() - 13 * HOUR);
    await db.insert(governanceRequests).values({
      companyId: f.companyId, agentId: f.worker.id, action: "routine_pause", actionHash: "x".repeat(64), idempotencyKey: randomUUID(),
      policyRevision: saved.revision, expiresAt: new Date(Date.now() + 11 * HOUR), createdAt, origin: "system",
      targetType: "routine", targetId: routine.id, params: { routineId: routine.id, apiKey: "sk-live-should-not-show", note: "n".repeat(400) },
      paramsHash: "y".repeat(64), expectedRevision: routine.latestRevisionId,
    });
    const [item] = await ownerRequests(f);
    expect(item!.state).toBe("awaiting_owner");
    expect(JSON.stringify(item!.displayParams)).not.toContain("sk-live-should-not-show");
    expect(String(item!.displayParams.note).length).toBeLessThan(400);
    expect(item!.requesterRunId).toBeNull();

    const summary = governanceSummarySchema.parse((await f.ownerApi.get(`${f.base}/summary`).expect(200)).body);
    expect(summary.health.level).toBe("attention");
    expect(summary.health.signals).toEqual([expect.objectContaining({ key: "stuck_requests", level: "attention", count: 1 })]);
    expect(summary.health.unmeasured.length).toBeGreaterThan(0);
  });

  it("reports recovery error class, attempts, next retry with grace, queue state and outcome, and marks overdue and backlog health", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "policy_autonomy", recovery: { graceSeconds: 120, dailyLimit: 5 } });
    const resetAt = new Date(Date.now() - HOUR);
    const [failed] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.worker.id, status: "failed",
      errorCode: NATIVE_PROVIDER_USAGE_LIMIT }).returning();
    const [issue] = await db.insert(issues).values({ companyId: f.companyId, title: "Provider limit", status: "blocked",
      assigneeAgentId: f.worker.id }).returning();
    const [waiting] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId, sourceIssueId: issue!.id, kind: "active_run_watchdog", ownerType: "system", cause: NATIVE_PROVIDER_USAGE_LIMIT,
      fingerprint: randomUUID(), nextAction: "Paperclip will retry.", attemptCount: 2, maxAttempts: 3,
      evidence: { runId: failed!.id, providerLimitResetAt: resetAt.toISOString(), providerLimitAutomatic: true },
    }).returning();
    const [issue2] = await db.insert(issues).values({ companyId: f.companyId, title: "Provider limit 2", status: "blocked",
      assigneeAgentId: f.worker.id }).returning();
    const decidedAt = new Date(Date.now() - 30 * 60_000).toISOString();
    const [settled] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId, sourceIssueId: issue2!.id, kind: "active_run_watchdog", ownerType: "system", cause: NATIVE_PROVIDER_USAGE_LIMIT,
      fingerprint: randomUUID(), nextAction: "Retry the task.",
      evidence: { runId: randomUUID(), providerLimitResetAt: resetAt.toISOString(), providerLimitAutomatic: true,
        providerLimitResume: { state: "not_requested", reason: "automatic_retry_budget_used", decidedAt } },
    }).returning();
    await db.insert(agentWakeupRequests).values({ companyId: f.companyId, agentId: f.worker.id, source: "test", status: "queued",
      requestedAt: new Date(Date.now() - HOUR) });

    const incidents = ((await f.ownerApi.get(`${f.base}/recovery`).expect(200)).body as unknown[])
      .map(item => governanceRecoveryIncidentSchema.parse(item));
    const live = incidents.find(item => item.id === waiting!.id)!;
    expect(live).toMatchObject({
      errorCode: NATIVE_PROVIDER_USAGE_LIMIT, attemptCount: 2, maxAttempts: 3, automatic: true,
      nextRetryAt: new Date(resetAt.getTime() + 120_000).toISOString(), nextRetryBasis: "reset_plus_grace",
      retryRequestId: null, retryState: null, retryRunStatus: null, outcome: null,
    });
    const done = incidents.find(item => item.id === settled!.id)!;
    expect(done).toMatchObject({ errorCode: null, automatic: false, nextRetryAt: null, nextRetryBasis: null,
      outcome: { state: "not_requested", reason: "automatic_retry_budget_used", decidedAt } });

    const summary = governanceSummarySchema.parse((await f.ownerApi.get(`${f.base}/summary`).expect(200)).body);
    expect(summary.health.level).toBe("critical");
    expect(summary.health.signals.map(signal => [signal.key, signal.level, signal.count])).toEqual([
      ["overdue_recovery", "critical", 1], ["wakeup_backlog", "attention", 1],
    ]);
  });

  it("lists policy revisions with field changes from the previous revision, owner only and company scoped", async () => {
    const f = await seed();
    const other = await seed();
    expect((await f.ownerApi.get(`${f.base}/revisions`).expect(200)).body).toEqual([]);
    await setPolicy(f, { mode: "observe" });
    await setPolicy(f, { mode: "approval" });
    await setPolicy(f, { mode: "approval", emergencyStop: true });
    await setPolicy(other, { mode: "observe" });
    const entries = ((await f.ownerApi.get(`${f.base}/revisions`).expect(200)).body as unknown[])
      .map(item => governancePolicyRevisionHistoryEntrySchema.parse(item));
    expect(entries.map(entry => [entry.revision, entry.previousRevision, entry.changes])).toEqual([
      [3, 2, [{ path: "emergencyStop", before: false, after: true }]],
      [2, 1, [{ path: "mode", before: "observe", after: "approval" }]],
      [1, 0, [{ path: "mode", before: "disabled", after: "observe" }]],
    ]);
    // Another company's owner and an agent are refused.
    await other.ownerApi.get(`${f.base}/revisions`).expect(403);
    await f.agentApi.get(`${f.base}/revisions`).expect(403);
  });

  it("derives health and the next retry deterministically", () => {
    const now = new Date("2026-12-05T12:00:00.000Z");
    const base = { policy: { mode: "approval" as const, emergencyStop: false }, recovery: [], requests: [], notifications: [], queuedWakeups: 0 };
    expect(computeGovernanceHealth(base, now)).toMatchObject({ level: "healthy", signals: [] });
    const observe = computeGovernanceHealth({ ...base, policy: { mode: "observe", emergencyStop: true } }, now);
    expect(observe.level).toBe("attention");
    expect(observe.signals.map(signal => signal.key)).toEqual(["observe_only", "emergency_stop"]);
    expect(computeGovernanceHealth({ ...base, notifications: [{ severity: "critical" }] }, now).level).toBe("critical");
    expect(computeGovernanceHealth({ ...base, notifications: [{ severity: "low" }] }, now).level).toBe("attention");
    expect(computeGovernanceHealth(base, now)).toEqual(computeGovernanceHealth(base, now));
    // An open request (a freshly approved one included) is stuck only once it was filed more than 12 hours ago.
    const filed = (state: GovernanceRequest["state"], hoursAgo: number) =>
      ({ state, createdAt: new Date(now.getTime() - hoursAgo * HOUR).toISOString() }) as GovernanceRequest;
    expect(computeGovernanceHealth({ ...base, requests: [filed("authorized", 1), filed("awaiting_approval", 11)] }, now))
      .toMatchObject({ level: "healthy", signals: [] });
    expect(computeGovernanceHealth({ ...base, requests: [filed("authorized", 13), filed("awaiting_owner", 13), filed("authorized", 2)] }, now)
      .signals).toEqual([expect.objectContaining({ key: "stuck_requests", count: 2 })]);

    const incident = { automatic: true, state: "active", resetAt: "2026-12-05T10:00:00.000Z", retryRequestId: null };
    expect(nextAutomaticRetry(incident, null)).toEqual({ at: "2026-12-05T10:00:00.000Z", basis: "provider_reset" });
    expect(nextAutomaticRetry(incident, 60)).toEqual({ at: "2026-12-05T10:01:00.000Z", basis: "reset_plus_grace" });
    expect(nextAutomaticRetry({ ...incident, retryRequestId: randomUUID() }, 60)).toEqual({ at: null, basis: null });
    expect(nextAutomaticRetry({ ...incident, resetAt: null }, 60)).toEqual({ at: null, basis: null });
  });
});
