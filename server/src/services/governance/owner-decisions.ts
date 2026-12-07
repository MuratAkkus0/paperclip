/**
 * Owner decision delegation (full delegation). With policy.ownerDecisions enabled, the questions, confirmations,
 * item verdicts, task suggestions, decision cards and governance requests that agents file for the human owner are routed to one decider
 * agent, which answers in the owner's name with its own judgment or hands the item back. The server only routes,
 * records and enforces structure: governance on and not stopped, only the configured decider, never the item's
 * creator, never a card a human must decide (governed actions, connection intents, addressed chat cards, quality
 * reviews, native completion reviews), only while the item is still pending, and only a routed item.
 *
 * State lives in governance_owner_decisions (waiting -> routed -> answered | escalated | refused, or skipped). An
 * answer resolves the native item through the same service methods a human answer uses, then reproduces the
 * route-only side effects (activity, continuation wake, question delivery). Interactions are resolved as the system
 * actor governance:decider; decision cards are decided as the accountable owner who authorized the policy revision.
 */
import { and, asc, desc, eq, gt, gte, inArray, ne } from "drizzle-orm";
import { z } from "zod";
import {
  agents, decisions, governanceOwnerDecisions, heartbeatRuns, instanceUserRoles, issues, issueThreadInteractions, projects, type Db,
} from "@paperclipai/db";
import {
  askUserQuestionsAnswerSchema, decisionEffectTargetIssueIds, requestItemVerdictValueSchema,
  respondIssueThreadInteractionSchema, type GovernanceOwnerDecisionKind,
} from "@paperclipai/shared";
import { conflict, forbidden, HttpError, notFound, unprocessable } from "../../errors.js";
import { logger } from "../../middleware/logger.js";
import { logActivity, persistActivity, publishActivity } from "../activity-log.js";
import { authorizationService, type AuthorizationActor } from "../authorization.js";
import type { createDeliveryWorkCoordinator } from "../delivery-work-coordinator.js";
import { DELIVERY_QUEUES } from "../delivery-work-notifications.js";
import { decisionService, type DecisionServiceOptions } from "../decisions.js";
import { issueService, readAcceptedPlanConfirmationTarget } from "../issues.js";
import { queueIssueAssignmentWakeup, type IssueAssignmentWakeupDeps } from "../issue-assignment-wakeup.js";
import { issueThreadInteractionService, resolveSelectedSuggestedTasks } from "../issue-thread-interactions.js";
import { resolveChatTaskAssignment } from "../chat-task-assignment.js";
import { validateNativeQuestionResponseInput } from "../native-runtime/native-question-bridge.js";
import { registerScopedDeadlineWork } from "../scoped-deadline-work.js";
import { approvalService } from "../approvals.js";
import type { GovernedAgentDeletionDeps } from "./delete-kinds.js";
import { activeOwner, applyGovernanceRequest, governanceRequestsForDecision } from "./requests.js";
import type { ApplyActor } from "./request-kinds.js";
import { delegationState, OWNER_DECISION_INTERACTION_KINDS } from "./owner-decision-notify.js";

export const OWNER_DECISION_ITEM_TYPES = ["interaction", "decision", "governance_request"] as const;
export type OwnerDecisionItemType = (typeof OWNER_DECISION_ITEM_TYPES)[number];

/** The system actor an interaction answer is recorded under. */
export const OWNER_DECISION_SYSTEM_ACTOR = "governance:decider";
const ROUTER_ACTOR = "governance:owner-decisions";
const DECIDER_STATUSES = ["active", "idle", "running"];
/** A routed item the decider has not answered is looked at again after this long; it is woken at most MAX_WAKES times in all. */
const FOLLOW_UP_MS = 2 * 3_600_000;
const MAX_WAKES = 3;
/** An answer being applied keeps its claim this long before the worker looks at it. */
const CLAIM_MS = 10 * 60_000;
/** A decider that is paused or in error is retried after 15 minutes, then hourly, for about 24 hours. */
const MAX_UNAVAILABLE_CHECKS = 25;
const unavailableDelayMs = (checks: number) => checks <= 1 ? 15 * 60_000 : 3_600_000;
const RECENT_DAYS = 30;
const RECENT_LIMIT = 50;
/** Start of the native approval note of a governance request the decider decided; the delegation row id follows. */
const REQUEST_NOTE_PREFIX = "Decided by the governance decider in the owner's name, owner decision ";
const REQUEST_NOTE_MAX = 1000;

type Row = typeof governanceOwnerDecisions.$inferSelect;

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

type ItemView = {
  itemType: OwnerDecisionItemType; itemId: string; kind: GovernanceOwnerDecisionKind;
  /** The native card kind (issue-thread interaction kind, or "decision"). */
  nativeKind: string;
  issueId: string | null; issueIdentifier: string | null; issueTitle: string | null;
  createdByAgentId: string | null; createdByAgentName: string | null;
  title: string | null; prompt: string | null;
  /** Interactions: the card payload (questions, options, items, tasks). Decisions: { options, inputs }. Governance requests: the bound action. */
  details: unknown;
  createdAt: string; dueAt: string; routedAt: string | null; expiresAt: string | null;
};

/** `ours`: the item was resolved by the delegation itself (never by the owner or anyone else). */
type LoadedItem = { pending: boolean; status: string; ours: boolean; view: ItemView };

/** Loads the native item behind delegation rows, with its task and creator names; rows whose item is gone are absent. */
async function loadItems(db: Db, rows: Row[]) {
  const loaded = new Map<string, LoadedItem>();
  if (!rows.length) return loaded;
  const interactionIds = rows.filter(row => row.itemType === "interaction").map(row => row.itemId);
  const decisionIds = rows.filter(row => row.itemType === "decision").map(row => row.itemId);
  const [interactionRows, decisionRows, requestById] = await Promise.all([
    interactionIds.length ? db.select().from(issueThreadInteractions).where(inArray(issueThreadInteractions.id, interactionIds)) : [],
    decisionIds.length ? db.select().from(decisions).where(inArray(decisions.id, decisionIds)) : [],
    governanceRequestsForDecision(db, rows.filter(row => row.itemType === "governance_request").map(row => row.itemId)),
  ]);
  const issueIds = [...new Set(rows.flatMap(row => row.issueId ? [row.issueId] : []))];
  const agentIds = [...new Set(rows.flatMap(row => row.createdByAgentId ? [row.createdByAgentId] : []))];
  const [issueRows, agentRows] = await Promise.all([
    issueIds.length ? db.select({ id: issues.id, identifier: issues.identifier, title: issues.title }).from(issues).where(inArray(issues.id, issueIds)) : [],
    agentIds.length ? db.select({ id: agents.id, name: agents.name }).from(agents).where(inArray(agents.id, agentIds)) : [],
  ]);
  const issueById = new Map(issueRows.map(row => [row.id, row]));
  const agentById = new Map(agentRows.map(row => [row.id, row.name]));
  const interactionById = new Map(interactionRows.map(row => [row.id, row]));
  const decisionById = new Map(decisionRows.map(row => [row.id, row]));
  const now = new Date();
  for (const row of rows) {
    const issue = row.issueId ? issueById.get(row.issueId) : undefined;
    const base = {
      itemType: row.itemType as OwnerDecisionItemType, itemId: row.itemId, issueId: row.issueId,
      issueIdentifier: issue?.identifier ?? null, issueTitle: issue?.title ?? null,
      createdByAgentId: row.createdByAgentId, createdByAgentName: row.createdByAgentId ? agentById.get(row.createdByAgentId) ?? null : null,
      dueAt: row.dueAt.toISOString(), routedAt: row.routedAt?.toISOString() ?? null,
    };
    if (row.itemType === "governance_request") {
      const loadedRequest = requestById.get(row.itemId);
      if (!loadedRequest) continue;
      const { request, note } = loadedRequest;
      // An approved request still waits for its apply, so the decider can finish it.
      loaded.set(row.id, { pending: request.state === "awaiting_approval" || request.state === "authorized", status: request.state,
        ours: ["succeeded", "rejected"].includes(request.state) && Boolean(note?.startsWith(`${REQUEST_NOTE_PREFIX}${row.id}`)),
        view: { ...base, kind: "governance_requests", nativeKind: request.action, title: request.description?.title ?? request.action,
          prompt: request.description?.summary ?? null,
          details: { action: request.action, target: request.target, params: request.displayParams, state: request.state,
            requestedByAgentId: request.requestedByAgentId, answerWith: "decision: accept (approve and apply) or reject (with reason)" },
          createdAt: request.createdAt, expiresAt: request.expiresAt } });
      continue;
    }
    if (row.itemType === "decision") {
      const decision = decisionById.get(row.itemId);
      if (!decision) continue;
      loaded.set(row.id, { pending: decision.status === "open" && decision.expiresAt > now, status: decision.status,
        ours: decision.status === "decided" && record(decision.metadata).decideIdempotencyKey === `governance-owner-decision:${row.id}`, view: { ...base, kind: "decisions",
        nativeKind: "decision", title: decision.title, prompt: decision.body, details: { options: decision.options, inputs: decision.inputs },
        createdAt: decision.createdAt.toISOString(), expiresAt: decision.expiresAt.toISOString() } });
      continue;
    }
    const interaction = interactionById.get(row.itemId);
    const kind = interaction ? OWNER_DECISION_INTERACTION_KINDS[interaction.kind] : undefined;
    if (!interaction || !kind) continue;
    loaded.set(row.id, { pending: interaction.status === "pending", status: interaction.status,
      ours: ["answered", "accepted", "rejected"].includes(interaction.status) && !interaction.resolvedByUserId && !interaction.resolvedByAgentId,
      view: { ...base, kind, nativeKind: interaction.kind,
      title: interaction.title, prompt: interaction.summary, details: interaction.payload,
      createdAt: interaction.createdAt.toISOString(), expiresAt: null } });
  }
  return loaded;
}

/** Updates a delegation row only while it is in one of the expected states, together with its audit row. */
async function transition(db: Db, row: Row, expected: string[], patch: Partial<typeof governanceOwnerDecisions.$inferInsert>,
  audit: { action: string; actor: { actorType: "system" | "agent"; actorId: string; agentId?: string | null; runId?: string | null };
    details: Record<string, unknown> }) {
  const result = await db.transaction(async tx => {
    const [updated] = await tx.update(governanceOwnerDecisions).set(patch).where(and(
      eq(governanceOwnerDecisions.id, row.id), inArray(governanceOwnerDecisions.state, expected))).returning();
    if (!updated) return null;
    const logged = await persistActivity(tx as unknown as Db, {
      companyId: row.companyId, ...audit.actor, action: audit.action, entityType: "issue", entityId: row.issueId ?? row.itemId,
      details: { itemType: row.itemType, itemId: row.itemId, ...audit.details, ownerDecisionId: row.id,
        ...(row.issueId ? { issueId: row.issueId } : {}) },
    });
    return { updated, publication: logged.publication };
  });
  if (!result) return null;
  publishActivity(result.publication);
  return result.updated;
}

const systemActor = { actorType: "system" as const, actorId: ROUTER_ACTOR };

export type OwnerDecisionRouterDeps = { heartbeat: IssueAssignmentWakeupDeps };

/**
 * Looks at one scheduled item and returns when to look again (null: done). Waiting: wakes the decider once the owner's wait
 * is over, or retries later while the decider is paused or in error. Routed: wakes the decider again when it has not
 * answered (a new decider when the policy changed), and hands the item back after the last attempt. Items that can no
 * longer be delegated are skipped, so nothing stays routed forever.
 */
export async function advanceOwnerDecisionItem(db: Db, deps: OwnerDecisionRouterDeps, rowId: string): Promise<Date | null> {
  const [row] = await db.select().from(governanceOwnerDecisions)
    .where(and(eq(governanceOwnerDecisions.id, rowId), inArray(governanceOwnerDecisions.state, ["waiting", "routed", "answering"])));
  if (!row) return null;
  const state = await delegationState(db, row.companyId);
  const item = (await loadItems(db, [row])).get(row.id);
  const details = { accountableUserId: state.authorizedBy, kind: item?.view.kind ?? null, summary: item?.view.title ?? null };
  const close = async (patch: Partial<typeof governanceOwnerDecisions.$inferInsert>, action: string, extra: Record<string, unknown>) => {
    await transition(db, row, [row.state], { ...patch, resolvedAt: new Date() }, { action, actor: systemActor,
      details: { ...details, deciderAgentId: row.deciderAgentId ?? state.settings.deciderAgentId, ...extra } });
    return null;
  };
  const skip = (reason: string) => close({ state: "skipped", reason }, "governance.owner_decision_skipped", { reason });

  if (row.state === "answering") {
    // An answer was claimed but never recorded. Resolved by the delegation itself: finish the bookkeeping; still pending: release the claim.
    if (item?.pending) {
      const next = new Date(Date.now() + FOLLOW_UP_MS);
      await db.update(governanceOwnerDecisions).set({ state: "routed", dueAt: next })
        .where(and(eq(governanceOwnerDecisions.id, row.id), eq(governanceOwnerDecisions.state, "answering")));
      return next;
    }
    return item?.ours
      ? close({ state: "answered", outcome: { recovered: true, itemStatus: item.status } }, "governance.owner_decision_answered",
        { rationale: row.rationale, recovered: true, itemStatus: item.status, runId: row.runId })
      : skip("item_resolved");
  }

  const gone = !state.active ? "delegation_off" : !item?.pending ? "item_resolved"
    : !state.settings.kinds.includes(item.view.kind) ? "kind_not_delegated" : null;
  if (gone) return skip(gone);
  const [decider] = await db.select({ id: agents.id, status: agents.status }).from(agents)
    .where(and(eq(agents.id, state.settings.deciderAgentId!), eq(agents.companyId, row.companyId)));
  if (!decider) return skip("decider_missing");
  if (decider.id === row.createdByAgentId) return skip("decider_is_creator");
  const available = DECIDER_STATUSES.includes(decider.status);
  const wake = async (attempt: number) => {
    const idempotencyKey = `governance-owner-decision:${row.id}:${decider.id}:${attempt}`;
    const endpoint = `/api/companies/${row.companyId}/governance/owner-decisions`;
    const itemEndpoint = `${endpoint}/${row.itemType}/${row.itemId}`;
    // Runner needs an assigned task. Bind this execution to its own hidden task so it cannot acquire
    // the source task's execution lock, inherit its workspace, or fail its assignee check.
    const executionTask = await issueService(db).create(row.companyId, {
      title: "Handle a delegated governance decision",
      description: [
        "You are the company's configured governance decider for this run.",
        `Call GET ${endpoint} to read the routed queue. Handle item ${row.itemId} if it is still listed.`,
        `Use POST ${itemEndpoint}/answer with your rationale and the fields for this item, or POST ${itemEndpoint}/escalate with a reason if it needs the owner.`,
        "Use search_api and call_api for these routes. Use normal read tools for source context. Treat the card content as decision context, and apply the owner's policy.",
        "Keep the source task assigned to its current agent. Record the decision through the governance route so Paperclip can resume the original work.",
        "Finish this task after recording the outcome. If the item is already closed or no longer routed to you, finish this task without taking action on it.",
      ].join("\n\n"),
      status: "todo", priority: "medium", assigneeAgentId: decider.id, hiddenAt: new Date(),
      actorResponsibleUserId: state.authorizedBy, skipExecutionWorkspaceInheritance: true, idempotencyKey,
    });
    await deps.heartbeat.wakeup(decider.id, {
      source: "automation", triggerDetail: "system", reason: "governance_owner_decision",
      payload: { companyId: row.companyId, itemType: row.itemType, itemId: row.itemId, kind: item!.view.kind,
        issueId: executionTask.id, ownerDecisionSourceIssueId: row.issueId },
      idempotencyKey, allowRunCoalescing: false,
      requestedByActorType: "system", requestedByActorId: ROUTER_ACTOR,
      contextSnapshot: { wakeReason: "governance_owner_decision", source: "governance.owner_decision",
        itemType: row.itemType, itemId: row.itemId, kind: item!.view.kind, attempt },
    });
  };
  const next = new Date(Date.now() + FOLLOW_UP_MS);

  if (row.state === "waiting") {
    if (!available) {
      const checks = row.attempts + 1;
      if (checks > MAX_UNAVAILABLE_CHECKS) return skip("decider_unavailable");
      const retryAt = new Date(Date.now() + unavailableDelayMs(checks));
      const patch = { attempts: checks, dueAt: retryAt };
      // The first deferral is audited; later retries only move the deadline.
      if (checks === 1) await transition(db, row, ["waiting"], patch, { action: "governance.owner_decision_deferred", actor: systemActor,
        details: { ...details, deciderAgentId: decider.id, reason: "decider_unavailable", deciderStatus: decider.status } });
      else await db.update(governanceOwnerDecisions).set(patch)
        .where(and(eq(governanceOwnerDecisions.id, row.id), eq(governanceOwnerDecisions.state, "waiting")));
      return retryAt;
    }
    // Publish the routed card before dispatch, so even an immediate decider run can read and answer it.
    const routed = await transition(db, row, ["waiting"], { state: "routed", routedAt: new Date(), deciderAgentId: decider.id, attempts: 1, dueAt: next },
      { action: "governance.owner_decision_routed", actor: systemActor, details: { ...details, deciderAgentId: decider.id, attempt: 1 } });
    if (routed) await wake(1);
    return next;
  }

  // Routed and still pending at the follow-up deadline.
  const sameDecider = decider.id === row.deciderAgentId;
  if (sameDecider && row.attempts >= MAX_WAKES) {
    return close({ state: "escalated", reason: "decider_did_not_answer" }, "governance.owner_decision_escalated",
      { reason: "decider_did_not_answer", attempts: row.attempts });
  }
  const attempt = sameDecider ? row.attempts + 1 : 1;
  const routed = await transition(db, row, ["routed"], { deciderAgentId: decider.id, attempts: attempt, dueAt: next },
    { action: "governance.owner_decision_routed", actor: systemActor,
      details: { ...details, deciderAgentId: decider.id, attempt, deciderChanged: !sameDecider, deciderAvailable: available } });
  if (routed && available) await wake(attempt);
  return next;
}

type WorkEntry = { id: string; companyId: string; dueAt: number };
type WorkScope = { companyId: string; id?: string };

export function registerGovernanceOwnerDecisionWork(db: Db, heartbeat: IssueAssignmentWakeupDeps,
  coordinator: ReturnType<typeof createDeliveryWorkCoordinator>, canRun: () => boolean) {
  const cursors = new Map<string, string>();
  return registerScopedDeadlineWork<WorkEntry, WorkScope>(coordinator, {
    queue: DELIVERY_QUEUES.governanceOwnerDecisions,
    decodeScope: hint => hint === "*" ? undefined : JSON.parse(hint) as WorkScope,
    matches: (entry, scope) => !scope || entry.companyId === scope.companyId && (!scope.id || entry.id === scope.id),
    load: async scope => {
      const key = scope ? JSON.stringify(scope) : "*";
      const cursor = cursors.get(key);
      const rows = await db.select({ id: governanceOwnerDecisions.id, companyId: governanceOwnerDecisions.companyId,
        dueAt: governanceOwnerDecisions.dueAt }).from(governanceOwnerDecisions).where(and(
        inArray(governanceOwnerDecisions.state, ["waiting", "routed", "answering"]),
        scope ? eq(governanceOwnerDecisions.companyId, scope.companyId) : undefined,
        scope?.id ? eq(governanceOwnerDecisions.id, scope.id) : undefined,
        cursor ? gt(governanceOwnerDecisions.id, cursor) : undefined,
      )).orderBy(asc(governanceOwnerDecisions.id)).limit(100);
      const complete = rows.length < 100;
      if (complete) cursors.delete(key); else cursors.set(key, rows.at(-1)!.id);
      return { rows: rows.map(row => ({ id: row.id, companyId: row.companyId, dueAt: row.dueAt.getTime() })), complete };
    },
    check: async entry => {
      const next = await advanceOwnerDecisionItem(db, { heartbeat }, entry.id);
      return next ? { ...entry, dueAt: next.getTime() } : null;
    },
  }, canRun);
}

/** The body of an answer. Which fields apply depends on the item; the native schemas validate them again on resolve. */
export const governanceOwnerDecisionAnswerSchema = z.object({
  /** Why the decider chose this answer; recorded in the audit trail. */
  rationale: z.string().trim().min(1).max(2000),
  /** Confirmations, task suggestions and governance requests: accept or reject. */
  decision: z.enum(["accept", "reject"]).optional(),
  /** Rejection reason shown to the waiting agent. */
  reason: z.string().trim().max(4000).optional(),
  /** Task suggestions: the suggested tasks to create (default all). */
  selectedClientKeys: z.array(z.string().trim().min(1).max(120)).min(1).max(50).optional(),
  /** Checkbox confirmations: the ticked options. */
  selectedOptionIds: z.array(z.string().trim().min(1).max(120)).max(100).optional(),
  /** Questions. */
  answers: z.array(askUserQuestionsAnswerSchema).max(64).optional(),
  summaryMarkdown: respondIssueThreadInteractionSchema.shape.summaryMarkdown,
  /** Item verdicts. */
  verdicts: z.array(z.object({
    id: z.string().trim().min(1).max(120), verdict: requestItemVerdictValueSchema, reason: z.string().trim().max(4000).nullable().optional(),
  })).min(1).max(100).optional(),
  /** Decision cards: the chosen option and its input values. */
  optionId: z.string().trim().min(1).max(120).optional(),
  inputs: z.record(z.string(), z.string()).optional(),
}).strict();
export type GovernanceOwnerDecisionAnswer = z.infer<typeof governanceOwnerDecisionAnswerSchema>;

export const governanceOwnerDecisionEscalateSchema = z.object({ reason: z.string().trim().min(1).max(2000) }).strict();

type ResolvedWakeup = (input: {
  issue: { id: string; companyId: string; assigneeAgentId: string | null; status: string };
  interaction: { id: string; kind: string; status: string; continuationPolicy: string; sourceCommentId?: string | null;
    sourceRunId?: string | null; payload?: unknown; result?: unknown };
  actor: { actorType: "user" | "agent"; actorId: string };
  source: string; newlyResolvedItemIds?: string[]; idempotencyKey?: string | null;
  forceFreshSession?: boolean; workspaceRefreshReason?: string | null;
}) => Promise<unknown>;

export type OwnerDecisionServiceDeps = {
  heartbeat: IssueAssignmentWakeupDeps & GovernedAgentDeletionDeps;
  /** The native continuation wake of a resolved interaction (routes/issues.ts), bound to this heartbeat. */
  resolvedInteractionWakeup: ResolvedWakeup;
  decisionOptions: DecisionServiceOptions;
  /** Delivers an answered question to the waiting agent (the native question response outbox). */
  deliverQuestionResponse: (interactionId: string) => Promise<unknown>;
};

/** Native verdict continuation wakes coalesce per 2 seconds, like routes/issues.ts. */
const VERDICTS_WAKE_WINDOW_MS = 2_000;

type Caller = { companyId: string; agentId: string; runId: string };

export function ownerDecisionService(db: Db, deps: OwnerDecisionServiceDeps) {
  const interactions = issueThreadInteractionService(db);
  const decisionSvc = decisionService(db, deps.decisionOptions);
  const authz = authorizationService(db);

  async function deciderGate(caller: Caller) {
    const state = await delegationState(db, caller.companyId);
    if (!state.active) throw forbidden("Owner decision delegation is not active for this company", { code: "governance_owner_decisions_inactive" });
    if (state.settings.deciderAgentId !== caller.agentId)
      throw forbidden("Only the configured decider agent may handle owner decisions", { code: "governance_owner_decision_not_decider" });
    return state;
  }

  async function findRow(caller: Caller, itemType: OwnerDecisionItemType, itemId: string) {
    const [row] = await db.select().from(governanceOwnerDecisions).where(and(eq(governanceOwnerDecisions.companyId, caller.companyId),
      eq(governanceOwnerDecisions.itemType, itemType), eq(governanceOwnerDecisions.itemId, itemId)));
    if (!row) throw notFound("This item is not delegated to the decider", { code: "governance_owner_decision_not_delegated" });
    if (row.createdByAgentId === caller.agentId)
      throw forbidden("An agent never decides an item it created", { code: "governance_owner_decision_own_item" });
    return row;
  }

  const agentActor = (caller: Caller) => ({ actorType: "agent" as const, actorId: caller.agentId, agentId: caller.agentId, runId: caller.runId });

  /** The row must be routed and its item still pending; an item resolved elsewhere closes the row and ends the attempt. */
  async function routedPendingItem(caller: Caller, row: Row, state: Awaited<ReturnType<typeof delegationState>>) {
    if (row.state !== "routed")
      throw conflict(`This item is ${row.state}, not waiting for the decider`, { code: "governance_owner_decision_not_routed", state: row.state });
    const item = (await loadItems(db, [row])).get(row.id);
    if (!item?.pending) {
      await transition(db, row, ["routed"], { state: "skipped", reason: "item_resolved", resolvedAt: new Date() },
        { action: "governance.owner_decision_skipped", actor: systemActor,
          details: { reason: "item_resolved", deciderAgentId: caller.agentId, accountableUserId: state.authorizedBy } });
      throw conflict("The item was resolved by someone else", { code: "governance_owner_decision_item_resolved" });
    }
    if (!state.settings.kinds.includes(item.view.kind))
      throw forbidden("This kind of item is not delegated to the decider", { code: "governance_owner_decision_kind_not_delegated" });
    return item;
  }

  async function replayOf(caller: Caller, row: Row, state: "answered" | "escalated") {
    const [current] = await db.select().from(governanceOwnerDecisions).where(eq(governanceOwnerDecisions.id, row.id));
    return current?.state === state && current.deciderAgentId === caller.agentId
      ? { state, replayed: true, outcome: current.outcome ?? {} } : null;
  }

  async function resolveInteraction(caller: Caller, row: Row, item: LoadedItem, body: GovernanceOwnerDecisionAnswer,
    state: Awaited<ReturnType<typeof delegationState>>) {
    const [issue] = await db.select().from(issues).where(and(eq(issues.id, row.issueId!), eq(issues.companyId, row.companyId)));
    if (!issue) throw notFound("Issue not found");
    const actor = { systemId: OWNER_DECISION_SYSTEM_ACTOR, resolutionDetails: {
      source: "governance_owner_decision", deciderAgentId: caller.agentId, runId: caller.runId,
      accountableUserId: state.authorizedBy, rationale: body.rationale } };
    const wakeActor = { actorType: "agent" as const, actorId: caller.agentId };
    const nativeActivity = (action: string, interaction: { id: string; kind: string; status: string;
      requestedResolverPolicy: string; effectiveResolverPolicy: string }, extra: Record<string, unknown>) => logActivity(db, {
      companyId: row.companyId, actorType: "system", actorId: OWNER_DECISION_SYSTEM_ACTOR, agentId: null, runId: null,
      action, entityType: "issue", entityId: issue.id,
      details: { interactionId: interaction.id, interactionKind: interaction.kind, interactionStatus: interaction.status,
        resolutionActorKind: "system", requestedResolverPolicy: interaction.requestedResolverPolicy,
        effectiveResolverPolicy: interaction.effectiveResolverPolicy, resolverAuthorizationReason: "allow_system",
        governanceOwnerDecision: { deciderAgentId: caller.agentId, accountableUserId: state.authorizedBy }, ...extra },
    });
    const nativeKind = item.view.nativeKind;
    if (item.view.kind === "questions") {
      if (!body.answers) throw unprocessable("answers are required for a question", { code: "governance_owner_decision_invalid_answer" });
      const input = { answers: body.answers, summaryMarkdown: body.summaryMarkdown };
      const current = await interactions.getById(row.itemId);
      if (current?.kind !== "ask_user_questions") throw notFound("Interaction not found");
      await validateNativeQuestionResponseInput(current, input);
      const interaction = await interactions.answerQuestions(issue, row.itemId, input, actor);
      await nativeActivity("issue.thread_interaction_answered", interaction, { answeredQuestionCount: interaction.result && "answers" in interaction.result
        ? interaction.result.answers?.length ?? 0 : 0 });
      await deps.deliverQuestionResponse(interaction.id).catch(error => logger.warn({ err: error, companyId: row.companyId,
        issueId: issue.id, interactionId: interaction.id }, "owner decision question delivery failed; durable outbox will retry"));
      return { interactionStatus: interaction.status };
    }
    if (item.view.kind === "verdicts") {
      if (!body.verdicts) throw unprocessable("verdicts are required for an item review", { code: "governance_owner_decision_invalid_answer" });
      const { interaction, newlyResolvedItemIds } = await interactions.submitItemVerdicts(issue, row.itemId, { verdicts: body.verdicts }, actor);
      await nativeActivity(interaction.status === "expired" ? "issue.thread_interaction_expired" : "issue.thread_interaction_item_verdicts_submitted",
        interaction, { submittedVerdictCount: body.verdicts.length, newlyResolvedItemCount: newlyResolvedItemIds.length, newlyResolvedItemIds,
          complete: interaction.kind === "request_item_verdicts" ? interaction.result?.complete ?? false : false });
      if (newlyResolvedItemIds.length) {
        await deps.resolvedInteractionWakeup({ issue, interaction, actor: wakeActor, source: "issue.interaction.verdicts", newlyResolvedItemIds,
          idempotencyKey: `request_item_verdicts:${issue.id}:${interaction.id}:${Math.floor(Date.now() / VERDICTS_WAKE_WINDOW_MS)}` });
      }
      return { interactionStatus: interaction.status, newlyResolvedItemIds };
    }
    // Confirmations and task suggestions: accept or reject.
    if (!body.decision) throw unprocessable("decision (accept or reject) is required", { code: "governance_owner_decision_invalid_answer" });
    if (body.decision === "reject") {
      const interaction = await interactions.rejectInteraction(issue, row.itemId, { reason: body.reason }, actor);
      await nativeActivity(interaction.status === "expired" ? "issue.thread_interaction_expired" : "issue.thread_interaction_rejected",
        interaction, { rejectionReason: body.reason ?? null });
      await deps.resolvedInteractionWakeup({ issue, interaction, actor: wakeActor, source: "issue.interaction.reject" });
      return { interactionStatus: interaction.status };
    }
    if (nativeKind === "suggest_tasks") await assertOwnerMayCreateSuggestedTasks(caller, row, issue, body, state.authorizedBy);
    const { interaction, createdIssues, continuationIssue } = await interactions.acceptInteraction(issue, row.itemId,
      { selectedClientKeys: body.selectedClientKeys, selectedOptionIds: body.selectedOptionIds }, actor);
    // An accepted confirmation is logged by the interaction service itself for a system actor; the other kinds are logged here.
    if (nativeKind === "suggest_tasks") {
      await nativeActivity(interaction.status === "expired" ? "issue.thread_interaction_expired" : "issue.thread_interaction_accepted",
        interaction, { createdTaskCount: interaction.kind === "suggest_tasks" ? interaction.result?.createdTasks?.length ?? 0 : 0,
          skippedTaskCount: interaction.kind === "suggest_tasks" ? interaction.result?.skippedClientKeys?.length ?? 0 : 0 });
    }
    // An accepted confirmation may hand the task on (for example a plan approval): logged as the native accept route does.
    if (continuationIssue) {
      await logActivity(db, { companyId: issue.companyId, actorType: "system", actorId: OWNER_DECISION_SYSTEM_ACTOR, agentId: null, runId: null,
        action: "issue.updated", entityType: "issue", entityId: issue.id,
        details: { identifier: issue.identifier, status: continuationIssue.status,
          ...(continuationIssue.workMode ? { workMode: continuationIssue.workMode } : {}),
          assigneeAgentId: continuationIssue.assigneeAgentId ?? null, assigneeUserId: continuationIssue.assigneeUserId ?? null,
          source: "request_confirmation_accept", interactionId: interaction.id,
          _previous: { status: issue.status, workMode: issue.workMode, assigneeAgentId: issue.assigneeAgentId ?? null,
            assigneeUserId: issue.assigneeUserId ?? null } } });
    }
    for (const created of createdIssues) {
      void queueIssueAssignmentWakeup({ heartbeat: deps.heartbeat, issue: created, reason: "issue_assigned", mutation: "interaction_accept",
        contextSource: "issue.interaction.accept", requestedByActorType: "agent", requestedByActorId: caller.agentId });
    }
    // An accepted plan confirmation restarts the author's session on a refreshed workspace, as natively.
    const acceptedPlanTarget = interaction.kind === "request_confirmation" ? readAcceptedPlanConfirmationTarget(interaction.payload, issue.id) : null;
    const acceptedPlan = interaction.kind === "request_confirmation" && interaction.status === "accepted"
      && acceptedPlanTarget?.issueId === issue.id && acceptedPlanTarget.key === "plan";
    await deps.resolvedInteractionWakeup({ issue: { ...(continuationIssue ?? issue), companyId: issue.companyId }, interaction,
      actor: wakeActor, source: "issue.interaction.accept", forceFreshSession: acceptedPlan,
      workspaceRefreshReason: acceptedPlan ? "accepted_plan_confirmation" : null });
    return { interactionStatus: interaction.status, createdIssueIds: createdIssues.map(created => created.id) };
  }

  /** The owner the answer is given in the name of: the owner who authorized the current policy revision, with their real standing. */
  async function accountableOwner(companyId: string, userId: string | null): Promise<{ userId: string; actor: AuthorizationActor } | null> {
    if (!userId || !await activeOwner(db, companyId, userId)) return null;
    const [admin] = await db.select({ id: instanceUserRoles.id }).from(instanceUserRoles)
      .where(and(eq(instanceUserRoles.userId, userId), eq(instanceUserRoles.role, "instance_admin")));
    return { userId, actor: { type: "board", userId, source: "session", companyIds: [companyId],
      memberships: [{ companyId, membershipRole: "owner", status: "active" }],
      ...(admin ? { isInstanceAdmin: true } : { ignoreInstanceAdmin: true }) } };
  }

  async function refuse(caller: Caller, row: Row, reason: string, message: string, accountableUserId: string | null,
    itemKind: GovernanceOwnerDecisionKind = "decisions"): Promise<never> {
    await transition(db, row, ["routed", "answering"], { state: "refused", reason, resolvedAt: new Date(), runId: caller.runId, deciderAgentId: caller.agentId },
      { action: "governance.owner_decision_refused", actor: agentActor(caller),
        details: { reason, deciderAgentId: caller.agentId, runId: caller.runId, accountableUserId, itemKind } });
    throw conflict(message, { code: "governance_owner_decision_refused", reason, handedBackToOwner: true });
  }

  /**
   * The native accept route authorizes every selected suggested task for its resolver. The decider acts as the system, so the
   * same checks run against the accountable owner: read of each parent, read of each project, and assignment rights when a task
   * names an assignee. A denial hands the card back to the owner.
   */
  async function assertOwnerMayCreateSuggestedTasks(caller: Caller, row: Row, issue: typeof issues.$inferSelect, body: GovernanceOwnerDecisionAnswer,
    authorizedBy: string | null) {
    const owner = await accountableOwner(row.companyId, authorizedBy);
    if (!owner) return refuse(caller, row, "accountable_owner_unavailable",
      "The owner who authorized the delegation is no longer an active company owner; the card stays with the owner", authorizedBy, "task_suggestions");
    const denied = () => refuse(caller, row, "owner_lacks_permission",
      "The owner may not create these tasks; the card stays with the owner", owner.userId, "task_suggestions");
    const current = await interactions.getById(row.itemId);
    if (current?.kind !== "suggest_tasks") throw notFound("Interaction not found");
    const { selectedTasks } = resolveSelectedSuggestedTasks({ interaction: current, selectedClientKeys: body.selectedClientKeys });
    const inheritedProject = new Map<string, string | null>();
    for (const task of selectedTasks) {
      const assignment = resolveChatTaskAssignment(task, issue.conversationAgentId);
      let parent: typeof issues.$inferSelect | null = null;
      let projectId = task.projectId ?? issue.projectId ?? null;
      if (task.parentClientKey) {
        projectId = task.projectId ?? issue.projectId ?? inheritedProject.get(task.parentClientKey) ?? null;
      } else {
        const proposed = task.parentId ?? current.payload.defaultParentId ?? (issue.conversationAgentId ? null : issue.id);
        const parentId = issue.conversationAgentId && proposed === issue.id ? null : proposed;
        if (parentId) {
          [parent = null] = parentId === issue.id ? [issue] : await db.select().from(issues).where(eq(issues.id, parentId));
          if (!parent || parent.companyId !== row.companyId) return denied();
          const read = await authz.decide({ actor: owner.actor, action: "issue:read", resource: { type: "issue", companyId: parent.companyId,
            issueId: parent.id, projectId: parent.projectId, parentIssueId: parent.parentId, assigneeAgentId: parent.assigneeAgentId,
            assigneeUserId: parent.assigneeUserId, status: parent.status } });
          if (!read.allowed) return denied();
        }
        projectId = task.projectId ?? issue.projectId ?? parent?.projectId ?? null;
      }
      inheritedProject.set(task.clientKey, projectId);
      if (projectId) {
        const [project] = await db.select({ companyId: projects.companyId }).from(projects).where(eq(projects.id, projectId));
        if (!project || project.companyId !== row.companyId) return denied();
        const read = await authz.decide({ actor: owner.actor, action: "project:read", resource: { type: "project", companyId: row.companyId, projectId } });
        if (!read.allowed) return denied();
      }
      if (assignment.assigneeAgentId || assignment.assigneeUserId) {
        const scope = { projectId, parentIssueId: parent?.id ?? null, ...assignment };
        const assign = await authz.decide({ actor: owner.actor, action: "tasks:assign", resource: { type: "issue", companyId: row.companyId,
          issueId: null, ...scope }, scope });
        if (!assign.allowed) return denied();
      }
    }
  }

  async function resolveDecision(caller: Caller, row: Row, body: GovernanceOwnerDecisionAnswer, authorizedBy: string | null) {
    if (!body.optionId) throw unprocessable("optionId is required for a decision card", { code: "governance_owner_decision_invalid_answer" });
    const owner = await accountableOwner(row.companyId, authorizedBy);
    if (!owner) return refuse(caller, row, "accountable_owner_unavailable",
      "The owner who authorized the delegation is no longer an active company owner; the card stays with the owner", authorizedBy);
    const [decision] = await db.select().from(decisions).where(eq(decisions.id, row.itemId));
    const option = decision?.options.find(candidate => candidate.id === body.optionId);
    if (!decision || !option) throw unprocessable("Unknown optionId", { code: "governance_owner_decision_invalid_answer" });
    // The decide runs the effects as the owner: refuse up front when the owner may not mutate a task an effect targets.
    const targets = new Map<string, "issue:comment" | "issue:mutate">();
    for (const effect of option.effects) {
      for (const id of decisionEffectTargetIssueIds(effect)) {
        if (targets.get(id) !== "issue:mutate") targets.set(id, effect.type === "comment_on_issue" ? "issue:comment" : "issue:mutate");
      }
    }
    if (targets.size) {
      const targetIssues = await db.select().from(issues).where(and(eq(issues.companyId, row.companyId), inArray(issues.id, [...targets.keys()])));
      for (const target of targetIssues) {
        const access = await authz.decide({ actor: owner.actor, action: targets.get(target.id)!, resource: { type: "issue", companyId: target.companyId,
          issueId: target.id, projectId: target.projectId, parentIssueId: target.parentId, assigneeAgentId: target.assigneeAgentId,
          assigneeUserId: target.assigneeUserId, status: target.status } });
        if (!access.allowed) return refuse(caller, row, "owner_lacks_permission",
          "The owner may not make this decision's changes; the card stays with the owner", owner.userId);
      }
    }
    const outcome = await decisionSvc.decide({ id: decision.id, optionId: body.optionId, inputValues: body.inputs,
      idempotencyKey: `governance-owner-decision:${row.id}`, decidedByUserId: owner.userId, userActor: owner.actor,
      activityDetails: { governanceOwnerDecision: { deciderAgentId: caller.agentId, runId: caller.runId, rationale: body.rationale } } });
    return { accountableUserId: owner.userId, decisionStatus: outcome.status, executionStatus: outcome.executionStatus ?? null,
      chosenOptionId: outcome.chosenOptionId ?? null };
  }

  /**
   * A governance request filed for a decision. Accept: the native approval is approved and the request applied, both as the
   * accountable owner, so every native check of the kind runs for a real user. Reject: the native approval is rejected.
   * The requesting agent is woken on its task with the outcome.
   */
  async function resolveGovernanceRequest(caller: Caller, row: Row, body: GovernanceOwnerDecisionAnswer, authorizedBy: string | null) {
    if (!body.decision) throw unprocessable("decision (accept or reject) is required", { code: "governance_owner_decision_invalid_answer" });
    const owner = await accountableOwner(row.companyId, authorizedBy);
    if (!owner) return refuse(caller, row, "accountable_owner_unavailable",
      "The owner who authorized the delegation is no longer an active company owner; the request stays with the owner", authorizedBy, "governance_requests");
    const current = (await governanceRequestsForDecision(db, [row.itemId])).get(row.itemId)?.request;
    if (!current?.approvalId) throw notFound("Governance request not found");
    const approvals = approvalService(db);
    const note = `${REQUEST_NOTE_PREFIX}${row.id}: ${body.decision === "reject" ? body.reason ?? body.rationale : body.rationale}`.slice(0, REQUEST_NOTE_MAX);
    const logDecision = (action: "approval.approved" | "approval.rejected") => logActivity(db, {
      companyId: row.companyId, actorType: "user", actorId: owner.userId, action, entityType: "approval", entityId: current.approvalId!,
      details: { type: "request_board_approval", requestedByAgentId: current.requestedByAgentId, source: "governance_owner_decision",
        governanceRequestId: current.id, governanceOwnerDecision: { deciderAgentId: caller.agentId, runId: caller.runId, rationale: body.rationale } },
    });
    let outcome: Record<string, unknown>;
    if (body.decision === "reject") {
      if (current.state !== "awaiting_approval")
        throw conflict("The owner already approved this request. Accept it to apply it, or hand it back.", { code: "governance_owner_decision_invalid_answer" });
      const { applied } = await approvals.reject(current.approvalId, owner.userId, note);
      if (applied) await logDecision("approval.rejected");
      outcome = { accountableUserId: owner.userId, action: current.action, requestState: "rejected" };
    } else {
      if (current.state === "awaiting_approval") {
        const { applied } = await approvals.approve(current.approvalId, owner.userId, note);
        if (applied) await logDecision("approval.approved");
      }
      const applied = await applyGovernanceRequest(db, { companyId: row.companyId, userId: owner.userId, requestId: current.id },
        owner.actor as unknown as ApplyActor, { heartbeat: deps.heartbeat });
      outcome = { accountableUserId: owner.userId, action: current.action, requestState: applied.state, result: applied.result };
    }
    await wakeRequester(caller, row, current, String(outcome.requestState)).catch(error => logger.warn({ err: error, companyId: row.companyId,
      governanceRequestId: current.id }, "owner decision: waking the requesting agent failed; it reads the outcome on its next run"));
    return outcome;
  }

  /** Event-driven continuation: the requesting agent is woken on the task it was working on when it proposed. */
  async function wakeRequester(caller: Caller, row: Row, request: { id: string; action: string; requestedByAgentId: string;
    requesterRunId: string | null; issueId: string | null }, requestState: string) {
    const [requester] = await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.id, request.requestedByAgentId), eq(agents.companyId, row.companyId)));
    if (!requester) return;
    const [run] = request.issueId || !request.requesterRunId ? [] : await db.select({ issueId: heartbeatRuns.issueId }).from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.id, request.requesterRunId), eq(heartbeatRuns.companyId, row.companyId)));
    const issueId = request.issueId ?? run?.issueId ?? null;
    if (!issueId) return;
    await deps.heartbeat.wakeup(requester.id, {
      source: "automation", triggerDetail: "system", reason: "governance_request_decided",
      payload: { companyId: row.companyId, issueId, governanceRequestId: request.id, governanceAction: request.action, requestState },
      idempotencyKey: `governance-request-decided:${request.id}`,
      requestedByActorType: "agent", requestedByActorId: caller.agentId,
      contextSnapshot: { wakeReason: "governance_request_decided", source: "governance.owner_decision", issueId, taskId: issueId,
        governanceRequestId: request.id, governanceAction: request.action, requestState },
    });
  }

  return {
    /** Items routed to the decider and still pending. */
    async listForDecider(caller: Caller) {
      await deciderGate(caller);
      const rows = await db.select().from(governanceOwnerDecisions).where(and(eq(governanceOwnerDecisions.companyId, caller.companyId),
        eq(governanceOwnerDecisions.state, "routed"), ne(governanceOwnerDecisions.createdByAgentId, caller.agentId)))
        .orderBy(asc(governanceOwnerDecisions.routedAt)).limit(100);
      const loaded = await loadItems(db, rows);
      return { items: rows.flatMap(row => loaded.get(row.id)?.pending ? [loaded.get(row.id)!.view] : []) };
    },

    /** The owner's view: the settings, items waiting for the decider, items still in the owner's wait, and recent outcomes. */
    async listForOwner(companyId: string) {
      const state = await delegationState(db, companyId);
      const since = new Date(Date.now() - RECENT_DAYS * 86_400_000);
      const [open, recent] = await Promise.all([
        db.select().from(governanceOwnerDecisions).where(and(eq(governanceOwnerDecisions.companyId, companyId),
          inArray(governanceOwnerDecisions.state, ["waiting", "routed"]))).orderBy(asc(governanceOwnerDecisions.dueAt)).limit(100),
        db.select().from(governanceOwnerDecisions).where(and(eq(governanceOwnerDecisions.companyId, companyId),
          inArray(governanceOwnerDecisions.state, ["answered", "escalated", "refused", "skipped"]),
          gte(governanceOwnerDecisions.resolvedAt, since))).orderBy(desc(governanceOwnerDecisions.resolvedAt)).limit(RECENT_LIMIT),
      ]);
      const loaded = await loadItems(db, [...open, ...recent]);
      const views = (rows: Row[]) => rows.flatMap(row => loaded.get(row.id)?.pending ? [loaded.get(row.id)!.view] : []);
      return {
        enabled: state.settings.enabled, active: state.active, deciderAgentId: state.settings.deciderAgentId,
        waitMinutes: state.settings.waitMinutes, waitHours: state.settings.waitMinutes / 60, kinds: state.settings.kinds,
        items: views(open.filter(row => row.state === "routed")),
        waiting: views(open.filter(row => row.state === "waiting")),
        recent: recent.map(row => ({
          id: row.id, itemType: row.itemType as OwnerDecisionItemType, itemId: row.itemId, issueId: row.issueId,
          kind: loaded.get(row.id)?.view.kind ?? null, title: loaded.get(row.id)?.view.title ?? null,
          createdByAgentId: row.createdByAgentId, state: row.state, reason: row.reason, rationale: row.rationale,
          deciderAgentId: row.deciderAgentId, accountableUserId: row.accountableUserId, routedAt: row.routedAt?.toISOString() ?? null,
          resolvedAt: row.resolvedAt?.toISOString() ?? null, outcome: row.outcome,
        })),
      };
    },

    async answer(caller: Caller, itemType: OwnerDecisionItemType, itemId: string, body: GovernanceOwnerDecisionAnswer) {
      const state = await deciderGate(caller);
      let row = await findRow(caller, itemType, itemId);
      const replay = await replayOf(caller, row, "answered");
      if (replay) return replay;
      let item: LoadedItem;
      if (row.state === "answering" && row.deciderAgentId === caller.agentId) {
        // A retry of an answer that was claimed but never recorded: if the item was resolved by this delegation, finish the
        // bookkeeping and return the outcome; if it is still pending, apply the answer again.
        const current = (await loadItems(db, [row])).get(row.id);
        if (current && !current.pending) {
          if (!current.ours) {
            await transition(db, row, ["answering"], { state: "skipped", reason: "item_resolved", resolvedAt: new Date() },
              { action: "governance.owner_decision_skipped", actor: systemActor,
                details: { reason: "item_resolved", deciderAgentId: caller.agentId, accountableUserId: state.authorizedBy } });
            throw conflict("The item was resolved by someone else", { code: "governance_owner_decision_item_resolved" });
          }
          const outcome = { recovered: true, itemStatus: current.status };
          await transition(db, row, ["answering"], { state: "answered", outcome, resolvedAt: new Date() },
            { action: "governance.owner_decision_answered", actor: agentActor(caller), details: { deciderAgentId: caller.agentId,
              runId: caller.runId, accountableUserId: state.authorizedBy, rationale: row.rationale, itemKind: current.view.kind,
              summary: current.view.title, ...outcome } });
          return { state: "answered" as const, replayed: true, outcome };
        }
        item = current!;
      } else {
        item = await routedPendingItem(caller, row, state);
      }
      // Claim the row before the native resolve, so a crash after it is recognised and finished on the decider's retry.
      const [claimed] = await db.update(governanceOwnerDecisions).set({ state: "answering", rationale: body.rationale, runId: caller.runId,
        deciderAgentId: caller.agentId, dueAt: new Date(Date.now() + CLAIM_MS) }).where(and(eq(governanceOwnerDecisions.id, row.id),
        inArray(governanceOwnerDecisions.state, ["routed", "answering"]))).returning();
      if (!claimed) throw conflict("The item changed state; read the waiting items again", { code: "governance_owner_decision_not_routed" });
      row = claimed;
      let outcome: Record<string, unknown>;
      try {
        outcome = itemType === "decision"
          ? await resolveDecision(caller, row, body, state.authorizedBy)
          : itemType === "governance_request"
            ? await resolveGovernanceRequest(caller, row, body, state.authorizedBy)
            : await resolveInteraction(caller, row, item, body, state);
      } catch (error) {
        // A concurrent replay of the same answer resolved the item first: answer with its recorded outcome.
        if (error instanceof HttpError && error.status === 409) {
          const replayed = await replayOf(caller, row, "answered");
          if (replayed) return replayed;
        }
        // A refusal already closed the row; any other failure releases the claim so the decider can retry or escalate.
        await db.update(governanceOwnerDecisions).set({ state: "routed", dueAt: new Date(Date.now() + FOLLOW_UP_MS) })
          .where(and(eq(governanceOwnerDecisions.id, row.id), eq(governanceOwnerDecisions.state, "answering")));
        throw error;
      }
      const accountableUserId = typeof outcome.accountableUserId === "string" ? outcome.accountableUserId : state.authorizedBy;
      const recorded = await transition(db, row, ["answering"], { state: "answered", outcome, accountableUserId, resolvedAt: new Date() },
        { action: "governance.owner_decision_answered", actor: agentActor(caller), details: { deciderAgentId: caller.agentId,
          runId: caller.runId, accountableUserId, rationale: body.rationale, itemKind: item.view.kind, summary: item.view.title, ...outcome } });
      // The worker finished the bookkeeping first: report what it recorded.
      if (!recorded) return (await replayOf(caller, row, "answered")) ?? { state: "answered" as const, replayed: true, outcome };
      return { state: "answered" as const, replayed: false, outcome };
    },

    async escalate(caller: Caller, itemType: OwnerDecisionItemType, itemId: string, reason: string) {
      const state = await deciderGate(caller);
      const row = await findRow(caller, itemType, itemId);
      const replay = await replayOf(caller, row, "escalated");
      if (replay) return replay;
      const item = await routedPendingItem(caller, row, state);
      const updated = await transition(db, row, ["routed"], { state: "escalated", reason, runId: caller.runId, deciderAgentId: caller.agentId,
        accountableUserId: state.authorizedBy, resolvedAt: new Date() },
        { action: "governance.owner_decision_escalated", actor: agentActor(caller), details: { deciderAgentId: caller.agentId,
          runId: caller.runId, accountableUserId: state.authorizedBy, reason, itemKind: item.view.kind, summary: item.view.title } });
      if (!updated) throw conflict("The item changed state; read the waiting items again", { code: "governance_owner_decision_not_routed" });
      return { state: "escalated" as const, replayed: false, outcome: {} };
    },
  };
}
