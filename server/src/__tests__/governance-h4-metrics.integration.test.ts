import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import {
  activityLog, agents, companies, companyMemberships, createDb, goals, heartbeatRuns, issueComments, issues,
} from "@paperclipai/db";
import { governancePerformanceSchema, type GovernancePerformanceCohort, type GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { governanceRoutes } from "../routes/governance.js";
import { getGovernanceAgentMetrics } from "../services/governance/caller-views.js";
import { saveGovernanceObjective } from "../services/governance/objectives.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const DAY = 24 * 60 * 60_000;
const HOUR = 60 * 60_000;

describe("governance H4: time to outcome, coordination overhead, objective progress, revenue", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-h4-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  const now = Date.now();
  const at = (daysAgo: number, offsetMs = 0) => new Date(now - daysAgo * DAY + offsetMs);

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "H4 fixture", issuePrefix: `H${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [worker, planner] = await db.insert(agents).values([
      { companyId, name: "Worker", status: "idle", adapterType: "process", runtimeConfig: off, adapterConfig: { model: "m" } },
      { companyId, name: "Planner", status: "idle", adapterType: "process", runtimeConfig: off },
    ]).returning();
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      req.actor = { type: "board", userId: owner, source: "local_implicit" } as Request["actor"];
      next();
    });
    app.use(governanceRoutes(db), errorHandler);
    const { revision } = await getGovernancePolicy(db, companyId);
    await saveGovernancePolicy(db, { companyId, userId: owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "approval", emergencyStop: false } as GovernancePolicy });
    return { companyId, owner, worker, planner, api: request(app), base: `/companies/${companyId}/governance` };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  async function issue(f: Fixture, values: Partial<typeof issues.$inferInsert> = {}) {
    const [row] = await db.insert(issues).values({
      companyId: f.companyId, title: `Task ${randomUUID().slice(0, 6)}`, status: "todo", assigneeAgentId: f.worker.id,
      originKind: "manual", ...values,
    }).returning();
    return row;
  }

  async function run(f: Fixture, daysAgo: number, values: Partial<typeof heartbeatRuns.$inferInsert> = {}) {
    const startedAt = at(daysAgo);
    const [row] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.worker.id, status: "succeeded", startedAt, createdAt: startedAt,
      finishedAt: new Date(startedAt.getTime() + 60_000), ...values,
    }).returning();
    return row;
  }

  const cohort = (cohorts: GovernancePerformanceCohort[], taskClass: string) => {
    const found = cohorts.filter(item => item.taskClass === taskClass);
    expect(found).toHaveLength(1);
    return found[0]!;
  };

  it("reports time to outcome per cohort for verified issues only, with nearest-rank percentiles and no interval", async () => {
    const f = await seed();
    // Three verified issues (owner moved them to done) taking 2 h, 10 h and 30 h; one done but unverified issue.
    const durations = [2 * HOUR, 10 * HOUR, 30 * HOUR];
    for (const duration of durations) {
      const completedAt = at(3);
      const row = await issue(f, { status: "done", completedAt, createdAt: new Date(completedAt.getTime() - duration) });
      await run(f, 4, { issueId: row.id });
      await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: f.owner, action: "issue.updated",
        entityType: "issue", entityId: row.id, details: { changes: { status: { from: "in_review", to: "done" } } } });
    }
    const unverified = await issue(f, { status: "done", completedAt: at(2), createdAt: at(20) });
    await run(f, 3, { issueId: unverified.id });

    const body = governancePerformanceSchema.parse((await f.api.get(`${f.base}/performance`).expect(200)).body);
    const manual = cohort(body.cohorts, "manual");
    expect(manual.issues).toMatchObject({ completed: 4, verified: 3 });
    expect(manual.timeToOutcomeMs).toEqual({ sampleSize: 3, p50: 10 * HOUR, p90: 30 * HOUR });
    expect(manual.timeToOutcomeMs).not.toHaveProperty("lower");
    expect(manual.missing.some(item => item.metric === "timeToOutcomeMs")).toBe(false);
    expect(body.provenance.rules.timeToOutcome).toContain("createdAt -> completedAt");
  });

  it("reports null time to outcome with a missing reason when nothing was verified", async () => {
    const f = await seed();
    await run(f, 2);
    const body = governancePerformanceSchema.parse((await f.api.get(`${f.base}/performance`).expect(200)).body);
    const noTask = cohort(body.cohorts, "no_task");
    expect(noTask.timeToOutcomeMs).toEqual({ sampleSize: 0, p50: null, p90: null });
    expect(noTask.missing).toContainEqual({ metric: "timeToOutcomeMs", reason: "no_verified_outcomes" });
  });

  it("counts planning, recovery and comment-only runs as coordination overhead with a Wilson interval", async () => {
    const f = await seed();
    const task = await issue(f);
    // Comment-only: wrote a comment and only marked the task read.
    const commentOnly = await run(f, 2, { issueId: task.id });
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: task.id, authorAgentId: f.worker.id,
      createdByRunId: commentOnly.id, body: "Status: still looking." });
    await db.insert(activityLog).values([
      { companyId: f.companyId, actorType: "agent", actorId: f.worker.id, action: "issue.comment_added", entityType: "issue",
        entityId: task.id, runId: commentOnly.id, details: {} },
      { companyId: f.companyId, actorType: "agent", actorId: f.worker.id, action: "issue.read_marked", entityType: "issue",
        entityId: task.id, runId: commentOnly.id, details: {} },
    ]);
    // Comment-only too: a system row tied to the run (deferred comment wake) is not the run's own delivery work.
    const systemTouched = await run(f, 2, { issueId: task.id });
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: task.id, authorAgentId: f.worker.id,
      createdByRunId: systemTouched.id, body: "Still blocked." });
    await db.insert(activityLog).values([
      { companyId: f.companyId, actorType: "system", actorId: "heartbeat", action: "issue.updated", entityType: "issue",
        entityId: task.id, runId: systemTouched.id, details: { deferredCommentWake: true } },
      { companyId: f.companyId, actorType: "system", actorId: "heartbeat", action: "provider_trace.capture_requested",
        entityType: "issue", entityId: task.id, runId: systemTouched.id, details: {} },
    ]);
    // Commented and changed the task: delivery, not overhead.
    const worked = await run(f, 2, { issueId: task.id });
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: task.id, authorAgentId: f.worker.id,
      createdByRunId: worked.id, body: "Done the change." });
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "agent", actorId: f.worker.id, action: "issue.updated",
      entityType: "issue", entityId: task.id, runId: worked.id, details: { changes: { status: { from: "todo", to: "in_review" } } } });
    // A deleted comment does not make a run comment-only.
    const deleted = await run(f, 2, { issueId: task.id });
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: task.id, authorAgentId: f.worker.id,
      createdByRunId: deleted.id, body: "oops", deletedAt: new Date() });
    // No comment at all.
    await run(f, 2, { issueId: task.id });
    // Planning runs are overhead whole.
    const planning = await issue(f, { originKind: "governance_planning" });
    await run(f, 2, { issueId: planning.id });
    await run(f, 2, { issueId: planning.id });

    const body = governancePerformanceSchema.parse((await f.api.get(`${f.base}/performance`).expect(200)).body);
    const manual = cohort(body.cohorts, "manual");
    expect(manual.coordinationOverhead).toMatchObject({ numerator: 2, denominator: 5, value: 0.4, planningOrRecoveryRuns: 0,
      commentOnlyRuns: 2 });
    expect(manual.coordinationOverhead.lower).toBeGreaterThan(0);
    expect(manual.coordinationOverhead.upper).toBeLessThan(1);
    const plan = cohort(body.cohorts, "governance_planning");
    expect(plan.coordinationOverhead).toMatchObject({ numerator: 2, denominator: 2, value: 1, planningOrRecoveryRuns: 2 });
  });

  it("derives objective progress from owner saves in the window, null when none, and revenue is never available", async () => {
    const f = await seed();
    const [goalA, goalB, goalC] = await db.insert(goals).values([
      { companyId: f.companyId, title: "Ship onboarding", status: "active" },
      { companyId: f.companyId, title: "Reduce churn", status: "active" },
      { companyId: f.companyId, title: "Other planner", status: "active" },
    ]).returning();
    const base = { metric: "Signups", target: 10, deadline: new Date(now + 30 * DAY).toISOString(), holdReason: null,
      cooldownMinutes: 60, maxPlanningTasks: 2, plannerAgentId: f.planner.id };
    const save = (goalId: string, expectedRevision: number, progress: number, plannerAgentId = f.planner.id) =>
      saveGovernanceObjective(db, { ...base, plannerAgentId, progress, expectedRevision, companyId: f.companyId, goalId, userId: f.owner });
    // Goal A: first save sets the baseline (not counted), then +3 and +2.
    await save(goalA.id, 0, 1);
    await save(goalA.id, 1, 4);
    await save(goalA.id, 2, 6);
    // Goal B: only the first save, so nothing is derivable.
    await save(goalB.id, 0, 2);
    // Goal C: planned by the worker; an older save outside the window is ignored.
    await save(goalC.id, 0, 0, f.worker.id);
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: f.owner,
      action: "governance.objective_configured", entityType: "goal", entityId: goalC.id, createdAt: at(60),
      details: { progress: 9, previousProgress: 0 } });
    // An agent-written row with the same action never counts.
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "agent", actorId: f.worker.id,
      action: "governance.objective_configured", entityType: "goal", entityId: goalB.id, details: { progress: 9, previousProgress: 2 } });

    const body = governancePerformanceSchema.parse((await f.api.get(`${f.base}/performance`).expect(200)).body);
    const byGoal = new Map(body.verifiedObjectiveProgress.map(item => [item.goalId, item]));
    expect(byGoal.get(goalA.id)).toMatchObject({ metric: "Signups", target: 10, currentProgress: 6, delta: 5, deltaShareOfTarget: 0.5,
      saves: 2, missingReason: null });
    expect(byGoal.get(goalA.id)!.lastSavedAt).not.toBeNull();
    expect(byGoal.get(goalB.id)).toMatchObject({ delta: null, deltaShareOfTarget: null, saves: 0, lastSavedAt: null,
      missingReason: "no_owner_progress_saves_in_window" });
    expect(byGoal.get(goalC.id)).toMatchObject({ delta: null, missingReason: "no_owner_progress_saves_in_window" });
    expect(body.revenueProfit).toEqual({ revenueCents: null, profitCents: null, missingReason: "not_available_natively" });

    // Agent-scoped view: only the objectives that agent plans.
    const scoped = governancePerformanceSchema.parse((await f.api.get(`${f.base}/performance?agentId=${f.worker.id}`).expect(200)).body);
    expect(scoped.verifiedObjectiveProgress.map(item => item.goalId)).toEqual([goalC.id]);

    // The agent-facing metrics view never carries objective progress (owner save counts and timestamps stay owner-only).
    const agentView = governancePerformanceSchema.parse(await getGovernanceAgentMetrics(db, f.companyId, f.worker.id,
      { type: "board", userId: f.owner, source: "local_implicit" } as never, { windowDays: 30, minSample: 1 }));
    expect(agentView.verifiedObjectiveProgress).toEqual([]);
    expect(JSON.stringify(agentView)).not.toContain("lastSavedAt");

    // Another company sees none of these objectives.
    const other = await seed();
    const otherBody = governancePerformanceSchema.parse((await other.api.get(`${other.base}/performance`).expect(200)).body);
    expect(otherBody.verifiedObjectiveProgress).toEqual([]);
  });
});
