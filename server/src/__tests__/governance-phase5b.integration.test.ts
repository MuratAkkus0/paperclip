import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import express, { type Request } from "express";
import request from "supertest";
import { and, desc, eq, sql } from "drizzle-orm";
import {
  activityLog, agents, approvals, budgetPolicies, companies, companyMemberships, companySkills, createDb, governancePolicyRevisions,
  governanceRequests, heartbeatRuns,
} from "@paperclipai/db";
import { governancePolicySchema, governanceRequestSchema, type GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

// In the native static gemini_local model list.
const MODEL = "gemini-2.5-pro";
const SKILL = "review-checklist";

describe("governance phase 5B: bounded worker creation through the native hire flow", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-phase5b-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    // The native setting is off: governed hires must still be created pending approval.
    await db.insert(companies).values({ id: companyId, name: "Phase 5B fixture", issuePrefix: `H${companyId.slice(0, 7).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    await db.insert(companySkills).values({ companyId, key: SKILL, slug: SKILL, name: "Review checklist", markdown: "# Review" });
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [director] = await db.insert(agents).values({ companyId, name: "Director", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
    const [manager] = await db.insert(agents).values({ companyId, name: "Manager", status: "idle", adapterType: "process", runtimeConfig: off,
      reportsTo: director!.id }).returning();
    const [report] = await db.insert(agents).values({ companyId, name: "Report", status: "idle", adapterType: "process", runtimeConfig: off,
      reportsTo: manager!.id }).returning();
    const [outsider] = await db.insert(agents).values({ companyId, name: "Outsider", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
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
      companyId, owner, director: director!, manager: manager!, report: report!, outsider: outsider!, api, agentApi,
      base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;

  const catalog = { allowedModels: [{ adapterType: "gemini_local", model: MODEL }], allowedSkillKeys: [SKILL] };
  const hire: NonNullable<GovernancePolicy["hire"]> = { maxActiveGovernedWorkers: 1, maxMonthlyBudgetCents: 5000,
    allowedAdapterTypes: ["gemini_local"], allowedRoles: ["engineer"], maxHiresPerDay: 5 };
  async function setPolicy(f: Fixture, policy: Partial<GovernancePolicy> = {}) {
    const { revision } = await getGovernancePolicy(db, f.companyId);
    return saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "approval", emergencyStop: false, experiments: catalog, hire, ...policy } as GovernancePolicy });
  }

  async function expectStatus(pending: request.Test, status: number) {
    const response = await pending;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }

  function code(body: { code?: string; details?: { code?: string } }) {
    return body.details?.code ?? body.code;
  }

  async function agentRow(id: string) {
    return (await db.select().from(agents).where(eq(agents.id, id)))[0];
  }

  function hireInput(f: Fixture, overrides: Record<string, unknown> = {}) {
    return {
      action: "worker_hire", name: "Review Worker", role: "engineer", title: "Reviewer", capabilities: "Reviews pull requests.",
      adapterType: "gemini_local", model: MODEL, desiredSkills: [SKILL], reportsTo: f.manager.id, budgetMonthlyCents: 2500,
      reason: "The review backlog needs a dedicated worker.", idempotencyKey: randomUUID(), ...overrides,
    };
  }

  async function submit(f: Fixture, proposerId: string, body: Record<string, unknown>, status = 200) {
    return expectStatus((await f.agentApi(proposerId)).post(`${f.base}/agent-requests`).send(body), status);
  }

  async function approveAndApply(f: Fixture, submitted: { id: string; approvalId: string }, status = 200) {
    await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
    return expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), status);
  }

  it("creates a pending, non-hiring, timer-free worker and a native hire approval that remains the activation gate", async () => {
    const f = await seed();
    await setPolicy(f);
    const submitted = governanceRequestSchema.parse(await submit(f, f.manager.id, hireInput(f)));
    expect(submitted).toMatchObject({ action: "worker_hire", state: "awaiting_approval", target: { type: "agent" } });
    expect(submitted.params).toMatchObject({ newAgentId: submitted.target.id, budgetMonthlyCents: 2500, desiredSkills: [SKILL], reportsTo: f.manager.id });
    // Nothing exists before apply; the proposer can neither approve nor apply.
    expect(await agentRow(submitted.target.id)).toBeUndefined();
    const managerApi = await f.agentApi(f.manager.id);
    await expectStatus(managerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 403);
    await expectStatus(managerApi.post(`${f.base}/requests/${submitted.id}/apply`), 403);

    const applied = await approveAndApply(f, submitted as { id: string; approvalId: string });
    expect(applied).toMatchObject({ state: "succeeded", appliedBy: { type: "user", id: f.owner } });
    const agentId = applied.result.agentId as string;
    expect(agentId).toBe(submitted.target.id);
    const created = (await agentRow(agentId))!;
    expect(created).toMatchObject({ status: "pending_approval", lifecycleState: "pending_approval", budgetMonthlyCents: 2500,
      adapterType: "gemini_local", reportsTo: f.manager.id, role: "engineer" });
    expect((created.permissions as Record<string, unknown>).canCreateAgents).toBe(false);
    expect((created.runtimeConfig as { heartbeat: { enabled: boolean } }).heartbeat.enabled).toBe(false);
    expect(created.adapterConfig).toMatchObject({ model: MODEL, paperclipSkillSync: { desiredSkills: [SKILL] } });
    expect(created.metadata).toMatchObject({ governanceRequestId: submitted.id, policyRevision: submitted.policyRevision });
    // No budget policy before the native approval.
    expect(await db.select().from(budgetPolicies).where(eq(budgetPolicies.scopeId, agentId))).toHaveLength(0);

    const [hireApproval] = await db.select().from(approvals).where(eq(approvals.id, applied.result.approvalId as string));
    expect(hireApproval).toMatchObject({ type: "hire_agent", status: "pending", requestedByAgentId: null, requestedByUserId: null });
    expect(hireApproval!.payload).toMatchObject({ agentId, budgetMonthlyCents: 2500, adapterType: "gemini_local", desiredSkills: [SKILL],
      governanceRequestId: submitted.id, requestedByAgentId: f.manager.id });
    const activity = await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId));
    expect(activity.map(row => row.action)).toEqual(expect.arrayContaining(["agent.hire_created", "governance.request_applied"]));
    // The native hire route's audit row for the card, and the hire caps in the policy revision audit.
    expect(activity.find(row => row.action === "approval.created" && row.entityId === hireApproval!.id)).toMatchObject({
      actorType: "user", actorId: f.owner, details: { type: "hire_agent", linkedAgentId: agentId, source: "governance", governanceRequestId: submitted.id },
    });
    expect(activity.find(row => row.action === "governance.policy_revised")!.details).toMatchObject({ hire });

    // Re-apply is idempotent.
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 200);
    expect(await db.select().from(approvals).where(and(eq(approvals.companyId, f.companyId), eq(approvals.type, "hire_agent")))).toHaveLength(1);

    // No agent can approve the hire (the proposer included); the owner's native approval activates it and sets the budget hard stop.
    await expectStatus(managerApi.post(`/approvals/${hireApproval!.id}/approve`).send({}), 403);
    await expectStatus(f.ownerApi.post(`/approvals/${hireApproval!.id}/approve`).send({}), 200);
    const activated = (await agentRow(agentId))!;
    expect(activated.status).not.toBe("pending_approval");
    expect((activated.permissions as Record<string, unknown>).canCreateAgents).toBe(false);
    expect((activated.runtimeConfig as { heartbeat: { enabled: boolean } }).heartbeat.enabled).toBe(false);
    const [budget] = await db.select().from(budgetPolicies).where(and(eq(budgetPolicies.scopeType, "agent"), eq(budgetPolicies.scopeId, agentId)));
    expect(budget).toMatchObject({ amount: 2500, isActive: true, hardStopEnabled: true });
    // An unedited activation keeps the bounds: coverage reports no drift.
    const coverage = (await expectStatus(f.ownerApi.get(`${f.base}/capabilities`), 200)).coverage;
    const workerCreation = coverage.actions.find((action: { key: string }) => action.key === "worker_creation");
    expect(workerCreation.bypasses.filter((entry: string) => entry.includes("no longer matches"))).toEqual([]);
  });

  it("returns the original request when a worker_hire is replayed with the same key and skills in another order", async () => {
    const f = await seed();
    await db.insert(companySkills).values({ companyId: f.companyId, key: "triage-guide", slug: "triage-guide", name: "Triage", markdown: "# Triage" });
    await setPolicy(f, { experiments: { ...catalog, allowedSkillKeys: [SKILL, "triage-guide"] } });
    const input = hireInput(f, { desiredSkills: ["triage-guide", SKILL] });
    const first = await submit(f, f.manager.id, input);
    expect(first.params.desiredSkills).toEqual([SKILL, "triage-guide"]);
    expect((await submit(f, f.manager.id, input)).id).toBe(first.id);
    expect((await submit(f, f.manager.id, { ...input, desiredSkills: [SKILL, "triage-guide"] })).id).toBe(first.id);
    // A different set under the same key is still a conflict.
    await submit(f, f.manager.id, { ...input, desiredSkills: [SKILL] }, 409);
  });

  it("credits a retried withdrawal to the owner who authorized the policy revision, not the owner reading the list", async () => {
    // A post-commit withdrawal that did not happen is simulated by a policy revision written without the sweep.
    async function staleRevision(f: Fixture, authorizedBy: string) {
      const { revision, policy } = await getGovernancePolicy(db, f.companyId);
      await db.insert(governancePolicyRevisions).values({ companyId: f.companyId, revision: revision + 1, policy, authorizedBy,
        authorizedAt: new Date() });
    }
    const f = await seed();
    await setPolicy(f);
    const applied = await approveAndApply(f, await submit(f, f.manager.id, hireInput(f)));
    const saver = `saver-${f.companyId.slice(0, 8)}`;
    await db.insert(companyMemberships).values({ companyId: f.companyId, principalType: "user", principalId: saver, membershipRole: "owner" });
    await staleRevision(f, saver);
    expect((await agentRow(applied.result.agentId))!.status).toBe("pending_approval");
    // Another owner opens the request list: the retry rejects the hire, credited to the policy's owner.
    await expectStatus(f.ownerApi.get(`${f.base}/requests`), 200);
    expect((await agentRow(applied.result.agentId))!.status).toBe("terminated");
    const [hireApproval] = await db.select().from(approvals).where(eq(approvals.id, applied.result.approvalId));
    expect(hireApproval).toMatchObject({ status: "rejected", decidedByUserId: saver });
    const [audit] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, "governance.hire_withdrawn")));
    expect(audit).toMatchObject({ actorId: saver, details: { policyAuthorizedBy: saver, triggeredBy: f.owner } });

    // When the policy's owner is no longer an active owner, the triggering owner is credited (and recorded as such).
    const g = await seed();
    await setPolicy(g);
    const second = await approveAndApply(g, await submit(g, g.manager.id, hireInput(g)));
    const former = `former-${g.companyId.slice(0, 8)}`;
    await db.insert(companyMemberships).values({ companyId: g.companyId, principalType: "user", principalId: former, membershipRole: "owner",
      status: "suspended" });
    await staleRevision(g, former);
    await expectStatus(g.ownerApi.get(`${g.base}/requests`), 200);
    const [rejected] = await db.select().from(approvals).where(eq(approvals.id, second.result.approvalId));
    expect(rejected).toMatchObject({ status: "rejected", decidedByUserId: g.owner });
    const [fallback] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, g.companyId), eq(activityLog.action, "governance.hire_withdrawn")));
    expect(fallback).toMatchObject({ actorId: g.owner, details: { policyAuthorizedBy: former, triggeredBy: g.owner } });
  });

  it("reports a governed worker whose native hire payload the Board edited and resubmitted before approving", async () => {
    const f = await seed();
    await setPolicy(f);
    const applied = await approveAndApply(f, await submit(f, f.manager.id, hireInput(f)));
    const approvalId = applied.result.approvalId as string;
    const [card] = await db.select().from(approvals).where(eq(approvals.id, approvalId));
    // Native flow, unchanged: the Board requests a revision, resubmits an edited payload and approves it.
    await expectStatus(f.ownerApi.post(`/approvals/${approvalId}/request-revision`).send({ decisionNote: "edit" }), 200);
    const payload = card!.payload as Record<string, unknown>;
    await expectStatus(f.ownerApi.post(`/approvals/${approvalId}/resubmit`).send({ payload: { ...payload, budgetMonthlyCents: 0,
      runtimeConfig: { heartbeat: { enabled: true, intervalSec: 300 } } } }), 200);
    await expectStatus(f.ownerApi.post(`/approvals/${approvalId}/approve`).send({}), 200);
    const coverage = (await expectStatus(f.ownerApi.get(`${f.base}/capabilities`), 200)).coverage;
    const bypasses = coverage.actions.find((action: { key: string }) => action.key === "worker_creation").bypasses as string[];
    expect(bypasses.some(entry => entry.includes("request revision, then resubmit"))).toBe(true);
    const drift = bypasses.find(entry => entry.includes(applied.result.agentId) && entry.includes("no longer matches"));
    expect(drift).toBeDefined();
    expect(drift).toContain("budgetMonthlyCents");
    expect(drift).toContain("heartbeat");
  });

  it("reports a Board-resubmitted role change to ceo, which restores hiring authority despite the stored false", async () => {
    const f = await seed();
    await setPolicy(f);
    const applied = await approveAndApply(f, await submit(f, f.manager.id, hireInput(f)));
    const approvalId = applied.result.approvalId as string;
    const [card] = await db.select().from(approvals).where(eq(approvals.id, approvalId));
    await expectStatus(f.ownerApi.post(`/approvals/${approvalId}/request-revision`).send({ decisionNote: "edit" }), 200);
    await expectStatus(f.ownerApi.post(`/approvals/${approvalId}/resubmit`).send({ payload: { ...(card!.payload as Record<string, unknown>),
      role: "ceo" } }), 200);
    await expectStatus(f.ownerApi.post(`/approvals/${approvalId}/approve`).send({}), 200);
    const worker = (await agentRow(applied.result.agentId))!;
    expect(worker.role).toBe("ceo");
    expect((worker.permissions as Record<string, unknown>).canCreateAgents).toBe(false);
    const { governedWorkerBoundsDrift } = await import("../services/governance/hire-kinds.js");
    const [entry] = (await governedWorkerBoundsDrift(db, f.companyId)).filter(item => item.agentId === worker.id);
    expect(entry!.mismatches).toEqual(expect.arrayContaining(["role", "canCreateAgents"]));
  });

  it("withdraws a Board-edited card without agentId on a policy change and reports a worker created from it", async () => {
    const f = await seed();
    await setPolicy(f);
    const applied = await approveAndApply(f, await submit(f, f.manager.id, hireInput(f)));
    const approvalId = applied.result.approvalId as string;
    const [card] = await db.select().from(approvals).where(eq(approvals.id, approvalId));
    await expectStatus(f.ownerApi.post(`/approvals/${approvalId}/request-revision`).send({ decisionNote: "edit" }), 200);
    const { agentId: _agentId, ...withoutAgent } = card!.payload as Record<string, unknown>;
    await expectStatus(f.ownerApi.post(`/approvals/${approvalId}/resubmit`).send({ payload: withoutAgent }), 200);
    // The policy change withdraws the hire: the edited card is rejected too, so it can no longer create an unbounded agent.
    await setPolicy(f, { emergencyStop: true });
    expect((await agentRow(applied.result.agentId))!.status).toBe("terminated");
    const [rejected] = await db.select().from(approvals).where(eq(approvals.id, approvalId));
    expect(rejected).toMatchObject({ status: "rejected", decidedByUserId: f.owner });
    const [row] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, applied.id));
    expect(row!.applyResult).toMatchObject({ withdrawn: { reason: "policy_changed", approvalIds: [approvalId] } });
    expect(row!.applyResult).not.toHaveProperty("withdrawing");
    await expectStatus(f.ownerApi.post(`/approvals/${approvalId}/approve`).send({}), 422);

    // A worker created from such a card before any withdrawal carries the request id but is not the request's worker: reported.
    const [stray] = await db.insert(agents).values({ companyId: f.companyId, name: "Stray", status: "idle", adapterType: "gemini_local",
      metadata: { governanceRequestId: applied.id } }).returning();
    const { governedWorkerBoundsDrift } = await import("../services/governance/hire-kinds.js");
    expect((await governedWorkerBoundsDrift(db, f.companyId)).find(item => item.agentId === stray!.id))
      .toMatchObject({ requestId: applied.id, mismatches: ["unboundWorker"] });
  });

  it("resumes a withdrawal whose native rejection committed but whose outcome was not recorded", async () => {
    const f = await seed();
    await setPolicy(f);
    const applied = await approveAndApply(f, await submit(f, f.manager.id, hireInput(f)));
    // Simulated crash after step 2: the marker exists and the native rejection committed, but no outcome or audit row.
    const { createAgentLifecycle } = await import("../services/agent-lifecycle.js");
    await createAgentLifecycle(db).rejectHire(applied.result.agentId, f.owner, "simulated");
    const [before] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, applied.id));
    await db.update(governanceRequests).set({ applyResult: { ...(before!.applyResult as Record<string, unknown>),
      withdrawing: { at: new Date().toISOString(), policyRevision: before!.policyRevision + 1, decidedBy: f.owner } } })
      .where(eq(governanceRequests.id, applied.id));
    const { revision, policy } = await getGovernancePolicy(db, f.companyId);
    await db.insert(governancePolicyRevisions).values({ companyId: f.companyId, revision: revision + 1, policy, authorizedBy: f.owner,
      authorizedAt: new Date() });
    expect((await agentRow(applied.result.agentId))!.status).toBe("terminated");
    await expectStatus(f.ownerApi.get(`${f.base}/requests`), 200);
    const [row] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, applied.id));
    expect(row!.applyResult).toMatchObject({ withdrawn: { reason: "policy_changed" } });
    expect(row!.applyResult).not.toHaveProperty("withdrawing");
    const audits = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, "governance.hire_withdrawn")));
    expect(audits).toHaveLength(1);
    // Nothing more on the next read.
    await expectStatus(f.ownerApi.get(`${f.base}/requests`), 200);
    expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, "governance.hire_withdrawn"))))
      .toHaveLength(1);
  });

  it("never fails the policy save or the request list when the post-commit withdrawal sweep fails", async () => {
    const { withdrawStaleGovernedHiresSafely } = await import("../services/governance/hire-kinds.js");
    const broken = { select: () => { throw new Error("connection lost"); } } as unknown as typeof db;
    await expect(withdrawStaleGovernedHiresSafely(broken, randomUUID(), "owner")).resolves.toBe(0);
  });

  it("admits a claude_local hire with the native discovered model list, read outside the company lock", async () => {
    const f = await seed();
    const discovered = "claude-governance-discovered-1";
    const lockFree: boolean[] = [];
    // Native Claude discovery (GET /v1/models) against a local stub that records whether the company row lock is held.
    const server: Server = createServer(async (_req, res) => {
      try {
        await db.execute(sql`select id from companies where id = ${f.companyId} for update nowait`);
        lockFree.push(true);
      } catch {
        lockFree.push(false);
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: discovered, display_name: "Discovered" }] }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const saved = { key: process.env.ANTHROPIC_API_KEY, base: process.env.ANTHROPIC_BASE_URL };
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await setPolicy(f, { experiments: { allowedModels: [{ adapterType: "claude_local", model: discovered }], allowedSkillKeys: [SKILL] },
        hire: { ...hire, allowedAdapterTypes: ["claude_local"] } });
      // A distinct key per call defeats the native discovery cache, so submit and apply each discover.
      process.env.ANTHROPIC_API_KEY = `test-${randomUUID()}`;
      const submitted = await submit(f, f.manager.id, hireInput(f, { adapterType: "claude_local", model: discovered }));
      await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
      process.env.ANTHROPIC_API_KEY = `test-${randomUUID()}`;
      const applied = await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 200);
      expect(applied).toMatchObject({ state: "succeeded" });
      expect((await agentRow(applied.result.agentId))).toMatchObject({ adapterType: "claude_local", status: "pending_approval" });
      expect(lockFree).toEqual([true, true]);
    } finally {
      for (const [name, value] of [["ANTHROPIC_API_KEY", saved.key], ["ANTHROPIC_BASE_URL", saved.base]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      await new Promise(resolve => server.close(resolve));
    }
  });

  it("hires a Runner worker on a runtime another working agent already uses, and refuses runtimes nobody uses", async () => {
    const f = await seed();
    const discovered = "claude-governance-runner-1";
    const server: Server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ id: discovered, display_name: "Discovered" }] }));
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const saved = { key: process.env.ANTHROPIC_API_KEY, base: process.env.ANTHROPIC_BASE_URL };
    process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      await setPolicy(f, { experiments: { allowedModels: [{ adapterType: "paperclip_runner", model: discovered }], allowedSkillKeys: [SKILL] },
        hire: { ...hire, allowedAdapterTypes: ["paperclip_runner"] } });
      const runnerHire = (overrides: Record<string, unknown> = {}) =>
        hireInput(f, { adapterType: "paperclip_runner", provider: "acpx", acpxAgent: "claude", model: discovered, ...overrides });
      process.env.ANTHROPIC_API_KEY = `test-${randomUUID()}`;
      // A Runner hire names a supported runtime, and a working agent of the company must already use it.
      expect(code(await submit(f, f.manager.id, runnerHire({ provider: undefined, acpxAgent: undefined }), 422))).toBe("governance_hire_runtime_unsupported");
      expect(code(await submit(f, f.manager.id, runnerHire({ provider: "aws_agentcore", acpxAgent: undefined }), 422))).toBe("governance_hire_runtime_unsupported");
      expect(code(await submit(f, f.manager.id, runnerHire(), 422))).toBe("governance_hire_runtime_unavailable");
      // The proposer runs elsewhere (process): the runtime only has to be in use by some working agent.
      await db.insert(agents).values({ companyId: f.companyId, name: "Claude Runner", status: "idle", adapterType: "paperclip_runner",
        adapterConfig: { provider: "acpx", acpxAgent: "claude", model: "claude-source-model", acpxPermissionMode: "approve-reads",
          instructionsFilePath: "/never/inherited.md" },
        runtimeConfig: { heartbeat: { enabled: false, intervalSec: 0 } } });
      expect(code(await submit(f, f.manager.id, runnerHire({ provider: "codex", acpxAgent: undefined }), 422))).not.toBe("governance_hire_runtime_unsupported");
      const submitted = await submit(f, f.manager.id, runnerHire());
      expect(submitted.params).toMatchObject({ adapterType: "paperclip_runner", provider: "acpx", acpxAgent: "claude", model: discovered });
      await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
      const applied = await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 200);
      expect(applied).toMatchObject({ state: "succeeded" });
      const created = (await agentRow(applied.result.agentId))!;
      expect(created).toMatchObject({ adapterType: "paperclip_runner", status: "pending_approval", budgetMonthlyCents: 2500 });
      // The source's inheritable runner settings follow; its instructions path and everything else stay behind.
      expect(created.adapterConfig).toMatchObject({ provider: "acpx", acpxAgent: "claude", model: discovered, acpxPermissionMode: "approve-reads" });
      expect(created.adapterConfig).not.toHaveProperty("instructionsFilePath");
      expect((created.permissions as Record<string, unknown>).canCreateAgents).toBe(false);
    } finally {
      for (const [name, value] of [["ANTHROPIC_API_KEY", saved.key], ["ANTHROPIC_BASE_URL", saved.base]] as const) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      await new Promise(resolve => server.close(resolve));
    }
  });

  it("refuses budget 0 or over the cap, and roles, adapters, models, skills and managers outside the catalog", async () => {
    const f = await seed();
    await setPolicy(f);
    await submit(f, f.manager.id, hireInput(f, { budgetMonthlyCents: 0 }), 400);
    expect(code(await submit(f, f.manager.id, hireInput(f, { budgetMonthlyCents: 5001 }), 422))).toBe("governance_hire_budget");
    expect(code(await submit(f, f.manager.id, hireInput(f, { role: "designer" }), 422))).toBe("governance_hire_catalog");
    expect(code(await submit(f, f.manager.id, hireInput(f, { role: "ceo" }), 422))).toBe("governance_hire_catalog");
    expect(code(await submit(f, f.manager.id, hireInput(f, { adapterType: "codex_local", model: "gpt-6-sol" }), 422))).toBe("governance_hire_catalog");
    expect(code(await submit(f, f.manager.id, hireInput(f, { model: "gemini-2.5-flash" }), 422))).toBe("governance_hire_catalog");
    expect(code(await submit(f, f.manager.id, hireInput(f, { desiredSkills: ["release-notes"] }), 422))).toBe("governance_hire_catalog");
    // Manager: the proposer or its chain only.
    await submit(f, f.manager.id, hireInput(f, { reportsTo: f.outsider.id }), 404);
    await submit(f, f.manager.id, hireInput(f, { reportsTo: f.report.id }), 404);
    // Strict input: permissions, runtime or a pre-chosen id cannot be named.
    await submit(f, f.manager.id, { ...hireInput(f), permissions: { canCreateAgents: true } }, 400);
    await submit(f, f.manager.id, { ...hireInput(f), newAgentId: randomUUID() }, 400);
    // Missing hire caps, or a zero cap: hiring disabled.
    await setPolicy(f, { hire: undefined });
    expect(code(await submit(f, f.manager.id, hireInput(f), 403))).toBe("governance_hire_disabled");
    await setPolicy(f, { hire: { ...hire, maxActiveGovernedWorkers: 0 } });
    expect(code(await submit(f, f.manager.id, hireInput(f), 403))).toBe("governance_hire_disabled");
    await setPolicy(f, { experiments: undefined });
    expect(code(await submit(f, f.manager.id, hireInput(f), 403))).toBe("governance_agent_change_no_catalog");
    // A manager above the proposer is accepted.
    await setPolicy(f);
    await submit(f, f.manager.id, hireInput(f, { reportsTo: f.director.id }));
    // The owner may pre-authorize a hire in Policy autonomy only, and the cap budget must be positive.
    expect(governancePolicySchema.safeParse({ schemaVersion: 1, mode: "policy_autonomy", emergencyStop: false,
      autoApply: { kinds: ["worker_hire"] } }).success).toBe(true);
    expect(governancePolicySchema.safeParse({ schemaVersion: 1, mode: "approval", emergencyStop: false,
      autoApply: { kinds: ["worker_hire"] } }).success).toBe(false);
    expect(governancePolicySchema.safeParse({ schemaVersion: 1, mode: "approval", emergencyStop: false,
      hire: { ...hire, maxMonthlyBudgetCents: 0 } }).success).toBe(false);
  });

  it("enforces the active governed worker cap (open requests included) at proposal and apply, and the daily cap", async () => {
    const f = await seed();
    await setPolicy(f);
    const first = await submit(f, f.manager.id, hireInput(f));
    // The open request holds the only slot.
    expect(code(await submit(f, f.manager.id, hireInput(f, { name: "Second" }), 409))).toBe("governance_hire_worker_cap");
    const applied = await approveAndApply(f, first);
    // The pending worker counts.
    expect(code(await submit(f, f.manager.id, hireInput(f, { name: "Second" }), 409))).toBe("governance_hire_worker_cap");
    // A natively rejected hire frees the slot.
    await expectStatus(f.ownerApi.post(`/approvals/${applied.result.approvalId}/reject`).send({}), 200);
    expect((await agentRow(applied.result.agentId))!.status).toBe("terminated");
    const second = await submit(f, f.manager.id, hireInput(f, { name: "Second" }));
    await expectStatus(f.ownerApi.post(`/approvals/${second.approvalId}/approve`).send({}), 200);
    // A governed worker that appeared after approval is counted again at apply.
    await db.insert(agents).values({ companyId: f.companyId, name: "Late", status: "idle", adapterType: "process",
      metadata: { governanceRequestId: randomUUID() } });
    expect(code(await expectStatus(f.ownerApi.post(`${f.base}/requests/${second.id}/apply`), 409))).toBe("governance_hire_worker_cap");
    expect(await agentRow(second.params.newAgentId)).toBeUndefined();

    // Daily cap: one applied hire per day.
    const g = await seed();
    await setPolicy(g, { hire: { ...hire, maxActiveGovernedWorkers: 5, maxHiresPerDay: 1 } });
    await approveAndApply(g, await submit(g, g.manager.id, hireInput(g)));
    expect(code(await submit(g, g.manager.id, hireInput(g, { name: "Next" }), 409))).toBe("governance_hire_daily_limit");
  });

  it("rejects the pending native hire through the lifecycle when a policy change invalidates the governed hire", async () => {
    const f = await seed();
    await setPolicy(f);
    const applied = await approveAndApply(f, await submit(f, f.manager.id, hireInput(f)));
    const agentId = applied.result.agentId as string;
    await setPolicy(f, { emergencyStop: true });
    expect((await agentRow(agentId))).toMatchObject({ status: "terminated", lifecycleState: "rejected" });
    const [hireApproval] = await db.select().from(approvals).where(eq(approvals.id, applied.result.approvalId));
    expect(hireApproval).toMatchObject({ status: "rejected", decidedByUserId: f.owner });
    const [audit] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, "governance.hire_withdrawn")))
      .orderBy(desc(activityLog.createdAt)).limit(1);
    expect(audit).toMatchObject({ actorType: "user", actorId: f.owner, entityId: agentId });
    const [row] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, applied.id));
    expect(row!.applyResult).toMatchObject({ agentId, withdrawn: { reason: "policy_changed" } });
    // A second save finds nothing more to withdraw.
    await setPolicy(f);
    expect(await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId), eq(activityLog.action, "governance.hire_withdrawn"))))
      .toHaveLength(1);
  });

  it("isolates companies and stays dormant when governance is disabled or observing", async () => {
    const f = await seed();
    const other = await seed();
    await setPolicy(f);
    await setPolicy(other);
    // A manager from another company is not found.
    await submit(f, f.manager.id, hireInput(f, { reportsTo: other.manager.id }), 404);
    const submitted = await submit(f, f.manager.id, hireInput(f));
    await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
    // The other company's owner can neither apply nor decide it.
    await expectStatus(other.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 403);
    expect(await agentRow(submitted.params.newAgentId)).toBeUndefined();

    await setPolicy(f, { mode: "disabled" });
    await submit(f, f.manager.id, hireInput(f), 403);
    await setPolicy(f, { mode: "observe" });
    await submit(f, f.manager.id, hireInput(f), 403);
    // The approved request was closed by the policy saves and cannot be applied.
    await setPolicy(f);
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 409);
    expect(await agentRow(submitted.params.newAgentId)).toBeUndefined();
  });
});
