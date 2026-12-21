import { GOVERNANCE_OWNER_DECISION_KINDS } from "@paperclipai/shared";
import { z } from "zod";
import { governanceOwnerDecisionAnswerSchema, governanceOwnerDecisionEscalateSchema } from "../services/governance/owner-decision-schemas.js";

/**
 * OpenAPI catalog of the owner decision delegation routes (routes/governance.ts). Kept here so openapi.ts only calls
 * registerGovernanceOwnerDecisionPaths and applyGovernanceOwnerDecisionSecurity (upstream-patch-map: Owner decision delegation).
 */
const itemSchema = z.object({
  itemType: z.enum(["interaction", "decision"]),
  itemId: z.string().uuid(),
  kind: z.enum(GOVERNANCE_OWNER_DECISION_KINDS),
  nativeKind: z.string(),
  issueId: z.string().uuid().nullable(),
  issueIdentifier: z.string().nullable(),
  issueTitle: z.string().nullable(),
  createdByAgentId: z.string().uuid().nullable(),
  createdByAgentName: z.string().nullable(),
  title: z.string().nullable(),
  prompt: z.string().nullable(),
  details: z.unknown(),
  createdAt: z.string(),
  dueAt: z.string(),
  routedAt: z.string().nullable(),
  expiresAt: z.string().nullable(),
});
const recentSchema = z.object({
  id: z.string().uuid(), itemType: z.enum(["interaction", "decision"]), itemId: z.string().uuid(), issueId: z.string().uuid().nullable(),
  kind: z.enum(GOVERNANCE_OWNER_DECISION_KINDS).nullable(), title: z.string().nullable(), createdByAgentId: z.string().uuid().nullable(),
  state: z.enum(["answered", "escalated", "refused", "skipped"]), reason: z.string().nullable(), rationale: z.string().nullable(),
  deciderAgentId: z.string().uuid().nullable(), accountableUserId: z.string().nullable(), routedAt: z.string().nullable(),
  resolvedAt: z.string().nullable(), outcome: z.record(z.string(), z.unknown()).nullable(),
});
const listSchema = z.object({
  items: z.array(itemSchema),
  enabled: z.boolean().optional(), active: z.boolean().optional(), deciderAgentId: z.string().uuid().nullable().optional(),
  waitMinutes: z.number().int().optional(), waitHours: z.number().optional(),
  kinds: z.array(z.enum(GOVERNANCE_OWNER_DECISION_KINDS)).optional(),
  waiting: z.array(itemSchema).optional(), recent: z.array(recentSchema).optional(),
});
const answerResultSchema = z.object({
  state: z.enum(["answered", "escalated"]), replayed: z.boolean(), outcome: z.record(z.string(), z.unknown()),
});

type Registry = { registerPath(route: Record<string, unknown>): void };
type Responses = {
  ok(schema: z.ZodTypeAny): unknown; badRequest: unknown; unauthorized: unknown; forbidden: unknown; notFound: unknown; conflict: unknown;
};

export function registerGovernanceOwnerDecisionPaths(registry: Registry, governancePath: string, r: Responses,
  jsonBody: (schema: z.ZodTypeAny) => unknown) {
  const params = z.object({ companyId: z.string().uuid() });
  const itemParams = params.extend({ itemType: z.enum(["interaction", "decision"]), itemId: z.string().uuid() });
  const errors = { 400: r.badRequest, 401: r.unauthorized, 403: r.forbidden, 404: r.notFound, 409: r.conflict };
  registry.registerPath({ method: "get", path: `${governancePath}/owner-decisions`, tags: ["companies"],
    summary: "List the items waiting for the owner decision decider agent",
    description: "Agent run token of the configured decider (403 for any other agent or while delegation is not in force): items routed to it "
      + "that are still pending and were not created by it. Company owner session: the delegation settings plus items (routed), waiting "
      + "(still in the owner's wait) and recent outcomes (answered, escalated, refused, skipped).",
    request: { params }, responses: { 200: r.ok(listSchema), 403: r.forbidden } });
  registry.registerPath({ method: "post", path: `${governancePath}/owner-decisions/{itemType}/{itemId}/answer`, tags: ["companies"],
    summary: "Answer a routed owner decision as the decider agent, with a rationale",
    description: "Agent run token of the configured decider. The item must be routed to the decider, still pending and not created by it. "
      + "Interaction answers resolve the native card as system actor governance:decider (confirmations and task suggestions: decision "
      + "accept or reject; questions: answers; item verdicts: verdicts). Decision cards are decided as the owner who authorized the policy "
      + "revision (optionId, inputs); when that owner lacks the permission the card is handed back (409 governance_owner_decision_refused). "
      + "A replay of an answered item returns the recorded outcome.",
    request: { params: itemParams, body: jsonBody(governanceOwnerDecisionAnswerSchema) },
    responses: { 200: r.ok(answerResultSchema), ...errors } });
  registry.registerPath({ method: "post", path: `${governancePath}/owner-decisions/{itemType}/{itemId}/escalate`, tags: ["companies"],
    summary: "Hand a routed owner decision back to the owner",
    description: "Agent run token of the configured decider. Marks the item as handed back so it is never routed again; the native card stays "
      + "pending for the owner.",
    request: { params: itemParams, body: jsonBody(governanceOwnerDecisionEscalateSchema) },
    responses: { 200: r.ok(answerResultSchema), ...errors } });
}

/**
 * Security of the delegation routes: the list is read by the decider agent run or the company owner session; answer and
 * escalate by the decider agent run only. Overrides the board-only default of the governance path prefix.
 */
export function applyGovernanceOwnerDecisionSecurity(operation: Record<string, unknown>, method: string, path: string,
  governancePath: string, schemes: { board: Record<string, string[]>; agentRun: Record<string, string[]> }) {
  if (!path.startsWith(`${governancePath}/owner-decisions`)) return;
  if (method === "get") {
    operation.security = [schemes.agentRun, schemes.board];
    operation["x-paperclip-authorization"] = { actor: "board_or_agent", heartbeatBound: true, companyOwner: true };
  } else {
    operation.security = [schemes.agentRun];
    operation["x-paperclip-authorization"] = { actor: "agent", heartbeatBound: true };
  }
}
