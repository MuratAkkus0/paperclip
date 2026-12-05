import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { activityLog, agents, companies, companyMemberships, createDb, governanceRequests, heartbeatRuns, issues } from "@paperclipai/db";
import { governanceHistorySchema, type GovernanceHistory, type GovernanceHistoryEntry, type GovernancePolicy } from "@paperclipai/shared";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { governanceRoutes } from "../routes/governance.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

/** Searchable, filterable audit log on the existing history endpoint (spec section 14). */
describe("governance history audit-log filters", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-history-filters-");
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
    await db.insert(companies).values({ id: companyId, name, issuePrefix: `F${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    const [proposer] = await db.insert(agents).values({ companyId, name: "Proposer", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
    const [worker] = await db.insert(agents).values({ companyId, name: "Worker", status: "idle", adapterType: "process", runtimeConfig: off })
      .returning();
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db), errorHandler);
      return request(app);
    };
    const [proposerRun] = await db.insert(heartbeatRuns).values({ companyId, agentId: proposer!.id, status: "running" }).returning();
    const { revision } = await getGovernancePolicy(db, companyId);
    await saveGovernancePolicy(db, { companyId, userId: owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "observe", emergencyStop: false } as GovernancePolicy });
    return {
      companyId, owner, proposer: proposer!, worker: worker!, api, base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
      agentApi: api({ type: "agent", agentId: proposer!.id, runId: proposerRun!.id, companyId, source: "agent_jwt" } as Request["actor"]),
    };
  }
  type Fixture = Awaited<ReturnType<typeof seedCompany>>;

  async function expectStatus(pending: request.Test, status: number) {
    const response = await pending;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }

  async function governed(f: Fixture, values: Partial<typeof governanceRequests.$inferInsert> & { action: typeof governanceRequests.$inferInsert["action"] }) {
    const createdAt = values.createdAt ?? new Date((values.appliedAt ?? values.invalidatedAt ?? new Date()).getTime() - HOUR);
    return (await db.insert(governanceRequests).values({
      companyId: f.companyId, agentId: f.proposer.id, actionHash: randomUUID(), idempotencyKey: randomUUID(), policyRevision: 1,
      expiresAt: new Date(createdAt.getTime() + DAY), targetType: "agent", params: {}, paramsHash: randomUUID(), createdAt, ...values,
    }).returning())[0]!;
  }

  const range = `from=${ago(10 * DAY).toISOString()}&to=${new Date(now + 60_000).toISOString()}`;

  async function history(f: Fixture, query: Record<string, string> = {}, status = 200): Promise<GovernanceHistory> {
    const params = new URLSearchParams(query);
    const body = await expectStatus(f.ownerApi.get(`${f.base}/history?${range}&${params.toString()}`), status);
    return status === 200 ? governanceHistorySchema.parse(body) : body;
  }

  const ids = (h: GovernanceHistory) => h.entries.map(entryId);
  const entryId = (item: GovernanceHistoryEntry) => item.type === "request" ? item.request.id : item.activity.id;

  /** A company with applied, invalidated, system-origin requests, native activity and two real denied writes. */
  async function seedAudit() {
    const f = await seedCompany("History filters");
    const applied = await governed(f, { action: "agent_set_model", targetId: f.worker.id, appliedAt: ago(5 * DAY), appliedByType: "user",
      appliedById: f.owner, params: { model: "model-b", reason: "Faster code reviews" } });
    const invalidated = await governed(f, { action: "agent_set_skills", targetId: f.worker.id, invalidatedAt: ago(4 * DAY),
      applyResult: { invalidated: "policy_changed" }, params: { desiredSkills: ["x"], reason: "Narrow the skill set" } });
    const routineId = randomUUID();
    const systemReq = await governed(f, { action: "routine_pause", origin: "system", targetType: "routine", targetId: routineId,
      appliedAt: ago(3 * DAY), appliedByType: "system", appliedById: "experiment-evaluator", params: { summary: "Evaluator stop" } });
    const [updated] = await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: f.owner, action: "agent.updated",
      entityType: "agent", entityId: f.worker.id, details: { governanceRequestId: applied.id, model: "model-b" }, createdAt: ago(5 * DAY) }).returning();
    const [agentAct] = await db.insert(activityLog).values({ companyId: f.companyId, actorType: "agent", actorId: f.proposer.id,
      agentId: f.proposer.id, action: "governance.request_submitted", entityType: "agent", entityId: f.worker.id,
      details: { requestId: applied.id, summary: "Proposed 100%_off model swap" }, createdAt: ago(5 * DAY + HOUR) }).returning();
    // Real refusals through the audited routes: an agent may not change policy; a wrong revision conflicts for the owner.
    const { revision } = await getGovernancePolicy(db, f.companyId);
    const policy = { schemaVersion: 1, mode: "observe", emergencyStop: false };
    await expectStatus(f.agentApi.patch(f.base).send({ expectedRevision: revision, policy }), 403);
    await expectStatus(f.ownerApi.patch(f.base).send({ expectedRevision: revision + 5, policy }), 409);
    return { f, applied, invalidated, systemReq, routineId, updated: updated!, agentAct: agentAct! };
  }

  it("filters by actor type and actor id across requests and activity", async () => {
    const { f, applied, invalidated, systemReq, agentAct } = await seedAudit();
    const all = await history(f);
    expect(all.filters).toEqual({});

    const agentRows = await history(f, { actorType: "agent" });
    expect(agentRows.filters).toEqual({ actorType: "agent" });
    // Requests proposed by the agent (origin agent), its own activity and its denied write; never system or owner-only rows.
    expect(ids(agentRows)).toEqual(expect.arrayContaining([applied.id, invalidated.id, agentAct.id]));
    expect(ids(agentRows)).not.toContain(systemReq.id);
    for (const item of agentRows.entries) if (item.type === "activity") expect(item.activity.actorType).toBe("agent");
    expect(agentRows.entries.some(item => item.type === "activity" && item.activity.action === "governance.request_denied")).toBe(true);

    const system = await history(f, { actorType: "system" });
    expect(ids(system).filter(id => id === systemReq.id)).toHaveLength(1);
    expect(system.entries.filter(item => item.type === "request").map(item => entryId(item))).toEqual([systemReq.id]);
    const systemById = await history(f, { actorType: "system", actorId: "experiment-evaluator" });
    expect(systemById.entries.map(entryId)).toEqual([systemReq.id]);

    const owner = await history(f, { actorType: "user", actorId: f.owner });
    expect(ids(owner)).toContain(applied.id);
    expect(ids(owner)).not.toContain(invalidated.id);
    for (const item of owner.entries) {
      if (item.type === "request") expect(item.request.appliedBy).toEqual({ type: "user", id: f.owner });
      else expect(item.activity).toMatchObject({ actorType: "user", actorId: f.owner });
    }
    // actorId alone matches the proposer or the applier.
    const byProposer = await history(f, { actorId: f.proposer.id });
    expect(ids(byProposer)).toEqual(expect.arrayContaining([applied.id, invalidated.id, agentAct.id]));
    expect(ids(byProposer)).not.toContain(systemReq.id);
    expect((await history(f, { actorId: "nobody" })).entries).toEqual([]);
  });

  it("filters by action, entity, agent and outcome, and lists denied attempts", async () => {
    const { f, applied, invalidated, systemReq, routineId, updated, agentAct } = await seedAudit();
    expect(ids(await history(f, { action: "agent_set_model" }))).toEqual([applied.id]);
    expect(ids(await history(f, { action: "agent.updated" }))).toEqual([updated.id]);

    const routine = await history(f, { entityType: "routine" });
    expect(ids(routine)).toEqual([systemReq.id]);
    expect(ids(await history(f, { entityType: "routine", entityId: routineId }))).toEqual([systemReq.id]);
    const workerEntity = await history(f, { entityId: f.worker.id });
    expect(ids(workerEntity).sort()).toEqual([applied.id, invalidated.id, updated.id, agentAct.id].sort());

    // agentId: requests of that agent or targeting it, activity recorded for, by or about it.
    const worker = await history(f, { agentId: f.worker.id });
    expect(ids(worker).sort()).toEqual([applied.id, invalidated.id, updated.id, agentAct.id].sort());
    const proposer = await history(f, { agentId: f.proposer.id });
    expect(ids(proposer)).toEqual(expect.arrayContaining([applied.id, invalidated.id, systemReq.id, agentAct.id]));

    const appliedOnly = await history(f, { outcome: "applied" });
    expect(ids(appliedOnly).sort()).toEqual([applied.id, systemReq.id].sort());
    expect(appliedOnly.entries.every(item => item.type === "request" && item.request.outcome === "applied")).toBe(true);
    const invalidatedOnly = await history(f, { outcome: "invalidated" });
    expect(invalidatedOnly.entries.map(item => item.type === "request" ? item.request.state : "activity")).toEqual(["policy_changed"]);

    const denied = await history(f, { outcome: "denied" });
    const deniedRows = denied.entries.flatMap(item => item.type === "activity" ? [item.activity] : []);
    expect(deniedRows).toHaveLength(denied.entries.length);
    expect(deniedRows.map(row => row.action)).toEqual(["governance.request_denied", "governance.request_denied"]);
    expect(deniedRows.map(row => [row.actorType, row.details?.status]).sort()).toEqual([["agent", 403], ["user", 409]]);
    expect(deniedRows.find(row => row.actorType === "agent")).toMatchObject({ actorId: f.proposer.id, details: { attempt: "policy_update" } });
    // Combined with AND: the agent's denials only.
    const agentDenied = await history(f, { outcome: "denied", actorType: "agent", agentId: f.proposer.id });
    expect(agentDenied.entries).toHaveLength(1);
    expect(ids(await history(f, { outcome: "denied", action: "agent_set_model" }))).toEqual([]);
  });

  it("searches action, state and reason text case-insensitively with literal wildcards", async () => {
    const { f, applied, invalidated, systemReq, agentAct } = await seedAudit();
    expect(ids(await history(f, { q: "FASTER code" }))).toEqual([applied.id]);
    expect(ids(await history(f, { q: "policy_changed" }))).toEqual([invalidated.id]);
    expect(ids(await history(f, { q: "evaluator STOP" }))).toEqual([systemReq.id]);
    const denials = await history(f, { q: "request_denied" });
    expect(denials.entries).toHaveLength(2);
    // Denied rows are searchable by their attempt and reason text.
    expect((await history(f, { q: "policy_update" })).entries.map(item => item.type === "activity" ? item.activity.action : ""))
      .toEqual(["governance.request_denied", "governance.request_denied"]);
    // % and _ are literal characters, never wildcards; quotes and backslashes are plain text.
    expect(ids(await history(f, { q: "100%_off" }))).toEqual([agentAct.id]);
    expect(ids(await history(f, { q: "%" }))).toEqual([agentAct.id]);
    expect(ids(await history(f, { q: "_" })).length).toBeGreaterThan(0);
    expect((await history(f, { q: "x'; drop table activity_log; --" })).entries).toEqual([]);
    expect((await history(f, { q: "\\" })).entries).toEqual([]);
    expect((await db.select().from(activityLog)).length).toBeGreaterThan(0);
    // Bounded input.
    await history(f, { q: "a".repeat(101) }, 400);
    await history(f, { q: "   " }, 400);
    await history(f, { actorType: "robot" }, 400);
    await history(f, { outcome: "pending" }, 400);
    await history(f, { agentId: "not-a-uuid" }, 400);
    await history(f, { action: "Agent Set Model" }, 400);
    await history(f, { entityType: "a.b" }, 400);
    await history(f, { unknown: "x" }, 400);
  });

  it("paginates filtered results by cursor without gaps or duplicates and keeps the 31-day bound", async () => {
    const f = await seedCompany("History filters pagination");
    const shared = ago(2 * DAY);
    for (let i = 0; i < 5; i += 1)
      await governed(f, { action: "agent_reinstate", targetId: f.worker.id, appliedAt: shared, appliedByType: "user", appliedById: f.owner,
        params: { reason: `Reinstate batch ${i}` } });
    for (let i = 0; i < 4; i += 1)
      await governed(f, { action: "agent_soft_retire", targetId: f.worker.id, appliedAt: ago((3 + i) * DAY), appliedByType: "user",
        appliedById: f.owner, params: { reason: `Retire batch ${i}` } });
    await db.insert(activityLog).values(Array.from({ length: 3 }, (_, i) => ({ companyId: f.companyId, actorType: "user", actorId: f.owner,
      action: "governance.request_applied", entityType: "agent", entityId: f.worker.id, details: { summary: `batch note ${i}` },
      createdAt: shared })));

    const filter = { q: "batch", entityId: f.worker.id };
    const all = await history(f, { ...filter, limit: "50" });
    expect(all.entries).toHaveLength(12);
    expect(all.nextCursor).toBeNull();
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: GovernanceHistory = await history(f, { ...filter, limit: "5", ...(cursor ? { cursor } : {}) });
      expect(page.entries.length).toBeLessThanOrEqual(5);
      expect(page.filters).toEqual(filter);
      seen.push(...ids(page));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(pages).toBe(3);
    expect(seen).toEqual(ids(all));
    expect(new Set(seen).size).toBe(12);
    // A narrower filter pages through its own subset.
    const retire = await history(f, { action: "agent_soft_retire", limit: "3" });
    expect(retire.entries).toHaveLength(3);
    const rest = await history(f, { action: "agent_soft_retire", limit: "3", cursor: retire.nextCursor! });
    expect(rest.entries).toHaveLength(1);
    expect(rest.nextCursor).toBeNull();
    // The period bound still applies with filters.
    await expectStatus(f.ownerApi.get(`${f.base}/history?from=${ago(40 * DAY).toISOString()}&to=${new Date(now).toISOString()}&q=batch`), 400);
  });

  it("never matches withheld data of redacted entries, refuses agents and isolates companies", async () => {
    const f = await seedCompany("History filters privacy");
    const other = await seedCompany("History filters other");
    const [hidden] = await db.insert(issues).values({ companyId: f.companyId, title: "Private chat", status: "todo",
      assigneeAgentId: f.worker.id, originKind: "responsibility_dashboard", originId: "someone-else" }).returning();
    const [visible] = await db.insert(issues).values({ companyId: f.companyId, title: "Visible", status: "todo",
      assigneeAgentId: f.worker.id, originKind: "manual" }).returning();
    const hiddenReq = await governed(f, { action: "issue_transfer", targetType: "issue", targetId: hidden!.id, issueId: hidden!.id,
      appliedAt: ago(DAY), appliedByType: "user", appliedById: f.owner, params: { issueId: hidden!.id, toAgentId: f.worker.id, reason: "Secretplan move" } });
    const visibleReq = await governed(f, { action: "issue_transfer", targetType: "issue", targetId: visible!.id, issueId: visible!.id,
      appliedAt: ago(DAY), appliedByType: "user", appliedById: f.owner, params: { issueId: visible!.id, reason: "Secretplan visible" } });
    const [hiddenAct] = await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: f.owner,
      action: "governance.request_applied", entityType: "issue", entityId: hidden!.id,
      details: { requestId: hiddenReq.id, summary: "Secretplan details" }, createdAt: ago(DAY) }).returning();
    // A credential-shaped value is removed by the sanitizer and therefore never matched.
    await db.insert(activityLog).values({ companyId: f.companyId, actorType: "user", actorId: f.owner, action: "governance.policy_revised",
      entityType: "company", entityId: f.companyId, details: { reason: "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" }, createdAt: ago(DAY) });
    // The other company holds a matching row of its own.
    const otherReq = await governed(other, { action: "issue_transfer", targetType: "agent", targetId: other.worker.id, appliedAt: ago(DAY),
      appliedByType: "user", appliedById: other.owner, params: { reason: "Secretplan elsewhere" } });

    // Without filters the hidden entries are listed, redacted.
    const unfiltered = await history(f);
    expect(unfiltered.entries.find(item => entryId(item) === hiddenReq.id)).toMatchObject({ request: { redacted: true, params: null } });
    expect(unfiltered.entries.find(item => entryId(item) === hiddenAct.id)).toMatchObject({ activity: { redacted: true, details: null } });

    // Text in withheld params/details never matches; only the visible entry does.
    const search = await history(f, { q: "secretplan" });
    expect(ids(search)).toEqual([visibleReq.id]);
    expect(JSON.stringify(search)).not.toContain("Private chat");
    // The kind and state of a redacted entry stay searchable (they are shown).
    expect(ids(await history(f, { q: "issue_transfer" })).sort()).toEqual([hiddenReq.id, visibleReq.id].sort());
    // A withheld task id is never matched by entityId; a readable one is.
    expect((await history(f, { entityId: hidden!.id })).entries).toEqual([]);
    expect(ids(await history(f, { entityId: visible!.id }))).toEqual([visibleReq.id]);
    // Sanitized credential text is not searchable.
    expect((await history(f, { q: "sk-ant-api03" })).entries).toEqual([]);

    // Agents never read history, with or without filters; refusal precedes query validation.
    await expectStatus(f.agentApi.get(`${f.base}/history?q=secretplan`), 403);
    await expectStatus(f.agentApi.get(`${f.base}/history?q=${"a".repeat(500)}`), 403);
    // Other companies' owners are refused; each company's filters see only its own rows.
    await expectStatus(other.ownerApi.get(`${f.base}/history?q=secretplan`), 403);
    const otherSession = other.api({ type: "board", userId: other.owner, source: "session", companyIds: [other.companyId] } as Request["actor"]);
    await expectStatus(otherSession.get(`${f.base}/history?outcome=denied`), 403);
    const otherSearch = await history(other, { q: "secretplan" });
    expect(ids(otherSearch)).toEqual([otherReq.id]);
    expect(ids(await history(f, { q: "elsewhere" }))).toEqual([]);
    expect(JSON.stringify(otherSearch)).not.toContain(hiddenReq.id);
  });

  it("never lets withheld text shape the cursor or the page size (no search oracle)", async () => {
    const f = await seedCompany("History filters oracle");
    const [hidden] = await db.insert(issues).values({ companyId: f.companyId, title: "Private chat", status: "todo",
      assigneeAgentId: f.worker.id, originKind: "responsibility_dashboard", originId: "someone-else" }).returning();
    const visibleReq = await governed(f, { action: "agent_reinstate", targetId: f.worker.id, appliedAt: ago(2 * DAY), appliedByType: "user",
      appliedById: f.owner, params: { reason: "Oracle visible note" } });
    // An older redacted request whose withheld reason is toggled between matching and not matching the search term.
    const olderHidden = await governed(f, { action: "issue_transfer", targetType: "issue", targetId: hidden!.id, issueId: hidden!.id,
      appliedAt: ago(3 * DAY), appliedByType: "user", appliedById: f.owner, params: { issueId: hidden!.id, reason: "Oracle secret" } });
    const strip = (h: GovernanceHistory) => ({ entries: h.entries, nextCursor: h.nextCursor });

    const matching = await history(f, { q: "oracle", limit: "1" });
    expect(ids(matching)).toEqual([visibleReq.id]);
    expect(matching.nextCursor).toBeNull();
    await db.update(governanceRequests).set({ params: { issueId: hidden!.id, reason: "Nothing here" } })
      .where(eq(governanceRequests.id, olderHidden.id));
    expect(strip(await history(f, { q: "oracle", limit: "1" }))).toEqual(strip(matching));
    // A longer guess of the withheld text gives the same answer as a wrong one.
    expect(strip(await history(f, { q: "oracle s", limit: "1" }))).toEqual({ entries: [], nextCursor: null });

    // Many newer redacted matches never yield an empty page with a cursor; the scan reaches the visible entry.
    for (let i = 0; i < 40; i += 1)
      await governed(f, { action: "issue_transfer", targetType: "issue", targetId: hidden!.id, issueId: hidden!.id,
        appliedAt: ago(DAY - i * 60_000), appliedByType: "user", appliedById: f.owner, params: { reason: `Oracle hidden ${i}` } });
    const newerHidden = await history(f, { q: "oracle", limit: "1" });
    expect(ids(newerHidden)).toEqual([visibleReq.id]);
    expect(newerHidden.nextCursor).toBeNull();
    // entityId of a withheld task: nothing, and no cursor that would encode a withheld row's id or time.
    expect(strip(await history(f, { entityId: hidden!.id, limit: "1" }))).toEqual({ entries: [], nextCursor: null });
    // The cursor of a full page names the last visible entry, and the next page continues after it.
    await governed(f, { action: "agent_reinstate", targetId: f.worker.id, appliedAt: ago(DAY / 2), appliedByType: "user",
      appliedById: f.owner, params: { reason: "Oracle second visible" } });
    const first = await history(f, { q: "oracle", limit: "1" });
    expect(first.entries).toHaveLength(1);
    expect(first.nextCursor).not.toBeNull();
    const decoded = Buffer.from(first.nextCursor!, "base64url").toString("utf8");
    expect(decoded.endsWith(`|${entryId(first.entries[0]!)}`)).toBe(true);
    const second = await history(f, { q: "oracle", limit: "1", cursor: first.nextCursor! });
    expect(strip(second)).toEqual(strip(newerHidden));
  });

  it("matches q only on the displayed text and filters plugin-recorded activity", async () => {
    const f = await seedCompany("History filters display");
    const long = `${"a".repeat(10)}Headterm${"b".repeat(330)}Tailterm`;
    const req = await governed(f, { action: "agent_reinstate", targetId: f.worker.id, appliedAt: ago(DAY), appliedByType: "user",
      appliedById: f.owner, params: { reason: long } });
    expect(ids(await history(f, { q: "headterm" }))).toEqual([req.id]);
    // Past the 300-character cut the entry shows, the text is not matched.
    expect((await history(f, { q: "tailterm" })).entries).toEqual([]);

    const [pluginRow] = await db.insert(activityLog).values({ companyId: f.companyId, actorType: "plugin", actorId: "plugin-x",
      action: "approval.created", entityType: "approval", entityId: randomUUID(), details: { type: "hire_agent" }, createdAt: ago(DAY) }).returning();
    const plugin = await history(f, { actorType: "plugin" });
    expect(ids(plugin)).toEqual([pluginRow!.id]);
    expect(ids(await history(f, { actorType: "plugin", actorId: "plugin-x" }))).toEqual([pluginRow!.id]);
    expect(ids(await history(f, { actorType: "user" }))).not.toContain(pluginRow!.id);
  });

  it("refuses filtered reads while governance is disabled", async () => {
    const f = await seedCompany("History filters disabled");
    await history(f, { outcome: "denied" });
    const { revision } = await getGovernancePolicy(db, f.companyId);
    await saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "disabled", emergencyStop: false } as GovernancePolicy });
    await expectStatus(f.ownerApi.get(`${f.base}/history?outcome=denied&q=x`), 403);
  });
});
