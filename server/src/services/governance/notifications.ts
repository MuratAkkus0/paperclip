/**
 * Owner notifications when governance limits keep work from progressing (spec sections 10, 13 and 14).
 *
 * The native owner surfaces do not take a persisted, governance-sourced notice: the "Needs you" attention feed
 * is a closed set of source kinds derived live from native rows (approvals, decisions, budget incidents, failed
 * runs, agent errors), and chat channels deliver conversation messages. So notifications are the smallest
 * governance-owned list: rows in governance_notifications, shown in the owner summary (Overview), and each send
 * is written to the native activity log (governance.owner_notified), which the History section and the native
 * activity feed read.
 *
 * Deterministic and deduplicated: each condition is a rule over persisted state. One row per company, condition
 * and subject records the observation and the last send, so repeated evaluations and restarts never resend
 * inside the cooldown. A condition still observed after the cooldown is sent again; one-off events are sent
 * once. Nothing is evaluated or sent while governance is disabled, and a save that disables governance resolves
 * every open notification (saveGovernancePolicy), so no notice from before the off period is shown afterwards.
 *
 * Each condition query reads at most `observeLimit` subjects (default 500). When a query reaches that cap, the
 * subjects past it are neither sent nor resolved in that pass, so their observation (and stall threshold) is kept.
 */
import { and, asc, eq, gt, inArray, isNotNull, isNull, lte, notInArray, or, sql } from "drizzle-orm";
import {
  activityLog, companies, goals, governanceExperiments, governanceNotifications, governanceObjectives, governancePolicyRevisions,
  governanceRequests, issueRecoveryActions, type Db,
} from "@paperclipai/db";
import {
  GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT, type GovernanceNotification, type GovernanceNotificationCondition,
} from "@paperclipai/shared";
import { persistActivity, publishActivity, type ActivityPublication } from "../activity-log.js";
import { authorizationService } from "../authorization.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { NATIVE_PROVIDER_USAGE_LIMIT } from "../native-runtime/provider-limit-resume.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";
import { experimentPendingDecision } from "./experiments.js";
import { summarizeForHistory } from "./display-sanitize.js";
import {
  GOVERNANCE_HIRE_CAP_REFUSAL_LOOKBACK_MS, GOVERNANCE_HIRE_CAP_REFUSED_ACTION, GOVERNANCE_HIRE_DAILY_LIMIT_CODE,
  GOVERNANCE_HIRE_WORKER_CAP_CODE, governedHireCapUsage,
  governedWorkerBoundsDrift,
} from "./hire-kinds.js";
import { getGovernancePolicy } from "./policy.js";
import { GOVERNANCE_KIND_HANDLERS, type KindHandler } from "./request-kinds.js";
import { activeOwner, governanceProposalRefusal } from "./requests.js";
import { recordGovernanceWorkerSuccess } from "./worker-runs.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];
type ReadActor = Parameters<ReturnType<typeof authorizationService>["decideReads"]>[0];
type Row = typeof governanceNotifications.$inferSelect;
type RequestRow = typeof governanceRequests.$inferSelect;
type KindActor = Parameters<KindHandler["resolveTarget"]>[1]["actor"];

const HOUR_MS = 60 * 60_000;
/** A condition still observed is sent again at most once per cooldown. */
export const GOVERNANCE_NOTIFICATION_COOLDOWN_MS = 24 * HOUR_MS;
/** An objective must keep waiting on planning_limit or planner_unavailable this long before the owner is told. */
export const GOVERNANCE_OBJECTIVE_STALL_MS = 2 * HOUR_MS;
/** An experiment keep/rollback decision older than this is overdue. */
export const GOVERNANCE_EXPERIMENT_DECISION_OVERDUE_MS = 24 * HOUR_MS;
/** A governed hire withdrawal is reported when it happened within this window. */
const HIRE_WITHDRAWAL_WINDOW_MS = 7 * 24 * HOUR_MS;
/** How often the background owner re-evaluates a governed company. */
export const GOVERNANCE_NOTIFICATION_INTERVAL_MS = 15 * 60_000;
const OBJECTIVE_STALL_DECISIONS = ["planning_limit", "planner_unavailable"];
/** Objective evaluator decisions where a budget keeps planning from progressing (objectives.ts). */
const OBJECTIVE_BUDGET_DECISIONS = ["objective_budget_reached", "native_budget_block"];
/** Default cap on the subjects one condition query reads per evaluation. */
export const GOVERNANCE_NOTIFICATION_OBSERVE_LIMIT = 500;
/** Open requests checked for automatic-apply eligibility when the daily cap is reached. */
const AUTO_APPLY_CANDIDATE_LIMIT = 50;
/** Conditions that must be observed continuously this long before they are sent, and before they are listed. */
const NOTIFY_AFTER_MS: Partial<Record<GovernanceNotificationCondition, number>> = {
  objective_planning_stalled: GOVERNANCE_OBJECTIVE_STALL_MS,
};

type SubjectType = GovernanceNotification["subject"]["type"];
type Observation = {
  condition: GovernanceNotificationCondition;
  subjectType: SubjectType;
  subjectId: string;
  issueId?: string | null;
  severity: GovernanceNotification["severity"];
  message: string;
  details: Record<string, unknown>;
  /** The condition must be observed continuously this long before it is sent. */
  notifyAfterMs?: number;
  /** One-off event: sent once, never resent. */
  once?: boolean;
  /** Activity entity for the native audit row. */
  entity: { type: string; id: string };
};

const words = (value: string) => value.replaceAll("_", " ");
/** Owner-entered text shown in a notification: credential-shaped values removed and length bounded (display-sanitize). */
const displayText = (value: string) => String((summarizeForHistory({ value }) as { value?: unknown }).value ?? "");

/**
 * Whether the native submit path would apply this open request automatically if the daily cap allowed it: the
 * same checks as autoApplyAllowed (reversible kind, autoApplicable target), with the target re-resolved as the
 * requesting agent like the owner apply does. A target that no longer resolves is not eligible. The re-resolve
 * runs in a savepoint so a failed read cannot abort the evaluation.
 */
async function autoApplicableNow(tx: Transaction, companyId: string, policy: Awaited<ReturnType<typeof getGovernancePolicy>>["policy"],
  request: RequestRow) {
  const handler = GOVERNANCE_KIND_HANDLERS[request.action];
  if (!handler || !handler.reversible || !request.targetId) return false;
  const requester = { type: "agent", agentId: request.agentId, companyId, source: "agent_jwt" } as unknown as KindActor;
  try {
    return await tx.transaction(async savepoint => {
      const target = await handler.resolveTarget(savepoint, { companyId, agentId: request.agentId, actor: requester }, request.params, policy);
      return target.id === request.targetId && handler.autoApplicable(target);
    });
  } catch {
    return false;
  }
}

async function observe(tx: Transaction, companyId: string, now: Date, observeLimit: number) {
  const { policy, revision, authorizedBy } = await getGovernancePolicy(tx, companyId);
  const observations: Observation[] = [];
  /** Conditions whose query reached the cap: subjects past it are left as they are. */
  const truncated = new Set<GovernanceNotificationCondition>();
  const capped = (condition: GovernanceNotificationCondition, count: number) => { if (count >= observeLimit) truncated.add(condition); };

  // Native provider recovery gave up: the hold now needs a person to Retry.
  const recovery = await tx.select({
    id: issueRecoveryActions.id, issueId: issueRecoveryActions.sourceIssueId,
    reason: sql<string | null>`${issueRecoveryActions.evidence}#>>'{providerLimitResume,reason}'`,
  }).from(issueRecoveryActions).where(and(
    eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.kind, "active_run_watchdog"),
    eq(issueRecoveryActions.cause, NATIVE_PROVIDER_USAGE_LIMIT), eq(issueRecoveryActions.status, "active"),
    sql`${issueRecoveryActions.evidence}#>>'{providerLimitResume,state}' = 'not_requested'`,
  )).orderBy(asc(issueRecoveryActions.id)).limit(observeLimit);
  capped("provider_recovery_manual", recovery.length);
  for (const row of recovery) {
    const reason = row.reason ?? "unknown";
    observations.push({
      condition: "provider_recovery_manual", subjectType: "recovery_action", subjectId: row.id, issueId: row.issueId,
      severity: "high", details: { reason },
      message: `Automatic provider recovery stopped (${words(reason)}). Retry the task manually when provider capacity is available.`,
      entity: { type: "issue", id: row.issueId },
    });
  }

  // Objective planning keeps waiting on its own limit or on an unavailable planner.
  const objectives = await tx.select({ goalId: governanceObjectives.goalId, metric: governanceObjectives.metric,
    decision: governanceObjectives.lastDecision, plannerAgentId: governanceObjectives.plannerAgentId })
    .from(governanceObjectives).where(and(eq(governanceObjectives.companyId, companyId),
      inArray(governanceObjectives.lastDecision, OBJECTIVE_STALL_DECISIONS)))
    .orderBy(asc(governanceObjectives.goalId)).limit(observeLimit);
  capped("objective_planning_stalled", objectives.length);
  for (const row of objectives) {
    observations.push({
      condition: "objective_planning_stalled", subjectType: "goal", subjectId: row.goalId, severity: "medium",
      notifyAfterMs: NOTIFY_AFTER_MS.objective_planning_stalled, details: { decision: row.decision, plannerAgentId: row.plannerAgentId },
      message: row.decision === "planning_limit"
        ? `Objective "${row.metric}" keeps waiting: its planning task limit is reached. Raise the limit or review the goal.`
        : `Objective "${row.metric}" keeps waiting: its planner agent is unavailable. Choose another planner or restore the agent.`,
      entity: { type: "goal", id: row.goalId },
    });
  }

  // Objective planning waits on its own budget or on a native budget block of its planner. The evaluator only reaches
  // these under Policy autonomy without emergency stop, and its last decision can be stale until it runs again, so
  // each is re-checked live: the notification resolves as soon as the budget is raised or the block is cleared.
  if (policy.mode === "policy_autonomy" && !policy.emergencyStop) {
    const budgetWaits = await tx.select({ goalId: governanceObjectives.goalId, metric: governanceObjectives.metric,
      decision: governanceObjectives.lastDecision, plannerAgentId: governanceObjectives.plannerAgentId,
      budgetCents: governanceObjectives.budgetCents })
      .from(governanceObjectives)
      // The evaluator checks these before budgets (objectives.ts): a goal that is no longer active, reached its target,
      // passed its deadline or is on hold is not waiting on a budget, whatever its stored decision still says.
      .innerJoin(goals, and(eq(goals.companyId, companyId), eq(goals.id, governanceObjectives.goalId), eq(goals.status, "active")))
      .where(and(eq(governanceObjectives.companyId, companyId),
        inArray(governanceObjectives.lastDecision, OBJECTIVE_BUDGET_DECISIONS),
        sql`${governanceObjectives.progress} < ${governanceObjectives.target}`, gt(governanceObjectives.deadline, now),
        isNull(governanceObjectives.holdReason)))
      .orderBy(asc(governanceObjectives.goalId)).limit(observeLimit);
    capped("objective_budget_reached", budgetWaits.length);
    capped("objective_native_budget_block", budgetWaits.length);
    if (budgetWaits.length) {
      // Lazy: the objective and budget services are heavy and must not join the native import graph statically.
      const [{ governanceObjectiveKnownSpendCents }, { budgetServiceInTransaction }] = await Promise.all([
        import("./objectives.js"), import("../budgets.js"),
      ]);
      for (const row of budgetWaits) {
        const metric = displayText(row.metric);
        if (row.decision === "objective_budget_reached") {
          if (row.budgetCents === null) continue;
          const spentCents = await governanceObjectiveKnownSpendCents(tx, companyId, row.goalId);
          if (spentCents < row.budgetCents) continue;
          observations.push({
            condition: "objective_budget_reached", subjectType: "goal", subjectId: row.goalId, severity: "medium",
            details: { budgetCents: row.budgetCents, spentCents, plannerAgentId: row.plannerAgentId },
            message: `Objective "${metric}" stopped planning new work: its known spend reached the objective budget. `
              + "Raise the objective budget or review the goal.",
            entity: { type: "goal", id: row.goalId },
          });
          continue;
        }
        const block = await budgetServiceInTransaction(tx as unknown as Db, [], { evaluate: false, now })
          .getInvocationBlock(companyId, row.plannerAgentId);
        if (!block) continue;
        const scopeType = typeof block.scopeType === "string" ? block.scopeType : "unknown";
        observations.push({
          condition: "objective_native_budget_block", subjectType: "goal", subjectId: row.goalId, severity: "medium",
          details: { scopeType, plannerAgentId: row.plannerAgentId },
          message: `Objective "${metric}" stopped planning new work: a native budget stop or pause (${words(scopeType)} scope) `
            + "blocks its planner agent. Raise or resolve the budget, or resume the paused scope.",
          entity: { type: "goal", id: row.goalId },
        });
      }
    }
  }

  // An experiment's keep or rollback decision is still open after the overdue window.
  const experiments = await tx.select().from(governanceExperiments).where(and(eq(governanceExperiments.companyId, companyId),
    inArray(governanceExperiments.state, ["evaluating", "insufficient_evidence", "stopped"])))
    .orderBy(asc(governanceExperiments.id)).limit(observeLimit);
  capped("experiment_decision_overdue", experiments.length);
  for (const row of experiments) {
    const action = experimentPendingDecision(row);
    const since = row.evaluatedAt ?? row.updatedAt;
    if (!action || since.getTime() > now.getTime() - GOVERNANCE_EXPERIMENT_DECISION_OVERDUE_MS) continue;
    observations.push({
      condition: "experiment_decision_overdue", subjectType: "experiment", subjectId: row.id, severity: "medium",
      details: { agentId: row.agentId, decision: action, pendingSince: since.toISOString() },
      message: `An experiment has waited more than ${GOVERNANCE_EXPERIMENT_DECISION_OVERDUE_MS / HOUR_MS} hours for the owner's `
        + `${action === "experiment_keep" ? "keep" : "rollback"} decision.`,
      entity: { type: "agent", id: row.agentId },
    });
  }

  // A governed hire was withdrawn by a policy change (one-off event).
  const withdrawn = await tx.select({ id: governanceRequests.id, agentId: governanceRequests.targetId,
    at: sql<string | null>`${governanceRequests.applyResult}#>>'{withdrawn,at}'` })
    .from(governanceRequests).where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.action, "worker_hire"),
      sql`${governanceRequests.applyResult} ? 'withdrawn'`))
    .orderBy(asc(governanceRequests.id)).limit(observeLimit);
  capped("governed_hire_withdrawn", withdrawn.length);
  for (const row of withdrawn) {
    const at = row.at ? new Date(row.at) : null;
    if (!at || Number.isNaN(at.getTime()) || at.getTime() <= now.getTime() - HIRE_WITHDRAWAL_WINDOW_MS) continue;
    observations.push({
      condition: "governed_hire_withdrawn", subjectType: "governance_request", subjectId: row.id, severity: "low", once: true,
      details: { agentId: row.agentId, withdrawnAt: at.toISOString() },
      message: "A governed hire was withdrawn because the governance policy changed. Resubmit it under the current policy if it is still needed.",
      entity: row.agentId ? { type: "agent", id: row.agentId } : { type: "company", id: companyId },
    });
  }

  // A governed worker no longer matches the bounds it was hired with.
  for (const entry of await governedWorkerBoundsDrift(tx, companyId)) {
    observations.push({
      condition: "governed_hire_drift", subjectType: "agent", subjectId: entry.agentId, severity: "high",
      details: { requestId: entry.requestId, mismatches: entry.mismatches, status: entry.status },
      message: `Governed worker "${entry.name}" no longer matches its governed hire: ${entry.mismatches.join(", ")}.`,
      entity: { type: "agent", id: entry.agentId },
    });
  }

  // An owner cap on governed hires keeps a hire from progressing: the cap is full now (same counting as the hire
  // admission) and either an open hire request cannot be applied because of it, or an agent's hire proposal was
  // refused by it in the last 24 hours. Resolves once the cap frees up (the 24-hour window passes, a worker
  // retires, the cap is raised) or no blocked demand remains.
  const hireCaps = governanceProposalRefusal(policy) ? null : await governedHireCapUsage(tx, companyId, policy, now);
  if (hireCaps) {
    const refusals = await tx.selectDistinct({ code: sql<string | null>`${activityLog.details}->>'code'` }).from(activityLog).where(and(
      eq(activityLog.companyId, companyId), eq(activityLog.action, GOVERNANCE_HIRE_CAP_REFUSED_ACTION),
      gt(activityLog.createdAt, new Date(now.getTime() - GOVERNANCE_HIRE_CAP_REFUSAL_LOOKBACK_MS)),
    ));
    const refused = new Set(refusals.map(row => row.code));
    if (hireCaps.hiredLastDay >= hireCaps.dailyLimit && (hireCaps.open > 0 || refused.has(GOVERNANCE_HIRE_DAILY_LIMIT_CODE))) {
      observations.push({
        condition: "governed_hire_daily_cap", subjectType: "company", subjectId: companyId, severity: "medium",
        details: { maxHiresPerDay: hireCaps.dailyLimit, hiredLastDay: hireCaps.hiredLastDay, openHireRequests: hireCaps.open,
          proposalRefused: refused.has(GOVERNANCE_HIRE_DAILY_LIMIT_CODE) },
        message: `The daily cap on governed hires (${hireCaps.dailyLimit}) is reached: `
          + (hireCaps.open > 0 ? "an open hire request cannot be applied" : "an agent's hire proposal was refused")
          + ". Hires are possible again once the 24-hour window frees up, or raise the daily hire cap in the policy.",
        entity: { type: "company", id: companyId },
      });
    }
    const openBlocked = hireCaps.open > 0 && hireCaps.active + hireCaps.open - 1 >= hireCaps.maxActive;
    if (hireCaps.active + hireCaps.open >= hireCaps.maxActive && (openBlocked || refused.has(GOVERNANCE_HIRE_WORKER_CAP_CODE))) {
      observations.push({
        condition: "governed_hire_worker_cap", subjectType: "company", subjectId: companyId, severity: "medium",
        details: { maxActiveGovernedWorkers: hireCaps.maxActive, activeGovernedWorkers: hireCaps.active,
          openHireRequests: hireCaps.open, proposalRefused: refused.has(GOVERNANCE_HIRE_WORKER_CAP_CODE) },
        message: `The cap on active governed workers (${hireCaps.maxActive}) is reached: `
          + (openBlocked ? "an open hire request cannot be applied" : "an agent's hire proposal was refused")
          + ". Raise the cap in the policy, or retire a governed worker or decline an open hire request.",
        entity: { type: "company", id: companyId },
      });
    }
  }

  // The daily automatic apply cap holds back a request that would otherwise be applied automatically.
  if (policy.mode === "policy_autonomy" && !policy.emergencyStop && policy.autoApply?.kinds.length
    && await activeOwner(tx, companyId, authorizedBy)) {
    const limit = policy.autoApply.dailyLimit ?? GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT;
    const applied = await tx.select({ id: governanceRequests.id }).from(governanceRequests).where(and(
      eq(governanceRequests.companyId, companyId), eq(governanceRequests.appliedByType, "system"),
      gt(governanceRequests.appliedAt, new Date(now.getTime() - 24 * HOUR_MS)),
    )).limit(limit);
    if (applied.length >= limit) {
      const candidates = await tx.select().from(governanceRequests).where(and(
        eq(governanceRequests.companyId, companyId), isNull(governanceRequests.appliedAt), isNull(governanceRequests.invalidatedAt),
        gt(governanceRequests.expiresAt, now), eq(governanceRequests.policyRevision, revision),
        inArray(governanceRequests.action, [...policy.autoApply.kinds]),
      )).orderBy(asc(governanceRequests.createdAt), asc(governanceRequests.id)).limit(AUTO_APPLY_CANDIDATE_LIMIT);
      let waiting: RequestRow | undefined;
      for (const candidate of candidates) {
        if (await autoApplicableNow(tx, companyId, policy, candidate)) { waiting = candidate; break; }
      }
      if (waiting) observations.push({
        condition: "auto_apply_cap_reached", subjectType: "company", subjectId: companyId, severity: "medium",
        details: { dailyLimit: limit, policyRevision: revision, requestId: waiting.id, action: waiting.action },
        message: `The daily automatic apply limit (${limit}) is reached: a request that would otherwise be applied automatically waits for `
          + "the owner's decision. New requests are applied automatically again once the 24-hour window frees up.",
        entity: { type: "company", id: companyId },
      });
    }
  }
  return { observations, truncated };
}

/**
 * Evaluates one company: records each observed condition, sends what is due, and marks conditions no longer
 * observed as resolved. Silent (no reads of subjects, no writes) while governance is disabled.
 */
export async function evaluateGovernanceNotifications(db: Db, companyId: string,
  options: { now?: Date; observeLimit?: number } = {}) {
  const now = options.now ?? new Date();
  const observeLimit = options.observeLimit ?? GOVERNANCE_NOTIFICATION_OBSERVE_LIMIT;
  const result = await db.transaction(async tx => {
    // Serializes evaluations of one company, so a concurrent pass cannot resolve what this one observes.
    const [company] = await tx.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId)).for("no key update");
    if (!company) return { reason: "company_missing" as const, sent: 0, publications: [] as ActivityPublication[] };
    const { policy } = await getGovernancePolicy(tx, companyId);
    if (policy.mode === "disabled") return { reason: "governance_disabled" as const, sent: 0, publications: [] as ActivityPublication[] };

    const { observations, truncated } = await observe(tx, companyId, now, observeLimit);
    const publications: ActivityPublication[] = [];
    const seen: string[] = [];
    for (const item of observations) {
      const [row] = await tx.insert(governanceNotifications).values({
        companyId, condition: item.condition, subjectType: item.subjectType, subjectId: item.subjectId, issueId: item.issueId ?? null,
        severity: item.severity, message: item.message, details: item.details, observedSince: now, lastObservedAt: now,
      }).onConflictDoUpdate({
        target: [governanceNotifications.companyId, governanceNotifications.condition, governanceNotifications.subjectId],
        set: {
          severity: item.severity, message: item.message, details: item.details, issueId: item.issueId ?? null, lastObservedAt: now,
          // A condition that cleared and came back starts a new observation.
          observedSince: sql`case when ${governanceNotifications.resolvedAt} is null then ${governanceNotifications.observedSince} else ${now.toISOString()}::timestamptz end`,
          resolvedAt: null,
        },
      }).returning();
      seen.push(row!.id);
      if (row!.observedSince.getTime() > now.getTime() - (item.notifyAfterMs ?? 0)) continue;
      const cutoff = new Date(now.getTime() - GOVERNANCE_NOTIFICATION_COOLDOWN_MS);
      // Conditional update: exactly one evaluation sends a due notification.
      const [sent] = await tx.update(governanceNotifications).set({
        lastNotifiedAt: now, firstNotifiedAt: sql`coalesce(${governanceNotifications.firstNotifiedAt}, ${now.toISOString()}::timestamptz)`,
        notifyCount: sql`${governanceNotifications.notifyCount} + 1`,
      }).where(and(eq(governanceNotifications.id, row!.id), item.once
        ? isNull(governanceNotifications.lastNotifiedAt)
        : or(isNull(governanceNotifications.lastNotifiedAt), lte(governanceNotifications.lastNotifiedAt, cutoff)))).returning();
      if (!sent) continue;
      publications.push((await persistActivity(tx as unknown as Db, {
        companyId, actorType: "system", actorId: "governance-notifications", action: "governance.owner_notified",
        entityType: item.entity.type, entityId: item.entity.id,
        details: { notificationId: sent.id, condition: sent.condition, subjectType: sent.subjectType, subjectId: sent.subjectId,
          notifyCount: sent.notifyCount, summary: sent.message },
      })).publication);
    }
    // Conditions no longer observed are resolved; their send history stays for the cooldown. A condition whose
    // query reached the cap is skipped: its unseen rows may lie past the cap rather than be cleared.
    await tx.update(governanceNotifications).set({ resolvedAt: now }).where(and(
      eq(governanceNotifications.companyId, companyId), isNull(governanceNotifications.resolvedAt),
      seen.length ? notInArray(governanceNotifications.id, seen) : undefined,
      truncated.size ? notInArray(governanceNotifications.condition, [...truncated]) : undefined,
    ));
    return { reason: "evaluated" as const, sent: publications.length, publications };
  });
  for (const publication of result.publications) publishActivity(publication);
  return { reason: result.reason, sent: result.sent };
}

function view(row: Row): GovernanceNotification {
  const details = row.details ?? {};
  const agentId = row.subjectType === "agent" ? row.subjectId
    : typeof details.agentId === "string" ? details.agentId : null;
  return {
    id: row.id, condition: row.condition as GovernanceNotification["condition"], severity: row.severity as GovernanceNotification["severity"],
    message: row.message, subject: { type: row.subjectType as SubjectType, id: row.subjectId }, issueId: row.issueId,
    goalId: row.subjectType === "goal" ? row.subjectId : null, agentId,
    observedSince: row.observedSince.toISOString(), firstNotifiedAt: row.firstNotifiedAt!.toISOString(),
    lastNotifiedAt: row.lastNotifiedAt!.toISOString(), notifyCount: row.notifyCount,
    resendAfter: row.condition === "governed_hire_withdrawn" ? null
      : new Date(row.lastNotifiedAt!.getTime() + GOVERNANCE_NOTIFICATION_COOLDOWN_MS).toISOString(),
  };
}

/**
 * Open notifications that were sent, for the owner summary. Empty while governance is disabled. Task-bound
 * notifications follow the caller's native issue read access. A delayed condition that came back inside the
 * cooldown keeps its earlier send, so it is listed again only once the current observation has waited its delay.
 */
export async function listGovernanceNotifications(db: Db, companyId: string, actor: ReadActor, options: { now?: Date } = {}) {
  const now = (options.now ?? new Date()).getTime();
  if ((await getGovernancePolicy(db, companyId)).policy.mode === "disabled") return [];
  const rows = (await db.select().from(governanceNotifications).where(and(eq(governanceNotifications.companyId, companyId),
    isNull(governanceNotifications.resolvedAt), isNotNull(governanceNotifications.lastNotifiedAt)))
    .orderBy(asc(governanceNotifications.observedSince), asc(governanceNotifications.id)).limit(100))
    .filter(row => row.observedSince.getTime() + (NOTIFY_AFTER_MS[row.condition as GovernanceNotificationCondition] ?? 0) <= now);
  const bound = rows.filter(row => row.issueId);
  const decisions = bound.length ? await authorizationService(db).decideReads(actor, bound.map(row => ({
    type: "issue" as const, companyId, issueId: row.issueId!,
  }))) : [];
  const allowed = new Set(bound.filter((_, index) => decisions[index]?.allowed).map(row => row.id));
  return rows.filter(row => !row.issueId || allowed.has(row.id)).map(view);
}

type Entry = { id: string; companyId: string; dueAt: number };
type Scope = { companyId: string };

/** Background owner: re-evaluates every company with a governance policy every 15 minutes. */
export function registerGovernanceNotificationWork(db: Db, coordinator: ReturnType<typeof createDeliveryWorkCoordinator>,
  canRun: () => boolean) {
  return registerScopedDeadlineWork<Entry, Scope>(coordinator, {
    queue: DELIVERY_QUEUES.governanceNotifications,
    decodeScope: hint => hint === "*" ? undefined : JSON.parse(hint) as Scope,
    matches: (entry, scope) => !scope || entry.companyId === scope.companyId,
    load: async scope => {
      const rows = await db.selectDistinct({ companyId: governancePolicyRevisions.companyId }).from(governancePolicyRevisions)
        .where(scope ? eq(governancePolicyRevisions.companyId, scope.companyId) : undefined)
        .orderBy(asc(governancePolicyRevisions.companyId));
      return rows.map(row => ({ id: row.companyId, companyId: row.companyId, dueAt: 0 }));
    },
    check: async entry => {
      await evaluateGovernanceNotifications(db, entry.companyId);
      recordGovernanceWorkerSuccess("notifications", entry.companyId);
      return { ...entry, dueAt: Date.now() + GOVERNANCE_NOTIFICATION_INTERVAL_MS };
    },
  }, canRun);
}
