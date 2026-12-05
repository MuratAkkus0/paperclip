import { and, asc, desc, eq, gt, inArray, isNull, like, sql } from "drizzle-orm";
import { agents, agentWakeupRequests, companies, companyMemberships, companySkills, governanceNotifications, governancePolicyRevisions, type Db } from "@paperclipai/db";
import {
  DEFAULT_GOVERNANCE_POLICY,
  governancePolicySchema,
  type GovernancePolicy,
  type GovernancePolicyRevision,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../../errors.js";
import { notifyGovernanceObjectives } from "./objective-notifications.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { persistActivity, publishActivity } from "../activity-log.js";
import { invalidateStaleGovernanceRequests } from "./request-invalidation.js";

export async function assertGovernanceOwner(db: Pick<Db, "select">, companyId: string, userId: string, lock = false) {
  const membership = db.select({ id: companyMemberships.id }).from(companyMemberships).where(and(
    eq(companyMemberships.companyId, companyId),
    eq(companyMemberships.principalType, "user"),
    eq(companyMemberships.principalId, userId),
    eq(companyMemberships.membershipRole, "owner"),
    eq(companyMemberships.status, "active"),
  ));
  const [owner] = await (lock ? membership.for("share") : membership).limit(1);
  if (!owner) throw forbidden("Company owner access required");
}

function projectPolicy(row: typeof governancePolicyRevisions.$inferSelect | undefined): GovernancePolicyRevision {
  return row ? {
    revision: row.revision,
    policy: governancePolicySchema.parse(row.policy),
    authorizedBy: row.authorizedBy,
    authorizedAt: row.authorizedAt.toISOString(),
  } : {
    revision: 0,
    policy: { ...DEFAULT_GOVERNANCE_POLICY },
    authorizedBy: null,
    authorizedAt: null,
  };
}

export async function getGovernancePolicy(db: Pick<Db, "select">, companyId: string) {
  const [latest] = await db.select().from(governancePolicyRevisions)
    .where(eq(governancePolicyRevisions.companyId, companyId))
    .orderBy(desc(governancePolicyRevisions.revision)).limit(1);
  return projectPolicy(latest);
}

export async function listGovernancePolicies(db: Db, companyId: string, limit = 50) {
  const rows = await db.select().from(governancePolicyRevisions)
    .where(eq(governancePolicyRevisions.companyId, companyId))
    .orderBy(desc(governancePolicyRevisions.revision)).limit(limit);
  return rows.map(projectPolicy);
}

/** Called under the same company lock as policy writes and before a new Retry is committed. */
export async function assertProviderRecoveryEnabled(db: Pick<Db, "select">, companyId: string, observedAt: Date,
  resetAt?: Date, now = new Date()) {
  const current = await getGovernancePolicy(db, companyId);
  if (current.revision === 0) return;
  if (current.policy.emergencyStop)
    throw conflict("Automatic provider recovery was stopped by the company owner.", { code: "governance_recovery_stopped" });
  const [stop] = await db.select({ revision: governancePolicyRevisions.revision })
    .from(governancePolicyRevisions).where(and(eq(governancePolicyRevisions.companyId, companyId),
      sql`${governancePolicyRevisions.policy}->'emergencyStop' = 'true'::jsonb`))
    .orderBy(desc(governancePolicyRevisions.revision)).limit(1);
  const [resume] = stop ? await db.select({ authorizedAt: governancePolicyRevisions.authorizedAt })
    .from(governancePolicyRevisions).where(and(eq(governancePolicyRevisions.companyId, companyId),
      gt(governancePolicyRevisions.revision, stop.revision)))
    .orderBy(asc(governancePolicyRevisions.revision)).limit(1) : [];
  if (stop && (!resume || observedAt < resume.authorizedAt))
    throw conflict("Automatic provider recovery was stopped by the company owner.", { code: "governance_recovery_stopped" });
  const recovery = current.policy.mode === "policy_autonomy" ? current.policy.recovery : undefined;
  if (!recovery || !resetAt) return;
  const waitUntil = new Date(resetAt.getTime() + recovery.graceSeconds * 1000);
  if (now < waitUntil)
    throw conflict("The company recovery grace period has not ended.", { code: "governance_recovery_grace", waitUntil: waitUntil.toISOString() });
  const windowStart = new Date(now);
  windowStart.setUTCHours(0, 0, 0, 0);
  const receipts = await db.select({ requestedAt: agentWakeupRequests.requestedAt }).from(agentWakeupRequests).where(and(
    eq(agentWakeupRequests.companyId, companyId), gt(agentWakeupRequests.requestedAt, windowStart),
    like(agentWakeupRequests.idempotencyKey, "task-retry:provider-limit-reset:%"),
  )).orderBy(desc(agentWakeupRequests.requestedAt)).limit(recovery.dailyLimit);
  if (receipts.length >= recovery.dailyLimit)
    throw conflict("The company automatic recovery daily limit is reached.", { code: "governance_recovery_daily_limit" });
  if (recovery.minSpacingSeconds && receipts[0]) {
    const next = new Date(receipts[0].requestedAt.getTime() + recovery.minSpacingSeconds * 1000);
    if (now < next)
      throw conflict("Another company recovery recently started.", { code: "governance_recovery_grace", waitUntil: next.toISOString() });
  }

}

export type GovernancePolicyReferenceIssue = {
  code: "unknown_protected_agents" | "unknown_skill_keys"; path: string; message: string; details: Record<string, unknown>;
};

/**
 * Company references a save validates beyond the schema, in the order the save checks them. Shared by the save
 * (which refuses the first issue with 422) and the dry-run preview (which returns them all), so they cannot diverge.
 */
export async function governancePolicyReferenceIssues(db: Pick<Db, "select">, companyId: string, previous: GovernancePolicy,
  policy: GovernancePolicy): Promise<GovernancePolicyReferenceIssue[]> {
  const issues: GovernancePolicyReferenceIssue[] = [];
  // Newly added protected agents must be agents of this company. Ids already
  // in the previous revision are carried as-is: an agent deleted natively
  // later must never block a save such as Disabled or the emergency stop.
  const previouslyProtected = new Set(previous.protectedAgentIds ?? []);
  const added = (policy.protectedAgentIds ?? []).filter(id => !previouslyProtected.has(id));
  if (added.length) {
    const found = await db.select({ id: agents.id }).from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, added)));
    const known = new Set(found.map(row => row.id));
    const unknown = added.filter(id => !known.has(id));
    if (unknown.length) issues.push({ code: "unknown_protected_agents", path: "protectedAgentIds",
      message: "Protected agents must belong to this company.", details: { unknownAgentIds: unknown } });
  }
  // Newly added experiment skill keys must be company skills (kept keys are carried as-is, like protected agents).
  const previousSkills = new Set(previous.experiments?.allowedSkillKeys ?? []);
  const addedSkills = (policy.experiments?.allowedSkillKeys ?? []).filter(key => !previousSkills.has(key));
  if (addedSkills.length) {
    const found = await db.select({ key: companySkills.key }).from(companySkills)
      .where(and(eq(companySkills.companyId, companyId), inArray(companySkills.key, addedSkills)));
    const unknown = addedSkills.filter(key => !found.some(row => row.key === key));
    if (unknown.length) issues.push({ code: "unknown_skill_keys", path: "experiments.allowedSkillKeys",
      message: "Experiment skills must be company skills.", details: { unknownSkillKeys: unknown } });
  }
  return issues;
}

export async function saveGovernancePolicy(db: Db, input: {
  companyId: string; userId: string; expectedRevision: number; policy: GovernancePolicy;
}) {
  const policy = governancePolicySchema.parse(input.policy);

  const result = await db.transaction(async tx => {
    await assertGovernanceOwner(tx, input.companyId, input.userId, true);
    const [company] = await tx.select({ id: companies.id }).from(companies)
      .where(eq(companies.id, input.companyId)).for("no key update");
    if (!company) throw notFound("Company not found");
    const previous = await getGovernancePolicy(tx, input.companyId);
    if (previous.revision !== input.expectedRevision)
      throw conflict("Governance policy changed. Reload the latest revision and retry.");
    const [problem] = await governancePolicyReferenceIssues(tx, input.companyId, previous.policy, policy);
    if (problem) throw unprocessable(problem.message, problem.details);
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.providerLimitResume, JSON.stringify({ companyId: input.companyId }));
    if (previous.policy.mode !== policy.mode || previous.policy.emergencyStop !== policy.emergencyStop)
      await notifyGovernanceObjectives(tx, input.companyId);
    // Every save closes all open requests (below), including pending experiment decisions, and may change
    // the mode, the emergency stop or the pre-authorized kinds: the experiments queue re-files them now.
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.governanceExperiments, JSON.stringify({ companyId: input.companyId }));
    // A first save brings the company under the owner-notification evaluator; any save may change what is observed.
    await notifyDeliveryWork(tx, DELIVERY_QUEUES.governanceNotifications, JSON.stringify({ companyId: input.companyId }));
    const [revision] = await tx.insert(governancePolicyRevisions).values({
      companyId: input.companyId,
      revision: previous.revision + 1,
      policy,
      authorizedBy: input.userId,
      authorizedAt: sql`clock_timestamp()`,
    }).returning();
    // Every policy save closes all open governance requests (they are bound to
    // the policy revision) and withdraws their native approval cards.
    await invalidateStaleGovernanceRequests(tx, input.companyId, revision.revision);
    // The notification evaluator does not run while governance is disabled, so open owner notifications are
    // resolved now instead of staying open until the first evaluation after governance is enabled again.
    if (policy.mode === "disabled") {
      await tx.update(governanceNotifications).set({ resolvedAt: revision.authorizedAt }).where(and(
        eq(governanceNotifications.companyId, input.companyId), isNull(governanceNotifications.resolvedAt)));
    }
    const audit = await persistActivity(tx as unknown as Db, {
      companyId: input.companyId, actorType: "user", actorId: input.userId,
      action: "governance.policy_revised", entityType: "company", entityId: input.companyId,
      details: { beforeRevision: previous.revision, afterRevision: revision.revision,
        mode: policy.mode, emergencyStop: policy.emergencyStop, autoApplyKinds: policy.autoApply?.kinds ?? [],
        protectedAgentIds: policy.protectedAgentIds ?? [], experiments: policy.experiments ?? null, hire: policy.hire ?? null,
        evolution: policy.evolution ?? null },
    });
    return { policy: projectPolicy(revision), publication: audit.publication };
  });
  publishActivity(result.publication);
  // Governed hires still pending native approval belong to the closed policy revision: reject them natively
  // (lifecycle rejectHire) after the save commits. A failure is retried on the owner's next request review.
  // Loaded lazily: hire-kinds pulls in agent lifecycle and approvals, and a static import would close an
  // import cycle through task-retry -> policy -> hire-kinds -> recovery ownership modules.
  const { withdrawStaleGovernedHiresSafely } = await import("./hire-kinds.js");
  await withdrawStaleGovernedHiresSafely(db, input.companyId, input.userId);
  return result.policy;
}
