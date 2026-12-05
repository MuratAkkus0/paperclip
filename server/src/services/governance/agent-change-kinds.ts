/**
 * Agent configuration change request kinds (Phase 5 increment A): agent_set_model
 * and agent_set_skills. Both are approval-only: never auto-applicable, and the
 * policy schema refuses them in autoApply. Structural changes are never applied
 * automatically.
 *
 * Who may propose (conservative): the target agent itself or the agent it reports
 * to directly (native reportsTo). Anything else is reported as not found.
 *
 * Bounds (deny by default):
 * - The owner catalog of Phase 4B (policy.experiments.allowedModels / allowedSkillKeys)
 *   bounds both kinds; without it every proposal is refused.
 * - agent_set_model changes only adapterConfig.model, within the same adapter type and
 *   runtime-settings harness (never a provider or adapter switch). The model must also
 *   be offered by the native adapter model list (listAdapterModels); an empty list is a
 *   refusal, not a guess. Agents with any explicit AI connection binding are refused,
 *   because native PATCH validates those through route-local probes.
 * - agent_set_skills sets the complete desired skill set to exact company skill keys
 *   read directly from company_skills (no side effects); restricted, connector and
 *   reserved keys and existing version pins are refused, never silently rewritten.
 * - Refused for terminated, pending-approval, retiring, protected and built-in agents,
 *   while the agent is not lifecycle-ready (a change would re-trigger verification or
 *   setup), while the agent holds a Phase 4B experiment, and unless the latest native
 *   config revision's snapshot equals the live configuration in every field (native
 *   rollback restores the whole snapshot; budget changes, for example, record no revision).
 * - agent_set_skills runs no adapter skill sync (recorded as adapterSync.status 'deferred').
 *
 * Apply goes through the native lifecycle configuration update in the governance
 * transaction with the bound expectedConfigurationRevision and recordRevision
 * { createdByUserId: approver, source: 'governance:request:<id>' }. The result stores
 * the pre and post native revision ids: native rollback to preRevisionId undoes it.
 */
import { and, desc, eq, inArray } from "drizzle-orm";
import { agentConfigRevisions, agents, approvals, companySkills, governanceExperiments, governanceRequests, type Db } from "@paperclipai/db";
import { agentRuntimeSettingsHarness, type GovernancePolicy } from "@paperclipai/shared";
import { canonicalJson } from "@paperclipai/shared/portability-hash";
import {
  PAPERCLIP_OPERATIONAL_SKILL_KEY, readPaperclipSkillSyncPreference, writePaperclipSkillSyncPreference,
} from "@paperclipai/adapter-utils/server-utils";
import { conflict, forbidden, notFound, unprocessable } from "../../errors.js";
import { findActiveServerAdapter, listAdapterModels } from "../../adapters/registry.js";
import { readBuiltInAgentMarker } from "../../lib/built-in-agent-metadata.js";
import { agentConfigurationRevision } from "../../lib/agent-configuration-revision.js";
import { agentRecordQueries, buildConfigSnapshot, configPatchFromSnapshot, containsRedactedMarker } from "../../lib/agent-records.js";
import { persistActivity, type ActivityPublication } from "../activity-log.js";
import { agentAssignmentsClosed } from "../agent-assignability.js";
import { updateAgentConfigurationInTransaction } from "../agent-lifecycle.js";
import { isConnectorSkill } from "../connector-runtime.js";
import { PaperclipRunnerProviderProfileError, resolvePaperclipRunnerProviderProfile } from "../native-runtime/provider-profile.js";
import {
  assertOwnerCanUpdateAgent, experimentRollbackOpen, governanceRequestStillOpen, latestAgentRevisionId, readModel, sessionResetNeeded,
} from "./experiment-kinds.js";
import { prefetchAdapterModels, type KindPrepared } from "./prepared.js";
import type { ApplyBy, KindHandler, StoredRequest, Transaction } from "./request-kinds.js";

type AgentRow = typeof agents.$inferSelect;

/** Adapter types whose model governance may change (same set as Phase 4B experiments). */
const MODEL_ADAPTERS = new Set(["claude_local", "codex_local", "gemini_local", "paperclip_runner"]);

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function configRevision(agent: AgentRow) {
  return `configuration:${agentConfigurationRevision(agent)}`;
}

async function loadAgent(tx: Transaction, companyId: string, agentId: string) {
  const [agent] = await tx.select().from(agents).where(and(eq(agents.companyId, companyId), eq(agents.id, agentId)));
  return agent ?? null;
}

/** The proposer is the agent itself or the agent it reports to directly. */
function assertDirectProposer(proposerId: string, target: AgentRow) {
  if (proposerId !== target.id && target.reportsTo !== proposerId) throw notFound("Agent not found");
}

/** Refuse while the agent holds a Phase 4B experiment (proposed with an open start request, running, evaluating, or candidate live). */
async function assertNoExperimentHold(tx: Transaction, companyId: string, agentId: string) {
  const rows = await tx.select({ row: governanceExperiments, request: governanceRequests, approvalStatus: approvals.status })
    .from(governanceExperiments)
    .leftJoin(governanceRequests, and(eq(governanceRequests.companyId, companyId), eq(governanceRequests.id, governanceExperiments.startRequestId)))
    .leftJoin(approvals, and(eq(approvals.companyId, companyId), eq(approvals.id, governanceRequests.approvalId)))
    .where(and(eq(governanceExperiments.companyId, companyId), eq(governanceExperiments.agentId, agentId)));
  const held = rows.find(({ row, request, approvalStatus }) => experimentRollbackOpen(row) || ["running", "evaluating"].includes(row.state)
    || (row.state === "proposed" && request !== null && governanceRequestStillOpen(request, approvalStatus ?? null)));
  if (held) throw conflict("This agent has an open experiment. Finish or roll it back first.",
    { code: "governance_agent_change_experiment", experimentId: held.row.id });
}

async function assertConfigurableTarget(tx: Transaction, companyId: string, agent: AgentRow, policy: GovernancePolicy) {
  if (agent.status === "terminated" || agent.status === "pending_approval")
    throw conflict(`A ${agent.status.replaceAll("_", " ")} agent cannot be changed by governance.`, { code: "governance_agent_change_state" });
  if (policy.protectedAgentIds?.includes(agent.id))
    throw conflict("The company owner protected this agent from governed changes.", { code: "governance_agent_change_protected" });
  if (readBuiltInAgentMarker(agent.metadata))
    throw conflict("Built-in agents cannot be changed by governance.", { code: "governance_agent_change_protected" });
  if (await agentAssignmentsClosed(tx, companyId, agent.id))
    throw conflict("This agent is retiring.", { code: "governance_agent_change_state" });
  // A configuration change on an agent that is not lifecycle-ready re-triggers native verification, setup or a pause.
  if (agent.lifecycleState !== "ready" || agent.lifecycleHolds.length > 0)
    throw conflict("The agent is not lifecycle-ready; a change now would re-trigger native verification or setup.",
      { code: "governance_agent_change_lifecycle", lifecycleState: agent.lifecycleState });
  await assertNoExperimentHold(tx, companyId, agent.id);
}

function catalogOf(policy: GovernancePolicy) {
  if (!policy.experiments)
    throw forbidden("The company owner has not configured a model and skill catalog.", { code: "governance_agent_change_no_catalog" });
  return policy.experiments;
}

/**
 * The native latest config revision must be a rollback target that restores exactly the live configuration.
 * Native rollback re-applies the whole snapshot (name, role, reportsTo, adapter and runtime config, budget,
 * metadata, ...), and some native writes (for example budget changes) record no revision. So the snapshot the
 * native update would record for the live agent now must equal the latest revision's afterConfig in every field,
 * and must not be redacted. Otherwise rollback to it would also silently revert unrecorded changes. Checked at
 * proposal and again at apply (resolveTarget re-runs in the apply transaction).
 */
async function assertReversibleBaseline(tx: Transaction, agent: AgentRow) {
  const [latest] = await tx.select({ id: agentConfigRevisions.id, afterConfig: agentConfigRevisions.afterConfig }).from(agentConfigRevisions)
    .where(and(eq(agentConfigRevisions.companyId, agent.companyId), eq(agentConfigRevisions.agentId, agent.id)))
    .orderBy(desc(agentConfigRevisions.createdAt), desc(agentConfigRevisions.id)).limit(1);
  if (!latest)
    throw conflict("The agent has no native configuration revision to roll back to. Save its configuration once natively first.",
      { code: "governance_agent_change_not_reversible" });
  const snapshot = record(latest.afterConfig);
  const normalized = agentRecordQueries(tx as unknown as Db).normalizeAgentRow(agent);
  // The same snapshot the native update records (normalized row, sanitized), round-tripped through JSON like jsonb.
  const live = JSON.parse(JSON.stringify(buildConfigSnapshot(normalized))) as Record<string, unknown>;
  const drifted = Object.keys({ ...live, ...snapshot }).filter(key => canonicalJson(live[key] ?? null) !== canonicalJson(snapshot[key] ?? null)).sort();
  if (containsRedactedMarker(snapshot) || drifted.length)
    throw conflict("The agent's latest native revision does not match its live configuration (a change was saved without a revision, "
      + "for example a budget change), so native rollback would also revert that. Save the agent's configuration natively first.",
      { code: "governance_agent_change_not_reversible", revisionId: latest.id, driftedFields: drifted });
  // Both sides above are sanitized, so they can match while the raw configuration differs (a credential-shaped substring
  // is redacted in place, unknown secret_ref fields are dropped). Native rollback writes the stored snapshot as is, so it
  // must reproduce the raw live configuration exactly; otherwise it would write redacted text over the real values.
  let rollbackPatch: Record<string, unknown>;
  try {
    rollbackPatch = configPatchFromSnapshot(snapshot) as Record<string, unknown>;
  } catch {
    throw conflict("The agent's latest native revision cannot be used for native rollback.",
      { code: "governance_agent_change_not_reversible", revisionId: latest.id });
  }
  const raw = JSON.parse(JSON.stringify(normalized)) as Record<string, unknown>;
  const lossy = Object.keys(rollbackPatch)
    .filter(key => canonicalJson(rollbackPatch[key] ?? null) !== canonicalJson(raw[key] ?? null)).sort();
  if (lossy.length)
    throw conflict("Native rollback to the agent's latest revision would not restore its live configuration exactly (the revision stores "
      + "some values redacted or normalized), so this change would not be reversible. Change it natively instead.",
      { code: "governance_agent_change_not_reversible", revisionId: latest.id, lossyFields: lossy });
  return latest.id;
}

/** Native model catalog adapter for this agent (the native models route mapping), or null when unsupported. */
function modelCatalogAdapterType(agent: AgentRow) {
  if (!MODEL_ADAPTERS.has(agent.adapterType)) return null;
  if (agent.adapterType !== "paperclip_runner") return agent.adapterType;
  const config = record(agent.adapterConfig);
  // Only plain ACPX profiles; other providers and Antigravity/Kimi/Copilot have route-only catalogs or checks.
  if (config.provider !== "acpx" || ["antigravity", "kimi", "copilot"].includes(String(config.acpxAgent))) return null;
  return config.acpxAgent === "grok" ? "grok_local" : "claude_local";
}

async function assertModelAllowed(companyId: string, agent: AgentRow, params: Record<string, unknown>, policy: GovernancePolicy,
  prepared: KindPrepared | undefined) {
  const catalog = catalogOf(policy);
  const config = record(agent.adapterConfig);
  const harness = agentRuntimeSettingsHarness(agent.adapterType, config);
  if (params.harness !== harness)
    throw conflict("Governance changes the model within the agent's current harness only; it never switches provider or adapter.",
      { code: "governance_model_harness", currentHarness: harness });
  const catalogType = modelCatalogAdapterType(agent);
  if (!catalogType)
    throw unprocessable(`Governed model changes are not supported for this ${agent.adapterType} agent.`, { code: "governance_model_adapter_unsupported" });
  if (record(agent.runtimeConfig).aiConnection != null)
    throw unprocessable("This agent uses an explicit AI connection binding, which native validation probes route-locally. Change its model natively.",
      { code: "governance_model_connection_binding" });
  const current = readModel(config);
  if (current !== (params.expectedModel ?? null))
    throw conflict("The agent's configured model changed. Read it again before proposing.", { code: "governance_stale_revision", currentModel: current });
  if (params.model === current) throw unprocessable("The model is already configured.", { code: "governance_agent_change_no_change" });
  if (!catalog.allowedModels.some(entry => entry.adapterType === agent.adapterType && entry.model === params.model))
    throw unprocessable("The model is not in the owner's catalog for this adapter type.", { code: "governance_agent_change_catalog", adapterType: agent.adapterType });
  // Agent submissions and owner applies read the list before the transaction (prepare), so discovery never runs under the company lock.
  const offered = (prepared ? prepared.adapterModels.get(catalogType) ?? [] : await listAdapterModels(catalogType))
    .filter(model => !(agent.adapterType === "paperclip_runner" && catalogType === "grok_local" && model.id === "grok-build"));
  if (!offered.length)
    throw unprocessable("The native adapter model list is empty, so the model cannot be verified.", { code: "governance_model_list_unavailable" });
  if (!offered.some(model => model.id === params.model))
    throw unprocessable("The native adapter does not offer this model.", { code: "governance_model_not_offered", adapterType: catalogType });
  if (agent.adapterType === "paperclip_runner") {
    try {
      resolvePaperclipRunnerProviderProfile({ ...config, model: params.model }, { companyId });
    } catch (error) {
      if (error instanceof PaperclipRunnerProviderProfileError) throw unprocessable(error.message, { code: error.code });
      throw error;
    }
  }
  if (sessionResetNeeded(agent, { model: params.model as string }) && params.acknowledgeSessionReset !== true)
    throw unprocessable("Changing a Runner agent's model deletes its task sessions. Set acknowledgeSessionReset.",
      { code: "governance_model_session_reset" });
}

function desiredSkillKeys(adapterConfig: unknown) {
  return readPaperclipSkillSyncPreference(record(adapterConfig)).desiredSkillEntries.map(entry => entry.key).sort();
}

async function assertSkillsAllowed(tx: Transaction, companyId: string, agent: AgentRow, keys: string[], policy: GovernancePolicy) {
  const catalog = catalogOf(policy);
  const harness = agentRuntimeSettingsHarness(agent.adapterType, record(agent.adapterConfig));
  if (["process", "http"].includes(harness))
    throw unprocessable(`Governed skill changes are not supported for ${agent.adapterType} agents.`, { code: "governance_skills_adapter_unsupported" });
  const outside = keys.filter(key => !catalog.allowedSkillKeys.includes(key));
  if (outside.length) throw unprocessable("Every skill must be in the owner's catalog.", { code: "governance_agent_change_catalog", keys: outside });
  const reserved = keys.filter(key => isConnectorSkill(key)
    || (agent.adapterType === "paperclip_runner" && key.trim().toLowerCase() === PAPERCLIP_OPERATIONAL_SKILL_KEY));
  if (reserved.length)
    throw unprocessable("Connector and runtime-managed skills cannot be assigned through governance.", { code: "governance_skills_reserved", keys: reserved });
  // Read the library directly: the native list call can write (bundled skill seeding).
  const found = keys.length ? await tx.select({ key: companySkills.key, accessSourceId: companySkills.accessSourceId }).from(companySkills)
    .where(and(eq(companySkills.companyId, companyId), inArray(companySkills.key, keys))) : [];
  const missing = keys.filter(key => !found.some(row => row.key === key));
  if (missing.length) throw unprocessable("Every skill must be a company skill.", { code: "governance_skills_missing", keys: missing });
  const restricted = found.filter(row => row.accessSourceId !== null).map(row => row.key);
  if (restricted.length)
    throw unprocessable("Restricted-source skills need native authorization; assign them natively.", { code: "governance_skills_restricted", keys: restricted });
  const preference = readPaperclipSkillSyncPreference(record(agent.adapterConfig));
  if (preference.desiredSkillEntries.some(entry => entry.versionId))
    throw unprocessable("The agent has pinned skill versions, which governance would drop. Change its skills natively.",
      { code: "governance_skills_version_pins" });
  if (preference.explicit && canonicalJson(desiredSkillKeys(agent.adapterConfig)) === canonicalJson([...keys].sort()))
    throw unprocessable("These skills are already configured.", { code: "governance_agent_change_no_change" });
}

async function postRevisionId(tx: Transaction, agent: AgentRow, source: string) {
  const [revision] = await tx.select({ id: agentConfigRevisions.id }).from(agentConfigRevisions).where(and(
    eq(agentConfigRevisions.companyId, agent.companyId), eq(agentConfigRevisions.agentId, agent.id), eq(agentConfigRevisions.source, source),
  )).orderBy(desc(agentConfigRevisions.createdAt), desc(agentConfigRevisions.id)).limit(1);
  if (!revision) throw conflict("The native update recorded no configuration change.");
  return revision.id;
}

/** Shared apply: owner checks, native update with the bound revision, pre/post revision ids and audit. */
async function applyAgentChange(tx: Transaction, request: StoredRequest, by: ApplyBy,
  nextAdapterConfig: (agent: AgentRow) => Record<string, unknown>, details: (agent: AgentRow) => Record<string, unknown>) {
  if (by.type !== "user") throw forbidden("Agent configuration changes require an owner apply.");
  const agent = await loadAgent(tx, request.companyId, request.targetId!);
  if (!agent) throw notFound("Agent not found");
  if (configRevision(agent) !== request.expectedRevision)
    throw conflict("The agent's configuration changed since the request was approved.", { code: "governance_stale_revision" });
  await assertOwnerCanUpdateAgent(tx, by, request.companyId, agent.id);
  const preRevisionId = await latestAgentRevisionId(tx, request.companyId, agent.id);
  const source = `governance:request:${request.id}`;
  const publications: ActivityPublication[] = [];
  const txDb = tx as unknown as Db;
  const change = details(agent);
  const updated = await updateAgentConfigurationInTransaction(txDb, publications, agent.id, { adapterConfig: nextAdapterConfig(agent) }, {
    expectedConfigurationRevision: request.params.expectedConfigurationRevision as string,
    recordRevision: { createdByAgentId: null, createdByUserId: by.userId, source },
    claudeLogin: { ownerUserId: by.userId },
  });
  if (!updated) throw notFound("Agent not found");
  const post = await postRevisionId(tx, agent, source);
  publications.push((await persistActivity(txDb, {
    companyId: request.companyId, actorType: "user", actorId: by.userId, action: "agent.updated", entityType: "agent", entityId: agent.id,
    details: { source: "governance", governanceRequestId: request.id, governanceAction: request.action, revisionSource: source,
      requestedByAgentId: request.agentId, preRevisionId, postRevisionId: post, reason: request.params.reason, ...change },
  })).publication);
  return { agent, preRevisionId, postRevisionId: post, source, publications, change };
}

export const agentSetModelHandler: KindHandler<"agent_set_model"> = {
  action: "agent_set_model", targetType: "agent", reversible: true,
  async prepare(db, { companyId }, params) {
    const agent = typeof params.targetAgentId === "string"
      ? await loadAgent(db as unknown as Transaction, companyId, params.targetAgentId) : null;
    const catalogType = agent ? modelCatalogAdapterType(agent) : null;
    return prefetchAdapterModels(catalogType ? [catalogType] : []);
  },
  async resolveTarget(tx, { companyId, agentId, prepared }, params, policy) {
    const agent = await loadAgent(tx, companyId, params.targetAgentId as string);
    if (!agent) throw notFound("Agent not found");
    assertDirectProposer(agentId, agent);
    if (agentConfigurationRevision(agent) !== params.expectedConfigurationRevision)
      throw conflict("The agent's configuration changed. Read it again before proposing.", { code: "governance_stale_revision" });
    await assertConfigurableTarget(tx, companyId, agent, policy);
    await assertModelAllowed(companyId, agent, params, policy, prepared);
    await assertReversibleBaseline(tx, agent);
    return {
      type: "agent", id: agent.id, issueId: null, projectId: null,
      // adapterType is server-derived and bound into the approval.
      params: { targetAgentId: agent.id, harness: params.harness, adapterType: agent.adapterType, model: params.model,
        expectedModel: params.expectedModel ?? null, expectedConfigurationRevision: params.expectedConfigurationRevision, reason: params.reason,
        acknowledgeSessionReset: params.acknowledgeSessionReset === true },
      expectedRevision: configRevision(agent), ownedByRequester: false,
    };
  },
  async currentRevision(tx, companyId, targetId) {
    const agent = await loadAgent(tx, companyId, targetId);
    return agent ? configRevision(agent) : null;
  },
  approvalText: params => ({
    title: "Change one agent's model",
    summary: `On agent ${params.targetAgentId} (${params.adapterType}, harness ${params.harness}), change the model from `
      + `"${params.expectedModel ?? "adapter default"}" to "${params.model}" through the native agent update, at configuration revision `
      + `${String(params.expectedConfigurationRevision).slice(0, 12)}. Nothing else changes. Native config rollback to the pre-change revision undoes it; `
      + "it restores that revision's whole saved configuration, which equals the live configuration at proposal and apply time. "
      + (params.acknowledgeSessionReset ? "Applying deletes this agent's task sessions. " : "")
      + `Reason: ${params.reason}`,
  }),
  // Approval-only. The policy schema also refuses this kind in autoApply.
  autoApplicable: () => false,
  async apply(tx, request, by) {
    const params = request.params;
    const outcome = await applyAgentChange(tx, request, by, agent => ({ ...record(agent.adapterConfig), model: params.model }), agent => ({
      changedKeys: ["adapterConfig.model"], previousModel: readModel(agent.adapterConfig), model: params.model,
      sessionReset: sessionResetNeeded(agent, { model: params.model as string }),
    }));
    return {
      result: { agentId: outcome.agent.id, adapterType: outcome.agent.adapterType, harness: params.harness, ...outcome.change,
        preRevisionId: outcome.preRevisionId, postRevisionId: outcome.postRevisionId, revisionSource: outcome.source, reason: params.reason },
      publications: outcome.publications, lifecycleAgentId: outcome.agent.id,
    };
  },
};

/**
 * Governance never runs an adapter skill sync. The native sync needs the resolved runtime config (secret-bearing
 * env, connector skill entries) that governance does not resolve; a sync over the stored config would describe a
 * different config (for example the server's home directory instead of the agent's). The desired set is stored;
 * runtime skills are prepared at the agent's next run, and the native skills page can sync now.
 */
function adapterSkillSyncStatus(agent: AgentRow) {
  const adapter = findActiveServerAdapter(agent.adapterType);
  return { status: "deferred", nativeSyncAvailable: Boolean(adapter?.syncSkills),
    detail: "Governance stores the desired skills only. Runtime skills are prepared at the agent's next run; use the native skills page to sync now." };
}

export const agentSetSkillsHandler: KindHandler<"agent_set_skills"> = {
  action: "agent_set_skills", targetType: "agent", reversible: true,
  async resolveTarget(tx, { companyId, agentId }, params, policy) {
    const agent = await loadAgent(tx, companyId, params.targetAgentId as string);
    if (!agent) throw notFound("Agent not found");
    assertDirectProposer(agentId, agent);
    if (agentConfigurationRevision(agent) !== params.expectedConfigurationRevision)
      throw conflict("The agent's configuration changed. Read it again before proposing.", { code: "governance_stale_revision" });
    await assertConfigurableTarget(tx, companyId, agent, policy);
    const keys = [...new Set(params.desiredSkills as string[])].sort();
    await assertSkillsAllowed(tx, companyId, agent, keys, policy);
    const preference = readPaperclipSkillSyncPreference(record(agent.adapterConfig));
    await assertReversibleBaseline(tx, agent);
    return {
      type: "agent", id: agent.id, issueId: null, projectId: null,
      params: { targetAgentId: agent.id, adapterType: agent.adapterType, desiredSkills: keys,
        previousSkills: preference.explicit ? desiredSkillKeys(agent.adapterConfig) : null,
        expectedConfigurationRevision: params.expectedConfigurationRevision, reason: params.reason },
      expectedRevision: configRevision(agent), ownedByRequester: false,
    };
  },
  async currentRevision(tx, companyId, targetId) {
    const agent = await loadAgent(tx, companyId, targetId);
    return agent ? configRevision(agent) : null;
  },
  approvalText: params => {
    const previous = params.previousSkills as string[] | null;
    return {
      title: "Change one agent's skills",
      summary: `On agent ${params.targetAgentId} (${params.adapterType}), set the desired company skills from `
        + `${previous ? `[${previous.join(", ")}]` : "the native default selection"} to [${(params.desiredSkills as string[]).join(", ")}] `
        + `through the native agent update, at configuration revision ${String(params.expectedConfigurationRevision).slice(0, 12)}. `
        + "Governance runs no adapter skill sync; the next run prepares the skills natively. "
        + "Native config rollback to the pre-change revision undoes it; it restores that revision's whole saved configuration, "
        + `which equals the live configuration at proposal and apply time. Reason: ${params.reason}`,
    };
  },
  autoApplicable: () => false,
  async apply(tx, request, by) {
    const params = request.params;
    const keys = params.desiredSkills as string[];
    const outcome = await applyAgentChange(tx, request, by, agent => writePaperclipSkillSyncPreference(record(agent.adapterConfig), keys),
      agent => {
        const preference = readPaperclipSkillSyncPreference(record(agent.adapterConfig));
        return { changedKeys: ["adapterConfig.paperclipSkillSync.desiredSkills"],
          previousSkills: preference.explicit ? desiredSkillKeys(agent.adapterConfig) : null, desiredSkills: keys };
      });
    return {
      result: { agentId: outcome.agent.id, adapterType: outcome.agent.adapterType, ...outcome.change,
        preRevisionId: outcome.preRevisionId, postRevisionId: outcome.postRevisionId, revisionSource: outcome.source, reason: params.reason,
        adapterSync: adapterSkillSyncStatus(outcome.agent) },
      publications: outcome.publications, lifecycleAgentId: outcome.agent.id,
    };
  },
};
