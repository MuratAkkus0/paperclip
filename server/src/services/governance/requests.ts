import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, gt, inArray, isNull, sql } from "drizzle-orm";
import {
  activityLog, agents, approvals, companies, companyMemberships, governanceRequests, heartbeatRuns, instanceUserRoles, issueRecoveryActions, issues,
  type Db,
} from "@paperclipai/db";
import {
  GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT, GOVERNANCE_KIND_NOT_ALLOWED_CODE, governanceProposalLimits,
  governanceRequestKindRefusal, type GovernanceDecisionOutcome, type GovernancePolicy,
  type GovernanceRequest, type GovernanceRequestCheck, type GovernanceRequestInput,
} from "@paperclipai/shared";
import { canonicalJson } from "@paperclipai/shared/portability-hash";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "../../errors.js";
import { logActivity, persistActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { approvalRecords, approvalService } from "../approvals.js";
import { logger } from "../../middleware/logger.js";
import { authorizationService } from "../authorization.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import { NATIVE_PROVIDER_USAGE_LIMIT } from "../native-runtime/provider-limit-resume.js";
import { scheduleAgentLifecycle } from "../agent-lifecycle.js";
import { assertGovernanceOwner, getGovernancePolicy } from "./policy.js";
import { cancelRecoveryInTransaction } from "./recovery.js";
import {
  GOVERNANCE_KIND_HANDLERS, requestParams, type ApplyActor, type ApplyBy, type ApplyOutcome, type KindHandler, type ReadActor, type ResolvedTarget,
  type StoredRequest, type Transaction,
} from "./request-kinds.js";
import { invalidateGovernanceRequest, invalidateStaleGovernanceRequests, type GovernanceInvalidationReason } from "./request-invalidation.js";
import { summarizeForHistory } from "./display-sanitize.js";
import { recordGovernedHireCapRefusal } from "./hire-kinds.js";
import { completeGovernedAgentDeletion, type GovernedAgentDeletionDeps } from "./delete-kinds.js";
import { notifyGovernanceRequestOwnerDecision } from "./owner-decision-notify.js";

type Row = typeof governanceRequests.$inferSelect;
type Approval = typeof approvals.$inferSelect;
type Actor = ReadActor;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
/** When a request created now stops waiting: the owner's policy.proposals.expiryHours, 24 hours by default. */
const expiryOf = (policy: GovernancePolicy, now: Date) => new Date(now.getTime() + governanceProposalLimits(policy).expiryHours * HOUR_MS);
const SYSTEM_ACTOR_ID = "governance-requests";

export async function lockCompany(tx: Transaction, companyId: string) {
  const [company] = await tx.select({ id: companies.id }).from(companies)
    .where(eq(companies.id, companyId)).for("no key update");
  if (!company) throw notFound("Company not found");
}

function sha256(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

/** sha256 of the canonical JSON of the action, its target and the exact parameters. */
export function governanceParamsHash(action: string, target: { type: string; id: string }, params: Record<string, unknown>) {
  return sha256(canonicalJson({ action, target, params }));
}

/** The Phase 1 approval card for provider recovery. Kept byte-for-byte so existing approvals still match. */
function recoveryApprovalPayload(request: Pick<Row, "id" | "actionHash" | "incidentId" | "issueId" | "sourceRunId" | "policyRevision" | "expiresAt">) {
  return {
    title: "Cancel one automatic provider retry",
    summary: "Cancel automatic recovery for this failed run. Manual Retry remains available on the task.",
    governanceRequestId: request.id, governanceActionHash: request.actionHash,
    incidentId: request.incidentId, issueId: request.issueId, sourceRunId: request.sourceRunId,
    policyRevision: request.policyRevision, expiresAt: request.expiresAt.toISOString(),
  };
}

/**
 * The approval card for Phase 3 kinds. Bound to the request id, params hash,
 * expected native revision, policy revision and expiry. The text comes only
 * from the bound parameters, so it is deterministic.
 */
function kindApprovalPayload(handler: KindHandler, request: Pick<Row, "id" | "action" | "actionHash" | "targetType" | "targetId" | "params"
  | "paramsHash" | "expectedRevision" | "policyRevision" | "expiresAt">) {
  return {
    ...handler.approvalText(request.params),
    governanceRequestId: request.id, governanceActionHash: request.actionHash, governanceAction: request.action,
    governanceParamsHash: request.paramsHash, targetType: request.targetType, targetId: request.targetId,
    expectedRevision: request.expectedRevision, policyRevision: request.policyRevision, expiresAt: request.expiresAt.toISOString(),
  };
}

function approvalPayload(request: Row): Record<string, unknown> | null {
  if (request.action === "cancel_provider_recovery") return recoveryApprovalPayload(request);
  const handler = GOVERNANCE_KIND_HANDLERS[request.action];
  return handler ? kindApprovalPayload(handler, request) : null;
}

/** Exact match: approval type, requester, same key set and canonically equal values. */
function matchesApproval(request: Row, approval: Approval | null) {
  const expected = approvalPayload(request);
  return Boolean(expected) && approval?.type === "request_board_approval" &&
    approval.requestedByAgentId === request.agentId &&
    Object.keys(approval.payload).length === Object.keys(expected!).length &&
    Object.entries(expected!).every(([key, value]) => canonicalJson(approval.payload[key]) === canonicalJson(value));
}

function stateOf(request: Row, approval: Approval | null, revision: number, now = new Date()): GovernanceRequest["state"] {
  if (request.appliedAt) return "succeeded";
  if (request.invalidatedAt) {
    const reason = (request.applyResult as { invalidated?: GovernanceInvalidationReason } | null)?.invalidated;
    return reason === "expired" ? "expired" : reason === "rejected" ? "rejected" : "canceled";
  }
  // System-origin requests never have a native approval: only the owner's own apply decides them.
  if (request.origin === "system") {
    if (request.policyRevision !== revision) return "canceled";
    return request.expiresAt <= now ? "expired" : "awaiting_owner";
  }
  if (!matchesApproval(request, approval) || approval?.status === "cancelled") return "canceled";
  // The owner's rejection decides the request, even once it has expired or the policy has moved since.
  if (approval?.status === "rejected") return "rejected";
  if (request.policyRevision !== revision) return "canceled";
  if (request.expiresAt <= now) return "expired";
  return approval?.status === "approved" ? "authorized" : "awaiting_approval";
}

function invalidationFor(state: GovernanceRequest["state"], request: Row, revision: number): GovernanceInvalidationReason {
  if (state === "expired") return "expired";
  if (state === "rejected") return "rejected";
  return request.policyRevision !== revision ? "policy_changed" : "approval_cancelled";
}

const OPEN_REQUEST_STATES: ReadonlySet<GovernanceRequest["state"]> = new Set(["awaiting_owner", "awaiting_approval", "authorized"]);

/**
 * Of the given unapplied, unclosed requests, return the first one that can
 * still be applied (awaiting the owner, awaiting native approval, or
 * authorized). Every other one (expired, rejected, cancelled approval, older
 * policy revision) is closed now, so a stale row is never reused. Called under
 * the company lock.
 */
export async function settleOpenGovernanceRequests(tx: Transaction, rows: Array<{ request: Row; approval: Approval | null }>,
  revision: number, now = new Date()) {
  let open: Row | undefined;
  for (const { request, approval } of rows) {
    if (request.appliedAt || request.invalidatedAt) continue;
    const state = stateOf(request, approval, revision, now);
    if (OPEN_REQUEST_STATES.has(state)) { open ??= request; continue; }
    await invalidateGovernanceRequest(tx, request, invalidationFor(state, request, revision));
  }
  return open;
}

const CLOSED_STATES: ReadonlySet<GovernanceRequest["state"]> = new Set(["rejected", "expired", "canceled"]);
const DECISION_NOTE_MAX = 500;

/** Deterministic approval-card text from the bound parameters only (the same text the native card shows). */
function describe(request: Row): GovernanceRequest["description"] {
  if (request.action === "cancel_provider_recovery") {
    const { title, summary } = recoveryApprovalPayload(request);
    return { title, summary };
  }
  const handler = GOVERNANCE_KIND_HANDLERS[request.action];
  if (!handler) return null;
  try {
    const { title, summary } = handler.approvalText(request.params);
    return { title, summary };
  } catch {
    // Parameters stored by an older version that no longer fit the current text builder.
    return null;
  }
}

/**
 * Why a request closed without apply: the reason stored when it was closed, else the one its current state
 * implies (a rejected or cancelled native approval, expiry or a newer policy revision not yet recorded).
 */
function closureOf(request: Row, approval: Approval | null, state: GovernanceRequest["state"], revision: number): GovernanceRequest["closure"] {
  if (request.appliedAt || !CLOSED_STATES.has(state)) return null;
  const recorded = (request.applyResult as { invalidated?: GovernanceInvalidationReason } | null)?.invalidated;
  // Only the owner's own rejection note: a governance close cancels the native card with a system note.
  const note = approval?.status === "rejected" ? approval.decisionNote?.trim() : undefined;
  return {
    reason: recorded ?? invalidationFor(state, request, revision),
    source: recorded ? "recorded" : "derived",
    closedAt: request.invalidatedAt ? request.invalidatedAt.toISOString() : null,
    decisionNote: note ? (note.length > DECISION_NOTE_MAX ? `${note.slice(0, DECISION_NOTE_MAX)}…` : note) : null,
  };
}

function view(request: Row, approval: Approval | null, revision: number): GovernanceRequest {
  const result = (request.applyResult ?? {}) as Record<string, unknown>;
  const revisionId = (key: string) => typeof result[key] === "string" ? result[key] as string : null;
  const state = stateOf(request, approval, revision);
  const params = request.action === "cancel_provider_recovery" && !request.paramsHash ? { incidentId: request.incidentId } : request.params;
  return {
    id: request.id, action: request.action,
    target: { type: request.targetType as GovernanceRequest["target"]["type"], id: (request.targetId ?? request.incidentId)! },
    params,
    paramsHash: request.paramsHash, expectedRevision: request.expectedRevision,
    incidentId: request.incidentId, issueId: request.issueId, sourceRunId: request.sourceRunId, approvalId: request.approvalId,
    appliedBy: request.appliedAt
      ? { type: request.appliedByType ?? "user", id: request.appliedById ?? "unknown" }
      : null,
    state,
    origin: request.origin,
    policyRevision: request.policyRevision, expiresAt: request.expiresAt.toISOString(),
    preRevisionId: revisionId("preRevisionId"), postRevisionId: revisionId("postRevisionId"),
    result: request.appliedAt && request.applyResult ? request.applyResult : null,
    requestedByAgentId: request.agentId, requesterRunId: request.requesterRunId,
    createdAt: request.createdAt.toISOString(), appliedAt: request.appliedAt ? request.appliedAt.toISOString() : null,
    description: describe(request),
    displayParams: summarizeForHistory(params ?? {}) as Record<string, unknown>,
    closure: closureOf(request, approval, state, revision),
  };
}

/**
 * Agent-facing copy of a request: the soft-retirement impact plan lists task
 * ids of every open task of the target, which the requesting agent may not be
 * allowed to read natively. Agents get the counts only; the owner route keeps
 * the full result.
 */
function forAgent(projected: GovernanceRequest): GovernanceRequest {
  // The native approval decision note is the owner's text on the Board card; agents get the reason code only.
  const request = projected.closure?.decisionNote ? { ...projected, closure: { ...projected.closure, decisionNote: null } } : projected;
  const openIssues = request.result?.openIssues as { total?: unknown; byStatus?: Record<string, { count?: unknown }> } | undefined;
  if (!openIssues?.byStatus) return request;
  const byStatus = Object.fromEntries(Object.entries(openIssues.byStatus)
    .map(([status, entry]) => [status, { count: entry?.count ?? 0 }]));
  return { ...request, result: { ...request.result, openIssues: { ...openIssues, byStatus } } };
}

function stored(request: Row): StoredRequest {
  return {
    id: request.id, companyId: request.companyId, agentId: request.agentId, action: request.action,
    targetId: request.targetId, params: request.params, expectedRevision: request.expectedRevision,
    policyRevision: request.policyRevision,
  };
}

async function visibleTask(db: Db | Transaction, actor: Actor, companyId: string, issueId: string, projectId: string | null) {
  const [decision] = await authorizationService(db as Db).decideReads(actor, [{ type: "issue", companyId, issueId, projectId }]);
  return decision?.allowed;
}

export async function listGovernanceRequests(db: Db, companyId: string, actor: Actor, agentId?: string) {
  const { policy, revision } = await getGovernancePolicy(db, companyId);
  if (agentId && policy.mode === "disabled") throw forbidden("Governance is disabled");
  // Withdraw native approval cards of requests that expired or whose policy
  // revision moved, so stale Board cards do not linger.
  await db.transaction(async tx => {
    await lockCompany(tx, companyId);
    const current = await getGovernancePolicy(tx, companyId);
    await invalidateStaleGovernanceRequests(tx, companyId, current.revision);
  });
  const rows = await db.select({ request: governanceRequests, approval: approvals, taskId: issues.id, projectId: issues.projectId })
    .from(governanceRequests)
    .leftJoin(issues, and(eq(issues.companyId, companyId), eq(issues.id, governanceRequests.issueId)))
    .leftJoin(approvals, and(eq(approvals.companyId, companyId), eq(approvals.id, governanceRequests.approvalId)))
    .where(and(eq(governanceRequests.companyId, companyId), agentId ? eq(governanceRequests.agentId, agentId) : undefined))
    .orderBy(desc(governanceRequests.createdAt)).limit(50);
  if (!rows.length) return [];
  // Task-bound requests follow native task read access. Routine and agent
  // (soft retirement) requests are visible to the company owner and to the
  // requesting agent (agent reads are already limited to the agent's own requests).
  const taskRows = rows.filter(row => row.request.issueId);
  const access = taskRows.length ? await authorizationService(db).decideReads(actor, taskRows.map(row => ({
    type: "issue" as const, companyId, issueId: row.request.issueId!, projectId: row.projectId,
  }))) : [];
  const allowed = new Map(taskRows.map((row, i) => [row.request.id, access[i]?.allowed === true]));
  return rows.flatMap(row => {
    if (row.request.issueId) {
      // A task-bound request whose task is gone is hidden.
      if (!row.taskId || !allowed.get(row.request.id)) return [];
    } else if (!["routine", "agent", "experiment", "lesson"].includes(row.request.targetType)) return [];
    const projected = view(row.request, row.approval, revision);
    return [agentId ? forAgent(projected) : projected];
  });
}

function sameParams(existing: Row, input: GovernanceRequestInput) {
  if (existing.action !== input.action) return false;
  if (input.action === "cancel_provider_recovery") return existing.incidentId === input.incidentId;
  return Object.entries(requestParams(input)).every(([key, value]) => canonicalJson(existing.params[key]) === canonicalJson(value));
}

export async function activeOwner(tx: Pick<Db, "select">, companyId: string, userId: string | null) {
  if (!userId) return false;
  const [owner] = await tx.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
    eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
    eq(companyMemberships.principalId, userId), eq(companyMemberships.membershipRole, "owner"),
    eq(companyMemberships.status, "active"),
  )).for("share");
  return Boolean(owner);
}

/** Kinds whose automatic apply is a system action with no user on the native record, as before they could all be pre-authorized. */
const SYSTEM_APPLY_KINDS = new Set<string>(["routine_pause", "experiment_rollback"]);

/**
 * Who an automatic apply runs as. Two kinds stay system actions. Every other kind is applied as the owner who
 * authorized the policy revision (autoApplyAllowed verified that owner is active), so the native permission checks of
 * that kind run for a real user, exactly as when the owner applies it by hand.
 */
export async function automaticApplyBy(tx: Pick<Db, "select">, action: string, accountableUserId: string): Promise<ApplyBy> {
  if (SYSTEM_APPLY_KINDS.has(action)) return { type: "system", accountableUserId };
  // The owner's real standing, as their own session would carry it: an instance admin (always the case for the
  // local Board user) passes the native checks as an admin; any other owner passes by their own permission grants.
  const [admin] = await tx.select({ id: instanceUserRoles.id }).from(instanceUserRoles)
    .where(and(eq(instanceUserRoles.userId, accountableUserId), eq(instanceUserRoles.role, "instance_admin")));
  return { type: "user", userId: accountableUserId, automatic: true,
    actor: { type: "board", userId: accountableUserId, source: "session",
      ...(admin ? { isInstanceAdmin: true } : { ignoreInstanceAdmin: true }) } as ApplyActor };
}

/**
 * Applies a pre-authorized request in a savepoint: the request row is written first (a kind may hang its own record on
 * it before apply), then the kind applies, then the row is marked applied. A refusal by the kind or by a native check
 * (any error below 500) undoes all of it and is returned, so the caller files the request for the owner instead of
 * failing the proposal; an agent inside the owner's limits is never left without a path.
 */
async function applyAutomatically(tx: Transaction, input: {
  handler: KindHandler; base: typeof governanceRequests.$inferInsert; target: ResolvedTarget; accountableUserId: string;
  policy: GovernancePolicy; now: Date; db?: Db;
}): Promise<{ request: Row; outcome: ApplyOutcome } | { refused: { code: string | null; message: string } }> {
  const { handler, base, target, policy, now } = input;
  const by = await automaticApplyBy(tx, handler.action, input.accountableUserId);
  try {
    return await tx.transaction(async savepoint => {
      const [row] = await savepoint.insert(governanceRequests).values(base).returning();
      if (handler.recordBeforeApply) await handler.afterSubmit?.(savepoint, stored(row), target);
      const outcome = await handler.apply(savepoint, stored(row), by, policy, input.db ? { db: input.db } : undefined);
      const [request] = await savepoint.update(governanceRequests)
        .set({ appliedAt: now, appliedByType: "system", appliedById: SYSTEM_ACTOR_ID, applyResult: outcome.result })
        .where(eq(governanceRequests.id, row.id)).returning();
      if (!handler.recordBeforeApply) await handler.afterSubmit?.(savepoint, stored(request), target);
      return { request, outcome };
    });
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    const code = (error.details as { code?: unknown } | undefined)?.code;
    return { refused: { code: typeof code === "string" ? code : null, message: error.message } };
  }
}

export async function autoApplyAllowed(tx: Transaction, companyId: string, policy: GovernancePolicy, authorizedBy: string | null,
  handler: KindHandler, target: ResolvedTarget, now: Date) {
  if (policy.mode !== "policy_autonomy" || policy.emergencyStop) return false;
  if (!policy.autoApply?.kinds.some(kind => kind === handler.action)) return false;
  if (!handler.autoApplicable(target)) return false;
  // The owner who authorized this policy revision must still be an active owner.
  if (!await activeOwner(tx, companyId, authorizedBy)) return false;
  const limit = policy.autoApply.dailyLimit ?? GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT;
  const applied = await tx.select({ id: governanceRequests.id }).from(governanceRequests).where(and(
    eq(governanceRequests.companyId, companyId), eq(governanceRequests.appliedByType, "system"),
    gt(governanceRequests.appliedAt, new Date(now.getTime() - DAY_MS)),
  )).limit(limit);
  return applied.length < limit;
}

/**
 * The agent's own proposals in the last 24 hours. System-origin requests (evaluator decisions, owner stops and
 * their re-files) carry the subject agent's id but are not the agent's proposals, so they never use its cap.
 */
export function agentProposalsSince(tx: Pick<Db, "select">, companyId: string, agentId: string, now: Date, limit: number) {
  return tx.select({ id: governanceRequests.id }).from(governanceRequests).where(and(
    eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId), eq(governanceRequests.origin, "agent"),
    gt(governanceRequests.createdAt, new Date(now.getTime() - DAY_MS)),
  )).limit(limit);
}

/** Audit action for an agent submission that replayed its idempotency key (duplicate suppression is measured, spec 13). */
export const GOVERNANCE_REPLAYED_ACTION = "governance.request_replayed";
/** Conflict code of a submission refused because the exact action already has an open request. */
export const GOVERNANCE_DUPLICATE_OPEN_CODE = "governance_request_duplicate_open";

/**
 * At most one audit row per request and agent run for an idempotent replay; the stored request is returned unchanged
 * and nothing else is written. Replays skip the daily proposal cap, so repeated replays from the same run write
 * nothing more (the caller holds the company lock, so the check and the insert cannot race).
 */
async function replayAudit(tx: Transaction, row: Row, runId: string): Promise<ActivityPublication[]> {
  const [recorded] = await tx.select({ id: activityLog.id }).from(activityLog).where(and(
    eq(activityLog.runId, runId), eq(activityLog.companyId, row.companyId), eq(activityLog.action, GOVERNANCE_REPLAYED_ACTION),
    sql`${activityLog.details}->>'requestId' = ${row.id}`,
  )).limit(1);
  if (recorded) return [];
  return [(await persistActivity(tx as unknown as Db, {
    companyId: row.companyId, actorType: "agent", actorId: row.agentId, agentId: row.agentId, runId,
    action: GOVERNANCE_REPLAYED_ACTION, entityType: row.targetType, entityId: row.targetId ?? row.id,
    details: { requestId: row.id, action: row.action },
  })).publication];
}

type SubmitInput = GovernanceRequestInput & { companyId: string; agentId: string; runId: string };
type Pending = { request: Row; approval: Approval | null };

/**
 * What a submit would do, decided by the one admission shared by submit and the dry-run check. Admission performs
 * every validation of a submit (policy and mode, live run, idempotency, kind resolution with proposer scope and
 * catalog, duplicates, daily cap, automatic-apply eligibility) and throws the same refusals. Its only writes close
 * matching requests that can no longer be applied; the check runs it in a transaction that always rolls back.
 */
type Admission =
  | { type: "replay"; revision: number; existing: Pending }
  | { type: "recovery"; revision: number; policy: GovernancePolicy; incident: { issueId: string; sourceRunId: string }; now: Date }
  | {
    type: "new"; revision: number; policy: GovernancePolicy; authorizedBy: string | null; handler: KindHandler;
    target: ResolvedTarget; paramsHash: string; autoApply: boolean; now: Date;
  };

/** Refusal codes of the proposal gate (403). */
export const GOVERNANCE_PROPOSAL_GATE_CODES = ["governance_disabled", "governance_emergency_stop", "governance_observe"] as const;
const PROPOSAL_GATE_MESSAGE = "Governance proposals require enabled Approval or Policy autonomy mode.";
/** Code of the 403 returned when the agent's rolling 24-hour proposal cap is used up. */
export const GOVERNANCE_DAILY_PROPOSAL_LIMIT_CODE = "governance_daily_proposal_limit";
/** Code of the refusal for a request kind without a server handler. */
export const GOVERNANCE_KIND_UNSUPPORTED_CODE = "governance_kind_unsupported";

/** The one proposal gate: proposals need Approval or Policy autonomy and no emergency stop. Null when open. */
export function governanceProposalRefusal(policy: Pick<GovernancePolicy, "mode" | "emergencyStop">) {
  const code: (typeof GOVERNANCE_PROPOSAL_GATE_CODES)[number] | null = policy.mode === "disabled" ? "governance_disabled"
    : policy.emergencyStop ? "governance_emergency_stop" : policy.mode === "observe" ? "governance_observe" : null;
  return code ? { code, message: PROPOSAL_GATE_MESSAGE } : null;
}

function assertProposalsOpen(policy: GovernancePolicy) {
  const refusal = governanceProposalRefusal(policy);
  if (refusal) throw forbidden(refusal.message, { code: refusal.code });
}

const REQUEST_KIND_REFUSAL_MESSAGES: Record<string, string> = {
  governance_kind_not_allowed: "The company owner does not allow agents to propose this governance request kind.",
  governance_requester_role_not_allowed: "The company owner limits this governance request kind to agents with other roles.",
};

/**
 * policy.requestKinds (spec 5.1) for an agent proposal: null when no rule refuses it. Without a rule for the kind
 * nothing is read, so the field absent (or the kind absent from it) keeps the exact previous behaviour. Only
 * narrows: the per-target proposer scope of the kind handlers still applies.
 */
export async function governanceRequestKindPolicyRefusal(db: Pick<Db, "select">, policy: GovernancePolicy, companyId: string,
  agentId: string, action: string) {
  const rule = policy.requestKinds && Object.prototype.hasOwnProperty.call(policy.requestKinds, action) ? policy.requestKinds[action] : undefined;
  if (!rule) return null;
  const role = rule.allowed !== false && rule.requesterRoles?.length
    ? (await db.select({ role: agents.role }).from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId))))[0]?.role ?? null
    : null;
  const code = governanceRequestKindRefusal(policy, action, role);
  return code ? { code, message: REQUEST_KIND_REFUSAL_MESSAGES[code]! } : null;
}

async function assertRequestKindAllowed(db: Pick<Db, "select">, policy: GovernancePolicy, input: SubmitInput) {
  const refusal = await governanceRequestKindPolicyRefusal(db, policy, input.companyId, input.agentId, input.action);
  if (refusal) throw forbidden(refusal.message, { code: refusal.code });
}

/**
 * Before the transaction: the proposal gate (fail fast, re-checked under the company lock) and the slow native reads
 * (adapter model discovery), which never run while the company lock is held.
 */
async function prepareSubmission(db: Db, input: SubmitInput, observed: { revision?: number }) {
  const { policy, revision } = await getGovernancePolicy(db, input.companyId);
  observed.revision = revision;
  assertProposalsOpen(policy);
  await assertRequestKindAllowed(db, policy, input);
  return input.action === "cancel_provider_recovery" ? undefined
    : await GOVERNANCE_KIND_HANDLERS[input.action]?.prepare?.(db, { companyId: input.companyId, agentId: input.agentId }, requestParams(input));
}

async function admitGovernanceRequest(tx: Transaction, input: SubmitInput, actor: Actor,
  prepared: Awaited<ReturnType<typeof prepareSubmission>>, observed: { revision?: number }): Promise<Admission> {
  const { companyId, agentId } = input;
  await lockCompany(tx, companyId);
  const { policy, revision, authorizedBy } = await getGovernancePolicy(tx, companyId);
  observed.revision = revision;
  assertProposalsOpen(policy);
  await assertRequestKindAllowed(tx, policy, input);
  const [run] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
    eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId),
    eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.status, "running"),
  )).for("share");
  if (!run) throw forbidden("Authenticated agent run required");
  const [existing] = await tx.select({ request: governanceRequests, approval: approvals }).from(governanceRequests)
    .leftJoin(approvals, and(eq(approvals.companyId, companyId), eq(approvals.id, governanceRequests.approvalId)))
    .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId),
      eq(governanceRequests.idempotencyKey, input.idempotencyKey)));
  if (input.action === "cancel_provider_recovery") return admitRecovery(tx, input, actor, revision, policy, existing);
  if (existing) {
    if (!sameParams(existing.request, input))
      throw conflict("Idempotency key already belongs to a different governance request.");
    return { type: "replay", revision, existing };
  }

  const handler = GOVERNANCE_KIND_HANDLERS[input.action];
  if (!handler) throw unprocessable("This governance request kind is not supported.", { code: GOVERNANCE_KIND_UNSUPPORTED_CODE });
  const target = await handler.resolveTarget(tx, { companyId, agentId, actor, prepared }, requestParams(input), policy);
  const targetRef = { type: target.type, id: target.id };
  const paramsHash = governanceParamsHash(input.action, targetRef, target.params);
  const open = await tx.select({ request: governanceRequests, approval: approvals }).from(governanceRequests)
    .leftJoin(approvals, and(eq(approvals.companyId, companyId), eq(approvals.id, governanceRequests.approvalId)))
    .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId),
      eq(governanceRequests.action, input.action), eq(governanceRequests.paramsHash, paramsHash),
      isNull(governanceRequests.appliedAt), isNull(governanceRequests.invalidatedAt)))
    .for("update", { of: governanceRequests });
  for (const row of open) {
    const state = stateOf(row.request, row.approval, revision);
    // Any still-applicable request covers the action, including a system request awaiting the owner's own
    // apply: an agent submission never closes it.
    if (OPEN_REQUEST_STATES.has(state))
      throw conflict("This exact action already has an open request.",
        { requestId: row.request.id, code: GOVERNANCE_DUPLICATE_OPEN_CODE });
    await invalidateGovernanceRequest(tx, row.request, invalidationFor(state, row.request, revision));
  }
  const now = new Date();
  const dailyLimit = governanceProposalLimits(policy).dailyLimitPerAgent;
  const recent = await agentProposalsSince(tx, companyId, agentId, now, dailyLimit);
  if (recent.length >= dailyLimit)
    throw forbidden("Daily governance proposal limit reached.", { code: GOVERNANCE_DAILY_PROPOSAL_LIMIT_CODE });
  const autoApply = await autoApplyAllowed(tx, companyId, policy, authorizedBy, handler, target, now);
  return { type: "new", revision, policy, authorizedBy, handler, target, paramsHash, autoApply, now };
}

export async function submitGovernanceRequest(db: Db, input: SubmitInput, actor: Actor, options: { heartbeat?: IssueAssignmentWakeupDeps } = {}) {
  const observed: { revision?: number } = {};
  const prepared = await prepareSubmission(db, input, observed);
  let result: Awaited<ReturnType<typeof executeAdmission>>;
  try {
    result = await db.transaction(async tx =>
      executeAdmission(tx, db, input, await admitGovernanceRequest(tx, input, actor, prepared, observed)));
  } catch (error) {
    // A governed hire refused by an owner cap is recorded so the owner is told (spec 10); the refusal is unchanged.
    await recordGovernedHireCapRefusal(db, input, error);
    throw error;
  }
  for (const publication of result.publications) publishActivity(publication);
  if ("lifecycleAgentId" in result && result.lifecycleAgentId) scheduleAgentLifecycle(db, result.lifecycleAgentId);
  // An automatic apply does after commit what the owner's apply and the native routes do after theirs.
  if ("wake" in result && result.wake && options.heartbeat) {
    await queueIssueAssignmentWakeup({
      heartbeat: options.heartbeat, issue: result.wake, reason: "issue_assigned",
      mutation: "governance.issue_transfer", contextSource: "governance.issue_transfer",
      requestedByActorType: "user", requestedByActorId: result.accountableUserId,
    });
  }
  if ("approveHire" in result && result.approveHire) await approveAutomaticHire(db, input.companyId, result.approveHire);
  return forAgent(result.result);
}

/**
 * The owner pre-authorized worker_hire, so the native hire card the apply created is approved at once through the
 * native approval service (the same activation as a click on the card), as the accountable owner. A failure leaves
 * the card pending for the owner; the committed hire request is not undone.
 */
async function approveAutomaticHire(db: Db, companyId: string, hire: { approvalId: string; userId: string }) {
  try {
    const { approval, applied } = await approvalService(db).approve(hire.approvalId, hire.userId,
      "Approved automatically: the governance policy pre-authorizes governed hires.");
    if (applied) await logActivity(db, {
      companyId, actorType: "user", actorId: hire.userId, action: "approval.approved", entityType: "approval", entityId: approval.id,
      details: { type: approval.type, requestedByAgentId: approval.requestedByAgentId, source: "governance_auto_apply" },
    });
  } catch (error) {
    // The worker and its card exist; only the activation is missing. Recorded so the owner sees why a card is waiting.
    logger.warn({ err: error, companyId, approvalId: hire.approvalId }, "governance: automatic hire approval failed; the card waits for the owner");
    await logActivity(db, {
      companyId, actorType: "system", actorId: SYSTEM_ACTOR_ID, action: "governance.hire_auto_approval_failed", entityType: "approval",
      entityId: hire.approvalId, details: { message: error instanceof Error ? error.message : String(error) },
    }).catch(() => {});
  }
}

/** Carries the admission out of the always-rolled-back check transaction. */
class CheckRollback extends Error {
  constructor(readonly admission: Admission) { super("governance check rollback"); }
}

const CHECK_NEXT_STEPS: Record<GovernanceDecisionOutcome, string> = {
  allowed: "Submit the same body to POST …/agent-requests. It applies without a native approval card under the owner's policy.",
  requires_human_approval: "Submit the same body to POST …/agent-requests. It is decided in the owner's name, by the company's decider agent when governance requests are delegated, and you are woken with the outcome; continue other work meanwhile.",
  requires_verification: "Do not submit yet. The lesson must pass verification first (verified state, readable evidence, an independent signal).",
  denied: "Do not submit this unchanged. Fix the input if it is your mistake (re-read expected… values), otherwise report it on your task.",
  disabled: "Governance does not accept proposals now. Continue with native workflows.",
  unsupported: "This is not a governance request kind. Use native workflows, or ask the company owner.",
};

/** Refusal codes that mean the target first needs verification (lesson_promote), not that the proposal is wrong. */
const VERIFICATION_CODES = new Set(["governance_lesson_unverified", "governance_lesson_unbacked"]);
const STATUS_CODES: Record<number, string> = {
  400: "invalid_input", 403: "forbidden", 404: "target_not_found", 409: "conflict", 422: "unprocessable",
};

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Maps a refusal the submit would return to a decision outcome (spec 5.1). */
function refusalCheck(kind: GovernanceRequestCheck["kind"], error: HttpError, policyRevision: number | null): GovernanceRequestCheck {
  const details = recordOf(error.details);
  const code = typeof details?.code === "string" ? details.code : STATUS_CODES[error.status] ?? "refused";
  const outcome: GovernanceDecisionOutcome = code === "governance_disabled" ? "disabled"
    : code === GOVERNANCE_KIND_UNSUPPORTED_CODE ? "unsupported"
    : VERIFICATION_CODES.has(code) || (code === "governance_lesson_state" && details?.state === "candidate") ? "requires_verification"
    : "denied";
  return {
    outcome, kind, wouldAutoApply: false, policyRevision, submitStatus: error.status, replayOfRequestId: null,
    reasons: [{ code, message: error.message, ...(details ? { details } : {}) }], nextStep: CHECK_NEXT_STEPS[outcome],
  };
}

function admissionCheck(kind: GovernanceRequestCheck["kind"], admission: Admission): GovernanceRequestCheck {
  const base = { kind, policyRevision: admission.revision, submitStatus: 200, replayOfRequestId: null, wouldAutoApply: false };
  if (admission.type === "replay") {
    const { state, id } = view(admission.existing.request, admission.existing.approval, admission.revision);
    const outcome: GovernanceDecisionOutcome = state === "succeeded" ? "allowed" : OPEN_REQUEST_STATES.has(state)
      ? "requires_human_approval" : "denied";
    return {
      ...base, outcome, replayOfRequestId: id,
      reasons: [{ code: "idempotent_replay", message: `This idempotency key already belongs to request ${id} (state ${state}); a submit returns it unchanged.` }],
      nextStep: outcome === "denied"
        ? "That request is closed: a decision. Propose again only with new evidence, under a new idempotency key."
        : "Read the existing request with GET …/agent-requests instead of resubmitting.",
    };
  }
  if (admission.type === "new" && admission.autoApply) {
    return { ...base, outcome: "allowed", wouldAutoApply: true,
      reasons: [{ code: "policy_auto_apply", message: "The owner pre-authorized this kind under Policy autonomy; the company daily limit allows it now." }],
      nextStep: CHECK_NEXT_STEPS.allowed };
  }
  return { ...base, outcome: "requires_human_approval",
    reasons: [{ code: "approval_required", message: "A decision is made in the owner's name: by the company's decider agent when governance requests are delegated, otherwise by the owner on the native approval card." }],
    nextStep: CHECK_NEXT_STEPS.requires_human_approval };
}

/**
 * Dry-run of POST …/agent-requests (spec 6 governance_check_action): the same admission, in a transaction that is
 * always rolled back, so nothing is written, audited or published. Not a grant.
 */
export async function checkGovernanceRequest(db: Db, input: SubmitInput, actor: Actor): Promise<GovernanceRequestCheck> {
  const observed: { revision?: number } = {};
  try {
    const prepared = await prepareSubmission(db, input, observed);
    await db.transaction(async tx => { throw new CheckRollback(await admitGovernanceRequest(tx, input, actor, prepared, observed)); });
  } catch (error) {
    if (error instanceof CheckRollback) return admissionCheck(input.action, error.admission);
    if (error instanceof HttpError && error.status < 500) return refusalCheck(input.action, error, observed.revision ?? null);
    throw error;
  }
  throw new Error("Governance check transaction did not roll back");
}

/**
 * Check result for an action that is not a governance kind. The disabled mode takes precedence for the outcome, but
 * `submitStatus` stays 400: submit validates the body before it reads the mode, so it answers 400 in every mode.
 */
export async function checkUnsupportedGovernanceKind(db: Db, companyId: string): Promise<GovernanceRequestCheck> {
  const { policy, revision } = await getGovernancePolicy(db, companyId);
  if (policy.mode === "disabled") {
    const check = refusalCheck(null, forbidden(PROPOSAL_GATE_MESSAGE, { code: "governance_disabled" }), revision);
    return { ...check, submitStatus: 400, reasons: [...check.reasons,
      { code: GOVERNANCE_KIND_UNSUPPORTED_CODE, message: "The action is not a governance request kind; a submit is refused with 400." }] };
  }
  return refusalCheck(null, new HttpError(400, "The action is not a governance request kind.", { code: GOVERNANCE_KIND_UNSUPPORTED_CODE }),
    revision);
}

async function executeAdmission(tx: Transaction, db: Db, input: SubmitInput, admission: Admission) {
  const { companyId, agentId } = input;
  if (admission.type === "replay") {
    const { existing, revision } = admission;
    return { result: view(existing.request, existing.approval, revision), publications: await replayAudit(tx, existing.request, input.runId) };
  }
  if (admission.type === "recovery")
    return writeRecovery(tx, input as RecoveryInput, admission.revision, admission.policy, admission.incident, admission.now);
  const { revision, policy, authorizedBy, handler, target, paramsHash, now } = admission;
  {
    const id = randomUUID();
    const expiresAt = expiryOf(policy, now);
    const actionHash = sha256(canonicalJson([
      id, companyId, input.action, paramsHash, target.expectedRevision, revision, expiresAt.toISOString(),
    ]));
    const base = {
      id, companyId, agentId, requesterRunId: input.runId, issueId: target.issueId, sourceRunId: null, incidentId: null,
      action: input.action, actionHash, idempotencyKey: input.idempotencyKey, policyRevision: revision, expiresAt, createdAt: now,
      targetType: target.type, targetId: target.id, params: target.params, paramsHash, expectedRevision: target.expectedRevision,
    };
    const txDb = tx as unknown as Db;

    // Policy autonomy: no native approval is created or decided. The change is applied in this transaction on
    // behalf of the owner who authorized the policy revision. If the apply itself is refused, the proposal becomes
    // an ordinary approval card below, with the reason recorded.
    const automatic = admission.autoApply
      ? await applyAutomatically(tx, { handler, base: { ...base, approvalId: null }, target, accountableUserId: authorizedBy!, policy, now, db })
      : null;
    if (automatic && !("refused" in automatic)) {
      const { request, outcome } = automatic;
      const audit = await persistActivity(txDb, {
        companyId, actorType: "system", actorId: SYSTEM_ACTOR_ID, agentId, runId: input.runId,
        action: "governance.request_auto_applied", entityType: target.type, entityId: target.id,
        details: { requestId: id, action: input.action, paramsHash, policyRevision: revision, accountableUserId: authorizedBy,
          requestedByAgentId: agentId, result: outcome.result },
      });
      return { result: view(request, null, revision), publications: [...outcome.publications, audit.publication],
        lifecycleAgentId: outcome.lifecycleAgentId, wake: outcome.wake, approveHire: outcome.approveHire, accountableUserId: authorizedBy! };
    }

    const approval = await approvalRecords(txDb).create(companyId, {
      type: "request_board_approval", requestedByAgentId: agentId,
      payload: kindApprovalPayload(handler, { ...base }),
    });
    const [request] = await tx.insert(governanceRequests).values({ ...base, approvalId: approval.id }).returning();
    // Kind-owned record created with the proposal (experiment_start: the proposed experiment).
    await handler.afterSubmit?.(tx, stored(request), target);
    // With governance requests delegated, the company's decider agent decides this card in the owner's name.
    await notifyGovernanceRequestOwnerDecision(txDb, { companyId, requestId: id, issueId: target.issueId, agentId });
    const audit = await persistActivity(txDb, {
      companyId, actorType: "agent", actorId: agentId, agentId, runId: input.runId,
      action: "governance.request_submitted", entityType: "approval", entityId: approval.id,
      details: { requestId: id, policyRevision: revision, action: input.action, paramsHash, targetType: target.type, targetId: target.id,
        ...(automatic && "refused" in automatic ? { automaticApplyRefused: automatic.refused } : {}) },
    });
    return { result: view(request, approval, revision), publications: [audit.publication] };
  }
}

/**
 * A request created by deterministic governance code (experiment evaluator or
 * owner stop), never by an agent and never with a native approval. agentId is
 * the subject agent. It is applied automatically only when the owner
 * pre-authorized the kind (Policy autonomy, daily cap); otherwise it waits for
 * the owner's own apply. Called inside the caller's transaction, under the
 * company lock. Idempotent through the deterministic idempotency key.
 */
export async function createSystemGovernanceRequest(tx: Transaction, input: {
  companyId: string; agentId: string; action: KindHandler["action"]; params: Record<string, unknown>; idempotencyKey: string;
  policy: GovernancePolicy; revision: number; authorizedBy: string | null; now?: Date;
}) {
  const { companyId, agentId, action, policy, revision } = input;
  const now = input.now ?? new Date();
  // Agent submissions share the (company, agent, idempotency key) space, and the caller's key is derived from
  // public ids. Only this exact system decision, still applied or applicable, is returned as a replay. A key
  // held by anything else (an agent's own request under a pre-claimed key, another action, or a closed system
  // row) is never returned as the open decision: the new request gets a fresh random key instead.
  let idempotencyKey = input.idempotencyKey;
  const [existing] = await tx.select().from(governanceRequests).where(and(eq(governanceRequests.companyId, companyId),
    eq(governanceRequests.agentId, agentId), eq(governanceRequests.idempotencyKey, idempotencyKey)));
  if (existing) {
    const replay = existing.origin === "system" && existing.action === action
      && canonicalJson(existing.params) === canonicalJson(input.params)
      && (existing.appliedAt !== null || stateOf(existing, null, revision, now) === "awaiting_owner");
    if (replay) return { request: existing, publications: [] as ActivityPublication[], lifecycleAgentId: undefined as string | undefined };
    idempotencyKey = randomUUID();
  }
  const handler = GOVERNANCE_KIND_HANDLERS[action]!;
  const requester = { type: "agent", agentId, companyId, source: "agent_jwt" } as unknown as ReadActor;
  const target = await handler.resolveTarget(tx, { companyId, agentId, actor: requester }, input.params, policy);
  const targetRef = { type: target.type, id: target.id };
  const paramsHash = governanceParamsHash(action, targetRef, target.params);
  // A still-applicable request with the same exact parameters (agent-proposed or system) already covers this.
  // Matches that can no longer be applied (expired, rejected, cancelled, older policy revision) are closed first.
  const matches = await tx.select({ request: governanceRequests, approval: approvals }).from(governanceRequests)
    .leftJoin(approvals, and(eq(approvals.companyId, companyId), eq(approvals.id, governanceRequests.approvalId)))
    .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId),
      eq(governanceRequests.action, action), eq(governanceRequests.paramsHash, paramsHash),
      isNull(governanceRequests.appliedAt), isNull(governanceRequests.invalidatedAt)))
    .for("update", { of: governanceRequests });
  const open = await settleOpenGovernanceRequests(tx, matches, revision, now);
  if (open) return { request: open, publications: [] as ActivityPublication[], lifecycleAgentId: undefined as string | undefined };
  const id = randomUUID();
  const expiresAt = expiryOf(policy, now);
  const actionHash = sha256(canonicalJson([id, companyId, action, paramsHash, target.expectedRevision, revision, expiresAt.toISOString()]));
  const base = {
    id, companyId, agentId, requesterRunId: null, issueId: target.issueId, sourceRunId: null, incidentId: null, approvalId: null,
    action, actionHash, idempotencyKey, policyRevision: revision, expiresAt, createdAt: now,
    targetType: target.type, targetId: target.id, params: target.params, paramsHash, expectedRevision: target.expectedRevision,
    origin: "system" as const,
  };
  const txDb = tx as unknown as Db;
  // A refused automatic apply leaves the decision open for the owner below, so the caller's own transaction (the
  // experiment evaluation) still commits instead of retrying the same refusal.
  const automatic = await autoApplyAllowed(tx, companyId, policy, input.authorizedBy, handler, target, now)
    ? await applyAutomatically(tx, { handler, base, target, accountableUserId: input.authorizedBy!, policy, now })
    : null;
  if (automatic && !("refused" in automatic)) {
    const { request, outcome } = automatic;
    const audit = await persistActivity(txDb, {
      companyId, actorType: "system", actorId: SYSTEM_ACTOR_ID, action: "governance.request_auto_applied",
      entityType: target.type, entityId: target.id,
      details: { requestId: id, action, paramsHash, policyRevision: revision, accountableUserId: input.authorizedBy, origin: "system",
        result: outcome.result },
    });
    return { request, publications: [...outcome.publications, audit.publication], lifecycleAgentId: outcome.lifecycleAgentId };
  }
  const [request] = await tx.insert(governanceRequests).values(base).returning();
  await handler.afterSubmit?.(tx, stored(request), target);
  const audit = await persistActivity(txDb, {
    companyId, actorType: "system", actorId: SYSTEM_ACTOR_ID, action: "governance.request_created",
    entityType: target.type, entityId: target.id,
    details: { requestId: id, action, paramsHash, policyRevision: revision, origin: "system", awaiting: "owner_apply",
      ...(automatic && "refused" in automatic ? { automaticApplyRefused: automatic.refused } : {}) },
  });
  return { request, publications: [audit.publication], lifecycleAgentId: undefined as string | undefined };
}

type RecoveryInput = Extract<GovernanceRequestInput, { action: "cancel_provider_recovery" }> & {
  companyId: string; agentId: string; runId: string;
};

/** Phase 1 provider recovery admission, unchanged apart from the generic columns. */
async function admitRecovery(tx: Transaction, input: RecoveryInput, actor: Actor, revision: number, policy: GovernancePolicy,
  existing: Pending | undefined): Promise<Admission> {
  const { companyId, agentId } = input;
  const [incident] = await tx.select({
    issueId: issues.id, projectId: issues.projectId,
    sourceRunId: sql<string>`${issueRecoveryActions.evidence}->>'runId'`,
  }).from(issueRecoveryActions)
    .innerJoin(issues, and(eq(issues.companyId, companyId), eq(issues.id, issueRecoveryActions.sourceIssueId)))
    .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.id, input.incidentId),
      eq(issueRecoveryActions.cause, NATIVE_PROVIDER_USAGE_LIMIT), eq(issueRecoveryActions.kind, "active_run_watchdog"),
      eq(issues.assigneeAgentId, agentId), eq(issueRecoveryActions.status, "active"),
      sql`${issueRecoveryActions.evidence}->'providerLimitResume' is null`));
  if (!incident?.sourceRunId || !await visibleTask(tx, actor, companyId, incident.issueId, incident.projectId))
    throw notFound("Recovery incident not found");
  if (existing) {
    if (existing.request.action !== input.action || existing.request.incidentId !== input.incidentId ||
        existing.request.sourceRunId !== incident.sourceRunId)
      throw conflict("Idempotency key already belongs to a different recovery target.");
    return { type: "replay", revision, existing };
  }
  const [sameAction] = await tx.select({ id: governanceRequests.id }).from(governanceRequests)
    .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId),
      eq(governanceRequests.incidentId, input.incidentId), eq(governanceRequests.sourceRunId, incident.sourceRunId),
      eq(governanceRequests.policyRevision, revision))).limit(1);
  if (sameAction) throw conflict("This action already has a request for the current policy and failed run.", { requestId: sameAction.id });
  const paramsHash = recoveryParamsHash(input);
  // An older open request for the same incident (earlier policy revision) no
  // longer applies; close it so the open-request index admits this one.
  const open = await tx.select().from(governanceRequests).where(and(
    eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId),
    eq(governanceRequests.action, input.action), eq(governanceRequests.paramsHash, paramsHash),
    isNull(governanceRequests.appliedAt), isNull(governanceRequests.invalidatedAt))).for("update");
  for (const row of open) await invalidateGovernanceRequest(tx, row, row.policyRevision !== revision ? "policy_changed" : "superseded");
  const now = new Date();
  const dailyLimit = governanceProposalLimits(policy).dailyLimitPerAgent;
  const recent = await agentProposalsSince(tx, companyId, agentId, now, dailyLimit);
  if (recent.length >= dailyLimit)
    throw forbidden("Daily governance proposal limit reached.", { code: GOVERNANCE_DAILY_PROPOSAL_LIMIT_CODE });
  return { type: "recovery", revision, policy, incident: { issueId: incident.issueId, sourceRunId: incident.sourceRunId }, now };
}

function recoveryParamsHash(input: RecoveryInput) {
  return governanceParamsHash(input.action, { type: "recovery_incident", id: input.incidentId }, { incidentId: input.incidentId });
}

/** Phase 1 provider recovery submission writes: the native approval card, the request row and its audit. */
async function writeRecovery(tx: Transaction, input: RecoveryInput, revision: number, policy: GovernancePolicy,
  incident: { issueId: string; sourceRunId: string }, now: Date) {
  const { companyId, agentId } = input;
  const params = { incidentId: input.incidentId };
  const paramsHash = recoveryParamsHash(input);
  const id = randomUUID();
  const expiresAt = expiryOf(policy, now);
  const actionHash = createHash("sha256").update(JSON.stringify([
    id, companyId, input.action, input.incidentId, incident.issueId, incident.sourceRunId, revision, expiresAt.toISOString(),
  ])).digest("hex");
  const txDb = tx as unknown as Db;
  const approval = await approvalRecords(txDb).create(companyId, {
    type: "request_board_approval", requestedByAgentId: agentId,
    payload: recoveryApprovalPayload({ id, actionHash, incidentId: input.incidentId, issueId: incident.issueId,
      sourceRunId: incident.sourceRunId, policyRevision: revision, expiresAt }),
  });
  const [request] = await tx.insert(governanceRequests).values({
    id, companyId, agentId, requesterRunId: input.runId, issueId: incident.issueId, sourceRunId: incident.sourceRunId,
    incidentId: input.incidentId, approvalId: approval.id, action: input.action, actionHash,
    idempotencyKey: input.idempotencyKey, policyRevision: revision, expiresAt, createdAt: now,
    targetType: "recovery_incident", targetId: input.incidentId, params, paramsHash, expectedRevision: null,
  }).returning();
  await notifyGovernanceRequestOwnerDecision(txDb, { companyId, requestId: id, issueId: incident.issueId, agentId });
  const audit = await persistActivity(txDb, {
    companyId, actorType: "agent", actorId: agentId, agentId, runId: input.runId,
    action: "governance.request_submitted", entityType: "approval", entityId: approval.id,
    details: { requestId: id, policyRevision: revision, action: input.action, incidentId: input.incidentId },
  });
  return { result: view(request, approval, revision), publications: [audit.publication] };
}

export async function applyGovernanceRequest(db: Db, input: { companyId: string; userId: string; requestId: string },
  actor: ApplyActor, options: { heartbeat?: IssueAssignmentWakeupDeps & GovernedAgentDeletionDeps } = {}) {
  const { companyId, userId, requestId } = input;
  // Slow native reads for the bound parameters (immutable once stored) happen before the transaction and the company lock.
  const [pending] = await db.select({ action: governanceRequests.action, agentId: governanceRequests.agentId, params: governanceRequests.params })
    .from(governanceRequests).where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.id, requestId)));
  const prepared = pending ? await GOVERNANCE_KIND_HANDLERS[pending.action]?.prepare?.(db,
    { companyId, agentId: pending.agentId }, pending.params as Record<string, unknown>) : undefined;
  const result = await db.transaction(async tx => {
    await assertGovernanceOwner(tx, companyId, userId, true);
    await lockCompany(tx, companyId);
    const { policy, revision } = await getGovernancePolicy(tx, companyId);
    const [request] = await tx.select().from(governanceRequests)
      .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.id, requestId))).for("update");
    if (!request) throw notFound("Governance request not found");
    const [approval] = request.approvalId ? await tx.select().from(approvals)
      .where(and(eq(approvals.companyId, companyId), eq(approvals.id, request.approvalId))).for("share") : [];
    const current = view(request, approval ?? null, revision);
    if (current.state === "succeeded") return { result: current, publications: [] as ActivityPublication[] };
    // Expired, rejected or policy-superseded requests are closed for good. A
    // payload that does not match its approval is refused without closing it.
    if (!request.invalidatedAt && (current.state === "expired" || current.state === "rejected" ||
        (current.state === "canceled" && request.policyRevision !== revision))) {
      // Close it and withdraw the native card; the refusal is raised after commit.
      await invalidateGovernanceRequest(tx, request, invalidationFor(current.state, request, revision));
      return { refused: "This request can no longer be applied." };
    }
    const system = request.origin === "system";
    if (system) {
      // No native approval exists: the owner's own apply is the decision. Observe is read-only,
      // so privileged writes need Approval or Policy autonomy. Under the emergency stop only an
      // experiment rollback (which restores the baseline) may still be applied.
      if (!["approval", "policy_autonomy"].includes(policy.mode))
        throw forbidden("Applying governance changes requires Approval or Policy autonomy mode. Switch the mode, or edit the agent natively.");
      if (policy.emergencyStop && request.action !== "experiment_rollback")
        throw conflict("The emergency stop is on. Only an experiment rollback can be applied.");
      if (current.state !== "awaiting_owner") throw conflict("This governance request can no longer be applied.");
    } else if (policy.emergencyStop || !["approval", "policy_autonomy"].includes(policy.mode) ||
        current.state !== "authorized" || !approval || approval.decidedByUserId !== userId)
      throw conflict("This action requires current approval by the applying company owner.");
    // Owner per-kind rules (policy.requestKinds) re-checked for agent-origin requests. A disabled kind closes the
    // request (like drift); a requester-role mismatch is refused without closing it (the native role may change back).
    if (!system) {
      const refusal = await governanceRequestKindPolicyRefusal(tx, policy, companyId, request.agentId, request.action);
      if (refusal?.code === GOVERNANCE_KIND_NOT_ALLOWED_CODE) {
        await invalidateGovernanceRequest(tx, request, "policy_changed");
        return { refused: refusal.message, refusedCode: refusal.code };
      }
      if (refusal) throw forbidden(refusal.message, { code: refusal.code });
    }

    if (request.action === "cancel_provider_recovery" && approval) {
      const publication = await cancelRecoveryInTransaction(tx, {
        companyId, userId, actionId: request.incidentId!, sourceRunId: request.sourceRunId!,
        issueId: request.issueId!, agentId: request.agentId,
      }, actor);
      const [applied] = await tx.update(governanceRequests).set({ appliedAt: new Date(), appliedByType: "user", appliedById: userId })
        .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.id, requestId))).returning();
      const audit = await persistActivity(tx as unknown as Db, {
        companyId, actorType: "user", actorId: userId, action: "governance.request_applied",
        entityType: "approval", entityId: approval.id, details: { requestId, revision, actionHash: request.actionHash },
      });
      return { result: view(applied, approval, revision), publications: publication ? [publication, audit.publication] : [audit.publication] };
    }

    const handler = GOVERNANCE_KIND_HANDLERS[request.action];
    if (!handler || !request.targetId) throw conflict("Unsupported governance request.");
    // Native revision drift since approval: close the request instead of applying.
    if (await handler.currentRevision(tx, companyId, request.targetId) !== request.expectedRevision) {
      await invalidateGovernanceRequest(tx, request, "stale_revision");
      return { refused: "The target changed since this request was approved. Ask the agent to propose again." };
    }
    // Re-resolve the target as the requesting agent: scope, visibility and preconditions still hold, and the bound parameters are unchanged.
    const requester = { type: "agent", agentId: request.agentId, companyId, source: "agent_jwt" } as unknown as ReadActor;
    const target = await handler.resolveTarget(tx, { companyId, agentId: request.agentId, actor: requester, prepared }, request.params, policy);
    if (governanceParamsHash(request.action, { type: target.type, id: target.id }, target.params) !== request.paramsHash)
      throw conflict("The request parameters no longer match the approval.");
    const outcome: ApplyOutcome = await handler.apply(tx, stored(request), { type: "user", userId, actor }, policy, { db });
    const [applied] = await tx.update(governanceRequests).set({
      appliedAt: new Date(), appliedByType: "user", appliedById: userId, applyResult: outcome.result,
    }).where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.id, requestId))).returning();
    const audit = await persistActivity(tx as unknown as Db, {
      companyId, actorType: "user", actorId: userId, action: "governance.request_applied",
      entityType: approval ? "approval" : request.targetType, entityId: approval ? approval.id : request.targetId,
      details: { requestId, revision, action: request.action, actionHash: request.actionHash, paramsHash: request.paramsHash,
        targetType: request.targetType, targetId: request.targetId, origin: request.origin, result: outcome.result },
    });
    return { result: view(applied, approval ?? null, revision), publications: [...outcome.publications, audit.publication],
      wake: outcome.wake, lifecycleAgentId: outcome.lifecycleAgentId, deleteAgent: outcome.deleteAgent };
  });
  if ("refused" in result) {
    if ("refusedCode" in result && result.refusedCode) throw forbidden(result.refused, { code: result.refusedCode });
    throw conflict(result.refused ?? "This request can no longer be applied.");
  }
  for (const publication of result.publications) publishActivity(publication);
  if ("lifecycleAgentId" in result && result.lifecycleAgentId) scheduleAgentLifecycle(db, result.lifecycleAgentId);
  if ("wake" in result && result.wake && options.heartbeat) {
    // Native assignment wake after commit. Applying is idempotent and runs once,
    // so the target is woken once.
    await queueIssueAssignmentWakeup({
      heartbeat: options.heartbeat, issue: result.wake, reason: "issue_assigned",
      mutation: "governance.issue_transfer", contextSource: "governance.issue_transfer",
      requestedByActorType: "user", requestedByActorId: userId,
    });
  }
  if ("deleteAgent" in result && result.deleteAgent) {
    // Native termination and purge after commit; the returned request shows whether the deletion finished.
    await completeGovernedAgentDeletion(db, { companyId, ...result.deleteAgent }, options.heartbeat);
    const [row] = await db.select({ request: governanceRequests, approval: approvals }).from(governanceRequests)
      .leftJoin(approvals, and(eq(approvals.companyId, companyId), eq(approvals.id, governanceRequests.approvalId)))
      .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.id, requestId)));
    if (row) return view(row.request, row.approval, row.request.policyRevision);
  }
  return result.result;
}

/**
 * The requests behind delegated owner decisions, with their current state and approval-card text
 * (owner-decisions.ts). `note` is the native approval's decision note.
 */
export async function governanceRequestsForDecision(db: Db, ids: string[]) {
  const loaded = new Map<string, { request: GovernanceRequest; note: string | null }>();
  if (!ids.length) return loaded;
  const rows = await db.select({ request: governanceRequests, approval: approvals }).from(governanceRequests)
    .leftJoin(approvals, and(eq(approvals.companyId, governanceRequests.companyId), eq(approvals.id, governanceRequests.approvalId)))
    .where(inArray(governanceRequests.id, ids));
  const revisions = new Map<string, number>();
  for (const row of rows) {
    const companyId = row.request.companyId;
    if (!revisions.has(companyId)) revisions.set(companyId, (await getGovernancePolicy(db, companyId)).revision);
    loaded.set(row.request.id, { request: view(row.request, row.approval, revisions.get(companyId)!), note: row.approval?.decisionNote ?? null });
  }
  return loaded;
}
