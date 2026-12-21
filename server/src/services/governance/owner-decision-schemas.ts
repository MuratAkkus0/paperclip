// Request bodies of the owner-decision routes. Kept free of service imports so the
// OpenAPI document can use them without loading the owner-decision service, which
// would close an import cycle through heartbeat and the native runtime.
import { z } from "zod";
import { askUserQuestionsAnswerSchema, requestItemVerdictValueSchema, respondIssueThreadInteractionSchema } from "@paperclipai/shared";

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
