import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, desc, eq } from "drizzle-orm";
import {
  activityLog, agentConfigRevisions, agents, companies, companyMemberships, companySkills, createDb, governanceAgentRetirements,
  governanceExperiments, governancePolicyRevisions, governanceRequests, heartbeatRuns,
} from "@paperclipai/db";
import { agentRuntimeSettingsHarness, governanceRequestSchema, type GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { agentConfigurationRevision } from "../lib/agent-configuration-revision.js";
import { agentService } from "../services/agents.js";
import { budgetService } from "../services/budgets.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// Both models are in the native curated codex_local list.
const BASE_MODEL = "gpt-5.6-terra";
const NEW_MODEL = "gpt-6-sol";
const SKILL = "review-checklist";
const SKILL_2 = "release-notes";

describe("governance phase 5A: approval-gated agent model and skills changes", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-phase5a-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Phase 5A fixture", issuePrefix: `F${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    await db.insert(companySkills).values([
      { companyId, key: SKILL, slug: SKILL, name: "Review checklist", markdown: "# Review" },
      { companyId, key: SKILL_2, slug: SKILL_2, name: "Release notes", markdown: "# Notes" },
    ]);
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [director] = await db.insert(agents).values({ companyId, name: "Director", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
    const [manager] = await db.insert(agents).values({ companyId, name: "Manager", status: "idle", adapterType: "process", runtimeConfig: off,
      reportsTo: director!.id }).returning();
    const [worker] = await db.insert(agents).values({ companyId, name: "Worker", role: "general", status: "idle", adapterType: "codex_local",
      runtimeConfig: off, reportsTo: manager!.id, adapterConfig: { model: "gpt-5.6-luna", cwd: "/srv/work" } }).returning();
    const [outsider] = await db.insert(agents).values({ companyId, name: "Outsider", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
    // The worker's native baseline revision, recorded by the native update so native rollback can restore it.
    await agentService(db).update(worker!.id, { adapterConfig: { model: BASE_MODEL, cwd: "/srv/work" } },
      { recordRevision: { createdByUserId: owner, createdByAgentId: null, source: "patch" } });
    const baseline = await latestRevision(worker!.id);
    const runFor = async (agentId: string) =>
      (await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running" }).returning())[0]!;
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db), approvalRoutes(db), errorHandler);
      return request(app);
    };
    const agentApi = async (agentId: string) =>
      api({ type: "agent", agentId, runId: (await runFor(agentId)).id, companyId, source: "agent_jwt" } as Request["actor"]);
    return {
      companyId, owner, director: director!, manager: manager!, worker: worker!, outsider: outsider!, baseline, api, agentApi,
      base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const catalog = { allowedModels: [{ adapterType: "codex_local", model: NEW_MODEL }], allowedSkillKeys: [SKILL, SKILL_2] };
  async function setPolicy(f: Fixture, policy: Partial<GovernancePolicy> = {}) {
    const { revision } = await getGovernancePolicy(db, f.companyId);
    return saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "approval", emergencyStop: false, experiments: catalog, ...policy } as GovernancePolicy });
  }

  async function expectStatus(pending: request.Test, status: number) {
    const response = await pending;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }

  async function agentRow(id: string) {
    return (await db.select().from(agents).where(eq(agents.id, id)))[0]!;
  }

  async function latestRevision(agentId: string) {
    return (await db.select().from(agentConfigRevisions).where(eq(agentConfigRevisions.agentId, agentId))
      .orderBy(desc(agentConfigRevisions.createdAt), desc(agentConfigRevisions.id)).limit(1))[0]!;
  }

  async function modelInput(f: Fixture, overrides: Record<string, unknown> = {}) {
    return {
      action: "agent_set_model", targetAgentId: f.worker.id, harness: "codex_local", model: NEW_MODEL, expectedModel: BASE_MODEL,
      expectedConfigurationRevision: agentConfigurationRevision(await agentRow(f.worker.id)),
      reason: "The newer model handles the review backlog.", idempotencyKey: randomUUID(), ...overrides,
    };
  }

  async function skillsInput(f: Fixture, overrides: Record<string, unknown> = {}) {
    return {
      action: "agent_set_skills", targetAgentId: f.worker.id, desiredSkills: [SKILL],
      expectedConfigurationRevision: agentConfigurationRevision(await agentRow(f.worker.id)),
      reason: "Reviews need the checklist.", idempotencyKey: randomUUID(), ...overrides,
    };
  }

  async function submit(f: Fixture, proposerId: string, body: Record<string, unknown>, status = 200) {
    return expectStatus((await f.agentApi(proposerId)).post(`${f.base}/agent-requests`).send(body), status);
  }

  async function approveAndApply(f: Fixture, submitted: { id: string; approvalId: string }, status = 200) {
    await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
    return expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), status);
  }

  it("changes the model through the native update with a governance revision that native rollback undoes", async () => {
    const f = await seed();
    await setPolicy(f);
    const submitted = governanceRequestSchema.parse(await submit(f, f.manager.id, await modelInput(f)));
    expect(submitted).toMatchObject({ action: "agent_set_model", state: "awaiting_approval", target: { type: "agent", id: f.worker.id } });
    expect(submitted.params).toMatchObject({ adapterType: "codex_local", harness: "codex_local", model: NEW_MODEL, expectedModel: BASE_MODEL });

    // The proposer can neither approve nor apply; apply before approval is refused.
    const managerApi = await f.agentApi(f.manager.id);
    await expectStatus(managerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 403);
    await expectStatus(managerApi.post(`${f.base}/requests/${submitted.id}/apply`), 403);
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 409);

    const applied = await approveAndApply(f, submitted as { id: string; approvalId: string });
    expect(applied).toMatchObject({ state: "succeeded", appliedBy: { type: "user", id: f.owner }, preRevisionId: f.baseline.id });
    const post = await latestRevision(f.worker.id);
    expect(post).toMatchObject({ id: applied.postRevisionId, source: `governance:request:${submitted.id}`, createdByUserId: f.owner,
      createdByAgentId: null });
    expect(applied.result).toMatchObject({ previousModel: BASE_MODEL, model: NEW_MODEL, preRevisionId: f.baseline.id, postRevisionId: post.id });
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: NEW_MODEL, cwd: "/srv/work" });
    const [audit] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, "agent.updated")))
      .orderBy(desc(activityLog.createdAt)).limit(1);
    expect(audit!.details).toMatchObject({ source: "governance", governanceRequestId: submitted.id, previousModel: BASE_MODEL, model: NEW_MODEL,
      reason: "The newer model handles the review backlog." });

    // Applying again is idempotent.
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 200);
    expect((await latestRevision(f.worker.id)).id).toBe(post.id);

    // Native rollback to the pre-change revision restores the previous model.
    await agentService(db).rollbackConfigRevision(f.worker.id, applied.preRevisionId, { userId: f.owner });
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: BASE_MODEL });
    expect((await latestRevision(f.worker.id))).toMatchObject({ source: "rollback", rolledBackFromRevisionId: f.baseline.id });
  });

  it("applies approved model and skill changes once while the agent is protected from retirement", async () => {
    const f = await seed();
    await setPolicy(f, { protectedAgentIds: [f.worker.id] });
    const retirement = await submit(f, f.manager.id, {
      action: "agent_soft_retire", targetAgentId: f.worker.id, reason: "Consolidate review work.",
      expectedLifecycleVersion: (await agentRow(f.worker.id)).lifecycleVersion,
      idempotencyKey: randomUUID(),
    }, 409);
    expect(retirement.details?.code ?? retirement.code).toBe("governance_retire_protected");
    const governanceRevisions = async (requestId: string) => (await db.select().from(agentConfigRevisions)
      .where(eq(agentConfigRevisions.agentId, f.worker.id))).filter(row => row.source === `governance:request:${requestId}`);
    for (const input of [modelInput, skillsInput]) {
      const submitted = await submit(f, f.manager.id, await input(f));
      await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
      const responses = await Promise.all([1, 2].map(() => f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`)));
      expect(responses.map(response => response.status), JSON.stringify(responses.map(response => response.body))).toEqual([200, 200]);
      expect(responses.map(response => response.body.postRevisionId)).toEqual([responses[0]!.body.postRevisionId, responses[0]!.body.postRevisionId]);
      expect(await governanceRevisions(submitted.id)).toHaveLength(1);
      expect((await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
        eq(activityLog.action, "governance.request_applied")))).filter(row => row.details?.requestId === submitted.id)).toHaveLength(1);
    }
  });

  it("refuses models outside the owner catalog or the native adapter list, and provider switches", async () => {
    const f = await seed();
    await setPolicy(f);
    const outside = await submit(f, f.manager.id, await modelInput(f, { model: "gpt-6-luna" }), 422);
    expect(outside.details?.code ?? outside.code).toBe("governance_agent_change_catalog");
    await setPolicy(f, { experiments: { allowedModels: [{ adapterType: "codex_local", model: "not-a-native-model" }], allowedSkillKeys: [] } });
    const notOffered = await submit(f, f.manager.id, await modelInput(f, { model: "not-a-native-model" }), 422);
    expect(notOffered.details?.code ?? notOffered.code).toBe("governance_model_not_offered");
    await setPolicy(f);
    const harness = await submit(f, f.manager.id, await modelInput(f, { harness: "claude_local" }), 409);
    expect(harness.details?.code ?? harness.code).toBe("governance_model_harness");
    // No catalog at all: refused.
    await setPolicy(f, { experiments: undefined });
    await submit(f, f.manager.id, await modelInput(f), 403);
    // The adapter type cannot be named: the input schema is strict.
    await setPolicy(f);
    await submit(f, f.manager.id, { ...await modelInput(f), adapterType: "claude_local" }, 400);
  });

  it("refuses apply when the agent was edited natively after approval", async () => {
    const f = await seed();
    await setPolicy(f);
    const submitted = await submit(f, f.manager.id, await modelInput(f));
    await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
    await agentService(db).update(f.worker.id, { adapterConfig: { model: BASE_MODEL, cwd: "/srv/other" } },
      { recordRevision: { createdByUserId: f.owner, createdByAgentId: null, source: "patch" } });
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 409);
    const [row] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, submitted.id));
    expect(row!.appliedAt).toBeNull();
    expect(row!.invalidatedAt).not.toBeNull();
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: BASE_MODEL, cwd: "/srv/other" });
  });

  it("limits proposers to the agent itself or its direct manager", async () => {
    const f = await seed();
    await setPolicy(f);
    await submit(f, f.outsider.id, await modelInput(f), 404);
    // A manager two levels up is not the direct manager.
    await submit(f, f.director.id, await modelInput(f), 404);
    await submit(f, f.worker.id, await modelInput(f), 200);
  });

  it("refuses configuration changes for retiring and terminated agents", async () => {
    const f = await seed();
    await setPolicy(f);
    await db.insert(governanceAgentRetirements).values({ companyId: f.companyId, agentId: f.worker.id, appliedByUserId: f.owner, reason: "test" });
    const retiring = await submit(f, f.manager.id, await skillsInput(f), 409);
    expect(retiring.details?.code ?? retiring.code).toBe("governance_agent_change_state");
    await db.delete(governanceAgentRetirements).where(eq(governanceAgentRetirements.agentId, f.worker.id));
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, f.worker.id));
    await submit(f, f.manager.id, await modelInput(f), 409);
  });

  it("refuses a change while an experiment holds the agent, and an experiment while a change is open", async () => {
    const f = await seed();
    await setPolicy(f);
    const [experiment] = await db.insert(governanceExperiments).values({
      companyId: f.companyId, agentId: f.worker.id, state: "running", hypothesis: "h", baselineRevisionId: f.baseline.id, adapterType: "codex_local",
      candidatePatch: { model: NEW_MODEL }, candidateHash: "x", primaryMetric: "success_rate", guardrails: {}, minSample: 10, maxDurationHours: 24,
      maxCostCents: 100, rollbackPlan: "r", candidateRevisionId: f.baseline.id, proposedByAgentId: f.manager.id,
    }).returning();
    const held = await submit(f, f.manager.id, await modelInput(f), 409);
    expect(held.details?.code ?? held.code).toBe("governance_agent_change_experiment");
    await db.delete(governanceExperiments).where(eq(governanceExperiments.id, experiment!.id));

    await submit(f, f.manager.id, await skillsInput(f));
    const experimentStart = await submit(f, f.manager.id, {
      action: "experiment_start", targetAgentId: f.worker.id, expectedBaselineRevisionId: f.baseline.id, hypothesis: "h",
      candidate: { model: NEW_MODEL }, primaryMetric: "success_rate", minSample: 10, maxDurationHours: 24, maxCostCents: 5000,
      rollbackPlan: "Roll back.", idempotencyKey: randomUUID(),
    }, 409);
    expect(experimentStart.details?.code ?? experimentStart.code).toBe("governance_experiment_agent_change_pending");
  });

  it("sets the complete skill set inside the catalog and records the best-effort adapter sync", async () => {
    const f = await seed();
    await setPolicy(f);
    const missing = await submit(f, f.manager.id, await skillsInput(f, { desiredSkills: [SKILL, "not-in-catalog"] }), 422);
    expect(missing.details?.code ?? missing.code).toBe("governance_agent_change_catalog");
    // A catalog key whose company skill was deleted after the policy was saved is refused.
    await db.delete(companySkills).where(and(eq(companySkills.companyId, f.companyId), eq(companySkills.key, SKILL_2)));
    const ghost = await submit(f, f.manager.id, await skillsInput(f, { desiredSkills: [SKILL_2] }), 422);
    expect(ghost.details?.code ?? ghost.code).toBe("governance_skills_missing");
    await db.insert(companySkills).values({ companyId: f.companyId, key: SKILL_2, slug: SKILL_2, name: "Release notes", markdown: "# Notes" });

    const submitted = await submit(f, f.manager.id, await skillsInput(f, { desiredSkills: [SKILL_2, SKILL] }));
    expect(submitted.params).toMatchObject({ desiredSkills: [SKILL_2, SKILL].sort(), previousSkills: null });
    const applied = await approveAndApply(f, submitted);
    expect(applied.result).toMatchObject({ desiredSkills: [SKILL_2, SKILL].sort(), preRevisionId: f.baseline.id });
    // Governance runs no adapter skill sync: the status is recorded as deferred, with no counts from a non-native config.
    expect(applied.result.adapterSync).toMatchObject({ status: "deferred", nativeSyncAvailable: true });
    expect(applied.result.adapterSync).not.toHaveProperty("entryCount");
    const worker = await agentRow(f.worker.id);
    expect((worker.adapterConfig as { paperclipSkillSync: { desiredSkills: string[] } }).paperclipSkillSync.desiredSkills)
      .toEqual([SKILL_2, SKILL].sort());
    expect(await latestRevision(f.worker.id)).toMatchObject({ source: `governance:request:${submitted.id}`, createdByUserId: f.owner });
    const [stored] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, submitted.id));
    expect((stored!.applyResult as { adapterSync?: unknown }).adapterSync).toEqual(applied.result.adapterSync);
    expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, "agent.skills_synced"))))
      .toHaveLength(0);

    // Native rollback to the pre-change revision restores the implicit (native default) skill selection.
    await agentService(db).rollbackConfigRevision(f.worker.id, applied.preRevisionId, { userId: f.owner });
    const restored = await agentRow(f.worker.id);
    expect(restored.adapterConfig).not.toHaveProperty("paperclipSkillSync");
    expect(restored.adapterConfig).toMatchObject({ model: BASE_MODEL, cwd: "/srv/work" });
  });

  it("refuses a change when a field drifted without a native revision, so rollback would revert it", async () => {
    const f = await seed();
    await setPolicy(f);
    // A native budget change records no config revision.
    await budgetService(db).upsertPolicy(f.companyId, { scopeType: "agent", scopeId: f.worker.id, amount: 1000, isActive: true,
      windowKind: "calendar_month_utc" }, f.owner);
    expect((await agentRow(f.worker.id)).budgetMonthlyCents).toBe(1000);
    expect((await latestRevision(f.worker.id)).id).toBe(f.baseline.id);
    const model = await submit(f, f.manager.id, await modelInput(f), 409);
    expect(model.details).toMatchObject({ code: "governance_agent_change_not_reversible", revisionId: f.baseline.id,
      driftedFields: ["budgetMonthlyCents"] });
    const skills = await submit(f, f.manager.id, await skillsInput(f), 409);
    expect(skills.details).toMatchObject({ code: "governance_agent_change_not_reversible", driftedFields: ["budgetMonthlyCents"] });

    // A runtime config change written without a revision is refused the same way.
    await db.update(agents).set({ runtimeConfig: { heartbeat: { enabled: false, intervalSec: 60 } } }).where(eq(agents.id, f.worker.id));
    const runtime = await submit(f, f.manager.id, await modelInput(f), 409);
    expect(runtime.details?.driftedFields).toEqual(["budgetMonthlyCents", "runtimeConfig"]);
    expect(await db.select().from(governanceRequests).where(eq(governanceRequests.companyId, f.companyId))).toHaveLength(0);

    // Once the configuration is saved natively with a revision, the baseline matches and rollback keeps the budget.
    await agentService(db).update(f.worker.id, { adapterConfig: { model: BASE_MODEL, cwd: "/srv/work2" } },
      { recordRevision: { createdByUserId: f.owner, createdByAgentId: null, source: "patch" } });
    const saved = await latestRevision(f.worker.id);
    const submitted = await submit(f, f.manager.id, await modelInput(f));
    const applied = await approveAndApply(f, submitted);
    expect(applied.preRevisionId).toBe(saved.id);
    await agentService(db).rollbackConfigRevision(f.worker.id, applied.preRevisionId, { userId: f.owner });
    expect(await agentRow(f.worker.id)).toMatchObject({ budgetMonthlyCents: 1000, adapterConfig: { model: BASE_MODEL, cwd: "/srv/work2" } });
  });

  it("refuses a change when the native revision stores part of the configuration redacted, so rollback would corrupt it", async () => {
    const f = await seed();
    await setPolicy(f);
    // A credential-shaped substring is redacted in place in the revision snapshot; both sanitized forms still match.
    const promptTemplate = "Call with Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789";
    await agentService(db).update(f.worker.id, { adapterConfig: { model: BASE_MODEL, cwd: "/srv/work", promptTemplate } },
      { recordRevision: { createdByUserId: f.owner, createdByAgentId: null, source: "patch" } });
    const saved = await latestRevision(f.worker.id);
    expect(JSON.stringify(saved.afterConfig)).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789");
    for (const input of [modelInput, skillsInput]) {
      const refused = await submit(f, f.manager.id, await input(f), 409);
      expect(refused.details).toMatchObject({ code: "governance_agent_change_not_reversible", revisionId: saved.id,
        lossyFields: ["adapterConfig"] });
    }
    expect(await db.select().from(governanceRequests).where(eq(governanceRequests.companyId, f.companyId))).toHaveLength(0);
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ promptTemplate });
  });

  it("re-checks retirement and experiment holds at apply time", async () => {
    const f = await seed();
    await setPolicy(f);
    const retiring = await submit(f, f.manager.id, await modelInput(f));
    await expectStatus(f.ownerApi.post(`/approvals/${retiring.approvalId}/approve`).send({}), 200);
    await db.insert(governanceAgentRetirements).values({ companyId: f.companyId, agentId: f.worker.id, appliedByUserId: f.owner, reason: "test" });
    const refused = await expectStatus(f.ownerApi.post(`${f.base}/requests/${retiring.id}/apply`), 409);
    expect(refused.details?.code).toBe("governance_agent_change_state");
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: BASE_MODEL });
    expect((await latestRevision(f.worker.id)).id).toBe(f.baseline.id);
    await db.delete(governanceAgentRetirements).where(eq(governanceAgentRetirements.agentId, f.worker.id));

    const held = await submit(f, f.manager.id, await skillsInput(f));
    await expectStatus(f.ownerApi.post(`/approvals/${held.approvalId}/approve`).send({}), 200);
    await db.insert(governanceExperiments).values({
      companyId: f.companyId, agentId: f.worker.id, state: "running", hypothesis: "h", baselineRevisionId: f.baseline.id, adapterType: "codex_local",
      candidatePatch: { model: NEW_MODEL }, candidateHash: "x", primaryMetric: "success_rate", guardrails: {}, minSample: 10, maxDurationHours: 24,
      maxCostCents: 100, rollbackPlan: "r", candidateRevisionId: f.baseline.id, proposedByAgentId: f.manager.id,
    });
    const heldRefusal = await expectStatus(f.ownerApi.post(`${f.base}/requests/${held.id}/apply`), 409);
    expect(heldRefusal.details?.code).toBe("governance_agent_change_experiment");
    expect((await agentRow(f.worker.id)).adapterConfig).not.toHaveProperty("paperclipSkillSync");
    expect((await latestRevision(f.worker.id)).id).toBe(f.baseline.id);
    const rows = await db.select().from(governanceRequests).where(eq(governanceRequests.companyId, f.companyId));
    expect(rows.every(row => row.appliedAt === null)).toBe(true);
  });

  it("refuses agents that are not lifecycle-ready or built in, and pinned, restricted or connector skills", async () => {
    const f = await seed();
    await setPolicy(f);
    const code = (body: { code?: string; details?: { code?: string } }) => body.details?.code ?? body.code;
    await db.update(agents).set({ lifecycleState: "verifying" }).where(eq(agents.id, f.worker.id));
    expect(code(await submit(f, f.manager.id, await modelInput(f), 409))).toBe("governance_agent_change_lifecycle");
    await db.update(agents).set({ lifecycleState: "ready", metadata: { paperclipBuiltInAgent: { key: "builtin", featureKeys: [] } } })
      .where(eq(agents.id, f.worker.id));
    expect(code(await submit(f, f.manager.id, await modelInput(f), 409))).toBe("governance_agent_change_protected");
    await db.update(agents).set({ metadata: null }).where(eq(agents.id, f.worker.id));

    const connectorKey = "paperclipai/paperclip/slack";
    await db.insert(companySkills).values({ companyId: f.companyId, key: connectorKey, slug: "slack", name: "Slack", markdown: "# Slack" });
    await setPolicy(f, { experiments: { ...catalog, allowedSkillKeys: [SKILL, SKILL_2, connectorKey] } });
    expect(code(await submit(f, f.manager.id, await skillsInput(f, { desiredSkills: [connectorKey] }), 422))).toBe("governance_skills_reserved");
    await db.update(companySkills).set({ accessSourceId: randomUUID() })
      .where(and(eq(companySkills.companyId, f.companyId), eq(companySkills.key, SKILL_2)));
    expect(code(await submit(f, f.manager.id, await skillsInput(f, { desiredSkills: [SKILL_2] }), 422))).toBe("governance_skills_restricted");
    await db.update(agents).set({ adapterConfig: { model: BASE_MODEL, cwd: "/srv/work",
      paperclipSkillSync: { desiredSkills: [{ key: SKILL, versionId: randomUUID() }] } } }).where(eq(agents.id, f.worker.id));
    expect(code(await submit(f, f.manager.id, await skillsInput(f, { desiredSkills: [SKILL] }), 422))).toBe("governance_skills_version_pins");
  });

  it("requires the session-reset acknowledgement for a Runner model change", async () => {
    const f = await seed();
    const runnerConfig = { provider: "acpx", acpxAgent: "claude", model: "claude-sonnet-5-5" };
    const [runner] = await db.insert(agents).values({ companyId: f.companyId, name: "Runner", status: "idle", adapterType: "paperclip_runner",
      runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0 } }, reportsTo: f.manager.id, adapterConfig: runnerConfig }).returning();
    await setPolicy(f, { experiments: { allowedModels: [{ adapterType: "paperclip_runner", model: "claude-opus-5-5" }], allowedSkillKeys: [] } });
    const input = async (overrides: Record<string, unknown> = {}) => ({
      action: "agent_set_model", targetAgentId: runner!.id, harness: agentRuntimeSettingsHarness("paperclip_runner", runnerConfig),
      model: "claude-opus-5-5", expectedModel: "claude-sonnet-5-5",
      expectedConfigurationRevision: agentConfigurationRevision(await agentRow(runner!.id)), reason: "Harder tasks.", idempotencyKey: randomUUID(),
      ...overrides,
    });
    const reset = await submit(f, f.manager.id, await input(), 422);
    expect(reset.details?.code).toBe("governance_model_session_reset");
    // Acknowledged, the next precondition applies: this runner has no native revision native rollback could restore.
    const noBaseline = await submit(f, f.manager.id, await input({ acknowledgeSessionReset: true }), 409);
    expect(noBaseline.details?.code).toBe("governance_agent_change_not_reversible");
  });

  it("is dormant when disabled or observing and refuses apply under the emergency stop", async () => {
    const f = await seed();
    await submit(f, f.manager.id, await modelInput(f), 403);
    await setPolicy(f, { mode: "observe" });
    await submit(f, f.manager.id, await modelInput(f), 403);
    const saved = await setPolicy(f);
    const submitted = await submit(f, f.manager.id, await modelInput(f));
    await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
    // Turn the emergency stop on in the stored policy without moving its revision, so only the emergency stop refuses apply.
    const setStop = async (emergencyStop: boolean) => {
      const [row] = await db.select().from(governancePolicyRevisions).where(and(eq(governancePolicyRevisions.companyId, f.companyId),
        eq(governancePolicyRevisions.revision, saved.revision)));
      await db.update(governancePolicyRevisions).set({ policy: { ...row!.policy, emergencyStop } })
        .where(and(eq(governancePolicyRevisions.companyId, f.companyId), eq(governancePolicyRevisions.revision, saved.revision)));
    };
    await setStop(true);
    expect((await getGovernancePolicy(db, f.companyId)).revision).toBe(saved.revision);
    const refused = await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 409);
    expect(refused.error).toBe("This action requires current approval by the applying company owner.");
    const [row] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, submitted.id));
    expect(row!.invalidatedAt).toBeNull();
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: BASE_MODEL });
    // With the stop off again and nothing else changed, the same request applies: the stop was the only refusal.
    await setStop(false);
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 200);
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: NEW_MODEL });
  });
  it("isolates companies", async () => {
    const a = await seed();
    const b = await seed();
    await setPolicy(a);
    await setPolicy(b);
    // A manager in company B cannot target company A's agent through its own company route.
    await submit(b, b.manager.id, await modelInput(a), 404);
    // Company B's owner cannot apply company A's request.
    const submitted = await submit(a, a.manager.id, await modelInput(a));
    await expectStatus(b.ownerApi.post(`${a.base}/requests/${submitted.id}/apply`), 403);
  });

});
