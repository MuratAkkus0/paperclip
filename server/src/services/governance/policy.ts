import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import { companies, companyMemberships, governancePolicyRevisions, type Db } from "@paperclipai/db";
import {
  DEFAULT_GOVERNANCE_POLICY,
  governancePolicySchema,
  type GovernancePolicy,
  type GovernancePolicyRevision,
} from "@paperclipai/shared";
import { conflict, forbidden, notFound, unprocessable } from "../../errors.js";
import { persistActivity, publishActivity } from "../activity-log.js";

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

export async function listGovernancePolicies(db: Db, companyId: string) {
  const rows = await db.select().from(governancePolicyRevisions)
    .where(eq(governancePolicyRevisions.companyId, companyId))
    .orderBy(desc(governancePolicyRevisions.revision)).limit(50);
  return rows.map(projectPolicy);
}

/** Called under the same company lock as policy writes and before a new Retry is committed. */
export async function assertProviderRecoveryEnabled(db: Pick<Db, "select">, companyId: string, observedAt: Date) {
  const current = await getGovernancePolicy(db, companyId);
  if (current.revision === 0) return;
  if (current.policy.emergencyStop)
    throw conflict("Automatic provider recovery was stopped by the company owner.", { code: "governance_recovery_stopped" });
  const [stop] = await db.select({ revision: governancePolicyRevisions.revision })
    .from(governancePolicyRevisions).where(and(eq(governancePolicyRevisions.companyId, companyId),
      sql`${governancePolicyRevisions.policy}->'emergencyStop' = 'true'::jsonb`))
    .orderBy(desc(governancePolicyRevisions.revision)).limit(1);
  if (!stop) return;
  const [resume] = await db.select({ authorizedAt: governancePolicyRevisions.authorizedAt })
    .from(governancePolicyRevisions).where(and(eq(governancePolicyRevisions.companyId, companyId),
      gt(governancePolicyRevisions.revision, stop.revision)))
    .orderBy(asc(governancePolicyRevisions.revision)).limit(1);
  if (!resume || observedAt < resume.authorizedAt)
    throw conflict("Automatic provider recovery was stopped by the company owner.", { code: "governance_recovery_stopped" });
}

export async function saveGovernancePolicy(db: Db, input: {
  companyId: string; userId: string; expectedRevision: number; policy: GovernancePolicy;
}) {
  const policy = governancePolicySchema.parse(input.policy);
  if (policy.mode === "approval" || policy.mode === "policy_autonomy")
    throw unprocessable("This installation currently supports Disabled and Observe.");

  const result = await db.transaction(async tx => {
    await assertGovernanceOwner(tx, input.companyId, input.userId, true);
    const [company] = await tx.select({ id: companies.id }).from(companies)
      .where(eq(companies.id, input.companyId)).for("no key update");
    if (!company) throw notFound("Company not found");
    const previous = await getGovernancePolicy(tx, input.companyId);
    if (previous.revision !== input.expectedRevision)
      throw conflict("Governance policy changed. Reload the latest revision and retry.");
    const [revision] = await tx.insert(governancePolicyRevisions).values({
      companyId: input.companyId,
      revision: previous.revision + 1,
      policy,
      authorizedBy: input.userId,
      authorizedAt: sql`clock_timestamp()`,
    }).returning();
    const audit = await persistActivity(tx as unknown as Db, {
      companyId: input.companyId, actorType: "user", actorId: input.userId,
      action: "governance.policy_revised", entityType: "company", entityId: input.companyId,
      details: { beforeRevision: previous.revision, afterRevision: revision.revision,
        mode: policy.mode, emergencyStop: policy.emergencyStop },
    });
    return { policy: projectPolicy(revision), publication: audit.publication };
  });
  publishActivity(result.publication);
  return result.policy;
}
