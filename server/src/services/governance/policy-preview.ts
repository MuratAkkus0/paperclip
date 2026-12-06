/**
 * Policy dry-run preview (spec section 14). Read-only: it computes what saveGovernancePolicy would do with the same
 * candidate and expectedRevision, using the selections the save itself uses (reference validation, stale request
 * selection, experiment decisions, stale governed hires), and writes nothing: no revision, no request change, no
 * audit row, no queue notification.
 */
import { and, eq, inArray } from "drizzle-orm";
import { agents, companies, governanceExperiments, governanceRequests, type Db } from "@paperclipai/db";
import {
  DEFAULT_GOVERNANCE_POLICY, governanceHireDisabledReason, governancePolicySchema, type GovernancePolicy, type GovernancePolicyPreview,
  type GovernancePolicyRevisionHistoryEntry,
  governanceCatalogAllowsSkill, governanceCatalogEntryCoversRuntime, governanceCatalogModelKey, governanceModelRuntime,
} from "@paperclipai/shared";
import { canonicalJson } from "@paperclipai/shared/portability-hash";
import { notFound } from "../../errors.js";
import { experimentRollbackOpen } from "./experiment-kinds.js";
import { experimentPendingDecision } from "./experiments.js";
import { selectStaleGovernedHires } from "./hire-kinds.js";
import { assertGovernanceOwner, getGovernancePolicy, governancePolicyReferenceIssues, listGovernancePolicies } from "./policy.js";
import { selectStaleGovernanceRequests } from "./request-invalidation.js";

type Preview = GovernancePolicyPreview;
type Catalog = GovernancePolicy["experiments"];

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Field-level differences: plain objects are walked, arrays and scalars compared whole. Sorted by path. */
export function diffGovernancePolicies(before: unknown, after: unknown, prefix = ""): Preview["changes"] {
  if (isPlainObject(before) && isPlainObject(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap(key => diffGovernancePolicies(before[key], after[key], prefix ? `${prefix}.${key}` : key));
  }
  if (canonicalJson(before ?? null) === canonicalJson(after ?? null)) return [];
  return [{ path: prefix, before: before ?? null, after: after ?? null }];
}

const REVISION_HISTORY_LIMIT = 50;

/**
 * Up to 50 recent policy revisions, newest first, each with its field-level differences from the revision before it
 * (the same diff the dry-run preview uses). Revision 1 is compared with the built-in default policy. One extra row is
 * read so the oldest listed revision also has its predecessor. Read-only.
 */
export async function listGovernancePolicyRevisionHistory(db: Db, companyId: string): Promise<GovernancePolicyRevisionHistoryEntry[]> {
  const rows = await listGovernancePolicies(db, companyId, REVISION_HISTORY_LIMIT + 1);
  return rows.slice(0, REVISION_HISTORY_LIMIT).map((row, index) => {
    const previous = rows[index + 1];
    if (previous && previous.revision === row.revision - 1)
      return { ...row, previousRevision: previous.revision, changes: diffGovernancePolicies(previous.policy, row.policy) };
    if (row.revision === 1)
      return { ...row, previousRevision: 0, changes: diffGovernancePolicies({ ...DEFAULT_GOVERNANCE_POLICY }, row.policy) };
    return { ...row, previousRevision: null, changes: null };
  });
}

const modelKey = governanceCatalogModelKey;

function skillKeys(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(item => typeof item === "string" ? [item]
    : isPlainObject(item) && typeof item.key === "string" ? [item.key] : []);
}

/** True when a model or a skill falls outside the candidate catalog (a re-proposal or re-submit would be refused). */
function outsideCatalog(catalog: Catalog, ref: { adapterType?: unknown; provider?: unknown; acpxAgent?: unknown; model?: unknown; skills: string[] }) {
  const model = typeof ref.model === "string" ? ref.model : undefined;
  if (model === undefined && !ref.skills.length) return false;
  if (!catalog) return true;
  // A request that bound its Runner runtime (worker_hire) is judged for it; one that bound only the adapter type by adapter type.
  const runtime = typeof ref.provider === "string" ? governanceModelRuntime(ref.adapterType, { provider: ref.provider, acpxAgent: ref.acpxAgent }) : null;
  if (model !== undefined && !catalog.allowedModels.some(entry => entry.model === model
    && (runtime ? governanceCatalogEntryCoversRuntime(entry, runtime) : entry.adapterType === ref.adapterType))) return true;
  return ref.skills.some(key => !governanceCatalogAllowsSkill(catalog, key));
}

function requestCatalogConflict(catalog: Catalog, action: string, params: Record<string, unknown>) {
  switch (action) {
    case "agent_set_model": return outsideCatalog(catalog, { adapterType: params.adapterType, model: params.model, skills: [] });
    case "agent_set_skills": return outsideCatalog(catalog, { skills: skillKeys(params.desiredSkills) });
    case "worker_hire":
      return outsideCatalog(catalog, { adapterType: params.adapterType, provider: params.provider, acpxAgent: params.acpxAgent,
        model: params.model, skills: skillKeys(params.desiredSkills) });
    case "experiment_start": {
      const candidate = isPlainObject(params.candidate) ? params.candidate : {};
      return outsideCatalog(catalog, { adapterType: params.adapterType, model: candidate.model, skills: skillKeys(candidate.desiredSkills) });
    }
    default: return false;
  }
}

function effectiveAutoApply(policy: GovernancePolicy) {
  return policy.mode === "policy_autonomy" && !policy.emergencyStop ? [...(policy.autoApply?.kinds ?? [])].sort() : [];
}

function modeEffects(before: GovernancePolicy, after: GovernancePolicy): Preview["mode"]["effects"] {
  const effects: Preview["mode"]["effects"] = [];
  if (before.mode === "disabled" && after.mode !== "disabled") effects.push("governance_enabled");
  if (before.mode !== "disabled" && after.mode === "disabled") effects.push("governance_disabled");
  if (before.mode !== "observe" && after.mode === "observe") effects.push("observe_read_only");
  if (!before.emergencyStop && after.emergencyStop) effects.push("emergency_stop_engaged");
  if (before.emergencyStop && !after.emergencyStop) effects.push("emergency_stop_released");
  // The save wakes objective planners under exactly this condition.
  if (before.mode !== after.mode || before.emergencyStop !== after.emergencyStop) effects.push("objectives_notified");
  const wasOn = before.ownerDecisions?.enabled === true, isOn = after.ownerDecisions?.enabled === true;
  if (!wasOn && isOn) effects.push("owner_decisions_enabled");
  if (wasOn && !isOn) effects.push("owner_decisions_disabled");
  if (wasOn && isOn && before.ownerDecisions?.deciderAgentId !== after.ownerDecisions?.deciderAgentId) effects.push("owner_decisions_decider_changed");
  return effects;
}

export async function previewGovernancePolicy(db: Db, input: {
  companyId: string; userId: string; expectedRevision: number; policy: unknown;
}): Promise<Preview> {
  const { companyId } = input;
  await assertGovernanceOwner(db, companyId, input.userId);
  const [company] = await db.select({ id: companies.id }).from(companies).where(eq(companies.id, companyId));
  if (!company) throw notFound("Company not found");
  const current = await getGovernancePolicy(db, companyId);
  const before = current.policy;
  const nextRevision = current.revision + 1;
  const issues: Preview["issues"] = [];

  const parsed = governancePolicySchema.safeParse(input.policy);
  if (!parsed.success) {
    for (const issue of parsed.error.issues)
      issues.push({ code: "schema", path: issue.path.map(String).join("."), message: issue.message });
  }
  if (current.revision !== input.expectedRevision) {
    issues.push({ code: "stale_revision", path: "expectedRevision",
      message: "Governance policy changed. Reload the latest revision and retry.",
      details: { currentRevision: current.revision } });
  }
  const after = parsed.success ? parsed.data : null;
  if (after) issues.push(...await governancePolicyReferenceIssues(db, companyId, before, after));
  const valid = issues.length === 0;

  const beforeModels = new Map((before.experiments?.allowedModels ?? []).map(entry => [modelKey(entry), entry]));
  const afterModels = new Map((after?.experiments?.allowedModels ?? []).map(entry => [modelKey(entry), entry]));
  const beforeSkills = new Set(before.experiments?.allowedSkillKeys ?? []);
  const afterSkills = new Set(after?.experiments?.allowedSkillKeys ?? []);
  const beforeKinds = new Set(before.autoApply?.kinds ?? []);
  const afterKinds = new Set(after?.autoApply?.kinds ?? []);
  const beforeProtected = new Set(before.protectedAgentIds ?? []);
  const afterProtected = new Set(after?.protectedAgentIds ?? []);
  const protectedAdded = after ? [...afterProtected].filter(id => !beforeProtected.has(id)) : [];
  const protectedRemoved = after ? [...beforeProtected].filter(id => !afterProtected.has(id)) : [];
  const names = new Map<string, string>();
  const nameIds = [...protectedAdded, ...protectedRemoved];
  if (nameIds.length) {
    const rows = await db.select({ id: agents.id, name: agents.name }).from(agents)
      .where(and(eq(agents.companyId, companyId), inArray(agents.id, nameIds)));
    for (const row of rows) names.set(row.id, row.name);
  }
  const named = (ids: string[]) => ids.sort().map(id => ({ id, name: names.get(id) ?? null }));
  const byModel = (left: { adapterType: string; model: string }, right: { adapterType: string; model: string }) =>
    modelKey(left).localeCompare(modelKey(right));

  const preview: Preview = {
    currentRevision: current.revision,
    expectedRevision: input.expectedRevision,
    nextRevision,
    valid,
    issues,
    policy: after,
    changes: after ? diffGovernancePolicies(before, after) : [],
    mode: {
      before: before.mode, after: after?.mode ?? null,
      emergencyStopBefore: before.emergencyStop, emergencyStopAfter: after?.emergencyStop ?? null,
      effects: after ? modeEffects(before, after) : [],
    },
    autoApply: {
      kindsAdded: after ? [...afterKinds].filter(kind => !beforeKinds.has(kind)).sort() : [],
      kindsRemoved: after ? [...beforeKinds].filter(kind => !afterKinds.has(kind)).sort() : [],
      effectiveBefore: effectiveAutoApply(before),
      effectiveAfter: after ? effectiveAutoApply(after) : [],
      dailyLimitBefore: before.autoApply?.dailyLimit ?? null,
      dailyLimitAfter: after?.autoApply?.dailyLimit ?? null,
    },
    catalog: {
      modelsAdded: after ? [...afterModels].filter(([key]) => !beforeModels.has(key)).map(([, entry]) => entry).sort(byModel) : [],
      modelsRemoved: after ? [...beforeModels].filter(([key]) => !afterModels.has(key)).map(([, entry]) => entry).sort(byModel) : [],
      skillsAdded: after ? [...afterSkills].filter(key => !beforeSkills.has(key)).sort() : [],
      skillsRemoved: after ? [...beforeSkills].filter(key => !afterSkills.has(key)).sort() : [],
      maxConcurrentBefore: before.experiments?.maxConcurrent ?? null,
      maxConcurrentAfter: after?.experiments?.maxConcurrent ?? null,
    },
    hire: {
      disabledReasonBefore: governanceHireDisabledReason(before),
      disabledReasonAfter: after ? governanceHireDisabledReason(after) : null,
    },
    protectedAgents: { added: named(protectedAdded), removed: named(protectedRemoved) },
    invalidatedRequests: [],
    experiments: [],
    staleHires: [],
  };
  // A save that would be refused changes nothing, so it closes, re-files and withdraws nothing.
  if (!valid || !after) return preview;

  // The save closes exactly this selection at the new revision.
  const stale = await selectStaleGovernanceRequests(db, companyId, nextRevision);
  const staleIds = stale.map(row => row.id);
  const details = staleIds.length ? await db.select({
    id: governanceRequests.id, action: governanceRequests.action, origin: governanceRequests.origin, targetType: governanceRequests.targetType,
    targetId: governanceRequests.targetId, params: governanceRequests.params,
  }).from(governanceRequests).where(and(eq(governanceRequests.companyId, companyId), inArray(governanceRequests.id, staleIds))) : [];
  const detailById = new Map(details.map(row => [row.id, row]));
  preview.invalidatedRequests = stale.flatMap(row => {
    const detail = detailById.get(row.id);
    if (!detail) return [];
    return [{
      id: row.id, action: detail.action, origin: detail.origin, targetType: detail.targetType, targetId: detail.targetId,
      approvalId: row.approvalId, policyRevision: row.policyRevision, reason: row.reason as "policy_changed" | "expired" | "rejected",
      catalogConflict: requestCatalogConflict(after.experiments, detail.action, detail.params ?? {}),
    }];
  });

  // Experiments: closed start proposals, re-filed or paused decisions (the experiments queue the save wakes), and
  // running experiments whose evaluator goes dormant.
  const closed = new Set(staleIds);
  const decisionsFiled = (after.mode === "approval" || after.mode === "policy_autonomy") && !after.emergencyStop;
  // The re-filed rollback goes through autoApplyAllowed: only eligible here; the candidate-revision and daily-limit
  // checks are decided at save time, so the preview never claims it will be applied.
  const rollbackAutoApply = effectiveAutoApply(after).includes("experiment_rollback");
  const evaluatorDormant = after.mode === "disabled" || after.emergencyStop;
  const experimentRows = await db.select().from(governanceExperiments).where(and(eq(governanceExperiments.companyId, companyId),
    inArray(governanceExperiments.state, ["proposed", "running", "evaluating", "insufficient_evidence", "stopped"])));
  preview.experiments = experimentRows.flatMap(row => {
    const patch = (row.candidatePatch ?? {}) as Record<string, unknown>;
    const catalogConflict = outsideCatalog(after.experiments, { adapterType: row.adapterType, model: patch.model, skills: skillKeys(patch.desiredSkills) });
    const pending = experimentPendingDecision(row);
    let effect: Preview["experiments"][number]["effect"] | null = null;
    if (row.state === "proposed") effect = row.startRequestId && closed.has(row.startRequestId) ? "start_request_closed" : null;
    else if (pending) {
      effect = !decisionsFiled ? "decision_paused"
        : pending === "experiment_rollback" && rollbackAutoApply ? "rollback_auto_apply_eligible" : "decision_refiled";
    }
    else if (row.state === "running") effect = evaluatorDormant ? "evaluation_paused" : catalogConflict ? "catalog_only" : null;
    else if (experimentRollbackOpen(row) && catalogConflict) effect = "catalog_only";
    return effect ? [{ experimentId: row.id, agentId: row.agentId, state: row.state, effect, catalogConflict }] : [];
  }).sort((left, right) => left.experimentId.localeCompare(right.experimentId));

  // Governed hires the post-commit sweep withdraws at the new revision.
  preview.staleHires = (await selectStaleGovernedHires(db, companyId, nextRevision))
    .map(row => ({ requestId: row.requestId, agentId: row.agentId, agentName: row.agentName, policyRevision: row.policyRevision }));
  return preview;
}
