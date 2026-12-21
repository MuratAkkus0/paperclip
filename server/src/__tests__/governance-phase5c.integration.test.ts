import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { eq } from "drizzle-orm";
import {
  activityLog, agentConfigRevisions, agents, approvals, companies, companyMemberships, companySkills, costEvents, createDb,
  governanceRequests, heartbeatRuns, issues, routineRevisions, routineRuns, routines, routineTriggers,
} from "@paperclipai/db";
import { writePaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import {
  governanceHistorySchema, governanceRecommendationsSchema, governanceRequestSchema, type GovernanceHistory, type GovernanceHistoryEntry,
  type GovernancePolicy,
} from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { agentConfigurationRevision } from "../lib/agent-configuration-revision.js";
import { agentService } from "../services/agents.js";
import { RUN_ATTRIBUTION_CONTEXT_KEY } from "../services/governance/run-attribution.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { issueApprovalService } from "../services/issue-approvals.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

describe("governance phase 5C: organizational history, before/after measurement and recommendations", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-phase5c-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  const now = Date.now();
  const ago = (ms: number) => new Date(now - ms);
  const off = { heartbeat: { enabled: false, intervalSec: 0 } };

  async function seedCompany(name: string) {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name, issuePrefix: `H${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const [proposer] = await db.insert(agents).values({ companyId, name: "Proposer", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db), approvalRoutes(db), errorHandler);
      return request(app);
    };
    const [proposerRun] = await db.insert(heartbeatRuns).values({ companyId, agentId: proposer!.id, status: "running" }).returning();
    return {
      companyId, owner, proposer: proposer!, api, base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
      agentApi: api({ type: "agent", agentId: proposer!.id, runId: proposerRun!.id, companyId, source: "agent_jwt" } as Request["actor"]),
    };
  }
  type Fixture = Awaited<ReturnType<typeof seedCompany>>;

  async function setPolicy(f: Fixture, policy: Partial<GovernancePolicy> = {}) {
    const { revision } = await getGovernancePolicy(db, f.companyId);
    return saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "observe", emergencyStop: false, ...policy } as GovernancePolicy });
  }

  async function expectStatus(pending: request.Test, status: number) {
    const response = await pending;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }

  async function agent(f: Fixture, name: string, values: Partial<typeof agents.$inferInsert> = {}) {
    return (await db.insert(agents).values({ companyId: f.companyId, name, status: "idle", adapterType: "process", runtimeConfig: off,
      ...values }).returning())[0]!;
  }

  async function revision(f: Fixture, agentId: string, at: Date, model: string) {
    return (await db.insert(agentConfigRevisions).values({
      companyId: f.companyId, agentId, createdByUserId: f.owner, changedKeys: ["adapterConfig"], source: "patch",
      beforeConfig: {}, afterConfig: { adapterConfig: { model }, runtimeConfig: {} }, createdAt: at,
    }).returning())[0]!;
  }

  /**
   * count runs at `at` (spaced by a minute): `failed` of them failed; each run gets one cost event unless cost is null.
   * `stampRevisionId` writes the Phase 4A attribution stamp (as session preparation does) naming that revision.
   */
  async function runs(f: Fixture, agentId: string, at: Date, count: number, failed: number,
    cost: { model: string; cents: number; status?: "reported" | "unpriced" } | null, stampRevisionId?: string) {
    for (let i = 0; i < count; i += 1) {
      const startedAt = new Date(at.getTime() + i * 60_000);
      const id = randomUUID();
      const [run] = await db.insert(heartbeatRuns).values({ id, companyId: f.companyId, agentId, status: i < failed ? "failed" : "succeeded",
        startedAt, createdAt: startedAt, finishedAt: new Date(startedAt.getTime() + 30_000),
        contextSnapshot: stampRevisionId ? { [RUN_ATTRIBUTION_CONTEXT_KEY]: { v: 1, runId: id, agentConfigRevisionId: stampRevisionId,
          configuredModel: null, instructionsContentHash: null } } : undefined }).returning();
      if (cost) await db.insert(costEvents).values({
        companyId: f.companyId, agentId, heartbeatRunId: run!.id, provider: "anthropic", biller: "anthropic", billingType: "metered_api",
        costStatus: cost.status ?? "reported", model: cost.model, inputTokens: 100, cachedInputTokens: 0, outputTokens: 50,
        costCents: cost.status === "unpriced" ? 0 : cost.cents, occurredAt: startedAt,
      });
    }
  }

  async function governed(f: Fixture, values: Partial<typeof governanceRequests.$inferInsert> & { action: typeof governanceRequests.$inferInsert["action"] }) {
    const createdAt = values.createdAt ?? new Date((values.appliedAt ?? values.invalidatedAt ?? new Date()).getTime() - HOUR);
    return (await db.insert(governanceRequests).values({
      companyId: f.companyId, agentId: f.proposer.id, actionHash: randomUUID(), idempotencyKey: randomUUID(), policyRevision: 1,
      expiresAt: new Date(createdAt.getTime() + DAY), targetType: "agent", params: {}, paramsHash: randomUUID(), createdAt, ...values,
    }).returning())[0]!;
  }

  async function history(f: Fixture, query: string, status = 200): Promise<GovernanceHistory> {
    const body = await expectStatus(f.ownerApi.get(`${f.base}/history${query}`), status);
    return status === 200 ? governanceHistorySchema.parse(body) : body;
  }

  const requestEntry = (h: GovernanceHistory, id: string) => {
    const entry = h.entries.find((item): item is Extract<GovernanceHistoryEntry, { type: "request" }> =>
      item.type === "request" && item.request.id === id);
    expect(entry, `request ${id} in history`).toBeDefined();
    return entry!.request;
  };

  it("lists applied and invalidated changes with revisions, related activity, sanitized params and window bounds", async () => {
    const f = await seedCompany("Phase 5C history");
    // Disabled governance: refused like the other owner reads.
    await history(f, "", 403);
    await setPolicy(f);
    const worker = await agent(f, "Worker", { adapterConfig: { model: "model-b" } });
    const pre = await revision(f, worker.id, ago(30 * DAY), "model-a");
    const post = await revision(f, worker.id, ago(5 * DAY), "model-b");
    const applied = await governed(f, { action: "agent_set_model", targetId: worker.id, appliedAt: ago(5 * DAY), appliedByType: "user",
      appliedById: f.owner, params: { targetAgentId: worker.id, model: "model-b", reason: "Faster reviews", apiToken: "sk-should-not-leak" },
      applyResult: { agentId: worker.id, previousModel: "model-a", model: "model-b", preRevisionId: pre.id, postRevisionId: post.id,
        openIssues: { total: 1, byStatus: { todo: { count: 1, issueIds: [randomUUID()] } } } } });
    const invalidated = await governed(f, { action: "agent_set_skills", targetId: worker.id, invalidatedAt: ago(3 * DAY),
      createdAt: ago(3 * DAY + 2 * HOUR), applyResult: { invalidated: "expired" }, params: { desiredSkills: ["a"] } });
    // Outside the period: older than the 14 days asked for.
    const old = await governed(f, { action: "routine_pause", targetType: "routine", targetId: randomUUID(), appliedAt: ago(20 * DAY),
      appliedByType: "user", appliedById: f.owner });
    await db.insert(activityLog).values([
      { companyId: f.companyId, actorType: "user", actorId: f.owner, action: "agent.updated", entityType: "agent", entityId: worker.id,
        details: { source: "governance", governanceRequestId: applied.id, model: "model-b" }, createdAt: ago(5 * DAY) },
      { companyId: f.companyId, actorType: "user", actorId: f.owner, action: "governance.request_applied", entityType: "agent",
        entityId: worker.id, details: { requestId: applied.id }, createdAt: ago(5 * DAY - 1000) },
      // Not a history action: never listed.
      { companyId: f.companyId, actorType: "user", actorId: f.owner, action: "issue.created", entityType: "company", entityId: f.companyId,
        details: {}, createdAt: ago(4 * DAY) },
    ]);

    const h = await history(f, `?from=${ago(14 * DAY).toISOString()}&to=${new Date(now).toISOString()}`);
    const appliedEntry = requestEntry(h, applied.id);
    expect(appliedEntry).toMatchObject({ action: "agent_set_model", outcome: "applied", state: "applied", preRevisionId: pre.id,
      postRevisionId: post.id, appliedBy: { type: "user", id: f.owner }, proposedByAgentId: f.proposer.id, redacted: false });
    expect(appliedEntry.params).toMatchObject({ targetAgentId: worker.id, model: "model-b", reason: "Faster reviews" });
    expect(JSON.stringify(appliedEntry.params)).not.toContain("sk-should-not-leak");
    // Task lists in impact plans are reduced to counts.
    expect(JSON.stringify(appliedEntry.result)).not.toContain("issueIds");
    expect(appliedEntry.relatedActivity.map(row => row.action).sort()).toEqual(["agent.updated", "governance.request_applied"]);
    expect(appliedEntry.measurement).not.toBeNull();
    expect(requestEntry(h, invalidated.id)).toMatchObject({ outcome: "invalidated", state: "expired", result: null, measurement: null });
    expect(h.entries.some(item => item.type === "request" && item.request.id === old.id)).toBe(false);
    const actions = h.entries.filter(item => item.type === "activity").map(item => item.type === "activity" ? item.activity.action : "");
    expect(actions).toContain("agent.updated");
    expect(actions).not.toContain("issue.created");
    // Newest first.
    const times = h.entries.map(item => item.at);
    expect([...times].sort().reverse()).toEqual(times);

    // Period bounds.
    await history(f, `?from=${ago(40 * DAY).toISOString()}&to=${new Date(now).toISOString()}`, 400);
    await history(f, `?from=${new Date(now).toISOString()}&to=${ago(DAY).toISOString()}`, 400);
    await history(f, "?cursor=not-a-cursor", 400);
    await history(f, "?limit=500", 400);
  });

  it("paginates by cursor without gaps or duplicates", async () => {
    const f = await seedCompany("Phase 5C pagination");
    await setPolicy(f);
    const target = await agent(f, "Target");
    // Several entries share one timestamp so the id tie-break is exercised.
    const shared = ago(2 * DAY);
    for (let i = 0; i < 4; i += 1)
      await governed(f, { action: "agent_reinstate", targetId: target.id, appliedAt: shared, appliedByType: "user", appliedById: f.owner });
    for (let i = 0; i < 3; i += 1)
      await governed(f, { action: "routine_resume", targetType: "routine", targetId: randomUUID(), invalidatedAt: ago((3 + i) * DAY),
        applyResult: { invalidated: "policy_changed" } });
    await db.insert(activityLog).values(Array.from({ length: 4 }, () => ({ companyId: f.companyId, actorType: "user", actorId: f.owner,
      action: "approval.approved", entityType: "approval", entityId: randomUUID(), details: {}, createdAt: shared })));

    const range = `from=${ago(10 * DAY).toISOString()}&to=${new Date(now).toISOString()}`;
    const all = await history(f, `?${range}&limit=50`);
    expect(all.entries).toHaveLength(11);
    expect(all.nextCursor).toBeNull();
    const ids: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: GovernanceHistory = await history(f, `?${range}&limit=3${cursor ? `&cursor=${cursor}` : ""}`);
      expect(page.entries.length).toBeLessThanOrEqual(3);
      ids.push(...page.entries.map(item => item.type === "request" ? item.request.id : item.activity.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(4);
    expect(ids).toEqual(all.entries.map(item => item.type === "request" ? item.request.id : item.activity.id));
    expect(new Set(ids).size).toBe(11);
  });

  it("measures before/after with equal windows, flags insufficient samples, incomplete cost and confounders", async () => {
    const f = await seedCompany("Phase 5C measurement");
    await setPolicy(f);
    const changeAt = ago(10 * DAY);
    const beforeAt = new Date(changeAt.getTime() - 3 * DAY);
    const afterAt = new Date(changeAt.getTime() + 3 * DAY);

    // 1. Clean change: 10 runs before (8 ok, priced at 100), 12 after (11 ok, priced at 50) on the new model.
    const clean = await agent(f, "Clean");
    const cleanPre = await revision(f, clean.id, ago(40 * DAY), "model-a");
    const cleanPost = await revision(f, clean.id, changeAt, "model-b");
    await runs(f, clean.id, beforeAt, 10, 2, { model: "model-a", cents: 100 });
    await runs(f, clean.id, afterAt, 12, 1, { model: "model-b", cents: 50 });
    const cleanReq = await governed(f, { action: "agent_set_model", targetId: clean.id, appliedAt: changeAt, appliedByType: "user",
      appliedById: f.owner, params: { model: "model-b" }, applyResult: { preRevisionId: cleanPre.id, postRevisionId: cleanPost.id } });

    // 2. Too few runs after the change.
    const sparse = await agent(f, "Sparse");
    const sparsePost = await revision(f, sparse.id, changeAt, "model-b");
    await runs(f, sparse.id, beforeAt, 10, 0, { model: "model-a", cents: 100 });
    await runs(f, sparse.id, afterAt, 3, 0, { model: "model-b", cents: 100 });
    const sparseReq = await governed(f, { action: "agent_set_model", targetId: sparse.id, appliedAt: changeAt, appliedByType: "user",
      appliedById: f.owner, params: { model: "model-b" }, applyResult: { postRevisionId: sparsePost.id } });

    // 3. Enough runs, but the after side has unpriced cost: rate deltas yes, cost delta never; the billed model differs.
    const unpriced = await agent(f, "Unpriced");
    const unpricedPost = await revision(f, unpriced.id, changeAt, "model-b");
    await runs(f, unpriced.id, beforeAt, 10, 0, { model: "model-a", cents: 100 });
    await runs(f, unpriced.id, afterAt, 10, 5, { model: "model-a", cents: 0, status: "unpriced" });
    const unpricedReq = await governed(f, { action: "agent_set_model", targetId: unpriced.id, appliedAt: changeAt, appliedByType: "user",
      appliedById: f.owner, params: { model: "model-b" }, applyResult: { postRevisionId: unpricedPost.id } });

    // 4. Another native config revision lands inside the after window: confounded.
    const busy = await agent(f, "Busy");
    const busyPost = await revision(f, busy.id, changeAt, "model-b");
    await runs(f, busy.id, beforeAt, 10, 0, { model: "model-a", cents: 100 });
    await runs(f, busy.id, afterAt, 10, 0, { model: "model-b", cents: 100 });
    const extra = await revision(f, busy.id, new Date(afterAt.getTime() + DAY), "model-c");
    const busyReq = await governed(f, { action: "agent_set_skills", targetId: busy.id, appliedAt: changeAt, appliedByType: "user",
      appliedById: f.owner, params: { desiredSkills: ["x"] }, applyResult: { postRevisionId: busyPost.id } });

    // 5. A hire whose native approval is still pending, and a change too recent to measure.
    const hired = await agent(f, "Hired", { status: "pending_approval" });
    const [pendingApproval] = await db.insert(approvals).values({ companyId: f.companyId, type: "hire_agent", status: "pending",
      payload: { agentId: hired.id } }).returning();
    const hireReq = await governed(f, { action: "worker_hire", targetId: hired.id, appliedAt: changeAt, appliedByType: "user",
      appliedById: f.owner, applyResult: { agentId: hired.id, approvalId: pendingApproval!.id } });
    const recent = await agent(f, "Recent");
    const recentReq = await governed(f, { action: "agent_soft_retire", targetId: recent.id, appliedAt: ago(2 * HOUR), appliedByType: "user",
      appliedById: f.owner });

    const h = await history(f, `?from=${ago(14 * DAY).toISOString()}&to=${new Date(now).toISOString()}`);
    const m = (id: string) => requestEntry(h, id).measurement!;

    const cleanM = m(cleanReq.id);
    expect(cleanM).toMatchObject({ status: "measured", changeSource: "config_revision", changeAt: changeAt.toISOString(), windowDays: 7,
      exclusionHours: 12, minSample: 10, modelConfirmed: true, modelShare: 1, confounders: [], deltaWithheld: ["verified_rate_no_data"] });
    // No completed tasks in either window: no verified-rate delta.
    expect(cleanM.delta.verifiedRate).toBeNull();
    expect(cleanM.before).toMatchObject({ runs: 10, sample: "ok", costCompleteness: "complete", knownCostCents: 1000,
      observedModels: { "model-a": 10 } });
    expect(cleanM.after).toMatchObject({ runs: 12, sample: "ok", costCompleteness: "complete", knownCostCents: 600,
      observedModels: { "model-b": 12 } });
    expect(cleanM.before!.rates.success).toMatchObject({ numerator: 8, denominator: 10 });
    expect(cleanM.after!.rates.success.lower).toBeLessThan(cleanM.after!.rates.success.value!);
    // Equal-length windows split at the change, 12 hours excluded on each side.
    expect(new Date(cleanM.before!.to).getTime()).toBe(changeAt.getTime() - 12 * HOUR);
    expect(new Date(cleanM.after!.from).getTime()).toBe(changeAt.getTime() + 12 * HOUR);
    expect(new Date(cleanM.after!.to).getTime() - new Date(cleanM.after!.from).getTime())
      .toBe(new Date(cleanM.before!.to).getTime() - new Date(cleanM.before!.from).getTime());
    expect(cleanM.delta.successRate).toBeCloseTo(11 / 12 - 0.8, 6);
    expect(cleanM.delta.costPerRunCents).toBeCloseTo(-50, 6);

    expect(m(sparseReq.id)).toMatchObject({ status: "insufficient_sample", deltaWithheld: ["insufficient_sample"],
      delta: { successRate: null, providerFailureShare: null, verifiedRate: null, costPerRunCents: null } });
    expect(m(sparseReq.id).after).toMatchObject({ runs: 3, sample: "insufficient_sample" });

    const unpricedM = m(unpricedReq.id);
    expect(unpricedM.status).toBe("measured");
    expect(unpricedM.after!.costCompleteness).not.toBe("complete");
    expect(unpricedM.delta.costPerRunCents).toBeNull();
    expect(unpricedM.deltaWithheld).toContain("cost_incomplete");
    expect(unpricedM.delta.successRate).toBeCloseTo(-0.5, 6);
    // The new model was never billed after the change.
    expect(unpricedM.modelConfirmed).toBe(false);
    expect(unpricedM.modelShare).toBe(0);

    const busyM = m(busyReq.id);
    expect(busyM.status).toBe("confounded");
    expect(busyM.confounders).toEqual([{ kind: "agent_config_revision", id: extra.id, at: extra.createdAt.toISOString() }]);
    expect(busyM.modelConfirmed).toBeNull();
    expect(busyM.modelShare).toBeNull();
    // Confounded deltas are reported (flagged, not hidden) and marked as not attributable.
    expect(busyM.delta.successRate).toBe(0);
    expect(busyM.deltaWithheld).toContain("confounded");

    expect(m(hireReq.id)).toMatchObject({ status: "not_activated", before: null, after: null });
    expect(m(recentReq.id)).toMatchObject({ status: "pending", before: null, after: null });

    // The owner may raise the minimum sample in policy: the clean change becomes insufficient.
    await setPolicy(f, { evolution: { minSample: 11 } });
    const audits = (await db.select().from(activityLog)).filter(row => row.companyId === f.companyId && row.action === "governance.policy_revised");
    expect(audits.some(row => JSON.stringify((row.details as Record<string, unknown>).evolution) === JSON.stringify({ minSample: 11 }))).toBe(true);
    const strict = await history(f, `?from=${ago(14 * DAY).toISOString()}&to=${new Date(now).toISOString()}`);
    expect(requestEntry(strict, cleanReq.id).measurement).toMatchObject({ status: "insufficient_sample", minSample: 11 });
  });

  it("measures routine, approved hire and retirement changes, governed confounders, before-side unpriced cost and revision mismatch", async () => {
    const f = await seedCompany("Phase 5C measurement kinds");
    await setPolicy(f);
    const changeAt = ago(10 * DAY);
    const beforeAt = new Date(changeAt.getTime() - 3 * DAY);
    const afterAt = new Date(changeAt.getTime() + 3 * DAY);
    const range = `?from=${ago(14 * DAY).toISOString()}&to=${new Date(now).toISOString()}`;

    // Routine schedule change: change point = the routine revision; subject = the routine's current assignee.
    const sweeper = await agent(f, "Sweeper");
    const [routine] = await db.insert(routines).values({ companyId: f.companyId, title: "Daily sweep", assigneeAgentId: sweeper.id,
      status: "active" }).returning();
    const routineAt = new Date(changeAt.getTime() + 5 * 60_000);
    const [routinePost] = await db.insert(routineRevisions).values({ companyId: f.companyId, routineId: routine!.id, revisionNumber: 1,
      title: "Daily sweep", snapshot: {} as never, createdByUserId: f.owner, createdAt: routineAt }).returning();
    await runs(f, sweeper.id, beforeAt, 10, 2, { model: "model-a", cents: 100 });
    await runs(f, sweeper.id, afterAt, 10, 0, { model: "model-a", cents: 100 });
    const routineReq = await governed(f, { action: "routine_set_schedule", targetType: "routine", targetId: routine!.id, appliedAt: changeAt,
      appliedByType: "user", appliedById: f.owner, params: { cronExpression: "0 9 * * *" },
      applyResult: { routineId: routine!.id, cronExpression: "0 9 * * *", timezone: "UTC", preRevisionId: null, postRevisionId: routinePost!.id } });

    // Approved hire: change point = the native approval decision; no before window.
    const hired = await agent(f, "Hired");
    const decidedAt = new Date(changeAt.getTime() + 10 * 60_000);
    const [approved] = await db.insert(approvals).values({ companyId: f.companyId, type: "hire_agent", status: "approved",
      payload: { agentId: hired.id }, decidedAt, decidedByUserId: f.owner }).returning();
    await runs(f, hired.id, afterAt, 10, 1, { model: "model-a", cents: 100 });
    const hireReq = await governed(f, { action: "worker_hire", targetId: hired.id, appliedAt: changeAt, appliedByType: "user",
      appliedById: f.owner, applyResult: { agentId: hired.id, approvalId: approved!.id } });

    // Soft retirement measured at the apply time.
    const retired = await agent(f, "Retired");
    await runs(f, retired.id, beforeAt, 10, 0, { model: "model-a", cents: 100 });
    await runs(f, retired.id, afterAt, 10, 0, { model: "model-a", cents: 100 });
    const retireReq = await governed(f, { action: "agent_soft_retire", targetId: retired.id, appliedAt: changeAt, appliedByType: "user",
      appliedById: f.owner });

    // Another applied governance request on the same agent inside the after window: confounded.
    const governedAgent = await agent(f, "Governed");
    const governedPost = await revision(f, governedAgent.id, changeAt, "model-a");
    await runs(f, governedAgent.id, beforeAt, 10, 0, { model: "model-a", cents: 100 });
    await runs(f, governedAgent.id, afterAt, 10, 5, { model: "model-a", cents: 100 });
    const governedReq = await governed(f, { action: "agent_set_skills", targetId: governedAgent.id, appliedAt: changeAt, appliedByType: "user",
      appliedById: f.owner, applyResult: { postRevisionId: governedPost.id } });
    const laterAt = new Date(afterAt.getTime() + DAY);
    const later = await governed(f, { action: "agent_reinstate", targetId: governedAgent.id, appliedAt: laterAt, appliedByType: "user",
      appliedById: f.owner });

    // Before side unpriced: no cost delta.
    const beforeUnpriced = await agent(f, "Before unpriced");
    const beforeUnpricedPost = await revision(f, beforeUnpriced.id, changeAt, "model-b");
    await runs(f, beforeUnpriced.id, beforeAt, 10, 0, { model: "model-a", cents: 0, status: "unpriced" });
    await runs(f, beforeUnpriced.id, afterAt, 10, 0, { model: "model-b", cents: 50 });
    const beforeUnpricedReq = await governed(f, { action: "agent_set_model", targetId: beforeUnpriced.id, appliedAt: changeAt,
      appliedByType: "user", appliedById: f.owner, params: { model: "model-b" }, applyResult: { postRevisionId: beforeUnpricedPost.id } });

    // After-window runs stamped with the old revision, billed on mixed models: revision_mismatch and a partial model share.
    const mixed = await agent(f, "Mixed");
    const mixedPre = await revision(f, mixed.id, ago(40 * DAY), "model-a");
    const mixedPost = await revision(f, mixed.id, changeAt, "model-b");
    await runs(f, mixed.id, beforeAt, 10, 0, { model: "model-a", cents: 100 });
    await runs(f, mixed.id, afterAt, 6, 0, { model: "model-b", cents: 100 });
    await runs(f, mixed.id, new Date(afterAt.getTime() + HOUR), 4, 0, { model: "model-a", cents: 100 }, mixedPre.id);
    const mixedReq = await governed(f, { action: "agent_set_model", targetId: mixed.id, appliedAt: changeAt, appliedByType: "user",
      appliedById: f.owner, params: { model: "model-b" }, applyResult: { preRevisionId: mixedPre.id, postRevisionId: mixedPost.id } });

    const h = await history(f, range);
    const m = (id: string) => requestEntry(h, id).measurement!;

    expect(m(routineReq.id)).toMatchObject({ status: "measured", changeSource: "routine_revision", changeAt: routineAt.toISOString(),
      subjectAgentId: sweeper.id, confounders: [], modelConfirmed: null, modelShare: null });
    expect(m(routineReq.id).delta.successRate).toBeCloseTo(0.2, 6);

    const hireM = m(hireReq.id);
    expect(hireM).toMatchObject({ status: "no_baseline", changeSource: "hire_approval", changeAt: decidedAt.toISOString(), before: null,
      deltaWithheld: ["no_baseline"], delta: { successRate: null, costPerRunCents: null } });
    expect(hireM.after).toMatchObject({ runs: 10, sample: "ok", knownCostCents: 1000 });
    expect(hireM.after!.rates.success).toMatchObject({ numerator: 9, denominator: 10 });

    expect(m(retireReq.id)).toMatchObject({ status: "measured", changeSource: "applied_at", changeAt: changeAt.toISOString(),
      subjectAgentId: retired.id });

    const governedM = m(governedReq.id);
    expect(governedM.status).toBe("confounded");
    expect(governedM.confounders).toEqual([{ kind: "governance_request", id: later.id, at: laterAt.toISOString() }]);
    expect(governedM.delta.successRate).toBeCloseTo(-0.5, 6);
    expect(governedM.deltaWithheld).toContain("confounded");

    const beforeUnpricedM = m(beforeUnpricedReq.id);
    expect(beforeUnpricedM.status).toBe("measured");
    expect(beforeUnpricedM.before!.costCompleteness).not.toBe("complete");
    expect(beforeUnpricedM.after!.costCompleteness).toBe("complete");
    expect(beforeUnpricedM.delta.costPerRunCents).toBeNull();
    expect(beforeUnpricedM.deltaWithheld).toContain("cost_incomplete");

    const mixedM = m(mixedReq.id);
    expect(mixedM.status).toBe("confounded");
    expect(mixedM.confounders).toEqual([{ kind: "revision_mismatch", id: mixedPost.id, at: changeAt.toISOString(), runs: 4 }]);
    expect(mixedM).toMatchObject({ modelConfirmed: true, modelShare: 0.6 });
  });

  it("flags changes in the exclusion gap and task transfers, gates each rate on its own denominator, treats in-flight runs as "
    + "partial cost and measures routines on the assignee at the change point", async () => {
    const f = await seedCompany("Phase 5C audit fixes");
    await setPolicy(f);
    const changeAt = ago(10 * DAY);
    const beforeAt = new Date(changeAt.getTime() - 3 * DAY);
    const afterAt = new Date(changeAt.getTime() + 3 * DAY);
    const range = `?from=${ago(14 * DAY).toISOString()}&to=${new Date(now).toISOString()}`;
    const statusRuns = async (agentId: string, at: Date, statuses: string[]) => {
      for (const [i, status] of statuses.entries()) {
        const startedAt = new Date(at.getTime() + i * 60_000);
        await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId, status, startedAt, createdAt: startedAt,
          finishedAt: status === "running" || status === "queued" ? null : new Date(startedAt.getTime() + 30_000) });
      }
    };

    // A governed model change 6 hours after a soft retirement lands in the exclusion gap: it shapes the whole after window.
    const gap = await agent(f, "Gap");
    await runs(f, gap.id, beforeAt, 10, 0, { model: "model-a", cents: 100 });
    await runs(f, gap.id, afterAt, 10, 0, { model: "model-a", cents: 100 });
    const gapReq = await governed(f, { action: "agent_soft_retire", targetId: gap.id, appliedAt: changeAt, appliedByType: "user", appliedById: f.owner });
    const gapChangeAt = new Date(changeAt.getTime() + 6 * HOUR);
    const gapChange = await governed(f, { action: "agent_set_model", targetId: gap.id, appliedAt: gapChangeAt, appliedByType: "user",
      appliedById: f.owner });
    // A native config revision 6 hours before the change is caught the same way.
    const gapBefore = await agent(f, "Gap before");
    await runs(f, gapBefore.id, beforeAt, 10, 0, { model: "model-a", cents: 100 });
    await runs(f, gapBefore.id, afterAt, 10, 0, { model: "model-a", cents: 100 });
    const gapBeforeRevision = await revision(f, gapBefore.id, new Date(changeAt.getTime() - 6 * HOUR), "model-z");
    const gapBeforeReq = await governed(f, { action: "agent_soft_retire", targetId: gapBefore.id, appliedAt: changeAt, appliedByType: "user",
      appliedById: f.owner });

    // Tasks transferred onto the subject (and off it) inside the windows change its workload.
    const receiver = await agent(f, "Receiver");
    await runs(f, receiver.id, beforeAt, 10, 0, { model: "model-a", cents: 100 });
    await runs(f, receiver.id, afterAt, 10, 0, { model: "model-a", cents: 100 });
    const receiverReq = await governed(f, { action: "agent_soft_retire", targetId: receiver.id, appliedAt: changeAt, appliedByType: "user",
      appliedById: f.owner });
    const onto = await governed(f, { action: "issue_transfer", targetType: "issue", targetId: randomUUID(), appliedAt: new Date(afterAt.getTime() + DAY),
      appliedByType: "user", appliedById: f.owner, params: { issueId: randomUUID(), toAgentId: receiver.id } });
    const offOf = await governed(f, { action: "issue_transfer", targetType: "issue", targetId: randomUUID(), appliedAt: new Date(beforeAt.getTime() + DAY),
      appliedByType: "user", appliedById: f.owner, params: { issueId: randomUUID(), toAgentId: randomUUID() },
      applyResult: { fromAgentId: receiver.id, toAgentId: randomUUID() } });

    // 10 runs on each side, but the before side has 9 cancelled runs: the success rate rests on 1 run there.
    const thin = await agent(f, "Thin");
    await statusRuns(thin.id, beforeAt, [...Array(9).fill("cancelled"), "succeeded"]);
    await statusRuns(thin.id, afterAt, Array(10).fill("succeeded"));
    const thinReq = await governed(f, { action: "agent_soft_retire", targetId: thin.id, appliedAt: changeAt, appliedByType: "user", appliedById: f.owner });

    // Priced runs on both sides, plus runs still in flight after the change: their cost is not known yet.
    const inflight = await agent(f, "Inflight");
    await runs(f, inflight.id, beforeAt, 10, 0, { model: "model-a", cents: 100 });
    await runs(f, inflight.id, afterAt, 10, 0, { model: "model-a", cents: 100 });
    await statusRuns(inflight.id, new Date(afterAt.getTime() + HOUR), ["running", "queued", "running"]);
    const inflightReq = await governed(f, { action: "agent_soft_retire", targetId: inflight.id, appliedAt: changeAt, appliedByType: "user",
      appliedById: f.owner });

    // The routine was reassigned after the after window: the measurement still follows the assignee at the change point.
    const original = await agent(f, "Original assignee");
    const newcomer = await agent(f, "Newcomer");
    const [routine] = await db.insert(routines).values({ companyId: f.companyId, title: "Nightly", assigneeAgentId: newcomer.id,
      status: "active" }).returning();
    const [routinePost] = await db.insert(routineRevisions).values({ companyId: f.companyId, routineId: routine!.id, revisionNumber: 1,
      title: "Nightly", snapshot: { version: 1, routine: { assigneeAgentId: original.id }, triggers: [] } as never, createdByUserId: f.owner,
      createdAt: changeAt }).returning();
    await runs(f, original.id, beforeAt, 10, 0, { model: "model-a", cents: 100 });
    await runs(f, original.id, afterAt, 10, 0, { model: "model-a", cents: 100 });
    const routineReq = await governed(f, { action: "routine_pause", targetType: "routine", targetId: routine!.id, appliedAt: changeAt,
      appliedByType: "user", appliedById: f.owner, applyResult: { routineId: routine!.id, postRevisionId: routinePost!.id } });

    const h = await history(f, range);
    const m = (id: string) => requestEntry(h, id).measurement!;

    expect(m(gapReq.id)).toMatchObject({ status: "confounded",
      confounders: [{ kind: "governance_request", id: gapChange.id, at: gapChangeAt.toISOString() }] });
    expect(m(gapBeforeReq.id)).toMatchObject({ status: "confounded",
      confounders: [{ kind: "agent_config_revision", id: gapBeforeRevision.id, at: gapBeforeRevision.createdAt.toISOString() }] });
    expect(m(receiverReq.id).status).toBe("confounded");
    expect(m(receiverReq.id).confounders.map(item => item.id).sort()).toEqual([onto.id, offOf.id].sort());

    const thinM = m(thinReq.id);
    expect(thinM.status).toBe("measured");
    expect(thinM.before).toMatchObject({ runs: 10, sample: "ok" });
    expect(thinM.before!.rates.success).toMatchObject({ numerator: 1, denominator: 1 });
    expect(thinM.delta.successRate).toBeNull();
    expect(thinM.deltaWithheld).toContain("success_rate_insufficient_sample");

    const inflightM = m(inflightReq.id);
    expect(inflightM.status).toBe("measured");
    expect(inflightM.after).toMatchObject({ runs: 13, costCompleteness: "partial", knownCostCents: 1000 });
    expect(inflightM.before!.costCompleteness).toBe("complete");
    expect(inflightM.delta.costPerRunCents).toBeNull();
    expect(inflightM.deltaWithheld).toContain("cost_incomplete");
    expect(inflightM.delta.successRate).toBe(0);

    expect(m(routineReq.id)).toMatchObject({ status: "measured", subjectAgentId: original.id, changeSource: "routine_revision" });
    expect(m(routineReq.id).after).toMatchObject({ runs: 10 });
  });

  it("measures a model change applied through the real governed path (applyResult field names pinned)", async () => {
    const f = await seedCompany("Phase 5C real apply");
    const baseModel = "gpt-5.6-terra";
    const newModel = "gpt-6-sol";
    const manager = await agent(f, "Manager");
    const worker = await agent(f, "Worker", { adapterType: "codex_local", reportsTo: manager.id, adapterConfig: { model: "gpt-5.6-luna" } });
    await agentService(db).update(worker.id, { adapterConfig: { model: baseModel } },
      { recordRevision: { createdByUserId: f.owner, createdByAgentId: null, source: "patch" } });
    await setPolicy(f, { mode: "approval", experiments: { allowedModels: [{ adapterType: "codex_local", model: newModel }], allowedSkillKeys: [] } });
    const [workerRow] = await db.select().from(agents).where(eq(agents.id, worker.id));
    const [managerRun] = await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: manager.id, status: "running" }).returning();
    const managerApi = f.api({ type: "agent", agentId: manager.id, runId: managerRun!.id, companyId: f.companyId, source: "agent_jwt" } as Request["actor"]);
    const submitted = governanceRequestSchema.parse(await expectStatus(managerApi.post(`${f.base}/agent-requests`).send({
      action: "agent_set_model", targetAgentId: worker.id, harness: "codex_local", model: newModel, expectedModel: baseModel,
      expectedConfigurationRevision: agentConfigurationRevision(workerRow!), reason: "Measure the newer model.", idempotencyKey: randomUUID(),
    }), 200));
    await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
    const applied = await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 200);
    expect(applied.result).toMatchObject({ postRevisionId: applied.postRevisionId, preRevisionId: applied.preRevisionId });

    // Move the real rows back in time so both windows are complete; the apply result stays exactly as written.
    const changeAt = ago(10 * DAY);
    await db.update(governanceRequests).set({ createdAt: new Date(changeAt.getTime() - HOUR), appliedAt: changeAt,
      expiresAt: new Date(changeAt.getTime() + DAY) }).where(eq(governanceRequests.id, submitted.id));
    await db.update(agentConfigRevisions).set({ createdAt: ago(40 * DAY) }).where(eq(agentConfigRevisions.id, applied.preRevisionId));
    await db.update(agentConfigRevisions).set({ createdAt: changeAt }).where(eq(agentConfigRevisions.id, applied.postRevisionId));
    await runs(f, worker.id, new Date(changeAt.getTime() - 3 * DAY), 10, 3, { model: baseModel, cents: 100 });
    await runs(f, worker.id, new Date(changeAt.getTime() + 3 * DAY), 10, 0, { model: newModel, cents: 80 }, applied.postRevisionId);

    const h = await history(f, `?from=${ago(14 * DAY).toISOString()}&to=${new Date(now).toISOString()}`);
    const entry = requestEntry(h, submitted.id);
    expect(entry).toMatchObject({ action: "agent_set_model", preRevisionId: applied.preRevisionId, postRevisionId: applied.postRevisionId });
    expect(entry.measurement).toMatchObject({ status: "measured", changeSource: "config_revision", changeAt: changeAt.toISOString(),
      subjectAgentId: worker.id, confounders: [], modelConfirmed: true, modelShare: 1 });
    expect(entry.measurement!.delta.successRate).toBeCloseTo(0.3, 6);
    expect(entry.measurement!.delta.costPerRunCents).toBeCloseTo(-20, 6);
  });

  it("refuses history and recommendations while governance is disabled, before reading the query", async () => {
    const f = await seedCompany("Phase 5C disabled");
    await setPolicy(f);
    await history(f, "");
    await setPolicy(f, { mode: "disabled" });
    await expectStatus(f.ownerApi.get(`${f.base}/history`), 403);
    await expectStatus(f.ownerApi.get(`${f.base}/recommendations`), 403);
    // An invalid query from a refused caller gets 403, not 400: the owner check runs first.
    await expectStatus(f.ownerApi.get(`${f.base}/history?from=not-a-date&cursor=bad`), 403);
    await expectStatus(f.agentApi.get(`${f.base}/history?from=not-a-date`), 403);
  });

  it("redacts entries that reference tasks the owner cannot read, denies agents and isolates companies", async () => {
    const f = await seedCompany("Phase 5C privacy");
    const other = await seedCompany("Phase 5C other");
    await setPolicy(f);
    await setPolicy(other);
    const worker = await agent(f, "Worker");
    // A personal dashboard conversation of another user: the owner cannot read it.
    const [hidden] = await db.insert(issues).values({ companyId: f.companyId, title: "Private chat", status: "todo",
      assigneeAgentId: worker.id, originKind: "responsibility_dashboard", originId: "someone-else" }).returning();
    const [visible] = await db.insert(issues).values({ companyId: f.companyId, title: "Visible", status: "todo",
      assigneeAgentId: worker.id, originKind: "manual" }).returning();
    const hiddenReq = await governed(f, { action: "issue_transfer", targetType: "issue", targetId: hidden!.id, issueId: hidden!.id,
      appliedAt: ago(DAY), appliedByType: "user", appliedById: f.owner, params: { issueId: hidden!.id, toAgentId: worker.id },
      applyResult: { toAgentId: worker.id } });
    const visibleReq = await governed(f, { action: "issue_transfer", targetType: "issue", targetId: visible!.id, issueId: visible!.id,
      appliedAt: ago(DAY), appliedByType: "user", appliedById: f.owner, params: { issueId: visible!.id, toAgentId: worker.id } });
    await db.insert(activityLog).values([
      { companyId: f.companyId, actorType: "user", actorId: f.owner, action: "governance.request_applied", entityType: "issue",
        entityId: hidden!.id, details: { requestId: hiddenReq.id, title: "Private chat" }, createdAt: ago(DAY) },
      { companyId: f.companyId, actorType: "user", actorId: f.owner, action: "governance.request_applied", entityType: "approval",
        entityId: randomUUID(), details: { requestId: hiddenReq.id }, createdAt: ago(DAY) },
      { companyId: f.companyId, actorType: "user", actorId: f.owner, action: "governance.request_applied", entityType: "issue",
        entityId: visible!.id, details: { requestId: visibleReq.id }, createdAt: ago(DAY) },
    ]);
    // An approval linked to the hidden task and later unlinked natively: its approval.approved row still names the task in
    // details.linkedIssueIds (as the native approve route logs it), so it stays redacted after the unlink.
    const [linkedApproval] = await db.insert(approvals).values({ companyId: f.companyId, type: "hire_agent", status: "approved",
      payload: {}, decidedAt: ago(DAY), decidedByUserId: f.owner }).returning();
    await issueApprovalService(db).link(hidden!.id, linkedApproval!.id, { userId: f.owner });
    await issueApprovalService(db).unlink(hidden!.id, linkedApproval!.id);
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: f.owner, action: "approval.approved",
      entityType: "approval", entityId: linkedApproval!.id, details: { type: "hire_agent", linkedIssueIds: [hidden!.id] }, createdAt: ago(DAY) });
    const h = await history(f, "");
    expect(requestEntry(h, hiddenReq.id)).toMatchObject({ redacted: true, params: null, result: null, target: { type: "issue", id: null } });
    expect(requestEntry(h, visibleReq.id)).toMatchObject({ redacted: false, params: { issueId: visible!.id } });
    const activities = h.entries.flatMap(item => item.type === "activity" ? [item.activity] : []);
    const redactedRows = activities.filter(row => row.redacted);
    expect(redactedRows).toHaveLength(3);
    expect(redactedRows.find(row => row.action === "approval.approved")).toMatchObject({ entityId: linkedApproval!.id, details: null });
    for (const row of redactedRows) expect(row.details).toBeNull();
    expect(redactedRows.find(row => row.entityType === "issue")!.entityId).toBeNull();
    expect(JSON.stringify(h)).not.toContain("Private chat");
    expect(activities.filter(row => !row.redacted && row.action === "governance.request_applied"))
      .toEqual([expect.objectContaining({ entityId: visible!.id })]);

    // Agents never read history or recommendations; other companies' owners are refused; each company sees only its own rows.
    await expectStatus(f.agentApi.get(`${f.base}/history`), 403);
    await expectStatus(f.agentApi.get(`${f.base}/recommendations`), 403);
    const otherSession = other.api({ type: "board", userId: other.owner, source: "session", companyIds: [other.companyId] } as Request["actor"]);
    await expectStatus(otherSession.get(`${f.base}/history`), 403);
    await expectStatus(other.ownerApi.get(`${f.base}/history`), 403);
    await expectStatus(other.ownerApi.get(`${f.base}/recommendations`), 403);
    const otherHistory = await history(other, "");
    expect(otherHistory.entries.filter(item => item.type === "request")).toHaveLength(0);
    expect(otherHistory.entries.map(item => item.type === "activity" ? item.activity.action : "")).toEqual(["governance.policy_revised"]);
    expect(JSON.stringify(otherHistory)).not.toContain(hiddenReq.id);
  });

  it("recommends deterministically with evidence, sample sizes and existing action paths only", async () => {
    const f = await seedCompany("Phase 5C recommendations");
    for (const key of ["review", "deploy", "write"])
      await db.insert(companySkills).values({ companyId: f.companyId, key, slug: key, name: key, markdown: `# ${key}` });
    const idle = await agent(f, "Idle", { createdAt: ago(40 * DAY) });
    const keeper = await agent(f, "Keeper", { createdAt: ago(40 * DAY) });
    await setPolicy(f, { protectedAgentIds: [keeper.id] });
    // Its only open task is another user's personal dashboard conversation, which the owner cannot read: never "unused".
    const hiddenWork = await agent(f, "Hidden work", { createdAt: ago(40 * DAY) });
    await db.insert(issues).values({ companyId: f.companyId, title: "Private conversation", status: "todo", assigneeAgentId: hiddenWork.id,
      originKind: "responsibility_dashboard", originId: "someone-else" });
    const twinA = await agent(f, "Twin A", { role: "engineer", adapterConfig: writePaperclipSkillSyncPreference({}, ["review", "deploy"]) });
    const twinB = await agent(f, "Twin B", { role: "engineer", adapterConfig: writePaperclipSkillSyncPreference({}, ["review", "deploy", "write"]) });
    await runs(f, twinA.id, ago(2 * DAY), 2, 0, null);
    const struggler = await agent(f, "Struggler");
    const [task] = await db.insert(issues).values({ companyId: f.companyId, title: "Hard task", status: "todo", assigneeAgentId: struggler.id,
      originKind: "manual" }).returning();
    for (let i = 0; i < 10; i += 1) {
      const startedAt = ago(3 * DAY - i * 60_000);
      await db.insert(heartbeatRuns).values({ companyId: f.companyId, agentId: struggler.id, issueId: task!.id, status: i < 9 ? "failed" : "succeeded",
        startedAt, createdAt: startedAt, finishedAt: new Date(startedAt.getTime() + 1000) });
    }
    const [routine] = await db.insert(routines).values({ companyId: f.companyId, title: "Hourly sweep", assigneeAgentId: struggler.id,
      status: "active" }).returning();
    await db.insert(routineTriggers).values({ companyId: f.companyId, routineId: routine!.id, kind: "schedule", cronExpression: "0 * * * *",
      timezone: "UTC", enabled: true });
    await db.insert(routineRuns).values(Array.from({ length: 10 }, (_, i) => ({ companyId: f.companyId, routineId: routine!.id,
      source: "schedule", status: i < 6 ? (i % 2 ? "skipped" : "coalesced") : "issue_created", createdAt: ago((i + 1) * HOUR) })));
    const spender = await agent(f, "Spender", { budgetMonthlyCents: 1000, spentMonthlyCents: 900 });

    const first = governanceRecommendationsSchema.parse(await expectStatus(f.ownerApi.get(`${f.base}/recommendations`), 200));
    const second = governanceRecommendationsSchema.parse(await expectStatus(f.ownerApi.get(`${f.base}/recommendations`), 200));
    expect(second.recommendations).toEqual(first.recommendations);
    const byKind = (kind: string) => first.recommendations.filter(row => row.kind === kind);

    expect(byKind("unused_worker").map(row => row.agentIds[0])).toEqual([idle.id]);
    const capabilities = await expectStatus(f.ownerApi.get(`${f.base}/capabilities`), 200);
    expect(capabilities.agents.find((row: { agentId: string }) => row.agentId === hiddenWork.id)?.openAssignments).toBe(0);
    expect(byKind("unused_worker")[0]).toMatchObject({ via: { type: "governance_request", action: "agent_soft_retire" }, sampleSize: 0,
      evidence: { runs: 0, openAssignments: 0 } });
    const [twins] = byKind("consolidation_candidate");
    expect(twins).toMatchObject({ via: { type: "proposal_only" }, sampleSize: 2,
      evidence: { role: "engineer", sharedSkills: ["deploy", "review"] } });
    expect([...twins!.agentIds].sort()).toEqual([twinA.id, twinB.id].sort());
    expect(byKind("specialization_candidate")).toEqual([expect.objectContaining({ agentIds: [struggler.id], sampleSize: 10,
      via: expect.objectContaining({ action: "agent_set_skills" }),
      evidence: expect.objectContaining({ taskClass: "manual", taskFailures: 9, succeeded: 1 }) })]);
    expect(byKind("routine_frequency")).toEqual([expect.objectContaining({ routineId: routine!.id, sampleSize: 10,
      via: expect.objectContaining({ action: "routine_set_schedule" }), evidence: expect.objectContaining({ skipped: 3, coalesced: 3 }) })]);
    expect(byKind("resource_allocation")).toEqual([expect.objectContaining({ agentIds: [spender.id],
      via: { type: "native_board_control", action: null, path: `PATCH /api/agents/${spender.id}/budgets` },
      evidence: expect.objectContaining({ spendShare: 0.9 }) })]);
    // Every recommendation cites a rule; nothing executable beyond existing kinds or native controls.
    for (const row of first.recommendations) {
      expect(row.rule.length).toBeGreaterThan(0);
      if (row.via.type === "governance_request")
        expect(["agent_set_skills", "agent_soft_retire", "routine_set_schedule", "issue_transfer"]).toContain(row.via.action);
    }
    expect(first.unsupported.map(row => row.key)).toEqual(expect.arrayContaining(["budget_raise", "permission_or_grant_change",
      "agent_termination_without_deletion", "adapter_harness_environment_connection_change", "router_pool_change", "agent_merge",
      "auto_apply_structural_change"]));
    expect(first.thresholds).toHaveProperty("unused_worker");
    // Reading recommendations changes nothing.
    expect((await db.select().from(governanceRequests)).filter(row => row.companyId === f.companyId)).toHaveLength(0);
  });
});
