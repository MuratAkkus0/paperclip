/**
 * Controlled experiment request kinds (Phase 4 increment B): experiment_start,
 * experiment_rollback and experiment_keep.
 *
 * Design (v1): a time-sliced before/after experiment on ONE existing agent.
 * No clone agents and no per-issue routing (an issue-subset canary through
 * assigneeAdapterOverrides is future work). The candidate may change only the
 * configured model (to an owner-catalog entry for the agent's adapter type)
 * and/or the desired company skills (to owner-catalog keys). Prompts,
 * instructions, permissions, secrets, environment, adapter type and policy are
 * never changed, and only those two keys' values are ever stored.
 *
 * Who may propose (conservative, same as soft retirement): the agent itself or
 * an agent above it in the native reportsTo chain. The proposer is always an
 * agent; approval and apply are always the company owner (or, for rollback
 * only, a pre-authorized automatic apply), so a proposer can never approve its
 * own change.
 *
 * Every change goes through the native configuration update
 * (updateAgentConfigurationInTransaction) with recordRevision sources
 * `governance:experiment:<id>:start` and `governance:experiment:<id>:rollback`.
 */
import { createHash } from "node:crypto";
import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { agentConfigRevisions, agents, approvals, governanceExperiments, governanceRequests, type Db } from "@paperclipai/db";
import type { GovernanceExperimentConfigValues } from "@paperclipai/db";
import {
  GOVERNANCE_DEFAULT_EXPERIMENTS_MAX_CONCURRENT, governanceCatalogAllowsSkill, governanceModelRuntime, type GovernancePolicy,
} from "@paperclipai/shared";
import { canonicalJson } from "@paperclipai/shared/portability-hash";
import { conflict, forbidden, notFound, unprocessable } from "../../errors.js";
import { persistActivity, type ActivityPublication } from "../activity-log.js";
import { agentAssignmentsClosed } from "../agent-assignability.js";
import { updateAgentConfigurationInTransaction } from "../agent-lifecycle.js";
import { authorizationDeniedDetails, authorizationService } from "../authorization.js";
import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";
import { modelRefusal } from "./model-admission.js";
import { skillRefusal } from "./skill-admission.js";
import { prefetchAdapterModels, type KindPrepared } from "./prepared.js";
import type { ApplyBy, KindHandler, ResolvedTarget, StoredRequest, Transaction } from "./request-kinds.js";
import { assertProposerScope } from "./retirement-kinds.js";

type AgentRow = typeof agents.$inferSelect;
type ExperimentRow = typeof governanceExperiments.$inferSelect;
type SkillEntry = { key: string; versionId: string | null };

/** Refusal codes of experiment_start for the shared model rules (model-admission.ts). */
const EXPERIMENT_MODEL_REFUSAL_CODES = {
  catalog: "governance_experiment_catalog", list_unavailable: "governance_model_list_unavailable", not_offered: "governance_model_not_offered",
  connection_pool: "governance_experiment_router", connection: "governance_experiment_connection",
} as const;
/** Experiments that hold the agent: the candidate may be live and no new experiment may start. */
const ACTIVE_STATES = ["running", "evaluating"] as const;
const SYSTEM_SOURCE = "governance-experiments";

export function notifyGovernanceExperiments(tx: object, companyId: string, experimentId?: string) {
  return notifyDeliveryWork(tx, DELIVERY_QUEUES.governanceExperiments, JSON.stringify({ companyId, experimentId }));
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function readModel(adapterConfig: unknown): string | null {
  const model = record(adapterConfig).model;
  return typeof model === "string" && model.trim() ? model : null;
}

/** The explicit desired-skill list, or null when the agent has none (native default selection). */
function readDesiredSkills(adapterConfig: unknown): SkillEntry[] | null {
  const sync = record(record(adapterConfig).paperclipSkillSync);
  if (!Array.isArray(sync.desiredSkills)) return null;
  return sync.desiredSkills.flatMap((value): SkillEntry[] => {
    if (typeof value === "string") return value.trim() ? [{ key: value.trim(), versionId: null }] : [];
    const entry = record(value);
    return typeof entry.key === "string" && entry.key.trim()
      ? [{ key: entry.key.trim(), versionId: typeof entry.versionId === "string" ? entry.versionId : null }] : [];
  });
}

/** Values of exactly the keys a candidate changes. Never reads or stores anything else. */
export function experimentValues(adapterConfig: unknown, keys: GovernanceExperimentConfigValues): GovernanceExperimentConfigValues {
  return {
    ...(keys.model !== undefined ? { model: readModel(adapterConfig) } : {}),
    ...(keys.desiredSkills !== undefined ? { desiredSkills: readDesiredSkills(adapterConfig) } : {}),
  };
}

/** adapterConfig with the given keys set to the given values (null removes the key). Every other key is kept. */
export function withExperimentValues(adapterConfig: unknown, values: GovernanceExperimentConfigValues): Record<string, unknown> {
  const next: Record<string, unknown> = { ...record(adapterConfig) };
  if (values.model !== undefined) {
    if (values.model === null) delete next.model; else next.model = values.model;
  }
  if (values.desiredSkills !== undefined) {
    const sync: Record<string, unknown> = { ...record(next.paperclipSkillSync) };
    if (values.desiredSkills === null) delete sync.desiredSkills;
    else sync.desiredSkills = (values.desiredSkills as unknown[]).map(value =>
      typeof value === "string" ? { key: value, versionId: null } : value);
    if (Object.keys(sync).length) next.paperclipSkillSync = sync; else delete next.paperclipSkillSync;
  }
  return next;
}

/** Candidate skill keys and stored entries compare as {key, versionId} entries. */
function normalizedValues(values: GovernanceExperimentConfigValues) {
  return {
    ...(values.model !== undefined ? { model: values.model } : {}),
    ...(values.desiredSkills !== undefined ? { desiredSkills: values.desiredSkills === null ? null
      : values.desiredSkills.map(value => typeof value === "string" ? { key: value, versionId: null } : value) } : {}),
  };
}

function sameValues(a: GovernanceExperimentConfigValues, b: GovernanceExperimentConfigValues) {
  return canonicalJson(normalizedValues(a)) === canonicalJson(normalizedValues(b));
}

/** sha256 over the adapter type and the normalized candidate: the identity used for repeat prevention. */
export function experimentCandidateHash(adapterType: string, candidate: { model?: string; desiredSkills?: string[] }) {
  return createHash("sha256").update(canonicalJson({
    adapterType, model: candidate.model ?? null,
    desiredSkills: candidate.desiredSkills ? [...new Set(candidate.desiredSkills)].sort() : null,
  })).digest("hex");
}

/** Latest native configuration revision of the agent, in the native order (createdAt, then id). */
export async function latestAgentRevisionId(tx: Pick<Db, "select">, companyId: string, agentId: string) {
  const [latest] = await tx.select({ id: agentConfigRevisions.id }).from(agentConfigRevisions)
    .where(and(eq(agentConfigRevisions.companyId, companyId), eq(agentConfigRevisions.agentId, agentId)))
    .orderBy(desc(agentConfigRevisions.createdAt), desc(agentConfigRevisions.id)).limit(1);
  return latest?.id ?? null;
}

/** The candidate's config is live and not yet decided: rollback may still restore it. */
export function experimentRollbackOpen(row: Pick<ExperimentRow, "state" | "restoredAt" | "haltReason" | "candidateRevisionId">) {
  return Boolean(row.candidateRevisionId) && !row.restoredAt && !row.haltReason
    && ["running", "evaluating", "insufficient_evidence", "stopped"].includes(row.state);
}

export function sessionResetNeeded(agent: AgentRow, candidate: { model?: string }) {
  return agent.adapterType === "paperclip_runner" && candidate.model !== undefined && candidate.model !== readModel(agent.adapterConfig);
}

const SKILL_REFUSALS = {
  reserved: ["Connector and runtime-managed skills cannot be assigned through governance.", "governance_skills_reserved"],
  missing: ["Candidate skills must be company skills.", "governance_experiment_skill_missing"],
  restricted: ["Restricted-source skills need native authorization; assign them natively.", "governance_skills_restricted"],
} as const;

/**
 * Deny-by-default candidate checks, run at submit and again at apply: owner
 * catalog, adapter compatibility, AI connection compatibility and the
 * paperclip_runner session-reset acknowledgement.
 */
async function assertCandidateAllowed(tx: Transaction, companyId: string, agent: AgentRow, params: Record<string, unknown>,
  policy: GovernancePolicy, prepared?: KindPrepared, listVerified = false) {
  const catalog = policy.experiments;
  if (!catalog) throw forbidden("The company owner has not configured an experiment catalog.", { code: "governance_experiment_no_catalog" });
  const candidate = params.candidate as { model?: string; desiredSkills?: string[] };
  const config = record(agent.adapterConfig);
  if (candidate.model !== undefined) {
    const runtime = governanceModelRuntime(agent.adapterType, config);
    if (!runtime)
      throw unprocessable(`Model experiments are not supported for this ${agent.adapterType} agent.`, { code: "governance_experiment_adapter_unsupported" });
    if (candidate.model === readModel(config)) throw unprocessable("The candidate model is already configured.", { code: "governance_experiment_no_change" });
    // The same model rules as agent_set_model and worker_hire (model-admission.ts).
    const refusal = await modelRefusal({ companyId, runtime, model: candidate.model, catalog, adapterConfig: config,
      aiConnection: record(agent.runtimeConfig).aiConnection, prepared, listVerified });
    if (refusal)
      throw unprocessable(refusal.message, { code: refusal.reason === "profile" ? refusal.code : EXPERIMENT_MODEL_REFUSAL_CODES[refusal.reason],
        adapterType: refusal.reason === "not_offered" ? runtime.modelAdapterType : agent.adapterType });
    if (sessionResetNeeded(agent, candidate) && params.acknowledgeSessionReset !== true)
      throw unprocessable("Changing a Runner agent's model deletes its task sessions on apply and on rollback. Set acknowledgeSessionReset.",
        { code: "governance_experiment_session_reset" });
  }
  if (candidate.desiredSkills !== undefined) {
    const keys = [...new Set(candidate.desiredSkills)];
    const outside = keys.filter(key => !governanceCatalogAllowsSkill(catalog, key));
    if (outside.length) throw unprocessable("Candidate skills must be in the owner's experiment catalog.", { code: "governance_experiment_catalog", keys: outside });
    const skills = await skillRefusal(tx, companyId, agent.adapterType, keys, (readDesiredSkills(config) ?? []).map(entry => entry.key));
    if (skills) throw unprocessable(SKILL_REFUSALS[skills.reason][0], { code: SKILL_REFUSALS[skills.reason][1], keys: skills.keys });
    const current = (readDesiredSkills(config) ?? []).map(entry => entry.key).sort();
    if (readDesiredSkills(config) !== null && canonicalJson(current) === canonicalJson([...keys].sort()))
      throw unprocessable("The candidate skills are already configured.", { code: "governance_experiment_no_change" });
  }
}

/** Governance requests that change one agent's configuration outside an experiment (Phase 5A). */
export const AGENT_CHANGE_ACTIONS = ["agent_set_model", "agent_set_skills"] as const;

/** A request that may still be applied: not applied, not closed, not expired, and its native approval neither rejected nor cancelled. */
export function governanceRequestStillOpen(request: { appliedAt: Date | null; invalidatedAt: Date | null; expiresAt: Date },
  approvalStatus: string | null, now = new Date()) {
  return !request.appliedAt && !request.invalidatedAt && request.expiresAt > now
    && approvalStatus !== "rejected" && approvalStatus !== "cancelled";
}

/** Refuse an experiment while an agent_set_model or agent_set_skills request on the same agent is still open. */
async function assertNoOpenAgentChange(tx: Transaction, companyId: string, agentId: string) {
  const pending = await tx.select({ request: governanceRequests, approvalStatus: approvals.status }).from(governanceRequests)
    .leftJoin(approvals, and(eq(approvals.companyId, companyId), eq(approvals.id, governanceRequests.approvalId)))
    .where(and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.targetId, agentId),
      inArray(governanceRequests.action, [...AGENT_CHANGE_ACTIONS]), isNull(governanceRequests.appliedAt), isNull(governanceRequests.invalidatedAt)));
  const open = pending.find(row => governanceRequestStillOpen(row.request, row.approvalStatus ?? null));
  if (open) throw conflict("This agent has an open model or skills change request. Decide it before starting an experiment.",
    { code: "governance_experiment_agent_change_pending", requestId: open.request.id });
}

/** One experiment per agent, a company cap and repeat prevention. Checked at submit and at apply, under the company lock. */
async function assertExperimentAdmissible(tx: Transaction, companyId: string, agent: AgentRow, candidateHash: string,
  policy: GovernancePolicy) {
  await assertNoOpenAgentChange(tx, companyId, agent.id);
  const rows = await tx.select().from(governanceExperiments).where(eq(governanceExperiments.companyId, companyId));
  if (rows.some(row => row.agentId === agent.id && experimentRollbackOpen(row)))
    throw conflict("This agent already has an experiment whose candidate is live.", { code: "governance_experiment_agent_busy" });
  const limit = policy.experiments?.maxConcurrent ?? GOVERNANCE_DEFAULT_EXPERIMENTS_MAX_CONCURRENT;
  // Counts experiments still collecting data and every experiment whose candidate is still live (rollback not applied).
  if (rows.filter(row => (ACTIVE_STATES as readonly string[]).includes(row.state) || experimentRollbackOpen(row)).length >= limit)
    throw conflict("The company limit on simultaneous experiments is reached.", { code: "governance_experiment_limit", limit });
  // Do not repeat a rejected or failed experiment without new evidence.
  // - Ran and ended without being kept: refused while no native revision (any source other than a governance
  //   experiment's start or rollback) was recorded after its baseline revision AND the agent's current values for
  //   the candidate's keys still equal its recorded baseline values. Running and rolling back a different
  //   experiment in between is therefore not new evidence.
  // - Rejected at start (the owner rejected the native approval, or stopped it while proposed): refused while the
  //   agent's latest revision is still its baseline revision.
  const sameCandidate = rows.filter(row => row.agentId === agent.id && row.candidateHash === candidateHash);
  if (!sameCandidate.length) return;
  const revisions = await tx.select({ id: agentConfigRevisions.id, source: agentConfigRevisions.source }).from(agentConfigRevisions)
    .where(and(eq(agentConfigRevisions.companyId, companyId), eq(agentConfigRevisions.agentId, agent.id)))
    .orderBy(asc(agentConfigRevisions.createdAt), asc(agentConfigRevisions.id));
  const latestId = revisions.at(-1)?.id ?? null;
  const nativeRevisionSince = (revisionId: string | null) => {
    const index = revisionId ? revisions.findIndex(revision => revision.id === revisionId) : -1;
    if (revisionId && index < 0) return true;
    return revisions.slice(index + 1).some(revision => !revision.source.startsWith("governance:experiment:"));
  };
  const neverStarted = sameCandidate.filter(row => !row.candidateRevisionId && row.startRequestId);
  const starts = neverStarted.length ? await tx.select({ request: governanceRequests, approvalStatus: approvals.status })
    .from(governanceRequests)
    .leftJoin(approvals, and(eq(approvals.companyId, companyId), eq(approvals.id, governanceRequests.approvalId)))
    .where(and(eq(governanceRequests.companyId, companyId), inArray(governanceRequests.id, neverStarted.map(row => row.startRequestId!)))) : [];
  const refusedByOwner = (row: ExperimentRow) => {
    const start = starts.find(entry => entry.request.id === row.startRequestId);
    if (!start || start.request.appliedAt) return false;
    const reason = (start.request.applyResult as { invalidated?: string } | null)?.invalidated;
    return start.approvalStatus === "rejected" || reason === "rejected" || (row.state === "stopped" && reason === "superseded");
  };
  const repeated = sameCandidate.find(row => row.candidateRevisionId
    ? ["rolled_back", "insufficient_evidence", "stopped"].includes(row.state) && Boolean(row.baselineValues)
      && !nativeRevisionSince(row.baselineRevisionId)
      && sameValues(experimentValues(agent.adapterConfig, row.candidatePatch), row.baselineValues!)
    : refusedByOwner(row) && latestId === row.baselineRevisionId);
  if (repeated)
    throw conflict("This experiment was already rejected or ended without being kept on the same baseline. Propose it again after the baseline changes.",
      { code: "governance_experiment_repeat", experimentId: repeated.id });
}

async function loadAgent(tx: Transaction, companyId: string, agentId: string) {
  const [agent] = await tx.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
  return agent ?? null;
}

async function assertExperimentTarget(tx: Transaction, companyId: string, agent: AgentRow) {
  if (agent.status === "terminated" || agent.status === "pending_approval" || agent.lifecycleHolds?.includes("setup"))
    throw conflict("Experiments need an approved, configured agent.", { code: "governance_experiment_agent_state" });
  if (await agentAssignmentsClosed(tx, companyId, agent.id))
    throw conflict("This agent is retiring.", { code: "governance_experiment_agent_state" });
}

function startRevision(baselineRevisionId: string | null) {
  return `baseline:${baselineRevisionId ?? "none"}`;
}

/** Native route check `assertCanUpdateAgent`, re-run because the service skips it. */
export async function assertOwnerCanUpdateAgent(tx: Transaction, by: ApplyBy, companyId: string, agentId: string) {
  if (by.type !== "user") return;
  const decision = await authorizationService(tx as unknown as Db).decide({
    actor: by.actor as Parameters<ReturnType<typeof authorizationService>["decide"]>[0]["actor"],
    action: "agent_config:update", resource: { type: "agent", companyId, agentId },
  });
  if (!decision.allowed) throw forbidden(decision.explanation, authorizationDeniedDetails(decision));
}

/**
 * The native configuration update for the experiment's keys only, guarded by
 * the native expectedConfiguration check under the agent row lock.
 */
async function applyValues(tx: Transaction, agent: AgentRow, values: GovernanceExperimentConfigValues, by: ApplyBy,
  source: string, rolledBackFromRevisionId: string | null, publications: ActivityPublication[]) {
  const txDb = tx as unknown as Db;
  const adapterConfig = withExperimentValues(agent.adapterConfig, values);
  const updated = await updateAgentConfigurationInTransaction(txDb, publications, agent.id, { adapterConfig }, {
    expectedConfiguration: { adapterType: agent.adapterType, adapterConfig: agent.adapterConfig, runtimeConfig: agent.runtimeConfig,
      defaultEnvironmentId: agent.defaultEnvironmentId },
    recordRevision: { createdByAgentId: null, createdByUserId: by.type === "user" ? by.userId : null, source, rolledBackFromRevisionId },
    claudeLogin: { ownerUserId: by.type === "user" ? by.userId : null },
  });
  if (!updated) throw notFound("Agent not found");
  const [revision] = await tx.select({ id: agentConfigRevisions.id }).from(agentConfigRevisions).where(and(
    eq(agentConfigRevisions.companyId, agent.companyId), eq(agentConfigRevisions.agentId, agent.id), eq(agentConfigRevisions.source, source),
  )).orderBy(desc(agentConfigRevisions.createdAt), desc(agentConfigRevisions.id)).limit(1);
  if (!revision) throw conflict("The native update recorded no configuration change.");
  return revision.id;
}

function actorFor(by: ApplyBy) {
  return by.type === "user" ? { actorType: "user" as const, actorId: by.userId } : { actorType: "system" as const, actorId: SYSTEM_SOURCE };
}

async function lockExperiment(tx: Transaction, companyId: string, experimentId: string) {
  const [row] = await tx.select().from(governanceExperiments)
    .where(and(eq(governanceExperiments.companyId, companyId), eq(governanceExperiments.id, experimentId))).for("update");
  if (!row) throw notFound("Experiment not found");
  return row;
}

async function loadScopedExperiment(tx: Transaction, companyId: string, requesterId: string, experimentId: string) {
  const [row] = await tx.select().from(governanceExperiments)
    .where(and(eq(governanceExperiments.companyId, companyId), eq(governanceExperiments.id, experimentId)));
  if (!row) throw notFound("Experiment not found");
  const agent = await loadAgent(tx, companyId, row.agentId);
  if (!agent) throw notFound("Experiment not found");
  if (requesterId !== row.proposedByAgentId) {
    try {
      await assertProposerScope(tx, companyId, requesterId, agent);
    } catch {
      throw notFound("Experiment not found");
    }
  }
  return { row, agent };
}

export const experimentStartHandler: KindHandler<"experiment_start"> = {
  action: "experiment_start", targetType: "agent", reversible: true, recordBeforeApply: true,
  async prepare(db, { companyId }, params) {
    // The candidate model's native list is read before the transaction, never under the company lock.
    const candidate = record(params.candidate);
    const agent = typeof candidate.model === "string" && typeof params.targetAgentId === "string"
      ? await loadAgent(db as unknown as Transaction, companyId, params.targetAgentId) : null;
    const runtime = agent ? governanceModelRuntime(agent.adapterType, agent.adapterConfig) : null;
    return prefetchAdapterModels(runtime ? [runtime.modelAdapterType] : []);
  },
  async resolveTarget(tx, { companyId, agentId, prepared }, params, policy) {
    const agent = await loadAgent(tx, companyId, params.targetAgentId as string);
    if (!agent) throw notFound("Agent not found");
    await assertProposerScope(tx, companyId, agentId, agent);
    await assertExperimentTarget(tx, companyId, agent);
    const baselineRevisionId = await latestAgentRevisionId(tx, companyId, agent.id);
    if (baselineRevisionId !== (params.expectedBaselineRevisionId ?? null))
      throw conflict("The agent's configuration changed. Read it again before proposing.", { currentRevisionId: baselineRevisionId });
    await assertCandidateAllowed(tx, companyId, agent, params, policy, prepared);
    const raw = params.candidate as { model?: string; desiredSkills?: string[] };
    const candidate = {
      ...(raw.model !== undefined ? { model: raw.model } : {}),
      ...(raw.desiredSkills !== undefined ? { desiredSkills: [...new Set(raw.desiredSkills)].sort() } : {}),
    };
    const candidateHash = experimentCandidateHash(agent.adapterType, candidate);
    await assertExperimentAdmissible(tx, companyId, agent, candidateHash, policy);
    return {
      type: "agent", id: agent.id, issueId: null, projectId: null,
      // adapterType and candidateHash are server-derived and bound into the approval.
      params: {
        targetAgentId: agent.id, expectedBaselineRevisionId: baselineRevisionId, hypothesis: params.hypothesis, candidate,
        primaryMetric: params.primaryMetric, guardrails: params.guardrails ?? {}, minSample: params.minSample,
        maxDurationHours: params.maxDurationHours, maxCostCents: params.maxCostCents, rollbackPlan: params.rollbackPlan,
        acknowledgeSessionReset: params.acknowledgeSessionReset === true, adapterType: agent.adapterType, candidateHash,
      },
      expectedRevision: startRevision(baselineRevisionId), ownedByRequester: false,
    };
  },
  async currentRevision(tx, companyId, targetId) {
    return startRevision(await latestAgentRevisionId(tx, companyId, targetId));
  },
  approvalText: params => {
    const candidate = params.candidate as { model?: string; desiredSkills?: string[] };
    const changes = [
      ...(candidate.model !== undefined ? [`set the model to "${candidate.model}"`] : []),
      ...(candidate.desiredSkills !== undefined ? [`set the desired skills to [${candidate.desiredSkills.join(", ")}]`] : []),
    ].join(" and ");
    return {
      title: "Start one controlled experiment",
      summary: `On agent ${params.targetAgentId} (${params.adapterType}), ${changes}, from configuration revision `
        + `${params.expectedBaselineRevisionId ?? "none"}, for at most ${params.maxDurationHours} hours or ${params.maxCostCents} cents of known cost. `
        + `Primary metric ${params.primaryMetric}; at least ${params.minSample} runs in each window. Server code evaluates baseline against candidate; `
        + "rollback restores only the changed keys and halts for review if anyone else changed the agent. "
        + (params.acknowledgeSessionReset ? "Applying and rolling back delete this agent's task sessions. " : "")
        + `Candidate ${params.candidateHash}. Hypothesis: ${params.hypothesis} Rollback plan: ${params.rollbackPlan}`,
    };
  },
  // Approval-only: never applied automatically.
  autoApplicable: () => true,
  async afterSubmit(tx, request: StoredRequest) {
    const params = request.params;
    await tx.insert(governanceExperiments).values({
      companyId: request.companyId, agentId: params.targetAgentId as string, state: "proposed", hypothesis: params.hypothesis as string,
      baselineRevisionId: (params.expectedBaselineRevisionId as string | null) ?? null, adapterType: params.adapterType as string,
      candidatePatch: params.candidate as GovernanceExperimentConfigValues, candidateHash: params.candidateHash as string,
      primaryMetric: params.primaryMetric as string, guardrails: params.guardrails as Record<string, number>,
      minSample: params.minSample as number, maxDurationHours: params.maxDurationHours as number,
      maxCostCents: params.maxCostCents as number, rollbackPlan: params.rollbackPlan as string,
      sessionResetAcknowledged: params.acknowledgeSessionReset === true, startRequestId: request.id, requestIds: [request.id],
      proposedByAgentId: request.agentId,
    });
  },
  async apply(tx, request, by, policy) {
    if (by.type !== "user") throw forbidden("Starting an experiment requires an owner apply.");
    const [experiment] = await tx.select().from(governanceExperiments).where(and(
      eq(governanceExperiments.companyId, request.companyId), eq(governanceExperiments.startRequestId, request.id))).for("update");
    if (!experiment || experiment.state !== "proposed") throw conflict("The proposed experiment is no longer open.");
    const [agent] = await tx.select().from(agents)
      .where(and(eq(agents.companyId, request.companyId), eq(agents.id, experiment.agentId))).for("no key update");
    if (!agent) throw notFound("Agent not found");
    // Re-check at apply: baseline still latest, catalog, compatibility, one per agent, company cap, repeat.
    const baselineRevisionId = await latestAgentRevisionId(tx, request.companyId, agent.id);
    if (startRevision(baselineRevisionId) !== request.expectedRevision || agent.adapterType !== experiment.adapterType)
      throw conflict("The agent's configuration changed since the request was approved.", { code: "governance_stale_revision" });
    await assertExperimentTarget(tx, request.companyId, agent);
    // The native model list was checked by resolveTarget just before, with the list read outside this transaction.
    await assertCandidateAllowed(tx, request.companyId, agent, request.params, policy, undefined, true);
    await assertExperimentAdmissible(tx, request.companyId, agent, experiment.candidateHash, policy);
    await assertOwnerCanUpdateAgent(tx, by, request.companyId, agent.id);
    const candidate = experiment.candidatePatch;
    const baselineValues = experimentValues(agent.adapterConfig, candidate);
    const publications: ActivityPublication[] = [];
    const source = `governance:experiment:${experiment.id}:start`;
    const candidateRevisionId = await applyValues(tx, agent, candidate, by, source, null, publications);
    const startedAt = new Date();
    const endsAt = new Date(startedAt.getTime() + experiment.maxDurationHours * 3_600_000);
    await tx.update(governanceExperiments).set({
      state: "running", candidateRevisionId, baselineValues, startedAt, endsAt, startedByUserId: by.userId, updatedAt: startedAt,
    }).where(eq(governanceExperiments.id, experiment.id));
    await notifyGovernanceExperiments(tx, request.companyId, experiment.id);
    const txDb = tx as unknown as Db;
    publications.push((await persistActivity(txDb, {
      companyId: request.companyId, ...actorFor(by), action: "agent.updated", entityType: "agent", entityId: agent.id,
      details: { source: "governance", governanceRequestId: request.id, experimentId: experiment.id, revisionSource: source,
        changedKeys: Object.keys(candidate) },
    })).publication);
    publications.push((await persistActivity(txDb, {
      companyId: request.companyId, ...actorFor(by), action: "governance.experiment_started", entityType: "agent", entityId: agent.id,
      details: { experimentId: experiment.id, governanceRequestId: request.id, baselineRevisionId, candidateRevisionId,
        endsAt: endsAt.toISOString(), candidateHash: experiment.candidateHash, sessionReset: sessionResetNeeded(agent, candidate as { model?: string }) },
    })).publication);
    return {
      result: { experimentId: experiment.id, agentId: agent.id, baselineRevisionId, candidateRevisionId, endsAt: endsAt.toISOString(),
        changedKeys: Object.keys(candidate) },
      publications, lifecycleAgentId: agent.id,
    };
  },
};

function rollbackRevision(row: ExperimentRow) {
  return `experiment:${row.id};${experimentRollbackOpen(row) ? "open" : `closed:${row.state}`}`;
}

/**
 * Restore only the changed keys to their recorded baseline values, through the
 * native update, and only while the agent's latest revision is still the
 * candidate revision. Otherwise halt: no configuration change, state stopped,
 * owner review required. Shared by the request kind and owner stop.
 */
export async function rollbackExperimentInTransaction(tx: Transaction, companyId: string, experimentId: string, by: ApplyBy,
  requestId: string | null) {
  const experiment = await lockExperiment(tx, companyId, experimentId);
  if (!experimentRollbackOpen(experiment) || !experiment.baselineValues)
    throw conflict("This experiment has nothing to roll back.", { code: "governance_experiment_closed" });
  const txDb = tx as unknown as Db;
  const publications: ActivityPublication[] = [];
  const [agent] = await tx.select().from(agents)
    .where(and(eq(agents.companyId, companyId), eq(agents.id, experiment.agentId))).for("no key update");
  const latest = agent ? await latestAgentRevisionId(tx, companyId, agent.id) : null;
  const live = agent ? experimentValues(agent.adapterConfig, experiment.candidatePatch) : null;
  if (!agent || latest !== experiment.candidateRevisionId || !live || !sameValues(live, experiment.candidatePatch)) {
    // Someone else changed the agent during the experiment: never overwrite it.
    const haltReason = !agent ? "agent_missing" : "agent_config_changed";
    await tx.update(governanceExperiments).set({ state: "stopped", haltReason, updatedAt: new Date() })
      .where(eq(governanceExperiments.id, experiment.id));
    publications.push((await persistActivity(txDb, {
      companyId, ...actorFor(by), action: "governance.experiment_rollback_halted", entityType: "agent", entityId: experiment.agentId,
      details: { experimentId: experiment.id, governanceRequestId: requestId, haltReason, currentRevisionId: latest,
        candidateRevisionId: experiment.candidateRevisionId, reviewRequired: true },
    })).publication);
    return {
      result: { experimentId: experiment.id, halted: true, haltReason, currentRevisionId: latest, candidateRevisionId: experiment.candidateRevisionId,
        reviewRequired: true },
      publications,
    };
  }
  await assertOwnerCanUpdateAgent(tx, by, companyId, agent.id);
  const source = `governance:experiment:${experiment.id}:rollback`;
  const rollbackRevisionId = await applyValues(tx, agent, experiment.baselineValues, by, source, experiment.candidateRevisionId, publications);
  const state = experiment.state === "running" || experiment.state === "evaluating" ? "rolled_back" : experiment.state;
  const restoredAt = new Date();
  await tx.update(governanceExperiments).set({ state, restoredAt, updatedAt: restoredAt }).where(eq(governanceExperiments.id, experiment.id));
  publications.push((await persistActivity(txDb, {
    companyId, ...actorFor(by), action: "agent.updated", entityType: "agent", entityId: agent.id,
    details: { source: "governance", governanceRequestId: requestId, experimentId: experiment.id, revisionSource: source,
      changedKeys: Object.keys(experiment.baselineValues) },
  })).publication);
  publications.push((await persistActivity(txDb, {
    companyId, ...actorFor(by), action: "governance.experiment_rolled_back", entityType: "agent", entityId: agent.id,
    details: { experimentId: experiment.id, governanceRequestId: requestId, rollbackRevisionId, candidateRevisionId: experiment.candidateRevisionId,
      state },
  })).publication);
  return {
    result: { experimentId: experiment.id, halted: false, state, rollbackRevisionId, restoredKeys: Object.keys(experiment.baselineValues) },
    publications, lifecycleAgentId: agent.id,
  };
}

export const experimentRollbackHandler: KindHandler<"experiment_rollback"> = {
  action: "experiment_rollback", targetType: "experiment", reversible: true,
  async resolveTarget(tx, { companyId, agentId }, params): Promise<ResolvedTarget> {
    const { row } = await loadScopedExperiment(tx, companyId, agentId, params.experimentId as string);
    if (!experimentRollbackOpen(row)) throw conflict("This experiment has nothing to roll back.", { code: "governance_experiment_closed" });
    const latest = await latestAgentRevisionId(tx, companyId, row.agentId);
    return { type: "experiment", id: row.id, issueId: null, projectId: null, params: { experimentId: row.id },
      // Automatic apply is possible only while the candidate is still the agent's latest revision.
      expectedRevision: rollbackRevision(row), ownedByRequester: latest === row.candidateRevisionId };
  },
  async currentRevision(tx, companyId, targetId) {
    const [row] = await tx.select().from(governanceExperiments)
      .where(and(eq(governanceExperiments.companyId, companyId), eq(governanceExperiments.id, targetId)));
    return row ? rollbackRevision(row) : null;
  },
  approvalText: params => ({
    title: "Roll back one experiment",
    summary: `Restore only the keys experiment ${params.experimentId} changed to their recorded baseline values through the native agent update, `
      + "if the agent's configuration is still the experiment's candidate revision. Otherwise nothing changes and the experiment halts for owner review.",
  }),
  autoApplicable: target => target.ownedByRequester,
  afterSubmit: (tx, request) => linkExperimentRequest(tx, request.targetId!, request.id),
  apply: (tx, request, by) => rollbackExperimentInTransaction(tx, request.companyId, request.targetId!, by, request.id),
};

function keepRevision(row: ExperimentRow) {
  return `experiment:${row.id};${row.state};evaluated:${row.evaluatedAt?.toISOString() ?? "none"}`;
}

export const experimentKeepHandler: KindHandler<"experiment_keep"> = {
  action: "experiment_keep", targetType: "experiment", reversible: false,
  async resolveTarget(tx, { companyId, agentId }, params) {
    const { row } = await loadScopedExperiment(tx, companyId, agentId, params.experimentId as string);
    const recommendation = (row.evaluation as { recommendation?: string } | null)?.recommendation;
    if (row.state !== "evaluating" || recommendation !== "keep")
      throw conflict("Only an evaluated experiment the evaluator recommends keeping can be kept.", { code: "governance_experiment_keep_refused" });
    return { type: "experiment", id: row.id, issueId: null, projectId: null, params: { experimentId: row.id },
      expectedRevision: keepRevision(row), ownedByRequester: false };
  },
  async currentRevision(tx, companyId, targetId) {
    const [row] = await tx.select().from(governanceExperiments)
      .where(and(eq(governanceExperiments.companyId, companyId), eq(governanceExperiments.id, targetId)));
    return row ? keepRevision(row) : null;
  },
  approvalText: params => ({
    title: "Keep one experiment's candidate",
    summary: `Close experiment ${params.experimentId} and keep its candidate configuration. No configuration change is made.`,
  }),
  autoApplicable: () => true,
  afterSubmit: (tx, request) => linkExperimentRequest(tx, request.targetId!, request.id),
  async apply(tx, request, by) {
    if (by.type !== "user") throw forbidden("Keeping an experiment requires an owner apply.");
    const experiment = await lockExperiment(tx, request.companyId, request.targetId!);
    const recommendation = (experiment.evaluation as { recommendation?: string } | null)?.recommendation;
    if (experiment.state !== "evaluating" || recommendation !== "keep")
      throw conflict("Only an evaluated experiment the evaluator recommends keeping can be kept.", { code: "governance_experiment_keep_refused" });
    const latest = await latestAgentRevisionId(tx, request.companyId, experiment.agentId);
    if (latest !== experiment.candidateRevisionId)
      throw conflict("The agent's configuration changed after the evaluation. Review it before keeping.", { code: "governance_stale_revision" });
    const now = new Date();
    await tx.update(governanceExperiments).set({ state: "kept", updatedAt: now }).where(eq(governanceExperiments.id, experiment.id));
    const audit = await persistActivity(tx as unknown as Db, {
      companyId: request.companyId, actorType: "user", actorId: by.userId, action: "governance.experiment_kept",
      entityType: "agent", entityId: experiment.agentId,
      details: { experimentId: experiment.id, governanceRequestId: request.id, candidateRevisionId: experiment.candidateRevisionId },
    });
    return { result: { experimentId: experiment.id, state: "kept", candidateRevisionId: experiment.candidateRevisionId },
      publications: [audit.publication] };
  },
};

/** Append a request id to an experiment's request list (deduplicated). */
export async function linkExperimentRequest(tx: Transaction, experimentId: string, requestId: string) {
  await tx.update(governanceExperiments).set({
    requestIds: sql`case when ${governanceExperiments.requestIds} @> ${JSON.stringify([requestId])}::jsonb
      then ${governanceExperiments.requestIds} else ${governanceExperiments.requestIds} || ${JSON.stringify([requestId])}::jsonb end`,
  }).where(eq(governanceExperiments.id, experimentId));
}
