import type { Db } from "@paperclipai/db";
import { HttpError } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { logActivity } from "../activity-log.js";
import { getGovernancePolicy } from "./policy.js";

/** Refusals of a privileged governance write that are recorded (spec sections 12.3 and 15: denied, audited). */
export const GOVERNANCE_DENIAL_STATUSES: ReadonlySet<number> = new Set([403, 409, 422]);
export const GOVERNANCE_DENIED_ACTION = "governance.request_denied";

export type GovernanceDenialActor = {
  type: string; userId?: string | null; agentId?: string | null; runId?: string | null; source?: string | null;
};

/**
 * Appends one activity row for a refused governance write. Called after the refused call's own transaction
 * ended. For most refusals that transaction rolled back, so the row is the only write. One exception: an apply
 * refused because the request is expired, rejected, stale (target revision drift) or from an older policy
 * revision first closes the request and cancels its native card, and that closure commits before the row is
 * written. Only for a caller that already has access to the company: a caller without it (an agent of another
 * company, an authenticated non-member) is refused by native company access and writes nothing. A local-trusted
 * Board passes company access everywhere, so its refused attempt is recorded in the company it targeted.
 * Best effort: a failure to audit is logged and never replaces the original refusal.
 */
export async function recordGovernanceDenial(db: Db, input: {
  companyId: string; actor: GovernanceDenialActor; attempt: string; error: unknown;
  target?: { type: string; id: string };
}) {
  const { error, actor, companyId } = input;
  if (!(error instanceof HttpError) || !GOVERNANCE_DENIAL_STATUSES.has(error.status)) return;
  try {
    const isAgent = actor.type === "agent" && !!actor.agentId;
    const details = error.details && typeof error.details === "object" ? error.details as Record<string, unknown> : {};
    const { revision } = await getGovernancePolicy(db, companyId);
    await logActivity(db, {
      companyId,
      actorType: isAgent ? "agent" : "user",
      actorId: isAgent ? actor.agentId! : actor.userId ?? "board",
      agentId: isAgent ? actor.agentId : null,
      action: GOVERNANCE_DENIED_ACTION,
      entityType: input.target?.type ?? "company",
      entityId: input.target?.id ?? companyId,
      details: {
        attempt: input.attempt, status: error.status, reason: error.message,
        code: typeof details.code === "string" ? details.code : null,
        actorSource: actor.source ?? null, runId: isAgent ? actor.runId ?? null : null, policyRevision: revision,
      },
    });
  } catch (auditError) {
    logger.warn({ err: auditError, companyId, attempt: input.attempt }, "Governance denial audit failed");
  }
}
