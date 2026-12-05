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
 * - Adapter: only GOVERNANCE_HIRE_ADAPTER_TYPES (no route-only create defaults governance would skip),
 *   enabled natively; the model must also be in the native adapter model list.
 * - reportsTo: the proposer itself or an agent above it in its reportsTo chain; not terminated, pending
 *   or retiring.
 * - The created runtime never wakes on its own (timer heartbeat disabled), canCreateAgents is explicitly
 *   false, the "ceo" role is refused, and the hire carries no permission grants, instructions, environment,
 *   AI connection or secrets.
 *
 * Invalidation after the native hire exists: every policy save closes open governance requests. A governed
 * hire still pending native approval whose request was applied under an older policy revision is rejected
 * through the native lifecycle rejectHire (never an approval cancel), credited to the owner who authorized the
 * current policy revision while still active (else the owner whose action triggered it).
 *
 * Native model lists are read before the transaction (prepare), never under the company lock.
 */
import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import {
  activityLog, agents, approvals, companyMemberships, companySkills, governancePolicyRevisions, governanceRequests, type Db,
} from "@paperclipai/db";
import {
  GOVERNANCE_DEFAULT_HIRE_DAILY_LIMIT, GOVERNANCE_HIRE_ADAPTER_TYPES, GOVERNANCE_HIRE_ROLES, governanceHireDisabledReason,
  type GovernancePolicy,
} from "@paperclipai/shared";
import { readPaperclipSkillSyncPreference, writePaperclipSkillSyncPreference } from "@paperclipai/adapter-utils/server-utils";
import { normalizeAgentPermissions } from "../../lib/agent-permissions.js";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "../../errors.js";
import { findActiveServerAdapter } from "../../adapters/registry.js";
import { logger } from "../../middleware/logger.js";
import { persistActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { adapterSettingsService } from "../adapter-settings.js";
import { agentAssignmentsClosed } from "../agent-assignability.js";
import { createAgentLifecycle, requestAgentHireInTransaction } from "../agent-lifecycle.js";
import { approvalRecords } from "../approvals.js";
import { authorizationDeniedDetails, authorizationService } from "../authorization.js";
import { isConnectorSkill } from "../connector-runtime.js";
import { agentWakesOnItsOwn } from "../routine-standing-checks.js";
import { governanceRequestStillOpen } from "./experiment-kinds.js";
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
  if (!catalog.allowedModels.some(entry => entry.adapterType === adapterType && entry.model === params.model))
    throw unprocessable("The model is not in the owner's catalog for this adapter type.", { code: "governance_hire_catalog", field: "model" });
  // Read before the transaction (prepare): native discovery never runs under the company lock. Without it, nothing is verified.
  const offered = prepared?.adapterModels.get(adapterType) ?? [];
  if (!offered.length)
    throw unprocessable("The native adapter model list is empty, so the model cannot be verified.", { code: "governance_model_list_unavailable" });
  if (!offered.some(model => model.id === params.model))
    throw unprocessable("The native adapter does not offer this model.", { code: "governance_model_not_offered", adapterType });
  const keys = params.desiredSkills as string[];
  const outside = keys.filter(key => !catalog.allowedSkillKeys.includes(key));
  if (outside.length) throw unprocessable("Every skill must be in the owner's catalog.", { code: "governance_hire_catalog", field: "desiredSkills", keys: outside });
  const reserved = keys.filter(key => isConnectorSkill(key));
  if (reserved.length)
    throw unprocessable("Connector skills cannot be assigned through governance.", { code: "governance_skills_reserved", keys: reserved });
  const found = keys.length ? await tx.select({ key: companySkills.key, accessSourceId: companySkills.accessSourceId }).from(companySkills)
    .where(and(eq(companySkills.companyId, companyId), inArray(companySkills.key, keys))) : [];
  const missing = keys.filter(key => !found.some(row => row.key === key));
  if (missing.length) throw unprocessable("Every skill must be a company skill.", { code: "governance_skills_missing", keys: missing });
  const restricted = found.filter(row => row.accessSourceId !== null).map(row => row.key);
  if (restricted.length)
    throw unprocessable("Restricted-source skills need native authorization; assign them natively.", { code: "governance_skills_restricted", keys: restricted });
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
}

/** Native route check assertCanCreateAgentsForCompany (agents:create), re-run because the lifecycle service skips it. */
async function assertOwnerCanCreateAgents(tx: Transaction, by: Extract<ApplyBy, { type: "user" }>, companyId: string) {
  const decision = await authorizationService(tx as unknown as Db).decide({
    actor: by.actor as Parameters<ReturnType<typeof authorizationService>["decide"]>[0]["actor"],
    action: "agents:create", resource: { type: "company", companyId },
  });
  if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
}

export const workerHireHandler: KindHandler<"worker_hire"> = {
  action: "worker_hire", targetType: "agent", reversible: false,
  async prepare(_db, _ctx, params) {
    // Only adapter types governance can hire into are ever listed (no discovery for anything else).
    const adapterType = typeof params.adapterType === "string" ? params.adapterType : "";
    return prefetchAdapterModels((GOVERNANCE_HIRE_ADAPTER_TYPES as readonly string[]).includes(adapterType) ? [adapterType] : []);
  },
  async resolveTarget(tx, { companyId, agentId, prepared }, params, policy) {
    // The worker's id is allocated at proposal and bound into the approval; the strict input schema never accepts it.
    const newAgentId = typeof params.newAgentId === "string" ? params.newAgentId : randomUUID();
    const desiredSkills = [...new Set(params.desiredSkills as string[])].sort();
    const bound = {
      newAgentId, name: params.name, role: params.role, title: params.title ?? null, capabilities: params.capabilities ?? null,
      adapterType: params.adapterType, model: params.model, desiredSkills, reportsTo: params.reportsTo,
      budgetMonthlyCents: params.budgetMonthlyCents, reason: params.reason,
    };
    await assertHireAdmissible(tx, companyId, agentId, bound, newAgentId, policy, prepared);
    return { type: "agent", id: newAgentId, issueId: null, projectId: null, params: bound, expectedRevision: ABSENT, ownedByRequester: false };
  },
  async currentRevision(tx, _companyId, targetId) {
    // Agent ids are global: any existing row with this id is drift.
    const [existing] = await tx.select({ id: agents.id }).from(agents).where(eq(agents.id, targetId));
    return existing ? "hire:exists" : ABSENT;
  },
  approvalText: params => ({
    title: "Create one bounded worker (native hire approval follows)",
    summary: `Create agent ${params.newAgentId} named "${params.name}" (role ${params.role}, ${params.adapterType}, model "${params.model}") `
      + `reporting to agent ${params.reportsTo}, with skills [${(params.desiredSkills as string[]).join(", ")}] and a monthly budget of `
      + `${params.budgetMonthlyCents} cents. Applying creates it pending approval with hiring disabled (canCreateAgents false) and no timer `
      + "heartbeat, plus a native hire approval: the worker activates only when the native hire is approved, which sets the budget hard stop. "
      + `Not automatically reversible; reject the native hire to stop it. Reason: ${params.reason}`,
  }),
  // Approval-only. The policy schema also refuses this kind in autoApply.
  autoApplicable: () => false,
  async apply(tx, request, by) {
    if (by.type !== "user") throw forbidden("Governed hires require an owner apply.");
    await assertOwnerCanCreateAgents(tx, by, request.companyId);
    const params = request.params;
    const txDb = tx as unknown as Db;
    const publications: ActivityPublication[] = [];
    const adapterConfig = writePaperclipSkillSyncPreference({ model: params.model as string }, params.desiredSkills as string[]);
    const metadata = { governanceRequestId: request.id, policyRevision: request.policyRevision };
    const created = await requestAgentHireInTransaction(txDb, publications, request.companyId, {
      id: params.newAgentId as string, name: params.name as string, role: params.role as string,
      title: (params.title as string | null) ?? null, capabilities: (params.capabilities as string | null) ?? null,
      reportsTo: params.reportsTo as string, adapterType: params.adapterType as string, adapterConfig,
      runtimeConfig: HIRE_RUNTIME_CONFIG, budgetMonthlyCents: params.budgetMonthlyCents as number,
      // Explicit: a new agent otherwise defaults to canCreateAgents true.
      permissions: { canCreateAgents: false }, metadata,
      // Forced, regardless of the company's requireBoardApprovalForNewAgents setting.
      status: "pending_approval", spentMonthlyCents: 0, lastHeartbeatAt: null,
    }, {
      runnerResolved: true, createdByAgentId: request.agentId, createdByUserId: null, responsibleUserId: by.userId,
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
        budgetMonthlyCents: created.budgetMonthlyCents, canCreateAgents: false, heartbeatEnabled: false, reason: params.reason },
      publications,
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
