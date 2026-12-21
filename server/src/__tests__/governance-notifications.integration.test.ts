import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import {
  activityLog, agents, companies, companyMemberships, createDb, goals, governanceExperiments, governanceNotifications,
  governanceObjectives, governanceRequests, issueRecoveryActions, issues, routineRevisions, routines,
} from "@paperclipai/db";
import { governanceSummarySchema, type GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { governanceRoutes } from "../routes/governance.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { NATIVE_PROVIDER_USAGE_LIMIT } from "../services/native-runtime/provider-limit-resume.js";
import {
  evaluateGovernanceNotifications, GOVERNANCE_NOTIFICATION_COOLDOWN_MS, GOVERNANCE_OBJECTIVE_STALL_MS, listGovernanceNotifications,
  registerGovernanceNotificationWork,
} from "../services/governance/notifications.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const HOUR = 60 * 60_000;

describe("governance owner notifications", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-notifications-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed(mode: GovernancePolicy["mode"] | null = "approval") {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Notification fixture", issuePrefix: `N${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const [agent] = await db.insert(agents).values({ companyId, name: "Worker", status: "idle", adapterType: "process",
      runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0 } } }).returning();
    if (mode) await setPolicy(companyId, owner, { mode });
    const app = express();
    app.use(express.json(), (req, _res, next) => { req.actor = { type: "board", userId: owner, source: "local_implicit" } as Request["actor"]; next(); });
    app.use(governanceRoutes(db), errorHandler);
    return { companyId, owner, agent: agent!, ownerApi: request(app), base: `/companies/${companyId}/governance` };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  async function setPolicy(companyId: string, owner: string, policy: Partial<GovernancePolicy>) {
    const { revision } = await getGovernancePolicy(db, companyId);
    return saveGovernancePolicy(db, { companyId, userId: owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "approval", emergencyStop: false, ...policy } as GovernancePolicy });
  }

  /** A native provider-limit hold whose automatic Retry gave up (needs a person). */
  async function exhaustedRecovery(f: Fixture) {
    const [issue] = await db.insert(issues).values({ companyId: f.companyId, title: "Blocked on provider", status: "blocked",
      assigneeAgentId: f.agent.id }).returning();
    const [hold] = await db.insert(issueRecoveryActions).values({
      companyId: f.companyId, sourceIssueId: issue!.id, kind: "active_run_watchdog", ownerType: "system", cause: NATIVE_PROVIDER_USAGE_LIMIT,
      fingerprint: randomUUID(), nextAction: "Retry the task",
      evidence: { runId: randomUUID(), providerLimitResume: { state: "not_requested", reason: "automatic_retry_budget_used" } },
    }).returning();
    return { issue: issue!, hold: hold! };
  }

  const ownerActor = (f: Fixture) => ({ type: "board", userId: f.owner, source: "local_implicit" } as never);
  const rows = (companyId: string) => db.select().from(governanceNotifications).where(eq(governanceNotifications.companyId, companyId));
  const sends = (companyId: string) => db.select().from(activityLog)
    .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "governance.owner_notified")));

  it("notifies once, deduplicates across evaluations and restarts, and resends after the cooldown", async () => {
    const f = await seed();
    const { issue, hold } = await exhaustedRecovery(f);
    const t0 = new Date();

    expect(await evaluateGovernanceNotifications(db, f.companyId, { now: t0 })).toEqual({ reason: "evaluated", sent: 1 });
    const [row] = await rows(f.companyId);
    expect(row).toMatchObject({ condition: "provider_recovery_manual", subjectId: hold.id, issueId: issue.id, notifyCount: 1,
      severity: "high", resolvedAt: null });
    expect(row!.message).toContain("automatic retry budget used");
    const [audit] = await sends(f.companyId);
    expect(audit).toMatchObject({ actorType: "system", entityType: "issue", entityId: issue.id });
    expect(audit!.details).toMatchObject({ notificationId: row!.id, condition: "provider_recovery_manual", notifyCount: 1 });

    // Repeated evaluations inside the cooldown send nothing.
    for (const offset of [1, 60_000, 6 * HOUR]) {
      expect((await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(t0.getTime() + offset) })).sent).toBe(0);
    }
    // A restart (a fresh client and process state) reads the persisted send and does not resend.
    const restarted = createDb(database.connectionString);
    try {
      expect((await evaluateGovernanceNotifications(restarted, f.companyId, { now: new Date(t0.getTime() + 12 * HOUR) })).sent).toBe(0);
    } finally {
      await restarted.$client.end({ timeout: 1 });
    }
    expect(await sends(f.companyId)).toHaveLength(1);

    // After the cooldown a still-present condition is sent again.
    const later = new Date(t0.getTime() + GOVERNANCE_NOTIFICATION_COOLDOWN_MS + 1);
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: later })).sent).toBe(1);
    expect((await rows(f.companyId))[0]).toMatchObject({ notifyCount: 2, lastNotifiedAt: later });
    expect(await sends(f.companyId)).toHaveLength(2);

    // The owner summary lists it with its send history.
    const summary = governanceSummarySchema.parse((await f.ownerApi.get(`${f.base}/summary`).expect(200)).body);
    expect(summary.notifications).toEqual([expect.objectContaining({ id: row!.id, condition: "provider_recovery_manual",
      issueId: issue.id, notifyCount: 2, subject: { type: "recovery_action", id: hold.id } })]);

    // The condition clears: resolved and hidden. Recurring inside the cooldown does not resend.
    await db.update(issueRecoveryActions).set({ status: "resolved" }).where(eq(issueRecoveryActions.id, hold.id));
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(later.getTime() + HOUR) })).sent).toBe(0);
    expect((await rows(f.companyId))[0]!.resolvedAt).not.toBeNull();
    expect(await listGovernanceNotifications(db, f.companyId, { type: "board", userId: f.owner, source: "local_implicit" } as never)).toEqual([]);
    await db.update(issueRecoveryActions).set({ status: "active" }).where(eq(issueRecoveryActions.id, hold.id));
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(later.getTime() + 2 * HOUR) })).sent).toBe(0);
    expect((await rows(f.companyId))[0]).toMatchObject({ resolvedAt: null, notifyCount: 2 });
  });

  it("stays silent while governance is disabled", async () => {
    const f = await seed(null);
    await exhaustedRecovery(f);
    expect(await evaluateGovernanceNotifications(db, f.companyId)).toEqual({ reason: "governance_disabled", sent: 0 });
    expect(await rows(f.companyId)).toEqual([]);
    expect(await sends(f.companyId)).toEqual([]);

    // Disabling an enabled company stops sends and hides open notifications.
    const g = await seed();
    await exhaustedRecovery(g);
    const t0 = new Date();
    expect((await evaluateGovernanceNotifications(db, g.companyId, { now: t0 })).sent).toBe(1);
    await setPolicy(g.companyId, g.owner, { mode: "disabled" });
    const later = new Date(t0.getTime() + GOVERNANCE_NOTIFICATION_COOLDOWN_MS + 1);
    expect(await evaluateGovernanceNotifications(db, g.companyId, { now: later })).toEqual({ reason: "governance_disabled", sent: 0 });
    expect(await sends(g.companyId)).toHaveLength(1);
    expect(await listGovernanceNotifications(db, g.companyId, { type: "board", userId: g.owner, source: "local_implicit" } as never)).toEqual([]);
    // The save that disabled governance resolved the open notification, since no evaluation runs while disabled.
    expect((await rows(g.companyId))[0]!.resolvedAt).not.toBeNull();
  });

  it("does not show a notice from before an off period when governance is enabled again", async () => {
    const f = await seed();
    const { hold } = await exhaustedRecovery(f);
    expect((await evaluateGovernanceNotifications(db, f.companyId)).sent).toBe(1);
    expect(await listGovernanceNotifications(db, f.companyId, ownerActor(f))).toHaveLength(1);
    await setPolicy(f.companyId, f.owner, { mode: "disabled" });
    // The condition clears while governance is off (no evaluation can see it).
    await db.update(issueRecoveryActions).set({ status: "resolved" }).where(eq(issueRecoveryActions.id, hold.id));
    await setPolicy(f.companyId, f.owner, { mode: "approval" });
    // Before the queued evaluation runs, the summary lists nothing stale.
    expect(await listGovernanceNotifications(db, f.companyId, ownerActor(f))).toEqual([]);
    expect((await rows(f.companyId))[0]!.resolvedAt).not.toBeNull();
  });

  it("keeps companies isolated", async () => {
    const a = await seed();
    const b = await seed();
    const { hold } = await exhaustedRecovery(a);
    expect((await evaluateGovernanceNotifications(db, b.companyId)).sent).toBe(0);
    expect(await rows(b.companyId)).toEqual([]);
    expect((await evaluateGovernanceNotifications(db, a.companyId)).sent).toBe(1);
    expect((await rows(a.companyId)).map(row => row.subjectId)).toEqual([hold.id]);
    // B's evaluation never resolves A's notification, and B's owner never sees it.
    await evaluateGovernanceNotifications(db, b.companyId);
    expect((await rows(a.companyId))[0]!.resolvedAt).toBeNull();
    const summary = governanceSummarySchema.parse((await b.ownerApi.get(`${b.base}/summary`).expect(200)).body);
    expect(summary.notifications).toEqual([]);
    // B's owner cannot read A's summary.
    await b.ownerApi.get(`${a.base}/summary`).expect(403);
  });

  it("waits for a stalled objective, reports overdue experiment decisions and sends a hire withdrawal once", async () => {
    const f = await seed();
    const [goal] = await db.insert(goals).values({ companyId: f.companyId, title: "Grow" }).returning();
    await db.insert(governanceObjectives).values({ goalId: goal!.id, companyId: f.companyId, plannerAgentId: f.agent.id, metric: "signups",
      target: 10, progress: 1, deadline: new Date(Date.now() + 30 * 24 * HOUR), cooldownMinutes: 60, maxPlanningTasks: 1,
      ownerUserId: f.owner, revision: 1, lastDecision: "planning_limit" });
    const t0 = new Date();
    const [experiment] = await db.insert(governanceExperiments).values({
      companyId: f.companyId, agentId: f.agent.id, state: "evaluating", hypothesis: "A better model", adapterType: "process",
      candidatePatch: { model: "m2" }, candidateHash: "h", primaryMetric: "success_rate", minSample: 1, maxDurationHours: 24,
      maxCostCents: 100, rollbackPlan: "Restore", proposedByAgentId: f.agent.id, candidateRevisionId: randomUUID(),
      evaluation: { recommendation: "keep" }, evaluatedAt: new Date(t0.getTime() - 25 * HOUR),
    }).returning();
    const [hire] = await db.insert(governanceRequests).values({
      companyId: f.companyId, agentId: f.agent.id, action: "worker_hire", actionHash: "x", idempotencyKey: randomUUID(), policyRevision: 1,
      expiresAt: new Date(t0.getTime() + HOUR), appliedAt: new Date(t0.getTime() - 2 * HOUR), targetType: "agent", targetId: randomUUID(),
      origin: "agent", applyResult: { withdrawn: { at: new Date(t0.getTime() - HOUR).toISOString(), reason: "policy_changed" } },
    }).returning();

    await evaluateGovernanceNotifications(db, f.companyId, { now: t0 });
    const byCondition = async () => new Map((await rows(f.companyId)).map(row => [row.condition, row]));
    let current = await byCondition();
    // The objective is recorded but not sent until it has waited the stall period.
    expect(current.get("objective_planning_stalled")).toMatchObject({ subjectId: goal!.id, notifyCount: 0, lastNotifiedAt: null });
    expect(current.get("experiment_decision_overdue")).toMatchObject({ subjectId: experiment!.id, notifyCount: 1 });
    expect(current.get("governed_hire_withdrawn")).toMatchObject({ subjectId: hire!.id, notifyCount: 1 });
    expect((await listGovernanceNotifications(db, f.companyId, { type: "board", userId: f.owner, source: "local_implicit" } as never))
      .map(row => row.condition).sort()).toEqual(["experiment_decision_overdue", "governed_hire_withdrawn"]);

    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(t0.getTime() + GOVERNANCE_OBJECTIVE_STALL_MS) });
    expect((await byCondition()).get("objective_planning_stalled")).toMatchObject({ notifyCount: 1 });

    // After the cooldown repeating conditions resend; the one-off withdrawal does not.
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(t0.getTime() + GOVERNANCE_NOTIFICATION_COOLDOWN_MS + 1) });
    current = await byCondition();
    expect(current.get("experiment_decision_overdue")!.notifyCount).toBe(2);
    expect(current.get("governed_hire_withdrawn")!.notifyCount).toBe(1);
    expect(current.get("objective_planning_stalled")!.notifyCount).toBe(1);
  });

  /** An active routine run by the agent, with a native revision to bind a routine_pause request to. */
  async function ownRoutine(f: Fixture, assigneeAgentId = f.agent.id) {
    const [routine] = await db.insert(routines).values({ companyId: f.companyId, title: "Sweep", assigneeAgentId, status: "active" }).returning();
    const [revision] = await db.insert(routineRevisions).values({ companyId: f.companyId, routineId: routine!.id, revisionNumber: 1,
      title: "Sweep", snapshot: {} as never, createdByUserId: f.owner }).returning();
    await db.update(routines).set({ latestRevisionId: revision!.id }).where(eq(routines.id, routine!.id));
    return { routineId: routine!.id, expectedRevisionId: revision!.id };
  }

  it("reports when the daily automatic apply cap holds back a request that would otherwise be applied automatically", async () => {
    const f = await seed();
    await setPolicy(f.companyId, f.owner, { mode: "policy_autonomy", autoApply: { kinds: ["routine_pause"], dailyLimit: 1 } });
    const now = new Date();
    const base = { companyId: f.companyId, agentId: f.agent.id, action: "routine_pause" as const, actionHash: "x", policyRevision: 2,
      targetType: "routine", origin: "agent" as const };
    await db.insert(governanceRequests).values({ ...base, idempotencyKey: randomUUID(), expiresAt: new Date(now.getTime() + HOUR),
      appliedAt: new Date(now.getTime() - HOUR), appliedByType: "system" });
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now })).sent).toBe(0);

    // An open routine_pause whose routine the agent no longer runs would never be applied automatically: no notice.
    const other = (await db.insert(agents).values({ companyId: f.companyId, name: "Other", status: "idle", adapterType: "process",
      runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0 } } }).returning())[0]!;
    const foreign = await ownRoutine(f, other.id);
    await db.insert(governanceRequests).values({ ...base, idempotencyKey: randomUUID(), expiresAt: new Date(now.getTime() + HOUR),
      targetId: foreign.routineId, params: foreign, paramsHash: "foreign" });
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now })).sent).toBe(0);
    expect((await rows(f.companyId)).filter(row => row.resolvedAt === null)).toEqual([]);

    // An eligible one (the agent's own active routine at its current revision) is reported.
    const own = await ownRoutine(f);
    const [waiting] = await db.insert(governanceRequests).values({ ...base, idempotencyKey: randomUUID(),
      expiresAt: new Date(now.getTime() + HOUR), targetId: own.routineId, params: own, paramsHash: "own" }).returning();
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now })).sent).toBe(1);
    expect((await rows(f.companyId)).find(row => row.resolvedAt === null)).toMatchObject({ condition: "auto_apply_cap_reached",
      subjectId: f.companyId, details: expect.objectContaining({ dailyLimit: 1, requestId: waiting!.id, action: "routine_pause" }) });

    // Once the routine is paused natively the request can no longer be applied automatically: the notice resolves.
    await db.update(routines).set({ status: "paused" }).where(eq(routines.id, own.routineId));
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(now.getTime() + 60_000) });
    expect((await rows(f.companyId)).filter(row => row.resolvedAt === null)).toEqual([]);

    // The authorizing owner is no longer an active owner: automatic apply cannot happen, so no notice.
    await db.update(routines).set({ status: "active" }).where(eq(routines.id, own.routineId));
    await db.update(companyMemberships).set({ status: "suspended" }).where(and(eq(companyMemberships.companyId, f.companyId),
      eq(companyMemberships.principalId, f.owner)));
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(now.getTime() + 120_000) });
    expect((await rows(f.companyId)).filter(row => row.resolvedAt === null)).toEqual([]);
  });

  it("lists a delayed condition that came back inside the cooldown only after its new observation has waited the delay", async () => {
    const f = await seed();
    const [goal] = await db.insert(goals).values({ companyId: f.companyId, title: "Grow" }).returning();
    await db.insert(governanceObjectives).values({ goalId: goal!.id, companyId: f.companyId, plannerAgentId: f.agent.id, metric: "signups",
      target: 10, progress: 1, deadline: new Date(Date.now() + 30 * 24 * HOUR), cooldownMinutes: 60, maxPlanningTasks: 1,
      ownerUserId: f.owner, revision: 1, lastDecision: "planning_limit" });
    const t0 = new Date();
    await evaluateGovernanceNotifications(db, f.companyId, { now: t0 });
    const sentAt = new Date(t0.getTime() + GOVERNANCE_OBJECTIVE_STALL_MS);
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: sentAt })).sent).toBe(1);
    expect(await listGovernanceNotifications(db, f.companyId, ownerActor(f), { now: sentAt })).toHaveLength(1);

    // Clears, then comes back inside the cooldown: a new observation starts and the earlier send is kept.
    await db.update(governanceObjectives).set({ lastDecision: "planned" }).where(eq(governanceObjectives.goalId, goal!.id));
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(sentAt.getTime() + HOUR) });
    await db.update(governanceObjectives).set({ lastDecision: "planning_limit" }).where(eq(governanceObjectives.goalId, goal!.id));
    const back = new Date(sentAt.getTime() + 2 * HOUR);
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: back })).sent).toBe(0);
    expect((await rows(f.companyId))[0]).toMatchObject({ resolvedAt: null, observedSince: back, notifyCount: 1 });
    expect(await listGovernanceNotifications(db, f.companyId, ownerActor(f), { now: back })).toEqual([]);
    expect(await listGovernanceNotifications(db, f.companyId, ownerActor(f),
      { now: new Date(back.getTime() + GOVERNANCE_OBJECTIVE_STALL_MS) })).toHaveLength(1);
  });

  it("never resolves rows past a condition query's cap", async () => {
    const f = await seed();
    const holds = [];
    for (let index = 0; index < 3; index += 1) holds.push((await exhaustedRecovery(f)).hold);
    const t0 = new Date();
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: t0 })).sent).toBe(3);
    // With a cap of two, the third hold is past the cap: it stays open with its original observation start.
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(t0.getTime() + HOUR), observeLimit: 2 });
    const open = (await rows(f.companyId)).filter(row => row.resolvedAt === null);
    expect(open).toHaveLength(3);
    expect(open.every(row => row.observedSince.getTime() === t0.getTime())).toBe(true);
    // Under the cap, a cleared condition still resolves.
    await db.update(issueRecoveryActions).set({ status: "resolved" }).where(eq(issueRecoveryActions.id, holds[0]!.id));
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(t0.getTime() + 2 * HOUR) });
    expect((await rows(f.companyId)).filter(row => row.resolvedAt === null)).toHaveLength(2);
  });

  it("reports governed worker drift and hides task-bound notices from a reader without task access", async () => {
    const f = await seed();
    const { issue } = await exhaustedRecovery(f);
    // A governed hire whose worker no longer matches the bound role.
    await db.insert(governanceRequests).values({
      companyId: f.companyId, agentId: f.agent.id, action: "worker_hire", actionHash: "x", idempotencyKey: randomUUID(), policyRevision: 1,
      expiresAt: new Date(Date.now() + HOUR), appliedAt: new Date(), appliedByType: "user", appliedById: f.owner, targetType: "agent",
      targetId: f.agent.id, origin: "agent", params: { role: "researcher", budgetMonthlyCents: 0, adapterType: "process", model: null,
        desiredSkills: [], reportsTo: null },
    });
    expect((await evaluateGovernanceNotifications(db, f.companyId)).sent).toBe(2);
    const drift = (await rows(f.companyId)).find(row => row.condition === "governed_hire_drift");
    expect(drift).toMatchObject({ subjectType: "agent", subjectId: f.agent.id, severity: "high", issueId: null });
    expect((drift!.details as { mismatches: string[] }).mismatches).toContain("role");

    expect((await listGovernanceNotifications(db, f.companyId, ownerActor(f))).map(row => row.condition).sort())
      .toEqual(["governed_hire_drift", "provider_recovery_manual"]);
    // A board user who is not a member of the company cannot read the task: only the company-level notice remains.
    const stranger = { type: "board", userId: `stranger-${randomUUID()}`, source: "session" } as never;
    const visible = await listGovernanceNotifications(db, f.companyId, stranger);
    expect(visible.map(row => row.condition)).toEqual(["governed_hire_drift"]);
    expect(visible.some(row => row.issueId === issue.id)).toBe(false);
  });

  it("evaluates through the background queue, and a policy save wakes it", async () => {
    const f = await seed(null);
    const { hold } = await exhaustedRecovery(f);
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError });
    try {
      await registerGovernanceNotificationWork(db, coordinator, () => true).ready;
      // No policy yet: the company is not under the evaluator.
      expect(await rows(f.companyId)).toEqual([]);
      await setPolicy(f.companyId, f.owner, { mode: "approval" });
      await vi.waitFor(async () => expect(await sends(f.companyId)).toHaveLength(1), { timeout: 4000 });
      expect((await rows(f.companyId))[0]).toMatchObject({ condition: "provider_recovery_manual", subjectId: hold.id, notifyCount: 1 });
      expect(onError).not.toHaveBeenCalled();
    } finally {
      await coordinator.stop();
    }
  });
});
