import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import {
  activityLog, agents, companies, companyMemberships, costEvents, createDb, goals, governanceNotifications, governanceObjectives,
  governanceRequests, heartbeatRuns, issues,
} from "@paperclipai/db";
import type { GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { conflict } from "../errors.js";
import { errorHandler } from "../middleware/error-handler.js";
import { governanceRoutes } from "../routes/governance.js";
import {
  GOVERNANCE_HIRE_CAP_REFUSAL_DEDUPE_MS, GOVERNANCE_HIRE_CAP_REFUSED_ACTION, GOVERNANCE_HIRE_DAILY_LIMIT_CODE, GOVERNANCE_HIRE_WORKER_CAP_CODE, recordGovernedHireCapRefusal,
} from "../services/governance/hire-kinds.js";
import {
  evaluateGovernanceNotifications, GOVERNANCE_NOTIFICATION_COOLDOWN_MS, listGovernanceNotifications,
} from "../services/governance/notifications.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const HOUR = 60 * 60_000;
const catalog = { allowedModels: [{ adapterType: "gemini_local", model: "gemini-2.5-pro" }], allowedSkillKeys: [] };
const hire: NonNullable<GovernancePolicy["hire"]> = { maxActiveGovernedWorkers: 1, maxMonthlyBudgetCents: 5000,
  allowedAdapterTypes: ["gemini_local"], allowedRoles: ["engineer"], maxHiresPerDay: 1 };

/** Spec section 10: the owner is told when an objective budget, a native budget block or a governed hire cap blocks progress. */
describe("governance limit notifications", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-limit-notifications-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed(policy: Partial<GovernancePolicy> | null = { mode: "policy_autonomy" }) {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Limit fixture", issuePrefix: `L${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const [agent] = await db.insert(agents).values({ companyId, name: "Planner", status: "idle", adapterType: "process",
      runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0 } } }).returning();
    const f = { companyId, owner, agent: agent! };
    if (policy) await setPolicy(f, policy);
    return f;
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  async function setPolicy(f: Pick<Fixture, "companyId" | "owner">, policy: Partial<GovernancePolicy>) {
    const { revision } = await getGovernancePolicy(db, f.companyId);
    return saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "approval", emergencyStop: false, ...policy } as GovernancePolicy });
  }

  async function objective(f: Fixture, values: { lastDecision: string; budgetCents?: number | null; metric?: string }) {
    const [goal] = await db.insert(goals).values({ companyId: f.companyId, title: "Grow", status: "active" }).returning();
    await db.insert(governanceObjectives).values({ goalId: goal!.id, companyId: f.companyId, plannerAgentId: f.agent.id,
      metric: values.metric ?? "signups", target: 10, progress: 1, deadline: new Date(Date.now() + 30 * 24 * HOUR), cooldownMinutes: 60,
      maxPlanningTasks: 1, ownerUserId: f.owner, revision: 1, lastDecision: values.lastDecision, budgetCents: values.budgetCents ?? null });
    return goal!;
  }

  /** Known spend booked to a task under the goal (counts toward the objective budget). */
  async function spend(f: Fixture, goalId: string, cents: number) {
    const [issue] = await db.insert(issues).values({ companyId: f.companyId, title: "Work", status: "done", goalId }).returning();
    await db.insert(costEvents).values({ companyId: f.companyId, agentId: f.agent.id, issueId: issue!.id, provider: "openai",
      model: "m", costCents: cents, occurredAt: new Date(), billingType: "metered_api" });
  }

  const ownerActor = (f: Fixture) => ({ type: "board", userId: f.owner, source: "local_implicit" } as never);
  const rows = (companyId: string) => db.select().from(governanceNotifications).where(eq(governanceNotifications.companyId, companyId));
  const open = async (companyId: string) => (await rows(companyId)).filter(row => row.resolvedAt === null);
  const sends = (companyId: string) => db.select().from(activityLog)
    .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, "governance.owner_notified")));

  it("raises, deduplicates and resolves an objective budget notification when the budget is raised", async () => {
    const f = await seed();
    const goal = await objective(f, { lastDecision: "objective_budget_reached", budgetCents: 100,
      metric: "signups with sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" });
    await spend(f, goal.id, 150);
    const t0 = new Date();

    expect(await evaluateGovernanceNotifications(db, f.companyId, { now: t0 })).toEqual({ reason: "evaluated", sent: 1 });
    const [row] = await open(f.companyId);
    expect(row).toMatchObject({ condition: "objective_budget_reached", subjectType: "goal", subjectId: goal.id, notifyCount: 1,
      details: expect.objectContaining({ budgetCents: 100, spentCents: 150 }) });
    expect(row!.message).toContain("objective budget");
    expect(row!.message).not.toContain("sk-ant-api03");
    expect((await listGovernanceNotifications(db, f.companyId, ownerActor(f), { now: t0 })).map(entry => entry.goalId)).toEqual([goal.id]);

    // Dedupe: repeated evaluations inside the cooldown send nothing; after it a still-present condition resends.
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(t0.getTime() + HOUR) })).sent).toBe(0);
    expect(await sends(f.companyId)).toHaveLength(1);
    const later = new Date(t0.getTime() + GOVERNANCE_NOTIFICATION_COOLDOWN_MS + 1);
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: later })).sent).toBe(1);

    // The owner raises the budget: resolved at the next evaluation, even before the objective is evaluated again.
    await db.update(governanceObjectives).set({ budgetCents: 500 }).where(eq(governanceObjectives.goalId, goal.id));
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(later.getTime() + HOUR) })).sent).toBe(0);
    expect(await open(f.companyId)).toEqual([]);
    expect(await listGovernanceNotifications(db, f.companyId, ownerActor(f))).toEqual([]);
  });

  it("raises and resolves a native budget block on the objective planner", async () => {
    const f = await seed();
    const goal = await objective(f, { lastDecision: "native_budget_block" });
    const t0 = new Date();
    // No live block: the stale decision alone is not reported.
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: t0 })).sent).toBe(0);
    expect(await open(f.companyId)).toEqual([]);

    await db.update(companies).set({ pausedAt: new Date(), pauseReason: "manual" }).where(eq(companies.id, f.companyId));
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(t0.getTime() + 60_000) })).sent).toBe(1);
    const [row] = await open(f.companyId);
    expect(row).toMatchObject({ condition: "objective_native_budget_block", subjectId: goal.id,
      details: expect.objectContaining({ scopeType: "company", plannerAgentId: f.agent.id }) });
    expect(row!.message).not.toContain("Limit fixture");
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(t0.getTime() + 120_000) })).sent).toBe(0);

    await db.update(companies).set({ pausedAt: null, pauseReason: null }).where(eq(companies.id, f.companyId));
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(t0.getTime() + 180_000) });
    expect(await open(f.companyId)).toEqual([]);

    // Outside Policy autonomy the evaluator never waits on budgets: no notice even with a stale decision.
    await db.update(companies).set({ pausedAt: new Date(), pauseReason: "manual" }).where(eq(companies.id, f.companyId));
    await setPolicy(f, { mode: "approval" });
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(t0.getTime() + 240_000) });
    expect(await open(f.companyId)).toEqual([]);
  });

  it("drops an objective budget notice once the goal no longer waits on a budget, despite a stale decision", async () => {
    const f = await seed();
    const goal = await objective(f, { lastDecision: "objective_budget_reached", budgetCents: 100 });
    await spend(f, goal.id, 150);
    const t0 = new Date();
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: t0 })).sent).toBe(1);

    // On hold: the evaluator stops before budgets, so the stored decision is stale and the notice resolves.
    await db.update(governanceObjectives).set({ holdReason: "owner_hold" }).where(eq(governanceObjectives.goalId, goal.id));
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(t0.getTime() + 60_000) });
    expect(await open(f.companyId)).toEqual([]);

    // Hold lifted but the goal is no longer active, then the deadline passes: still no notice.
    await db.update(governanceObjectives).set({ holdReason: null }).where(eq(governanceObjectives.goalId, goal.id));
    await db.update(goals).set({ status: "completed" }).where(eq(goals.id, goal.id));
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(t0.getTime() + 120_000) });
    expect(await open(f.companyId)).toEqual([]);
    await db.update(goals).set({ status: "active" }).where(eq(goals.id, goal.id));
    await db.update(governanceObjectives).set({ deadline: new Date(t0.getTime() + 150_000) }).where(eq(governanceObjectives.goalId, goal.id));
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(t0.getTime() + 180_000) });
    expect(await open(f.companyId)).toEqual([]);
  });

  it("records a real cap refusal from the agent submit path, once under concurrency, and keeps the notice for 24 hours", async () => {
    const f = await seed({ mode: "approval", experiments: catalog, hire: { ...hire, maxHiresPerDay: 5 } });
    const runId = (await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.agent.id, status: "running" })
      .returning())[0]!.id;
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      req.actor = { type: "agent", agentId: f.agent.id, runId, companyId: f.companyId, source: "agent_jwt" } as Request["actor"];
      next();
    });
    app.use(governanceRoutes(db), errorHandler);
    const body = (name: string) => ({ action: "worker_hire", name, role: "engineer", title: "Reviewer", capabilities: "Reviews.",
      adapterType: "gemini_local", model: "gemini-2.5-pro", desiredSkills: [], reportsTo: f.agent.id, budgetMonthlyCents: 2500,
      reason: "The review backlog needs a dedicated worker.", idempotencyKey: randomUUID() });
    const submit = (name: string) => request(app).post(`/companies/${f.companyId}/governance/agent-requests`).send(body(name));
    const refusalRows = () => db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, GOVERNANCE_HIRE_CAP_REFUSED_ACTION)));

    const first = await submit("First");
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    // The open request holds the only slot: the next submit is refused with the unchanged 409 and the refusal is recorded.
    const refused = await submit("Second");
    expect(refused.status).toBe(409);
    expect(refused.body.details?.code ?? refused.body.code).toBe(GOVERNANCE_HIRE_WORKER_CAP_CODE);
    expect(await refusalRows()).toHaveLength(1);
    expect((await refusalRows())[0]).toMatchObject({ agentId: f.agent.id,
      details: { code: GOVERNANCE_HIRE_WORKER_CAP_CODE, maxActiveGovernedWorkers: 1 } });

    // Concurrent refusals inside the dedupe window still write one row (advisory lock).
    const responses = await Promise.all([submit("A"), submit("B"), submit("C")]);
    expect(responses.map(response => response.status)).toEqual([409, 409, 409]);
    expect(await refusalRows()).toHaveLength(1);

    // Once the last row is older than the dedupe window, a repeated refusal writes a fresh row, so a refusal 23 hours
    // after the first one keeps the notice open for another 24 hours.
    const [row] = await refusalRows();
    await db.update(activityLog).set({ createdAt: new Date(Date.now() - GOVERNANCE_HIRE_CAP_REFUSAL_DEDUPE_MS - 60_000) })
      .where(eq(activityLog.id, row!.id));
    expect((await submit("Later")).status).toBe(409);
    expect(await refusalRows()).toHaveLength(2);

    // A refusal just under 24 hours old (its row up to one dedupe window older) still holds the notice open; only the
    // invalidated open request removes the other blocked demand.
    await db.update(governanceRequests).set({ invalidatedAt: new Date() }).where(eq(governanceRequests.companyId, f.companyId));
    await db.insert(agents).values({ companyId: f.companyId, name: "Governed", status: "idle", adapterType: "process",
      metadata: { governanceRequestId: randomUUID() } });
    await db.delete(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, GOVERNANCE_HIRE_CAP_REFUSED_ACTION)));
    const now = new Date();
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "agent", actorId: f.agent.id, agentId: f.agent.id,
      action: GOVERNANCE_HIRE_CAP_REFUSED_ACTION, entityType: "agent", entityId: f.agent.id,
      details: { code: GOVERNANCE_HIRE_WORKER_CAP_CODE }, createdAt: new Date(now.getTime() - 24 * HOUR - 30 * 60_000) });
    await evaluateGovernanceNotifications(db, f.companyId, { now });
    expect((await open(f.companyId)).map(entry => entry.condition)).toContain("governed_hire_worker_cap");
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(now.getTime() + GOVERNANCE_HIRE_CAP_REFUSAL_DEDUPE_MS) });
    expect((await open(f.companyId)).map(entry => entry.condition)).not.toContain("governed_hire_worker_cap");
  });

  it("records a governed hire cap refusal once per agent and cap, and reports it while the cap is full", async () => {
    const f = await seed({ mode: "approval", experiments: catalog, hire });
    const now = new Date();
    // One governed hire applied in the last 24 hours fills the daily cap of 1 and the worker cap of 1.
    const [worker] = await db.insert(agents).values({ companyId: f.companyId, name: "Hired", status: "pending_approval",
      adapterType: "gemini_local", runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0 } } }).returning();
    const [applied] = await db.insert(governanceRequests).values({ companyId: f.companyId, agentId: f.agent.id, action: "worker_hire",
      actionHash: "x", idempotencyKey: randomUUID(), policyRevision: 1, expiresAt: new Date(now.getTime() + HOUR),
      appliedAt: new Date(now.getTime() - HOUR), appliedByType: "user", appliedById: f.owner, targetType: "agent", targetId: worker!.id,
      origin: "agent" }).returning();

    // Full caps without blocked demand are not a notice. (The fixture worker is reported as governed hire drift; the
    // cap assertions below only look at the cap conditions.)
    const caps = async () => (await open(f.companyId)).filter(row => row.condition.startsWith("governed_hire_") && row.condition !== "governed_hire_drift");
    await evaluateGovernanceNotifications(db, f.companyId, { now });
    expect(await caps()).toEqual([]);

    // Refusals are recorded only for worker_hire cap codes, once per agent and cap per 24 hours.
    const input = { companyId: f.companyId, agentId: f.agent.id, action: "worker_hire" };
    await recordGovernedHireCapRefusal(db, { ...input, action: "routine_pause" },
      conflict("cap", { code: GOVERNANCE_HIRE_DAILY_LIMIT_CODE, maxHiresPerDay: 1 }));
    await recordGovernedHireCapRefusal(db, input, conflict("other", { code: "governance_hire_catalog" }));
    await recordGovernedHireCapRefusal(db, input, new Error("not http"));
    for (let i = 0; i < 3; i += 1)
      await recordGovernedHireCapRefusal(db, input, conflict("cap", { code: GOVERNANCE_HIRE_DAILY_LIMIT_CODE, maxHiresPerDay: 1 }));
    const refusals = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, GOVERNANCE_HIRE_CAP_REFUSED_ACTION)));
    expect(refusals).toHaveLength(1);
    expect(refusals[0]).toMatchObject({ actorType: "agent", agentId: f.agent.id,
      details: { code: GOVERNANCE_HIRE_DAILY_LIMIT_CODE, maxHiresPerDay: 1 } });

    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: new Date() })).sent).toBe(1);
    expect((await caps()).map(row => row.condition)).toEqual(["governed_hire_daily_cap"]);
    expect((await caps())[0]).toMatchObject({ subjectType: "company", subjectId: f.companyId,
      details: expect.objectContaining({ maxHiresPerDay: 1, hiredLastDay: 1, proposalRefused: true }) });
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: new Date() })).sent).toBe(0);

    // A worker cap refusal adds the worker cap notice.
    await recordGovernedHireCapRefusal(db, input, conflict("cap", { code: GOVERNANCE_HIRE_WORKER_CAP_CODE, maxActiveGovernedWorkers: 1 }));
    expect((await evaluateGovernanceNotifications(db, f.companyId, { now: new Date() })).sent).toBe(1);
    expect((await caps()).map(row => row.condition).sort()).toEqual(["governed_hire_daily_cap", "governed_hire_worker_cap"]);
    expect((await listGovernanceNotifications(db, f.companyId, ownerActor(f))).map(row => row.condition)
      .filter(condition => condition !== "governed_hire_drift").sort()).toEqual(["governed_hire_daily_cap", "governed_hire_worker_cap"]);

    // The 24-hour window passes and the hired worker is terminated: both caps free up and both notices resolve.
    await db.update(governanceRequests).set({ appliedAt: new Date(now.getTime() - 25 * HOUR) }).where(eq(governanceRequests.id, applied!.id));
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, worker!.id));
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date() });
    expect(await caps()).toEqual([]);
  });

  it("reports an open hire request the daily cap keeps from being applied", async () => {
    const f = await seed({ mode: "approval", experiments: catalog, hire: { ...hire, maxActiveGovernedWorkers: 5 } });
    const now = new Date();
    const base = { companyId: f.companyId, agentId: f.agent.id, action: "worker_hire" as const, actionHash: "x", policyRevision: 2,
      targetType: "agent", origin: "agent" as const, expiresAt: new Date(now.getTime() + HOUR) };
    const [applied] = await db.insert(governanceRequests).values({ ...base, idempotencyKey: randomUUID(), targetId: randomUUID(),
      appliedAt: new Date(now.getTime() - HOUR), appliedByType: "user", appliedById: f.owner }).returning();
    const [pending] = await db.insert(governanceRequests).values({ ...base, idempotencyKey: randomUUID(), targetId: randomUUID() }).returning();

    expect((await evaluateGovernanceNotifications(db, f.companyId, { now })).sent).toBe(1);
    expect((await open(f.companyId)).map(row => row.condition)).toEqual(["governed_hire_daily_cap"]);
    expect((await open(f.companyId))[0]!.message).toContain("an open hire request cannot be applied");

    // The open request is declined (invalidated): no blocked demand remains, so the notice resolves.
    await db.update(governanceRequests).set({ invalidatedAt: now }).where(eq(governanceRequests.id, pending!.id));
    await evaluateGovernanceNotifications(db, f.companyId, { now: new Date(now.getTime() + 60_000) });
    expect(await open(f.companyId)).toEqual([]);
    expect(applied).toBeDefined();
  });

  it("creates nothing while governance is disabled", async () => {
    const f = await seed(null);
    const goal = await objective(f, { lastDecision: "objective_budget_reached", budgetCents: 1 });
    await spend(f, goal.id, 10);
    await objective(f, { lastDecision: "native_budget_block" });
    await db.update(companies).set({ pausedAt: new Date(), pauseReason: "manual" }).where(eq(companies.id, f.companyId));
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "agent", actorId: f.agent.id, agentId: f.agent.id,
      action: GOVERNANCE_HIRE_CAP_REFUSED_ACTION, entityType: "agent", entityId: f.agent.id,
      details: { code: GOVERNANCE_HIRE_DAILY_LIMIT_CODE } });
    expect(await evaluateGovernanceNotifications(db, f.companyId)).toEqual({ reason: "governance_disabled", sent: 0 });
    expect(await rows(f.companyId)).toEqual([]);
    expect(await sends(f.companyId)).toEqual([]);
    expect(await listGovernanceNotifications(db, f.companyId, ownerActor(f))).toEqual([]);
  });
});
