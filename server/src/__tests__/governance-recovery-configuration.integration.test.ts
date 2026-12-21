import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { and, eq } from "drizzle-orm";
import {
  activityLog,
  agents,
  agentWakeupRequests,
  companies,
  companyMemberships,
  createDb,
  heartbeatRuns,
  issueRecoveryActions,
  issues,
} from "@paperclipai/db";
import {
  GOVERNANCE_RECOVERY_FAILURE_CLASSES,
  GOVERNANCE_RECOVERY_MAX_AGE_HOURS,
  GOVERNANCE_RECOVERY_MAX_ATTEMPTS,
  governancePolicySchema,
  type GovernancePolicy,
  type ProviderFailure,
} from "@paperclipai/shared";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import {
  NATIVE_PROVIDER_USAGE_LIMIT,
  PROVIDER_LIMIT_MAX_AUTOMATIC_RESUMES,
  PROVIDER_LIMIT_RESUME_KEY_PREFIX,
  PROVIDER_LIMIT_RESUME_MAX_WAIT_MS,
  PROVIDER_LIMIT_RESUME_STALE_RESET_MS,
  requestProviderLimitResumeRetry,
} from "../services/native-runtime/provider-limit-resume.js";
import { saveGovernancePolicy } from "../services/governance/policy.js";
import { previewGovernancePolicy } from "../services/governance/policy-preview.js";
import { listGovernanceRecovery } from "../services/governance/recovery.js";
import {
  hasRecoveryConfiguration,
  recoveryDelaySeconds,
  recoveryJitterSeconds,
  recoveryRefusal,
} from "../services/governance/recovery-policy.js";

/**
 * Task H2: recovery configuration (spec 9.3 step 4, 9.4, 9.5). Optional owner fields under policy.recovery decide the
 * automatic provider-limit Retry deterministically; absent fields (and any mode but Policy autonomy) change nothing.
 */
const HOUR_MS = 60 * 60_000;
type Recovery = NonNullable<GovernancePolicy["recovery"]>;

describe("governance recovery configuration (pure rules)", () => {
  const base: Recovery = { graceSeconds: 120, dailyLimit: 5 };

  it("keeps the native bounds and the native failure classes", () => {
    expect(GOVERNANCE_RECOVERY_MAX_ATTEMPTS).toBe(PROVIDER_LIMIT_MAX_AUTOMATIC_RESUMES);
    expect(GOVERNANCE_RECOVERY_MAX_AGE_HOURS * HOUR_MS).toBe(PROVIDER_LIMIT_RESUME_MAX_WAIT_MS + PROVIDER_LIMIT_RESUME_STALE_RESET_MS);
    expect([...GOVERNANCE_RECOVERY_FAILURE_CLASSES].sort()).toEqual(["quota_exhausted", "rate_limit"]);
  });

  it("validates each field and its bounds", () => {
    const parse = (recovery: Record<string, unknown>) => governancePolicySchema.safeParse({
      schemaVersion: 1, mode: "policy_autonomy", emergencyStop: false, recovery: { ...base, ...recovery } }).success;
    expect(parse({ excludedAgentIds: [randomUUID()], allowedFailureClasses: ["rate_limit"], maxAttemptsPerIncident: 2,
      maxRecoveryAgeHours: 48, backoffCeilingSeconds: 600, jitterSeconds: 30 })).toBe(true);
    expect(parse({ excludedAgentIds: ["not-a-uuid"] })).toBe(false);
    const same = randomUUID();
    expect(parse({ excludedAgentIds: [same, same] })).toBe(false);
    expect(parse({ allowedFailureClasses: ["overloaded"] })).toBe(false);
    expect(parse({ allowedFailureClasses: [] })).toBe(false);
    expect(parse({ allowedFailureClasses: ["rate_limit", "rate_limit"] })).toBe(false);
    expect(parse({ maxAttemptsPerIncident: 0 })).toBe(false);
    expect(parse({ maxAttemptsPerIncident: 4 })).toBe(false);
    expect(parse({ maxRecoveryAgeHours: 0 })).toBe(false);
    expect(parse({ maxRecoveryAgeHours: 217 })).toBe(false);
    expect(parse({ jitterSeconds: 301 })).toBe(false);
    expect(parse({ jitterSeconds: -1 })).toBe(false);
    expect(parse({ backoffCeilingSeconds: 60 })).toBe(false); // shorter than the 120 s grace
    expect(parse({ backoffCeilingSeconds: 3601 })).toBe(false);
    expect(parse({ unknownField: 1 })).toBe(false);
  });

  it("adds nothing when no optional field is set", () => {
    expect(hasRecoveryConfiguration(base)).toBe(false);
    expect(hasRecoveryConfiguration({ ...base, minSpacingSeconds: 30 })).toBe(false);
    expect(hasRecoveryConfiguration({ ...base, jitterSeconds: 0 })).toBe(true);
    for (const attempt of [1, 2, 3]) expect(recoveryDelaySeconds(base, randomUUID(), attempt)).toBe(120);
    expect(recoveryRefusal(base, { agentId: randomUUID(), failureClass: "quota_exhausted", priorAttempts: 3,
      observedAt: new Date(0), now: new Date() })).toBeNull();
  });

  it("derives jitter from a stable hash of incident and attempt, within bounds", () => {
    const incident = randomUUID();
    const values = [1, 2, 3].map(attempt => recoveryJitterSeconds(incident, attempt, 300));
    // A restart recomputes exactly the same values.
    expect([1, 2, 3].map(attempt => recoveryJitterSeconds(incident, attempt, 300))).toEqual(values);
    for (const value of values) expect(value).toBeGreaterThanOrEqual(0), expect(value).toBeLessThanOrEqual(300);
    expect(recoveryJitterSeconds(incident, 1, 0)).toBe(0);
    expect(recoveryJitterSeconds(incident, 1, undefined)).toBe(0);
    // Different incidents spread out.
    const spread = new Set(Array.from({ length: 20 }, () => recoveryJitterSeconds(randomUUID(), 1, 300)));
    expect(spread.size).toBeGreaterThan(5);
    // Known value pins the hash so a refactor cannot silently change every scheduled wait.
    expect(recoveryJitterSeconds("00000000-0000-4000-8000-000000000000", 1, 300)).toBe(41);
    expect(recoveryJitterSeconds("00000000-0000-4000-8000-000000000000", 2, 300)).toBe(58);
  });

  it("doubles the grace per attempt under a backoff ceiling, then adds jitter so incidents at the ceiling still spread", () => {
    const incident = randomUUID();
    const recovery: Recovery = { ...base, backoffCeilingSeconds: 400 };
    expect([1, 2, 3, 4].map(attempt => recoveryDelaySeconds(recovery, incident, attempt))).toEqual([120, 240, 400, 400]);
    const jittered: Recovery = { ...recovery, jitterSeconds: 300 };
    for (const attempt of [1, 2, 3, 4]) {
      expect(recoveryDelaySeconds(jittered, incident, attempt))
        .toBe(Math.min(400, 120 * 2 ** (attempt - 1)) + recoveryJitterSeconds(incident, attempt, 300));
    }
    // At the ceiling different incidents still wait different times (no thundering herd).
    const atCeiling = new Set(Array.from({ length: 20 }, () => recoveryDelaySeconds(jittered, randomUUID(), 4)));
    expect(atCeiling.size).toBeGreaterThan(5);
    for (const delay of atCeiling) {
      expect(delay).toBeGreaterThanOrEqual(400);
      expect(delay).toBeLessThanOrEqual(700);
    }
    // Ceiling equal to the grace no longer silences jitter.
    const flat: Recovery = { ...base, backoffCeilingSeconds: 120, jitterSeconds: 300 };
    expect(recoveryDelaySeconds(flat, incident, 2)).toBe(120 + recoveryJitterSeconds(incident, 2, 300));
    expect(recoveryDelaySeconds({ ...base, jitterSeconds: 10 }, incident, 1)).toBe(120 + recoveryJitterSeconds(incident, 1, 10));
  });
});

describe("governance recovery configuration (decision path)", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let companyId: string;
  const ownerId = "governance-recovery-config-owner";
  const actor = { type: "board", userId: ownerId, source: "local_implicit" } as unknown as Parameters<typeof listGovernanceRecovery>[2];

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("governance-recovery-config-");
    db = createDb(temporary.connectionString);
  });

  beforeEach(async () => {
    companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Recovery configuration", issuePrefix: `RC${companyId.slice(0, 8)}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: ownerId, membershipRole: "owner" });
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await temporary?.cleanup();
  });

  async function seed(options: { observedAt: Date; resetAt: Date; failure?: Partial<ProviderFailure> }) {
    const agentId = randomUUID();
    await db.insert(agents).values({ id: agentId, companyId, name: `Agent ${agentId.slice(0, 8)}`, status: "active",
      adapterType: "paperclip_runner", adapterConfig: { provider: "acpx", agent: "claude" } });
    const [issue] = await db.insert(issues).values({ companyId, title: "Resume after a provider limit", status: "blocked",
      assigneeAgentId: agentId }).returning();
    const [run] = await db.insert(heartbeatRuns).values({
      companyId, agentId, runtimeMode: "native", invocationSource: "assignment", triggerDetail: "system", status: "failed",
      issueId: issue!.id, contextSnapshot: { issueId: issue!.id }, responsibleUserId: "local-board",
      startedAt: new Date(options.observedAt.getTime() - 60_000), finishedAt: options.observedAt, errorCode: NATIVE_PROVIDER_USAGE_LIMIT,
      resultJson: { providerFailure: {
        schema: "paperclip.provider-failure.v1", provider: "anthropic", phase: "startup", category: "quota_exhausted",
        retryability: "requires_action", message: "Provider reported an allowance reset", retryAt: options.resetAt.toISOString(),
        ...options.failure,
      } },
    }).returning();
    const [action] = await db.insert(issueRecoveryActions).values({
      companyId, sourceIssueId: issue!.id, kind: "active_run_watchdog", ownerType: "system",
      cause: NATIVE_PROVIDER_USAGE_LIMIT, fingerprint: run!.id, evidence: { runId: run!.id }, nextAction: "Wait for provider reset",
    }).returning();
    return { agentId, issue: issue!, run: run!, action: action!, input: { companyId, actionId: action!.id } };
  }

  const policy = (mode: GovernancePolicy["mode"], recovery?: Recovery): GovernancePolicy =>
    ({ schemaVersion: 1, mode, emergencyStop: false, ...(recovery ? { recovery } : {}) });
  const save = (value: GovernancePolicy, expectedRevision = 0) =>
    saveGovernancePolicy(db, { companyId, userId: ownerId, expectedRevision, policy: value });
  const hold = async (actionId: string) => (await db.select().from(issueRecoveryActions).where(eq(issueRecoveryActions.id, actionId)))[0]!;
  const settledReasons = async () => (await db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId),
    eq(activityLog.action, "issue.provider_limit_retry_settled")))).map(row => row.details?.reason);

  it("absent fields: the wait, the Retry and the incident view are exactly as before", async () => {
    const reset = new Date(Date.now() - 60_000);
    const seeded = await seed({ observedAt: new Date(reset.getTime() - 5 * HOUR_MS), resetAt: reset });
    await save(policy("policy_autonomy", { graceSeconds: 120, dailyLimit: 5, minSpacingSeconds: 30 }));
    await requestProviderLimitResumeRetry(db, seeded.input, new Date(reset.getTime() - 1_000));
    const [incident] = await listGovernanceRecovery(db, companyId, actor);
    expect(incident).not.toHaveProperty("policyDelaySeconds");
    expect(incident).not.toHaveProperty("policyRefusal");
    expect(incident!.nextRetryAt).toBe(new Date(reset.getTime() + 120_000).toISOString());
    expect(incident!.nextRetryBasis).toBe("reset_plus_grace");
    expect(await requestProviderLimitResumeRetry(db, seeded.input, reset))
      .toEqual({ requested: false, waitUntil: new Date(reset.getTime() + 120_000) });
    const done = await requestProviderLimitResumeRetry(db, seeded.input, new Date(reset.getTime() + 120_000));
    expect(done.requested).toBe(true);
  });

  it("excluded agent: refused with an audited reason visible in the incident; others still retried", async () => {
    const reset = new Date(Date.now() - 60_000);
    const observedAt = new Date(reset.getTime() - 5 * HOUR_MS);
    const excluded = await seed({ observedAt, resetAt: reset });
    const other = await seed({ observedAt, resetAt: reset });
    await save(policy("policy_autonomy", { graceSeconds: 0, dailyLimit: 5, excludedAgentIds: [excluded.agentId] }));
    // Before the decision the hold names the reset; the view already says governance will refuse it.
    await requestProviderLimitResumeRetry(db, excluded.input, new Date(reset.getTime() - 1_000));
    const pending = (await listGovernanceRecovery(db, companyId, actor)).find(item => item.id === excluded.action.id)!;
    expect(pending.policyRefusal).toBe("governance_recovery_agent_excluded");
    expect(pending.nextRetryAt).toBeNull();
    expect(await requestProviderLimitResumeRetry(db, excluded.input, reset))
      .toEqual({ requested: false, reason: "governance_recovery_agent_excluded" });
    expect((await requestProviderLimitResumeRetry(db, other.input, reset)).requested).toBe(true);
    expect((await hold(excluded.action.id)).nextAction).toContain("excluded this agent from automatic recovery");
    const decided = (await listGovernanceRecovery(db, companyId, actor)).find(item => item.id === excluded.action.id)!;
    expect(decided.outcome).toMatchObject({ state: "not_requested", reason: "governance_recovery_agent_excluded" });
    expect(await settledReasons()).toContain("governance_recovery_agent_excluded");
    expect(await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.agentId, excluded.agentId))).toEqual([]);
  });

  it("failure class: only allowed native classes are retried automatically", async () => {
    const reset = new Date(Date.now() - 60_000);
    const observedAt = new Date(reset.getTime() - 5 * HOUR_MS);
    const quota = await seed({ observedAt, resetAt: reset });
    const rate = await seed({ observedAt, resetAt: reset, failure: { category: "rate_limit", retryability: "transient" } });
    await save(policy("policy_autonomy", { graceSeconds: 0, dailyLimit: 5, allowedFailureClasses: ["rate_limit"] }));
    // The view reads the failed run's class with the same rules admission uses.
    for (const item of [quota, rate]) await requestProviderLimitResumeRetry(db, item.input, new Date(reset.getTime() - 1_000));
    const view = await listGovernanceRecovery(db, companyId, actor);
    const quotaView = view.find(item => item.id === quota.action.id)!;
    const rateView = view.find(item => item.id === rate.action.id)!;
    expect(quotaView.policyRefusal).toBe("governance_recovery_class_excluded");
    expect(quotaView.nextRetryAt).toBeNull();
    expect(rateView.policyRefusal).toBeNull();
    expect(rateView.nextRetryAt).toBe(reset.toISOString());
    expect(await requestProviderLimitResumeRetry(db, quota.input, reset))
      .toEqual({ requested: false, reason: "governance_recovery_class_excluded" });
    expect((await requestProviderLimitResumeRetry(db, rate.input, reset)).requested).toBe(true);
    expect(await settledReasons()).toContain("governance_recovery_class_excluded");
  });

  it("attempt cap: earlier automatic Retries in a row count against maxAttemptsPerIncident", async () => {
    const reset = new Date(Date.now() - 60_000);
    const seeded = await seed({ observedAt: new Date(reset.getTime() - 5 * HOUR_MS), resetAt: reset });
    await db.insert(agentWakeupRequests).values({ companyId, agentId: seeded.agentId, source: "on_demand", status: "failed",
      idempotencyKey: `task-retry:${PROVIDER_LIMIT_RESUME_KEY_PREFIX}${randomUUID()}`, payload: { issueId: seeded.issue.id },
      requestedAt: new Date(reset.getTime() - 4 * HOUR_MS) });
    await save(policy("policy_autonomy", { graceSeconds: 0, dailyLimit: 5, maxAttemptsPerIncident: 1 }));
    const unannounced = (await listGovernanceRecovery(db, companyId, actor))[0]!;
    expect(unannounced.policyRefusal ?? null).toBeNull(); // not automatic yet: the hold has not announced its reset
    // Announced: the view predicts the same refusal admission makes, and shows no Retry time.
    await requestProviderLimitResumeRetry(db, seeded.input, new Date(reset.getTime() - 1_000));
    const pending = (await listGovernanceRecovery(db, companyId, actor))[0]!;
    expect(pending.automatic).toBe(true);
    expect(pending.policyRefusal).toBe("governance_recovery_attempts_exhausted");
    expect(pending.policyDelaySeconds).toBeNull();
    expect(pending.nextRetryAt).toBeNull();
    expect(await requestProviderLimitResumeRetry(db, seeded.input, reset))
      .toEqual({ requested: false, reason: "governance_recovery_attempts_exhausted" });
  });

  it("attempt cap 2 still allows the second attempt", async () => {
    const reset = new Date(Date.now() - 60_000);
    const seeded = await seed({ observedAt: new Date(reset.getTime() - 5 * HOUR_MS), resetAt: reset });
    await db.insert(agentWakeupRequests).values({ companyId, agentId: seeded.agentId, source: "on_demand", status: "failed",
      idempotencyKey: `task-retry:${PROVIDER_LIMIT_RESUME_KEY_PREFIX}${randomUUID()}`, payload: { issueId: seeded.issue.id },
      requestedAt: new Date(reset.getTime() - 4 * HOUR_MS) });
    await save(policy("policy_autonomy", { graceSeconds: 0, dailyLimit: 5, maxAttemptsPerIncident: 2 }));
    expect((await requestProviderLimitResumeRetry(db, seeded.input, reset)).requested).toBe(true);
  });

  it("maximum age: a failure older than maxRecoveryAgeHours is not retried", async () => {
    const reset = new Date(Date.now() - 60_000);
    const old = await seed({ observedAt: new Date(reset.getTime() - 3 * HOUR_MS), resetAt: reset });
    const fresh = await seed({ observedAt: new Date(reset.getTime() - 30 * 60_000), resetAt: reset });
    await save(policy("policy_autonomy", { graceSeconds: 0, dailyLimit: 5, maxRecoveryAgeHours: 2 }));
    for (const item of [old, fresh]) await requestProviderLimitResumeRetry(db, item.input, new Date(reset.getTime() - 1_000));
    const view = await listGovernanceRecovery(db, companyId, actor);
    expect(view.find(item => item.id === old.action.id)).toMatchObject({ policyRefusal: "governance_recovery_expired", nextRetryAt: null });
    expect(view.find(item => item.id === fresh.action.id)).toMatchObject({ policyRefusal: null, policyDelaySeconds: 0 });
    expect(await requestProviderLimitResumeRetry(db, old.input, reset)).toEqual({ requested: false, reason: "governance_recovery_expired" });
    expect((await requestProviderLimitResumeRetry(db, fresh.input, reset)).requested).toBe(true);
  });

  it("jitter: the wait is reset + grace + stable jitter, identical across a restart and in the incident view", async () => {
    const reset = new Date(Date.now() - 60_000);
    const seeded = await seed({ observedAt: new Date(reset.getTime() - 5 * HOUR_MS), resetAt: reset });
    await save(policy("policy_autonomy", { graceSeconds: 120, dailyLimit: 5, jitterSeconds: 300 }));
    const jitter = recoveryJitterSeconds(seeded.action.id, 1, 300);
    const expected = new Date(reset.getTime() + (120 + jitter) * 1000);
    // Announce the reset first so the hold is automatic in the view.
    await requestProviderLimitResumeRetry(db, seeded.input, new Date(reset.getTime() - 1_000));
    const first = await requestProviderLimitResumeRetry(db, seeded.input, reset);
    // A restart re-reads the same hold and recomputes the same wait (no stored random state).
    const second = await requestProviderLimitResumeRetry(db, seeded.input, new Date(reset.getTime() + 1_000));
    expect(first).toEqual({ requested: false, waitUntil: expected });
    expect(second).toEqual({ requested: false, waitUntil: expected });
    const [incident] = await listGovernanceRecovery(db, companyId, actor);
    expect(incident!.policyDelaySeconds).toBe(120 + jitter);
    expect(incident!.nextRetryAt).toBe(expected.toISOString());
    expect((await requestProviderLimitResumeRetry(db, seeded.input, expected)).requested).toBe(true);
  });

  it("backoff ceiling: the second attempt waits the doubled grace, capped", async () => {
    const reset = new Date(Date.now() - 60_000);
    const seeded = await seed({ observedAt: new Date(reset.getTime() - 5 * HOUR_MS), resetAt: reset });
    await db.insert(agentWakeupRequests).values({ companyId, agentId: seeded.agentId, source: "on_demand", status: "failed",
      idempotencyKey: `task-retry:${PROVIDER_LIMIT_RESUME_KEY_PREFIX}${randomUUID()}`, payload: { issueId: seeded.issue.id },
      requestedAt: new Date(reset.getTime() - 4 * HOUR_MS) });
    await save(policy("policy_autonomy", { graceSeconds: 100, dailyLimit: 5, backoffCeilingSeconds: 150 }));
    expect(await requestProviderLimitResumeRetry(db, seeded.input, reset))
      .toEqual({ requested: false, waitUntil: new Date(reset.getTime() + 150_000) });
  });

  it("disabled, observe and approval modes ignore the configuration (native behaviour)", async () => {
    const configured: Recovery = { graceSeconds: 900, dailyLimit: 1, excludedAgentIds: [], allowedFailureClasses: ["rate_limit"],
      maxAttemptsPerIncident: 1, maxRecoveryAgeHours: 1, backoffCeilingSeconds: 900, jitterSeconds: 300 };
    let revision = 0;
    for (const mode of ["disabled", "observe", "approval"] as const) {
      const reset = new Date(Date.now() - 60_000);
      const seeded = await seed({ observedAt: new Date(reset.getTime() - 5 * HOUR_MS), resetAt: reset });
      await save(policy(mode, { ...configured, excludedAgentIds: [seeded.agentId] }), revision);
      revision += 1;
      expect((await requestProviderLimitResumeRetry(db, seeded.input, reset)).requested).toBe(true);
    }
  });

  it("policy save refuses excluded agents of another company; the preview reports it and diffs the new fields", async () => {
    const foreign = randomUUID();
    await expect(save(policy("policy_autonomy", { graceSeconds: 120, dailyLimit: 5, excludedAgentIds: [foreign] })))
      .rejects.toMatchObject({ status: 422 });
    await save(policy("policy_autonomy", { graceSeconds: 120, dailyLimit: 5 }));
    const own = await seed({ observedAt: new Date(Date.now() - HOUR_MS), resetAt: new Date(Date.now() + HOUR_MS) });
    const candidate = (recovery: Partial<Recovery>) => previewGovernancePolicy(db, { companyId, userId: ownerId, expectedRevision: 1,
      policy: policy("policy_autonomy", { graceSeconds: 120, dailyLimit: 5, ...recovery }) });
    const preview = await candidate({ excludedAgentIds: [foreign, own.agentId], jitterSeconds: 30 });
    expect(preview.valid).toBe(false);
    expect(preview.issues).toEqual([expect.objectContaining({ code: "unknown_recovery_excluded_agents", path: "recovery.excludedAgentIds",
      details: { unknownAgentIds: [foreign] } })]);
    const valid = await candidate({ excludedAgentIds: [own.agentId], maxAttemptsPerIncident: 2, jitterSeconds: 30 });
    expect(valid.valid).toBe(true);
    expect(valid.changes).toEqual([
      { path: "recovery.excludedAgentIds", before: null, after: [own.agentId] },
      { path: "recovery.jitterSeconds", before: null, after: 30 },
      { path: "recovery.maxAttemptsPerIncident", before: null, after: 2 },
    ]);
    const schemaIssue = await candidate({ allowedFailureClasses: ["overloaded" as "rate_limit"] });
    expect(schemaIssue.issues.map(issue => issue.code)).toContain("schema");
    // Saved, then the agent is deleted natively: the kept exclusion never blocks a later save.
    await save(policy("policy_autonomy", { graceSeconds: 120, dailyLimit: 5, excludedAgentIds: [own.agentId] }), 1);
    await db.delete(issueRecoveryActions).where(eq(issueRecoveryActions.companyId, companyId));
    await db.delete(heartbeatRuns).where(eq(heartbeatRuns.agentId, own.agentId));
    await db.delete(issues).where(eq(issues.id, own.issue.id));
    await db.delete(agents).where(eq(agents.id, own.agentId));
    await save(policy("policy_autonomy", { graceSeconds: 120, dailyLimit: 5, excludedAgentIds: [own.agentId], jitterSeconds: 5 }), 2);
  });
});
