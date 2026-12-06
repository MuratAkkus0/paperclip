import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import {
  activityLog, agents, companies, companyMemberships, createDb, goals, governanceExperiments, governanceNotifications,
  governanceObjectives, heartbeatRuns, issueRecoveryActions, issues, routines,
} from "@paperclipai/db";
import { createRoutineSchema, governanceHealthMetricsSchema, governanceRequestSchema, type GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { durationStats, GOVERNANCE_HEALTH_WITHHELD_REASON, nearestRank } from "../services/governance/health.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { GOVERNANCE_REPLAYED_ACTION } from "../services/governance/requests.js";
import { recordGovernanceWorkerSuccess, resetGovernanceWorkerRuns } from "../services/governance/worker-runs.js";
import { NATIVE_PROVIDER_USAGE_LIMIT } from "../services/native-runtime/provider-limit-resume.js";
import { routineService } from "../services/routines.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("governance health metrics (spec section 13)", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-health-");
    db = createDb(database.connectionString);
    resetGovernanceWorkerRuns();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Health fixture", issuePrefix: `H${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [worker, helper] = await db.insert(agents).values([
      { companyId, name: "Worker", status: "idle", adapterType: "process", runtimeConfig: off },
      { companyId, name: "Helper", status: "idle", adapterType: "process", runtimeConfig: off },
    ]).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: worker!.id, status: "running" }).returning();
    const heartbeat = { wakeup: vi.fn(async () => null) };
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db, { heartbeat }), approvalRoutes(db), errorHandler);
      return request(app);
    };
    return {
      companyId, owner, worker: worker!, helper: helper!, run: run!, heartbeat, base: `/companies/${companyId}/governance`,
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

  const readHealth = async (f: Fixture) => governanceHealthMetricsSchema.parse((await f.ownerApi.get(`${f.base}/health`).expect(200)).body);

  async function incident(f: Fixture, createdAt: Date, evidence: Record<string, unknown>, issueId?: string) {
    const [issue] = issueId ? [{ id: issueId }] : await db.insert(issues).values({ companyId: f.companyId, title: "Provider limit",
      status: "blocked", assigneeAgentId: f.worker.id }).returning();
    const [row] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId, sourceIssueId: issue!.id, kind: "active_run_watchdog", ownerType: "system", cause: NATIVE_PROVIDER_USAGE_LIMIT,
      fingerprint: randomUUID(), nextAction: "Retry the task.", createdAt, updatedAt: createdAt,
      evidence: { runId: randomUUID(), ...evidence },
    }).returning();
    return row!;
  }

  const experimentBase = (f: Fixture, agentId: string) => ({
    companyId: f.companyId, agentId, hypothesis: "A better model", adapterType: "process", candidatePatch: { model: "m2" },
    candidateHash: randomUUID(), primaryMetric: "success_rate", minSample: 1, maxDurationHours: 24, maxCostCents: 100,
    rollbackPlan: "Restore", proposedByAgentId: agentId,
  });

  it("is owner-only, company-scoped and refused while governance is disabled", async () => {
    const f = await seed();
    const other = await seed();
    // Disabled (the default): refused, nothing is read.
    const disabled = await f.ownerApi.get(`${f.base}/health`).expect(403);
    expect(disabled.body.error ?? disabled.text).toMatch(/Enable governance/);
    await setPolicy(f, { mode: "observe" });
    await readHealth(f);
    // Agents and another company's owner are refused; an invalid period is a 400 for the owner only.
    await f.agentApi.get(`${f.base}/health`).expect(403);
    await other.ownerApi.get(`${f.base}/health`).expect(403);
    await f.ownerApi.get(`${f.base}/health?from=not-a-date`).expect(400);
    await other.ownerApi.get(`${f.base}/health?from=not-a-date`).expect(403);
    // Disabling again refuses again.
    await setPolicy(f, { mode: "disabled" });
    await f.ownerApi.get(`${f.base}/health`).expect(403);
  });

  it("reports explicit nulls and zeros for a company with no governance activity", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const health = await readHealth(f);
    expect(health.mode).toBe("approval");
    expect(health.queues.map(queue => [queue.queue, queue.open, queue.overdue, queue.lastSuccessAt, queue.lastSuccessSource])).toEqual([
      ["objectives", 0, 0, null, null], ["experiments", 0, 0, null, null], ["notifications", 0, 0, null, null],
      ["provider_recovery", 0, 0, null, null],
    ]);
    expect(health.recoveryLatency).toEqual({ count: 0, p50Ms: null, p90Ms: null, truncated: false });
    expect(health.approvalDelays.createdToDecision).toEqual({ count: 0, p50Ms: null, p90Ms: null });
    expect(health.policyDenials).toEqual({ total: 0, byReason: [], truncated: false });
    expect(health.duplicateSuppression).toEqual({ idempotentReplays: 0, duplicateRequestsRefused: 0, notificationsDeduplicated: 0 });
    expect(health.experimentOutcomes).toEqual({ kept: 0, rolledBack: 0, stopped: 0, insufficientEvidence: 0 });
    expect(health.unmeasured.length).toBeGreaterThan(0);
    expect(Object.keys(health.rules)).toEqual(expect.arrayContaining(["objectives", "recoveryLatency", "approvalDelays"]));
  });

  it("measures replays, duplicate refusals, denials and approval delays from a real request flow", async () => {
    const f = await seed();
    const other = await seed();
    await setPolicy(f, { mode: "approval" });
    await setPolicy(other, { mode: "approval" });
    const routine = await routineService(db, { heartbeat: f.heartbeat }).create(f.companyId, createRoutineSchema.parse({
      title: "Routine", description: "Check the queue.", status: "active", assigneeAgentId: f.worker.id, goalId: null,
      concurrencyPolicy: "skip_if_active", catchUpPolicy: "skip_missed", activityGatePolicy: "always", activityGateScope: "company", variables: [],
    }), { userId: f.owner, agentId: null });
    const [row] = await db.select().from(routines).where(eq(routines.id, routine.id));
    const proposal = { action: "routine_pause", routineId: row!.id, expectedRevisionId: row!.latestRevisionId, idempotencyKey: randomUUID() };
    const submitted = governanceRequestSchema.parse((await f.agentApi.post(`${f.base}/agent-requests`).send(proposal).expect(200)).body);
    // Replay: same key, the stored request comes back and one audit row is written; further replays in the same run
    // return the request again but write nothing more (replays skip the daily cap, so the log cannot grow without bound).
    for (let i = 0; i < 3; i += 1)
      expect((await f.agentApi.post(`${f.base}/agent-requests`).send(proposal).expect(200)).body.id).toBe(submitted.id);
    // Same action under a new key: refused as a duplicate (audited denial with its code).
    const duplicate = await f.agentApi.post(`${f.base}/agent-requests`).send({ ...proposal, idempotencyKey: randomUUID() }).expect(409);
    expect(duplicate.body.details).toMatchObject({ code: "governance_request_duplicate_open", requestId: submitted.id });
    // A refused owner apply before approval is another denial.
    await f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`).expect(409);
    await f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}).expect(200);
    await f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`).expect(200);

    const replays = await db.select().from(activityLog).where(eq(activityLog.action, GOVERNANCE_REPLAYED_ACTION));
    expect(replays.filter(entry => entry.companyId === f.companyId)).toEqual([expect.objectContaining({
      actorType: "agent", actorId: f.worker.id, runId: f.run.id, details: { requestId: submitted.id, action: "routine_pause" } })]);

    const health = await readHealth(f);
    expect(health.duplicateSuppression).toMatchObject({ idempotentReplays: 1, duplicateRequestsRefused: 1 });
    expect(health.policyDenials.total).toBe(2);
    expect(health.policyDenials.byReason).toEqual(expect.arrayContaining([
      { reason: "This exact action already has an open request.", status: 409, count: 1 },
    ]));
    expect(health.policyDenials.byReason.reduce((sum, entry) => sum + entry.count, 0)).toBe(2);
    for (const stats of [health.approvalDelays.createdToDecision, health.approvalDelays.decisionToApply, health.approvalDelays.createdToApply]) {
      expect(stats.count).toBe(1);
      expect(stats.p50Ms).not.toBeNull();
      expect(stats.p50Ms).toBe(stats.p90Ms);
    }
    // Another company sees none of it.
    const isolated = await readHealth(other);
    expect(isolated.duplicateSuppression).toEqual({ idempotentReplays: 0, duplicateRequestsRefused: 0, notificationsDeduplicated: 0 });
    expect(isolated.policyDenials.total).toBe(0);
    expect(isolated.approvalDelays.createdToApply.count).toBe(0);
  });

  it("derives queue backlog, recovery latency and failures, deduplicated notifications and experiment outcomes from seeded rows", async () => {
    const f = await seed();
    const other = await seed();
    await setPolicy(f, { mode: "approval" });
    await setPolicy(other, { mode: "approval" });
    const now = Date.now();

    // Provider recovery: two requested Retries (10 and 30 minutes after opening), one give-up, one owner cancel, one overdue wait.
    const t = (ago: number) => new Date(now - ago);
    const opened = t(3 * HOUR);
    await incident(f, opened, { providerLimitResume: { state: "requested", requestId: randomUUID(),
      requestedAt: new Date(opened.getTime() + 10 * MINUTE).toISOString() } });
    await incident(f, opened, { providerLimitResume: { state: "requested", requestId: randomUUID(),
      requestedAt: new Date(opened.getTime() + 30 * MINUTE).toISOString() } });
    await incident(f, opened, { providerLimitResume: { state: "not_requested", reason: "reset_stale", decidedAt: t(HOUR).toISOString() } });
    await incident(f, opened, { providerLimitResume: { state: "cancelled", reason: "company_owner_cancelled", decidedAt: t(HOUR).toISOString() } });
    const waiting = await incident(f, t(2 * HOUR), { providerLimitResetAt: t(HOUR).toISOString(), providerLimitAutomatic: true });
    // Outside the period: not measured.
    await incident(f, t(10 * 24 * HOUR), { providerLimitResume: { state: "not_requested", reason: "task_changed", decidedAt: t(9 * 24 * HOUR).toISOString() } });
    const settledAt = t(20 * MINUTE);
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "system", actorId: "recovery",
      action: "issue.provider_limit_retry_settled", entityType: "issue", entityId: waiting.sourceIssueId, createdAt: settledAt });

    // Objectives: one ahead of its deadline, one past it with the target unmet, one on hold, one already met.
    const objective = async (deadline: Date, extra: Partial<typeof governanceObjectives.$inferInsert> = {}) => {
      const [goal] = await db.insert(goals).values({ companyId: f.companyId, title: "Goal", status: "active" }).returning();
      await db.insert(governanceObjectives).values({ goalId: goal!.id, companyId: f.companyId, plannerAgentId: f.worker.id, metric: "m",
        target: 10, progress: 1, deadline, cooldownMinutes: 60, maxPlanningTasks: 2, ownerUserId: f.owner, revision: 1, ...extra });
    };
    const missed = t(5 * HOUR);
    await objective(t(-24 * HOUR));
    await objective(missed);
    await objective(t(HOUR), { holdReason: "owner_hold" });
    await objective(t(HOUR), { progress: 10 });

    // Experiments: a running one past its end, a keep decision overdue, and closed outcomes in and outside the period.
    await db.insert(governanceExperiments).values([
      { ...experimentBase(f, f.worker.id), state: "running", startedAt: t(30 * HOUR), endsAt: t(HOUR) },
      { ...experimentBase(f, f.helper.id), state: "evaluating", candidateRevisionId: randomUUID(),
        evaluation: { recommendation: "keep" }, evaluatedAt: t(25 * HOUR) },
      { ...experimentBase(f, f.worker.id), state: "kept" },
      { ...experimentBase(f, f.worker.id), state: "rolled_back" },
      { ...experimentBase(f, f.worker.id), state: "rolled_back" },
      { ...experimentBase(f, f.worker.id), state: "insufficient_evidence", updatedAt: t(20 * 24 * HOUR) },
    ]);

    // Notifications: one re-observed after its last send (deduplicated) but stale now, one fresh, one resolved.
    await db.insert(governanceNotifications).values([
      { companyId: f.companyId, condition: "experiment_decision_overdue", subjectType: "experiment", subjectId: randomUUID(), severity: "medium",
        message: "m", observedSince: t(5 * HOUR), lastObservedAt: t(HOUR), firstNotifiedAt: t(4 * HOUR), lastNotifiedAt: t(4 * HOUR), notifyCount: 1 },
      { companyId: f.companyId, condition: "governed_hire_drift", subjectType: "agent", subjectId: f.worker.id, severity: "high",
        message: "m", observedSince: t(MINUTE), lastObservedAt: t(MINUTE) },
      { companyId: f.companyId, condition: "objective_planning_stalled", subjectType: "goal", subjectId: randomUUID(), severity: "medium",
        message: "m", observedSince: t(5 * HOUR), lastObservedAt: t(3 * HOUR), resolvedAt: t(2 * HOUR) },
    ]);

    const workerPass = new Date("2026-12-05T08:00:00.000Z");
    recordGovernanceWorkerSuccess("objectives", f.companyId, workerPass);

    const health = await readHealth(f);
    const byQueue = Object.fromEntries(health.queues.map(queue => [queue.queue, queue]));
    expect(byQueue.objectives).toMatchObject({ open: 1, overdue: 1, oldestOverdueSince: missed.toISOString(),
      lastSuccessAt: workerPass.toISOString(), lastSuccessSource: "process_memory", truncated: false });
    expect(byQueue.experiments).toMatchObject({ open: 2, overdue: 2, oldestOverdueSince: t(25 * HOUR).toISOString(),
      lastSuccessAt: null, lastSuccessSource: null });
    expect(byQueue.notifications).toMatchObject({ open: 2, overdue: 1, oldestOverdueSince: t(HOUR).toISOString(), lastSuccessAt: null });
    expect(byQueue.provider_recovery).toMatchObject({ open: 1, overdue: 1, lastSuccessAt: settledAt.toISOString(),
      lastSuccessSource: "activity_log" });
    expect(health.recoveryLatency).toEqual({ count: 2, p50Ms: 10 * MINUTE, p90Ms: 30 * MINUTE, truncated: false });
    expect(health.recoveryFailures).toEqual({ total: 1, byReason: [{ reason: "reset_stale", count: 1 }], ownerCancelled: 1 });
    expect(health.duplicateSuppression.notificationsDeduplicated).toBe(1);
    expect(health.experimentOutcomes).toEqual({ kept: 1, rolledBack: 2, stopped: 0, insufficientEvidence: 0 });

    // A wider period includes the older incident and outcome; the same rows and period give the same numbers.
    const from = new Date(now - 30 * 24 * HOUR).toISOString();
    const to = new Date(now + MINUTE).toISOString();
    const wide = governanceHealthMetricsSchema.parse((await f.ownerApi.get(`${f.base}/health`).query({ from, to }).expect(200)).body);
    expect(wide.recoveryFailures.byReason).toEqual([{ reason: "reset_stale", count: 1 }, { reason: "task_changed", count: 1 }]);
    expect(wide.experimentOutcomes.insufficientEvidence).toBe(1);
    const again = governanceHealthMetricsSchema.parse((await f.ownerApi.get(`${f.base}/health`).query({ from, to }).expect(200)).body);
    expect({ ...again, generatedAt: null }).toEqual({ ...wide, generatedAt: null });

    // Cross-company isolation: the other company sees none of these rows or worker passes.
    const isolated = await readHealth(other);
    expect(isolated.queues.every(queue => queue.open === 0 && queue.overdue === 0 && queue.lastSuccessAt === null)).toBe(true);
    expect(isolated.recoveryLatency.count).toBe(0);
    expect(isolated.experimentOutcomes).toEqual({ kept: 0, rolledBack: 0, stopped: 0, insufficientEvidence: 0 });
  });

  it("follows native task read access for denial reasons, deduplicated notifications, settlements and recovery", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const now = Date.now();
    const t = (ago: number) => new Date(now - ago);
    const [hidden] = await db.insert(issues).values({ companyId: f.companyId, title: "Private chat", status: "blocked",
      assigneeAgentId: f.worker.id, originKind: "responsibility_dashboard", originId: "someone-else" }).returning();
    const [visible] = await db.insert(issues).values({ companyId: f.companyId, title: "Visible", status: "blocked",
      assigneeAgentId: f.worker.id, originKind: "manual" }).returning();
    const hiddenIncident = await incident(f, t(2 * HOUR), { providerLimitResetAt: t(HOUR).toISOString(), providerLimitAutomatic: true }, hidden!.id);

    // Denials: about the hidden task (directly and through its recovery incident), about the visible task, and one
    // carrying a credential-shaped value that the history sanitizer removes.
    const denial = (entityType: string, entityId: string, reason: string, status: number) => ({ companyId: f.companyId,
      actorType: "user", actorId: f.owner, action: "governance.request_denied", entityType, entityId, createdAt: t(HOUR),
      details: { attempt: "apply", status, reason, code: null } });
    const secret = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789";
    await db.insert(activityLog).values([
      denial("issue", hidden!.id, "A in_review task cannot be transferred.", 409),
      denial("recovery_incident", hiddenIncident.id, "Recovery for Private chat is settled.", 409),
      denial("issue", visible!.id, "A done task cannot be transferred.", 409),
      denial("company", f.companyId, secret, 422),
    ]);

    // Deduplicated notifications: bound to the hidden task, bound to the visible task, and bound to no task.
    const notification = (issueId: string | null) => ({ companyId: f.companyId, condition: "provider_recovery_manual" as const,
      subjectType: "recovery_action", subjectId: randomUUID(), issueId, severity: "high" as const, message: "m",
      observedSince: t(5 * HOUR), lastObservedAt: t(HOUR), firstNotifiedAt: t(4 * HOUR), lastNotifiedAt: t(4 * HOUR), notifyCount: 1 });
    await db.insert(governanceNotifications).values([notification(hidden!.id), notification(visible!.id), notification(null)]);

    // Settlements: the newest is on the hidden task, so the visible one is reported.
    const settlement = (entityId: string, createdAt: Date) => ({ companyId: f.companyId, actorType: "system", actorId: "recovery",
      action: "issue.provider_limit_retry_settled", entityType: "issue", entityId, createdAt });
    await db.insert(activityLog).values([settlement(hidden!.id, t(MINUTE)), settlement(visible!.id, t(30 * MINUTE))]);

    const health = await readHealth(f);
    expect(health.policyDenials.total).toBe(4);
    expect(health.policyDenials.byReason[0]).toEqual({ reason: GOVERNANCE_HEALTH_WITHHELD_REASON, status: 409, count: 2 });
    expect(health.policyDenials.byReason).toHaveLength(3);
    expect(health.policyDenials.byReason).toEqual(expect.arrayContaining([
      { reason: "A done task cannot be transferred.", status: 409, count: 1 },
      { reason: expect.not.stringContaining("sk-ant"), status: 422, count: 1 },
    ]));
    expect(JSON.stringify(health)).not.toMatch(/in_review|Private chat|sk-ant/);
    expect(health.duplicateSuppression.notificationsDeduplicated).toBe(2);
    const recovery = health.queues.find(queue => queue.queue === "provider_recovery")!;
    expect(recovery).toMatchObject({ open: 0, overdue: 0, lastSuccessAt: t(30 * MINUTE).toISOString(), lastSuccessSource: "activity_log" });
  });

  it("reads active recovery incidents directly, whatever the number of newer settled incidents", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "approval" });
    const now = Date.now();
    // An active incident whose automatic Retry is overdue, last updated long ago ...
    const stale = new Date(now - 3 * 24 * HOUR);
    await incident(f, stale, { providerLimitResetAt: new Date(now - 2 * 24 * HOUR).toISOString(), providerLimitAutomatic: true });
    // ... behind more than 100 newer settled incidents (the size of the owner recovery list).
    const [issue] = await db.insert(issues).values({ companyId: f.companyId, title: "Busy", status: "blocked",
      assigneeAgentId: f.worker.id }).returning();
    await db.insert(issueRecoveryActions).values(Array.from({ length: 105 }, (_, index) => ({
      companyId: f.companyId, sourceIssueId: issue!.id, kind: "active_run_watchdog", ownerType: "system",
      cause: NATIVE_PROVIDER_USAGE_LIMIT, fingerprint: randomUUID(), nextAction: "Retry the task.", status: "resolved",
      createdAt: new Date(now - HOUR + index), updatedAt: new Date(now - HOUR + index),
      evidence: { runId: randomUUID(), providerLimitResume: { state: "not_requested", reason: "reset_stale" } },
    })));
    const recovery = (await readHealth(f)).queues.find(queue => queue.queue === "provider_recovery")!;
    expect(recovery).toMatchObject({ open: 1, overdue: 1, oldestOverdueSince: new Date(now - 2 * 24 * HOUR).toISOString(), truncated: false });
  });

  it("computes nearest-rank percentiles deterministically", () => {
    expect(nearestRank([], 0.5)).toBeNull();
    expect(nearestRank([5], 0.9)).toBe(5);
    expect(durationStats([30, 10, 20, 40])).toEqual({ count: 4, p50Ms: 20, p90Ms: 40 });
    expect(durationStats([-1, Number.NaN, 7])).toEqual({ count: 1, p50Ms: 7, p90Ms: 7 });
    expect(durationStats([])).toEqual({ count: 0, p50Ms: null, p90Ms: null });
  });
});
