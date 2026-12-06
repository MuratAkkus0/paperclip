import { Router, type Request, type Response } from "express";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import {
  governanceLessonInputSchema, governanceLessonQuerySchema, governanceLessonRejectSchema, governanceLessonSupersedeSchema,
  governanceHistoryQuerySchema, governanceObjectiveInputSchema, governancePerformanceQuerySchema, governanceRequestInputSchema, governanceStarterRoutineInstallSchema,
  governanceStarterRoutineKeySchema, governanceSummaryQuerySchema, governancePolicyPreviewInputSchema, updateGovernancePolicySchema,
  GOVERNANCE_REQUEST_ACTIONS, governanceAgentMetricsQuerySchema,
} from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { badRequest, forbidden } from "../errors.js";
import { recordGovernanceDenial } from "../services/governance/denials.js";
import { validate } from "../middleware/validate.js";
import { assertGovernanceOwner, getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import { listGovernancePolicyRevisionHistory, previewGovernancePolicy } from "../services/governance/policy-preview.js";
import { cancelGovernanceRecovery, listGovernanceRecovery } from "../services/governance/recovery.js";
import { listGovernanceObjectives, saveGovernanceObjective } from "../services/governance/objectives.js";
import {
  applyGovernanceRequest, checkGovernanceRequest, checkUnsupportedGovernanceKind, listGovernanceRequests, submitGovernanceRequest,
} from "../services/governance/requests.js";
import {
  getGovernanceAgentMetrics, getGovernanceAgentPolicy, listGovernanceAgentCapabilities,
} from "../services/governance/caller-views.js";
import { withdrawStaleGovernedHiresSafely } from "../services/governance/hire-kinds.js";
import { listGovernanceCapabilities } from "../services/governance/capabilities.js";
import { getGovernancePerformance } from "../services/governance/performance.js";
import { listGovernanceRetirements } from "../services/governance/retirement-state.js";
import { listGovernanceExperiments, stopGovernanceExperiment } from "../services/governance/experiments.js";
import { ownerReinstateRetirement } from "../services/governance/retirement-kinds.js";
import {
  listGovernanceLessons, recordGovernanceLesson, rejectGovernanceLesson, supersedeGovernanceLesson, verifyGovernanceLesson,
} from "../services/governance/lessons.js";
import type { AuthorizationActor } from "../services/authorization.js";
import { getGovernanceOwnerSummary, resolveGovernanceSummaryRange } from "../services/governance/summary.js";
import { getGovernanceHealthMetrics } from "../services/governance/health.js";
import { getGovernanceHistory, pickGovernanceHistoryFilters, resolveGovernanceHistoryRange } from "../services/governance/history.js";
import { getGovernanceRecommendations } from "../services/governance/recommendations.js";
import { installGovernanceStarterRoutine, listGovernanceStarterRoutines } from "../services/governance/starter-routines.js";
import { heartbeatService } from "../services/heartbeat.js";
import { createDecisionWakeOriginAgent } from "../services/decision-wakeup.js";
import {
  governanceOwnerDecisionAnswerSchema, governanceOwnerDecisionEscalateSchema, ownerDecisionService, OWNER_DECISION_ITEM_TYPES,
  type OwnerDecisionItemType,
} from "../services/governance/owner-decisions.js";
import { questionResponseDeliveryService } from "../services/question-response-delivery.js";
import { deliverNativeQuestionResponse } from "../services/native-runtime/native-question-bridge.js";
import type { IssueAssignmentWakeupDeps } from "../services/issue-assignment-wakeup.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

export function governanceRoutes(db: Db, options: { heartbeat?: IssueAssignmentWakeupDeps } = {}) {
  const router = Router();
  // Wakes the new assignee after an approved task transfer is applied.
  let heartbeat = options.heartbeat;
  const assignmentWakeups = () => heartbeat ??= heartbeatService(db);

  function ownerContext(req: Request) {
    assertBoard(req);
    const id = z.uuid().safeParse(req.params.companyId);
    if (!id.success) throw badRequest("Invalid company ID");
    assertCompanyAccess(req, id.data);
    if ((req.actor.source !== "session" && req.actor.source !== "local_implicit") || !req.actor.userId)
      throw forbidden("Company owner session required");
    return { companyId: id.data, userId: req.actor.userId };
  }

  /**
   * Privileged governance write whose refusals (403/409/422) are audited as governance.request_denied once the
   * refused call rolled back. Only for a caller with access to the company (a cross-company attempt is refused
   * natively and writes nothing into the other company's log). Native routes such as approval decisions keep
   * their native behaviour.
   */
  function audited(attempt: string, handler: (req: Request, res: Response) => Promise<void>, targetParam?: [string, string]) {
    return async (req: Request, res: Response) => {
      try {
        await handler(req, res);
      } catch (error) {
        const company = z.uuid().safeParse(req.params.companyId);
        let hasAccess = company.success;
        if (company.success) {
          try { assertCompanyAccess(req, company.data); } catch { hasAccess = false; }
        }
        const targetId = targetParam ? z.uuid().safeParse(req.params[targetParam[1]]) : undefined;
        if (hasAccess && company.success) {
          await recordGovernanceDenial(db, {
            companyId: company.data, actor: req.actor, attempt, error,
            target: targetParam && targetId?.success ? { type: targetParam[0], id: targetId.data } : undefined,
          });
        }
        throw error;
      }
    };
  }

  router.get("/companies/:companyId/governance", async (req, res) => {
    const { companyId, userId } = ownerContext(req);
    await assertGovernanceOwner(db, companyId, userId);
    res.json(await getGovernancePolicy(db, companyId));
  });

  router.patch("/companies/:companyId/governance", validate(updateGovernancePolicySchema), audited("policy_update", async (req, res) => {
    const owner = ownerContext(req);
    res.json(await saveGovernancePolicy(db, { ...req.body, ...owner }));
  }));

  // Dry-run of a policy save: same owner check, no writes and no audit row (a refused preview changes nothing either).
  router.post("/companies/:companyId/governance/policy/preview", validate(governancePolicyPreviewInputSchema), async (req, res) => {
    const owner = ownerContext(req);
    res.json(await previewGovernancePolicy(db, { ...req.body, ...owner }));
  });

  router.get("/companies/:companyId/governance/revisions", async (req, res) => {
    const { companyId, userId } = ownerContext(req);
    await assertGovernanceOwner(db, companyId, userId);
    res.json(await listGovernancePolicyRevisionHistory(db, companyId));
  });

  async function agentContext(req: Request) {
    const company = z.uuid().safeParse(req.params.companyId);
    if (!company.success) throw badRequest("Invalid company ID");
    assertCompanyAccess(req, company.data);
    const actor = req.actor;
    if (actor.type !== "agent" || actor.source !== "agent_jwt" || !actor.agentId ||
        (actor.keyScope && actor.keyScope.kind !== "standard")) throw forbidden("Authenticated agent run required");
    const run = z.uuid().safeParse(actor.runId);
    if (!run.success) throw forbidden("Authenticated agent run required");
    const [active] = await db.select({ id: heartbeatRuns.id }).from(heartbeatRuns).where(and(
      eq(heartbeatRuns.companyId, company.data), eq(heartbeatRuns.agentId, actor.agentId),
      eq(heartbeatRuns.id, run.data), eq(heartbeatRuns.status, "running"),
    ));
    if (!active) throw forbidden("Authenticated agent run required");
    return { companyId: company.data, agentId: actor.agentId, runId: run.data };
  }

  router.get("/companies/:companyId/governance/agent-policy", async (req, res) => {
    const { companyId, agentId } = await agentContext(req);
    const { policy } = await getGovernancePolicy(db, companyId);
    if (policy.mode === "disabled") throw forbidden("Governance is disabled for this company");
    res.json(await getGovernanceAgentPolicy(db, companyId, agentId));
  });

  // Caller-scoped registry and metrics reads (spec 6: governance_list_capabilities, governance_get_metrics). Refused while disabled.
  router.get("/companies/:companyId/governance/agent-capabilities", async (req, res) => {
    const { companyId, agentId } = await agentContext(req);
    if ((await getGovernancePolicy(db, companyId)).policy.mode === "disabled") throw forbidden("Governance is disabled");
    res.json(await listGovernanceAgentCapabilities(db, companyId, agentId, req.actor as AuthorizationActor));
  });

  router.get("/companies/:companyId/governance/agent-metrics", async (req, res) => {
    const { companyId, agentId } = await agentContext(req);
    if ((await getGovernancePolicy(db, companyId)).policy.mode === "disabled") throw forbidden("Governance is disabled");
    const query = governanceAgentMetricsQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid metrics query");
    res.json(await getGovernanceAgentMetrics(db, companyId, agentId, req.actor as AuthorizationActor, query.data));
  });

  router.get("/companies/:companyId/governance/recovery", async (req, res) => {
    const { companyId, userId } = ownerContext(req);
    await assertGovernanceOwner(db, companyId, userId);
    const { policy } = await getGovernancePolicy(db, companyId);
    if (policy.mode === "disabled") throw forbidden("Enable governance to inspect provider recovery.");
    res.json(await listGovernanceRecovery(db, companyId, req.actor));
  });

  router.post("/companies/:companyId/governance/recovery/:actionId/cancel", audited("recovery_cancel", async (req, res) => {
    const owner = ownerContext(req);
    const actionId = z.uuid().safeParse(req.params.actionId);
    if (!actionId.success) throw badRequest("Invalid recovery incident ID");
    await cancelGovernanceRecovery(db, { ...owner, actionId: actionId.data }, req.actor);
    res.status(204).end();
  }, ["recovery_incident", "actionId"]));

  router.get("/companies/:companyId/governance/agent-recovery", async (req, res) => {
    const { companyId, agentId } = await agentContext(req);
    if ((await getGovernancePolicy(db, companyId)).policy.mode === "disabled") throw forbidden("Governance is disabled");
    res.json(await listGovernanceRecovery(db, companyId, req.actor, agentId));
  });

  router.get("/companies/:companyId/governance/agent-requests", async (req, res) => {
    const { companyId, agentId } = await agentContext(req);
    res.json(await listGovernanceRequests(db, companyId, req.actor, agentId));
  });

  router.post("/companies/:companyId/governance/agent-requests", validate(governanceRequestInputSchema), audited("request_submit", async (req, res) => {
    const agent = await agentContext(req);
    res.json(await submitGovernanceRequest(db, { ...req.body, ...agent }, req.actor, { heartbeat: assignmentWakeups() }));
  }));

  // Dry-run of the submit above (spec 6 governance_check_action): the same admission without writes, audit or publication.
  // An action that is not a governance kind is answered as `unsupported`; any other body that fails the schema is a 400.
  router.post("/companies/:companyId/governance/agent-requests/check", async (req, res, next) => {
    const body = req.body as Record<string, unknown> | undefined;
    const action = body && typeof body === "object" && !Array.isArray(body) ? body.action : undefined;
    if (typeof action !== "string" || (GOVERNANCE_REQUEST_ACTIONS as readonly string[]).includes(action)) return next();
    const { companyId } = await agentContext(req);
    res.json(await checkUnsupportedGovernanceKind(db, companyId));
  }, validate(governanceRequestInputSchema), async (req, res) => {
    const agent = await agentContext(req);
    res.json(await checkGovernanceRequest(db, { ...req.body, ...agent }, req.actor));
  });

  router.get("/companies/:companyId/governance/requests", async (req, res) => {
    const { companyId, userId } = ownerContext(req);
    await assertGovernanceOwner(db, companyId, userId);
    await withdrawStaleGovernedHiresSafely(db, companyId, userId);
    res.json(await listGovernanceRequests(db, companyId, req.actor));
  });

  router.post("/companies/:companyId/governance/requests/:requestId/apply", audited("request_apply", async (req, res) => {
    const owner = ownerContext(req);
    const id = z.uuid().safeParse(req.params.requestId);
    if (!id.success) throw badRequest("Invalid governance request ID");
    res.json(await applyGovernanceRequest(db, { ...owner, requestId: id.data }, req.actor, { heartbeat: assignmentWakeups() }));
  }, ["governance_request", "requestId"]));

  router.get("/companies/:companyId/governance/objectives", async (req, res) => {
    const { companyId, userId } = ownerContext(req);
    await assertGovernanceOwner(db, companyId, userId);
    res.json(await listGovernanceObjectives(db, companyId));
  });

  router.patch("/companies/:companyId/governance/objectives/:goalId", validate(governanceObjectiveInputSchema), audited("objective_update", async (req, res) => {
    const owner = ownerContext(req);
    const goalId = z.uuid().safeParse(req.params.goalId);
    if (!goalId.success) throw badRequest("Invalid objective goal ID");
    res.json(await saveGovernanceObjective(db, { ...req.body, ...owner, goalId: goalId.data }));
  }, ["goal", "goalId"]));

  /** Owner read that is refused while governance is disabled, like provider recovery. */
  async function enabledOwnerRead(req: Request, message: string) {
    const owner = ownerContext(req);
    await assertGovernanceOwner(db, owner.companyId, owner.userId);
    if ((await getGovernancePolicy(db, owner.companyId)).policy.mode === "disabled") throw forbidden(message);
    return owner;
  }

  router.get("/companies/:companyId/governance/capabilities", async (req, res) => {
    const { companyId } = await enabledOwnerRead(req, "Enable governance to inspect agent capabilities.");
    res.json(await listGovernanceCapabilities(db, companyId, req.actor));
  });

  router.get("/companies/:companyId/governance/performance", async (req, res) => {
    const query = governancePerformanceQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid performance query");
    const { companyId } = await enabledOwnerRead(req, "Enable governance to inspect agent performance.");
    res.json(await getGovernancePerformance(db, companyId, req.actor, query.data));
  });

  router.get("/companies/:companyId/governance/retirements", async (req, res) => {
    const { companyId } = await enabledOwnerRead(req, "Enable governance to inspect agent retirements.");
    res.json(await listGovernanceRetirements(db, companyId));
  });

  // Owner-only direct reinstatement: closes an open soft retirement as the
  // authenticated owner. Allowed in every mode so a retirement is always reversible.
  router.post("/companies/:companyId/governance/retirements/:retirementId/reinstate", audited("retirement_reinstate", async (req, res) => {
    const owner = ownerContext(req);
    const id = z.uuid().safeParse(req.params.retirementId);
    if (!id.success) throw badRequest("Invalid retirement ID");
    res.json(await ownerReinstateRetirement(db, { ...owner, retirementId: id.data, actor: req.actor }));
  }, ["governance_retirement", "retirementId"]));

  router.get("/companies/:companyId/governance/experiments", async (req, res) => {
    const { companyId } = await enabledOwnerRead(req, "Enable governance to inspect experiments.");
    res.json(await listGovernanceExperiments(db, companyId));
  });

  // Owner-only stop: records state stopped and files a system rollback request for a live candidate.
  router.post("/companies/:companyId/governance/experiments/:experimentId/stop", audited("experiment_stop", async (req, res) => {
    const owner = ownerContext(req);
    const id = z.uuid().safeParse(req.params.experimentId);
    if (!id.success) throw badRequest("Invalid experiment ID");
    res.json(await stopGovernanceExperiment(db, { ...owner, experimentId: id.data }));
  }, ["governance_experiment", "experimentId"]));

  // Verified shared lessons (Phase 4C). Owner routes; agents use agent-lessons below.
  router.get("/companies/:companyId/governance/lessons", async (req, res) => {
    const query = governanceLessonQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid lesson query");
    const { companyId } = await enabledOwnerRead(req, "Enable governance to inspect lessons.");
    res.json(await listGovernanceLessons(db, companyId, req.actor as AuthorizationActor, query.data, { ownerView: true }));
  });

  router.post("/companies/:companyId/governance/lessons", validate(governanceLessonInputSchema), audited("lesson_record", async (req, res) => {
    const { companyId, userId } = ownerContext(req);
    res.status(201).json(await recordGovernanceLesson(db, companyId, req.body,
      { type: "user", userId, actor: req.actor as AuthorizationActor }));
  }));

  function lessonId(req: Request) {
    const id = z.uuid().safeParse(req.params.lessonId);
    if (!id.success) throw badRequest("Invalid lesson ID");
    return id.data;
  }

  router.post("/companies/:companyId/governance/lessons/:lessonId/verify", audited("lesson_verify", async (req, res) => {
    const owner = ownerContext(req);
    res.json(await verifyGovernanceLesson(db, { ...owner, lessonId: lessonId(req) }));
  }, ["governance_lesson", "lessonId"]));

  router.post("/companies/:companyId/governance/lessons/:lessonId/reject", validate(governanceLessonRejectSchema), audited("lesson_reject", async (req, res) => {
    const owner = ownerContext(req);
    res.json(await rejectGovernanceLesson(db, { ...owner, lessonId: lessonId(req), reason: req.body.reason }));
  }, ["governance_lesson", "lessonId"]));

  router.post("/companies/:companyId/governance/lessons/:lessonId/supersede", validate(governanceLessonSupersedeSchema), audited("lesson_supersede", async (req, res) => {
    const owner = ownerContext(req);
    res.status(201).json(await supersedeGovernanceLesson(db, { ...owner, actor: req.actor as AuthorizationActor,
      lessonId: lessonId(req), body: req.body }));
  }, ["governance_lesson", "lessonId"]));

  router.get("/companies/:companyId/governance/agent-lessons", async (req, res) => {
    const query = governanceLessonQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid lesson query");
    const { companyId } = await agentContext(req);
    if ((await getGovernancePolicy(db, companyId)).policy.mode === "disabled") throw forbidden("Governance is disabled");
    res.json(await listGovernanceLessons(db, companyId, req.actor as AuthorizationActor, query.data));
  });

  router.post("/companies/:companyId/governance/agent-lessons", validate(governanceLessonInputSchema), audited("lesson_record", async (req, res) => {
    const { companyId, agentId, runId } = await agentContext(req);
    res.status(201).json(await recordGovernanceLesson(db, companyId, req.body,
      { type: "agent", agentId, runId, actor: req.actor as AuthorizationActor }));
  }));

  router.get("/companies/:companyId/governance/summary", async (req, res) => {
    const query = governanceSummaryQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid summary period");
    const { companyId } = await enabledOwnerRead(req, "Enable governance to read the owner summary.");
    res.json(await getGovernanceOwnerSummary(db, companyId, req.actor, resolveGovernanceSummaryRange(query.data)));
  });

  // Observability (spec 13): deterministic health metrics from persisted rows. Owner-only, read-only, refused while disabled.
  router.get("/companies/:companyId/governance/health", async (req, res) => {
    // Owner check first, so a non-owner never learns anything from input validation.
    const { companyId } = await enabledOwnerRead(req, "Enable governance to read governance health metrics.");
    const query = governanceSummaryQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid health period");
    const { policy } = await getGovernancePolicy(db, companyId);
    res.json(await getGovernanceHealthMetrics(db, companyId, req.actor as AuthorizationActor, policy,
      resolveGovernanceSummaryRange(query.data)));
  });

  // Phase 5C: read-only organizational history with before/after measurement, and evolution recommendations.
  router.get("/companies/:companyId/governance/history", async (req, res) => {
    // Owner check first, so a non-owner never learns anything from input validation.
    const { companyId } = await enabledOwnerRead(req, "Enable governance to read organizational history.");
    const query = governanceHistoryQuerySchema.safeParse(req.query);
    if (!query.success) throw badRequest("Invalid history query");
    const range = resolveGovernanceHistoryRange(query.data);
    const { policy } = await getGovernancePolicy(db, companyId);
    res.json(await getGovernanceHistory(db, companyId, req.actor as AuthorizationActor, policy,
      { ...range, cursor: query.data.cursor, limit: query.data.limit, filters: pickGovernanceHistoryFilters(query.data) }));
  });

  router.get("/companies/:companyId/governance/recommendations", async (req, res) => {
    const { companyId } = await enabledOwnerRead(req, "Enable governance to read evolution recommendations.");
    const { policy } = await getGovernancePolicy(db, companyId);
    res.json(await getGovernanceRecommendations(db, companyId, req.actor as AuthorizationActor, policy));
  });

  router.get("/companies/:companyId/governance/starter-routines", async (req, res) => {
    const { companyId, userId } = ownerContext(req);
    await assertGovernanceOwner(db, companyId, userId);
    res.json(await listGovernanceStarterRoutines(db, companyId, userId));
  });

  router.post("/companies/:companyId/governance/starter-routines/:templateKey",
    validate(governanceStarterRoutineInstallSchema), audited("starter_routine_install", async (req, res) => {
      const { companyId, userId } = ownerContext(req);
      const key = governanceStarterRoutineKeySchema.safeParse(req.params.templateKey);
      if (!key.success) throw badRequest("Unknown starter routine template");
      await assertGovernanceOwner(db, companyId, userId);
      res.status(201).json(await installGovernanceStarterRoutine(db, { ...req.body, companyId, userId, key: key.data }));
    }));

  /**
   * Owner decision delegation. Built on first use: it pulls in the interaction and decision services and the native
   * continuation wake of routes/issues.ts, none of which the rest of this router needs.
   */
  let ownerDecisionsPending: Promise<ReturnType<typeof ownerDecisionService>> | undefined;
  const ownerDecisions = () => ownerDecisionsPending ??= (async () => {
    // The application passes the real heartbeat service; the delivery and continuation helpers use only its wakeup and cancelRun.
    const runtime = assignmentWakeups() as ReturnType<typeof heartbeatService>;
    const { queueResolvedInteractionContinuationWakeup } = await import("./issues.js");
    const deliveries = questionResponseDeliveryService(db, {
      heartbeat: runtime, resolveNativeQuestion: interaction => deliverNativeQuestionResponse(db, interaction),
    });
    return ownerDecisionService(db, {
      heartbeat: runtime,
      resolvedInteractionWakeup: input => queueResolvedInteractionContinuationWakeup({ db, heartbeat: runtime, ...input }),
      decisionOptions: { wakeOriginAgent: createDecisionWakeOriginAgent(runtime.wakeup) },
      deliverQuestionResponse: id => deliveries.deliver(id),
    });
  })();

  function ownerDecisionItem(req: Request) {
    const itemType = z.enum(OWNER_DECISION_ITEM_TYPES).safeParse(req.params.itemType);
    const itemId = z.uuid().safeParse(req.params.itemId);
    if (!itemType.success || !itemId.success) throw badRequest("Invalid owner decision item");
    return { itemType: itemType.data as OwnerDecisionItemType, itemId: itemId.data };
  }

  // Items waiting for the decider agent; the owner reads the same list with its settings, the items still in the owner's wait
  // and the recent outcomes.
  router.get("/companies/:companyId/governance/owner-decisions", async (req, res) => {
    if (req.actor.type === "agent") {
      res.json(await (await ownerDecisions()).listForDecider(await agentContext(req)));
      return;
    }
    const { companyId, userId } = ownerContext(req);
    await assertGovernanceOwner(db, companyId, userId);
    res.json(await (await ownerDecisions()).listForOwner(companyId));
  });

  router.post("/companies/:companyId/governance/owner-decisions/:itemType/:itemId/answer", validate(governanceOwnerDecisionAnswerSchema),
    audited("owner_decision_answer", async (req, res) => {
      const caller = await agentContext(req);
      const { itemType, itemId } = ownerDecisionItem(req);
      res.json(await (await ownerDecisions()).answer(caller, itemType, itemId, req.body));
    }, ["owner_decision_item", "itemId"]));

  router.post("/companies/:companyId/governance/owner-decisions/:itemType/:itemId/escalate", validate(governanceOwnerDecisionEscalateSchema),
    audited("owner_decision_escalate", async (req, res) => {
      const caller = await agentContext(req);
      const { itemType, itemId } = ownerDecisionItem(req);
      res.json(await (await ownerDecisions()).escalate(caller, itemType, itemId, req.body.reason));
    }, ["owner_decision_item", "itemId"]));

  return router;
}
