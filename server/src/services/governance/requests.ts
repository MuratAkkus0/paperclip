import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { approvals, companies, governanceRequests, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import type { GovernanceRequest, GovernanceRequestInput } from "@paperclipai/shared";
import { conflict, forbidden, notFound } from "../../errors.js";
import { persistActivity, publishActivity } from "../activity-log.js";
import { approvalRecords } from "../approvals.js";
import { authorizationService } from "../authorization.js";
import { NATIVE_PROVIDER_USAGE_LIMIT } from "../native-runtime/provider-limit-resume.js";
import { assertGovernanceOwner, getGovernancePolicy } from "./policy.js";
import { cancelRecoveryInTransaction } from "./recovery.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type Row = typeof governanceRequests.$inferSelect;
type Approval = typeof approvals.$inferSelect;
type Actor = Parameters<ReturnType<typeof authorizationService>["decideReads"]>[0];
const DAY_MS = 24 * 60 * 60 * 1000;

async function lockCompany(tx: Transaction, companyId: string) {
  const [company] = await tx.select({ id: companies.id }).from(companies)
    .where(eq(companies.id, companyId)).for("no key update");
  if (!company) throw notFound("Company not found");
}

function approvalPayload(request: Pick<Row, "id" | "actionHash" | "incidentId" | "issueId" | "sourceRunId" | "policyRevision" | "expiresAt">) {
  return {
    title: "Cancel one automatic provider retry",
    summary: "Cancel automatic recovery for this failed run. Manual Retry remains available on the task.",
    governanceRequestId: request.id, governanceActionHash: request.actionHash,
    incidentId: request.incidentId, issueId: request.issueId, sourceRunId: request.sourceRunId,
    policyRevision: request.policyRevision, expiresAt: request.expiresAt.toISOString(),
  };
}

function matchesApproval(request: Row, approval: Approval | null) {
  const expected = approvalPayload(request);
  return approval?.type === "request_board_approval" &&
    approval.requestedByAgentId === request.agentId &&
    Object.keys(approval.payload).length === Object.keys(expected).length &&
    Object.entries(expected).every(([key, value]) => approval.payload[key] === value);
}

function view(request: Row, approval: Approval | null, revision: number): GovernanceRequest {
  let state: GovernanceRequest["state"];
  if (request.appliedAt) state = "succeeded";
  else if (request.policyRevision !== revision || !matchesApproval(request, approval) || approval?.status === "cancelled") state = "canceled";
  else if (request.expiresAt <= new Date()) state = "expired";
  else if (approval?.status === "rejected") state = "rejected";
  else state = approval?.status === "approved" ? "authorized" : "awaiting_approval";
  return {
    id: request.id, action: request.action, incidentId: request.incidentId, issueId: request.issueId,
    sourceRunId: request.sourceRunId, approvalId: request.approvalId, state,
    policyRevision: request.policyRevision, expiresAt: request.expiresAt.toISOString(),
  };
}

async function visibleTask(db: Db | Transaction, actor: Actor, companyId: string, issueId: string, projectId: string | null) {
  const [decision] = await authorizationService(db).decideReads(actor, [{ type: "issue", companyId, issueId, projectId }]);
  return decision?.allowed;
}

export async function listGovernanceRequests(db: Db, companyId: string, actor: Actor, agentId?: string) {
  const { policy, revision } = await getGovernancePolicy(db, companyId);
  if (agentId && policy.mode === "disabled") throw forbidden("Governance is disabled");
  const rows = await db.select({ request: governanceRequests, approval: approvals, projectId: issues.projectId })
    .from(governanceRequests)
    .innerJoin(issues, and(eq(issues.companyId, companyId), eq(issues.id, governanceRequests.issueId)))
    .leftJoin(approvals, and(eq(approvals.companyId, companyId), eq(approvals.id, governanceRequests.approvalId)))
    .where(and(eq(governanceRequests.companyId, companyId), agentId ? eq(governanceRequests.agentId, agentId) : undefined))
    .orderBy(desc(governanceRequests.createdAt)).limit(50);
  if (!rows.length) return [];
  const access = await authorizationService(db).decideReads(actor, rows.map(row => ({
    type: "issue", companyId, issueId: row.request.issueId, projectId: row.projectId,
  })));
  return rows.flatMap((row, i) => access[i]?.allowed ? [view(row.request, row.approval, revision)] : []);
}

export async function submitGovernanceRequest(db: Db, input: GovernanceRequestInput & {
  companyId: string; agentId: string; runId: string;
}, actor: Actor) {
  const { companyId, agentId } = input;
  const result = await db.transaction(async tx => {
    await lockCompany(tx, companyId);
    const { policy, revision } = await getGovernancePolicy(tx, companyId);
    if (policy.emergencyStop || !["approval", "policy_autonomy"].includes(policy.mode))
      throw forbidden("Governance proposals require enabled Approval or Policy autonomy mode.");
    const [run] = await tx.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId),
      eq(heartbeatRuns.id, input.runId), eq(heartbeatRuns.status, "running"),
    )).for("share");
    if (!run) throw forbidden("Authenticated agent run required");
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
    const [existing] = await tx.select({ request: governanceRequests, approval: approvals }).from(governanceRequests)
      .leftJoin(approvals, and(eq(approvals.companyId, companyId), eq(approvals.id, governanceRequests.approvalId)))
      .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId),
        eq(governanceRequests.idempotencyKey, input.idempotencyKey)));
    if (existing) {
      if (existing.request.incidentId !== input.incidentId || existing.request.sourceRunId !== incident.sourceRunId)
        throw conflict("Idempotency key already belongs to a different recovery target.");
      return { result: view(existing.request, existing.approval, revision), publications: [] };
    }
    const [sameAction] = await tx.select({ id: governanceRequests.id }).from(governanceRequests)
      .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId),
        eq(governanceRequests.incidentId, input.incidentId), eq(governanceRequests.sourceRunId, incident.sourceRunId),
        eq(governanceRequests.policyRevision, revision))).limit(1);
    if (sameAction) throw conflict("This action already has a request for the current policy and failed run.", { requestId: sameAction.id });
    const now = new Date();
    const recent = await tx.select({ id: governanceRequests.id }).from(governanceRequests).where(and(
      eq(governanceRequests.companyId, companyId), eq(governanceRequests.agentId, agentId),
      gt(governanceRequests.createdAt, new Date(now.getTime() - DAY_MS)),
    )).limit(5);
    if (recent.length >= 5) throw forbidden("Daily governance proposal limit reached.");

    const id = randomUUID();
    const expiresAt = new Date(now.getTime() + DAY_MS);
    const actionHash = createHash("sha256").update(JSON.stringify([
      id, companyId, input.action, input.incidentId, incident.issueId, incident.sourceRunId, revision, expiresAt.toISOString(),
    ])).digest("hex");
    const txDb = tx as unknown as Db;
    const approval = await approvalRecords(txDb).create(companyId, {
      type: "request_board_approval", requestedByAgentId: agentId,
      payload: approvalPayload({ id, actionHash, incidentId: input.incidentId, issueId: incident.issueId,
        sourceRunId: incident.sourceRunId, policyRevision: revision, expiresAt }),
    });
    const [request] = await tx.insert(governanceRequests).values({
      id, companyId, agentId, requesterRunId: input.runId, issueId: incident.issueId, sourceRunId: incident.sourceRunId,
      incidentId: input.incidentId, approvalId: approval.id, action: input.action, actionHash,
      idempotencyKey: input.idempotencyKey, policyRevision: revision, expiresAt, createdAt: now,
    }).returning();
    const audit = await persistActivity(txDb, {
      companyId, actorType: "agent", actorId: agentId, agentId, runId: input.runId,
      action: "governance.request_submitted", entityType: "approval", entityId: approval.id,
      details: { requestId: id, policyRevision: revision, action: input.action, incidentId: input.incidentId },
    });
    return { result: view(request, approval, revision), publications: [audit.publication] };
  });
  for (const publication of result.publications) publishActivity(publication);
  return result.result;
}

export async function applyGovernanceRequest(db: Db, input: { companyId: string; userId: string; requestId: string }, actor: Actor) {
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
    if (current.state === "succeeded") return { result: current, publications: [] };
    if (policy.emergencyStop || !["approval", "policy_autonomy"].includes(policy.mode) ||
        current.state !== "authorized" || approval?.decidedByUserId !== userId)
      throw conflict("This action requires current approval by the applying company owner.");
    const publication = await cancelRecoveryInTransaction(tx, {
      companyId, userId, actionId: request.incidentId, sourceRunId: request.sourceRunId,
      issueId: request.issueId, agentId: request.agentId,
    }, actor);
    const [applied] = await tx.update(governanceRequests).set({ appliedAt: new Date() })
      .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.id, requestId))).returning();
    const audit = await persistActivity(tx as unknown as Db, {
      companyId, actorType: "user", actorId: userId, action: "governance.request_applied",
      entityType: "approval", entityId: approval.id, details: { requestId, revision, actionHash: request.actionHash },
    });
    return { result: view(applied, approval, revision), publications: publication ? [publication, audit.publication] : [audit.publication] };
  });
  for (const publication of result.publications) publishActivity(publication);
  return result.result;
}
