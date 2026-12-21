/**
 * Automatic apply of the request kinds the owner pre-authorizes in Policy autonomy (autoApply.kinds): the agent's
 * submit applies at once as the owner who saved the policy, with no approval card. Covers a model change, a soft
 * retirement, an experiment start, a governed hire (whose native hire approval is approved too) and the fallback to
 * an approval card when the apply itself is refused. Per-kind rules live in the per-phase suites.
 */
import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, desc, eq } from "drizzle-orm";
import {
  activityLog, agentConfigRevisions, agents, approvals, companies, companyMemberships, createDb, governanceAgentRetirements, governanceExperiments,
  governanceRequests, heartbeatRuns, instanceUserRoles,
} from "@paperclipai/db";
import type { GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { conflict } from "../errors.js";
import { agentConfigurationRevision } from "../lib/agent-configuration-revision.js";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { agentSetModelHandler } from "../services/governance/agent-change-kinds.js";
import { agentService } from "../services/agents.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const HOUR = 60 * 60_000;
const BASE = "gpt-5.6-terra";
const CANDIDATE = "gpt-6-sol";
const HIRE_MODEL = "gemini-2.5-pro";
const TIMER_OFF = { heartbeat: { enabled: false, intervalSec: 0 } };

describe("governance automatic apply", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-automatic-apply-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  const catalog = { allowedModels: [{ adapterType: "codex_local", model: CANDIDATE }, { adapterType: "gemini_local", model: HIRE_MODEL }],
    allowedSkillKeys: [] };
  const hire: NonNullable<GovernancePolicy["hire"]> = { maxActiveGovernedWorkers: 2, maxMonthlyBudgetCents: 5000,
    allowedAdapterTypes: ["gemini_local"], allowedRoles: ["engineer"], maxHiresPerDay: 5 };

  /** A company in Policy autonomy with a manager (the proposer) and a codex_local worker reporting to it. */
  async function seed(kinds: NonNullable<GovernancePolicy["autoApply"]>["kinds"], extra: Partial<GovernancePolicy> = {}) {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Automatic apply", issuePrefix: `A${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    // As on a local deployment, the owner is an instance admin: automatic apply acts with the owner's own standing.
    await db.insert(instanceUserRoles).values({ userId: owner, role: "instance_admin" });
    const [manager] = await db.insert(agents).values({ companyId, name: "Manager", status: "idle", adapterType: "process",
      runtimeConfig: TIMER_OFF }).returning();
    const [worker] = await db.insert(agents).values({ companyId, name: "Worker", role: "general", status: "idle",
      adapterType: "codex_local", runtimeConfig: TIMER_OFF, reportsTo: manager!.id, adapterConfig: { model: "gpt-5.6-luna", cwd: "/srv/work" } }).returning();
    // The live configuration is recorded by a native revision, as a native save does.
    await agentService(db).update(worker!.id, { adapterConfig: { model: BASE, cwd: "/srv/work" } },
      { recordRevision: { createdByUserId: owner, createdByAgentId: null, source: "patch" } });
    const [baseline] = await db.select().from(agentConfigRevisions).where(eq(agentConfigRevisions.agentId, worker!.id))
      .orderBy(desc(agentConfigRevisions.createdAt)).limit(1);
    const { revision } = await getGovernancePolicy(db, companyId);
    await saveGovernancePolicy(db, { companyId, userId: owner, expectedRevision: revision, policy: { schemaVersion: 1,
      mode: "policy_autonomy", emergencyStop: false, experiments: catalog, hire, autoApply: { kinds, dailyLimit: 20 }, ...extra } as GovernancePolicy });
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: manager!.id, status: "running" }).returning();
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      req.actor = { type: "agent", agentId: manager!.id, runId: run!.id, companyId, source: "agent_jwt" } as Request["actor"];
      next();
    });
    app.use(governanceRoutes(db), approvalRoutes(db), errorHandler);
    const submit = async (body: Record<string, unknown>, status = 200) => {
      const response = await request(app).post(`/companies/${companyId}/governance/agent-requests`)
        .send({ ...body, idempotencyKey: randomUUID() });
      expect(response.status, JSON.stringify(response.body)).toBe(status);
      return response.body;
    };
    return { companyId, owner, manager: manager!, worker: worker!, baseline: baseline!, submit };
  }

  const agentRow = async (id: string) => (await db.select().from(agents).where(eq(agents.id, id)))[0]!;
  const companyApprovals = (companyId: string) => db.select().from(approvals).where(eq(approvals.companyId, companyId));
  const audit = (companyId: string, action: string) => db.select().from(activityLog)
    .where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, action)));
  const modelChange = async (f: Awaited<ReturnType<typeof seed>>) => ({
    action: "agent_set_model", targetAgentId: f.worker.id, harness: "codex_local", model: CANDIDATE, expectedModel: BASE,
    expectedConfigurationRevision: agentConfigurationRevision(await agentRow(f.worker.id)), reason: "Try the newer model.",
  });

  it("applies a model change and a soft retirement at once, with no approval card", async () => {
    const f = await seed(["agent_set_model", "agent_soft_retire"]);
    const changed = await f.submit(await modelChange(f));
    expect(changed).toMatchObject({ state: "succeeded", approvalId: null, appliedBy: { type: "system" } });
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: CANDIDATE });
    const [applied] = await audit(f.companyId, "governance.request_auto_applied");
    expect(applied!.details).toMatchObject({ accountableUserId: f.owner, requestedByAgentId: f.manager.id });

    const retired = await f.submit({ action: "agent_soft_retire", targetAgentId: f.worker.id,
      expectedLifecycleVersion: (await agentRow(f.worker.id)).lifecycleVersion, reason: "Role no longer needed." });
    expect(retired).toMatchObject({ state: "succeeded", approvalId: null });
    const retirements = await db.select().from(governanceAgentRetirements).where(eq(governanceAgentRetirements.agentId, f.worker.id));
    expect(retirements).toHaveLength(1);
    // The worker has no open work, so the retirement completes at once.
    expect(retirements[0]).toMatchObject({ state: "retired", requestId: retired.id, appliedByUserId: f.owner });
    expect(await companyApprovals(f.companyId)).toEqual([]);
  });

  it("starts an experiment at once: the candidate is live and the experiment is running", async () => {
    const f = await seed(["experiment_start"]);
    const started = await f.submit({ action: "experiment_start", targetAgentId: f.worker.id, expectedBaselineRevisionId: f.baseline.id,
      hypothesis: "The newer model keeps quality.", candidate: { model: CANDIDATE }, primaryMetric: "success_rate", minSample: 10,
      maxDurationHours: 24, maxCostCents: 5000, rollbackPlan: "Restore the previous model through experiment_rollback." });
    expect(started).toMatchObject({ state: "succeeded", approvalId: null });
    const [experiment] = await db.select().from(governanceExperiments).where(eq(governanceExperiments.companyId, f.companyId));
    expect(experiment).toMatchObject({ state: "running", baselineValues: { model: BASE } });
    expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: CANDIDATE });
    expect(await companyApprovals(f.companyId)).toEqual([]);
  });

  it("hires a worker at once: the native hire approval is approved for the owner and the worker is active", async () => {
    const f = await seed(["worker_hire"]);
    const hired = await f.submit({ action: "worker_hire", name: "Review Worker", role: "engineer", title: "Reviewer",
      capabilities: "Reviews pull requests.", adapterType: "gemini_local", model: HIRE_MODEL, desiredSkills: [],
      reportsTo: f.manager.id, budgetMonthlyCents: 2500, reason: "The review backlog needs a dedicated worker." });
    expect(hired).toMatchObject({ state: "succeeded", approvalId: null });
    const created = await agentRow(hired.result.agentId);
    expect(created).toMatchObject({ adapterType: "gemini_local", reportsTo: f.manager.id, budgetMonthlyCents: 2500 });
    expect(created.status).not.toBe("pending_approval");
    // The only card is the native hire approval, already approved in the owner's name.
    const cards = await companyApprovals(f.companyId);
    expect(cards).toHaveLength(1);
    expect(cards[0]).toMatchObject({ type: "hire_agent", status: "approved", decidedByUserId: f.owner });
    expect(await audit(f.companyId, "governance.hire_auto_approval_failed")).toEqual([]);
  });

  it("uses the owner's proposal limits: requests per agent per day and hours to expiry", async () => {
    const f = await seed(["agent_soft_retire"], { proposals: { dailyLimitPerAgent: 1, expiryHours: 2 } });
    const before = Date.now();
    const first = await f.submit(await modelChange(f));
    expect(first.state).toBe("awaiting_approval");
    const [row] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, first.id));
    const waitsMs = row!.expiresAt.getTime() - before;
    expect(waitsMs).toBeGreaterThan(2 * HOUR - 60_000);
    expect(waitsMs).toBeLessThan(2 * HOUR + 60_000);
    const refused = await f.submit({ action: "agent_soft_retire", targetAgentId: f.worker.id,
      expectedLifecycleVersion: (await agentRow(f.worker.id)).lifecycleVersion, reason: "Role no longer needed." }, 403);
    expect(refused.details).toMatchObject({ code: "governance_daily_proposal_limit" });
  });

  it("falls back to an approval card when the automatic apply is refused, and changes nothing", async () => {
    const f = await seed(["agent_set_model"]);
    const apply = vi.spyOn(agentSetModelHandler, "apply")
      .mockRejectedValueOnce(conflict("Refused at apply.", { code: "governance_test_refusal" }));
    try {
      const submitted = await f.submit(await modelChange(f));
      expect(submitted).toMatchObject({ state: "awaiting_approval", approvalId: expect.any(String) });
      expect((await agentRow(f.worker.id)).adapterConfig).toMatchObject({ model: BASE });
      const rows = await db.select().from(governanceRequests).where(eq(governanceRequests.companyId, f.companyId));
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ id: submitted.id, appliedAt: null });
      const details = (await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId)))
        .map(row => row.details as { automaticApplyRefused?: unknown } | null);
      expect(details.some(detail => (detail?.automaticApplyRefused as { code?: string } | undefined)?.code === "governance_test_refusal")).toBe(true);
    } finally {
      apply.mockRestore();
    }
  });
});
