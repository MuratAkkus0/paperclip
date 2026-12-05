import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, gt, isNull, sql } from "drizzle-orm";
import {
  approvals, companies, companyMemberships, governanceRequests, heartbeatRuns, issueRecoveryActions, issues, type Db,
} from "@paperclipai/db";
import {
  GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT, type GovernancePolicy, type GovernanceRequest, type GovernanceRequestInput,
} from "@paperclipai/shared";
import { canonicalJson } from "@paperclipai/shared/portability-hash";
import { conflict, forbidden, notFound } from "../../errors.js";
import { persistActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { approvalRecords } from "../approvals.js";
import { authorizationService } from "../authorization.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import { NATIVE_PROVIDER_USAGE_LIMIT } from "../native-runtime/provider-limit-resume.js";
import { assertGovernanceOwner, getGovernancePolicy } from "./policy.js";
import { cancelRecoveryInTransaction } from "./recovery.js";
import {
  GOVERNANCE_KIND_HANDLERS, requestParams, type ApplyActor, type ApplyOutcome, type KindHandler, type ReadActor, type ResolvedTarget,
  type StoredRequest, type Transaction,
} from "./request-kinds.js";
import { invalidateGovernanceRequest, invalidateStaleGovernanceRequests, type GovernanceInvalidationReason } from "./request-invalidation.js";

type Row = typeof governanceRequests.$inferSelect;
type Approval = typeof approvals.$inferSelect;
type Actor = ReadActor;
const DAY_MS = 24 * 60 * 60 * 1000;
const AGENT_DAILY_LIMIT = 5;
const SYSTEM_ACTOR_ID = "governance-requests";

async function lockCompany(tx: Transaction, companyId: string) {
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

function stateOf(request: Row, approval: Approval | null, revision: number): GovernanceRequest["state"] {
  if (request.appliedAt) return "succeeded";
  if (request.invalidatedAt) {
    const reason = (request.applyResult as { invalidated?: GovernanceInvalidationReason } | null)?.invalidated;
    return reason === "expired" ? "expired" : reason === "rejected" ? "rejected" : "canceled";
  }
  if (request.policyRevision !== revision || !matchesApproval(request, approval) || approval?.status === "cancelled") return "canceled";
  if (request.expiresAt <= new Date()) return "expired";
  if (approval?.status === "rejected") return "rejected";
  return approval?.status === "approved" ? "authorized" : "awaiting_approval";
}

function invalidationFor(state: GovernanceRequest["state"], request: Row, revision: number): GovernanceInvalidationReason {
  if (state === "expired") return "expired";
  if (state === "rejected") return "rejected";
  return request.policyRevision !== revision ? "policy_changed" : "approval_cancelled";
}

function view(request: Row, approval: Approval | null, revision: number): GovernanceRequest {
  const result = (request.applyResult ?? {}) as Record<string, unknown>;
  const revisionId = (key: string) => typeof result[key] === "string" ? result[key] as string : null;
  return {
    id: request.id, action: request.action,
    target: { type: request.targetType as GovernanceRequest["target"]["type"], id: (request.targetId ?? request.incidentId)! },
    params: request.action === "cancel_provider_recovery" && !request.paramsHash ? { incidentId: request.incidentId } : request.params,
    paramsHash: request.paramsHash, expectedRevision: request.expectedRevision,
    incidentId: request.incidentId, issueId: request.issueId, sourceRunId: request.sourceRunId, approvalId: request.approvalId,
    appliedBy: request.appliedAt
      ? { type: request.appliedByType ?? "user", id: request.appliedById ?? "unknown" }
      : null,
    state: stateOf(request, approval, revision),
    policyRevision: request.policyRevision, expiresAt: request.expiresAt.toISOString(),
    preRevisionId: revisionId("preRevisionId"), postRevisionId: revisionId("postRevisionId"),
    result: request.appliedAt && request.applyResult ? request.applyResult : null,
  };
}

/**
 * Agent-facing copy of a request: the soft-retirement impact plan lists task
 * ids of every open task of the target, which the requesting agent may not be
 * allowed to read natively. Agents get the counts only; the owner route keeps
 * the full result.
 */
function forAgent(request: GovernanceRequest): GovernanceRequest {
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
    } else if (row.request.targetType !== "routine" && row.request.targetType !== "agent") return [];
    const projected = view(row.request, row.approval, revision);
    return [agentId ? forAgent(projected) : projected];
  });
}

function sameParams(existing: Row, input: GovernanceRequestInput) {
  if (existing.action !== input.action) return false;
  if (input.action === "cancel_provider_recovery") return existing.incidentId === input.incidentId;
  return Object.entries(requestParams(input)).every(([key, value]) => canonicalJson(existing.params[key]) === canonicalJson(value));
}

async function activeOwner(tx: Transaction, companyId: string, userId: string | null) {
  if (!userId) return false;
  const [owner] = await tx.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
    eq(companyMemberships.companyId, companyId), eq(companyMemberships.principalType, "user"),
    eq(companyMemberships.principalId, userId), eq(companyMemberships.membershipRole, "owner"),
    eq(companyMemberships.status, "active"),
  )).for("share");
  return Boolean(owner);
}

async function autoApplyAllowed(tx: Transaction, companyId: string, policy: GovernancePolicy, authorizedBy: string | null,
  handler: KindHandler, target: ResolvedTarget, now: Date) {
  if (policy.mode !== "policy_autonomy" || policy.emergencyStop) return false;
  if (!policy.autoApply?.kinds.some(kind => kind === handler.action)) return false;
  if (!handler.reversible || !handler.autoApplicable(target)) return false;
  // The owner who authorized this policy revision must still be an active owner.
  if (!await activeOwner(tx, companyId, authorizedBy)) return false;
  const limit = policy.autoApply.dailyLimit ?? GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT;
  const applied = await tx.select({ id: governanceRequests.id }).from(governanceRequests).where(and(
    eq(governanceRequests.companyId, companyId), eq(governanceRequests.appliedByType, "system"),
    gt(governanceRequests.appliedAt, new Date(now.getTime() - DAY_MS)),
  )).limit(limit);
  return applied.length < limit;
}

export async function submitGovernanceRequest(db: Db, input: GovernanceRequestInput & {
  companyId: string; agentId: string; runId: string;
}, actor: Actor) {
  const { companyId, agentId } = input;
  const result = await db.transaction(async tx => {
    await lockCompany(tx, companyId);
    const { policy, revision, authorizedBy } = await getGovernancePolicy(tx, companyId);
    if (policy.emergencyStop || !["approval", "policy_autonomy"].includes(policy.mode))
      throw forbidden("Governance proposals require enabled Approval or Policy autonomy mode.");
    const [run] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId),
      eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.status, "running"),
    )).for("share");
    if (!run) throw forbidden("Authenticated agent run required");
    const [existing] = await tx.select({ request: governanceRequests, approval: approvals }).from(governanceRequests)
      .leftJoin(approvals, and(eq(approvals.companyId, companyId), eq(approvals.id, governanceRequests.approvalId)))
      .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId),
        eq(governanceRequests.idempotencyKey, input.idempotencyKey)));
    if (input.action === "cancel_provider_recovery") return submitRecovery(tx, input, actor, revision, existing);
    if (existing) {
      if (!sameParams(existing.request, input))
        throw conflict("Idempotency key already belongs to a different governance request.");
      return { result: view(existing.request, existing.approval, revision), publications: [] as ActivityPublication[] };
    }

    const handler = GOVERNANCE_KIND_HANDLERS[input.action]!;
    const target = await handler.resolveTarget(tx, { companyId, agentId, actor }, requestParams(input), policy);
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
      if (state === "awaiting_approval" || state === "authorized")
        throw conflict("This exact action already has an open request.", { requestId: row.request.id });
      await invalidateGovernanceRequest(tx, row.request, invalidationFor(state, row.request, revision));
    }
    const now = new Date();
    const recent = await tx.select({ id: governanceRequests.id }).from(governanceRequests).where(and(
      eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId),
      gt(governanceRequests.createdAt, new Date(now.getTime() - DAY_MS)),
    )).limit(AGENT_DAILY_LIMIT);
    if (recent.length >= AGENT_DAILY_LIMIT) throw forbidden("Daily governance proposal limit reached.");

    const id = randomUUID();
    const expiresAt = new Date(now.getTime() + DAY_MS);
    const actionHash = sha256(canonicalJson([
      id, companyId, input.action, paramsHash, target.expectedRevision, revision, expiresAt.toISOString(),
    ]));
    const base = {
      id, companyId, agentId, requesterRunId: input.runId, issueId: target.issueId, sourceRunId: null, incidentId: null,
      action: input.action, actionHash, idempotencyKey: input.idempotencyKey, policyRevision: revision, expiresAt, createdAt: now,
      targetType: target.type, targetId: target.id, params: target.params, paramsHash, expectedRevision: target.expectedRevision,
    };
    const txDb = tx as unknown as Db;

    if (await autoApplyAllowed(tx, companyId, policy, authorizedBy, handler, target, now)) {
      // Policy autonomy: no native approval is created or decided. The change is
      // applied in this transaction as a system action on behalf of the owner
      // who authorized the policy revision.
      const outcome = await handler.apply(tx, { ...base, params: target.params } as StoredRequest,
        { type: "system", accountableUserId: authorizedBy! }, policy);
      const [request] = await tx.insert(governanceRequests).values({
        ...base, approvalId: null, appliedAt: now, appliedByType: "system", appliedById: SYSTEM_ACTOR_ID, applyResult: outcome.result,
      }).returning();
      const audit = await persistActivity(txDb, {
        companyId, actorType: "system", actorId: SYSTEM_ACTOR_ID, agentId, runId: input.runId,
        action: "governance.request_auto_applied", entityType: target.type, entityId: target.id,
        details: { requestId: id, action: input.action, paramsHash, policyRevision: revision, accountableUserId: authorizedBy,
          requestedByAgentId: agentId, result: outcome.result },
      });
      return { result: view(request, null, revision), publications: [...outcome.publications, audit.publication] };
    }

    const approval = await approvalRecords(txDb).create(companyId, {
      type: "request_board_approval", requestedByAgentId: agentId,
      payload: kindApprovalPayload(handler, { ...base }),
    });
    const [request] = await tx.insert(governanceRequests).values({ ...base, approvalId: approval.id }).returning();
    const audit = await persistActivity(txDb, {
      companyId, actorType: "agent", actorId: agentId, agentId, runId: input.runId,
      action: "governance.request_submitted", entityType: "approval", entityId: approval.id,
      details: { requestId: id, policyRevision: revision, action: input.action, paramsHash, targetType: target.type, targetId: target.id },
    });
    return { result: view(request, approval, revision), publications: [audit.publication] };
  });
  for (const publication of result.publications) publishActivity(publication);
  return forAgent(result.result);
}

/** Phase 1 provider recovery submission, unchanged apart from the generic columns. */
async function submitRecovery(tx: Transaction, input: Extract<GovernanceRequestInput, { action: "cancel_provider_recovery" }> & {
  companyId: string; agentId: string; runId: string;
}, actor: Actor, revision: number, existing: { request: Row; approval: Approval | null } | undefined) {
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
    return { result: view(existing.request, existing.approval, revision), publications: [] as ActivityPublication[] };
  }
  const [sameAction] = await tx.select({ id: governanceRequests.id }).from(governanceRequests)
    .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId),
      eq(governanceRequests.incidentId, input.incidentId), eq(governanceRequests.sourceRunId, incident.sourceRunId),
      eq(governanceRequests.policyRevision, revision))).limit(1);
  if (sameAction) throw conflict("This action already has a request for the current policy and failed run.", { requestId: sameAction.id });
  const params = { incidentId: input.incidentId };
  const targetRef = { type: "recovery_incident", id: input.incidentId };
  const paramsHash = governanceParamsHash(input.action, targetRef, params);
  // An older open request for the same incident (earlier policy revision) no
  // longer applies; close it so the open-request index admits this one.
  const open = await tx.select().from(governanceRequests).where(and(
    eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId),
    eq(governanceRequests.action, input.action), eq(governanceRequests.paramsHash, paramsHash),
    isNull(governanceRequests.appliedAt), isNull(governanceRequests.invalidatedAt))).for("update");
  for (const row of open) await invalidateGovernanceRequest(tx, row, row.policyRevision !== revision ? "policy_changed" : "superseded");
  const now = new Date();
  const recent = await tx.select({ id: governanceRequests.id }).from(governanceRequests).where(and(
    eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId),
    gt(governanceRequests.createdAt, new Date(now.getTime() - DAY_MS)),
  )).limit(AGENT_DAILY_LIMIT);
  if (recent.length >= AGENT_DAILY_LIMIT) throw forbidden("Daily governance proposal limit reached.");

  const id = randomUUID();
  const expiresAt = new Date(now.getTime() + DAY_MS);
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
  const audit = await persistActivity(txDb, {
    companyId, actorType: "agent", actorId: agentId, agentId, runId: input.runId,
    action: "governance.request_submitted", entityType: "approval", entityId: approval.id,
    details: { requestId: id, policyRevision: revision, action: input.action, incidentId: input.incidentId },
  });
  return { result: view(request, approval, revision), publications: [audit.publication] };
}

export async function applyGovernanceRequest(db: Db, input: { companyId: string; userId: string; requestId: string },
  actor: ApplyActor, options: { heartbeat?: IssueAssignmentWakeupDeps } = {}) {
  const { companyId, userId, requestId } = input;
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
    if (policy.emergencyStop || !["approval", "policy_autonomy"].includes(policy.mode) ||
        current.state !== "authorized" || !approval || approval.decidedByUserId !== userId)
      throw conflict("This action requires current approval by the applying company owner.");

    if (request.action === "cancel_provider_recovery") {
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
    const target = await handler.resolveTarget(tx, { companyId, agentId: request.agentId, actor: requester }, request.params, policy);
    if (governanceParamsHash(request.action, { type: target.type, id: target.id }, target.params) !== request.paramsHash)
      throw conflict("The request parameters no longer match the approval.");
    const outcome: ApplyOutcome = await handler.apply(tx, stored(request), { type: "user", userId, actor }, policy);
    const [applied] = await tx.update(governanceRequests).set({
      appliedAt: new Date(), appliedByType: "user", appliedById: userId, applyResult: outcome.result,
    }).where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.id, requestId))).returning();
    const audit = await persistActivity(tx as unknown as Db, {
      companyId, actorType: "user", actorId: userId, action: "governance.request_applied",
      entityType: "approval", entityId: approval.id,
      details: { requestId, revision, action: request.action, actionHash: request.actionHash, paramsHash: request.paramsHash,
        targetType: request.targetType, targetId: request.targetId, result: outcome.result },
    });
    return { result: view(applied, approval, revision), publications: [...outcome.publications, audit.publication], wake: outcome.wake };
  });
  if ("refused" in result) throw conflict(result.refused ?? "This request can no longer be applied.");
  for (const publication of result.publications) publishActivity(publication);
  if ("wake" in result && result.wake && options.heartbeat) {
    // Native assignment wake after commit. Applying is idempotent and runs once,
    // so the target is woken once.
    await queueIssueAssignmentWakeup({
      heartbeat: options.heartbeat, issue: result.wake, reason: "issue_assigned",
      mutation: "governance.issue_transfer", contextSource: "governance.issue_transfer",
      requestedByActorType: "user", requestedByActorId: userId,
    });
  }
  return result.result;
}
