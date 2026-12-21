import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { asc, eq, sql } from "drizzle-orm";
import {
  activityLog, agents, approvals, companies, companyMemberships, companySkills, createDb, governanceExperiments, governancePolicyRevisions,
  governanceRequests, heartbeatRuns,
} from "@paperclipai/db";
import { governancePolicyPreviewSchema, governanceRequestSchema, type GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { heartbeatService } from "../services/heartbeat.js";
import { drainHeartbeatRunsToQuiescence } from "./helpers/drain-heartbeat-runs.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// In the native static gemini_local model list.
const MODEL = "gemini-2.5-pro";
const SKILL = "review-checklist";

describe("governance policy dry-run preview", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-policy-preview-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    const member = `member-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Preview fixture", issuePrefix: `P${companyId.slice(0, 7).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: owner, membershipRole: "owner" },
      { companyId, principalType: "user", principalId: member, membershipRole: "member" },
    ]);
    await db.insert(companySkills).values({ companyId, key: SKILL, slug: SKILL, name: "Review checklist", markdown: "# Review" });
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [director] = await db.insert(agents).values({ companyId, name: "Director", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
    const [manager] = await db.insert(agents).values({ companyId, name: "Manager", status: "idle", adapterType: "process", runtimeConfig: off,
      reportsTo: director!.id }).returning();
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db), approvalRoutes(db), errorHandler);
      return request(app);
    };
    const agentApi = async (agentId: string) => {
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running" }).returning();
      return api({ type: "agent", agentId, runId: run!.id, companyId, source: "agent_jwt" } as Request["actor"]);
    };
    return {
      companyId, owner, member, director: director!, manager: manager!, api, agentApi,
      base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const catalog = { allowedModels: [{ adapterType: "gemini_local", model: MODEL }], allowedSkillKeys: [SKILL] };
  const hire: NonNullable<GovernancePolicy["hire"]> = { maxActiveGovernedWorkers: 5, maxMonthlyBudgetCents: 5000,
    allowedAdapterTypes: ["gemini_local"], allowedRoles: ["engineer"], maxHiresPerDay: 10 };
  const basePolicy = (overrides: Partial<GovernancePolicy> = {}) =>
    ({ schemaVersion: 1, mode: "approval", emergencyStop: false, experiments: catalog, hire, ...overrides }) as GovernancePolicy;

  async function setPolicy(f: Fixture, policy: Partial<GovernancePolicy> = {}) {
    const { revision } = await getGovernancePolicy(db, f.companyId);
    return saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision, policy: basePolicy(policy) });
  }

  async function expectStatus(pending: request.Test, status: number) {
    const response = await pending;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }

  function hireInput(f: Fixture, name: string) {
    return {
      action: "worker_hire", name, role: "engineer", title: "Reviewer", capabilities: "Reviews pull requests.",
      adapterType: "gemini_local", model: MODEL, desiredSkills: [SKILL], reportsTo: f.manager.id, budgetMonthlyCents: 2500,
      reason: "The review backlog needs a dedicated worker.", idempotencyKey: randomUUID(),
    };
  }

  async function submitHire(f: Fixture, name: string) {
    return governanceRequestSchema.parse(await expectStatus((await f.agentApi(f.manager.id)).post(`${f.base}/agent-requests`)
      .send(hireInput(f, name)), 200));
  }

  /** Everything a save (or an audited denial) would write, so a preview can be shown to write nothing. */
  async function snapshot(companyId: string) {
    const count = async (table: typeof activityLog | typeof governancePolicyRevisions | typeof governanceRequests | typeof approvals | typeof agents) =>
      Number((await db.select({ n: sql<number>`count(*)` }).from(table).where(eq(table.companyId, companyId)))[0]!.n);
    return {
      activity: await count(activityLog), revisions: await count(governancePolicyRevisions), requests: await count(governanceRequests),
      approvals: await count(approvals), agents: await count(agents),
      requestRows: await db.select({ id: governanceRequests.id, invalidatedAt: governanceRequests.invalidatedAt, applyResult: governanceRequests.applyResult })
        .from(governanceRequests).where(eq(governanceRequests.companyId, companyId)).orderBy(asc(governanceRequests.id)),
      approvalRows: await db.select({ id: approvals.id, status: approvals.status }).from(approvals)
        .where(eq(approvals.companyId, companyId)).orderBy(asc(approvals.id)),
      agentRows: await db.select({ id: agents.id, status: agents.status }).from(agents).where(eq(agents.companyId, companyId)).orderBy(asc(agents.id)),
      experimentRows: await db.select({ id: governanceExperiments.id, state: governanceExperiments.state }).from(governanceExperiments)
        .where(eq(governanceExperiments.companyId, companyId)).orderBy(asc(governanceExperiments.id)),
    };
  }

  async function preview(f: Fixture, policy: unknown, expectedRevision?: number) {
    const revision = expectedRevision ?? (await getGovernancePolicy(db, f.companyId)).revision;
    return governancePolicyPreviewSchema.parse(await expectStatus(
      f.ownerApi.post(`${f.base}/policy/preview`).send({ expectedRevision: revision, policy }), 200));
  }

  async function experiment(f: Fixture, state: "running" | "evaluating", extra: Partial<typeof governanceExperiments.$inferInsert> = {}) {
    const [agent] = await db.insert(agents).values({ companyId: f.companyId, name: `Subject ${state}`, status: "idle", adapterType: "gemini_local",
      adapterConfig: { model: MODEL } }).returning();
    const [row] = await db.insert(governanceExperiments).values({
      companyId: f.companyId, agentId: agent!.id, state, hypothesis: "Faster reviews", adapterType: "gemini_local",
      candidatePatch: { model: MODEL }, candidateHash: randomUUID(), primaryMetric: "success_rate", minSample: 5, maxDurationHours: 24,
      maxCostCents: 100, rollbackPlan: "Restore the baseline model.", proposedByAgentId: f.manager.id, ...extra,
    }).returning();
    return row!;
  }

  it("names exactly the requests, hires and experiments the save then affects, and writes nothing", async () => {
    const f = await seed();
    await setPolicy(f);
    // An applied governed hire still pending native approval (withdrawn by a save) and an open hire proposal (closed by a save).
    const applied = await submitHire(f, "Applied Worker");
    await expectStatus(f.ownerApi.post(`/approvals/${applied.approvalId}/approve`).send({}), 200);
    const appliedBody = await expectStatus(f.ownerApi.post(`${f.base}/requests/${applied.id}/apply`), 200);
    const pendingAgentId = appliedBody.result.agentId as string;
    const open = await submitHire(f, "Open Worker");
    const running = await experiment(f, "running");
    const deciding = await experiment(f, "evaluating", { evaluation: { recommendation: "keep" } });

    // Candidate: drop the model from the catalog, protect the director, enter Policy autonomy with automatic routine pauses.
    const candidate = basePolicy({ mode: "policy_autonomy", experiments: { allowedModels: [], allowedSkillKeys: [SKILL] },
      protectedAgentIds: [f.director.id], autoApply: { kinds: ["routine_pause"], dailyLimit: 2 } });
    // The approved hire wakes its new agent in the background; let that settle so only the preview can change the snapshot.
    await drainHeartbeatRunsToQuiescence(db, heartbeatService(db));
    const before = await snapshot(f.companyId);
    const result = await preview(f, candidate);
    const again = await preview(f, candidate);
    expect(again).toEqual(result);
    expect(await snapshot(f.companyId)).toEqual(before);

    expect(result).toMatchObject({ valid: true, issues: [], currentRevision: 1, nextRevision: 2,
      mode: { before: "approval", after: "policy_autonomy", effects: ["objectives_notified"] },
      autoApply: { kindsAdded: ["routine_pause"], kindsRemoved: [], effectiveBefore: [], effectiveAfter: ["routine_pause"], dailyLimitAfter: 2 },
      catalog: { modelsRemoved: [{ adapterType: "gemini_local", model: MODEL }], modelsAdded: [], skillsAdded: [], skillsRemoved: [] },
      protectedAgents: { added: [{ id: f.director.id, name: "Director" }], removed: [] },
      staleHires: [{ requestId: applied.id, agentId: pendingAgentId, agentName: "Applied Worker", policyRevision: 1 }],
    });
    expect(result.changes.map(change => change.path)).toEqual(["autoApply", "experiments.allowedModels", "mode", "protectedAgentIds"]);
    expect(result.invalidatedRequests).toEqual([expect.objectContaining({ id: open.id, action: "worker_hire", origin: "agent",
      reason: "policy_changed", catalogConflict: true, approvalId: open.approvalId })]);
    expect(result.experiments).toEqual([
      { experimentId: running.id, agentId: running.agentId, state: "running", effect: "catalog_only", catalogConflict: true },
      { experimentId: deciding.id, agentId: deciding.agentId, state: "evaluating", effect: "decision_refiled", catalogConflict: true },
    ].sort((a, b) => a.experimentId.localeCompare(b.experimentId)));

    // The same candidate saved: the closed set and the withdrawn hires equal the preview.
    const startedAt = new Date();
    await expectStatus(f.ownerApi.patch(f.base).send({ expectedRevision: 1, policy: candidate }), 200);
    const closed = await db.select({ id: governanceRequests.id, applyResult: governanceRequests.applyResult }).from(governanceRequests)
      .where(eq(governanceRequests.companyId, f.companyId));
    const closedNow = (await db.select().from(governanceRequests).where(eq(governanceRequests.companyId, f.companyId)))
      .filter(row => row.invalidatedAt && row.invalidatedAt >= startedAt).map(row => row.id).sort();
    expect(closedNow).toEqual(result.invalidatedRequests.map(row => row.id).sort());
    const withdrawn = closed.filter(row => (row.applyResult as Record<string, unknown> | null)?.withdrawn).map(row => row.id);
    expect(withdrawn).toEqual(result.staleHires.map(row => row.requestId));
    expect((await db.select().from(agents).where(eq(agents.id, pendingAgentId)))[0]!.status).not.toBe("pending_approval");

    // After the save nothing is left to close or withdraw.
    const settled = await preview(f, candidate);
    expect(settled).toMatchObject({ valid: true, changes: [], invalidatedRequests: [], staleHires: [], mode: { effects: [] } });
  });

  it("reports the emergency stop and Disabled effects without writing", async () => {
    const f = await seed();
    await setPolicy(f, { mode: "policy_autonomy", autoApply: { kinds: ["routine_pause"] } });
    const running = await experiment(f, "running");
    const before = await snapshot(f.companyId);
    const stop = await preview(f, basePolicy({ mode: "policy_autonomy", emergencyStop: true, autoApply: { kinds: ["routine_pause"] } }));
    expect(stop).toMatchObject({ valid: true, mode: { emergencyStopBefore: false, emergencyStopAfter: true,
      effects: ["emergency_stop_engaged", "objectives_notified"] },
      autoApply: { kindsAdded: [], kindsRemoved: [], effectiveBefore: ["routine_pause"], effectiveAfter: [] } });
    expect(stop.experiments).toEqual([{ experimentId: running.id, agentId: running.agentId, state: "running", effect: "evaluation_paused",
      catalogConflict: false }]);
    const disabled = await preview(f, { schemaVersion: 1, mode: "disabled", emergencyStop: false });
    expect(disabled).toMatchObject({ valid: true, mode: { after: "disabled", effects: ["governance_disabled", "objectives_notified"] },
      autoApply: { kindsRemoved: ["routine_pause"], effectiveAfter: [] }, hire: { disabledReasonBefore: null, disabledReasonAfter: "hire_caps" },
      catalog: { modelsRemoved: [{ adapterType: "gemini_local", model: MODEL }], skillsRemoved: [SKILL] } });
    expect(await snapshot(f.companyId)).toEqual(before);
  });

  it("marks a pending rollback eligible for automatic apply only when Policy autonomy pre-authorizes experiment_rollback", async () => {
    const f = await seed();
    await setPolicy(f);
    const rollback = await experiment(f, "evaluating", { evaluation: { recommendation: "rollback" }, candidateRevisionId: randomUUID() });
    const keep = await experiment(f, "evaluating", { evaluation: { recommendation: "keep" } });
    const before = await snapshot(f.companyId);
    const effects = (result: Awaited<ReturnType<typeof preview>>) =>
      Object.fromEntries(result.experiments.map(row => [row.experimentId, row.effect]));

    const autonomy = await preview(f, basePolicy({ mode: "policy_autonomy", autoApply: { kinds: ["experiment_rollback"] } }));
    expect(autonomy.valid).toBe(true);
    // The keep decision always awaits the owner; only the pre-authorized rollback may be applied automatically.
    expect(effects(autonomy)).toEqual({ [rollback.id]: "rollback_auto_apply_eligible", [keep.id]: "decision_refiled" });
    // Policy autonomy without experiment_rollback pre-authorized, and Approval: both decisions await the owner.
    const routineOnly = await preview(f, basePolicy({ mode: "policy_autonomy", autoApply: { kinds: ["routine_pause"] } }));
    expect(effects(routineOnly)).toEqual({ [rollback.id]: "decision_refiled", [keep.id]: "decision_refiled" });
    const approval = await preview(f, basePolicy({ mode: "approval" }));
    expect(effects(approval)).toEqual({ [rollback.id]: "decision_refiled", [keep.id]: "decision_refiled" });
    // The emergency stop suspends automatic apply and filing.
    const stop = await preview(f, basePolicy({ mode: "policy_autonomy", emergencyStop: true, autoApply: { kinds: ["experiment_rollback"] } }));
    expect(effects(stop)).toEqual({ [rollback.id]: "decision_paused", [keep.id]: "decision_paused" });
    expect(await snapshot(f.companyId)).toEqual(before);
  });

  it("returns the save's validation issues instead of writing or auditing", async () => {
    const f = await seed();
    await setPolicy(f);
    const before = await snapshot(f.companyId);

    const schema = await preview(f, { schemaVersion: 1, mode: "approval", emergencyStop: false, autoApply: { kinds: ["routine_pause"] }, extra: 1 });
    expect(schema.valid).toBe(false);
    expect(schema.policy).toBeNull();
    expect(schema.issues.every(issue => issue.code === "schema")).toBe(true);
    expect(schema.issues.map(issue => issue.path)).toEqual(expect.arrayContaining(["autoApply"]));
    expect(schema).toMatchObject({ changes: [], invalidatedRequests: [], staleHires: [], experiments: [], mode: { after: null } });

    const stale = await preview(f, basePolicy({ mode: "observe" }), 0);
    expect(stale).toMatchObject({ valid: false, issues: [{ code: "stale_revision", path: "expectedRevision", details: { currentRevision: 1 } }],
      invalidatedRequests: [] });
    // The field diff is still shown for a well-formed candidate.
    expect(stale.changes).toEqual([{ path: "mode", before: "approval", after: "observe" }]);

    const unknownAgent = randomUUID();
    const refs = await preview(f, basePolicy({ protectedAgentIds: [unknownAgent],
      experiments: { allowedModels: catalog.allowedModels, allowedSkillKeys: [SKILL, "missing-skill"] } }));
    expect(refs.valid).toBe(false);
    expect(refs.issues).toEqual([
      { code: "unknown_protected_agents", path: "protectedAgentIds", message: "Protected agents must belong to this company.",
        details: { unknownAgentIds: [unknownAgent] } },
      { code: "unknown_skill_keys", path: "experiments.allowedSkillKeys", message: "Experiment skills must be company skills.",
        details: { unknownSkillKeys: ["missing-skill"] } },
    ]);
    expect(await snapshot(f.companyId)).toEqual(before);

    // The save refuses the first of the same issues.
    const refused = await expectStatus(f.ownerApi.patch(f.base).send({ expectedRevision: 1, policy: basePolicy({ protectedAgentIds: [unknownAgent] }) }), 422);
    expect(refused.error ?? refused.message).toContain("Protected agents must belong to this company.");
    // A malformed envelope is a 400.
    await expectStatus(f.ownerApi.post(`${f.base}/policy/preview`).send({ policy: {} }), 400);
  });

  it("is owner-only, refuses agents and other companies, and audits no refusal", async () => {
    const f = await seed();
    const other = await seed();
    await setPolicy(f);
    const before = await snapshot(f.companyId);
    const body = { expectedRevision: 1, policy: basePolicy({ mode: "observe" }) };
    const path = `${f.base}/policy/preview`;
    await expectStatus(f.api({ type: "board", userId: f.member, source: "session", companyIds: [f.companyId] } as Request["actor"])
      .post(path).send(body), 403);
    await expectStatus((await f.agentApi(f.manager.id)).post(path).send(body), 403);
    await expectStatus(f.api({ type: "board", userId: f.owner, source: "board_key", companyIds: [f.companyId] } as Request["actor"])
      .post(path).send(body), 403);
    await expectStatus(other.api({ type: "board", userId: other.owner, source: "session", companyIds: [other.companyId] } as Request["actor"])
      .post(path).send(body), 403);
    await expectStatus(other.ownerApi.post(path).send(body), 403);
    await expectStatus((await other.agentApi(other.manager.id)).post(path).send(body), 403);
    expect(await snapshot(f.companyId)).toEqual(before);
    // The other company's preview sees only its own state.
    const own = await preview(other, basePolicy());
    expect(own).toMatchObject({ currentRevision: 0, invalidatedRequests: [], staleHires: [], experiments: [] });
  });
});
