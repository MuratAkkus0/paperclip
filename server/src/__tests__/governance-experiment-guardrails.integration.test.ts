/**
 * Spec section 15, scenario 20: an experiment that worsens a quality guardrail
 * (not only the cost ceiling) is stopped with a rollback recommendation, rolls
 * back automatically only where the owner pre-authorized experiment_rollback,
 * and keeps its evaluation and history.
 */
import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, desc, eq } from "drizzle-orm";
import {
  activityLog, agentConfigRevisions, agents, companies, companyMemberships, createDb, governanceExperiments, governanceRequests,
  heartbeatRuns, issues,
} from "@paperclipai/db";
import {
  type GovernanceExperiment, type GovernancePerformance, type GovernancePerformanceCohort, type GovernancePolicy,
} from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { buildExperimentEvaluation, evaluateGovernanceExperiment } from "../services/governance/experiments.js";
import { wilsonRate } from "../services/governance/performance.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const HOUR = 3_600_000;
const BASE_MODEL = "gpt-5";
const CANDIDATE_MODEL = "gpt-5-mini";

type Rates = Partial<Record<"success" | "providerFailureShare" | "verified" | "rework" | "humanIntervention", [number, number]>>;

function cohort(key: string, revision: string, runs: number, rates: Rates) {
  const rate = (pair: [number, number] | undefined) => wilsonRate(...(pair ?? [0, 0]));
  return {
    key, agentId: "agent", configRevisionId: revision, taskClass: "manual", runs: { total: runs },
    rates: { success: rate(rates.success ?? [runs, runs]), providerFailureShare: rate(rates.providerFailureShare ?? [0, runs]),
      verified: rate(rates.verified), rework: rate(rates.rework), humanIntervention: rate(rates.humanIntervention), retry: rate([0, runs]) },
    cost: { knownCostCents: null, completeness: "unknown" }, wallTimeMs: { p50: null },
  } as unknown as GovernancePerformanceCohort;
}
const perf = (cohorts: GovernancePerformanceCohort[]) => ({ cohorts, provenance: { truncated: false } }) as unknown as GovernancePerformance;
const window = { baselineFrom: new Date(0), baselineTo: new Date(1), candidateFrom: new Date(1), candidateTo: new Date(2),
  trigger: "deadline" as const, evaluatedAt: new Date(2), cost: { knownCents: null, completeness: "unknown" as const } };
const experiment = { baselineRevisionId: "base", candidateRevisionId: "cand", minSample: 10, primaryMetric: "success_rate",
  guardrails: {} as Record<string, number>, maxCostCents: 1000 };
const evaluate = (baseline: Rates, candidate: Rates, guardrails: Record<string, number> = {}) =>
  buildExperimentEvaluation({ ...experiment, guardrails }, { ...window,
    baseline: perf([cohort("b", "base", 20, baseline)]), candidate: perf([cohort("c", "cand", 20, candidate)]) });
const guardrail = (evaluation: ReturnType<typeof evaluate>, metric: string) => evaluation.guardrails.find(rule => rule.metric === metric)!;

describe("governance experiment quality guardrails (scenario 20)", () => {
  it.each([
    ["rework", { rework: [1, 20] }, { rework: [6, 20] }],
    ["humanIntervention", { humanIntervention: [0, 20] }, { humanIntervention: [5, 20] }],
    ["providerFailureShare", { providerFailureShare: [0, 20] }, { providerFailureShare: [4, 20] }],
    ["success", { success: [20, 20] }, { success: [8, 20] }],
  ] as const)("breaches the %s guardrail without any cost signal and recommends rollback", (metric, baseline, candidate) => {
    const evaluation = evaluate(baseline as Rates, candidate as Rates);
    expect(guardrail(evaluation, metric)).toMatchObject({ evaluated: true, breached: true });
    expect(guardrail(evaluation, "cost")).toMatchObject({ evaluated: false, breached: false });
    expect(evaluation.guardrails.filter(rule => rule.breached).map(rule => rule.metric)).toEqual([metric]);
    expect(evaluation).toMatchObject({ decision: "guardrail_breach", recommendation: "rollback", costLimit: { reached: false } });
  });

  it("uses a strict threshold, honours the owner's per-experiment thresholds and skips a guardrail without data", () => {
    // Exactly the default 0.1 increase is not a breach; anything above is.
    expect(guardrail(evaluate({ rework: [0, 20] }, { rework: [2, 20] }), "rework")).toMatchObject({ threshold: 0.1, breached: false });
    expect(guardrail(evaluate({ rework: [0, 20] }, { rework: [3, 20] }), "rework")).toMatchObject({ breached: true });
    // A looser owner threshold accepts the same increase; a stricter one catches a smaller one.
    const loose = evaluate({ humanIntervention: [0, 20] }, { humanIntervention: [5, 20] }, { maxHumanInterventionIncrease: 0.3 });
    expect(guardrail(loose, "humanIntervention")).toMatchObject({ threshold: 0.3, breached: false });
    expect(loose.decision).not.toBe("guardrail_breach");
    const strict = evaluate({ providerFailureShare: [0, 20] }, { providerFailureShare: [1, 20] }, { maxProviderFailureIncrease: 0.01 });
    expect(guardrail(strict, "providerFailureShare")).toMatchObject({ threshold: 0.01, breached: true });
    // An improvement or a missing denominator never breaches.
    expect(guardrail(evaluate({ rework: [6, 20] }, { rework: [0, 20] }), "rework").breached).toBe(false);
    expect(guardrail(evaluate({ rework: [0, 0] }, { rework: [9, 10] }), "rework")).toMatchObject({ evaluated: false, breached: false });
    // Overlapping success intervals are not a breach.
    expect(guardrail(evaluate({ success: [20, 20] }, { success: [18, 20] }), "success").breached).toBe(false);
  });

  it("lets an insufficient sample win over a quality breach (keep the baseline, not conclusive)", () => {
    const evaluation = buildExperimentEvaluation({ ...experiment, minSample: 50 }, { ...window,
      baseline: perf([cohort("b", "base", 20, { rework: [0, 20] })]), candidate: perf([cohort("c", "cand", 20, { rework: [10, 20] })]) });
    expect(guardrail(evaluation, "rework").breached).toBe(true);
    expect(evaluation).toMatchObject({ decision: "insufficient_evidence", recommendation: "rollback", notConclusive: true });
  });

  describe("through the evaluator, the request flow and native revisions", () => {
    let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
    let db: ReturnType<typeof createDb>;

    beforeAll(async () => {
      database = await startEmbeddedPostgresTestDatabase("paperclip-governance-guardrails-");
      db = createDb(database.connectionString);
    });

    afterAll(async () => {
      await db?.$client.end({ timeout: 1 });
      await database?.cleanup();
    });

    async function seed() {
      const companyId = randomUUID();
      const owner = `owner-${companyId.slice(0, 8)}`;
      await db.insert(companies).values({ id: companyId, name: "Guardrail fixture", issuePrefix: `G${companyId.slice(0, 7).toUpperCase()}` });
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
      const off = { heartbeat: { enabled: false, intervalSec: 0 } };
      const [manager] = await db.insert(agents).values({ companyId, name: "Manager", status: "idle", adapterType: "process", runtimeConfig: off })
        .returning();
      const [worker] = await db.insert(agents).values({ companyId, name: "Worker", status: "idle", adapterType: "codex_local", runtimeConfig: off,
        reportsTo: manager!.id, adapterConfig: { model: BASE_MODEL } }).returning();
      const [baseline] = await db.insert(agentConfigRevisions).values({
        companyId, agentId: worker!.id, createdByUserId: owner, source: "patch", changedKeys: ["adapterConfig"], beforeConfig: {},
        afterConfig: { adapterType: "codex_local", adapterConfig: { model: BASE_MODEL }, runtimeConfig: {} },
        createdAt: new Date(Date.now() - 10 * 24 * HOUR),
      }).returning();
      const [managerRun] = await db.insert(heartbeatRuns).values({ companyId, agentId: manager!.id, status: "running" }).returning();
      const api = (actor: Request["actor"]) => {
        const app = express();
        app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
        app.use(governanceRoutes(db), approvalRoutes(db), errorHandler);
        return request(app);
      };
      return {
        companyId, owner, worker: worker!, baseline: baseline!, base: `/companies/${companyId}/governance`,
        ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
        managerApi: api({ type: "agent", agentId: manager!.id, runId: managerRun!.id, companyId, source: "agent_jwt" } as Request["actor"]),
      };
    }
    type Fixture = Awaited<ReturnType<typeof seed>>;

    async function setPolicy(f: Fixture, policy: Partial<GovernancePolicy>) {
      const { revision } = await getGovernancePolicy(db, f.companyId);
      return saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision,
        policy: { schemaVersion: 1, mode: "approval", emergencyStop: false,
          experiments: { allowedModels: [{ adapterType: "codex_local", model: CANDIDATE_MODEL }], allowedSkillKeys: [] }, ...policy } as GovernancePolicy });
    }

    async function ok(pending: request.Test) {
      const response = await pending;
      expect(response.status, JSON.stringify(response.body)).toBe(200);
      return response.body;
    }

    async function startExperiment(f: Fixture) {
      const submitted = await ok(f.managerApi.post(`${f.base}/agent-requests`).send({
        action: "experiment_start", targetAgentId: f.worker.id, expectedBaselineRevisionId: f.baseline.id,
        hypothesis: "The smaller model keeps quality.", candidate: { model: CANDIDATE_MODEL }, primaryMetric: "success_rate",
        minSample: 10, maxDurationHours: 24, maxCostCents: 5000, rollbackPlan: "Restore the previous model.", idempotencyKey: randomUUID(),
      }));
      await ok(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}));
      const applied = await ok(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`));
      return (await db.select().from(governanceExperiments).where(eq(governanceExperiments.id, applied.result.experimentId)))[0]!;
    }

    /**
     * Baseline: 20 successful runs. Candidate: 20 successful runs plus 10 runs that failed at the provider. Success
     * (succeeded / succeeded + task failures) is equal, cost is unknown, so only the provider failure share breaches.
     */
    async function seedProviderRegression(f: Fixture, startedAt: Date) {
      const [task] = await db.insert(issues).values({ companyId: f.companyId, title: "Manual work", status: "todo",
        assigneeAgentId: f.worker.id, originKind: "manual" }).returning();
      const insert = async (from: Date, count: number, failed: boolean) => {
        for (let i = 1; i <= count; i += 1) {
          const at = new Date(from.getTime() + i * 20 * 60_000);
          await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: f.worker.id, issueId: task!.id,
            status: failed ? "failed" : "succeeded", startedAt: at, createdAt: at, finishedAt: new Date(at.getTime() + 60_000),
            ...(failed ? { errorCode: "provider_failed", resultJson: { providerFailure: { category: "model_unavailable" } } } : {}) });
        }
      };
      await insert(new Date(startedAt.getTime() - 20 * HOUR), 20, false);
      await insert(startedAt, 20, false);
      await insert(new Date(startedAt.getTime() + 8 * HOUR), 10, true);
    }

    const rollbackRequests = (f: Fixture) => db.select().from(governanceRequests).where(and(eq(governanceRequests.companyId, f.companyId),
      eq(governanceRequests.action, "experiment_rollback")));
    const workerModel = async (f: Fixture) =>
      ((await db.select().from(agents).where(eq(agents.id, f.worker.id)))[0]!.adapterConfig as { model: string }).model;

    it("stops on a provider failure regression and waits for the owner when rollback is not pre-authorized", async () => {
      const f = await seed();
      await setPolicy(f, { mode: "policy_autonomy" });
      const row = await startExperiment(f);
      await seedProviderRegression(f, row.startedAt!);
      const outcome = await evaluateGovernanceExperiment(db, f.companyId, row.id, { now: new Date(row.endsAt!.getTime() + 1000) });
      expect(outcome).toMatchObject({ reason: "awaiting_decision", state: "evaluating" });
      const stored = (await db.select().from(governanceExperiments).where(eq(governanceExperiments.id, row.id)))[0]!;
      const evaluation = stored.evaluation as GovernanceExperiment["evaluation"];
      expect(evaluation).toMatchObject({ trigger: "deadline", decision: "guardrail_breach", recommendation: "rollback",
        costLimit: { reached: false, knownCandidateCostCents: null } });
      expect(evaluation!.guardrails.filter(rule => rule.breached).map(rule => rule.metric)).toEqual(["providerFailureShare"]);
      expect(evaluation!.candidate.rates.providerFailureShare).toMatchObject({ numerator: 10, denominator: 30 });
      const [rollback] = await rollbackRequests(f);
      expect(rollback).toMatchObject({ origin: "system", appliedAt: null, invalidatedAt: null });
      // Nothing is applied without the owner's pre-authorization.
      expect(await workerModel(f)).toBe(CANDIDATE_MODEL);
      // The owner applies the recommendation: the baseline returns through a native revision, and the evaluation stays.
      await ok(f.ownerApi.post(`${f.base}/requests/${rollback!.id}/apply`));
      expect(await workerModel(f)).toBe(BASE_MODEL);
      const after = (await db.select().from(governanceExperiments).where(eq(governanceExperiments.id, row.id)))[0]!;
      expect(after).toMatchObject({ state: "rolled_back" });
      expect(after.restoredAt).not.toBeNull();
      expect((after.evaluation as GovernanceExperiment["evaluation"])!.decision).toBe("guardrail_breach");
    });

    it("rolls back automatically under the system identity only when experiment_rollback is pre-authorized, keeping history", async () => {
      const f = await seed();
      await setPolicy(f, { mode: "policy_autonomy", autoApply: { kinds: ["experiment_rollback"] } });
      const row = await startExperiment(f);
      await seedProviderRegression(f, row.startedAt!);
      const outcome = await evaluateGovernanceExperiment(db, f.companyId, row.id, { now: new Date(row.endsAt!.getTime() + 1000) });
      expect(outcome).toMatchObject({ reason: "decided" });
      expect(await workerModel(f)).toBe(BASE_MODEL);
      const [rollback] = await rollbackRequests(f);
      expect(rollback).toMatchObject({ origin: "system", appliedByType: "system", appliedById: "governance-requests", approvalId: null });
      const after = (await db.select().from(governanceExperiments).where(eq(governanceExperiments.id, row.id)))[0]!;
      expect(after).toMatchObject({ state: "rolled_back" });
      expect((after.evaluation as GovernanceExperiment["evaluation"])).toMatchObject({ decision: "guardrail_breach" });
      // History: the candidate revision is kept and the rollback is a new native revision, not a rewrite.
      const revisions = await db.select().from(agentConfigRevisions).where(eq(agentConfigRevisions.agentId, f.worker.id))
        .orderBy(desc(agentConfigRevisions.createdAt), desc(agentConfigRevisions.id));
      expect(revisions[0]).toMatchObject({ source: `governance:experiment:${row.id}:rollback`, createdByUserId: null, createdByAgentId: null });
      expect(revisions.map(revision => revision.id)).toEqual(expect.arrayContaining([f.baseline.id, row.candidateRevisionId]));
      const actions = (await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId))).map(entry => entry.action);
      expect(actions).toEqual(expect.arrayContaining(["governance.experiment_evaluated", "governance.request_auto_applied",
        "governance.experiment_rolled_back"]));
      const [evaluated] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
        eq(activityLog.action, "governance.experiment_evaluated")));
      expect(evaluated).toMatchObject({ actorType: "system", details: expect.objectContaining({ decision: "guardrail_breach" }) });
    });
  });
});
