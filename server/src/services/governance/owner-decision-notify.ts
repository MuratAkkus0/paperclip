/**
 * The seam half of owner decision delegation. Kept free of governance and native service imports on purpose:
 * issue-thread-interactions.ts and decisions.ts call it from inside their create transactions, and anything heavier
 * here would close an import cycle through them. Routing, answering and the worker live in owner-decisions.ts.
 */
import { desc, eq } from "drizzle-orm";
import {
  decisions, governanceOwnerDecisions, governancePolicyRevisions, issueThreadInteractions, type Db,
} from "@paperclipai/db";
import {
  DEFAULT_GOVERNANCE_POLICY, governanceOwnerDecisionSettings, governancePolicySchema, type GovernanceOwnerDecisionKind,
} from "@paperclipai/shared";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";

type InteractionRow = typeof issueThreadInteractions.$inferSelect;
type DecisionRow = typeof decisions.$inferSelect;
export type DelegableItem = { itemType: "interaction"; row: InteractionRow } | { itemType: "decision"; row: DecisionRow };

export const OWNER_DECISION_INTERACTION_KINDS: Record<string, GovernanceOwnerDecisionKind> = {
  ask_user_questions: "questions",
  request_confirmation: "confirmations",
  request_checkbox_confirmation: "confirmations",
  request_item_verdicts: "verdicts",
  suggest_tasks: "task_suggestions",
};

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * The delegable kind of an interaction, or null when a human must decide it: governed actions (tool action, secret
 * proposal), connection intents and the server-authored responsibility kinds (not in the kind map), cards addressed to
 * a user or an agent, quality reviews, native completion reviews, and cards no agent filed. The configured decider acts
 * on behalf of the owner via the system resolution path, so otherwise eligible human_only cards can be delegated.
 */
export function interactionDelegationKind(row: Pick<InteractionRow,
  "kind" | "payload" | "addresseeUserId" | "addresseeAgentId" | "createdByAgentId">) {
  const kind = OWNER_DECISION_INTERACTION_KINDS[row.kind];
  if (!kind || !row.createdByAgentId || row.addresseeUserId || row.addresseeAgentId) return null;
  const payload = record(row.payload);
  if (payload.toolAction !== undefined || payload.secretProposal !== undefined || payload.qualityReview) return null;
  const target = record(payload.target);
  if (target.type === "custom" && target.key === "native_completion_review") return null;
  if (Array.isArray(payload.items) && payload.items.some(item => record(item).qualityReview)) return null;
  return kind;
}

function describe(item: DelegableItem) {
  if (item.itemType === "decision") {
    return { kind: "decisions" as const, issueId: item.row.originIssueId, createdByAgentId: item.row.originAgentId };
  }
  const kind = interactionDelegationKind(item.row);
  return kind ? { kind, issueId: item.row.issueId, createdByAgentId: item.row.createdByAgentId } : null;
}

/** Current delegation settings and whether they are in force: governance on, no emergency stop, enabled with a decider. */
export async function delegationState(db: Pick<Db, "select">, companyId: string) {
  const [latest] = await db.select({ policy: governancePolicyRevisions.policy, authorizedBy: governancePolicyRevisions.authorizedBy })
    .from(governancePolicyRevisions).where(eq(governancePolicyRevisions.companyId, companyId))
    .orderBy(desc(governancePolicyRevisions.revision)).limit(1);
  // A stored policy that no longer parses means delegation is inactive; it must never abort a native create.
  const parsed = latest ? governancePolicySchema.safeParse(latest.policy) : null;
  const policy = parsed?.success ? parsed.data : { ...DEFAULT_GOVERNANCE_POLICY };
  const settings = governanceOwnerDecisionSettings(policy);
  return {
    settings, authorizedBy: latest?.authorizedBy ?? null,
    active: parsed?.success !== false && policy.mode !== "disabled" && !policy.emergencyStop && settings.enabled
      && settings.deciderAgentId !== null,
  };
}

/**
 * Seam called inside the transaction that creates an interaction or a decision card. A no-op unless delegation is in
 * force and the item is delegable; otherwise it files the item for the worker, due after the owner's wait.
 */
export async function notifyGovernanceOwnerDecision(tx: Db, item: DelegableItem) {
  const meta = describe(item);
  if (!meta) return;
  const state = await delegationState(tx, item.row.companyId);
  if (!state.active || !state.settings.kinds.includes(meta.kind)) return;
  const [filed] = await tx.insert(governanceOwnerDecisions).values({
    companyId: item.row.companyId, itemType: item.itemType, itemId: item.row.id, issueId: meta.issueId,
    createdByAgentId: meta.createdByAgentId, dueAt: new Date(Date.now() + state.settings.waitMinutes * 60_000),
  }).onConflictDoNothing().returning({ id: governanceOwnerDecisions.id });
  if (filed) await notifyDeliveryWork(tx, DELIVERY_QUEUES.governanceOwnerDecisions, JSON.stringify({ companyId: item.row.companyId, id: filed.id }));
}

/**
 * Seam called inside the transaction that files an agent's governance request for a decision (a native approval
 * card). A no-op unless delegation is in force and covers governance requests; otherwise the request is filed for
 * the worker like any other owner decision, and the decider accepts (approve and apply) or rejects it in the owner's name.
 */
export async function notifyGovernanceRequestOwnerDecision(tx: Db,
  input: { companyId: string; requestId: string; issueId: string | null; agentId: string }) {
  const state = await delegationState(tx, input.companyId);
  if (!state.active || !state.settings.kinds.includes("governance_requests")) return;
  const [filed] = await tx.insert(governanceOwnerDecisions).values({
    companyId: input.companyId, itemType: "governance_request", itemId: input.requestId, issueId: input.issueId,
    createdByAgentId: input.agentId, dueAt: new Date(Date.now() + state.settings.waitMinutes * 60_000),
  }).onConflictDoNothing().returning({ id: governanceOwnerDecisions.id });
  if (filed) await notifyDeliveryWork(tx, DELIVERY_QUEUES.governanceOwnerDecisions, JSON.stringify({ companyId: input.companyId, id: filed.id }));
}
