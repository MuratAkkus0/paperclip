/**
 * Bounded worker creation (Phase 5 increment B): worker_hire is a bridge to the native hire flow,
 * not a new creation path. Approval-only: never auto-applicable, and the policy schema refuses it in
 * autoApply. Structural changes are never applied automatically.
 *
 * Two decisions gate every governed worker:
 * 1. The owner approves the governance card (request_board_approval bound to the exact params hash)
 *    and applies it. Apply creates the agent through the native lifecycle hire (requestAgentHireInTransaction)
 *    with status forced to pending_approval regardless of requireBoardApprovalForNewAgents, and a native
 *    hire_agent approval with the native payload shape.
 * 2. The native hire approval stays the activation gate. Its native approval (Board only) activates the
 *    agent and sets the agent budget hard stop natively (positive budget only). Governance never approves
 *    it, and no agent can (native approve route is Board-only; the card has no requesting agent, so no
 *    agent can resubmit an edited payload either). A Board user can still edit the payload through the
 *    native request-revision and resubmit flow before approving; activation then applies the edited payload
 *    and the governed bounds no longer hold. governedWorkerBoundsDrift reports any such worker (coverage view).
 *
 * Bounds (deny by default; checked at proposal and again in the apply transaction under the company lock):
 * - policy.hire caps: maxActiveGovernedWorkers > 0, positive maxMonthlyBudgetCents, allowedAdapterTypes,
 *   allowedRoles, maxHiresPerDay (default 1). Model and skills come from the experiments catalog
 *   (policy.experiments.allowedModels / allowedSkillKeys). Missing or empty => refused.
 * - Budget: positive integer no larger than the cap. Never 0: a zero agent budget disables enforcement natively.
 * - Active governed workers (created by an applied worker_hire or carrying metadata.governanceRequestId,
 *   not terminated, pending included) plus other open worker_hire requests stay below the cap.
 * - Adapter: only GOVERNANCE_HIRE_ADAPTER_TYPES, enabled natively; the model must also be in the native adapter
 *   model list. A paperclip_runner hire names a runner profile (GOVERNANCE_HIRE_RUNNER_PROFILES) that a working
 *   company agent already uses: the worker takes that agent's inheritable runner settings and environment (the
 *   native inheritNativeRunnerAdapterConfig list) and the AI connection the native hire default selects
 *   (defaultAiConnectionForHire), validated by the native connection service for the applying owner.
 * - reportsTo: the proposer itself or an agent above it in its reportsTo chain; not terminated, pending
 *   or retiring.
 * - The created runtime never wakes on its own (timer heartbeat disabled), canCreateAgents is explicitly
 *   false, the "ceo" role is refused, and the hire carries no permission grants, instructions or secrets. Only a
 *   paperclip_runner hire carries an environment and an AI connection, both taken from the profile's source agent.
 *
 * Invalidation after the native hire exists: every policy save closes open governance requests. A governed
 * hire still pending native approval whose request was applied under an older policy revision is rejected
 * through the native lifecycle rejectHire (never an approval cancel), credited to the owner who authorized the
 * current policy revision while still active (else the owner whose action triggered it).
 *
 * Native model lists are read before the transaction (prepare), never under the company lock.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, notInArray, or, sql } from "drizzle-orm";
import {
  activityLog, agents, approvals, companyMemberships, governancePolicyRevisions, governanceRequests, type Db,
} from "@paperclipai/db";
import {
  aiRuntimeConnectionBindingSchema, GOVERNANCE_DEFAULT_HIRE_DAILY_LIMIT, GOVERNANCE_HIRE_ADAPTER_TYPES, GOVERNANCE_HIRE_ROLES,
  GOVERNANCE_HIRE_RUNNER_PROFILES, governanceCatalogAllowsSkill, governanceHireDisabledReason, governanceHireRunnerProfile, governanceModelRuntime,
  type GovernanceHireRunnerProfile, type GovernanceModelRuntime, type GovernancePolicy,
} from "@paperclipai/shared";
import { readPaperclipSkillSyncPreference, writePaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { normalizeAgentPermissions } from "../../lib/agent-permissions.js";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "../../errors.js";
import { findActiveServerAdapter } from "../../adapters/registry.js";
import { logger } from "../../middleware/logger.js";
import { persistActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { adapterSettingsService } from "../adapter-settings.js";
import { defaultAiConnectionForHire } from "../agent-ai-connection-default.js";
import { agentAssignmentsClosed } from "../agent-assignability.js";
import { createAgentLifecycle, requestAgentHireInTransaction } from "../agent-lifecycle.js";
import { aiConnectionService } from "../ai-connections.js";
import { approvalRecords } from "../approvals.js";
import { authorizationDeniedDetails, authorizationService } from "../authorization.js";
import { skillRefusal } from "./skill-admission.js";

const SKILL_REFUSALS = {
  reserved: ["Connector and runtime-managed skills cannot be assigned through governance.", "governance_skills_reserved"],
  missing: ["Every skill must be a company skill.", "governance_skills_missing"],
  restricted: ["Restricted-source skills need native authorization; assign them natively.", "governance_skills_restricted"],
} as const;

import { inheritNativeRunnerAdapterConfig } from "../native-runtime/native-agent-runtime-inheritance.js";
import { agentWakesOnItsOwn } from "../routine-standing-checks.js";
import { governanceRequestStillOpen } from "./experiment-kinds.js";
import { modelRefusal } from "./model-admission.js";
import { prefetchAdapterModels, type KindPrepared } from "./prepared.js";
import type { ApplyBy, KindHandler, Transaction } from "./request-kinds.js";

type AgentRow = typeof agents.$inferSelect;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CHAIN_DEPTH = 50;
/** The created runtime: no timer heartbeat, so the worker never wakes on its own. */
const HIRE_RUNTIME_CONFIG = { heartbeat: { enabled: false, intervalSec: 0 } };
const ABSENT = "hire:absent";

/** Same rule as the UI and coverage report (governanceHireDisabledReason). */
function hireCaps(policy: GovernancePolicy) {
  const reason = governanceHireDisabledReason(policy);
  if (reason === "hire_caps" || !policy.hire)
    throw forbidden("The company owner has not enabled governed hiring (policy.hire).", { code: "governance_hire_disabled" });
  if (reason === "catalog" || !policy.experiments)
    throw forbidden("The company owner has not configured a model and skill catalog.", { code: "governance_agent_change_no_catalog" });
  return { hire: policy.hire, catalog: policy.experiments };
}

async function loadAgent(tx: Transaction, companyId: string, agentId: string) {
  const [agent] = await tx.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
  return agent ?? null;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

const RUNNER = "paperclip_runner";
const RUNNER_PROFILE_NAMES = GOVERNANCE_HIRE_RUNNER_PROFILES
  .map(profile => profile.acpxAgent ? `${profile.provider}/${profile.acpxAgent}` : profile.provider).join(", ");
/** A connection that is not there yet: the native hire route allows the hire and the first task asks for the account. */
const CONNECTION_NOT_READY_CODES = new Set([
  "ai_connection_default_missing", "ai_connection_missing", "ai_connection_unavailable", "ai_connection_responsible_user_missing",
]);

/** The runner profile a paperclip_runner hire names; null for other adapters. Refuses profiles governance cannot hire into. */
function hireRunnerProfile(params: Record<string, unknown>): GovernanceHireRunnerProfile | null {
  if (params.adapterType !== RUNNER) {
    if (params.provider != null || params.acpxAgent != null)
      throw unprocessable("provider and acpxAgent apply to paperclip_runner hires only.", { code: "governance_hire_catalog", field: "provider" });
    return null;
  }
  const profile = governanceHireRunnerProfile(params.provider, params.acpxAgent);
  if (!profile || (profile.acpxAgent === null && params.acpxAgent != null))
    throw unprocessable(`A governed Runner hire names one of these runtimes (provider or provider/acpxAgent): ${RUNNER_PROFILE_NAMES}.`,
      { code: "governance_hire_runtime_unsupported" });
  return profile;
}

/** The runtime a hire names: its adapter, or its Runner profile. Null for a Runner hire without a governed profile. */
function hireRuntime(params: Record<string, unknown>): GovernanceModelRuntime | null {
  const adapterType = typeof params.adapterType === "string" ? params.adapterType : "";
  if (adapterType !== RUNNER) return { adapterType, provider: null, acpxAgent: null, modelAdapterType: adapterType };
  return governanceModelRuntime(RUNNER, { provider: params.provider, acpxAgent: params.acpxAgent });
}

/** Refusal codes of worker_hire for the shared model rules (model-admission.ts); a catalog miss keeps governance_hire_catalog. */
const HIRE_MODEL_REFUSAL_CODES = {
  list_unavailable: "governance_model_list_unavailable", not_offered: "governance_model_not_offered",
  connection_pool: "governance_hire_connection", connection: "governance_hire_connection",
} as const;

/**
 * The working company agent whose runner settings a paperclip_runner hire takes: one that already uses the same
 * runner profile and no connection pool. The new worker's manager first, then agents not in error, oldest first,
 * so the choice is stable. Null when no agent of the company uses the profile yet (the owner creates the first natively).
 */
async function runnerHireSource(tx: Pick<Db, "select">, companyId: string, profile: GovernanceHireRunnerProfile, reportsTo: string,
  boundSourceId?: string) {
  const rows = await tx.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.adapterType, RUNNER),
    notInArray(agents.status, ["terminated", "pending_approval"]))).orderBy(asc(agents.createdAt), asc(agents.id));
  const usable = rows.filter(row => {
    const config = record(row.adapterConfig);
    return governanceHireRunnerProfile(config.provider, config.acpxAgent) === profile
      && record(record(row.runtimeConfig).aiConnection).mode !== "router";
  });
  // An approved hire keeps the source it was approved with: another agent's settings were never shown to the owner.
  if (boundSourceId) return usable.find(row => row.id === boundSourceId) ?? null;
  return usable.find(row => row.id === reportsTo) ?? usable.find(row => row.status !== "error") ?? usable[0] ?? null;
}

/**
 * What a Runner hire takes from its source agent, bound into the request so the owner approves exactly these
 * settings: a different source, or a change to any of them before apply, no longer matches the approval.
 */
function runnerHireSourceSettings(source: AgentRow, configured: ReturnType<typeof runnerHireConfiguration>) {
  const { model: _model, ...settings } = configured.adapterConfig;
  return { sourceAgentId: source.id, sourceSettings: { ...settings, aiConnection: configured.binding, environmentId: configured.defaultEnvironmentId } };
}

/** Runner profiles a governed hire can use right now: those a working company agent already uses. Read-only. */
export async function availableRunnerHireProfiles(db: Pick<Db, "select">, companyId: string) {
  const rows = await db.select({ adapterConfig: agents.adapterConfig, runtimeConfig: agents.runtimeConfig }).from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.adapterType, RUNNER), notInArray(agents.status, ["terminated", "pending_approval"])));
  const used = new Set(rows.filter(row => record(record(row.runtimeConfig).aiConnection).mode !== "router")
    .map(row => governanceHireRunnerProfile(record(row.adapterConfig).provider, record(row.adapterConfig).acpxAgent)));
  return GOVERNANCE_HIRE_RUNNER_PROFILES.filter(profile => used.has(profile))
    .map(profile => ({ provider: profile.provider as string, acpxAgent: profile.acpxAgent as string | null }));
}

/**
 * Native configuration of a paperclip_runner hire: the source agent's inheritable runner settings (the native closed
 * list) with the governed model, and the AI connection the native hire default selects for it. Effort settings follow
 * the source only when the model is the same, since they are model-specific.
 */
function runnerHireConfiguration(source: AgentRow, profile: GovernanceHireRunnerProfile, model: string) {
  const inherited = inheritNativeRunnerAdapterConfig(source.adapterConfig);
  if (inherited.model !== model) {
    delete inherited.modelReasoningEffort;
    delete inherited.piThinkingLevel;
  }
  const adapterConfig: Record<string, unknown> = { ...inherited, provider: profile.provider, model };
  if (profile.acpxAgent) adapterConfig.acpxAgent = profile.acpxAgent;
  const sourceBinding = record(source.runtimeConfig).aiConnection;
  const binding = defaultAiConnectionForHire(RUNNER, adapterConfig, sourceBinding);
  if (aiRuntimeConnectionBindingSchema.safeParse(sourceBinding).success && !binding)
    throw unprocessable("No AI connection of this runtime fits the model.", { code: "governance_hire_connection" });
  if (binding?.mode === "router")
    throw unprocessable("Governed hires do not use AI connection pools.", { code: "governance_hire_connection" });
  return { adapterConfig, binding: binding ?? null, defaultEnvironmentId: source.defaultEnvironmentId ?? null };
}

/** reportsTo must be the proposer or an agent above it in the native reportsTo chain. */
async function assertManagerInChain(tx: Transaction, companyId: string, proposerId: string, reportsTo: string) {
  let cursor: string | null = proposerId;
  for (let depth = 0; cursor && depth <= MAX_CHAIN_DEPTH; depth += 1) {
    if (cursor === reportsTo) break;
    const row: AgentRow | null = await loadAgent(tx, companyId, cursor);
    cursor = row?.reportsTo ?? null;
  }
  if (cursor !== reportsTo) throw notFound("Manager not found");
  const manager = await loadAgent(tx, companyId, reportsTo);
  if (!manager) throw notFound("Manager not found");
  if (manager.status === "terminated" || manager.status === "pending_approval")
    throw conflict(`A ${manager.status.replaceAll("_", " ")} agent cannot manage a new worker.`, { code: "governance_hire_manager_state" });
  if (await agentAssignmentsClosed(tx, companyId, manager.id))
    throw conflict("The manager is retiring.", { code: "governance_hire_manager_state" });
}

/** Agents created by an applied worker_hire (or marked with a governance request id) that are not terminated. */
export async function activeGovernedWorkerIds(tx: Pick<Db, "select">, companyId: string) {
  const applied = tx.select({ id: governanceRequests.targetId }).from(governanceRequests).where(and(
    eq(governanceRequests.companyId, companyId), eq(governanceRequests.action, "worker_hire"), isNotNull(governanceRequests.appliedAt)));
  const rows = await tx.select({ id: agents.id }).from(agents).where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated"),
    or(sql`${agents.metadata}->>'governanceRequestId' is not null`, inArray(agents.id, applied))));
  return rows.map(row => row.id);
}

/** Still-applicable worker_hire requests other than the one for this target (the worker it would create); all when null. */
async function openOtherHireRequests(tx: Pick<Db, "select">, companyId: string, newAgentId: string | null) {
  const rows = await tx.select({ request: governanceRequests, approvalStatus: approvals.status }).from(governanceRequests)
    .leftJoin(approvals, and(eq(approvals.companyId, companyId), eq(approvals.id, governanceRequests.approvalId)))
    .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.action, "worker_hire"),
      isNull(governanceRequests.appliedAt), isNull(governanceRequests.invalidatedAt),
      newAgentId ? ne(governanceRequests.targetId, newAgentId) : undefined));
  return rows.filter(row => governanceRequestStillOpen(row.request, row.approvalStatus ?? null)).length;
}

/** Audit action of a governed hire proposal refused by an owner cap; owner notifications read it (spec 10). */
export const GOVERNANCE_HIRE_CAP_REFUSED_ACTION = "governance.hire_cap_refused";
export const GOVERNANCE_HIRE_DAILY_LIMIT_CODE = "governance_hire_daily_limit";
export const GOVERNANCE_HIRE_WORKER_CAP_CODE = "governance_hire_worker_cap";
const HIRE_CAP_CODES = new Set([GOVERNANCE_HIRE_DAILY_LIMIT_CODE, GOVERNANCE_HIRE_WORKER_CAP_CODE]);
/**
 * A repeated refusal for the same agent and cap writes a new row once the last one is this old. Owner notifications
 * look back 24 hours plus this window, so every refusal of the last 24 hours keeps its notice open (at most this much
 * longer, never shorter).
 */
export const GOVERNANCE_HIRE_CAP_REFUSAL_DEDUPE_MS = 60 * 60 * 1000;
export const GOVERNANCE_HIRE_CAP_REFUSAL_LOOKBACK_MS = DAY_MS + GOVERNANCE_HIRE_CAP_REFUSAL_DEDUPE_MS;

/**
 * Current use of the owner's governed hire caps, counted by the same rules as assertHireAdmissible (applied hires in
 * the last 24 hours; active governed workers plus open hire requests). Null when governed hiring is not enabled.
 */
export async function governedHireCapUsage(tx: Pick<Db, "select">, companyId: string, policy: GovernancePolicy, now: Date) {
  if (governanceHireDisabledReason(policy) || !policy.hire) return null;
  const dailyLimit = policy.hire.maxHiresPerDay ?? GOVERNANCE_DEFAULT_HIRE_DAILY_LIMIT;
  const recent = await tx.select({ id: governanceRequests.id }).from(governanceRequests).where(and(
    eq(governanceRequests.companyId, companyId), eq(governanceRequests.action, "worker_hire"),
    gt(governanceRequests.appliedAt, new Date(now.getTime() - DAY_MS)))).limit(dailyLimit);
  return {
    dailyLimit, hiredLastDay: recent.length, maxActive: policy.hire.maxActiveGovernedWorkers,
    active: (await activeGovernedWorkerIds(tx, companyId)).length, open: await openOtherHireRequests(tx, companyId, null),
  };
}

/**
 * Records a worker_hire submission refused by the daily or active-worker cap, so the owner can be told (the refusal
 * itself rolls back). At most one row per company, agent and cap per GOVERNANCE_HIRE_CAP_REFUSAL_DEDUPE_MS, serialized
 * by a transaction advisory lock so concurrent refusals cannot both write. Best effort: a failure to record never
 * replaces the refusal the agent receives. Only reached when proposals are open (governance enabled).
 */
export async function recordGovernedHireCapRefusal(db: Db, input: { companyId: string; agentId: string; action: string },
  error: unknown) {
  if (input.action !== "worker_hire" || !(error instanceof HttpError)) return;
  const details = error.details && typeof error.details === "object" ? error.details as Record<string, unknown> : {};
  const code = typeof details.code === "string" ? details.code : "";
  if (!HIRE_CAP_CODES.has(code)) return;
  try {
    const publication = await db.transaction(async tx => {
      const lockKey = `${GOVERNANCE_HIRE_CAP_REFUSED_ACTION}:${input.companyId}:${input.agentId}:${code}`;
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`);
      const [recorded] = await tx.select({ id: activityLog.id }).from(activityLog).where(and(
        eq(activityLog.companyId, input.companyId), eq(activityLog.agentId, input.agentId),
        gt(activityLog.createdAt, new Date(Date.now() - GOVERNANCE_HIRE_CAP_REFUSAL_DEDUPE_MS)),
        eq(activityLog.action, GOVERNANCE_HIRE_CAP_REFUSED_ACTION),
        sql`${activityLog.details}->>'code' = ${code}`)).limit(1);
      if (recorded) return null;
      const limit = code === GOVERNANCE_HIRE_DAILY_LIMIT_CODE
        ? { maxHiresPerDay: details.maxHiresPerDay ?? null } : { maxActiveGovernedWorkers: details.maxActiveGovernedWorkers ?? null };
      return (await persistActivity(tx as unknown as Db, {
        companyId: input.companyId, actorType: "agent", actorId: input.agentId, agentId: input.agentId,
        action: GOVERNANCE_HIRE_CAP_REFUSED_ACTION, entityType: "agent", entityId: input.agentId, details: { code, ...limit },
      })).publication;
    });
    if (publication) publishActivity(publication);
  } catch (recordError) {
    logger.warn({ err: recordError, companyId: input.companyId }, "governance hire cap refusal was not recorded");
  }
}

async function assertHireAdmissible(tx: Transaction, companyId: string, proposerId: string, params: Record<string, unknown>,
  newAgentId: string, policy: GovernancePolicy, prepared: KindPrepared | undefined) {
  const { hire, catalog } = hireCaps(policy);
  const budget = params.budgetMonthlyCents;
  // Never 0: a zero agent budget means "no cap" natively (budgets.ts hardStopReached / policy upsert).
  if (typeof budget !== "number" || !Number.isInteger(budget) || budget <= 0 || budget > hire.maxMonthlyBudgetCents)
    throw unprocessable("The monthly budget must be a positive whole number of cents within the owner's cap.",
      { code: "governance_hire_budget", maxMonthlyBudgetCents: hire.maxMonthlyBudgetCents });
  const role = params.role as string;
  if (!(GOVERNANCE_HIRE_ROLES as readonly string[]).includes(role) || !(hire.allowedRoles as readonly string[]).includes(role))
    throw unprocessable("The role is not in the owner's hiring catalog.", { code: "governance_hire_catalog", field: "role" });
  const adapterType = params.adapterType as string;
  if (!(GOVERNANCE_HIRE_ADAPTER_TYPES as readonly string[]).includes(adapterType)
      || !(hire.allowedAdapterTypes as readonly string[]).includes(adapterType))
    throw unprocessable("The adapter type is not in the owner's hiring catalog.", { code: "governance_hire_catalog", field: "adapterType" });
  if (!findActiveServerAdapter(adapterType) || (await adapterSettingsService(tx as unknown as Db).getDisabledTypes()).includes(adapterType))
    throw unprocessable("The adapter type is not available on this instance.", { code: "governance_hire_adapter_unavailable" });
  const profile = hireRunnerProfile(params);
  const runtime = hireRuntime(params);
  if (!runtime) throw unprocessable("The adapter type is not in the owner's hiring catalog.", { code: "governance_hire_catalog", field: "adapterType" });
  // A Runner hire is configured from a working agent on the same runtime; its connection default is judged like any other.
  let adapterConfig: Record<string, unknown> = { model: params.model };
  let aiConnection: unknown;
  let sourceSettings: ReturnType<typeof runnerHireSourceSettings> | null = null;
  if (profile) {
    const boundSourceId = typeof params.sourceAgentId === "string" ? params.sourceAgentId : undefined;
    const source = await runnerHireSource(tx, companyId, profile, params.reportsTo as string, boundSourceId);
    if (!source && boundSourceId)
      throw conflict("The agent whose settings this hire was approved with is no longer available. Propose the hire again.",
        { code: "governance_hire_source_changed" });
    if (!source)
      throw unprocessable("No working agent of this company uses this Runner runtime yet. The owner creates the first one natively.",
        { code: "governance_hire_runtime_unavailable", provider: profile.provider, acpxAgent: profile.acpxAgent });
    const configured = runnerHireConfiguration(source, profile, params.model as string);
    adapterConfig = configured.adapterConfig;
    aiConnection = configured.binding ?? undefined;
    sourceSettings = runnerHireSourceSettings(source, configured);
  }
  // The same model rules as agent_set_model and experiment_start (model-admission.ts).
  const refusal = await modelRefusal({ companyId, runtime, model: params.model as string, catalog, adapterConfig, aiConnection, prepared: prepared ?? { adapterModels: new Map() } });
  if (refusal)
    throw unprocessable(refusal.message, refusal.reason === "catalog" ? { code: "governance_hire_catalog", field: "model" }
      : { code: refusal.reason === "profile" ? refusal.code : HIRE_MODEL_REFUSAL_CODES[refusal.reason],
        ...(refusal.reason === "not_offered" ? { adapterType: runtime.modelAdapterType } : {}) });
  const keys = params.desiredSkills as string[];
  const outside = keys.filter(key => !governanceCatalogAllowsSkill(catalog, key));
  if (outside.length) throw unprocessable("Every skill must be in the owner's catalog.", { code: "governance_hire_catalog", field: "desiredSkills", keys: outside });
  const skills = await skillRefusal(tx, companyId, params.adapterType as string, keys);
  if (skills) throw unprocessable(SKILL_REFUSALS[skills.reason][0], { code: SKILL_REFUSALS[skills.reason][1], keys: skills.keys });
  if (await agentAssignmentsClosed(tx, companyId, proposerId))
    throw conflict("A retiring agent cannot propose new workers.", { code: "governance_hire_manager_state" });
  await assertManagerInChain(tx, companyId, proposerId, params.reportsTo as string);
  const active = (await activeGovernedWorkerIds(tx, companyId)).length;
  const pending = await openOtherHireRequests(tx, companyId, newAgentId);
  if (active + pending >= hire.maxActiveGovernedWorkers)
    throw conflict("The owner's cap on active governed workers is reached (open hire requests count too).",
      { code: GOVERNANCE_HIRE_WORKER_CAP_CODE, maxActiveGovernedWorkers: hire.maxActiveGovernedWorkers, active, pending });
  const dailyLimit = hire.maxHiresPerDay ?? GOVERNANCE_DEFAULT_HIRE_DAILY_LIMIT;
  const recent = await tx.select({ id: governanceRequests.id }).from(governanceRequests).where(and(
    eq(governanceRequests.companyId, companyId), eq(governanceRequests.action, "worker_hire"),
    gt(governanceRequests.appliedAt, new Date(Date.now() - DAY_MS)))).limit(dailyLimit);
  if (recent.length >= dailyLimit)
    throw conflict("The owner's daily cap on governed hires is reached.", { code: GOVERNANCE_HIRE_DAILY_LIMIT_CODE, maxHiresPerDay: dailyLimit });
  return sourceSettings;
}

/** Native route check assertCanCreateAgentsForCompany (agents:create), re-run because the lifecycle service skips it. */
async function assertOwnerCanCreateAgents(tx: Transaction, by: Extract<ApplyBy, { type: "user" }>, companyId: string) {
  const decision = await authorizationService(tx as unknown as Db).decide({
    actor: by.actor as Parameters<ReturnType<typeof authorizationService>["decide"]>[0]["actor"],
    action: "agents:create", resource: { type: "company", companyId },
  });
  if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
}

/** The bound source settings as "key value" pairs for the approval card; nested values (the connection) as JSON. */
function sourceSettingsText(settings: unknown) {
  const entries = Object.entries(record(settings)).filter(([, value]) => value !== null && value !== undefined);
  return entries.length ? entries.map(([key, value]) => `${key} ${typeof value === "object" ? JSON.stringify(value) : String(value)}`).join(", ")
    : "no settings";
}

export const workerHireHandler: KindHandler<"worker_hire"> = {
  action: "worker_hire", targetType: "agent", reversible: false,
  async prepare(_db, _ctx, params) {
    // Only adapter types governance can hire into are ever listed (no discovery for anything else).
    const adapterType = typeof params.adapterType === "string" ? params.adapterType : "";
    const runtime = (GOVERNANCE_HIRE_ADAPTER_TYPES as readonly string[]).includes(adapterType) ? hireRuntime(params) : null;
    return prefetchAdapterModels(runtime ? [runtime.modelAdapterType] : []);
  },
  async resolveTarget(tx, { companyId, agentId, prepared }, params, policy) {
    // The worker's id is allocated at proposal and bound into the approval; the strict input schema never accepts it.
    const newAgentId = typeof params.newAgentId === "string" ? params.newAgentId : randomUUID();
    const desiredSkills = [...new Set(params.desiredSkills as string[])].sort();
    const bound = {
      newAgentId, name: params.name, role: params.role, title: params.title ?? null, capabilities: params.capabilities ?? null,
      adapterType: params.adapterType, model: params.model, desiredSkills, reportsTo: params.reportsTo,
      budgetMonthlyCents: params.budgetMonthlyCents, reason: params.reason,
      // Bound only for a Runner hire, so the parameters of every other hire keep their earlier shape.
      ...(params.adapterType === RUNNER ? { provider: params.provider ?? null, acpxAgent: params.acpxAgent ?? null } : {}),
    };
    // At apply the stored request names its source, which admission then keeps; a change to it fails the hash check.
    const source = await assertHireAdmissible(tx, companyId, agentId,
      { ...bound, ...(typeof params.sourceAgentId === "string" ? { sourceAgentId: params.sourceAgentId } : {}) }, newAgentId, policy, prepared);
    return { type: "agent", id: newAgentId, issueId: null, projectId: null, params: { ...bound, ...(source ?? {}) }, expectedRevision: ABSENT,
      ownedByRequester: false };
  },
  async currentRevision(tx, _companyId, targetId) {
    // Agent ids are global: any existing row with this id is drift.
    const [existing] = await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, targetId));
    return existing ? "hire:exists" : ABSENT;
  },
  approvalText: params => ({
    title: "Create one bounded worker (native hire approval follows)",
    summary: `Create agent ${params.newAgentId} named "${params.name}" (role ${params.role}, ${params.adapterType}`
      + `${params.adapterType === RUNNER ? ` ${[params.provider, params.acpxAgent].filter(Boolean).join("/")}` : ""}, model "${params.model}") `
      + `reporting to agent ${params.reportsTo}, with skills [${(params.desiredSkills as string[]).join(", ")}] and a monthly budget of `
      + `${params.budgetMonthlyCents} cents. Applying creates it pending approval with hiring disabled (canCreateAgents false) and no timer `
      + "heartbeat, plus a native hire approval: the worker activates only when the native hire is approved, which sets the budget hard stop. "
      + (params.adapterType === RUNNER && params.sourceAgentId ? `It takes these settings from agent ${params.sourceAgentId}: ${sourceSettingsText(params.sourceSettings)}. `
        + "If that agent or any of these settings changes before you apply, the request is refused and must be proposed again. " : "")
      + `Not automatically reversible; reject the native hire to stop it. Reason: ${params.reason}`,
  }),
  autoApplicable: () => true,
  async apply(tx, request, by) {
    if (by.type !== "user") throw forbidden("Governed hires require an owner apply.");
    await assertOwnerCanCreateAgents(tx, by, request.companyId);
    const params = request.params;
    const txDb = tx as unknown as Db;
    const publications: ActivityPublication[] = [];
    // A Runner hire is configured from the profile's source agent, read again under the company lock.
    const profile = hireRunnerProfile(params);
    const source = profile ? await runnerHireSource(tx, request.companyId, profile, params.reportsTo as string,
      typeof params.sourceAgentId === "string" ? params.sourceAgentId : undefined) : null;
    if (profile && !source)
      throw conflict("The agent whose settings this hire was approved with is no longer available.", { code: "governance_hire_source_changed" });
    const runner = profile && source ? runnerHireConfiguration(source, profile, params.model as string) : null;
    let aiConnectionInstall: { connectionId: string; createdByUserId: string | null } | undefined;
    if (runner?.binding) {
      // The native hire route's check (validateManagedAgentBinding) for the applying owner.
      const selection = await aiConnectionService(txDb).select({
        companyId: request.companyId, agentId: params.newAgentId as string, userId: by.userId, adapterType: RUNNER,
        model: params.model, runnerProvider: runner.adapterConfig.provider, acpxAgent: runner.adapterConfig.acpxAgent,
        binding: runner.binding, allowUninstalledPersonal: true, allowUninstalledShared: false,
      }).catch((error: unknown) => {
        const code = error instanceof HttpError ? String(record(error.details).code) : "";
        if (runner.binding?.mode === "responsible_user" && CONNECTION_NOT_READY_CODES.has(code)) return null;
        throw error;
      });
      if (selection) aiConnectionInstall = { connectionId: selection.connection.id, createdByUserId: by.userId };
    }
    const adapterConfig = writePaperclipSkillSyncPreference(runner ? runner.adapterConfig : { model: params.model as string },
      params.desiredSkills as string[]);
    const hireRuntimeConfig = runner?.binding ? { ...HIRE_RUNTIME_CONFIG, aiConnection: runner.binding } : HIRE_RUNTIME_CONFIG;
    const metadata = { governanceRequestId: request.id, policyRevision: request.policyRevision };
    const created = await requestAgentHireInTransaction(txDb, publications, request.companyId, {
      id: params.newAgentId as string, name: params.name as string, role: params.role as string,
      title: (params.title as string | null) ?? null, capabilities: (params.capabilities as string | null) ?? null,
      reportsTo: params.reportsTo as string, adapterType: params.adapterType as string, adapterConfig,
      runtimeConfig: hireRuntimeConfig, ...(runner ? { defaultEnvironmentId: runner.defaultEnvironmentId } : {}),
      budgetMonthlyCents: params.budgetMonthlyCents as number,
      // Explicit: a new agent otherwise defaults to canCreateAgents true.
      permissions: { canCreateAgents: false }, metadata,
      // Forced, regardless of the company's requireBoardApprovalForNewAgents setting.
      status: "pending_approval", spentMonthlyCents: 0, lastHeartbeatAt: null,
    }, {
      runnerResolved: true, createdByAgentId: request.agentId, createdByUserId: null, responsibleUserId: by.userId,
      ...(aiConnectionInstall ? { aiConnectionInstall } : {}),
    });
    // Post-conditions of the native create; any miss rolls the whole apply back.
    const permissions = (created.permissions ?? {}) as Record<string, unknown>;
    if (created.status !== "pending_approval" || permissions.canCreateAgents !== false
        || created.budgetMonthlyCents !== params.budgetMonthlyCents
        || agentWakesOnItsOwn({ adapterType: created.adapterType, status: "idle", runtimeConfig: created.runtimeConfig }))
      throw conflict("The native hire did not keep the governed bounds.", { code: "governance_hire_bounds" });
    const runtimeConfig = (created.runtimeConfig ?? {}) as Record<string, unknown>;
    const payload = {
      name: created.name, role: created.role, title: created.title ?? null, icon: created.icon ?? null, appearance: created.appearance,
      reportsTo: created.reportsTo ?? null, capabilities: created.capabilities ?? null, adapterType: created.adapterType,
      adapterConfig: created.adapterConfig, runtimeConfig, budgetMonthlyCents: created.budgetMonthlyCents,
      desiredSkills: params.desiredSkills, metadata: created.metadata ?? metadata, agentId: created.id, requestedByAgentId: request.agentId,
      requestedConfigurationSnapshot: { adapterType: created.adapterType, adapterConfig: created.adapterConfig, runtimeConfig,
        desiredSkills: params.desiredSkills },
      governanceRequestId: request.id,
    };
    // No requesting agent or user: no agent can resubmit an edited payload. A Board user still can, through the native
    // request-revision and resubmit flow, and activation applies the payload as it then stands; the bounds are not
    // re-checked natively. governedWorkerBoundsDrift reports such a worker in the coverage view.
    const approval = await approvalRecords(txDb).create(request.companyId, {
      type: "hire_agent", requestedByAgentId: null, requestedByUserId: null, status: "pending", payload,
      decisionNote: null, decidedByUserId: null, decidedAt: null, updatedAt: new Date(),
    });
    // The native hire route's audit row for the card it creates.
    publications.push((await persistActivity(txDb, {
      companyId: request.companyId, actorType: "user", actorId: by.userId, action: "approval.created", entityType: "approval", entityId: approval.id,
      details: { type: "hire_agent", linkedAgentId: created.id, source: "governance", governanceRequestId: request.id },
    })).publication);
    publications.push((await persistActivity(txDb, {
      companyId: request.companyId, actorType: "user", actorId: by.userId, action: "agent.hire_created", entityType: "agent", entityId: created.id,
      details: { source: "governance", governanceRequestId: request.id, requestedByAgentId: request.agentId, name: created.name, role: created.role,
        requiresApproval: true, approvalId: approval.id, desiredSkills: params.desiredSkills, budgetMonthlyCents: created.budgetMonthlyCents,
        adapterType: created.adapterType, model: params.model, reason: params.reason },
    })).publication);
    return {
      result: { agentId: created.id, approvalId: approval.id, status: created.status, name: created.name, role: created.role,
        adapterType: created.adapterType, model: params.model, desiredSkills: params.desiredSkills, reportsTo: created.reportsTo,
        budgetMonthlyCents: created.budgetMonthlyCents, canCreateAgents: false, heartbeatEnabled: false, reason: params.reason,
        ...(by.automatic ? { nativeHireApproval: "automatic_after_commit" } : {}) },
      publications,
      // Pre-authorized by the owner's policy: the native hire card is approved right after commit, with no second wait.
      ...(by.automatic ? { approveHire: { approvalId: approval.id, userId: by.userId } } : {}),
    };
  },
};

/** The owner credited with a withdrawal: the one who authorized the current policy revision while still an active owner. */
async function activeOwnerOrNull(db: Db, companyId: string, userId: string | null) {
  if (!userId) return null;
  const [owner] = await db.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
    eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"), eq(companyMemberships.principalId, userId),
    eq(companyMemberships.membershipRole, "owner"), eq(companyMemberships.status, "active")));
  return owner ? userId : null;
}

/**
 * Governed hires a sweep at policy `revision` withdraws: applied worker_hire requests of another revision whose agent
 * is still pending native approval, or whose withdrawal was started and not finished. Shared by
 * withdrawStaleGovernedHires and the policy dry-run preview so both name the same hires.
 */
export async function selectStaleGovernedHires(db: Pick<Db, "select">, companyId: string, revision: number) {
  return db.select({ requestId: governanceRequests.id, agentId: agents.id, agentName: agents.name, policyRevision: governanceRequests.policyRevision })
    .from(governanceRequests).innerJoin(agents, and(eq(agents.companyId, companyId), eq(agents.id, governanceRequests.targetId)))
    .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.action, "worker_hire"), isNotNull(governanceRequests.appliedAt),
      ne(governanceRequests.policyRevision, revision),
      or(eq(agents.status, "pending_approval"),
        sql`(${governanceRequests.applyResult} ? 'withdrawing') and not (${governanceRequests.applyResult} ? 'withdrawn')`)))
    .orderBy(asc(governanceRequests.appliedAt), asc(governanceRequests.id));
}

/**
 * Reject governed hires still pending native approval whose worker_hire was applied under an older policy
 * revision (every policy save closes open governance requests). Uses the native lifecycle rejectHire on the
 * root connection. The rejection is credited to the owner who authorized the current policy revision (the
 * policy change is the decision), as long as that owner is still active; otherwise to the owner whose action
 * triggered it (triggeredBy). Both are recorded in the audit details. Called after the policy save commits and
 * on the owner's request list (a retry when a post-commit withdrawal failed).
 *
 * Retry-safe in three committed steps: (1) mark the request applyResult.withdrawing; (2) reject every open
 * hire_agent card bound to the request (payload.governanceRequestId, so a Board-edited card without agentId is
 * found too), then the agent itself if it is still pending; (3) in one transaction, replace the marker with
 * applyResult.withdrawn and write the governance.hire_withdrawn audit row. A failure after (1) leaves the marker,
 * so the next sweep resumes from it even though the agent is no longer pending. A hire the Board activated first
 * is not withdrawn (the marker is cleared; coverage reports the worker).
 */
export async function withdrawStaleGovernedHires(db: Db, companyId: string, triggeredBy: string) {
  const [latest] = await db.select({ revision: governancePolicyRevisions.revision, authorizedBy: governancePolicyRevisions.authorizedBy })
    .from(governancePolicyRevisions)
    .where(eq(governancePolicyRevisions.companyId, companyId)).orderBy(desc(governancePolicyRevisions.revision)).limit(1);
  const revision = latest?.revision ?? 0;
  const stale = await selectStaleGovernedHires(db, companyId, revision);
  if (!stale.length) return 0;
  const authorizedBy = latest?.authorizedBy ?? null;
  const decidedBy = (await activeOwnerOrNull(db, companyId, authorizedBy)) ?? triggeredBy;
  const lifecycle = createAgentLifecycle(db);
  const note = (from: number) => `Governed hire withdrawn: the governance policy changed (revision ${from} -> ${revision}).`;
  const readResult = async (requestId: string) => {
    const [row] = await db.select({ applyResult: governanceRequests.applyResult }).from(governanceRequests)
      .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.id, requestId)));
    return (row?.applyResult ?? {}) as Record<string, unknown>;
  };
  const writeResult = (executor: Pick<Db, "update">, requestId: string, applyResult: Record<string, unknown>) =>
    executor.update(governanceRequests).set({ applyResult })
      .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.id, requestId)));
  let withdrawn = 0;
  for (const row of stale) {
    try {
      // (1) Durable marker before any native effect.
      let applyResult = await readResult(row.requestId);
      if (applyResult.withdrawn) continue;
      const marker = (applyResult.withdrawing as Record<string, unknown> | undefined)
        ?? { at: new Date().toISOString(), policyRevision: revision, decidedBy };
      if (!applyResult.withdrawing) {
        applyResult = { ...applyResult, withdrawing: marker };
        await writeResult(db, row.requestId, applyResult);
      }
      // (2) Every open native card bound to this request, whatever its payload.agentId now says.
      const cards = await db.select({ id: approvals.id }).from(approvals).where(and(eq(approvals.companyId, companyId),
        eq(approvals.type, "hire_agent"), inArray(approvals.status, ["pending", "revision_requested"]),
        sql`${approvals.payload} ->> 'governanceRequestId' = ${row.requestId}`));
      const approvalIds: string[] = [];
      for (const card of cards) {
        const decision = await lifecycle.rejectHire({ approvalId: card.id }, decidedBy, note(row.policyRevision));
        if (decision?.approval?.status === "rejected") approvalIds.push(card.id);
      }
      const [agent] = await db.select({ status: agents.status }).from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.id, row.agentId)));
      if (agent?.status === "pending_approval") {
        const decision = await lifecycle.rejectHire(row.agentId, decidedBy, note(row.policyRevision));
        if (decision?.approval?.id) approvalIds.push(decision.approval.id);
      }
      const [after] = await db.select({ status: agents.status }).from(agents)
        .where(and(eq(agents.companyId, companyId), eq(agents.id, row.agentId)));
      if (after?.status === "pending_approval") throw new Error("The governed hire is still pending after the native rejection");
      if (after && after.status !== "terminated") {
        // The Board activated the hire before the withdrawal reached it: nothing was withdrawn.
        const { withdrawing: _withdrawing, ...rest } = applyResult;
        await writeResult(db, row.requestId, rest);
        logger.warn({ companyId, agentId: row.agentId, requestId: row.requestId, status: after.status },
          "Governed hire was activated natively before its withdrawal; reported in coverage");
        continue;
      }
      // (3) Outcome and audit together.
      const publication = await db.transaction(async tx => {
        // Row lock: a concurrent sweep (policy save and request list) records the outcome once.
        const [locked] = await tx.select({ applyResult: governanceRequests.applyResult }).from(governanceRequests)
          .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.id, row.requestId))).for("update");
        const current = (locked?.applyResult ?? {}) as Record<string, unknown>;
        if (current.withdrawn) return null;
        const { withdrawing: _withdrawing, ...rest } = current;
        await writeResult(tx as unknown as Db, row.requestId, { ...rest, withdrawn: { at: new Date().toISOString(), reason: "policy_changed",
          policyRevision: revision, approvalId: approvalIds[0] ?? null, approvalIds, decidedBy, startedAt: marker.at ?? null } });
        return (await persistActivity(tx as unknown as Db, {
          companyId, actorType: "user", actorId: decidedBy, action: "governance.hire_withdrawn", entityType: "agent", entityId: row.agentId,
          details: { requestId: row.requestId, reason: "policy_changed", fromPolicyRevision: row.policyRevision, toPolicyRevision: revision,
            approvalId: approvalIds[0] ?? null, approvalIds, policyAuthorizedBy: authorizedBy, triggeredBy },
        })).publication;
      });
      if (!publication) continue;
      withdrawn += 1;
      publishActivity(publication);
    } catch (error) {
      logger.warn({ err: error, companyId, agentId: row.agentId, requestId: row.requestId }, "Governed hire withdrawal failed; retried on the owner's next request review");
    }
  }
  return withdrawn;
}

/** Post-commit sweep: never fails the caller (the policy save or the request list); a failure is logged and retried. */
export async function withdrawStaleGovernedHiresSafely(db: Db, companyId: string, triggeredBy: string) {
  try {
    return await withdrawStaleGovernedHires(db, companyId, triggeredBy);
  } catch (error) {
    logger.warn({ err: error, companyId }, "Governed hire withdrawal sweep failed; retried on the owner's next request review");
    return 0;
  }
}

/**
 * Governed workers (created by an applied worker_hire, not terminated, not withdrawn) whose native row no longer
 * matches the bound parameters: effective hiring authority (role-aware: a "ceo" without a recorded denial can hire
 * even with a stored false), a timer heartbeat that wakes it, a different role, monthly budget, adapter type, model,
 * desired skills or manager. Also any live agent that carries a worker_hire's governanceRequestId in its metadata but
 * is not that request's worker (for example, created by approving a Board-edited card without agentId): reported with
 * mismatch "unboundWorker". Native edits (including a Board resubmit of an edited hire payload before activation) are
 * allowed natively; this only reports them. Read-only.
 */
export async function governedWorkerBoundsDrift(db: Pick<Db, "select">, companyId: string) {
  const rows = await db.select({ request: governanceRequests, agent: agents }).from(governanceRequests)
    .innerJoin(agents, and(eq(agents.companyId, companyId), eq(agents.id, governanceRequests.targetId)))
    .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.action, "worker_hire"),
      isNotNull(governanceRequests.appliedAt), ne(agents.status, "terminated")));
  const drift = rows.flatMap(({ request, agent }) => {
    const params = request.params as Record<string, unknown>;
    const adapterConfig = (agent.adapterConfig ?? {}) as Record<string, unknown>;
    const mismatches: string[] = [];
    if (normalizeAgentPermissions(agent.permissions, { role: agent.role }).canCreateAgents !== false) mismatches.push("canCreateAgents");
    if (agentWakesOnItsOwn({ adapterType: agent.adapterType, status: "idle", runtimeConfig: agent.runtimeConfig })) mismatches.push("heartbeat");
    if (agent.role !== params.role) mismatches.push("role");
    if (agent.budgetMonthlyCents !== params.budgetMonthlyCents) mismatches.push("budgetMonthlyCents");
    if (agent.adapterType !== params.adapterType) mismatches.push("adapterType");
    if (adapterConfig.model !== params.model) mismatches.push("model");
    const skills = readPaperclipSkillSyncPreference(adapterConfig).desiredSkillEntries.map(entry => entry.key).sort();
    const bound = [...((params.desiredSkills as string[] | undefined) ?? [])].sort();
    if (JSON.stringify(skills) !== JSON.stringify(bound)) mismatches.push("desiredSkills");
    if ((agent.reportsTo ?? null) !== params.reportsTo) mismatches.push("reportsTo");
    return mismatches.length ? [{ agentId: agent.id, name: agent.name, requestId: request.id, status: agent.status, mismatches }] : [];
  });
  const unbound = await db.select({ agent: agents, requestId: governanceRequests.id }).from(agents)
    .innerJoin(governanceRequests, and(eq(governanceRequests.companyId, companyId),
      sql`${governanceRequests.id}::text = ${agents.metadata} ->> 'governanceRequestId'`))
    .where(and(eq(agents.companyId, companyId), ne(agents.status, "terminated"), eq(governanceRequests.action, "worker_hire"),
      or(isNull(governanceRequests.targetId), ne(governanceRequests.targetId, agents.id))));
  return [...drift, ...unbound.map(({ agent, requestId }) => ({ agentId: agent.id, name: agent.name, requestId, status: agent.status,
    mismatches: ["unboundWorker"] }))];
}
