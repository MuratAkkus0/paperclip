import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import {
  activityLog, agents, companies, companyMemberships, costEvents, createDb, heartbeatRuns, routines, routineTriggers,
  userWorkspacePreferences,
} from "@paperclipai/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { governanceRoutes } from "../routes/governance.js";
import { saveGovernancePolicy } from "../services/governance/policy.js";
import { GOVERNANCE_STARTER_ORIGIN } from "../services/governance/starter-routines.js";
import { issueService } from "../services/issues.js";
import { routineService } from "../services/routines.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("governance phase 2: capabilities, owner summary and starter routines", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-phase2-");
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
    await db.insert(companies).values({ id: companyId, name: "Phase 2 fixture", issuePrefix: `P${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: owner, membershipRole: "owner" },
      { companyId, principalType: "user", principalId: member, membershipRole: "member" },
    ]);
    const timer = (extra: Record<string, unknown> = {}) => ({ heartbeat: { enabled: true, intervalSec: 300, ...extra } });
    const [risky, guarded, runner, paused, quiet] = await db.insert(agents).values([
      { companyId, name: "A risky", status: "idle", adapterType: "claude_local", runtimeConfig: timer(),
        adapterConfig: { model: "claude-sonnet", env: { API_TOKEN: "secret-value" }, paperclipSkillSync: { desiredSkills: ["missing-skill"] } } },
      { companyId, name: "B guarded", status: "idle", adapterType: "claude_local", runtimeConfig: timer({ skipTimerWhenNoActionableWork: true }) },
      { companyId, name: "C runner", status: "idle", adapterType: "paperclip_runner", runtimeConfig: timer() },
      { companyId, name: "D paused", status: "paused", adapterType: "claude_local", runtimeConfig: timer() },
      { companyId, name: "E quiet", status: "idle", adapterType: "process", runtimeConfig: { model: "runtime-model", heartbeat: { enabled: false } } },
      { companyId, name: "F paused runner", status: "paused", adapterType: "paperclip_runner", runtimeConfig: timer() },
    ]).returning();
    return { companyId, owner, member, risky, guarded, runner, paused, quiet };
  }

  const api = (actor: Request["actor"]) => {
    const app = express();
    app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
    app.use(governanceRoutes(db), errorHandler);
    return request(app);
  };
  const board = (userId: string, companyIds: string[]) => api({ type: "board", userId, source: "session", companyIds } as Request["actor"]);
  const agentApi = (agentId: string, companyId: string) => api({ type: "agent", agentId, companyId, source: "agent_jwt" } as Request["actor"]);
  const enable = (companyId: string, userId: string) => saveGovernancePolicy(db, {
    companyId, userId, expectedRevision: 0, policy: { schemaVersion: 1, mode: "observe", emergencyStop: false },
  });

  it("guards capability and summary reads, refuses them while disabled and never returns configuration", async () => {
    const f = await seed();
    const base = `/companies/${f.companyId}/governance`;
    const owner = board(f.owner, [f.companyId]);
    for (const path of ["capabilities", "summary"]) {
      await owner.get(`${base}/${path}`).expect(403);
      await agentApi(f.risky.id, f.companyId).get(`${base}/${path}`).expect(403);
      await board(f.member, [f.companyId]).get(`${base}/${path}`).expect(403);
    }
    await enable(f.companyId, f.owner);
    for (const path of ["capabilities", "summary"]) {
      await agentApi(f.risky.id, f.companyId).get(`${base}/${path}`).expect(403);
      await board(f.member, [f.companyId]).get(`${base}/${path}`).expect(403);
    }
    const other = await seed();
    await board(f.owner, [f.companyId]).get(`/companies/${other.companyId}/governance/capabilities`).expect(403);

    const now = new Date();
    await db.insert(heartbeatRuns).values([
      { companyId: f.companyId, agentId: f.risky.id, status: "succeeded", startedAt: now },
      { companyId: f.companyId, agentId: f.risky.id, status: "timed_out", startedAt: now },
      { companyId: f.companyId, agentId: f.risky.id, status: "cancelled", startedAt: now },
    ]);
    await db.insert(costEvents).values([
      { companyId: f.companyId, agentId: f.risky.id, provider: "anthropic", biller: "anthropic", billingType: "metered_api",
        model: "claude-sonnet", costCents: 120, occurredAt: now },
      { companyId: f.companyId, agentId: f.risky.id, provider: "anthropic", biller: "anthropic", billingType: "metered_api",
        costStatus: "unpriced", model: "claude-sonnet", costCents: 0, occurredAt: now },
    ]);

    const response = await owner.get(`${base}/capabilities`).expect(200);
    const serialized = JSON.stringify(response.body);
    for (const forbiddenKey of ["adapterConfig", "runtimeConfig", "\"env\"", "secret-value", "API_TOKEN", "paperclipSkillSync"])
      expect(serialized).not.toContain(forbiddenKey);
    const byName = Object.fromEntries((response.body.agents as Array<{ name: string }>).map(row => [row.name, row])) as Record<string, any>;
    expect(byName["A risky"].timerHeartbeat.classification).toBe("idle_llm_risk");
    expect(byName["B guarded"].timerHeartbeat.classification).toBe("timer_guarded");
    expect(byName["C runner"].timerHeartbeat.classification).toBe("inert_config");
    expect(byName["D paused"].timerHeartbeat.classification).toBe("off");
    expect(byName["E quiet"].timerHeartbeat.classification).toBe("off");
    expect(byName["F paused runner"].timerHeartbeat.classification).toBe("off");
    expect(byName["A risky"]).toMatchObject({
      model: "claude-sonnet", skills: [{ key: "missing-skill", name: null, resolved: false }],
      runs: { windowDays: 30, sampleSize: 3, succeeded: 1, failed: 1, other: 1 },
      cost: { costCents: 120, eventCount: 2, unpricedEventCount: 1, completeness: "partial" },
    });
    expect(byName["E quiet"].model).toBe("runtime-model");
    expect(byName["B guarded"].model).toBeNull();
    expect(byName["B guarded"].cost).toMatchObject({ costCents: null, eventCount: 0, completeness: "unknown" });
    expect(byName["B guarded"].runs).toMatchObject({ sampleSize: 0 });

    // The read changes nothing.
    const [after] = await db.select().from(agents).where(eq(agents.id, f.risky.id));
    expect(after.runtimeConfig).toEqual(f.risky.runtimeConfig);
    expect(after.adapterConfig).toEqual(f.risky.adapterConfig);

    const summary = await owner.get(`${base}/summary`).expect(200);
    expect(summary.body).toMatchObject({
      mode: "observe", emergencyStop: false,
      cost: { knownSpendCents: 120, eventCount: 2, unpricedEventCount: 1, complete: false },
      blocked: { total: 0, truncated: false, rows: [] }, requests: [], recovery: [], decisions: [],
    });
    const blockedIssue = await issueService(db).create(f.companyId, { title: "Waiting without a path", status: "blocked", assigneeAgentId: f.quiet.id });
    const withBlocked = await owner.get(`${base}/summary`).expect(200);
    expect(withBlocked.body.blocked).toMatchObject({ total: 1, truncated: false, rows: [{ issueId: blockedIssue.id, state: expect.any(String), reason: expect.any(String), action: expect.any(String) }] });
    // A member without the owner role cannot read this summary either way.
    await board(f.member, [f.companyId]).get(`${base}/summary`).expect(403);
    const range = (Date.parse(summary.body.range.to) - Date.parse(summary.body.range.from)) / 86_400_000;
    expect(range).toBeCloseTo(7, 5);
    await owner.get(`${base}/summary`).query({ from: "2026-01-01T00:00:00.000Z", to: "2026-03-01T00:00:00.000Z" }).expect(400);
    await owner.get(`${base}/summary`).query({ from: "2026-03-01T00:00:00.000Z", to: "2026-01-01T00:00:00.000Z" }).expect(400);
    await owner.get(`${base}/summary`).query({ from: "yesterday" }).expect(400);
    const empty = await owner.get(`${base}/summary`)
      .query({ from: "2020-01-01T00:00:00.000Z", to: "2020-01-08T00:00:00.000Z" }).expect(200);
    expect(empty.body.cost).toMatchObject({ knownSpendCents: null, eventCount: 0, complete: false });
  });

  it("installs starter routines paused with a disabled schedule, idempotently and owner-only", async () => {
    const f = await seed();
    const base = `/companies/${f.companyId}/governance/starter-routines`;
    const owner = board(f.owner, [f.companyId]);
    await agentApi(f.risky.id, f.companyId).get(base).expect(403);
    await board(f.member, [f.companyId]).get(base).expect(403);
    await agentApi(f.risky.id, f.companyId).post(`${base}/daily_summary`).send({}).expect(403);
    await board(f.member, [f.companyId]).post(`${base}/daily_summary`).send({}).expect(403);

    // Listing and installing work while governance is disabled; nothing is activated.
    const listed = await owner.get(base).expect(200);
    expect(listed.body).toHaveLength(6);
    expect(listed.body[0]).toMatchObject({ timezone: "Europe/Berlin", timezoneSource: "default", installed: false, routineId: null });
    for (const template of listed.body as Array<{ cronExpression: string; catchUpPolicy: string; description: string }>) {
      const hour = Number(template.cronExpression.split(" ")[1]);
      expect(hour < 1 || hour > 3).toBe(true);
      expect(template.catchUpPolicy).toBe("skip_missed");
      expect(template.description).not.toMatch(/\{\{/);
    }
    await db.insert(userWorkspacePreferences).values({ userId: f.owner, timeZone: "America/New_York" });
    await owner.post(`${base}/not_a_template`).send({}).expect(400);
    await owner.post(`${base}/daily_summary`).send({ assigneeAgentId: "nope" }).expect(400);

    const installed = await owner.post(`${base}/daily_summary`).send({ assigneeAgentId: f.risky.id }).expect(201);
    expect(installed.body).toMatchObject({ key: "daily_summary", routineStatus: "paused", triggerEnabled: false, timezone: "America/New_York" });
    const [routine] = await db.select().from(routines).where(eq(routines.id, installed.body.routineId));
    expect(routine).toMatchObject({
      companyId: f.companyId, status: "paused", originKind: GOVERNANCE_STARTER_ORIGIN, originId: "daily_summary",
      assigneeAgentId: f.risky.id, concurrencyPolicy: "skip_if_active", catchUpPolicy: "skip_missed",
      activityGatePolicy: "require_external_activity", activityGateScope: "company", responsibleUserId: f.owner,
    });
    const triggers = await db.select().from(routineTriggers).where(eq(routineTriggers.routineId, routine.id));
    expect(triggers).toHaveLength(1);
    expect(triggers[0]).toMatchObject({ kind: "schedule", enabled: false, archived: false, timezone: "America/New_York", cronExpression: "0 18 * * 1-5" });

    const second = await owner.post(`${base}/daily_summary`).send({}).expect(409);
    expect(second.body).toMatchObject({ details: { code: "routine_origin_exists" } });
    expect(await db.select().from(routines).where(and(eq(routines.companyId, f.companyId), eq(routines.originKind, GOVERNANCE_STARTER_ORIGIN))))
      .toHaveLength(1);
    const audit = await db.select().from(activityLog).where(and(
      eq(activityLog.companyId, f.companyId), eq(activityLog.action, "governance.starter_routine_installed")));
    expect(audit).toMatchObject([{ actorType: "user", actorId: f.owner, entityId: routine.id }]);
    const relisted = await owner.get(base).expect(200);
    expect(relisted.body.find((row: { key: string }) => row.key === "daily_summary"))
      .toMatchObject({ installed: true, routineId: routine.id, routineStatus: "paused", timezone: "America/New_York" });

    const mission = await owner.post(`${base}/mission_continuity`).send({}).expect(201);
    const [missionRoutine] = await db.select().from(routines).where(eq(routines.id, mission.body.routineId));
    expect(missionRoutine).toMatchObject({ status: "paused", assigneeAgentId: null, concurrencyPolicy: "coalesce_if_active" });

    // Cross-company: no access to the other company, and no owner role there.
    const other = await seed();
    await board(f.owner, [f.companyId]).post(`/companies/${other.companyId}/governance/starter-routines/daily_summary`).send({}).expect(403);
    await board(f.owner, [f.companyId, other.companyId]).post(`/companies/${other.companyId}/governance/starter-routines/daily_summary`).send({}).expect(403);
    const foreign = await board(other.owner, [other.companyId]).post(`/companies/${other.companyId}/governance/starter-routines/daily_summary`)
      .send({ assigneeAgentId: f.risky.id });
    expect(foreign.status).toBeGreaterThanOrEqual(400);
    expect(foreign.status).toBeLessThan(500);

    // The native scheduler would not fire anything installed here, even far in the future.
    const heartbeat = { wakeup: vi.fn(async () => null) };
    const routinesSvc = routineService(db, { heartbeat });
    expect(await routinesSvc.nextScheduledTriggerAt()).toBeNull();
    expect(await routinesSvc.tickScheduledTriggers(new Date(Date.now() + 400 * 86_400_000))).toMatchObject({ triggered: 0 });
    expect(heartbeat.wakeup).not.toHaveBeenCalled();
  });

  it("documents the safe activation order: resume the routine first, then enable its trigger", async () => {
    const f = await seed();
    const owner = board(f.owner, [f.companyId]);
    const heartbeat = { wakeup: vi.fn(async () => null) };
    const svc = routineService(db, { heartbeat });
    const actor = { userId: f.owner, agentId: null };
    const stale = new Date(Date.now() - 86_400_000);
    const now = new Date();

    // Safe order: the trigger's next run is recomputed from now when it is enabled.
    const safe = await owner.post(`/companies/${f.companyId}/governance/starter-routines/daily_strategy`)
      .send({ assigneeAgentId: f.risky.id }).expect(201);
    await db.update(routineTriggers).set({ nextRunAt: stale }).where(eq(routineTriggers.id, safe.body.triggerId));
    await svc.update(safe.body.routineId, { status: "active" }, actor);
    expect(await svc.nextScheduledTriggerAt()).toBeNull();
    const enabled = await svc.updateTrigger(safe.body.triggerId, { enabled: true }, actor);
    expect(enabled!.trigger.nextRunAt!.getTime()).toBeGreaterThan(now.getTime());
    expect(await svc.tickScheduledTriggers(now)).toMatchObject({ triggered: 0 });

    // Unsafe order (characterization): enabling the trigger first, then resuming
    // the routine much later, keeps the stale next run, which is due immediately.
    const unsafe = await owner.post(`/companies/${f.companyId}/governance/starter-routines/weekly_optimization`)
      .send({ assigneeAgentId: f.risky.id }).expect(201);
    await svc.updateTrigger(unsafe.body.triggerId, { enabled: true }, actor);
    await db.update(routineTriggers).set({ nextRunAt: stale }).where(eq(routineTriggers.id, unsafe.body.triggerId));
    expect(await svc.nextScheduledTriggerAt()).toBeGreaterThan(now.getTime());
    await svc.update(unsafe.body.routineId, { status: "active" }, actor);
    expect(await svc.nextScheduledTriggerAt()).toBe(stale.getTime());
    await svc.update(unsafe.body.routineId, { status: "paused" }, actor);
    await svc.update(safe.body.routineId, { status: "paused" }, actor);
    expect(heartbeat.wakeup).not.toHaveBeenCalled();
  });
});
