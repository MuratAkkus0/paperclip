import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import {
  activityLog, agentConfigRevisions, agents, approvals, companies, companyMemberships, costEvents, createDb, heartbeatRuns,
  issueApprovals, issueComments, issueExecutionDecisions, issues,
} from "@paperclipai/db";
import { governancePerformanceSchema, type GovernancePerformanceCohort, type GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { governanceRoutes } from "../routes/governance.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { nearestRankPercentile, performanceTaskClass, wilsonRate } from "../services/governance/performance.js";
import {
  buildRunAttributionStamp, readRunAttributionStamp, RUN_ATTRIBUTION_CONTEXT_KEY, stampRunAttribution,
} from "../services/governance/run-attribution.js";
import { prepareHeartbeatSession } from "../services/heartbeat/session-preparation.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const DAY = 24 * 60 * 60_000;

describe("governance phase 4A: performance registry", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-phase4a-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Phase 4A fixture", issuePrefix: `P${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [worker, reviewer] = await db.insert(agents).values([
      { companyId, name: "Worker", status: "idle", adapterType: "process", runtimeConfig: off, adapterConfig: { model: "current-model" } },
      { companyId, name: "Reviewer", status: "idle", adapterType: "process", runtimeConfig: off },
    ]).returning();
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db), errorHandler);
      return request(app);
    };
    const [reviewerRun] = await db.insert(heartbeatRuns).values({ companyId, agentId: reviewer.id, status: "running" }).returning();
    return {
      companyId, owner, worker, reviewer, api,
      base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
      agentApi: api({ type: "agent", agentId: reviewer.id, runId: reviewerRun.id, companyId, source: "agent_jwt" } as Request["actor"]),
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const enable = async (f: Fixture) => {
    const { revision } = await getGovernancePolicy(db, f.companyId);
    await saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "approval", emergencyStop: false } as GovernancePolicy });
  };

  const now = Date.now();
  const at = (daysAgo: number, offsetMs = 0) => new Date(now - daysAgo * DAY + offsetMs);

  async function revision(f: Fixture, daysAgo: number, model: string) {
    const [row] = await db.insert(agentConfigRevisions).values({
      companyId: f.companyId, agentId: f.worker.id, createdByUserId: f.owner, changedKeys: ["adapterConfig"],
      beforeConfig: {}, afterConfig: { adapterConfig: { model }, runtimeConfig: {} }, createdAt: at(daysAgo),
    }).returning();
    return row;
  }

  async function issue(f: Fixture, values: Partial<typeof issues.$inferInsert> = {}) {
    const [row] = await db.insert(issues).values({
      companyId: f.companyId, title: `Task ${randomUUID().slice(0, 6)}`, status: "todo", assigneeAgentId: f.worker.id,
      originKind: "manual", ...values,
    }).returning();
    return row;
  }

  async function run(f: Fixture, daysAgo: number, values: Partial<typeof heartbeatRuns.$inferInsert> = {}, durationMs = 60_000) {
    const startedAt = at(daysAgo);
    const [row] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.worker.id, status: "succeeded", startedAt, createdAt: startedAt,
      finishedAt: new Date(startedAt.getTime() + durationMs), ...values,
    }).returning();
    return row;
  }

  async function cost(f: Fixture, runId: string, values: Partial<typeof costEvents.$inferInsert> = {}) {
    await db.insert(costEvents).values({
      companyId: f.companyId, agentId: f.worker.id, heartbeatRunId: runId, provider: "anthropic", biller: "anthropic",
      billingType: "metered_api", costStatus: "reported", model: "model-a", inputTokens: 1000, cachedInputTokens: 200,
      outputTokens: 300, costCents: 150, occurredAt: new Date(), ...values,
    });
  }

  const cohortOf = (cohorts: GovernancePerformanceCohort[], predicate: (c: GovernancePerformanceCohort) => boolean) => {
    const found = cohorts.filter(predicate);
    expect(found).toHaveLength(1);
    return found[0]!;
  };

  it("computes deterministic helpers: Wilson interval, percentiles and task classes", () => {
    const rate = wilsonRate(9, 11);
    expect(rate.value).toBeCloseTo(0.8181818, 6);
    expect(rate.lower).toBeCloseTo(0.5230194, 6);
    expect(rate.upper).toBeCloseTo(0.9486323, 6);
    expect(wilsonRate(0, 10)).toMatchObject({ value: 0, lower: 0 });
    expect(wilsonRate(0, 10).upper).toBeCloseTo(0.2775328, 6);
    expect(wilsonRate(0, 0)).toEqual({ numerator: 0, denominator: 0, value: null, lower: null, upper: null });
    expect(nearestRankPercentile([], 50)).toBeNull();
    expect(nearestRankPercentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5);
    expect(nearestRankPercentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90)).toBe(9);
    expect(performanceTaskClass(false, null)).toBe("no_task");
    expect(performanceTaskClass(true, "routine_execution")).toBe("routine");
    expect(performanceTaskClass(true, "governance_planning")).toBe("governance_planning");
    expect(performanceTaskClass(true, "chat_channel")).toBe("chat");
    expect(performanceTaskClass(true, "task_watchdog")).toBe("system_recovery");
    expect(performanceTaskClass(true, "plugin:email")).toBe("plugin");
    expect(performanceTaskClass(true, "something_new")).toBe("other");
  });

  it("splits cohorts by revision, separates provider failures, keeps unknown cost null and hides unreadable issues", async () => {
    const f = await seed();
    // Disabled governance: the read is refused like the other owner reads.
    expect((await f.ownerApi.get(`${f.base}/performance`)).status).toBe(403);
    await enable(f);

    const rev1 = await revision(f, 20, "model-a");
    const rev2 = await revision(f, 10, "model-b");
    const verifiedByReviewer = await issue(f, { status: "done", completedAt: at(2) });
    const selfApproved = await issue(f, { status: "done", completedAt: at(2) });
    const closedByOwner = await issue(f, { status: "done", completedAt: at(1) });
    const routineTask = await issue(f, { originKind: "routine_execution" });
    // A personal dashboard conversation of another user: the owner cannot read it.
    const hidden = await issue(f, { originKind: "responsibility_dashboard", originId: "someone-else", status: "done", completedAt: at(2) });

    // rev1 window (inferred): 9 succeeded, 2 agent failures, 1 provider failure on manual tasks.
    const rev1Issues = [verifiedByReviewer, selfApproved, closedByOwner];
    const rev1Runs = [];
    for (let i = 0; i < 9; i += 1)
      rev1Runs.push(await run(f, 15, { issueId: rev1Issues[i % 3]!.id }, (i + 1) * 60_000));
    const agentFail1 = await run(f, 15, { status: "failed", errorCode: "adapter_failed", issueId: verifiedByReviewer.id });
    await run(f, 15, { status: "failed", errorCode: "adapter_failed", issueId: selfApproved.id });
    await run(f, 15, { status: "failed", errorCode: "provider_quota", issueId: closedByOwner.id });
    await run(f, 14, { status: "running", issueId: selfApproved.id, finishedAt: null, retryOfRunId: agentFail1.id });
    // Two priced events on rev1 runs.
    await cost(f, rev1Runs[0]!.id);
    await cost(f, rev1Runs[1]!.id, { costStatus: "estimated", costCents: 50 });
    // A manual retry request naming a rev1 run.
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: f.owner, action: "issue.retry_requested",
      entityType: "issue", entityId: verifiedByReviewer.id, runId: agentFail1.id, details: {} });

    // rev2 window (inferred): 3 runs on a routine task, subscription usage only.
    const rev2Runs = [await run(f, 5, { issueId: routineTask.id }), await run(f, 5, { issueId: routineTask.id }),
      await run(f, 5, { issueId: routineTask.id })];
    await cost(f, rev2Runs[0]!.id, { billingType: "subscription_included", costCents: 0, model: "model-b" });
    // A stamped run (recorded) under rev2 with a recorded per-run model.
    const stamped = await run(f, 4, { issueId: routineTask.id });
    await db.update(heartbeatRuns).set({ contextSnapshot: { [RUN_ATTRIBUTION_CONTEXT_KEY]: buildRunAttributionStamp({
      runId: stamped.id, agentConfigRevisionId: rev2.id, configuredModel: "model-c", instructionsContentHash: "sha256:abc" }) } })
      .where(eq(heartbeatRuns.id, stamped.id));
    // A run before any revision: baseline cohort with no revision and no model.
    await run(f, 25);
    // Runs on the unreadable issue, with a large cost.
    const hiddenRun = await run(f, 3, { issueId: hidden.id });
    await cost(f, hiddenRun.id, { costCents: 99_900 });

    // Verification evidence.
    const stage = randomUUID();
    await db.insert(issueExecutionDecisions).values([
      { companyId: f.companyId, issueId: verifiedByReviewer.id, stageId: stage, stageType: "review", actorAgentId: f.reviewer.id,
        outcome: "approved", body: "Looks right." },
      { companyId: f.companyId, issueId: selfApproved.id, stageId: stage, stageType: "review", actorAgentId: f.worker.id,
        outcome: "approved", body: "I approve my own work." },
    ]);
    await db.insert(activityLog).values([
      { companyId: f.companyId, actorType: "user", actorId: f.owner, action: "issue.updated", entityType: "issue",
        entityId: closedByOwner.id, details: { status: "done", changes: { status: { from: "in_review", to: "done" } } } },
      // Rework: the self-approved issue was reopened from done (later finished again).
      { companyId: f.companyId, actorType: "agent", actorId: f.reviewer.id, action: "issue.updated", entityType: "issue",
        entityId: selfApproved.id, createdAt: at(3), details: { changes: { status: { from: "done", to: "todo" } } } },
      { companyId: f.companyId, actorType: "user", actorId: f.owner, action: "issue.updated", entityType: "issue",
        entityId: hidden.id, details: { changes: { status: { from: "todo", to: "done" } } } },
    ]);
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: verifiedByReviewer.id, authorUserId: f.owner, body: "Please also check X." });

    const response = await f.ownerApi.get(`${f.base}/performance`);
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    const body = governancePerformanceSchema.parse(response.body);
    expect(body.window.days).toBe(30);
    expect(body.minSample).toBe(10);
    expect(body.provenance.truncated).toBe(false);
    expect(body.provenance.sources).toContain("heartbeat_runs");
    // Hidden issue runs are excluded: no chat cohort, no 99,900 cents anywhere, run count excludes them.
    expect(body.cohorts.some(c => c.taskClass === "chat")).toBe(false);
    expect(JSON.stringify(body)).not.toContain(hidden.id);
    expect(body.cohorts.every(c => (c.cost.knownCostCents ?? 0) < 99_900)).toBe(true);
    // 13 rev1 runs, 4 rev2 runs, 1 baseline run and the reviewer's own running run.
    expect(body.provenance.runsConsidered).toBe(13 + 4 + 1 + 1);

    const workerCohorts = body.cohorts.filter(c => c.agentId === f.worker.id);
    const first = cohortOf(workerCohorts, c => c.configRevisionId === rev1.id);
    expect(first).toMatchObject({
      configuredModel: "model-a", modelSource: "revision_snapshot", taskClass: "manual", attribution: "inferred",
      attributionCounts: { recorded: 0, inferred: 13 }, sample: "ok",
      runs: { total: 13, succeeded: 9, taskFailures: 2, providerFailures: 1, otherFailures: 0, nonTerminal: 1,
        retryRuns: 1, manualRetryRequests: 1 },
      issues: { touched: 3, completed: 3, verified: 2, reworked: 1, humanIntervened: 2 },
    });
    // Success excludes the provider failure: 9 / 11 with its Wilson interval.
    expect(first.rates.success.numerator).toBe(9);
    expect(first.rates.success.denominator).toBe(11);
    expect(first.rates.success.lower).toBeCloseTo(0.5230194, 6);
    expect(first.rates.success.upper).toBeCloseTo(0.9486323, 6);
    expect(first.rates.providerFailureShare).toMatchObject({ numerator: 1, denominator: 12 });
    expect(first.rates.providerFailureShare.lower).toBeCloseTo(0.0148651, 6);
    expect(first.rates.verified).toMatchObject({ numerator: 2, denominator: 3 });
    expect(first.rates.rework).toMatchObject({ numerator: 1, denominator: 3 });
    expect(first.cost).toMatchObject({ knownCostCents: 200, pricedEventCount: 2, estimatedEventCount: 1, completeness: "partial",
      runsWithoutCostEvents: 10 });
    expect(first.cost.costPerVerifiedOutcomeCents).toBe(100);
    expect(first.tokens).toEqual({ input: 2000, cachedInput: 400, output: 600, runsWithUsage: 2 });
    expect(first.wallTimeMs.sampleSize).toBe(12);
    // Sorted minutes 1,1,1,1,2,3,...,9: nearest-rank p50 is the 6th (3 min), p90 the 11th (8 min).
    expect(first.wallTimeMs.p50).toBe(180_000);
    expect(first.wallTimeMs.p90).toBe(480_000);

    // rev2 inferred runs: insufficient sample, subscription-only usage keeps known cost null with tokens recorded.
    const second = cohortOf(workerCohorts, c => c.configRevisionId === rev2.id && c.configuredModel === "model-b");
    expect(second).toMatchObject({ taskClass: "routine", attribution: "inferred", sample: "insufficient_sample",
      runs: { total: 3, succeeded: 3 }, tokens: { input: 1000, runsWithUsage: 1 },
      cost: { knownCostCents: null, subscriptionEventCount: 1, completeness: "unknown", costPerVerifiedOutcomeCents: null } });
    expect(second.rates.success.lower).toBeCloseTo(0.4385030, 6);
    expect(second.missing).toEqual(expect.arrayContaining([
      { metric: "cost.knownCostCents", reason: "subscription_usage_monetary_cost_unknown" },
      { metric: "rates.verified", reason: "no_completed_issues" },
    ]));

    // The stamped run is its own recorded cohort (its recorded model differs).
    const recorded = cohortOf(workerCohorts, c => c.configuredModel === "model-c");
    expect(recorded).toMatchObject({ configRevisionId: rev2.id, attribution: "recorded", modelSource: "recorded",
      attributionCounts: { recorded: 1, inferred: 0 }, cost: { knownCostCents: null, completeness: "unknown" } });

    // The run before any revision: baseline cohort, explicit nulls, never the agent's current model.
    const baseline = cohortOf(workerCohorts, c => c.configRevisionId === null);
    expect(baseline).toMatchObject({ configuredModel: null, modelSource: null, taskClass: "no_task", tokens: { input: null } });
    expect(baseline.missing).toEqual(expect.arrayContaining([
      { metric: "configuredModel", reason: "model_unknown" },
      { metric: "configRevisionId", reason: "no_revision_recorded_before_run" },
      { metric: "tokens", reason: "no_cost_events" },
    ]));
    expect(JSON.stringify(body)).not.toContain("current-model");

    // Window, agent filter and minSample.
    const week = governancePerformanceSchema.parse((await f.ownerApi.get(`${f.base}/performance?windowDays=7`).expect(200)).body);
    expect(week.cohorts.some(c => c.configRevisionId === rev1.id)).toBe(false);
    const filtered = governancePerformanceSchema.parse((await f.ownerApi
      .get(`${f.base}/performance?agentId=${f.reviewer.id}&minSample=1`).expect(200)).body);
    expect(filtered.cohorts.every(c => c.agentId === f.reviewer.id)).toBe(true);
    expect(filtered.minSample).toBe(1);
    await f.ownerApi.get(`${f.base}/performance?windowDays=91`).expect(400);
    await f.ownerApi.get(`${f.base}/performance?windowDays=0`).expect(400);
    await f.ownerApi.get(`${f.base}/performance?extra=1`).expect(400);
  });

  it("never splits a revision by the model a run reported and leaves out runs whose private task is gone", async () => {
    const f = await seed();
    await enable(f);
    // A revision without a configured model: the runs report models (or none, when they fail before usage).
    const [plain] = await db.insert(agentConfigRevisions).values({
      companyId: f.companyId, agentId: f.worker.id, createdByUserId: f.owner, changedKeys: ["adapterConfig"],
      beforeConfig: {}, afterConfig: { adapterConfig: {}, runtimeConfig: {} }, createdAt: at(10),
    }).returning();
    const task = await issue(f, { status: "done", completedAt: at(1) });
    await run(f, 5, { issueId: task.id, status: "failed", errorCode: "adapter_failed" });
    await run(f, 4, { issueId: task.id, usageJson: { model: "claude-x" } });
    await run(f, 3, { issueId: task.id, usageJson: { model: "claude-x" } });
    // A task-scoped run whose task was deleted keeps scope 'issue' with no task: never counted as no_task.
    const doomed = await issue(f);
    const orphan = await run(f, 2, { issueId: doomed.id });
    await db.delete(issues).where(eq(issues.id, doomed.id));
    const [afterDelete] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, orphan.id));
    expect(afterDelete).toMatchObject({ issueId: null, scopeKind: "issue" });
    // A company-scoped run (no task) is still a no_task run.
    await run(f, 2);

    const body = governancePerformanceSchema.parse((await f.ownerApi.get(`${f.base}/performance?agentId=${f.worker.id}`)).body);
    const manual = cohortOf(body.cohorts, cohort => cohort.configRevisionId === plain!.id && cohort.taskClass === "manual");
    expect(manual).toMatchObject({ configuredModel: "claude-x", modelSource: "run_reported", issues: { touched: 1 } });
    expect(manual.runs.total).toBe(3);
    const noTask = cohortOf(body.cohorts, cohort => cohort.taskClass === "no_task");
    expect(noTask.runs.total).toBe(1);
    expect(body.provenance.runsConsidered).toBe(4);
  });

  it("refuses agents, other companies and non-owners", async () => {
    const f = await seed();
    await enable(f);
    expect((await f.agentApi.get(`${f.base}/performance`)).status).toBe(403);
    const other = await seed();
    await enable(other);
    await other.api({ type: "board", userId: other.owner, source: "session", companyIds: [other.companyId] } as Request["actor"])
      .get(`${f.base}/performance`).expect(403);
    const member = `member-${f.companyId.slice(0, 8)}`;
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "user", principalId: member, membershipRole: "member" });
    const memberResponse = await f.api({ type: "board", userId: member, source: "session", companyIds: [f.companyId],
      memberships: [{ companyId: f.companyId, membershipRole: "member", status: "active" }] } as Request["actor"]).get(`${f.base}/performance`);
    expect(memberResponse.status).toBe(403);
  });

  it("ties verification to the current completion and counts only direct human comments", async () => {
    const f = await seed();
    await enable(f);
    await revision(f, 20, "model-a");
    const done = (daysAgo: number) => ({ status: "done", completedAt: at(daysAgo) });
    const laterChanges = await issue(f, done(2));
    const beforeReopen = await issue(f, done(1));
    const boardApproval = await issue(f, done(2));
    const hireApproval = await issue(f, done(2));
    const closedBeforeReopen = await issue(f, done(1));
    const commented = await issue(f, { status: "todo" });
    const runs = [];
    for (const target of [laterChanges, beforeReopen, boardApproval, hireApproval, closedBeforeReopen, commented])
      runs.push(await run(f, 5, { issueId: target.id }));

    // Approved, then changes requested on the same stage: the latest verdict wins.
    const stage = randomUUID();
    await db.insert(issueExecutionDecisions).values([
      { companyId: f.companyId, issueId: laterChanges.id, stageId: stage, stageType: "review", actorUserId: f.owner,
        outcome: "approved", body: "ok", createdAt: at(4) },
      { companyId: f.companyId, issueId: laterChanges.id, stageId: stage, stageType: "review", actorUserId: f.owner,
        outcome: "changes_requested", body: "not yet", createdAt: at(3) },
      // Approved before the issue was reopened and finished again: belongs to the earlier completion.
      { companyId: f.companyId, issueId: beforeReopen.id, stageId: randomUUID(), stageType: "review", actorUserId: f.owner,
        outcome: "approved", body: "ok", createdAt: at(4) },
    ]);
    await db.insert(activityLog).values([
      { companyId: f.companyId, actorType: "agent", actorId: f.reviewer.id, action: "issue.updated", entityType: "issue",
        entityId: beforeReopen.id, createdAt: at(3), details: { changes: { status: { from: "done", to: "todo" } } } },
      { companyId: f.companyId, actorType: "user", actorId: f.owner, action: "issue.updated", entityType: "issue",
        entityId: closedBeforeReopen.id, createdAt: at(4), details: { changes: { status: { from: "in_review", to: "done" } } } },
      { companyId: f.companyId, actorType: "agent", actorId: f.worker.id, action: "issue.updated", entityType: "issue",
        entityId: closedBeforeReopen.id, createdAt: at(3), details: { reopened: true, reopenedFrom: "done" } },
    ]);
    // Only a Board sign-off approval verifies; an approved hire linked to the issue does not.
    const [signOff, hire] = await db.insert(approvals).values([
      { companyId: f.companyId, type: "request_board_approval", status: "approved", payload: {}, decidedByUserId: f.owner, decidedAt: at(2) },
      { companyId: f.companyId, type: "hire_agent", status: "approved", payload: {}, decidedByUserId: f.owner, decidedAt: at(2) },
    ]).returning();
    await db.insert(issueApprovals).values([
      { companyId: f.companyId, issueId: boardApproval.id, approvalId: signOff!.id },
      { companyId: f.companyId, issueId: hireApproval.id, approvalId: hire!.id },
    ]);
    // A run-created comment carrying a user id and a deleted human comment are not interventions.
    await db.insert(issueComments).values([
      { companyId: f.companyId, issueId: commented.id, authorUserId: "local-board", createdByRunId: runs[5]!.id, body: "Agent note" },
      { companyId: f.companyId, issueId: commented.id, authorUserId: f.owner, body: "Removed", deletedAt: new Date() },
      { companyId: f.companyId, issueId: laterChanges.id, authorUserId: f.owner, authorAgentId: f.reviewer.id, body: "Agent-authored" },
    ]);

    let body = governancePerformanceSchema.parse((await f.ownerApi.get(`${f.base}/performance?agentId=${f.worker.id}`).expect(200)).body);
    let cohort = cohortOf(body.cohorts, c => c.agentId === f.worker.id);
    // The only intervention so far is the board user's status change on closedBeforeReopen.
    expect(cohort.issues).toEqual({ touched: 6, completed: 5, verified: 1, reworked: 2, humanIntervened: 1 });

    // A direct human comment counts.
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: commented.id, authorUserId: f.owner, body: "Please check." });
    body = governancePerformanceSchema.parse((await f.ownerApi.get(`${f.base}/performance?agentId=${f.worker.id}`).expect(200)).body);
    cohort = cohortOf(body.cohorts, c => c.agentId === f.worker.id);
    expect(cohort.issues.humanIntervened).toBe(2);
  });

  it("stamps the configuration on run preparation only while governance is enabled and ignores a copied stamp", async () => {
    const f = await seed();
    const rev = await revision(f, 1, "model-a");
    const agent = (await db.select().from(agents).where(eq(agents.id, f.worker.id)))[0]!;
    const prepare = (run: typeof heartbeatRuns.$inferSelect, context: Record<string, unknown>) => prepareHeartbeatSession(db, {
      run, agent,
      task: { context, issueRef: null, issueContext: null, taskProjectContext: null, workspaceProjectContext: null, wakeCommentId: null,
        acceptedPlanContinuationWake: false, acceptedPlanWakeRoutingDecision: null },
      session: { taskSession: null, taskSessionDecodedParams: null, explicitResumeSessionParams: null, explicitResumeSessionDisplayId: null,
        sessionCodec: { deserialize: () => null, serialize: () => null } as never },
      config: { runtimeConfig: { model: "model-a" }, agentIdentity: undefined, issueAssigneeOverrides: null, originalAiIssueOverrides: null,
        managedAiRuntime: undefined, aiBinding: undefined, requestedAiBinding: undefined, secretManifest: [] as never,
        runtimeSkillEntries: [] as never, routineEnvContext: { env: null } },
      workspace: { requestedExecutionWorkspaceMode: null, effectiveExecutionWorkspaceMode: null, projectExecutionWorkspacePolicy: null,
        issueExecutionWorkspaceSettings: null, executionPolicy: null, requestedReusableExecutionWorkspaceConfig: null,
        reusableExistingExecutionWorkspace: null } as never,
      environment: { environmentResolution: { source: "default" }, selectedEnvironmentId: null, selectedEnvironmentForConfig: null } as never,
      getLatestAgentConfigRevision: async () => ({ id: rev.id, changedKeys: rev.changedKeys, createdAt: rev.createdAt }),
    });
    const queue = async () => (await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.worker.id,
      status: "running", contextSnapshot: { wakeReason: "manual" } }).returning())[0]!;

    // Governance disabled: native behaviour, no key in the context or the stored snapshot.
    const dormant = await queue();
    const dormantContext: Record<string, unknown> = { wakeReason: "manual" };
    expect((await prepare(dormant, dormantContext)).configuredModel).toBe("model-a");
    expect(dormantContext).not.toHaveProperty(RUN_ATTRIBUTION_CONTEXT_KEY);
    expect((await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, dormant.id)))[0]!.contextSnapshot)
      .toEqual({ wakeReason: "manual" });

    await enable(f);
    const queued = await queue();
    const context: Record<string, unknown> = { wakeReason: "manual" };
    const prepared = await prepare(queued, context);
    expect(prepared.configuredModel).toBe("model-a");
    const expected = { v: 1, runId: queued.id, agentConfigRevisionId: rev.id, configuredModel: "model-a", instructionsContentHash: null };
    expect(context[RUN_ATTRIBUTION_CONTEXT_KEY]).toEqual(expected);
    const [stored] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, queued.id));
    // The stamp merges into the stored snapshot without touching other keys.
    expect(stored.contextSnapshot).toEqual({ wakeReason: "manual", [RUN_ATTRIBUTION_CONTEXT_KEY]: expected });
    expect(readRunAttributionStamp(stored.contextSnapshot, queued.id)).toEqual(expected);
    // A retry that copied its parent's context does not claim the parent's stamp.
    expect(readRunAttributionStamp(stored.contextSnapshot, randomUUID())).toBeNull();
    expect(readRunAttributionStamp({ [RUN_ATTRIBUTION_CONTEXT_KEY]: { ...expected, agentConfigRevisionId: "nope" } }, queued.id)).toBeNull();

    // The helper never throws when the write fails.
    const broken = { update: () => { throw new Error("db down"); } } as unknown as typeof db;
    const ctx: Record<string, unknown> = {};
    await expect(stampRunAttribution(broken, ctx, buildRunAttributionStamp({ runId: queued.id, agentConfigRevisionId: null,
      configuredModel: "", instructionsContentHash: undefined }))).resolves.toBeUndefined();
    expect(ctx[RUN_ATTRIBUTION_CONTEXT_KEY]).toMatchObject({ configuredModel: null, instructionsContentHash: null });
  });
});
