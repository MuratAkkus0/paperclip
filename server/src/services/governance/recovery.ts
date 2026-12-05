import { and, desc, eq, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { agentWakeupRequests, heartbeatRuns, issueRecoveryActions, issues, type Db } from "@paperclipai/db";
import type { GovernanceRecoveryIncident } from "@paperclipai/shared";
import { conflict, forbidden, notFound } from "../../errors.js";
import { persistActivity, publishActivity } from "../activity-log.js";
import { authorizationService } from "../authorization.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import {
  countRecentAutomaticResumes, holdStartupLimit, NATIVE_PROVIDER_USAGE_LIMIT, PROVIDER_LIMIT_RESUME_KEY_PREFIX,
  readNativeUsageLimitReset,
} from "../native-runtime/provider-limit-resume.js";
import { assertGovernanceOwner, getGovernancePolicy } from "./policy.js";
import { hasRecoveryConfiguration, recoveryDelaySeconds, recoveryRefusal } from "./recovery-policy.js";

type ReadActor = Parameters<ReturnType<typeof authorizationService>["decideReads"]>[0];

/**
 * The earliest time the automatic Retry is due (company daily limit and spacing can still defer it). Native recovery requests it once the reset has passed; under Policy autonomy with
 * bounded recovery the company grace is added (assertProviderRecoveryEnabled). Only for a pending automatic Retry.
 */
export function nextAutomaticRetry(incident: { automatic: boolean; state: string; resetAt: string | null; retryRequestId: string | null },
  graceSeconds: number | null) {
  if (!incident.automatic || incident.state !== "active" || !incident.resetAt || incident.retryRequestId) return { at: null, basis: null };
  const reset = new Date(incident.resetAt);
  if (Number.isNaN(reset.getTime())) return { at: null, basis: null };
  return graceSeconds
    ? { at: new Date(reset.getTime() + graceSeconds * 1000).toISOString(), basis: "reset_plus_grace" as const }
    : { at: reset.toISOString(), basis: "provider_reset" as const };
}

const sourceRuns = alias(heartbeatRuns, "governance_recovery_source_runs");
const retryRuns = alias(heartbeatRuns, "governance_recovery_retry_runs");

export async function listGovernanceRecovery(db: Db, companyId: string, actor: ReadActor, agentId?: string) {
  const { policy } = await getGovernancePolicy(db, companyId);
  const graceSeconds = policy.mode === "policy_autonomy" && policy.recovery ? policy.recovery.graceSeconds : null;
  // Recovery configuration (spec 9.5): only when the owner set an optional field, so the view is unchanged otherwise.
  const configured = policy.mode === "policy_autonomy" && hasRecoveryConfiguration(policy.recovery) ? policy.recovery : null;
  const rows = await db.select({
    id: issueRecoveryActions.id,
    issueId: issues.id,
    projectId: issues.projectId,
    assigneeAgentId: issues.assigneeAgentId,
    state: issueRecoveryActions.status,
    runId: sql<string | null>`${issueRecoveryActions.evidence}->>'runId'`,
    resetAt: sql<string | null>`${issueRecoveryActions.evidence}->>'providerLimitResetAt'`,
    estimated: sql<boolean>`coalesce(${issueRecoveryActions.evidence}->>'providerLimitEstimated' = 'true', false)`,
    automatic: sql<boolean>`coalesce(${issueRecoveryActions.evidence}->>'providerLimitAutomatic' = 'true', false)`,
    result: sql<string | null>`${issueRecoveryActions.evidence}#>>'{providerLimitResume,state}'`,
    resultReason: sql<string | null>`${issueRecoveryActions.evidence}#>>'{providerLimitResume,reason}'`,
    resultDecidedAt: sql<string | null>`coalesce(${issueRecoveryActions.evidence}#>>'{providerLimitResume,decidedAt}', ${issueRecoveryActions.evidence}#>>'{providerLimitResume,requestedAt}')`,
    errorCode: sourceRuns.errorCode,
    evidence: issueRecoveryActions.evidence,
    sourceRunId: sourceRuns.id,
    sourceRunResult: sourceRuns.resultJson,
    sourceRunFinishedAt: sourceRuns.finishedAt,
    sourceRunUpdatedAt: sourceRuns.updatedAt,
    attemptCount: issueRecoveryActions.attemptCount,
    maxAttempts: issueRecoveryActions.maxAttempts,
    lastAttemptAt: issueRecoveryActions.lastAttemptAt,
    retryRequestId: agentWakeupRequests.id,
    retryState: agentWakeupRequests.status,
    retryRunId: agentWakeupRequests.runId,
    retryRunStatus: retryRuns.status,
    nextAction: issueRecoveryActions.nextAction,
    updatedAt: issueRecoveryActions.updatedAt,
  }).from(issueRecoveryActions)
    .innerJoin(issues, and(eq(issues.id, issueRecoveryActions.sourceIssueId), eq(issues.companyId, companyId)))
    .leftJoin(agentWakeupRequests, and(
      eq(agentWakeupRequests.companyId, companyId),
      sql`${agentWakeupRequests.id}::text = ${issueRecoveryActions.evidence}#>>'{providerLimitResume,requestId}'`,
      sql`${agentWakeupRequests.payload}->>'issueId' = ${issues.id}::text`,
    ))
    .leftJoin(sourceRuns, and(eq(sourceRuns.companyId, companyId),
      // Cast only a uuid-shaped run id so the primary key index is used and malformed evidence never errors.
      sql`${sourceRuns.id} = case when ${issueRecoveryActions.evidence}->>'runId' ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        then (${issueRecoveryActions.evidence}->>'runId')::uuid end`))
    .leftJoin(retryRuns, and(eq(retryRuns.companyId, companyId), eq(retryRuns.id, agentWakeupRequests.runId)))
    .where(and(eq(issueRecoveryActions.companyId, companyId),
      eq(issueRecoveryActions.kind, "active_run_watchdog"),
      agentId ? eq(issues.assigneeAgentId, agentId) : undefined,
      eq(issueRecoveryActions.cause, NATIVE_PROVIDER_USAGE_LIMIT)))
    .orderBy(desc(issueRecoveryActions.updatedAt), desc(issueRecoveryActions.id)).limit(100);
  if (!rows.length) return [];

  const decisions = await authorizationService(db).decideReads(actor, rows.map(row => ({
    type: "issue", companyId, issueId: row.issueId, projectId: row.projectId,
  })));
  // The pending attempt's number (earlier automatic Retries in a row + 1), read the same way native recovery counts it.
  const policyView = new Map<string, { delaySeconds: number; refusal: string | null }>();
  if (configured) {
    for (const [index, row] of rows.entries()) {
      if (!decisions[index]?.allowed || !row.automatic || row.result || row.state !== "active" || row.retryRequestId) continue;
      const priorAttempts = row.assigneeAgentId
        ? await countRecentAutomaticResumes(db, { companyId, agentId: row.assigneeAgentId, issueId: row.issueId }) : 0;
      const delaySeconds = recoveryDelaySeconds(configured, row.id, priorAttempts + 1);
      // The same evidence and rules admission uses (assertProviderRecoveryEnabled): the failed run's provider failure
      // class and time, judged at the earliest moment the Retry can be admitted (reset + delay, or now if later).
      const reset = row.sourceRunId ? await readNativeUsageLimitReset(db, {
        id: row.sourceRunId, companyId, resultJson: row.sourceRunResult, finishedAt: row.sourceRunFinishedAt,
        updatedAt: row.sourceRunUpdatedAt ?? undefined,
      }, holdStartupLimit(row.evidence)) : null;
      // Without readable reset evidence native recovery settles reset_unknown before governance decides; predict nothing.
      const refusal = reset ? recoveryRefusal(configured, {
        agentId: row.assigneeAgentId, failureClass: reset.failureClass, priorAttempts, observedAt: reset.observedAt,
        now: new Date(Math.max(Date.now(), reset.resetAt.getTime() + delaySeconds * 1000)),
      }) : null;
      policyView.set(row.id, { delaySeconds, refusal });
    }
  }
  return rows.flatMap((row, index): GovernanceRecoveryIncident[] => {
    if (!decisions[index]?.allowed) return [];
    const automatic = row.automatic && !row.result;
    const view = policyView.get(row.id);
    const next = view?.refusal ? { at: null, basis: null }
      : nextAutomaticRetry({ automatic, state: row.state, resetAt: row.resetAt, retryRequestId: row.retryRequestId },
        view ? view.delaySeconds : graceSeconds);
    return [{
      id: row.id, issueId: row.issueId, kind: NATIVE_PROVIDER_USAGE_LIMIT,
      runId: row.runId, state: row.state, errorCode: row.errorCode ?? null,
      attemptCount: row.attemptCount, maxAttempts: row.maxAttempts,
      lastAttemptAt: row.lastAttemptAt ? row.lastAttemptAt.toISOString() : null,
      resetAt: row.resetAt,
      resetSource: row.resetAt ? (row.estimated ? "estimated" : "provider") : "unknown",
      automatic, nextRetryAt: next.at, nextRetryBasis: next.basis,
      retryRequestId: row.retryRequestId, retryState: row.retryState, retryRunId: row.retryRunId,
      retryRunStatus: row.retryRunStatus ?? null,
      outcome: row.result ? { state: row.result, reason: row.resultReason, decidedAt: row.resultDecidedAt } : null,
      nextAction: row.nextAction, updatedAt: row.updatedAt.toISOString(),
      ...(configured ? { policyDelaySeconds: view && !view.refusal ? view.delaySeconds : null, policyRefusal: view?.refusal ?? null } : {}),
    }];
  });
}

export async function cancelGovernanceRecovery(db: Db, input: { companyId: string; userId: string; actionId: string }, actor: ReadActor) {
  const { companyId, userId } = input;
  const publication = await db.transaction(async tx => {
    await assertGovernanceOwner(tx, companyId, userId, true);
    if ((await getGovernancePolicy(tx, companyId)).policy.mode === "disabled")
      throw forbidden("Enable governance to manage provider recovery.");
    return cancelRecoveryInTransaction(tx, input, actor);
  });
  if (publication) publishActivity(publication);
}

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export async function cancelRecoveryInTransaction(tx: Transaction, input: {
  companyId: string; userId: string; actionId: string; sourceRunId?: string; issueId?: string; agentId?: string;
}, actor: ReadActor) {
  const { companyId, userId, actionId } = input;
  const [target] = await tx.select({ issueId: issueRecoveryActions.sourceIssueId }).from(issueRecoveryActions)
    .where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.id, actionId),
      eq(issueRecoveryActions.kind, "active_run_watchdog"), eq(issueRecoveryActions.cause, NATIVE_PROVIDER_USAGE_LIMIT)));
  if (!target || (input.issueId && input.issueId !== target.issueId)) throw notFound("Recovery incident not found");
  const [issue] = await tx.select({ id: issues.id, projectId: issues.projectId, agentId: issues.assigneeAgentId, status: issues.status }).from(issues)
    .where(and(eq(issues.companyId, companyId), eq(issues.id, target.issueId))).for("update");
  if (!issue) throw notFound("Recovery incident not found");
  if (input.agentId && (issue.agentId !== input.agentId || ["done", "cancelled"].includes(issue.status)))
    throw conflict("The approved task changed.");
  const [access] = await authorizationService(tx).decideReads(actor, [{
    type: "issue", companyId, issueId: issue.id, projectId: issue.projectId,
  }]);
  if (!access?.allowed) throw notFound("Recovery incident not found");

  const [action] = await tx.select().from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.id, actionId),
    eq(issueRecoveryActions.sourceIssueId, issue.id),
  )).for("update");
  const runId = action?.evidence.runId;
  const prior = action?.evidence.providerLimitResume as { state?: unknown } | undefined;
  if (input.sourceRunId && (runId !== input.sourceRunId || prior))
    throw conflict("The approved recovery incident changed.");
  if (prior?.state === "cancelled") return null;
  if (action?.status !== "active" || typeof runId !== "string" || prior)
    throw conflict("This provider recovery is no longer waiting.");

  const [receipt] = await tx.select({ id: agentWakeupRequests.id }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId),
    eq(agentWakeupRequests.idempotencyKey, `task-retry:${PROVIDER_LIMIT_RESUME_KEY_PREFIX}${runId}`),
  )).limit(1);
  if (receipt) throw conflict("The automatic Retry has already been requested.");

  const now = new Date();
  const outcome = { state: "cancelled", decidedAt: now.toISOString(), reason: "company_owner_cancelled" };
  await notifyDeliveryWork(tx, DELIVERY_QUEUES.providerLimitResume, JSON.stringify({ companyId }));
  await tx.update(issueRecoveryActions).set({
    evidence: { ...action.evidence, providerLimitResume: outcome },
    nextAction: "The company owner cancelled automatic recovery. Retry the task when provider capacity is available.",
    updatedAt: now,
  }).where(and(eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.id, actionId)));
  return (await persistActivity(tx as unknown as Db, {
    companyId, actorType: "user", actorId: userId, action: "governance.recovery_cancelled",
    entityType: "issue", entityId: issue.id, details: { actionId, runId },
  })).publication;
}
