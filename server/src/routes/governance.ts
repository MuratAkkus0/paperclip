import { Router, type Request } from "express";
import { heartbeatRuns, type Db } from "@paperclipai/db";
import { updateGovernancePolicySchema } from "@paperclipai/shared";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { badRequest, forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { assertGovernanceOwner, getGovernancePolicy, listGovernancePolicies, saveGovernancePolicy } from "../services/governance/policy.js";
import { cancelGovernanceRecovery, listGovernanceRecovery } from "../services/governance/recovery.js";
import { assertBoard, assertCompanyAccess } from "./authz.js";

export function governanceRoutes(db: Db) {
  const router = Router();

  function ownerContext(req: Request) {
    assertBoard(req);
    const id = z.uuid().safeParse(req.params.companyId);
    if (!id.success) throw badRequest("Invalid company ID");
    assertCompanyAccess(req, id.data);
    if ((req.actor.source !== "session" && req.actor.source !== "local_implicit") || !req.actor.userId)
      throw forbidden("Company owner session required");
    return { companyId: id.data, userId: req.actor.userId };
  }

  router.get("/companies/:companyId/governance", async (req, res) => {
    const { companyId, userId } = ownerContext(req);
    await assertGovernanceOwner(db, companyId, userId);
    res.json(await getGovernancePolicy(db, companyId));
  });

  router.patch("/companies/:companyId/governance", validate(updateGovernancePolicySchema), async (req, res) => {
    const owner = ownerContext(req);
    res.json(await saveGovernancePolicy(db, { ...req.body, ...owner }));
  });

  router.get("/companies/:companyId/governance/revisions", async (req, res) => {
    const { companyId, userId } = ownerContext(req);
    await assertGovernanceOwner(db, companyId, userId);
    res.json(await listGovernancePolicies(db, companyId));
  });

  router.get("/companies/:companyId/governance/agent-policy", async (req, res) => {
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
    const { policy, revision } = await getGovernancePolicy(db, company.data);
    if (policy.mode === "disabled") throw forbidden("Governance is disabled for this company");
    res.json({ revision, mode: policy.mode, emergencyStop: policy.emergencyStop });
  });

  router.get("/companies/:companyId/governance/recovery", async (req, res) => {
    const { companyId, userId } = ownerContext(req);
    await assertGovernanceOwner(db, companyId, userId);
    const { policy } = await getGovernancePolicy(db, companyId);
    if (policy.mode === "disabled") throw forbidden("Enable Observe to inspect provider recovery.");
    res.json(await listGovernanceRecovery(db, companyId, req.actor));
  });

  router.post("/companies/:companyId/governance/recovery/:actionId/cancel", async (req, res) => {
    const owner = ownerContext(req);
    const actionId = z.uuid().safeParse(req.params.actionId);
    if (!actionId.success) throw badRequest("Invalid recovery incident ID");
    await cancelGovernanceRecovery(db, { ...owner, actionId: actionId.data }, req.actor);
    res.status(204).end();
  });

  return router;
}
