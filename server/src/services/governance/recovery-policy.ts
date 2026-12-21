/**
 * Recovery configuration (spec 9.3 step 4, 9.4, 9.5): the pure, deterministic rules governance applies to an automatic
 * provider-limit Retry under Policy autonomy bounded recovery. No database access and no clock: the caller supplies the
 * incident, its attempt and the time, so a restart reproduces every decision and every wait. When none of the optional
 * fields is set, recoveryRefusal returns null and recoveryDelaySeconds returns graceSeconds, exactly as before.
 */
import { createHash } from "node:crypto";
import type { GovernancePolicy } from "@paperclipai/shared";

type Recovery = NonNullable<GovernancePolicy["recovery"]>;

/** Terminal refusals: the hold settles not_requested with this reason (audited); the manual Retry stays available. */
export const GOVERNANCE_RECOVERY_REFUSALS = {
  governance_recovery_agent_excluded: "The company owner excluded this agent from automatic recovery.",
  governance_recovery_class_excluded: "The company owner does not allow automatic recovery for this provider failure class.",
  governance_recovery_attempts_exhausted: "The company automatic recovery attempt limit for this task was reached.",
  governance_recovery_expired: "The provider failure is older than the company maximum recovery age.",
} as const;
export type GovernanceRecoveryRefusal = keyof typeof GOVERNANCE_RECOVERY_REFUSALS;

const OPTIONAL_FIELDS = [
  "excludedAgentIds", "allowedFailureClasses", "maxAttemptsPerIncident", "maxRecoveryAgeHours", "backoffCeilingSeconds", "jitterSeconds",
] as const;

/** True when the owner set any optional recovery configuration field. */
export function hasRecoveryConfiguration(recovery: Recovery | undefined): recovery is Recovery {
  return !!recovery && OPTIONAL_FIELDS.some(field => recovery[field] !== undefined);
}

/**
 * Stable jitter in 0..jitterSeconds from sha256("<incidentId>:<attempt>"): the same incident and attempt always wait
 * the same extra seconds, across restarts and processes; different incidents spread out (no thundering herd).
 */
export function recoveryJitterSeconds(incidentId: string | null | undefined, attempt: number, jitterSeconds: number | undefined) {
  if (!jitterSeconds || !incidentId) return 0;
  return createHash("sha256").update(`${incidentId}:${attempt}`).digest().readUInt32BE(0) % (jitterSeconds + 1);
}

/**
 * Seconds after the provider reset before attempt `attempt` (1-based) may be requested. Without a backoff ceiling:
 * grace + jitter. With one: grace doubled per earlier attempt, capped at the ceiling, then jitter added, so incidents
 * at the ceiling still spread out (at most ceiling + jitterSeconds).
 */
export function recoveryDelaySeconds(recovery: Recovery, incidentId: string | null | undefined, attempt: number) {
  const jitter = recoveryJitterSeconds(incidentId, attempt, recovery.jitterSeconds);
  if (recovery.backoffCeilingSeconds === undefined) return recovery.graceSeconds + jitter;
  const base = recovery.graceSeconds * 2 ** Math.min(Math.max(0, attempt - 1), 16);
  return Math.min(recovery.backoffCeilingSeconds, base) + jitter;
}

export type RecoveryDecisionContext = {
  agentId?: string | null;
  /** Native provider failure category of the failed run (rate_limit, quota_exhausted). */
  failureClass?: string;
  /** Automatic Retries already requested in a row for this task without a successful run. */
  priorAttempts?: number;
  observedAt?: Date;
  now: Date;
};

/** Why governance refuses this automatic Retry, or null. Checked in a fixed order so the reason is deterministic. */
export function recoveryRefusal(recovery: Recovery, context: RecoveryDecisionContext): GovernanceRecoveryRefusal | null {
  if (recovery.excludedAgentIds && context.agentId && recovery.excludedAgentIds.includes(context.agentId))
    return "governance_recovery_agent_excluded";
  if (recovery.allowedFailureClasses
    && !(recovery.allowedFailureClasses as readonly string[]).includes(context.failureClass ?? ""))
    return "governance_recovery_class_excluded";
  if (recovery.maxAttemptsPerIncident !== undefined && (context.priorAttempts ?? 0) >= recovery.maxAttemptsPerIncident)
    return "governance_recovery_attempts_exhausted";
  if (recovery.maxRecoveryAgeHours !== undefined && context.observedAt
    && context.now.getTime() - context.observedAt.getTime() > recovery.maxRecoveryAgeHours * 3_600_000)
    return "governance_recovery_expired";
  return null;
}
