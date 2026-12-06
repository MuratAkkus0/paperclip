/**
 * lesson_promote (Phase 4 increment C): publish one verified lesson into the
 * shared governance lessons company skill as a new native skill version.
 *
 * - Approval-only: never auto-applicable (and not an auto-apply kind in the
 *   policy schema). The proposer is an agent run; the native Board approval
 *   and the apply are the company owner's. An owner who authored the lesson
 *   cannot apply its promotion (no proposer approves its own change).
 * - The target is fixed: the governance lessons skill. The kind names no
 *   other target, so it can never change governance policy, agent
 *   instructions, permissions or other skills.
 * - Binding: the approval binds the lesson id and revision (content is
 *   immutable; the revision moves on every state change). Apply re-runs the
 *   deterministic verification as the requesting agent, re-checks the
 *   lesson state and the observed-fact backing rule, and refuses when the
 *   skill was edited natively since governance last rendered it.
 * - Reversible: supersede the lesson, or restore the previous skill version
 *   natively (governance then reconciles: the lessons missing from the
 *   restored version are marked superseded with no replacement).
 */
import { and, eq, inArray } from "drizzle-orm";
import { governanceLessons, type Db } from "@paperclipai/db";
import { conflict, forbidden, notFound } from "../../errors.js";
import { persistActivity } from "../activity-log.js";
import type { AuthorizationActor } from "../authorization.js";
import { publishGovernanceLessonsSkill, reconcileGovernanceLessonsInTransaction, verifyLessonEvidence } from "./lessons.js";
import type { KindHandler, Transaction } from "./request-kinds.js";

function lessonRevision(row: { revision: number; state: string }) {
  return `lesson:${row.revision}:${row.state}`;
}

async function assertBacked(tx: Transaction, companyId: string, row: typeof governanceLessons.$inferSelect) {
  if (row.kind === "observed_fact") return;
  const backing = row.backingLessonIds.length ? await tx.select({ id: governanceLessons.id }).from(governanceLessons).where(and(
    eq(governanceLessons.companyId, companyId), inArray(governanceLessons.id, row.backingLessonIds),
    eq(governanceLessons.kind, "observed_fact"), inArray(governanceLessons.state, ["verified", "promoted"]),
  )) : [];
  if (!backing.length)
    throw conflict("A hypothesis or interpretation needs a verified observed-fact lesson behind it before it can be promoted.",
      { code: "governance_lesson_unbacked" });
}

export const lessonPromoteHandler: KindHandler<"lesson_promote"> = {
  action: "lesson_promote", targetType: "lesson", reversible: true,
  async resolveTarget(tx, { companyId, agentId, actor }, params) {
    const lessonId = params.lessonId as string;
    const [row] = await tx.select().from(governanceLessons)
      .where(and(eq(governanceLessons.companyId, companyId), eq(governanceLessons.id, lessonId)));
    if (!row) throw notFound("Lesson not found");
    // The requesting agent must itself pass the gates: it can read every evidence task, and an independent signal still exists.
    // Evidence readability is decided first: a lesson whose evidence the agent cannot read is reported as missing (404), like
    // other deny-by-default targets, before its revision, state or backing can be learned (from submit or from check).
    const { verification } = await verifyLessonEvidence(tx, companyId, row.evidence, { agentId, userId: null }, actor as AuthorizationActor);
    if (!verification.passed && verification.reasons.includes("evidence_unresolved")) throw notFound("Lesson not found");
    if (row.revision !== params.expectedRevision)
      throw conflict("The lesson changed. Read it again before proposing a promotion.", { currentRevision: row.revision });
    if (row.state !== "verified")
      throw conflict(`Only a verified lesson can be promoted (this one is ${row.state}).`, { code: "governance_lesson_state", state: row.state });
    await assertBacked(tx, companyId, row);
    if (!verification.passed)
      throw conflict("The lesson no longer passes verification.", { code: "governance_lesson_unverified", reasons: verification.reasons });
    return { type: "lesson", id: lessonId, issueId: null, projectId: null,
      params: { lessonId, expectedRevision: row.revision }, expectedRevision: lessonRevision(row), ownedByRequester: false };
  },
  async currentRevision(tx, companyId, targetId) {
    const [row] = await tx.select({ revision: governanceLessons.revision, state: governanceLessons.state }).from(governanceLessons)
      .where(and(eq(governanceLessons.companyId, companyId), eq(governanceLessons.id, targetId)));
    return row ? lessonRevision(row) : null;
  },
  approvalText: params => ({
    title: "Promote one verified lesson",
    summary: `Add verified lesson ${params.lessonId} at revision ${params.expectedRevision} to the company skill "governance-lessons" `
      + "as a new skill version. Every agent that uses that skill will receive the lesson text as reference data, including agents "
      + "that cannot read the evidence tasks. Superseding the lesson, or restoring the previous skill version natively, undoes it.",
  }),
  autoApplicable: () => true,
  async apply(tx, request, by, _policy, context) {
    if (by.type !== "user") throw forbidden("Lesson promotion requires an owner apply.");
    if (!context?.db) throw conflict("Lesson promotion needs a database connection for the skill package.");
    const row = (await tx.select().from(governanceLessons).where(and(eq(governanceLessons.companyId, request.companyId),
      eq(governanceLessons.id, request.targetId!))).for("update"))[0];
    if (!row) throw notFound("Lesson not found");
    if (lessonRevision(row) !== request.expectedRevision)
      throw conflict("The lesson changed since the request was approved.", { code: "governance_stale_revision" });
    // The second-person rule is for a person applying their own lesson. A pre-authorized apply has no applying person.
    if (!by.automatic && row.createdByUserId && row.createdByUserId === by.userId)
      throw forbidden("The owner who wrote this lesson cannot apply its promotion. Another owner must approve and apply it.",
        { code: "governance_lesson_self_approval" });
    // A native restore of an earlier skill version withdrew lessons: reconcile first so the drift check compares like with like.
    const { current, publications: reconciled } = await reconcileGovernanceLessonsInTransaction(tx, request.companyId);
    await assertBacked(tx, request.companyId, row);
    const now = new Date();
    const skill = await publishGovernanceLessonsSkill(tx, context.db, {
      companyId: request.companyId, userId: by.userId, actor: by.actor as AuthorizationActor, current,
      next: [...current, { ...row, state: "promoted", promotedAt: now, revision: row.revision + 1 }], label: `Governance: lesson ${row.id} promoted`,
    });
    const ref = { skillId: skill.skillId, skillKey: skill.skillKey, versionId: skill.versionId, revisionNumber: skill.revisionNumber,
      requestId: request.id };
    await tx.update(governanceLessons).set({ state: "promoted", promotedAt: now, promotedSkillRef: ref, revision: row.revision + 1,
      updatedAt: now }).where(eq(governanceLessons.id, row.id));
    const audit = await persistActivity(tx as unknown as Db, {
      companyId: request.companyId, actorType: "user", actorId: by.userId, action: "governance.lesson_promoted",
      entityType: "governance_lesson", entityId: row.id,
      details: { lessonId: row.id, governanceRequestId: request.id, ...ref, previousVersionId: skill.previousVersionId },
    });
    return {
      result: { lessonId: row.id, ...ref, previousVersionId: skill.previousVersionId },
      publications: [...reconciled, audit.publication],
    };
  },
};
