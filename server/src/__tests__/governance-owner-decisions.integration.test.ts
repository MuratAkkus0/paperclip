/**
 * Owner decision delegation: with policy.ownerDecisions enabled, an agent's question, confirmation or decision card is
 * routed to the decider agent, answered through the fork endpoints in the owner's name (system actor for cards, the
 * accountable owner for decisions), with the waiting agent woken as natively. Covers the structural rules: only the
 * decider, never the item's creator, never an out-of-scope card, never when delegation is off, escalation hands back.
 */
import { randomUUID } from "node:crypto";
import express, { type Request } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import {
  activityLog, agents, authUsers, companies, companyMemberships, createDb, decisions, governanceOwnerDecisions, heartbeatRuns,
  instanceUserRoles, issueQuestionResponseDeliveries, issues, issueThreadInteractions,
} from "@paperclipai/db";
import type { GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { createRunDispatch } from "../modules/run-dispatch/index.js";
import { governanceRoutes } from "../routes/governance.js";
import { decisionService } from "../services/decisions.js";
import { advanceOwnerDecisionItem } from "../services/governance/owner-decisions.js";
import { getGovernanceHistory, resolveGovernanceHistoryRange } from "../services/governance/history.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import type { IssueAssignmentWakeupDeps } from "../services/issue-assignment-wakeup.js";
import { issueThreadInteractionService } from "../services/issue-thread-interactions.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const TIMER_OFF = { heartbeat: { enabled: false, intervalSec: 0 } };

describe("governance owner decision delegation", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;

  beforeAll(async () => {
    process.env.PAPERCLIP_DECISION_SIGNING_SECRET = "0123456789abcdef0123456789abcdef";
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-owner-decisions-");
    db = createDb(database.connectionString);
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
  });

  /** A company with an owner, a creator agent (the assignee), a decider agent and a task. */
  async function seed(ownerDecisions: Record<string, unknown> | null = {}, policyExtra: Partial<GovernancePolicy> = {}) {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Owner decisions", issuePrefix: `O${companyId.slice(0, 7).toUpperCase()}` });
    const now = new Date();
    await db.insert(authUsers).values({ id: owner, name: "Owner", email: `${owner}@example.test`, createdAt: now, updatedAt: now });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: owner, membershipRole: "owner" });
    await db.insert(instanceUserRoles).values({ userId: owner, role: "instance_admin" });
    const [creator] = await db.insert(agents).values({ companyId, name: "Creator", status: "idle", adapterType: "process", runtimeConfig: TIMER_OFF }).returning();
    const [decider] = await db.insert(agents).values({ companyId, name: "Decider", status: "idle", adapterType: "process", runtimeConfig: TIMER_OFF }).returning();
    const [other] = await db.insert(agents).values({ companyId, name: "Other", status: "idle", adapterType: "process", runtimeConfig: TIMER_OFF }).returning();
    const [issue] = await db.insert(issues).values({ companyId, title: "Ship the release", status: "in_progress", priority: "medium",
      assigneeAgentId: creator!.id }).returning();
    const runs = new Map<string, string>();
    for (const agent of [creator!, decider!, other!]) {
      const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent.id, status: "running",
        contextSnapshot: { issueId: issue!.id } }).returning();
      runs.set(agent.id, run!.id);
    }
    const { revision } = await getGovernancePolicy(db, companyId);
    await saveGovernancePolicy(db, { companyId, userId: owner, expectedRevision: revision, policy: { schemaVersion: 1, mode: "observe",
      emergencyStop: false, ...(ownerDecisions ? { ownerDecisions: { enabled: true, deciderAgentId: decider!.id, ...ownerDecisions } } : {}),
      ...policyExtra } as GovernancePolicy });
    const wakeup = vi.fn<IssueAssignmentWakeupDeps["wakeup"]>(async () => null);
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      const agentId = String(req.header("x-agent"));
      req.actor = { type: "agent", agentId, runId: runs.get(agentId), companyId, source: "agent_jwt" } as Request["actor"];
      next();
    });
    app.use(governanceRoutes(db, { heartbeat: { wakeup } }), errorHandler);
    const base = `/companies/${companyId}/governance/owner-decisions`;
    const as = (agent: { id: string }) => ({
      list: () => request(app).get(base).set("x-agent", agent.id),
      answer: (type: string, id: string, body: Record<string, unknown>) =>
        request(app).post(`${base}/${type}/${id}/answer`).set("x-agent", agent.id).send(body),
      escalate: (type: string, id: string, reason = "Too risky for me.") =>
        request(app).post(`${base}/${type}/${id}/escalate`).set("x-agent", agent.id).send({ reason }),
    });
    const interactions = issueThreadInteractionService(db);
    const issueRef = { id: issue!.id, companyId };
    /** Creates a card as an agent and routes any delegation row it produced; returns the card and its delegation row. */
    const file = async (creatorAgent: { id: string }, input: Parameters<typeof interactions.create>[1]) => {
      const card = await interactions.create(issueRef, input, { agentId: creatorAgent.id });
      const [row] = await db.select().from(governanceOwnerDecisions).where(eq(governanceOwnerDecisions.itemId, card.id));
      if (row) await advanceOwnerDecisionItem(db, { heartbeat: { wakeup } }, row.id);
      return { card, row: row ? (await db.select().from(governanceOwnerDecisions).where(eq(governanceOwnerDecisions.id, row.id)))[0]! : undefined };
    };
    return { companyId, owner, creator: creator!, decider: decider!, other: other!, issue: issue!, wakeup, as, file, runs, interactions,
      delegations: () => db.select().from(governanceOwnerDecisions).where(eq(governanceOwnerDecisions.companyId, companyId)),
      audit: (action: string) => db.select().from(activityLog).where(and(eq(activityLog.companyId, companyId), eq(activityLog.action, action))) };
  }

  const question = { kind: "ask_user_questions" as const, continuationPolicy: "wake_assignee" as const, payload: { version: 1 as const,
    questions: [{ id: "scope", prompt: "Which scope?", selectionMode: "single" as const,
      options: [{ id: "small", label: "Small" }, { id: "large", label: "Large" }] }] } };
  const confirmation = { kind: "request_confirmation" as const, continuationPolicy: "wake_assignee" as const,
    payload: { version: 1 as const, prompt: "Ship it?" } };

  it("routes a question to the decider, answers it in the owner's name and delivers it to the waiting agent", async () => {
    const f = await seed();
    const { card, row } = await f.file(f.creator, { ...question, resolverPolicy: "human_only" });
    expect(row).toMatchObject({ state: "routed", deciderAgentId: f.decider.id, createdByAgentId: f.creator.id });
    expect(f.wakeup).toHaveBeenCalledWith(f.decider.id, expect.objectContaining({ reason: "governance_owner_decision",
      payload: expect.objectContaining({ itemType: "interaction", itemId: card.id, kind: "questions" }) }));

    const [, wake] = f.wakeup.mock.calls[0]!;
    const [queued] = await db.insert(heartbeatRuns).values({
      companyId: f.companyId, agentId: f.decider.id, status: "queued", invocationSource: "automation",
      contextSnapshot: { ...wake.contextSnapshot, issueId: wake.payload?.issueId },
    }).returning();
    expect(await createRunDispatch(db).cancelStaleQueuedRun({
      companyId: f.companyId, runId: queued!.id, expectedStatus: "queued", now: new Date(),
    })).toMatchObject({ outcome: "not_stale" });
    const [executionTask] = await db.select().from(issues).where(eq(issues.id, String(wake.payload?.issueId)));
    expect(executionTask).toMatchObject({ assigneeAgentId: f.decider.id, hiddenAt: expect.any(Date) });
    expect(executionTask!.id).not.toBe(f.issue.id);
    const [sourceTask] = await db.select().from(issues).where(eq(issues.id, f.issue.id));
    expect(sourceTask!.assigneeAgentId).toBe(f.creator.id);

    const listed = await f.as(f.decider).list();
    expect(listed.body.items).toEqual([expect.objectContaining({ itemType: "interaction", itemId: card.id, kind: "questions",
      issueId: f.issue.id, createdByAgentId: f.creator.id, createdByAgentName: "Creator" })]);

    const body = { rationale: "Small keeps the release safe.", answers: [{ questionId: "scope", optionIds: ["small"] }] };
    const answered = await f.as(f.decider).answer("interaction", card.id, body);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body).toMatchObject({ state: "answered", replayed: false });
    const [resolved] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card.id));
    expect(resolved).toMatchObject({ status: "answered", resolvedByUserId: null, resolvedByAgentId: null });
    // The native outbox delivers the answer to the assignee, as for a human answer.
    expect(await db.select().from(issueQuestionResponseDeliveries).where(eq(issueQuestionResponseDeliveries.interactionId, card.id))).toHaveLength(1);
    expect(f.wakeup).toHaveBeenCalledWith(f.creator.id, expect.anything());

    const [audit] = await f.audit("governance.owner_decision_answered");
    expect(audit).toMatchObject({ actorType: "agent", actorId: f.decider.id, entityId: f.issue.id });
    expect(audit!.details).toMatchObject({ rationale: body.rationale, deciderAgentId: f.decider.id, accountableUserId: f.owner, runId: f.runs.get(f.decider.id) });
    expect(await f.audit("governance.owner_decision_routed")).toHaveLength(1);
    expect((await f.audit("issue.thread_interaction_answered"))[0]).toMatchObject({ actorType: "system", actorId: "governance:decider" });

    // The owner's governance history shows who decided, in whose name and why.
    const { policy } = await getGovernancePolicy(db, f.companyId);
    const history = await getGovernanceHistory(db, f.companyId, { type: "board", userId: f.owner, source: "session",
      companyIds: [f.companyId], isInstanceAdmin: true }, policy, { ...resolveGovernanceHistoryRange({}), limit: 50, filters: {} });
    const decided = history.entries.flatMap(entry => entry.type === "activity" && entry.activity.action === "governance.owner_decision_answered"
      ? [entry.activity] : []);
    expect(decided).toHaveLength(1);
    expect(decided[0]).toMatchObject({ actorId: f.decider.id, redacted: false,
      details: expect.objectContaining({ rationale: body.rationale, accountableUserId: f.owner }) });

    // A replay returns the recorded outcome and changes nothing.
    const replay = await f.as(f.decider).answer("interaction", card.id, body);
    expect(replay.body).toMatchObject({ state: "answered", replayed: true });
    expect(await f.audit("governance.owner_decision_answered")).toHaveLength(1);
  });

  it("accepts a confirmation and wakes the assignee with the accepted continuation", async () => {
    const f = await seed();
    const { card } = await f.file(f.creator, { ...confirmation, resolverPolicy: "human_only" });
    const accepted = await f.as(f.decider).answer("interaction", card.id, { rationale: "Tests are green.", decision: "accept" });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    const [resolved] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card.id));
    expect(resolved).toMatchObject({ status: "accepted", resolvedByUserId: null });
    expect(f.wakeup).toHaveBeenCalledWith(f.creator.id, expect.objectContaining({ reason: "issue_commented",
      payload: expect.objectContaining({ interactionId: card.id, interactionStatus: "accepted" }) }));
    // The interaction service logs an accepted confirmation itself for a system actor, with the delegation details.
    const [native] = await f.audit("issue.thread_interaction_accepted");
    expect(native!.details).toMatchObject({ resolutionActorKind: "system", deciderAgentId: f.decider.id, rationale: "Tests are green." });
  });

  it("decides a decision card in the name of the owner who saved the policy", async () => {
    const f = await seed();
    const target = f.issue;
    const created = await decisionService(db, { wakeOriginAgent: async () => null }).create({
      companyId: f.companyId, actor: { type: "agent", companyId: f.companyId, agentId: f.creator.id, runId: f.runs.get(f.creator.id), source: "agent_jwt" },
      agentId: f.creator.id, runId: f.runs.get(f.creator.id)!, title: "Comment?", body: "Post the update?",
      options: [{ id: "yes", label: "Yes", effects: [{ type: "comment_on_issue", targetIssueId: target.id, staleness: "lenient", bodyMarkdown: "Approved." }] },
        { id: "no", label: "No", effects: [] }],
    });
    const [row] = await f.delegations();
    expect(row).toMatchObject({ itemType: "decision", itemId: created.id, state: "waiting" });
    await advanceOwnerDecisionItem(db, { heartbeat: { wakeup: f.wakeup } }, row!.id);

    const answered = await f.as(f.decider).answer("decision", created.id, { rationale: "Customers asked for it.", optionId: "yes" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    const [decided] = await db.select().from(decisions).where(eq(decisions.id, created.id));
    expect(decided).toMatchObject({ status: "decided", chosenOptionId: "yes", decidedByUserId: f.owner });
    expect(answered.body.outcome).toMatchObject({ accountableUserId: f.owner, decisionStatus: "decided" });
    expect((await f.audit("governance.owner_decision_answered"))[0]!.details).toMatchObject({ accountableUserId: f.owner, rationale: "Customers asked for it." });
  });

  it("never lets an agent decide its own item and refuses every agent but the decider", async () => {
    const f = await seed();
    // The decider asks a question itself: the router records that it stays with the owner.
    const own = await f.file(f.decider, question);
    expect(own.row).toMatchObject({ state: "skipped", reason: "decider_is_creator" });
    const refused = await f.as(f.decider).answer("interaction", own.card.id, { rationale: "Mine.", answers: [{ questionId: "scope", optionIds: ["small"] }] });
    expect(refused.status).toBe(403);
    expect(refused.body.details).toMatchObject({ code: "governance_owner_decision_own_item" });

    const routed = await f.file(f.creator, question);
    expect(routed.row!.state).toBe("routed");
    const body = { rationale: "Me too.", answers: [{ questionId: "scope", optionIds: ["small"] }] };
    expect((await f.as(f.other).answer("interaction", routed.card.id, body)).status).toBe(403);
    expect((await f.as(f.other).list()).status).toBe(403);
    expect((await f.as(f.other).escalate("interaction", routed.card.id)).status).toBe(403);
    const [still] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, routed.card.id));
    expect(still!.status).toBe("pending");
  });

  it("never routes an addressed card", async () => {
    const f = await seed();
    const addressed = await f.file(f.creator, { ...question, addresseeUserId: f.owner, resolverPolicy: "human_only" });
    expect(addressed.row).toBeUndefined();
    expect(await f.delegations()).toEqual([]);
  });

  it("hands an item back to the owner on escalation and never routes it again", async () => {
    const f = await seed();
    const { card, row } = await f.file(f.creator, confirmation);
    const escalated = await f.as(f.decider).escalate("interaction", card.id, "A release is irreversible.");
    expect(escalated.body).toMatchObject({ state: "escalated", replayed: false });
    expect((await f.as(f.decider).escalate("interaction", card.id)).body).toMatchObject({ replayed: true });
    const [pending] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card.id));
    expect(pending!.status).toBe("pending");
    expect((await f.audit("governance.owner_decision_escalated"))[0]!.details).toMatchObject({ reason: "A release is irreversible.", deciderAgentId: f.decider.id });
    expect((await f.as(f.decider).list()).body.items).toEqual([]);
    const late = await f.as(f.decider).answer("interaction", card.id, { rationale: "Changed my mind.", decision: "accept" });
    expect(late.status).toBe(409);
    await advanceOwnerDecisionItem(db, { heartbeat: { wakeup: f.wakeup } }, row!.id);
    expect(f.wakeup).toHaveBeenCalledTimes(1);
  });

  it("does nothing while delegation is off, stopped or waiting, and refuses an unusable decider on save", async () => {
    const off = await seed({ enabled: false, deciderAgentId: null });
    expect((await off.file(off.creator, question)).row).toBeUndefined();
    const stopped = await seed({}, { emergencyStop: true });
    expect((await stopped.file(stopped.creator, question)).row).toBeUndefined();
    const none = await seed(null);
    expect((await none.file(none.creator, question)).row).toBeUndefined();
    // Inside the owner's wait nothing is routed yet.
    const waiting = await seed({ waitMinutes: 5 });
    const beforeCreate = Date.now();
    const created = await waiting.interactions.create({ id: waiting.issue.id, companyId: waiting.companyId }, question, { agentId: waiting.creator.id });
    const [filed] = await waiting.delegations();
    expect(filed).toMatchObject({ itemId: created.id, state: "waiting" });
    expect(filed!.dueAt.getTime()).toBeGreaterThanOrEqual(beforeCreate + 5 * 60_000);
    expect(filed!.dueAt.getTime()).toBeLessThanOrEqual(Date.now() + 5 * 60_000);
    expect((await waiting.as(waiting.decider).list()).body.items).toEqual([]);

    const f = await seed(null);
    const { revision } = await getGovernancePolicy(db, f.companyId);
    const save = (ownerDecisions: Record<string, unknown>) => saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner,
      expectedRevision: revision, policy: { schemaVersion: 1, mode: "observe", emergencyStop: false, ownerDecisions } as GovernancePolicy });
    await expect(save({ enabled: true })).rejects.toThrow();
    await expect(save({ enabled: true, deciderAgentId: randomUUID() })).rejects.toMatchObject({ status: 422 });
  });
  /** The delegation row of a card, read fresh. */
  const rowOf = async (cardId: string) => (await db.select().from(governanceOwnerDecisions).where(eq(governanceOwnerDecisions.itemId, cardId)))[0]!;

  it("keeps an item waiting while the decider is paused, then re-wakes an unanswered item and hands it back", async () => {
    const f = await seed();
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.decider.id));
    const card = await f.interactions.create({ id: f.issue.id, companyId: f.companyId }, question, { agentId: f.creator.id });
    const advance = () => advanceOwnerDecisionItem(db, { heartbeat: { wakeup: f.wakeup } }, filed.id);
    const filed = await rowOf(card.id);

    // Paused: stays waiting, retried later, nothing woken.
    expect((await advance())!.getTime()).toBeGreaterThan(Date.now() + 10 * 60_000);
    expect(await rowOf(card.id)).toMatchObject({ state: "waiting", attempts: 1 });
    expect(f.wakeup).not.toHaveBeenCalled();
    expect(await f.audit("governance.owner_decision_deferred")).toHaveLength(1);

    // Back: routed with the first wake; then two re-wakes with a new key each; then handed back to the owner.
    await db.update(agents).set({ status: "idle" }).where(eq(agents.id, f.decider.id));
    await advance();
    expect(await rowOf(card.id)).toMatchObject({ state: "routed", attempts: 1 });
    await advance();
    await advance();
    expect(await rowOf(card.id)).toMatchObject({ state: "routed", attempts: 3 });
    expect(f.wakeup.mock.calls.map(call => (call as unknown as [string, { idempotencyKey: string }])[1].idempotencyKey))
      .toEqual([1, 2, 3].map(attempt => `governance-owner-decision:${filed.id}:${f.decider.id}:${attempt}`));
    expect(await advance()).toBeNull();
    expect(await rowOf(card.id)).toMatchObject({ state: "escalated", reason: "decider_did_not_answer" });
    expect((await f.audit("governance.owner_decision_escalated"))[0]!.details).toMatchObject({ reason: "decider_did_not_answer", attempts: 3 });
    expect((await f.as(f.decider).list()).body.items).toEqual([]);
    const [pending] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, card.id));
    expect(pending!.status).toBe("pending");

    // A decider that stays unavailable for about a day is given up on.
    await db.update(agents).set({ status: "paused" }).where(eq(agents.id, f.decider.id));
    const late = await f.interactions.create({ id: f.issue.id, companyId: f.companyId }, { ...question, idempotencyKey: "late" }, { agentId: f.creator.id });
    const lateRow = await rowOf(late.id);
    await db.update(governanceOwnerDecisions).set({ attempts: 25 }).where(eq(governanceOwnerDecisions.id, lateRow.id));
    expect(await advanceOwnerDecisionItem(db, { heartbeat: { wakeup: f.wakeup } }, lateRow.id)).toBeNull();
    expect(await rowOf(late.id)).toMatchObject({ state: "skipped", reason: "decider_unavailable" });
  });

  it("follows a changed decider and closes routed items that can no longer be delegated", async () => {
    const f = await seed();
    const { card, row } = await f.file(f.creator, question);
    expect(row).toMatchObject({ state: "routed", deciderAgentId: f.decider.id });
    const save = async (ownerDecisions: Record<string, unknown>) => saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner,
      expectedRevision: (await getGovernancePolicy(db, f.companyId)).revision,
      policy: { schemaVersion: 1, mode: "observe", emergencyStop: false, ownerDecisions } as GovernancePolicy });
    await save({ enabled: true, deciderAgentId: f.other.id });
    await advanceOwnerDecisionItem(db, { heartbeat: { wakeup: f.wakeup } }, row!.id);
    expect(await rowOf(card.id)).toMatchObject({ state: "routed", deciderAgentId: f.other.id, attempts: 1 });
    expect(f.wakeup).toHaveBeenLastCalledWith(f.other.id, expect.objectContaining({ reason: "governance_owner_decision" }));
    await save({ enabled: true, deciderAgentId: f.other.id, kinds: ["decisions"] });
    await advanceOwnerDecisionItem(db, { heartbeat: { wakeup: f.wakeup } }, row!.id);
    expect(await rowOf(card.id)).toMatchObject({ state: "skipped", reason: "kind_not_delegated" });
  });

  it("finishes the bookkeeping of an answer whose native resolve succeeded but was never recorded", async () => {
    const f = await seed();
    const { card, row } = await f.file(f.creator, question);
    // A crash after the native resolve: the row is claimed, the card is answered by the delegation, nothing else was recorded.
    await db.update(governanceOwnerDecisions).set({ state: "answering", rationale: "Small is safest.", runId: f.runs.get(f.decider.id) })
      .where(eq(governanceOwnerDecisions.id, row!.id));
    await f.interactions.answerQuestions({ id: f.issue.id, companyId: f.companyId }, card.id,
      { answers: [{ questionId: "scope", optionIds: ["small"] }] }, { systemId: "governance:decider" });
    const retry = await f.as(f.decider).answer("interaction", card.id, { rationale: "Small is safest.", answers: [{ questionId: "scope", optionIds: ["small"] }] });
    expect(retry.status, JSON.stringify(retry.body)).toBe(200);
    expect(retry.body).toMatchObject({ state: "answered", replayed: true, outcome: { recovered: true, itemStatus: "answered" } });
    expect(await rowOf(card.id)).toMatchObject({ state: "answered", rationale: "Small is safest." });
    expect(await f.audit("governance.owner_decision_answered")).toHaveLength(1);
  });

  it("answers an item review and accepts task suggestions, waking the assignees", async () => {
    const f = await seed();
    const review = await f.file(f.creator, { kind: "request_item_verdicts", payload: { version: 1,
      prompt: "Review the artifacts.", items: [{ id: "api", label: "API" }, { id: "docs", label: "Docs" }] } });
    const reviewed = await f.as(f.decider).answer("interaction", review.card.id, { rationale: "Docs lack examples.",
      verdicts: [{ id: "api", verdict: "approve" }, { id: "docs", verdict: "reject", reason: "Missing examples" }] });
    expect(reviewed.status, JSON.stringify(reviewed.body)).toBe(200);
    const [resolvedReview] = await db.select().from(issueThreadInteractions).where(eq(issueThreadInteractions.id, review.card.id));
    expect(resolvedReview).toMatchObject({ status: "answered", resolvedByUserId: null });
    expect(f.wakeup).toHaveBeenCalledWith(f.creator.id, expect.objectContaining({ reason: "issue_commented",
      payload: expect.objectContaining({ interactionId: review.card.id, newlyResolvedItemIds: ["api", "docs"] }) }));

    const suggestion = await f.file(f.creator, { kind: "suggest_tasks", continuationPolicy: "wake_assignee", payload: { version: 1,
      tasks: [{ clientKey: "follow-up", title: "Write the migration guide", assigneeAgentId: f.other.id }] } });
    const accepted = await f.as(f.decider).answer("interaction", suggestion.card.id, { rationale: "Users need it.", decision: "accept" });
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    expect(accepted.body.outcome).toMatchObject({ interactionStatus: "accepted", createdIssueIds: [expect.any(String)] });
    const [created] = await db.select().from(issues).where(and(eq(issues.companyId, f.companyId), eq(issues.title, "Write the migration guide")));
    expect(created).toMatchObject({ assigneeAgentId: f.other.id });
    expect(f.wakeup).toHaveBeenCalledWith(f.other.id, expect.objectContaining({ reason: "issue_assigned" }));
    expect((await f.audit("issue.thread_interaction_accepted"))[0]).toMatchObject({ actorType: "system", actorId: "governance:decider" });
  });
  it("lets the decider approve and apply an agent's request to delete another agent for good", async () => {
    const f = await seed({}, { mode: "approval" });
    // Already terminated natively, so the decided deletion goes straight to the native purge.
    await db.update(agents).set({ status: "terminated", lifecycleState: "terminated" }).where(eq(agents.id, f.other.id));
    const app = express();
    app.use(express.json(), (req, _res, next) => {
      req.actor = { type: "agent", agentId: f.creator.id, runId: f.runs.get(f.creator.id), companyId: f.companyId, source: "agent_jwt" } as Request["actor"];
      next();
    });
    app.use(governanceRoutes(db, { heartbeat: { wakeup: f.wakeup } }), errorHandler);
    const [target] = await db.select().from(agents).where(eq(agents.id, f.other.id));
    const submitted = await request(app).post(`/companies/${f.companyId}/governance/agent-requests`).send({ action: "agent_delete",
      targetAgentId: f.other.id, expectedLifecycleVersion: target!.lifecycleVersion, reason: "Duplicate of Creator.", idempotencyKey: randomUUID() });
    expect(submitted.status, JSON.stringify(submitted.body)).toBe(200);
    expect(submitted.body).toMatchObject({ action: "agent_delete", state: "awaiting_approval" });
    const row = await rowOf(submitted.body.id);
    expect(row).toMatchObject({ itemType: "governance_request", state: "waiting", createdByAgentId: f.creator.id });
    await advanceOwnerDecisionItem(db, { heartbeat: { wakeup: f.wakeup } }, row!.id);
    const listed = await f.as(f.decider).list();
    expect(listed.body.items).toEqual([expect.objectContaining({ itemType: "governance_request", kind: "governance_requests", nativeKind: "agent_delete" })]);
    // The proposer never decides its own request.
    expect((await f.as(f.creator).answer("governance_request", submitted.body.id, { rationale: "Mine.", decision: "accept" })).status).toBe(403);
    const answered = await f.as(f.decider).answer("governance_request", submitted.body.id, { rationale: "It duplicates Creator and holds no work.", decision: "accept" });
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.outcome).toMatchObject({ action: "agent_delete", requestState: "succeeded", accountableUserId: f.owner,
      result: expect.objectContaining({ deletion: "completed" }) });
    expect(await db.select().from(agents).where(eq(agents.id, f.other.id))).toHaveLength(0);
    expect(await rowOf(submitted.body.id)).toMatchObject({ state: "answered" });
    expect(f.wakeup).toHaveBeenCalledWith(f.creator.id, expect.objectContaining({ reason: "governance_request_decided" }));
    expect((await f.audit("agent.deleted"))[0]).toMatchObject({ actorType: "user", actorId: f.owner });
  });
});
