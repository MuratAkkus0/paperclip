import { createHash, randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, desc, eq } from "drizzle-orm";
import {
  activityLog, agentConfigRevisions, agents, approvals, companies, companyMemberships, companySkills, costEvents, createDb,
  governanceExperiments, governanceRequests, heartbeatRuns, issues,
} from "@paperclipai/db";
import {
  governanceExperimentSchema, governancePolicySchema, governanceRequestSchema, type GovernanceExperiment, type GovernancePerformance,
  type GovernancePerformanceCohort, type GovernancePolicy,
} from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { agentService } from "../services/agents.js";
import { createDeliveryWorkCoordinator } from "../services/delivery-work-coordinator.js";
import { buildExperimentEvaluation, evaluateGovernanceExperiment, registerGovernanceExperimentWork } from "../services/governance/experiments.js";
import { wilsonRate } from "../services/governance/performance.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const HOUR = 3_600_000;
const BASE_MODEL = "gpt-5";
const CANDIDATE_MODEL = "gpt-5-mini";
const SKILL = "review-checklist";

describe("governance phase 4B: controlled experiments", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-phase4b-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Phase 4B fixture", issuePrefix: `X${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    await db.insert(companySkills).values({ companyId, key: SKILL, slug: SKILL, name: "Review checklist", markdown: "# Review" });
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [manager] = await db.insert(agents).values({ companyId, name: "Manager", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
    const workerConfig = { model: BASE_MODEL, cwd: "/srv/work", env: { PLAIN_FLAG: "do-not-copy-this-value" } };
    const [worker, sibling] = await db.insert(agents).values([
      { companyId, name: "Worker", status: "idle", adapterType: "codex_local", runtimeConfig: off, reportsTo: manager.id, adapterConfig: workerConfig },
      { companyId, name: "Sibling", status: "idle", adapterType: "codex_local", runtimeConfig: off, reportsTo: manager.id,
        adapterConfig: { model: BASE_MODEL } },
    ]).returning();
    const [outsider] = await db.insert(agents).values({ companyId, name: "Outsider", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
    // The worker's native baseline revision, ten days old.
    const [baseline] = await db.insert(agentConfigRevisions).values({
      companyId, agentId: worker.id, createdByUserId: owner, source: "patch", changedKeys: ["adapterConfig"],
      beforeConfig: {}, afterConfig: { adapterType: "codex_local", adapterConfig: { model: BASE_MODEL }, runtimeConfig: {} },
      createdAt: new Date(Date.now() - 10 * 24 * HOUR),
    }).returning();
    const runFor = async (agentId: string) =>
      (await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running" }).returning())[0]!;
    const [managerRun, outsiderRun] = [await runFor(manager.id), await runFor(outsider.id)];
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db), approvalRoutes(db), errorHandler);
      return request(app);
    };
    const agentActor = (agentId: string, runId: string) =>
      ({ type: "agent", agentId, runId, companyId, source: "agent_jwt" } as Request["actor"]);
    /** An API client for an agent with a fresh running run (created on demand, so seeded windows stay unchanged). */
    const agentApi = async (agentId: string) => api(agentActor(agentId, (await runFor(agentId)).id));
    return {
      companyId, owner, manager, worker, sibling, outsider, baseline, workerConfig, api, agentApi,
      base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
      managerApi: api(agentActor(manager.id, managerRun.id)),
      outsiderApi: api(agentActor(outsider.id, outsiderRun.id)),
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const catalog = { allowedModels: [{ adapterType: "codex_local", model: CANDIDATE_MODEL }], allowedSkillKeys: [SKILL] };
  const setPolicy = async (f: Fixture, policy: Partial<GovernancePolicy>) => {
    const { revision } = await getGovernancePolicy(db, f.companyId);
    return saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "approval", emergencyStop: false, experiments: catalog, ...policy } as GovernancePolicy });
  };

  async function expectStatus(pending: request.Test, status: number) {
    const response = await pending;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }

  function startInput(f: Fixture, overrides: Record<string, unknown> = {}) {
    return {
      action: "experiment_start", targetAgentId: f.worker.id, expectedBaselineRevisionId: f.baseline.id,
      hypothesis: "The smaller model keeps quality on routine manual tasks.", candidate: { model: CANDIDATE_MODEL },
      primaryMetric: "success_rate", minSample: 10, maxDurationHours: 24, maxCostCents: 5000,
      rollbackPlan: "Restore the previous model through experiment_rollback.", idempotencyKey: randomUUID(), ...overrides,
    };
  }

  async function propose(f: Fixture, overrides: Record<string, unknown> = {}) {
    return expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send(startInput(f, overrides)), 200);
  }

  async function approveAndApply(f: Fixture, submitted: { id: string; approvalId: string }) {
    await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
    return expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 200);
  }

  async function experiments(f: Fixture): Promise<GovernanceExperiment[]> {
    const body = await expectStatus(f.ownerApi.get(`${f.base}/experiments`), 200);
    return body.map((row: unknown) => governanceExperimentSchema.parse(row));
  }

  async function experimentRow(id: string) {
    return (await db.select().from(governanceExperiments).where(eq(governanceExperiments.id, id)))[0]!;
  }

  async function agentRow(id: string) {
    return (await db.select().from(agents).where(eq(agents.id, id)))[0]!;
  }

  async function latestRevision(agentId: string) {
    return (await db.select().from(agentConfigRevisions).where(eq(agentConfigRevisions.agentId, agentId))
      .orderBy(desc(agentConfigRevisions.createdAt), desc(agentConfigRevisions.id)).limit(1))[0]!;
  }

  /** Runs of the worker on one manual task, starting at the given times. */
  async function seedRuns(f: Fixture, starts: Date[], status: "succeeded" | "failed" = "succeeded") {
    const [task] = await db.insert(issues).values({ companyId: f.companyId, title: "Manual work", status: "todo", assigneeAgentId: f.worker.id,
      originKind: "manual" }).returning();
    const rows = [];
    for (const startedAt of starts) {
      rows.push((await db.insert(heartbeatRuns).values({
        companyId: f.companyId, agentId: f.worker.id, issueId: task!.id, status, startedAt, createdAt: startedAt,
        finishedAt: new Date(startedAt.getTime() + 60_000), ...(status === "failed" ? { errorCode: "adapter_failed" } : {}),
      }).returning())[0]!);
    }
    return rows;
  }
  const times = (from: Date, count: number, stepMs: number) => Array.from({ length: count }, (_, i) => new Date(from.getTime() + (i + 1) * stepMs));

  async function startExperiment(f: Fixture, overrides: Record<string, unknown> = {}) {
    const submitted = await propose(f, overrides);
    const applied = await approveAndApply(f, submitted);
    const row = await experimentRow(applied.result.experimentId);
    return { submitted, applied, row };
  }

  it("runs a controlled optimization end to end: proposal, approval, apply, evaluation, keep", async () => {
    const f = await seed();
    await setPolicy(f, {});

    const submitted = governanceRequestSchema.parse(await propose(f));
    expect(submitted).toMatchObject({ action: "experiment_start", state: "awaiting_approval", origin: "agent",
      target: { type: "agent", id: f.worker.id } });
    expect(submitted.params).toMatchObject({ adapterType: "codex_local", candidate: { model: CANDIDATE_MODEL }, expectedBaselineRevisionId: f.baseline.id });
    const [card] = await db.select().from(approvals).where(eq(approvals.id, submitted.approvalId!));
    expect(card).toMatchObject({ type: "request_board_approval", status: "pending", requestedByAgentId: f.manager.id });
    expect(String((card!.payload as { summary: string }).summary)).toContain(`set the model to "${CANDIDATE_MODEL}"`);
    const [proposed] = await experiments(f);
    expect(proposed).toMatchObject({ state: "proposed", agentId: f.worker.id, proposedByAgentId: f.manager.id,
      baselineRevisionId: f.baseline.id, candidateRevisionId: null });

    // The proposer can neither approve nor apply its own experiment.
    await expectStatus(f.managerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 403);
    await expectStatus(f.managerApi.post(`${f.base}/requests/${submitted.id}/apply`), 403);
    // Applying before approval is refused.
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 409);

    const applied = await approveAndApply(f, submitted as { id: string; approvalId: string });
    expect(applied).toMatchObject({ state: "succeeded", appliedBy: { type: "user", id: f.owner } });
    const experimentId = applied.result.experimentId as string;
    // The candidate went through the native update and recorded a revision with the governance source.
    const candidateRevision = await latestRevision(f.worker.id);
    expect(candidateRevision).toMatchObject({ id: applied.result.candidateRevisionId, source: `governance:experiment:${experimentId}:start`,
      createdByUserId: f.owner, createdByAgentId: null });
    expect(candidateRevision.changedKeys).toContain("adapterConfig");
    const worker = await agentRow(f.worker.id);
    // Other keys are kept (the native update normalizes the plain env binding as it does for every write).
    expect(worker.adapterConfig).toMatchObject({ model: CANDIDATE_MODEL, cwd: "/srv/work",
      env: { PLAIN_FLAG: { type: "plain", value: "do-not-copy-this-value" } } });
    const running = await experimentRow(experimentId);
    expect(running).toMatchObject({ state: "running", baselineValues: { model: BASE_MODEL }, startedByUserId: f.owner });
    expect(running.endsAt!.getTime() - running.startedAt!.getTime()).toBe(24 * HOUR);
    // Only the changed key is stored: no environment, secrets or other configuration is copied.
    expect(JSON.stringify(running)).not.toContain("do-not-copy-this-value");
    expect(JSON.stringify(running)).not.toContain("/srv/work");

    // Seeded runs: baseline window 10 of 20 succeeded, candidate window 20 of 20.
    const startedAt = running.startedAt!;
    await seedRuns(f, times(new Date(startedAt.getTime() - 20 * HOUR), 10, 30 * 60_000));
    await seedRuns(f, times(new Date(startedAt.getTime() - 10 * HOUR), 10, 30 * 60_000), "failed");
    await seedRuns(f, times(startedAt, 20, 30 * 60_000));

    // Before the deadline (and no known cost) the evaluator only reschedules.
    expect(await evaluateGovernanceExperiment(db, f.companyId, experimentId, { now: new Date(startedAt.getTime() + HOUR) }))
      .toMatchObject({ reason: "running" });
    const after = new Date(running.endsAt!.getTime() + 60_000);
    const outcome = await evaluateGovernanceExperiment(db, f.companyId, experimentId, { now: after });
    expect(outcome).toMatchObject({ reason: "awaiting_decision", state: "evaluating" });
    const [evaluated] = await experiments(f);
    expect(evaluated!.state).toBe("evaluating");
    const evaluation = evaluated!.evaluation!;
    expect(evaluation).toMatchObject({ decision: "keep", recommendation: "keep", notConclusive: false, confounders: [],
      comparableTaskClasses: ["manual"], trigger: "deadline", primary: { metric: "success_rate", improved: true } });
    expect(evaluation.baseline).toMatchObject({ runs: 20, rates: { success: { numerator: 10, denominator: 20 } } });
    expect(evaluation.candidate).toMatchObject({ runs: 20, rates: { success: { numerator: 20, denominator: 20 } } });
    expect(evaluation.candidate.rates.success.lower!).toBeGreaterThan(evaluation.baseline.rates.success.upper!);
    // Unknown cost stays null, never zero.
    expect(evaluation.candidate.knownCostCents).toBeNull();
    expect(evaluation.costLimit).toMatchObject({ knownCandidateCostCents: null, reached: false, costCompleteness: "unknown" });
    expect(evaluation.guardrails.every(rule => !rule.breached)).toBe(true);

    // The evaluator filed a system keep request for the owner; repeating the evaluation is idempotent.
    const keepRequests = async () => db.select().from(governanceRequests).where(and(
      eq(governanceRequests.companyId, f.companyId), eq(governanceRequests.action, "experiment_keep")));
    expect(await keepRequests()).toHaveLength(1);
    await Promise.all([
      evaluateGovernanceExperiment(db, f.companyId, experimentId, { now: after }),
      evaluateGovernanceExperiment(db, f.companyId, experimentId, { now: after }),
    ]);
    const [keep] = await keepRequests();
    expect(await keepRequests()).toHaveLength(1);
    expect(keep).toMatchObject({ origin: "system", approvalId: null, requesterRunId: null, agentId: f.worker.id });
    const listed = governanceRequestSchema.parse((await expectStatus(f.ownerApi.get(`${f.base}/requests`), 200))
      .find((row: { id: string }) => row.id === keep!.id));
    expect(listed).toMatchObject({ state: "awaiting_owner", origin: "system", target: { type: "experiment", id: experimentId } });
    expect((await db.select().from(approvals).where(eq(approvals.companyId, f.companyId))).length).toBe(1);

    // The owner keeps the candidate: no configuration change.
    const kept = await expectStatus(f.ownerApi.post(`${f.base}/requests/${keep!.id}/apply`), 200);
    expect(kept).toMatchObject({ state: "succeeded", result: { state: "kept" } });
    expect((await experimentRow(experimentId)).state).toBe("kept");
    expect((await latestRevision(f.worker.id)).id).toBe(candidateRevision.id);
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: CANDIDATE_MODEL });
    const audit = await db.select({ action: activityLog.action, actorType: activityLog.actorType, details: activityLog.details }).from(activityLog)
      .where(and(eq(activityLog.companyId, f.companyId)));
    expect(audit.map(row => row.action)).toEqual(expect.arrayContaining([
      "governance.request_submitted", "governance.experiment_started", "agent.updated", "governance.experiment_evaluated",
      "governance.request_created", "governance.experiment_kept",
    ]));
    expect(audit.find(row => row.action === "governance.experiment_evaluated")!.actorType).toBe("system");
    // Issue metrics were read in the verified starting owner's privacy scope.
    expect(audit.find(row => row.action === "governance.experiment_evaluated")!.details)
      .toMatchObject({ issueReader: { userId: f.owner, basis: "experiment_starter" } });
  });

  it("keeps the baseline on an insufficient sample: the owner's rollback restores only the changed keys, and a repeat is refused", async () => {
    const f = await seed();
    await setPolicy(f, {});
    const { row } = await startExperiment(f, { candidate: { desiredSkills: [SKILL] }, primaryMetric: "verified_rate" });
    const afterStart = (await agentRow(f.worker.id)).adapterConfig as Record<string, unknown>;
    expect(afterStart).toMatchObject({ model: BASE_MODEL, cwd: "/srv/work", paperclipSkillSync: { desiredSkills: [{ key: SKILL, versionId: null }] } });
    const { paperclipSkillSync: _skills, ...before } = afterStart;
    expect(row.baselineValues).toEqual({ desiredSkills: null });
    await seedRuns(f, times(new Date(row.startedAt!.getTime() - 4 * HOUR), 3, HOUR));
    await seedRuns(f, times(row.startedAt!, 3, HOUR));

    const outcome = await evaluateGovernanceExperiment(db, f.companyId, row.id, { now: new Date(row.endsAt!.getTime() + 1000) });
    expect(outcome).toMatchObject({ reason: "awaiting_decision", state: "insufficient_evidence" });
    const evaluated = await experimentRow(row.id);
    expect(evaluated.evaluation).toMatchObject({ decision: "insufficient_evidence", recommendation: "rollback", notConclusive: true,
      minSample: 10, baseline: { runs: 3 }, candidate: { runs: 3 } });
    // Approval mode: nothing is applied automatically; the rollback waits for the owner.
    const [rollback] = await db.select().from(governanceRequests).where(and(eq(governanceRequests.companyId, f.companyId),
      eq(governanceRequests.action, "experiment_rollback")));
    expect(rollback).toMatchObject({ origin: "system", appliedAt: null, approvalId: null });
    expect((await agentRow(f.worker.id)).adapterConfig).toHaveProperty("paperclipSkillSync");

    const applied = await expectStatus(f.ownerApi.post(`${f.base}/requests/${rollback!.id}/apply`), 200);
    expect(applied).toMatchObject({ state: "succeeded", appliedBy: { type: "user", id: f.owner }, result: { halted: false,
      state: "insufficient_evidence", restoredKeys: ["desiredSkills"] } });
    // Exactly the baseline configuration again; every other key untouched.
    expect((await agentRow(f.worker.id)).adapterConfig).toEqual(before);
    const rollbackRevision = await latestRevision(f.worker.id);
    expect(rollbackRevision).toMatchObject({ source: `governance:experiment:${row.id}:rollback`, rolledBackFromRevisionId: row.candidateRevisionId,
      createdByUserId: f.owner });
    expect(await experimentRow(row.id)).toMatchObject({ state: "insufficient_evidence", haltReason: null });
    expect((await experimentRow(row.id)).restoredAt).not.toBeNull();
    // Applying twice is idempotent.
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${rollback!.id}/apply`), 200);
    expect((await latestRevision(f.worker.id)).id).toBe(rollbackRevision.id);

    // The same candidate on the same baseline is not repeated without new evidence.
    const repeat = await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send(startInput(f, {
      candidate: { desiredSkills: [SKILL] }, expectedBaselineRevisionId: rollbackRevision.id })), 409);
    expect(repeat.details).toMatchObject({ code: "governance_experiment_repeat", experimentId: row.id });
    // A native configuration change since then is new evidence.
    await agentService(db).update(f.worker.id, { adapterConfig: { ...before, cwd: "/srv/other" } },
      { recordRevision: { createdByUserId: f.owner, source: "patch" } });
    const fresh = await latestRevision(f.worker.id);
    await propose(f, { candidate: { desiredSkills: [SKILL] }, expectedBaselineRevisionId: fresh.id });
  });

  it("halts a rollback when someone else changed the agent during the experiment, after an owner stop", async () => {
    const f = await seed();
    await setPolicy(f, {});
    const { row } = await startExperiment(f);
    // The owner edits the agent natively while the experiment runs.
    const live = (await agentRow(f.worker.id)).adapterConfig as Record<string, unknown>;
    await agentService(db).update(f.worker.id, { adapterConfig: { ...live, cwd: "/srv/edited" } },
      { recordRevision: { createdByUserId: f.owner, source: "patch" } });
    const edited = await latestRevision(f.worker.id);

    const stopped = await expectStatus(f.ownerApi.post(`${f.base}/experiments/${row.id}/stop`), 200);
    expect(stopped.experiment).toMatchObject({ state: "stopped" });
    expect(stopped.rollbackRequestId).toEqual(expect.any(String));
    const applied = await expectStatus(f.ownerApi.post(`${f.base}/requests/${stopped.rollbackRequestId}/apply`), 200);
    expect(applied.result).toMatchObject({ halted: true, haltReason: "agent_config_changed", reviewRequired: true,
      currentRevisionId: edited.id, candidateRevisionId: row.candidateRevisionId });
    // Nothing was overwritten: the owner's edit and the candidate model are still there.
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: CANDIDATE_MODEL, cwd: "/srv/edited" });
    expect((await latestRevision(f.worker.id)).id).toBe(edited.id);
    expect(await experimentRow(row.id)).toMatchObject({ state: "stopped", haltReason: "agent_config_changed", restoredAt: null });
    const [halt] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.experiment_rollback_halted")));
    expect(halt).toMatchObject({ actorType: "user", actorId: f.owner });
    // A stopped experiment cannot be stopped again, and the evaluator leaves a halted experiment alone.
    await expectStatus(f.ownerApi.post(`${f.base}/experiments/${row.id}/stop`), 409);
    expect(await evaluateGovernanceExperiment(db, f.companyId, row.id)).toMatchObject({ reason: "closed" });
  });

  it("refuses catalog violations, forbidden keys, stale baselines, unmanaged targets, a second experiment and the company cap", async () => {
    const f = await seed();
    const submit = (body: Record<string, unknown>, api = f.managerApi) => api.post(`${f.base}/agent-requests`).send(body);
    // No catalog: deny by default.
    await setPolicy(f, { experiments: undefined });
    expect((await expectStatus(submit(startInput(f)), 403)).details).toMatchObject({ code: "governance_experiment_no_catalog" });
    await setPolicy(f, {});
    // Model outside the catalog, or listed only for another adapter type.
    expect((await expectStatus(submit(startInput(f, { candidate: { model: "gpt-9-max" } })), 422)).details)
      .toMatchObject({ code: "governance_experiment_catalog" });
    await setPolicy(f, { experiments: { allowedModels: [{ adapterType: "claude_local", model: CANDIDATE_MODEL }], allowedSkillKeys: [] } });
    expect((await expectStatus(submit(startInput(f)), 422)).details).toMatchObject({ code: "governance_experiment_catalog" });
    await setPolicy(f, {});
    // Skills outside the catalog; the current model is no change.
    expect((await expectStatus(submit(startInput(f, { candidate: { desiredSkills: ["other-skill"] } })), 422)).details)
      .toMatchObject({ code: "governance_experiment_catalog" });
    expect((await expectStatus(submit(startInput(f, { candidate: { model: BASE_MODEL } })), 422)).details).toBeDefined();
    // Secrets, instructions, prompts, permissions and environment are never candidate keys.
    for (const candidate of [{ model: CANDIDATE_MODEL, env: { OPENAI_API_KEY: "sk-test" } }, { instructionsFilePath: "/tmp/x.md" },
      { promptTemplate: "be terse" }, { permissions: { canCreateAgents: true } }, {}])
      await expectStatus(submit(startInput(f, { candidate })), 400);
    await expectStatus(submit({ ...startInput(f), adapterType: "claude_local" }), 400);
    // Stale baseline and a target the proposer does not manage.
    expect((await expectStatus(submit(startInput(f, { expectedBaselineRevisionId: null })), 409)).details)
      .toMatchObject({ currentRevisionId: f.baseline.id });
    await expectStatus(submit(startInput(f), f.outsiderApi), 404);
    expect(await db.select().from(governanceExperiments).where(eq(governanceExperiments.companyId, f.companyId))).toHaveLength(0);

    // One running experiment per agent, and the company cap (default 1).
    await startExperiment(f);
    const workerRevision = (await latestRevision(f.worker.id)).id;
    expect((await expectStatus(submit(startInput(f, { candidate: { desiredSkills: [SKILL] }, expectedBaselineRevisionId: workerRevision })), 409)).details)
      .toMatchObject({ code: "governance_experiment_agent_busy" });
    expect((await expectStatus(submit(startInput(f, { targetAgentId: f.sibling.id, expectedBaselineRevisionId: null })), 409)).details)
      .toMatchObject({ code: "governance_experiment_limit", limit: 1 });
    // The database also admits at most one running experiment per agent.
    const [running] = await db.select().from(governanceExperiments).where(eq(governanceExperiments.companyId, f.companyId));
    const { id: _id, startRequestId: _start, ...copy } = running!;
    await expect(db.insert(governanceExperiments).values({ ...copy, state: "evaluating" })).rejects.toThrow();
    // The policy cap accepts at most 3.
    expect(governancePolicySchema.safeParse({ schemaVersion: 1, mode: "approval", emergencyStop: false,
      experiments: { ...catalog, maxConcurrent: 4 } }).success).toBe(false);
    // Start and keep can be pre-authorized, in Policy autonomy only.
    expect(governancePolicySchema.safeParse({ schemaVersion: 1, mode: "policy_autonomy", emergencyStop: false,
      autoApply: { kinds: ["experiment_start", "experiment_keep"] } }).success).toBe(true);
    expect(governancePolicySchema.safeParse({ schemaVersion: 1, mode: "approval", emergencyStop: false,
      autoApply: { kinds: ["experiment_start"] } }).success).toBe(false);
    // Skills that are not company skills cannot enter the catalog.
    await expect(setPolicy(f, { experiments: { ...catalog, allowedSkillKeys: ["not-a-company-skill"] } })).rejects.toMatchObject({ status: 422 });
    // A stopped experiment whose candidate is still live (rollback not applied) still counts against the company cap.
    await expectStatus(f.ownerApi.post(`${f.base}/experiments/${running!.id}/stop`), 200);
    expect(await experimentRow(running!.id)).toMatchObject({ state: "stopped", restoredAt: null });
    expect((await expectStatus(submit(startInput(f, { targetAgentId: f.sibling.id, expectedBaselineRevisionId: null })), 409)).details)
      .toMatchObject({ code: "governance_experiment_limit", limit: 1 });
  });

  it("rolls back automatically only when the owner pre-authorized it, re-filing expired decisions through the durable owner", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "policy_autonomy" });
    const { row } = await startExperiment(f);
    const end = new Date(row.endsAt!.getTime() + 1000);
    // Policy autonomy without autoApply: the evaluator's rollback waits for the owner.
    await evaluateGovernanceExperiment(db, f.companyId, row.id, { now: end });
    expect(await experimentRow(row.id)).toMatchObject({ state: "insufficient_evidence", restoredAt: null });
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: CANDIDATE_MODEL });
    const rollbacks = () => db.select().from(governanceRequests).where(and(eq(governanceRequests.companyId, f.companyId),
      eq(governanceRequests.action, "experiment_rollback")));
    const [first] = await rollbacks();
    // The first request expires without anyone reading the request list.
    await db.update(governanceRequests).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(governanceRequests.id, first!.id));

    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError });
    try {
      await registerGovernanceExperimentWork(db, coordinator, () => true).ready;
      // The durable owner closes the expired request and files a fresh one for the owner (never reusing the expired row).
      await vi.waitFor(async () => expect(await rollbacks()).toHaveLength(2), { timeout: 5000 });
      const expired = (await rollbacks()).find(request => request.id === first!.id)!;
      expect(expired.invalidatedAt).not.toBeNull();
      expect(expired.applyResult).toEqual({ invalidated: "expired" });
      const fresh = (await rollbacks()).find(request => request.id !== first!.id)!;
      expect(fresh).toMatchObject({ origin: "system", appliedAt: null, invalidatedAt: null });
      const checked = await evaluateGovernanceExperiment(db, f.companyId, row.id);
      expect(checked).toMatchObject({ reason: "awaiting_decision", requestId: fresh.id });
      expect((checked as { until: Date }).until.getTime()).toBeGreaterThan(Date.now());
      expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: CANDIDATE_MODEL });

      // The owner pre-authorizes experiment_rollback. Only the policy save wakes the durable owner (the entry's
      // next check is a day away); it closes the open request and the evaluator files a new one and applies it.
      await setPolicy(f, { mode: "policy_autonomy", autoApply: { kinds: ["experiment_rollback"] } });
      await vi.waitFor(async () => expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: BASE_MODEL }), { timeout: 5000 });
    } finally {
      await coordinator.stop();
    }
    expect(onError).not.toHaveBeenCalled();
    const all = await rollbacks();
    expect(all).toHaveLength(3);
    expect(all.find(request => request.appliedAt)).toMatchObject({ appliedByType: "system", appliedById: "governance-requests",
      origin: "system", approvalId: null });
    expect(await experimentRow(row.id)).toMatchObject({ state: "insufficient_evidence" });
    expect((await latestRevision(f.worker.id))).toMatchObject({ source: `governance:experiment:${row.id}:rollback`, createdByUserId: null,
      createdByAgentId: null });
    const [audit] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.request_auto_applied")));
    expect(audit).toMatchObject({ actorType: "system", actorId: "governance-requests" });
    expect(audit!.details).toMatchObject({ accountableUserId: f.owner, origin: "system" });
  });

  it("is read-only in Observe: no stop, no decision request and no system apply", async () => {
    const f = await seed();
    await setPolicy(f, {});
    const { row } = await startExperiment(f);
    const end = new Date(row.endsAt!.getTime() + 1000);
    await setPolicy(f, { mode: "observe" });
    await expectStatus(f.ownerApi.post(`${f.base}/experiments/${row.id}/stop`), 403);
    // The evaluation is recorded (observation), but nothing is filed or changed.
    expect(await evaluateGovernanceExperiment(db, f.companyId, row.id, { now: end }))
      .toMatchObject({ reason: "observe_only", state: "insufficient_evidence" });
    const rollbacks = () => db.select().from(governanceRequests).where(and(eq(governanceRequests.companyId, f.companyId),
      eq(governanceRequests.action, "experiment_rollback")));
    expect(await rollbacks()).toHaveLength(0);
    // Approval mode files the owner's rollback request.
    await setPolicy(f, {});
    expect(await evaluateGovernanceExperiment(db, f.companyId, row.id, { now: end })).toMatchObject({ reason: "awaiting_decision" });
    const [rollback] = await rollbacks();
    expect(rollback).toMatchObject({ origin: "system", appliedAt: null });
    // Back in Observe, a system request cannot be applied.
    await setPolicy(f, { mode: "observe" });
    const refused = await expectStatus(f.ownerApi.post(`${f.base}/requests/${rollback!.id}/apply`), 403);
    expect(refused.error).toMatch(/Approval or Policy autonomy/);
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: CANDIDATE_MODEL });
  });

  it("files a system decision when the agent's rollback proposal was rejected natively, and the owner's stop supersedes a pending proposal", async () => {
    const f = await seed();
    await setPolicy(f, {});
    const { row } = await startExperiment(f);
    const proposal = await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send({ action: "experiment_rollback",
      experimentId: row.id, idempotencyKey: randomUUID() }), 200);
    await expectStatus(f.ownerApi.post(`/approvals/${proposal.approvalId}/reject`).send({}), 200);
    await db.update(governanceExperiments).set({ endsAt: new Date(Date.now() - 1000) }).where(eq(governanceExperiments.id, row.id));
    const outcome = await evaluateGovernanceExperiment(db, f.companyId, row.id);
    expect(outcome).toMatchObject({ reason: "awaiting_decision", state: "insufficient_evidence" });
    expect((outcome as { requestId: string }).requestId).not.toBe(proposal.id);
    const rejected = (await db.select().from(governanceRequests).where(eq(governanceRequests.id, proposal.id)))[0]!;
    expect(rejected.applyResult).toEqual({ invalidated: "rejected" });
    const [system] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, (outcome as { requestId: string }).requestId));
    expect(system).toMatchObject({ origin: "system", approvalId: null, appliedAt: null });

    // A second company: the owner stops a running experiment while an agent proposal awaits native approval.
    const g = await seed();
    await setPolicy(g, {});
    const second = await startExperiment(g);
    const pending = await expectStatus(g.managerApi.post(`${g.base}/agent-requests`).send({ action: "experiment_rollback",
      experimentId: second.row.id, idempotencyKey: randomUUID() }), 200);
    const stopped = await expectStatus(g.ownerApi.post(`${g.base}/experiments/${second.row.id}/stop`), 200);
    expect(stopped.rollbackRequestId).not.toBe(pending.id);
    expect((await db.select().from(governanceRequests).where(eq(governanceRequests.id, pending.id)))[0]!.applyResult)
      .toEqual({ invalidated: "superseded" });
    expect((await db.select().from(approvals).where(eq(approvals.id, pending.approvalId)))[0]!.status).toBe("cancelled");
    // The owner applies the system rollback directly.
    await expectStatus(g.ownerApi.post(`${g.base}/requests/${stopped.rollbackRequestId}/apply`), 200);
    expect((await agentRow(g.worker.id)).adapterConfig).toMatchObject({ model: BASE_MODEL });
  });

  it("auto-applies an agent's own rollback proposal when the owner pre-authorized experiment_rollback (no origin restriction)", async () => {
    const f = await seed();
    await setPolicy(f, {});
    const { row } = await startExperiment(f);
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: CANDIDATE_MODEL });
    await setPolicy(f, { mode: "policy_autonomy", autoApply: { kinds: ["experiment_rollback"] } });
    const proposal = await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send({ action: "experiment_rollback",
      experimentId: row.id, idempotencyKey: randomUUID() }), 200);
    // The candidate is still the agent's latest revision, so the agent proposal applies at submit without a native card.
    expect(proposal).toMatchObject({ origin: "agent", approvalId: null, state: "succeeded" });
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: BASE_MODEL });
    const [stored] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, proposal.id));
    expect(stored).toMatchObject({ origin: "agent", appliedByType: "system", approvalId: null });
  });

  it("never reads issue data for an evaluation without a verified, still-active accountable owner", async () => {
    const f = await seed();
    await setPolicy(f, {});
    const { row } = await startExperiment(f);
    await seedRuns(f, times(new Date(row.startedAt!.getTime() - 12 * HOUR), 10, HOUR));
    await seedRuns(f, times(row.startedAt!, 10, HOUR));
    // The owner who started the experiment (and authorized the policy) is no longer an owner.
    await db.update(companyMemberships).set({ membershipRole: "member" })
      .where(and(eq(companyMemberships.companyId, f.companyId), eq(companyMemberships.principalId, f.owner)));
    await evaluateGovernanceExperiment(db, f.companyId, row.id, { now: new Date(row.endsAt!.getTime() + 1000) });
    const evaluated = await experimentRow(row.id);
    expect(evaluated.evaluation).toMatchObject({ notConclusive: true, recommendation: "rollback", baseline: { runs: 0 },
      candidate: { runs: 0 } });
    expect((evaluated.evaluation as { confounders: string[] }).confounders).toContain("no_accountable_reader");
    const [audit] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.experiment_evaluated")));
    expect(audit!.details).toMatchObject({ issueReader: null });
  });

  it("stops early at the cost ceiling only with known cost", async () => {
    const f = await seed();
    await setPolicy(f, {});
    const { row } = await startExperiment(f, { maxCostCents: 100 });
    const [run] = await seedRuns(f, times(row.startedAt!, 1, 60_000));
    const midway = new Date(row.startedAt!.getTime() + 2 * HOUR);
    // Subscription usage has unknown cost: it can never prove the ceiling.
    await db.insert(costEvents).values({ companyId: f.companyId, agentId: f.worker.id, heartbeatRunId: run!.id, provider: "openai",
      biller: "openai", billingType: "subscription_included", costStatus: "reported", model: CANDIDATE_MODEL, inputTokens: 1_000_000,
      outputTokens: 1_000_000, costCents: 0, occurredAt: new Date(row.startedAt!.getTime() + 60_000) });
    expect(await evaluateGovernanceExperiment(db, f.companyId, row.id, { now: midway })).toMatchObject({ reason: "running" });
    await db.insert(costEvents).values({ companyId: f.companyId, agentId: f.worker.id, heartbeatRunId: run!.id, provider: "openai",
      biller: "openai", billingType: "metered_api", costStatus: "reported", model: CANDIDATE_MODEL, inputTokens: 10, outputTokens: 10,
      costCents: 150, occurredAt: new Date(row.startedAt!.getTime() + 90_000) });
    await evaluateGovernanceExperiment(db, f.companyId, row.id, { now: midway });
    const evaluated = await experimentRow(row.id);
    expect(evaluated.evaluation).toMatchObject({ trigger: "cost_limit",
      costLimit: { maxCostCents: 100, knownCandidateCostCents: 150, reached: true, costCompleteness: "partial" } });
  });

  it("keeps companies apart and stays dormant while governance is disabled", async () => {
    const f = await seed();
    const other = await seed();
    // Disabled: the kinds are refused and the owner reads are closed.
    await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send(startInput(f)), 403);
    await expectStatus(f.ownerApi.get(`${f.base}/experiments`), 403);
    await setPolicy(f, {});
    await setPolicy(other, {});
    const { row, submitted } = await startExperiment(f);
    // Another company's owner and agents see nothing and can change nothing.
    const otherOwner = other.api({ type: "board", userId: other.owner, source: "session", companyIds: [other.companyId] } as Request["actor"]);
    await expectStatus(otherOwner.get(`${f.base}/experiments`), 403);
    await expectStatus(otherOwner.post(`${f.base}/experiments/${row.id}/stop`), 403);
    await expectStatus(otherOwner.post(`${f.base}/requests/${submitted.id}/apply`), 403);
    await expectStatus(other.managerApi.post(`${f.base}/agent-requests`).send(startInput(f)), 403);
    expect(await experiments(other)).toHaveLength(0);
    // Other company's agent cannot target this company's agent through its own company either.
    await expectStatus(other.managerApi.post(`${other.base}/agent-requests`).send({ action: "experiment_rollback", experimentId: row.id,
      idempotencyKey: randomUUID() }), 404);

    // Disabled mid-experiment: the evaluator is dormant and nothing changes.
    await setPolicy(f, { mode: "disabled", experiments: undefined });
    expect(await evaluateGovernanceExperiment(db, f.companyId, row.id, { now: new Date(row.endsAt!.getTime() + 1000) }))
      .toMatchObject({ reason: "governance_disabled" });
    expect(await experimentRow(row.id)).toMatchObject({ state: "running", evaluation: null });
    await expectStatus(f.ownerApi.post(`${f.base}/experiments/${row.id}/stop`), 403);
  });

  it("lets the agent propose a rollback through native approval and evaluates through the durable deadline owner", async () => {
    const f = await seed();
    await setPolicy(f, {});
    const { row } = await startExperiment(f);
    // The manager proposes a rollback; it needs the owner's native approval.
    const proposal = await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send({ action: "experiment_rollback",
      experimentId: row.id, idempotencyKey: randomUUID() }), 200);
    expect(proposal).toMatchObject({ state: "awaiting_approval", origin: "agent", target: { type: "experiment", id: row.id } });
    expect((await experimentRow(row.id)).requestIds).toContain(proposal.id);
    // Keep is refused before an evaluation recommends it.
    await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send({ action: "experiment_keep", experimentId: row.id,
      idempotencyKey: randomUUID() }), 409);
    await expectStatus(f.managerApi.post(`/approvals/${proposal.approvalId}/approve`).send({}), 403);

    // The deadline passes: the registered owner evaluates it, once, also after a restart.
    await db.update(governanceExperiments).set({ endsAt: new Date(Date.now() - 1000) }).where(eq(governanceExperiments.id, row.id));
    const onError = vi.fn();
    const coordinator = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError });
    try {
      await registerGovernanceExperimentWork(db, coordinator, () => true).ready;
      await vi.waitFor(async () => expect((await experimentRow(row.id)).state).toBe("insufficient_evidence"), { timeout: 5000 });
    } finally {
      await coordinator.stop();
    }
    const restarted = createDeliveryWorkCoordinator({ owner: db, canRun: () => true, onError });
    try {
      await registerGovernanceExperimentWork(db, restarted, () => true).ready;
    } finally {
      await restarted.stop();
    }
    expect(onError).not.toHaveBeenCalled();
    // The agent's open rollback proposal has the same exact parameters, so no duplicate system request was filed.
    const rollbacks = await db.select().from(governanceRequests).where(and(eq(governanceRequests.companyId, f.companyId),
      eq(governanceRequests.action, "experiment_rollback")));
    expect(rollbacks).toHaveLength(1);
    await approveAndApply(f, proposal);
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: BASE_MODEL });
    expect(await experimentRow(row.id)).toMatchObject({ state: "insufficient_evidence" });
  });

  /** The evaluator's deterministic key seed (experiments.ts seededUuid), as a subject agent could compute it. */
  const seededUuid = (seed: string) => {
    const hex = createHash("sha256").update(seed).digest("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
  };

  it("keeps system decisions owner-only: the subject agent can neither pre-claim their key nor close them, nor do they use its cap", async () => {
    const f = await seed();
    await setPolicy(f, {});
    const { row } = await startExperiment(f);
    const workerApi = await f.agentApi(f.worker.id);
    // The worker proposes a rollback of its own experiment under the key the evaluator would use next, then the owner rejects it.
    const claimed = seededUuid(`${row.id}:experiment_rollback:1`);
    const proposal = await expectStatus(workerApi.post(`${f.base}/agent-requests`).send({ action: "experiment_rollback", experimentId: row.id,
      idempotencyKey: claimed }), 200);
    await expectStatus(f.ownerApi.post(`/approvals/${proposal.approvalId}/reject`).send({}), 200);
    const outcome = await evaluateGovernanceExperiment(db, f.companyId, row.id, { now: new Date(row.endsAt!.getTime() + 1000) });
    expect(outcome).toMatchObject({ reason: "awaiting_decision", state: "insufficient_evidence" });
    const systemId = (outcome as { requestId: string }).requestId;
    expect(systemId).not.toBe(proposal.id);
    const [system] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, systemId));
    expect(system).toMatchObject({ origin: "system", appliedAt: null, invalidatedAt: null, action: "experiment_rollback" });
    expect(system!.idempotencyKey).not.toBe(claimed);
    // Re-checked at the system request's expiry, not every second.
    expect((outcome as { until: Date }).until.getTime()).toBeGreaterThan(Date.now() + 60 * 60_000);

    // The worker's own proposal for the same decision is refused and leaves the owner's request open.
    const duplicate = await expectStatus(workerApi.post(`${f.base}/agent-requests`).send({ action: "experiment_rollback", experimentId: row.id,
      idempotencyKey: randomUUID() }), 409);
    expect(duplicate.details).toMatchObject({ requestId: systemId });
    expect((await db.select().from(governanceRequests).where(eq(governanceRequests.id, systemId)))[0]).toMatchObject({ invalidatedAt: null });
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${systemId}/apply`), 200);
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: BASE_MODEL });

    // System rows filed under an agent never use that agent's daily proposal cap.
    const g = await seed();
    await setPolicy(g, {});
    await db.insert(governanceRequests).values(Array.from({ length: 5 }, () => ({
      companyId: g.companyId, agentId: g.manager.id, action: "experiment_rollback" as const, actionHash: randomUUID(), idempotencyKey: randomUUID(),
      policyRevision: 1, expiresAt: new Date(Date.now() + 3_600_000), targetType: "experiment", targetId: randomUUID(), params: {},
      origin: "system" as const, invalidatedAt: new Date(), applyResult: { invalidated: "policy_changed" },
    })));
    await propose(g);
  });

  it("recommends rollback when the known cost reaches the ceiling, even with better metrics", async () => {
    const f = await seed();
    await setPolicy(f, {});
    const { row } = await startExperiment(f, { maxCostCents: 100 });
    const startedAt = row.startedAt!;
    await seedRuns(f, times(new Date(startedAt.getTime() - 20 * HOUR), 10, 30 * 60_000));
    await seedRuns(f, times(new Date(startedAt.getTime() - 10 * HOUR), 10, 30 * 60_000), "failed");
    const [run] = await seedRuns(f, times(startedAt, 20, 30 * 60_000));
    await db.insert(costEvents).values({ companyId: f.companyId, agentId: f.worker.id, heartbeatRunId: run!.id, provider: "openai",
      biller: "openai", billingType: "metered_api", costStatus: "reported", model: CANDIDATE_MODEL, inputTokens: 10, outputTokens: 10,
      costCents: 500, occurredAt: new Date(startedAt.getTime() + 60_000) });
    const outcome = await evaluateGovernanceExperiment(db, f.companyId, row.id, { now: new Date(startedAt.getTime() + 11 * HOUR) });
    expect(outcome).toMatchObject({ reason: "awaiting_decision", state: "evaluating" });
    const evaluation = (await experimentRow(row.id)).evaluation as GovernanceExperiment["evaluation"];
    expect(evaluation).toMatchObject({ trigger: "cost_limit", decision: "guardrail_breach", recommendation: "rollback",
      primary: { improved: true }, costLimit: { reached: true, knownCandidateCostCents: 500 } });
    expect(evaluation!.guardrails.find(rule => rule.metric === "cost")).toMatchObject({ breached: true, evaluated: true, threshold: 100 });
    const filed = await db.select().from(governanceRequests).where(and(eq(governanceRequests.companyId, f.companyId),
      eq(governanceRequests.origin, "system")));
    expect(filed.map(request => request.action)).toEqual(["experiment_rollback"]);
  });

  it("halts an experiment whose agent was purged instead of retrying forever, from the evaluator and from an owner stop", async () => {
    const purge = async (agentId: string) => {
      await db.delete(agentConfigRevisions).where(eq(agentConfigRevisions.agentId, agentId));
      await db.delete(agents).where(eq(agents.id, agentId));
    };
    const f = await seed();
    await setPolicy(f, {});
    const { row } = await startExperiment(f);
    await purge(f.worker.id);
    expect(await evaluateGovernanceExperiment(db, f.companyId, row.id, { now: new Date(row.endsAt!.getTime() + 1000) }))
      .toMatchObject({ reason: "closed", state: "stopped" });
    const halted = await experimentRow(row.id);
    expect(halted).toMatchObject({ state: "stopped", haltReason: "agent_missing", restoredAt: null });
    expect(halted.evaluation).not.toBeNull();
    expect(await evaluateGovernanceExperiment(db, f.companyId, row.id)).toMatchObject({ reason: "closed" });
    // No longer counts toward the company cap.
    await propose(f, { targetAgentId: f.sibling.id, expectedBaselineRevisionId: null });

    const g = await seed();
    await setPolicy(g, {});
    const second = await startExperiment(g);
    await purge(g.worker.id);
    const stopped = await expectStatus(g.ownerApi.post(`${g.base}/experiments/${second.row.id}/stop`), 200);
    expect(stopped).toMatchObject({ rollbackRequestId: null, experiment: { state: "stopped", haltReason: "agent_missing" } });
  });

  it("refuses to repeat an experiment the owner rejected at start, or one that failed before another experiment rolled back", async () => {
    const f = await seed();
    await setPolicy(f, {});
    const submitted = await propose(f);
    await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/reject`).send({}), 200);
    const again = await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send(startInput(f)), 409);
    expect(again.details).toMatchObject({ code: "governance_experiment_repeat" });
    // A different candidate is not a repeat.
    const { row: a } = await startExperiment(f, { candidate: { desiredSkills: [SKILL] } });
    const end = (row: { endsAt: Date | null }) => new Date(row.endsAt!.getTime() + 1000);
    const rollback = async (experimentId: string) => {
      const outcome = await evaluateGovernanceExperiment(db, f.companyId, experimentId, { now: end(await experimentRow(experimentId)) });
      await expectStatus(f.ownerApi.post(`${f.base}/requests/${(outcome as { requestId: string }).requestId}/apply`), 200);
    };
    await rollback(a.id);
    // Experiment B (the model) runs on the restored baseline and is rolled back too.
    const { row: b } = await startExperiment(f, { expectedBaselineRevisionId: (await latestRevision(f.worker.id)).id,
      candidate: { model: CANDIDATE_MODEL, desiredSkills: [SKILL, SKILL] } });
    await rollback(b.id);
    // Re-proposing A on an unchanged configuration is still a repeat: governance revisions are not new evidence.
    const repeat = await expectStatus(f.managerApi.post(`${f.base}/agent-requests`).send(startInput(f, {
      candidate: { desiredSkills: [SKILL] }, expectedBaselineRevisionId: (await latestRevision(f.worker.id)).id })), 409);
    expect(repeat.details).toMatchObject({ code: "governance_experiment_repeat", experimentId: a.id });
  });

  it("compares the primary metric per task class and counts an issue touched by several cohorts once", () => {
    const rate = (numerator: number, denominator: number) => wilsonRate(numerator, denominator);
    const cohort = (key: string, taskClass: string, revision: string, runs: number, success: number,
      verified: [number, number] = [0, 0]) => ({
      key, agentId: "agent", configRevisionId: revision, taskClass, runs: { total: runs },
      rates: { success: rate(success, runs), providerFailureShare: rate(0, runs), verified: rate(...verified), rework: rate(0, 0),
        humanIntervention: rate(0, 0), retry: rate(0, runs) },
      cost: { knownCostCents: null, completeness: "unknown" }, wallTimeMs: { p50: null },
    }) as unknown as GovernancePerformanceCohort;
    const perf = (cohorts: GovernancePerformanceCohort[]) => ({ cohorts, provenance: { truncated: false } }) as unknown as GovernancePerformance;
    const window = { baselineFrom: new Date(0), baselineTo: new Date(1), candidateFrom: new Date(1), candidateTo: new Date(2),
      trigger: "deadline" as const, evaluatedAt: new Date(2), cost: { knownCents: null, completeness: "unknown" as const } };
    const experiment = { baselineRevisionId: "base", candidateRevisionId: "cand", minSample: 10, primaryMetric: "success_rate",
      guardrails: {}, maxCostCents: 1000 };
    // Same success per class in both windows; only the mix moves (75/25 to 50/50).
    const mixOnly = buildExperimentEvaluation(experiment, { ...window,
      baseline: perf([cohort("b1", "manual", "base", 750, 375), cohort("b2", "routine", "base", 250, 238)]),
      candidate: perf([cohort("c1", "manual", "cand", 500, 250), cohort("c2", "routine", "cand", 500, 475)]) });
    expect(mixOnly.candidate.rates.success.lower!).toBeGreaterThan(mixOnly.baseline.rates.success.upper!);
    expect(mixOnly).toMatchObject({ decision: "inconclusive", recommendation: "rollback", notConclusive: true, primary: { improved: false } });
    expect(mixOnly.confounders).toContain("task_mix_differs");
    expect(mixOnly.primary.byTaskClass!.map(row => row.improved)).toEqual([false, false]);

    // One issue touched by two candidate cohorts of the same revision (a model label differs) counts once.
    const issues = {
      baseline: { cohortIssues: { b1: ["x0", "x1"] }, outcomes: { "agent:x0": { completed: true, verified: false, reworked: false,
        humanIntervened: false }, "agent:x1": { completed: true, verified: false, reworked: false, humanIntervened: false } } },
      candidate: { cohortIssues: { c1: ["x"], c2: ["x"] }, outcomes: { "agent:x": { completed: true, verified: true, reworked: false,
        humanIntervened: false } } },
    };
    const merged = buildExperimentEvaluation({ ...experiment, primaryMetric: "verified_rate" }, { ...window, issues,
      baseline: perf([cohort("b1", "manual", "base", 20, 10, [0, 2])]),
      candidate: perf([cohort("c1", "manual", "cand", 10, 5, [1, 1]), cohort("c2", "manual", "cand", 10, 5, [1, 1])]) });
    expect(merged.candidate.rates.verified).toMatchObject({ numerator: 1, denominator: 1 });
    expect(merged.baseline.rates.verified).toMatchObject({ numerator: 0, denominator: 2 });
  });
});
