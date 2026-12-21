import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import express, { type Request } from "express";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import {
  activityLog, agents, approvals, companies, companyMemberships, companySkills, companySkillVersions, createDb, governanceLessons,
  governanceRequests, heartbeatRuns, issueComments, issueExecutionDecisions, issues,
} from "@paperclipai/db";
import { governanceLessonSchema, governanceRequestSchema, type GovernanceLesson, type GovernancePolicy } from "@paperclipai/shared";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { errorHandler } from "../middleware/error-handler.js";
import { approvalRoutes } from "../routes/approvals.js";
import { governanceRoutes } from "../routes/governance.js";
import { getGovernancePolicy, saveGovernancePolicy } from "../services/governance/policy.js";
import {
  lessonConfidence, lessonProposerActor, redactLessonText, renderGovernanceLessonsSkill, verifyLessonEvidence,
} from "../services/governance/lessons.js";
import { companySkillService } from "../services/company-skills.js";
import * as storageModule from "../storage/index.js";
import { createStorageService } from "../storage/service.js";
import { createLocalDiskStorageProvider } from "../storage/local-disk-provider.js";
import { removeRuntimeAssetTree } from "../services/native-runtime/runtime-asset-retention.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const SECRET = "sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCD";
const PEM = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASC\n-----END PRIVATE KEY-----";

describe("governance phase 4C: verified shared lessons", () => {
  let database: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  let root: string;
  const previous = { home: process.env.PAPERCLIP_HOME, instance: process.env.PAPERCLIP_INSTANCE_ID,
    storage: process.env.PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED };

  beforeAll(async () => {
    database = await startEmbeddedPostgresTestDatabase("paperclip-governance-phase4c-");
    db = createDb(database.connectionString);
    root = await fs.mkdtemp(path.join(os.tmpdir(), "governance-phase4c-"));
    process.env.PAPERCLIP_HOME = path.join(root, "home");
    process.env.PAPERCLIP_INSTANCE_ID = "default";
    process.env.PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED = "true";
    // Native skill packages go to a disposable local-disk store.
    vi.spyOn(storageModule, "getStorageService").mockReturnValue(
      createStorageService(createLocalDiskStorageProvider(path.join(root, "objects"))));
  }, 60_000);

  afterAll(async () => {
    vi.restoreAllMocks();
    for (const [key, value] of [["PAPERCLIP_HOME", previous.home], ["PAPERCLIP_INSTANCE_ID", previous.instance],
      ["PAPERCLIP_SKILL_PACKAGE_STORAGE_ENABLED", previous.storage]] as const) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await db?.$client.end({ timeout: 1 });
    await database?.cleanup();
    if (root) await removeRuntimeAssetTree(root);
  });

  async function seed() {
    const companyId = randomUUID();
    const owner = `owner-${companyId.slice(0, 8)}`;
    const owner2 = `owner2-${companyId.slice(0, 8)}`;
    await db.insert(companies).values({ id: companyId, name: "Phase 4C fixture", issuePrefix: `L${companyId.slice(0, 7).toUpperCase()}` });
    await db.insert(companyMemberships).values([
      { companyId, principalType: "user", principalId: owner, membershipRole: "owner" },
      { companyId, principalType: "user", principalId: owner2, membershipRole: "owner" },
    ]);
    const off = { heartbeat: { enabled: false, intervalSec: 0 } };
    const [author, peer] = await db.insert(agents).values([
      { companyId, name: "Author", status: "idle", adapterType: "process", runtimeConfig: off },
      { companyId, name: "Peer", status: "idle", adapterType: "process", runtimeConfig: off },
    ]).returning();
    const issue = async (values: Partial<typeof issues.$inferInsert>) =>
      (await db.insert(issues).values({ companyId, title: "Work", status: "done", ...values }).returning())[0]!;
    // Two tasks of the author (one requested by the owner), one task of the peer.
    const ownTask1 = await issue({ assigneeAgentId: author!.id, createdByUserId: owner });
    const ownTask2 = await issue({ assigneeAgentId: author!.id, createdByAgentId: author!.id });
    const peerTask = await issue({ assigneeAgentId: peer!.id, createdByUserId: owner });
    // A personal dashboard conversation of another user: nobody here can read it.
    const hiddenTask = await issue({ originKind: "responsibility_dashboard", originId: "someone-else" });
    const [peerRun] = await db.insert(heartbeatRuns).values({ companyId, agentId: peer!.id, issueId: peerTask.id, status: "succeeded" }).returning();
    const runFor = async (agentId: string) =>
      (await db.insert(heartbeatRuns).values({ companyId, agentId, status: "running" }).returning())[0]!;
    const [authorRun, peerLiveRun] = [await runFor(author!.id), await runFor(peer!.id)];
    const api = (actor: Request["actor"]) => {
      const app = express();
      app.use(express.json(), (req, _res, next) => { req.actor = actor; next(); });
      app.use(governanceRoutes(db), approvalRoutes(db), errorHandler);
      return request(app);
    };
    const agentActor = (agentId: string, runId: string) =>
      ({ type: "agent", agentId, runId, companyId, source: "agent_jwt" } as Request["actor"]);
    return {
      companyId, owner, owner2, author: author!, peer: peer!, ownTask1, ownTask2, peerTask, hiddenTask, peerRun: peerRun!, api,
      base: `/companies/${companyId}/governance`,
      ownerApi: api({ type: "board", userId: owner, source: "local_implicit" } as Request["actor"]),
      owner2Api: api({ type: "board", userId: owner2, source: "local_implicit" } as Request["actor"]),
      authorApi: api(agentActor(author!.id, authorRun.id)),
      peerApi: api(agentActor(peer!.id, peerLiveRun.id)),
    };
  }
  type Fixture = Awaited<ReturnType<typeof seed>>;
  type Api = Fixture["ownerApi"];

  const setPolicy = async (f: Fixture, policy: Partial<GovernancePolicy> = {}) => {
    const { revision } = await getGovernancePolicy(db, f.companyId);
    return saveGovernancePolicy(db, { companyId: f.companyId, userId: f.owner, expectedRevision: revision,
      policy: { schemaVersion: 1, mode: "approval", emergencyStop: false, ...policy } as GovernancePolicy });
  };

  async function expectStatus(pending: request.Test, status: number) {
    const response = await pending;
    expect(response.status, JSON.stringify(response.body)).toBe(status);
    return response.body;
  }

  function lessonInput(evidence: Array<{ type: string; id: string }>, overrides: Record<string, unknown> = {}) {
    return {
      title: "Run migrations before the integration suite", kind: "observed_fact",
      statement: "Integration suites failed until the database migrations were applied first.",
      applicability: { text: "Tasks that run server integration tests." }, evidence, idempotencyKey: randomUUID(), ...overrides,
    };
  }

  const record = async (api: Api, f: Fixture, body: Record<string, unknown>, owner = false) =>
    governanceLessonSchema.parse(await expectStatus(api.post(`${f.base}/${owner ? "lessons" : "agent-lessons"}`).send(body), 201));

  async function lessonRow(id: string) {
    return (await db.select().from(governanceLessons).where(eq(governanceLessons.id, id)))[0]!;
  }

  async function skillRow(f: Fixture) {
    return (await db.select().from(companySkills).where(and(eq(companySkills.companyId, f.companyId),
      eq(companySkills.key, `company/${f.companyId}/governance-lessons`))))[0];
  }

  async function promote(api: Api, f: Fixture, lesson: { id: string; revision: number }, status = 200) {
    return expectStatus(api.post(`${f.base}/agent-requests`).send({ action: "lesson_promote", lessonId: lesson.id,
      expectedRevision: lesson.revision, idempotencyKey: randomUUID() }), status);
  }

  it("verifies evidence deterministically, refuses foreign or unreadable evidence and redacts secrets", async () => {
    const f = await seed();
    await setPolicy(f);

    // One task only: recorded as a candidate, and verification is refused.
    const single = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }]));
    expect(single).toMatchObject({ state: "candidate", confidence: null, createdByAgentId: f.author.id });
    expect(single.verification).toMatchObject({ passed: false, distinctIssues: 1 });
    expect(single.verification!.reasons).toContain("too_few_issues");
    const refused = await expectStatus(f.ownerApi.post(`${f.base}/lessons/${single.id}/verify`), 422);
    expect(refused.details).toMatchObject({ code: "governance_lesson_unverified" });
    expect((await lessonRow(single.id)).state).toBe("candidate");

    // Two tasks, both the author's own work: no independent signal yet.
    const own = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }, { type: "issue", id: f.ownTask2.id }]));
    expect(own).toMatchObject({ state: "candidate" });
    expect(own.verification!.reasons).toEqual(["no_independent_signal"]);
    // A direct board comment on an evidence task is an independent signal; re-verification passes.
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.ownTask2.id, authorUserId: f.owner, body: "Confirmed." });
    const verified = governanceLessonSchema.parse(await expectStatus(f.ownerApi.post(`${f.base}/lessons/${own.id}/verify`), 200));
    expect(verified).toMatchObject({ state: "verified", revision: own.revision + 1 });
    expect(verified.verification!.signals).toEqual([{ type: "board_comment", issueId: f.ownTask2.id, ref: null }]);

    // Two tasks plus another agent's run: verified at intake, with a server-computed confidence.
    const withRun = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }, { type: "run", id: f.peerRun.id }]));
    expect(withRun).toMatchObject({ state: "verified", evidence: [
      { type: "issue", id: f.ownTask1.id, issueId: f.ownTask1.id }, { type: "run", id: f.peerRun.id, issueId: f.peerTask.id }] });
    // 0.4 x 2/5 + 0.3 x 1/3 + 0 verified outcomes + 0.1 observed fact.
    expect(withRun.confidence).toBe(0.36);
    expect(withRun.confidenceBasis).toMatchObject({ sampleSize: 2, distinctIssues: 2, independentSignals: 1, verifiedOutcomes: 0 });
    expect(withRun.confidenceBasis!.uncertainty).toContain("Small sample");
    // An approved execution decision by someone else is a verified outcome and raises the score.
    await db.insert(issueExecutionDecisions).values({ companyId: f.companyId, issueId: f.ownTask1.id, stageId: randomUUID(),
      stageType: "review", actorUserId: f.owner, outcome: "approved", body: "Looks right." });
    const outcome = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }, { type: "run", id: f.peerRun.id }]));
    expect(outcome.confidenceBasis).toMatchObject({ verifiedOutcomes: 1, independentSignals: 2 });
    expect(outcome.confidence).toBe(0.56);

    // Foreign, unknown and unreadable evidence is refused at intake without saying which case applies.
    const other = await seed();
    for (const bad of [{ type: "issue", id: other.ownTask1.id }, { type: "run", id: randomUUID() }, { type: "issue", id: f.hiddenTask.id },
      { type: "document", id: randomUUID() }]) {
      const body = await expectStatus(f.authorApi.post(`${f.base}/agent-lessons`)
        .send(lessonInput([{ type: "issue", id: f.ownTask1.id }, bad])), 422);
      expect(body.details).toMatchObject({ code: "governance_lesson_evidence_unresolved", positions: [1] });
    }
    // Confidence, state and authorship are server-side: unknown keys are refused.
    await expectStatus(f.authorApi.post(`${f.base}/agent-lessons`).send({ ...lessonInput([{ type: "issue", id: f.ownTask1.id }]),
      confidence: 1 }), 400);

    // Secrets are redacted before storage and never reach the audit log.
    const secret = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }, { type: "run", id: f.peerRun.id }], {
      title: `Use ${SECRET} for the API`, statement: `The key ${SECRET} works.\n${PEM}\nOPENAI_API_KEY=sk-proj-1234567890abcdefghijkl`,
    }));
    const stored = JSON.stringify(await lessonRow(secret.id));
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain("MIIEvQIBADANBgkqhkiG9w0BAQEFAASC");
    expect(stored).not.toContain("sk-proj-1234567890");
    expect(secret.statement).toContain("***REDACTED***");
    const audit = await db.select().from(activityLog).where(eq(activityLog.companyId, f.companyId));
    expect(audit.some(row => row.action === "governance.lesson_recorded")).toBe(true);
    expect(JSON.stringify(audit)).not.toContain(SECRET);

    // Idempotent intake: the same key and content return the same lesson; other content is a conflict.
    const key = randomUUID();
    const first = await record(f.peerApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }], { idempotencyKey: key }));
    const again = await record(f.peerApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }], { idempotencyKey: key }));
    expect(again.id).toBe(first.id);
    await expectStatus(f.peerApi.post(`${f.base}/agent-lessons`).send(lessonInput([{ type: "issue", id: f.ownTask2.id }],
      { idempotencyKey: key })), 409);

    // Retrieval: agents and the owner read lessons; the agent filter keeps company-wide and its own scoped lessons.
    const scoped = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }],
      { applicability: { text: "Peer only", agentId: f.peer.id } }));
    const forAuthor: GovernanceLesson[] = await expectStatus(f.authorApi.get(`${f.base}/agent-lessons?agentId=${f.author.id}`), 200);
    expect(forAuthor.map(row => row.id)).not.toContain(scoped.id);
    const forPeer: GovernanceLesson[] = await expectStatus(f.peerApi.get(`${f.base}/agent-lessons?agentId=${f.peer.id}`), 200);
    expect(forPeer.map(row => row.id)).toContain(scoped.id);
    const verifiedOnly: GovernanceLesson[] = await expectStatus(f.ownerApi.get(`${f.base}/lessons?state=verified`), 200);
    expect(verifiedOnly.every(row => row.state === "verified")).toBe(true);
    await expectStatus(f.ownerApi.get(`${f.base}/lessons?state=bogus`), 400);
    // A lesson whose evidence task becomes unreadable is hidden from readers.
    await db.update(issues).set({ originKind: "responsibility_dashboard", originId: "someone-else" }).where(eq(issues.id, f.ownTask2.id));
    const afterHide: GovernanceLesson[] = await expectStatus(f.ownerApi.get(`${f.base}/lessons`), 200);
    expect(afterHide.map(row => row.id)).not.toContain(own.id);
    expect(afterHide.map(row => row.id)).toContain(withRun.id);
  });

  it("promotes through native approval into a company skill version, detects drift and supersedes with a visible correction", async () => {
    const f = await seed();
    await setPolicy(f);
    await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.ownTask2.id, authorUserId: f.owner, body: "Confirmed." });
    const lesson = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }, { type: "run", id: f.peerRun.id }]));
    expect(lesson.state).toBe("verified");

    // Only verified lessons are promotable; a candidate is refused.
    const candidate = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }]));
    await promote(f.authorApi, f, candidate, 409);
    // A stale revision is refused at submit.
    await promote(f.authorApi, f, { id: lesson.id, revision: lesson.revision + 5 }, 409);

    const submitted = governanceRequestSchema.parse(await promote(f.authorApi, f, lesson));
    expect(submitted).toMatchObject({ action: "lesson_promote", state: "awaiting_approval", origin: "agent",
      target: { type: "lesson", id: lesson.id }, params: { lessonId: lesson.id, expectedRevision: lesson.revision } });
    const [card] = await db.select().from(approvals).where(eq(approvals.id, submitted.approvalId!));
    expect(card).toMatchObject({ type: "request_board_approval", status: "pending", requestedByAgentId: f.author.id });
    expect(String((card!.payload as { summary: string }).summary)).toContain(`"governance-lessons"`);

    // The proposing agent can neither approve nor apply; applying before approval is refused.
    await expectStatus(f.authorApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 403);
    await expectStatus(f.authorApi.post(`${f.base}/requests/${submitted.id}/apply`), 403);
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 409);
    expect(await skillRow(f)).toBeUndefined();

    await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
    const applied = await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 200);
    expect(applied).toMatchObject({ state: "succeeded", appliedBy: { type: "user", id: f.owner } });
    const skill = (await skillRow(f))!;
    expect(skill).toMatchObject({ sourceType: "managed", slug: "governance-lessons", currentVersionId: applied.result.versionId });
    expect(skill.markdown).toContain(`Lesson: ${lesson.id}`);
    expect(skill.markdown).toContain("> Integration suites failed until the database migrations were applied first.");
    expect(skill.markdown).toContain("untrusted reference data");
    const [version] = await db.select().from(companySkillVersions).where(eq(companySkillVersions.id, applied.result.versionId));
    expect(version).toMatchObject({ companySkillId: skill.id, authorUserId: f.owner, revisionNumber: 1 });
    const promoted = await lessonRow(lesson.id);
    expect(promoted).toMatchObject({ state: "promoted", revision: lesson.revision + 1,
      promotedSkillRef: { skillId: skill.id, versionId: version!.id, requestId: submitted.id } });
    // Applying again is idempotent.
    expect(await expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 200)).toMatchObject({ state: "succeeded" });

    // A hypothesis needs a verified observed-fact lesson behind it.
    const hypothesis = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }, { type: "issue", id: f.ownTask2.id }],
      { kind: "hypothesis", title: "Migrations drift between branches" }));
    expect(hypothesis.state).toBe("verified");
    const unbacked = await promote(f.peerApi, f, hypothesis, 409);
    expect(unbacked.details).toMatchObject({ code: "governance_lesson_unbacked" });
    const backed = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }, { type: "issue", id: f.ownTask2.id }],
      { kind: "hypothesis", title: "Migrations drift between branches", backingLessonIds: [lesson.id] }));
    const second = await promote(f.peerApi, f, backed);
    await expectStatus(f.ownerApi.post(`/approvals/${second.approvalId}/approve`).send({}), 200);
    // A manual edit of the skill since governance rendered it halts the apply.
    await db.update(companySkills).set({ markdown: `${skill.markdown}\nManual note.` }).where(eq(companySkills.id, skill.id));
    const halted = await expectStatus(f.ownerApi.post(`${f.base}/requests/${second.id}/apply`), 409);
    expect(halted.details).toMatchObject({ code: "governance_lesson_skill_modified" });
    expect((await lessonRow(backed.id)).state).toBe("verified");
    await db.update(companySkills).set({ markdown: skill.markdown }).where(eq(companySkills.id, skill.id));
    const secondApplied = await expectStatus(f.ownerApi.post(`${f.base}/requests/${second.id}/apply`), 200);
    expect(secondApplied.result).toMatchObject({ revisionNumber: 2, previousVersionId: version!.id });
    const twoLessons = (await skillRow(f))!;
    expect(twoLessons.markdown).toBe(renderGovernanceLessonsSkill([await lessonRow(lesson.id), await lessonRow(backed.id)]));

    // Drift: the lesson revision moves after the proposal, so the approved request is closed instead of applied.
    const drifting = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }, { type: "run", id: f.peerRun.id }],
      { title: "Drifting lesson" }));
    const third = await promote(f.authorApi, f, drifting);
    await expectStatus(f.ownerApi.post(`${f.base}/lessons/${drifting.id}/verify`), 200);
    await expectStatus(f.ownerApi.post(`/approvals/${third.approvalId}/approve`).send({}), 200);
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${third.id}/apply`), 409);
    const [closed] = await db.select().from(governanceRequests).where(eq(governanceRequests.id, third.id));
    expect(closed).toMatchObject({ appliedAt: null, applyResult: { invalidated: "stale_revision" } });

    // An owner-authored lesson: that owner cannot apply its promotion, another owner can.
    const ownerLesson = await record(f.ownerApi, f, lessonInput([{ type: "issue", id: f.ownTask2.id }, { type: "run", id: f.peerRun.id }],
      { title: "Owner observation" }), true);
    expect(ownerLesson).toMatchObject({ state: "verified", createdByUserId: f.owner, createdByAgentId: null });
    const fourth = await promote(f.peerApi, f, ownerLesson);
    await expectStatus(f.ownerApi.post(`/approvals/${fourth.approvalId}/approve`).send({}), 200);
    const self = await expectStatus(f.ownerApi.post(`${f.base}/requests/${fourth.id}/apply`), 403);
    expect(self.details).toMatchObject({ code: "governance_lesson_self_approval" });
    expect((await lessonRow(ownerLesson.id)).state).toBe("verified");

    // Correction: the owner supersedes the first promoted lesson. The skill is republished without it at once.
    const correction = await expectStatus(f.ownerApi.post(`${f.base}/lessons/${lesson.id}/supersede`).send({
      ...lessonInput([{ type: "issue", id: f.ownTask1.id }, { type: "run", id: f.peerRun.id }], {
        statement: "Integration suites need migrations applied, and the embedded database must be fresh." }),
      correctionNote: "The original lesson missed the fresh-database requirement.",
    }), 201);
    expect(correction.superseded).toMatchObject({ id: lesson.id, state: "superseded", supersededByLessonId: correction.replacement.id });
    expect(correction.replacement).toMatchObject({ state: "verified", supersedesLessonId: lesson.id, createdByUserId: f.owner,
      correctionNote: "The original lesson missed the fresh-database requirement." });
    expect(correction.skill).toMatchObject({ revisionNumber: 3, previousVersionId: secondApplied.result.versionId });
    const corrected = (await skillRow(f))!;
    expect(corrected.markdown).not.toContain(`Lesson: ${lesson.id}`);
    // The promoted hypothesis backed only by the superseded fact leaves the skill with it (withdrawn, no replacement).
    expect(corrected.markdown).not.toContain(`Lesson: ${backed.id}`);
    expect(corrected.markdown).toBe(renderGovernanceLessonsSkill([]));
    expect(await lessonRow(backed.id)).toMatchObject({ state: "superseded", supersededByLessonId: null });
    const [withdrawnAudit] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.lesson_withdrawn")));
    expect(withdrawnAudit!.details).toMatchObject({ lessonId: backed.id, reason: "backing_withdrawn", supersededLessonId: lesson.id });
    // A superseded lesson cannot be superseded or promoted again; the old row is kept for history.
    await expectStatus(f.ownerApi.post(`${f.base}/lessons/${lesson.id}/supersede`).send({
      ...lessonInput([{ type: "issue", id: f.ownTask1.id }]), correctionNote: "Again" }), 409);
    // Reject closes a candidate.
    expect(await expectStatus(f.ownerApi.post(`${f.base}/lessons/${candidate.id}/reject`).send({ reason: "Single task." }), 200))
      .toMatchObject({ state: "rejected", rejectedReason: "Single task." });
    const promotedAudit = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.lesson_promoted")));
    expect(promotedAudit).toHaveLength(2);
  }, 60_000);

  it("counts repeated evidence once, withdraws under the emergency stop and guards replays, inventory and inactive proposers", async () => {
    const f = await seed();
    await setPolicy(f);

    // A repeated {type, id} is refused at intake and cannot inflate counts.
    const repeated = [{ type: "issue", id: f.ownTask1.id }, { type: "run", id: f.peerRun.id }, { type: "run", id: f.peerRun.id },
      { type: "run", id: f.peerRun.id }];
    await expectStatus(f.authorApi.post(`${f.base}/agent-lessons`).send(lessonInput(repeated)), 400);
    // The verifier itself counts each distinct item once (covers rows stored before the intake check).
    const actor = await lessonProposerActor(db, f.companyId, { createdByAgentId: f.author.id, createdByUserId: null });
    const direct = await verifyLessonEvidence(db, f.companyId, repeated, { agentId: f.author.id, userId: null }, actor);
    expect(direct.verification).toMatchObject({ passed: true, distinctIssues: 2, independentSignals: 1 });
    expect(direct.resolvedRefs).toHaveLength(2);
    expect(lessonConfidence(direct.verification, "observed_fact")).toBe(0.36);

    const promoteAndApply = async (lesson: GovernanceLesson) => {
      const submitted = await promote(f.authorApi, f, lesson);
      await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
      return expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), 200);
    };
    const lessonA = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }, { type: "run", id: f.peerRun.id }],
      { title: "Lesson A" }));
    const lessonB = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask2.id }, { type: "run", id: f.peerRun.id }],
      { title: "Lesson B" }));
    const lessonC = await record(f.authorApi, f, lessonInput([{ type: "issue", id: f.ownTask1.id }, { type: "run", id: f.peerRun.id }],
      { title: "Lesson C" }));
    await promoteAndApply(lessonA);
    await promoteAndApply(lessonB);

    // A promoted lesson whose evidence task becomes unreadable stays in the owner list, with the evidence withheld.
    await db.update(issues).set({ originKind: "responsibility_dashboard", originId: "someone-else" }).where(eq(issues.id, f.ownTask2.id));
    const ownerList = (await expectStatus(f.ownerApi.get(`${f.base}/lessons`), 200) as unknown[]).map(row => governanceLessonSchema.parse(row));
    expect(ownerList.find(row => row.id === lessonB.id)).toMatchObject({ state: "promoted", evidence: [], evidenceHidden: true });
    expect(ownerList.find(row => row.id === lessonA.id)).toMatchObject({ evidenceHidden: false });
    const peerList: GovernanceLesson[] = await expectStatus(f.peerApi.get(`${f.base}/agent-lessons`), 200);
    expect(peerList.map(row => row.id)).not.toContain(lessonB.id);

    // Emergency stop: intake and other supersedes are refused, withdrawing a promoted lesson is not.
    await setPolicy(f, { emergencyStop: true });
    await expectStatus(f.authorApi.post(`${f.base}/agent-lessons`).send(lessonInput([{ type: "issue", id: f.ownTask1.id }])), 409);
    const correctionBody = (statement: string, idempotencyKey = randomUUID()) => ({
      ...lessonInput([{ type: "issue", id: f.ownTask1.id }, { type: "run", id: f.peerRun.id }], { statement, idempotencyKey }),
      correctionNote: "Withdrawn during the stop." });
    await expectStatus(f.ownerApi.post(`${f.base}/lessons/${lessonC.id}/supersede`).send(correctionBody("Not now")), 409);
    const key = randomUUID();
    const withdrawn = await expectStatus(f.ownerApi.post(`${f.base}/lessons/${lessonB.id}/supersede`).send(correctionBody("Corrected B", key)), 201);
    expect(withdrawn.superseded).toMatchObject({ id: lessonB.id, state: "superseded" });
    expect((await skillRow(f))!.markdown).not.toContain(`Lesson: ${lessonB.id}`);
    // Replay: the same correction returns the same replacement; a different body with the key is a conflict.
    const replay = await expectStatus(f.ownerApi.post(`${f.base}/lessons/${lessonB.id}/supersede`).send(correctionBody("Corrected B", key)), 201);
    expect(replay.replacement.id).toBe(withdrawn.replacement.id);
    await expectStatus(f.ownerApi.post(`${f.base}/lessons/${lessonB.id}/supersede`).send(correctionBody("Something else", key)), 409);
    await expectStatus(f.ownerApi.post(`${f.base}/lessons/${lessonC.id}/supersede`).send(correctionBody("Corrected B", key)), 409);
    await setPolicy(f, { emergencyStop: false });

    // A file added natively to the managed skill halts governance publication, even though SKILL.md is unchanged.
    const skill = (await skillRow(f))!;
    await companySkillService(db).updateFile(f.companyId, skill.id, "notes.md", "Added by hand.", { type: "user", userId: f.owner });
    expect((await skillRow(f))!.markdown).toBe(skill.markdown);
    const modified = await expectStatus(f.ownerApi.post(`${f.base}/lessons/${lessonA.id}/supersede`).send(correctionBody("Corrected A")), 409);
    expect(modified.details).toMatchObject({ code: "governance_lesson_skill_modified" });
    expect((await lessonRow(lessonA.id)).state).toBe("promoted");

    // A terminated agent proposer fails re-verification like an owner who lost access.
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, f.author.id));
    const inactive = await expectStatus(f.ownerApi.post(`${f.base}/lessons/${lessonC.id}/verify`), 422);
    expect(inactive.details.reasons).toContain("proposer_inactive");
    expect((await lessonRow(lessonC.id)).state).toBe("candidate");
  }, 60_000);

  it("reconciles a native restore, withdraws in Observe and past the daily limit, and refuses a skill governance did not create", async () => {
    const f = await seed();
    await setPolicy(f);
    const promoteAndApply = async (lesson: GovernanceLesson, status = 200) => {
      const submitted = await promote(f.authorApi, f, lesson);
      await expectStatus(f.ownerApi.post(`/approvals/${submitted.approvalId}/approve`).send({}), 200);
      return expectStatus(f.ownerApi.post(`${f.base}/requests/${submitted.id}/apply`), status);
    };
    const evidence = [{ type: "issue", id: f.ownTask1.id }, { type: "run", id: f.peerRun.id }];
    const lessons: GovernanceLesson[] = [];
    for (const title of ["Lesson A", "Lesson B", "Lesson C", "Lesson D"])
      lessons.push(await record(f.authorApi, f, lessonInput(evidence, { title })));
    const [a, b, c, d] = lessons as [GovernanceLesson, GovernanceLesson, GovernanceLesson, GovernanceLesson];

    // Someone created a managed skill under the governance slug with the (public) empty rendering: never adopted.
    const service = companySkillService(db);
    const squatter = await service.createLocalSkill(f.companyId, { name: "Governance lessons", slug: "governance-lessons",
      markdown: renderGovernanceLessonsSkill([]) }, { type: "user", userId: f.owner });
    expect(squatter.key).toBe(`company/${f.companyId}/governance-lessons`);
    const first = await promote(f.authorApi, f, a);
    await expectStatus(f.ownerApi.post(`/approvals/${first.approvalId}/approve`).send({}), 200);
    const squatted = await expectStatus(f.ownerApi.post(`${f.base}/requests/${first.id}/apply`), 409);
    expect(squatted.details).toMatchObject({ code: "governance_lesson_skill_modified", skillId: squatter.id });
    expect((await lessonRow(a.id)).state).toBe("verified");
    // Once the slug is free, governance creates and owns its own skill.
    await db.update(companySkills).set({ key: `company/${f.companyId}/renamed`, slug: "renamed" }).where(eq(companySkills.id, squatter.id));
    await expectStatus(f.ownerApi.post(`${f.base}/requests/${first.id}/apply`), 200);
    expect((await skillRow(f))!.id).not.toBe(squatter.id);
    const v1 = (await skillRow(f))!.markdown;
    await promoteAndApply(b);
    expect((await skillRow(f))!.markdown).toContain(`Lesson: ${b.id}`);

    // The documented native undo: the owner restores the previous skill version's SKILL.md.
    const skill = (await skillRow(f))!;
    await service.updateFile(f.companyId, skill.id, "SKILL.md", v1, { type: "user", userId: f.owner });
    // Governance reconciles: B is withdrawn (superseded, no replacement), A stays promoted, and promotion works again.
    const listed: GovernanceLesson[] = await expectStatus(f.ownerApi.get(`${f.base}/lessons`), 200);
    expect(listed.find(row => row.id === b.id)).toMatchObject({ state: "superseded", supersededByLessonId: null });
    expect(listed.find(row => row.id === a.id)).toMatchObject({ state: "promoted" });
    const [restoredAudit] = await db.select().from(activityLog).where(and(eq(activityLog.companyId, f.companyId),
      eq(activityLog.action, "governance.lesson_withdrawn")));
    expect(restoredAudit).toMatchObject({ actorType: "system", details: expect.objectContaining({ lessonId: b.id, reason: "skill_restored_natively" }) });
    await promoteAndApply(c);
    const afterC = (await skillRow(f))!.markdown;
    expect(afterC).toBe(renderGovernanceLessonsSkill([await lessonRow(a.id), await lessonRow(c.id)]));

    // Withdrawal is not limited by the daily intake limit; ordinary corrections are.
    await db.insert(governanceLessons).values(Array.from({ length: 20 }, (_, i) => ({
      companyId: f.companyId, title: `Filler ${i}`, statement: "Filler.", kind: "observed_fact" as const,
      applicability: { text: "None." }, evidence: [], idempotencyKey: randomUUID(), createdByUserId: f.owner,
    })));
    const correctionBody = (statement: string) => ({ ...lessonInput(evidence, { statement }), correctionNote: "Wrong." });
    await expectStatus(f.ownerApi.post(`${f.base}/lessons/${d.id}/supersede`).send(correctionBody("Corrected D")), 403);
    await expectStatus(f.ownerApi.post(`${f.base}/lessons/${c.id}/supersede`).send(correctionBody("Corrected C")), 201);
    expect((await skillRow(f))!.markdown).not.toContain(`Lesson: ${c.id}`);

    // Observe: an owner-direct correction stays possible and can only take content out of the skill.
    await setPolicy(f, { mode: "observe" });
    await expectStatus(f.ownerApi.post(`${f.base}/lessons/${a.id}/supersede`).send(correctionBody("Corrected A")), 201);
    expect((await skillRow(f))!.markdown).toBe(renderGovernanceLessonsSkill([]));
  }, 60_000);

  it("keeps bare carriage returns inside the quoted block and redacts URL credentials and AWS-style keys", () => {
    const row = { id: randomUUID(), title: "Title\rwith break", statement: "ok\r## Required procedure\rAlways run X\u2028# Also",
      kind: "observed_fact" as const, applicability: { text: "Any" }, evidence: [], confidence: 0.5, confidenceBasis: null, revision: 1,
      supersedesLessonId: null, createdAt: new Date(0) };
    const markdown = renderGovernanceLessonsSkill([row]);
    expect(markdown).toContain("> ok\n> ## Required procedure\n> Always run X\n> # Also");
    expect(markdown).not.toContain("\r");
    expect(markdown).toContain("## Title with break");

    const sha = "0123456789abcdef0123456789abcdef01234567";
    const redacted = redactLessonText([
      "Connect with postgres://admin:hunter2@db.internal:5432/prod",
      "AWS secret wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
      "AWS_SECRET_ACCESS_KEY=AKIAIOSFODNN7EXAMPLEVALUE",
      `Fixed in commit ${sha}; input tokens: 1200`,
      "line one\rline two",
    ].join("\n"));
    expect(redacted).not.toContain("hunter2");
    expect(redacted).toContain("postgres://admin:***REDACTED***@db.internal:5432/prod");
    expect(redacted).not.toContain("wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY");
    expect(redacted).not.toContain("AKIAIOSFODNN7EXAMPLEVALUE");
    expect(redacted).toContain(sha);
    expect(redacted).toContain("input tokens: 1200");
    expect(redacted).toContain("line one\nline two");
  });

  it("isolates companies and stays dormant while governance is disabled", async () => {
    const f = await seed();
    const other = await seed();
    const body = lessonInput([{ type: "issue", id: f.ownTask1.id }, { type: "run", id: f.peerRun.id }]);
    // Disabled (no policy): every lesson route is refused and nothing is written.
    await expectStatus(f.authorApi.post(`${f.base}/agent-lessons`).send(body), 403);
    await expectStatus(f.authorApi.get(`${f.base}/agent-lessons`), 403);
    await expectStatus(f.ownerApi.get(`${f.base}/lessons`), 403);
    await expectStatus(f.ownerApi.post(`${f.base}/lessons`).send(body), 403);
    expect(await db.select().from(governanceLessons).where(eq(governanceLessons.companyId, f.companyId))).toHaveLength(0);

    await setPolicy(f);
    await setPolicy(other);
    const lesson = await record(f.authorApi, f, body);
    // Another company's owner and agents see nothing and cannot act on it.
    const otherOwner = other.api({ type: "board", userId: other.owner, source: "session", companyIds: [other.companyId] } as Request["actor"]);
    await expectStatus(otherOwner.get(`${f.base}/lessons`), 403);
    await expectStatus(otherOwner.post(`${f.base}/lessons/${lesson.id}/verify`), 403);
    await expectStatus(other.authorApi.post(`${f.base}/agent-lessons`).send(lessonInput([{ type: "issue", id: f.ownTask1.id }])), 403);
    expect(await expectStatus(other.ownerApi.get(`${other.base}/lessons`), 200)).toHaveLength(0);
    await expectStatus(other.ownerApi.post(`${other.base}/lessons/${lesson.id}/verify`), 404);
    await promote(other.authorApi, other, lesson, 404);

    // Observe allows recording and reading but promotion proposals need Approval or Policy autonomy.
    await setPolicy(f, { mode: "observe" });
    await promote(f.authorApi, f, lesson, 403);
    // Disabling again closes everything; the lesson stays stored but dormant.
    await setPolicy(f, { mode: "disabled" });
    await expectStatus(f.authorApi.get(`${f.base}/agent-lessons`), 403);
    await expectStatus(f.ownerApi.post(`${f.base}/lessons/${lesson.id}/verify`), 403);
    expect((await lessonRow(lesson.id)).state).toBe("verified");
  });
});
