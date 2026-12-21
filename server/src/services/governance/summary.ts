import { and, count, eq, lt } from "drizzle-orm";
import { agentWakeupRequests, type Db } from "@paperclipai/db";
import type {
  GovernanceHealth, GovernanceNotification, GovernancePolicy, GovernanceRecoveryIncident, GovernanceRequest, GovernanceSummary,
  GovernanceSummaryDecision, IssueBlockedInboxAttention,
} from "@paperclipai/shared";
import { badRequest } from "../../errors.js";
import { issueReadSqlCondition, type AuthorizationActor } from "../authorization.js";
import { costService } from "../costs.js";
import { issueService } from "../issues.js";
import { listGovernanceObjectives } from "./objectives.js";
import { getGovernancePolicy } from "./policy.js";
import { listGovernanceRecovery } from "./recovery.js";
import { listGovernanceRequests } from "./requests.js";
import { listGovernanceNotifications } from "./notifications.js";

const DAY_MS = 24 * 60 * 60_000;
export const GOVERNANCE_SUMMARY_DEFAULT_DAYS = 7;
export const GOVERNANCE_SUMMARY_MAX_DAYS = 31;
const BLOCKED_ROW_LIMIT = 25;
const SEVERITY_ORDER = { critical: 0, high: 1, medium: 2, low: 3 } as const;

/** Validates an owner summary period: default the last 7 days, at most 31 days, from before to. */
export function resolveGovernanceSummaryRange(input: { from?: string; to?: string }, now = new Date()) {
  const to = input.to ? new Date(input.to) : now;
  const from = input.from ? new Date(input.from) : new Date(to.getTime() - GOVERNANCE_SUMMARY_DEFAULT_DAYS * DAY_MS);
  if (Number.isNaN(to.getTime()) || Number.isNaN(from.getTime())) throw badRequest("Invalid summary period");
  if (from >= to) throw badRequest("The summary period must start before it ends");
  if (to.getTime() - from.getTime() > GOVERNANCE_SUMMARY_MAX_DAYS * DAY_MS)
    throw badRequest(`The summary period can cover at most ${GOVERNANCE_SUMMARY_MAX_DAYS} days`);
  return { from, to };
}

/**
 * Deterministic owner summary composed from native reads and the open owner
 * notifications (written by the background evaluator, never by this read). It
 * makes no push or LLM call, but it is not read-only: listing requests first closes expired or
 * policy-superseded governance requests and withdraws their pending native
 * approval cards. Blocked work, requests and recovery use the caller's read access.
 */
/** What each governance request kind does, for owner decision labels. */
const REQUEST_LABELS: Record<GovernanceRequest["action"], string> = {
  cancel_provider_recovery: "cancel an automatic provider retry",
  routine_pause: "pause a routine",
  routine_resume: "resume a routine",
  routine_set_schedule: "change a routine schedule",
  issue_transfer: "transfer a task to another agent",
  agent_soft_retire: "soft-retire an agent (close its new assignments)",
  agent_reinstate: "reinstate a retiring agent",
  experiment_start: "start a controlled experiment on an agent",
  experiment_rollback: "roll back an experiment to its baseline",
  experiment_keep: "keep an experiment's candidate configuration",
  lesson_promote: "promote a verified lesson into the shared lessons skill",
  agent_set_model: "change an agent's model within its harness",
  agent_set_skills: "change an agent's desired skills",
  worker_hire: "create one bounded worker through the native hire approval",
  agent_delete: "terminate and permanently delete an agent",
};

/** An automatic Retry this long past its due time without a requested Retry is overdue. */
export const GOVERNANCE_HEALTH_OVERDUE_RECOVERY_MS = 15 * 60_000;
/** An open request (awaiting approval, the owner, or the apply of its approval) filed longer ago than this is stuck (requests expire after 24 hours unless the policy sets proposals.expiryHours). */
export const GOVERNANCE_HEALTH_STUCK_REQUEST_MS = 12 * 60 * 60_000;
/** A queued native wakeup older than this counts as backlog. */
export const GOVERNANCE_HEALTH_WAKEUP_BACKLOG_MS = 15 * 60_000;

const HEALTH_RULES: GovernanceHealth["rules"] = {
  level: "The worst signal level: any critical signal makes the level critical, else any attention signal makes it attention, else healthy.",
  observe_only: "Info: Observe mode records and reports but applies no governed change.",
  emergency_stop: "Attention: the emergency stop is on, so automatic provider retries and new proposals are stopped.",
  overdue_recovery: "Critical: an active automatic provider retry is more than 15 minutes past its due time (reset, plus the company grace "
    + "under bounded recovery) and no Retry has been requested.",
  stuck_requests: "Attention: a request filed more than 12 hours ago and still waiting for approval, the owner's apply, or the apply of its approval.",
  wakeup_backlog: "Attention: native agent wakeup requests still queued more than 15 minutes after they were requested.",
  owner_notifications: "Critical when an open owner notification is critical, else attention while any is open.",
};

const HEALTH_UNMEASURED = [
  "Governance queue backlog (objectives, experiments, notifications, provider recovery) does not change this level; it is "
  + "reported by the health metrics read (GET .../governance/health). Other native delivery-work queues are kept in memory and not measured.",
];

/** Deterministic governance health from the summary's own reads. Pure: the same inputs and time give the same result. */
export function computeGovernanceHealth(input: {
  policy: Pick<GovernancePolicy, "mode" | "emergencyStop">;
  recovery: GovernanceRecoveryIncident[];
  requests: GovernanceRequest[];
  notifications: Pick<GovernanceNotification, "severity">[];
  queuedWakeups: number;
}, now = new Date()): GovernanceHealth {
  const signals: GovernanceHealth["signals"] = [];
  if (input.policy.mode === "observe")
    signals.push({ key: "observe_only", level: "info", count: 1, message: "Observe mode: governed changes are reported, not applied." });
  if (input.policy.emergencyStop)
    signals.push({ key: "emergency_stop", level: "attention", count: 1, message: "The emergency stop is on." });
  const overdue = input.recovery.filter(incident => incident.nextRetryAt && !incident.retryRequestId
    && new Date(incident.nextRetryAt).getTime() + GOVERNANCE_HEALTH_OVERDUE_RECOVERY_MS < now.getTime()).length;
  if (overdue) signals.push({ key: "overdue_recovery", level: "critical", count: overdue,
    message: `${overdue} automatic provider ${overdue === 1 ? "retry is" : "retries are"} overdue.` });
  // A freshly approved request is the normal flow (it is listed under owner actions); it is stuck only once it is old.
  const stuck = input.requests.filter(request =>
    (request.state === "authorized" || request.state === "awaiting_approval" || request.state === "awaiting_owner")
      && new Date(request.createdAt).getTime() + GOVERNANCE_HEALTH_STUCK_REQUEST_MS < now.getTime()).length;
  if (stuck) signals.push({ key: "stuck_requests", level: "attention", count: stuck,
    message: `${stuck} governance ${stuck === 1 ? "request is" : "requests are"} waiting on an apply or a decision.` });
  if (input.queuedWakeups) signals.push({ key: "wakeup_backlog", level: "attention", count: input.queuedWakeups,
    message: `${input.queuedWakeups} agent ${input.queuedWakeups === 1 ? "wakeup has" : "wakeups have"} been queued for more than 15 minutes.` });
  if (input.notifications.length) signals.push({ key: "owner_notifications",
    level: input.notifications.some(notification => notification.severity === "critical") ? "critical" : "attention",
    count: input.notifications.length,
    message: `${input.notifications.length} open owner ${input.notifications.length === 1 ? "notification" : "notifications"}.` });
  const level = signals.some(signal => signal.level === "critical") ? "critical"
    : signals.some(signal => signal.level === "attention") ? "attention" : "healthy";
  return { level, signals, unmeasured: HEALTH_UNMEASURED, rules: HEALTH_RULES };
}

async function countQueuedWakeups(db: Db, companyId: string, now: Date) {
  const [row] = await db.select({ value: count() }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.status, "queued"),
    lt(agentWakeupRequests.requestedAt, new Date(now.getTime() - GOVERNANCE_HEALTH_WAKEUP_BACKLOG_MS))));
  return Number(row?.value ?? 0);
}

export async function getGovernanceOwnerSummary(db: Db, companyId: string, actor: AuthorizationActor,
  range: { from: Date; to: Date }, now = new Date()): Promise<GovernanceSummary> {
  const issuesSvc = issueService(db);
  const readCondition = await issueReadSqlCondition(db, actor);
  const blockedFilters = { attention: "blocked" as const, readCondition };
  const [current, objectives, blockedRows, blockedTotal, requests, recovery, cost, notifications, queuedWakeups] = await Promise.all([
    getGovernancePolicy(db, companyId),
    listGovernanceObjectives(db, companyId),
    issuesSvc.list(companyId, { ...blockedFilters, limit: BLOCKED_ROW_LIMIT }),
    issuesSvc.count(companyId, blockedFilters),
    listGovernanceRequests(db, companyId, actor),
    listGovernanceRecovery(db, companyId, actor),
    costService(db).summary(companyId, range),
    listGovernanceNotifications(db, companyId, actor),
    countQueuedWakeups(db, companyId, now),
  ]);

  // The blocked attention list always carries blockedInboxAttention.
  const attentionRows = blockedRows as Array<(typeof blockedRows)[number] & { blockedInboxAttention?: IssueBlockedInboxAttention }>;
  const blocked = attentionRows.flatMap(row => {
    const attention = row.blockedInboxAttention;
    if (!attention) return [];
    return [{
      issueId: row.id, identifier: row.identifier ?? null, title: row.title,
      state: attention.state, reason: attention.reason, severity: attention.severity,
      ownerType: attention.owner.type, ownerLabel: attention.owner.label,
      action: attention.action.label, approvalId: attention.approvalId,
      stoppedSinceAt: attention.stoppedSinceAt ? new Date(attention.stoppedSinceAt).toISOString() : null,
    }];
  });
  const openRecovery = recovery.filter(incident => incident.state === "active" || incident.state === "escalated");
  const pendingRequests = requests.filter(request => request.state === "awaiting_approval" || request.state === "authorized"
    || request.state === "awaiting_owner");

  const decisions: GovernanceSummaryDecision[] = [
    ...pendingRequests.map((request): GovernanceSummaryDecision => ({
      kind: request.state === "awaiting_approval" ? "approve_request" : "apply_request",
      label: `${request.state === "authorized" ? "Apply the approved request to"
        : request.state === "awaiting_owner" ? "Decide whether to apply the governance recommendation to" : "Decide on a request to"} ${REQUEST_LABELS[request.action]}`,
      severity: "high", since: null, issueId: request.issueId, approvalId: request.approvalId,
      goalId: null, requestId: request.id,
    })),
    ...blocked.filter(row => row.reason === "pending_board_decision" || row.reason === "pending_user_decision")
      .map((row): GovernanceSummaryDecision => ({
        kind: "blocked_decision", label: `${row.identifier ?? row.title}: ${row.action}`, severity: row.severity,
        since: row.stoppedSinceAt, issueId: row.issueId, approvalId: row.approvalId, goalId: null, requestId: null,
      })),
    ...objectives.filter(objective => objective.holdReason).map((objective): GovernanceSummaryDecision => ({
      kind: "objective_hold", label: `Objective "${objective.metric}" is on hold (${objective.holdReason!.replaceAll("_", " ")})`,
      severity: "medium", since: null, issueId: null, approvalId: null, goalId: objective.goalId, requestId: null,
    })),
  ].sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
    (a.since ?? "￿").localeCompare(b.since ?? "￿"));

  return {
    generatedAt: now.toISOString(),
    range: { from: range.from.toISOString(), to: range.to.toISOString() },
    mode: current.policy.mode,
    emergencyStop: current.policy.emergencyStop,
    objectives,
    blocked: { total: blockedTotal, truncated: blockedTotal > blocked.length, rows: blocked },
    requests: pendingRequests,
    recovery: openRecovery,
    cost: {
      knownSpendCents: cost.eventCount > 0 ? Number(cost.spendCents) : null, eventCount: cost.eventCount,
      unpricedEventCount: cost.unpricedEventCount, unknownBillingEventCount: cost.unknownBillingEventCount,
      estimatedEventCount: cost.estimatedEventCount, pendingRunCount: cost.pendingRunCount,
      // No events is unknown, not zero; unknown billing is incomplete like the capability view.
      complete: cost.pricingComplete && cost.eventCount > 0 && cost.unknownBillingEventCount === 0,
    },
    decisions,
    decisionsTruncated: blockedTotal > blocked.length,
    notifications,
    health: computeGovernanceHealth({ policy: current.policy, recovery: openRecovery, requests: pendingRequests, notifications, queuedWakeups }, now),
  };
}
