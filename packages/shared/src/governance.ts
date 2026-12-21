import { z } from "zod";

export const governanceModeSchema = z.enum(["disabled", "observe", "approval", "policy_autonomy"]);

/** Request kinds an owner may allow to apply without a per-action approval. Narrowing only. */
/**
 * Kinds the owner may pre-authorize in Policy autonomy: every request kind except cancel_provider_recovery, which never
 * needs an approval, and agent_delete, which is permanent and so is always decided (by the owner's decider agent when
 * governance requests are delegated, otherwise by the owner). Nothing is pre-authorized by default; the owner lists what applies without asking, and the catalog,
 * hire caps, protected agents, the daily limit and the emergency stop keep bounding it.
 */
export const GOVERNANCE_AUTO_APPLY_KINDS = [
  "routine_pause", "routine_resume", "routine_set_schedule", "issue_transfer", "agent_soft_retire", "agent_reinstate",
  "experiment_start", "experiment_rollback", "experiment_keep", "lesson_promote", "agent_set_model", "agent_set_skills", "worker_hire",
] as const;
/** Largest rolling 24-hour cap on automatic applies an owner may set. */
export const GOVERNANCE_MAX_AUTO_APPLY_DAILY_LIMIT = 500;
/** Default for policy.proposals.dailyLimitPerAgent: proposals one agent may submit per rolling 24 hours (replays are not counted). */
export const GOVERNANCE_AGENT_DAILY_PROPOSAL_LIMIT = 5;
export const GOVERNANCE_MAX_AGENT_DAILY_PROPOSAL_LIMIT = 500;
/** Default for policy.proposals.expiryHours: how long a request waits for a decision. */
export const GOVERNANCE_DEFAULT_REQUEST_EXPIRY_HOURS = 24;
export const GOVERNANCE_MAX_REQUEST_EXPIRY_HOURS = 720;
/** The effective per-agent daily proposal limit and request lifetime of a policy. */
export function governanceProposalLimits(policy: { proposals?: { dailyLimitPerAgent?: number; expiryHours?: number } }) {
  return {
    dailyLimitPerAgent: policy.proposals?.dailyLimitPerAgent ?? GOVERNANCE_AGENT_DAILY_PROPOSAL_LIMIT,
    expiryHours: policy.proposals?.expiryHours ?? GOVERNANCE_DEFAULT_REQUEST_EXPIRY_HOURS,
  };
}
/** Item kinds an owner may delegate to the decider agent (policy.ownerDecisions.kinds). */
export const GOVERNANCE_OWNER_DECISION_KINDS = [
  "questions", "confirmations", "verdicts", "task_suggestions", "decisions", "governance_requests",
] as const;
export type GovernanceOwnerDecisionKind = (typeof GOVERNANCE_OWNER_DECISION_KINDS)[number];
export const GOVERNANCE_MAX_OWNER_DECISION_WAIT_HOURS = 720;
export const GOVERNANCE_MAX_OWNER_DECISION_WAIT_MINUTES = GOVERNANCE_MAX_OWNER_DECISION_WAIT_HOURS * 60;
/** The effective owner decision delegation settings of a policy (default: off, route at once, every kind). */
export function governanceOwnerDecisionSettings(policy: {
  ownerDecisions?: { enabled?: boolean; deciderAgentId?: string | null; waitMinutes?: number; waitHours?: number; kinds?: readonly GovernanceOwnerDecisionKind[] };
}) {
  return {
    enabled: policy.ownerDecisions?.enabled ?? false,
    deciderAgentId: policy.ownerDecisions?.deciderAgentId ?? null,
    waitMinutes: policy.ownerDecisions?.waitMinutes ?? (policy.ownerDecisions?.waitHours ?? 0) * 60,
    kinds: [...(policy.ownerDecisions?.kinds ?? GOVERNANCE_OWNER_DECISION_KINDS)],
  };
}
/** Default minimum interval between two runs of a governed routine schedule. */
export const GOVERNANCE_DEFAULT_MIN_SCHEDULE_INTERVAL_MINUTES = 15;
/** Default rolling 24-hour cap on automatically applied governance requests per company. */
export const GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT = 3;
/** Most agents an owner may mark as protected from governed soft retirement. */
export const GOVERNANCE_MAX_PROTECTED_AGENTS = 50;
/** Default and largest company limit on running or evaluating governed experiments. */
export const GOVERNANCE_DEFAULT_EXPERIMENTS_MAX_CONCURRENT = 1;
/**
 * Recovery configuration bounds (spec 9.5). Failure classes are the native provider-failure categories that native
 * provider-limit recovery handles at all (LIMIT_CATEGORIES); overloaded, model_unavailable and the rest are never
 * retried automatically natively, so they cannot be allowed here. Attempts and age never exceed the native bounds:
 * 3 automatic Retries in a row (MAX_AUTOMATIC_RESUMES) and 216 hours (8-day maximum automatic wait plus the 24-hour
 * stale-reset bound).
 */
export const GOVERNANCE_RECOVERY_FAILURE_CLASSES = ["quota_exhausted", "rate_limit"] as const;
export const GOVERNANCE_RECOVERY_MAX_ATTEMPTS = 3;
export const GOVERNANCE_RECOVERY_MAX_AGE_HOURS = 216;
export const GOVERNANCE_RECOVERY_MAX_JITTER_SECONDS = 300;
export const GOVERNANCE_RECOVERY_MAX_BACKOFF_CEILING_SECONDS = 3600;
export const GOVERNANCE_MAX_EXPERIMENTS_CONCURRENT = 3;

/**
 * Runner profiles governance works with (model changes, experiments and hires), with the native adapter whose model
 * list verifies a model (the native models route mapping). Other providers and ACP harnesses have route-only
 * catalogs or checks and are refused.
 */
export const GOVERNANCE_HIRE_RUNNER_PROFILES = [
  { provider: "acpx", acpxAgent: "claude", modelAdapterType: "claude_local", label: "Claude" },
  { provider: "acpx", acpxAgent: "grok", modelAdapterType: "grok_local", label: "Grok" },
  { provider: "codex", acpxAgent: null, modelAdapterType: "codex_local", label: "Codex" },
  { provider: "opencode", acpxAgent: null, modelAdapterType: "opencode_local", label: "OpenCode" },
] as const;
export type GovernanceHireRunnerProfile = (typeof GOVERNANCE_HIRE_RUNNER_PROFILES)[number];
/** The governed runner profile for a provider and ACP harness, or null when governance cannot hire into it. */
export function governanceHireRunnerProfile(provider: unknown, acpxAgent: unknown): GovernanceHireRunnerProfile | null {
  return GOVERNANCE_HIRE_RUNNER_PROFILES.find(profile => profile.provider === provider
    && (profile.acpxAgent === null || profile.acpxAgent === (acpxAgent ?? "claude"))) ?? null;
}

/** Native adapters whose configured model governance may change or experiment with (not a Runner provider). */
export const GOVERNANCE_MODEL_ADAPTER_TYPES = ["claude_local", "codex_local", "gemini_local"] as const;

/**
 * How an agent runs, as far as governance and the model catalog care: a native adapter, or one provider inside the
 * Paperclip Runner adapter. Every governed model decision (agent_set_model, experiment_start, worker_hire) names
 * one, and the same rules judge a model for it: owner catalog, native model list, AI connection.
 */
export interface GovernanceModelRuntime {
  adapterType: string;
  /** Runner provider and ACP harness; both null for a native adapter. */
  provider: string | null;
  acpxAgent: string | null;
  /** The native adapter whose model list offers this runtime's models. */
  modelAdapterType: string;
}

/** The governed runtime of an adapter type and adapter configuration, or null when governance does not handle it. */
export function governanceModelRuntime(adapterType: unknown, adapterConfig: unknown): GovernanceModelRuntime | null {
  if (adapterType === "paperclip_runner") {
    const config = adapterConfig && typeof adapterConfig === "object" ? adapterConfig as Record<string, unknown> : {};
    const profile = governanceHireRunnerProfile(config.provider, config.acpxAgent);
    return profile ? { adapterType, provider: profile.provider, acpxAgent: profile.acpxAgent, modelAdapterType: profile.modelAdapterType } : null;
  }
  return typeof adapterType === "string" && (GOVERNANCE_MODEL_ADAPTER_TYPES as readonly string[]).includes(adapterType)
    ? { adapterType, provider: null, acpxAgent: null, modelAdapterType: adapterType } : null;
}

/** One owner-approved model: experiments may switch an agent of this adapter type to this model only. */
export const governanceExperimentModelSchema = z.object({
  adapterType: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(200),
  /**
   * paperclip_runner entries only: the Runner provider (and ACP harness) the model is allowed for. Absent on a
   * Runner entry (catalogs saved before runtimes): allowed for every Runner runtime whose native list offers it.
   */
  provider: z.string().trim().min(1).max(64).optional(),
  acpxAgent: z.string().trim().min(1).max(64).optional(),
}).strict().superRefine((entry, ctx) => {
  if (entry.provider !== undefined && entry.adapterType !== "paperclip_runner")
    ctx.addIssue({ code: "custom", path: ["provider"], message: "Only a paperclip_runner entry names a provider." });
  if (entry.acpxAgent !== undefined && entry.provider === undefined)
    ctx.addIssue({ code: "custom", path: ["acpxAgent"], message: "acpxAgent needs a provider." });
});
export type GovernanceCatalogModel = z.infer<typeof governanceExperimentModelSchema>;

/** Identity of one catalog entry: adapter type, Runner runtime (when named) and model. */
export function governanceCatalogModelKey(entry: { adapterType: string; model: string; provider?: string | null; acpxAgent?: string | null }) {
  return [entry.adapterType, entry.provider ?? "", entry.acpxAgent ?? "", entry.model].join("\u0000");
}

/** True when a catalog entry covers this runtime: same adapter type and, when the entry names a Runner runtime, that one. */
export function governanceCatalogEntryCoversRuntime(entry: GovernanceCatalogModel,
  runtime: Pick<GovernanceModelRuntime, "adapterType" | "provider" | "acpxAgent">) {
  if (entry.adapterType !== runtime.adapterType) return false;
  if (entry.provider === undefined) return true;
  const named = governanceHireRunnerProfile(entry.provider, entry.acpxAgent);
  return named !== null && named.provider === runtime.provider && named.acpxAgent === runtime.acpxAgent;
}

/** True when the owner catalog allows this model for this runtime. */
export function governanceCatalogAllowsModel(models: readonly GovernanceCatalogModel[],
  runtime: Pick<GovernanceModelRuntime, "adapterType" | "provider" | "acpxAgent">, model: unknown) {
  return models.some(entry => entry.model === model && governanceCatalogEntryCoversRuntime(entry, runtime));
}

/**
 * Owner catalog for governed experiments. Without it every experiment_start is
 * refused. Candidates may only change the configured model (to an entry for the
 * agent's adapter type) and/or the desired company skills (to listed keys).
 */
export const governanceExperimentPolicySchema = z.object({
  maxConcurrent: z.number().int().min(1).max(GOVERNANCE_MAX_EXPERIMENTS_CONCURRENT).optional(),
  allowedModels: z.array(governanceExperimentModelSchema).max(50),
  allowedSkillKeys: z.array(z.string().trim().min(1).max(200)).max(100),
  /**
   * When true, every skill of the company library is allowed, including skills added later; allowedSkillKeys is
   * then not consulted. The per-kind refusals (connector, restricted-source, runtime-managed skills) still apply.
   */
  allowAllSkills: z.boolean().optional(),
}).strict();

/** True when the owner catalog allows this skill key: listed, or the catalog allows every company skill. */
export function governanceCatalogAllowsSkill(catalog: { allowedSkillKeys: readonly string[]; allowAllSkills?: boolean }, key: string) {
  return catalog.allowAllSkills === true || catalog.allowedSkillKeys.includes(key);
}

/**
 * Adapter types a governed worker_hire may create (Phase 5B). claude_local and gemini_local need no route-only
 * defaults. paperclip_runner is hired by runtime profile (GOVERNANCE_HIRE_RUNNER_PROFILES): the worker takes the
 * inheritable runner settings and the AI connection of a working company agent that already uses the same profile
 * (the native inheritRuntimeFrom rules), so governance invents no connection or environment. codex_local
 * (sandbox-bypass default, per-agent CODEX_HOME isolation), process/http (host commands) and every other adapter
 * are refused.
 */
export const GOVERNANCE_HIRE_ADAPTER_TYPES = ["claude_local", "gemini_local", "paperclip_runner"] as const;
/**
 * Roles a governed worker_hire may use. "ceo" is never allowed: the native permission normalization keeps
 * hiring authority on a CEO row unless a Board denial is recorded, so canCreateAgents: false would not hold.
 */
export const GOVERNANCE_HIRE_ROLES = [
  "cto", "cmo", "cfo", "security", "engineer", "designer", "pm", "qa", "devops", "researcher", "general",
] as const;
/** Largest monthly budget cap an owner may set for one governed hire (cents). */
export const GOVERNANCE_HIRE_MAX_BUDGET_CENTS = 10_000_000;
/** Default rolling 24-hour cap on applied governed hires per company. */
export const GOVERNANCE_DEFAULT_HIRE_DAILY_LIMIT = 1;

/**
 * Owner caps for governed worker creation (Phase 5B). Missing, or maxActiveGovernedWorkers 0, means hiring
 * through governance is refused. Model and skills come from the experiments catalog.
 */
export const governanceHirePolicySchema = z.object({
  /** Governed workers (created by an applied worker_hire, not terminated) that may exist at once. 0 disables hiring. */
  maxActiveGovernedWorkers: z.number().int().min(0).max(50),
  /** Largest monthly budget one governed hire may carry. Positive: a zero agent budget means no cap natively. */
  maxMonthlyBudgetCents: z.number().int().positive().max(GOVERNANCE_HIRE_MAX_BUDGET_CENTS),
  allowedAdapterTypes: z.array(z.enum(GOVERNANCE_HIRE_ADAPTER_TYPES)).max(GOVERNANCE_HIRE_ADAPTER_TYPES.length),
  allowedRoles: z.array(z.enum(GOVERNANCE_HIRE_ROLES)).max(GOVERNANCE_HIRE_ROLES.length),
  /** Applied governed hires per rolling 24 hours (default 1). */
  maxHiresPerDay: z.number().int().min(1).max(10).optional(),
}).strict();

/** Phase 5C before/after measurement defaults: equal windows each side of a change, minus 12 hours each side (24 hours around it). */
export const GOVERNANCE_EVOLUTION_DEFAULT_WINDOW_DAYS = 7;
export const GOVERNANCE_EVOLUTION_MAX_WINDOW_DAYS = 30;
export const GOVERNANCE_EVOLUTION_EXCLUSION_HOURS = 12;

/**
 * Owner settings for the read-only Phase 5C measurement and recommendations. Optional; defaults are the
 * performance registry minimum sample (10 runs) and 7-day windows. Read-only: changes nothing natively.
 */
export const governanceEvolutionPolicySchema = z.object({
  /** Runs each side of a change (and per recommendation cohort) below which results are insufficient_sample. */
  minSample: z.number().int().min(5).max(1000).optional(),
  /** Length of each before/after window in days. */
  measurementWindowDays: z.number().int().min(1).max(GOVERNANCE_EVOLUTION_MAX_WINDOW_DAYS).optional(),
}).strict();

/** Most required functional coverage entries, and agents or roles per entry. */
export const GOVERNANCE_MAX_REQUIRED_COVERAGE = 20;
export const GOVERNANCE_MAX_COVERAGE_MEMBERS = 50;

/** One required functional coverage entry (spec 7). At least one agent id or role. */
export const governanceRequiredCoverageEntrySchema = z.object({
  label: z.string().trim().min(1).max(60),
  agentIds: z.array(z.uuid()).max(GOVERNANCE_MAX_COVERAGE_MEMBERS).optional(),
  roles: z.array(z.string().trim().min(1).max(32)).max(GOVERNANCE_MAX_COVERAGE_MEMBERS).optional(),
}).strict().superRefine((entry, ctx) => {
  if (!entry.agentIds?.length && !entry.roles?.length)
    ctx.addIssue({ code: "custom", path: ["agentIds"], message: "A coverage entry needs at least one agent or role." });
  if (entry.agentIds && new Set(entry.agentIds).size !== entry.agentIds.length)
    ctx.addIssue({ code: "custom", path: ["agentIds"], message: "Each agent may be listed once." });
  if (entry.roles && new Set(entry.roles).size !== entry.roles.length)
    ctx.addIssue({ code: "custom", path: ["roles"], message: "Each role may be listed once." });
});
export type GovernanceRequiredCoverageEntry = z.infer<typeof governanceRequiredCoverageEntrySchema>;

/** Most per-kind rules in policy.requestKinds (bounded above the registered kind count). */
export const GOVERNANCE_MAX_REQUEST_KIND_RULES = 32;
/** Most requester roles one policy.requestKinds rule may list. */
export const GOVERNANCE_MAX_REQUEST_KIND_ROLES = 20;
/** Refusal (403) when the owner disabled a request kind in policy.requestKinds. */
export const GOVERNANCE_KIND_NOT_ALLOWED_CODE = "governance_kind_not_allowed";
/** Refusal (403) when policy.requestKinds limits a kind to native roles the requesting agent does not hold. */
export const GOVERNANCE_REQUESTER_ROLE_NOT_ALLOWED_CODE = "governance_requester_role_not_allowed";

/**
 * Owner rule for one request kind (spec 5.1: allowed action kinds, authorized requester roles). Both fields optional:
 * allowed false refuses agent proposals of the kind; a non-empty requesterRoles list narrows who may propose it to
 * agents whose native role equals one of the entries (exact, like requiredCoverage roles). It never widens the
 * proposer scope enforced per target.
 */
export const governanceRequestKindRuleSchema = z.object({
  allowed: z.boolean().optional(),
  requesterRoles: z.array(z.string().trim().min(1).max(32)).max(GOVERNANCE_MAX_REQUEST_KIND_ROLES).optional(),
}).strict().superRefine((rule, ctx) => {
  if (rule.requesterRoles && new Set(rule.requesterRoles).size !== rule.requesterRoles.length)
    ctx.addIssue({ code: "custom", path: ["requesterRoles"], message: "Each role may be listed once." });
});
export type GovernanceRequestKindRule = z.infer<typeof governanceRequestKindRuleSchema>;

/**
 * Why policy.requestKinds refuses an agent proposal of `kind` from an agent with native role `requesterRole`, or
 * null. Absent field or absent kind: null (no rule). Keys are checked against the registered kinds on save.
 */
export function governanceRequestKindRefusal(policy: { requestKinds?: Record<string, GovernanceRequestKindRule> },
  kind: string, requesterRole: string | null | undefined) {
  const rule = policy.requestKinds && Object.prototype.hasOwnProperty.call(policy.requestKinds, kind) ? policy.requestKinds[kind] : undefined;
  if (!rule) return null;
  if (rule.allowed === false) return GOVERNANCE_KIND_NOT_ALLOWED_CODE;
  if (rule.requesterRoles?.length && !(requesterRole && rule.requesterRoles.includes(requesterRole)))
    return GOVERNANCE_REQUESTER_ROLE_NOT_ALLOWED_CODE;
  return null;
}

export const governancePolicySchema = z.object({
  schemaVersion: z.literal(1),
  mode: governanceModeSchema,
  emergencyStop: z.boolean(),
  recovery: z.object({
    graceSeconds: z.number().int().min(0).max(900),
    dailyLimit: z.number().int().min(1).max(50),
    minSpacingSeconds: z.number().int().min(0).max(300).optional(),
    /** Agents whose tasks governance never retries automatically (manual Retry stays). Company agents, checked on save. */
    excludedAgentIds: z.array(z.uuid()).max(GOVERNANCE_MAX_PROTECTED_AGENTS).optional(),
    /** Native provider failure categories that may be retried automatically; absent = every class native recovery handles. */
    allowedFailureClasses: z.array(z.enum(GOVERNANCE_RECOVERY_FAILURE_CLASSES)).min(1)
      .max(GOVERNANCE_RECOVERY_FAILURE_CLASSES.length).optional(),
    /** Automatic Retries in a row for one task without a successful run (native cap 3). */
    maxAttemptsPerIncident: z.number().int().min(1).max(GOVERNANCE_RECOVERY_MAX_ATTEMPTS).optional(),
    /** Hours after the provider failure past which no automatic Retry is requested (native bound 216). */
    maxRecoveryAgeHours: z.number().int().min(1).max(GOVERNANCE_RECOVERY_MAX_AGE_HOURS).optional(),
    /** Enables exponential backoff: grace doubled per attempt, capped at this many seconds after reset, then jitter added. */
    backoffCeilingSeconds: z.number().int().min(0).max(GOVERNANCE_RECOVERY_MAX_BACKOFF_CEILING_SECONDS).optional(),
    /** Deterministic extra wait (0..N seconds, hashed from incident and attempt). 0 or absent = no jitter. */
    jitterSeconds: z.number().int().min(0).max(GOVERNANCE_RECOVERY_MAX_JITTER_SECONDS).optional(),
  }).strict().optional(),
  /** Governed routine changes. The schedule floor applies to every governed schedule change. */
  routines: z.object({
    minScheduleIntervalMinutes: z.number().int().min(5).max(1440),
  }).strict().optional(),
  /**
   * Agents that governed soft retirement must refuse. Owner-edited; each id must
   * be an agent of the company (checked when the policy is saved).
   */
  protectedAgentIds: z.array(z.uuid()).max(GOVERNANCE_MAX_PROTECTED_AGENTS).optional(),
  /** Policy autonomy only: kinds applied without a native approval, under a daily company cap. */
  autoApply: z.object({
    kinds: z.array(z.enum(GOVERNANCE_AUTO_APPLY_KINDS)).min(1).max(GOVERNANCE_AUTO_APPLY_KINDS.length),
    dailyLimit: z.number().int().min(1).max(GOVERNANCE_MAX_AUTO_APPLY_DAILY_LIMIT).optional(),
  }).strict().optional(),
  /** Agent proposal limits. Absent fields keep the defaults (5 proposals per agent per day, 24 hours to expiry). */
  proposals: z.object({
    /** Most proposals one agent may submit per rolling 24 hours. */
    dailyLimitPerAgent: z.number().int().min(1).max(GOVERNANCE_MAX_AGENT_DAILY_PROPOSAL_LIMIT).optional(),
    /** Hours a request waits for a decision before it expires. */
    expiryHours: z.number().int().min(1).max(GOVERNANCE_MAX_REQUEST_EXPIRY_HOURS).optional(),
  }).strict().optional(),
  /**
   * Owner catalog and limits for governed experiments (Phase 4B). The same catalog (allowedModels,
   * allowedSkillKeys) also bounds the approval-gated agent_set_model and agent_set_skills kinds (Phase 5A).
   */
  experiments: governanceExperimentPolicySchema.optional(),
  /** Owner caps for the approval-gated worker_hire kind (Phase 5B); model and skills come from `experiments`. */
  hire: governanceHirePolicySchema.optional(),
  /** Read-only measurement settings for organizational history and recommendations (Phase 5C). */
  evolution: governanceEvolutionPolicySchema.optional(),
  /**
   * Required functional coverage (spec 7), e.g. planning, execution, verification. Governed soft retirement refuses
   * (governance_required_coverage) when it would leave an entry with no other non-retiring agent that can run work.
   * Absent: no coverage rule. Each entry names agents, roles, or both; an agent covers an entry when it is listed
   * or has a listed native role.
   */
  requiredCoverage: z.array(governanceRequiredCoverageEntrySchema).max(GOVERNANCE_MAX_REQUIRED_COVERAGE).optional(),
  /**
   * Per-kind owner rules for agent proposals (spec 5.1), keyed by registered request kind (unknown keys are refused
   * with 422 on save). Absent field or absent kind: unchanged behaviour. Applies to agent-origin requests at submit,
   * check and apply; system-origin requests (experiment evaluator, owner stop) are not subject to it.
   */
  requestKinds: z.record(z.string().min(1).max(64), governanceRequestKindRuleSchema).optional(),
  /**
   * Owner decision delegation: a decider agent answers questions, confirmations, verdicts, task suggestions and
   * decision cards on the owner's behalf (it may hand an item back). Absent or disabled: the owner decides everything.
   * The decider must be an agent of the company (checked on save).
   */
  ownerDecisions: z.object({
    enabled: z.boolean().default(false),
    deciderAgentId: z.uuid().nullable().default(null),
    /** Minutes the owner gets first; 0 routes at once. */
    waitMinutes: z.number().int().min(0).max(GOVERNANCE_MAX_OWNER_DECISION_WAIT_MINUTES).optional(),
    /** Legacy policy revisions store the wait in whole hours. */
    waitHours: z.number().int().min(0).max(GOVERNANCE_MAX_OWNER_DECISION_WAIT_HOURS).optional(),
    kinds: z.array(z.enum(GOVERNANCE_OWNER_DECISION_KINDS)).min(1).default([...GOVERNANCE_OWNER_DECISION_KINDS]),
  }).strict().optional(),
}).strict().superRefine((policy, ctx) => {
  if (policy.ownerDecisions?.enabled && !policy.ownerDecisions.deciderAgentId) {
    ctx.addIssue({ code: "custom", path: ["ownerDecisions", "deciderAgentId"], message: "A decider agent is required when owner decision delegation is enabled." });
  }
  if (policy.ownerDecisions && new Set(policy.ownerDecisions.kinds).size !== policy.ownerDecisions.kinds.length) {
    ctx.addIssue({ code: "custom", path: ["ownerDecisions", "kinds"], message: "Each kind may be listed once." });
  }
  if (policy.requestKinds && Object.keys(policy.requestKinds).length > GOVERNANCE_MAX_REQUEST_KIND_RULES) {
    ctx.addIssue({ code: "custom", path: ["requestKinds"], message: `At most ${GOVERNANCE_MAX_REQUEST_KIND_RULES} kinds may be listed.` });
  }
  if (policy.autoApply && policy.mode !== "policy_autonomy") {
    ctx.addIssue({ code: "custom", path: ["autoApply"], message: "Automatic apply is accepted only in Policy autonomy mode." });
  }
  if (policy.autoApply && new Set(policy.autoApply.kinds).size !== policy.autoApply.kinds.length) {
    ctx.addIssue({ code: "custom", path: ["autoApply", "kinds"], message: "Each kind may be listed once." });
  }
  if (policy.protectedAgentIds && new Set(policy.protectedAgentIds).size !== policy.protectedAgentIds.length) {
    ctx.addIssue({ code: "custom", path: ["protectedAgentIds"], message: "Each agent may be listed once." });
  }
  const models = policy.experiments?.allowedModels.map(governanceCatalogModelKey) ?? [];
  if (new Set(models).size !== models.length) {
    ctx.addIssue({ code: "custom", path: ["experiments", "allowedModels"], message: "Each adapter type, runtime and model may be listed once." });
  }
  const skills = policy.experiments?.allowedSkillKeys ?? [];
  if (new Set(skills).size !== skills.length) {
    ctx.addIssue({ code: "custom", path: ["experiments", "allowedSkillKeys"], message: "Each skill may be listed once." });
  }
  if (policy.hire && new Set(policy.hire.allowedAdapterTypes).size !== policy.hire.allowedAdapterTypes.length) {
    ctx.addIssue({ code: "custom", path: ["hire", "allowedAdapterTypes"], message: "Each adapter type may be listed once." });
  }
  if (policy.hire && new Set(policy.hire.allowedRoles).size !== policy.hire.allowedRoles.length) {
    ctx.addIssue({ code: "custom", path: ["hire", "allowedRoles"], message: "Each role may be listed once." });
  }
  const recovery = policy.recovery;
  if (recovery?.excludedAgentIds && new Set(recovery.excludedAgentIds).size !== recovery.excludedAgentIds.length) {
    ctx.addIssue({ code: "custom", path: ["recovery", "excludedAgentIds"], message: "Each agent may be listed once." });
  }
  if (recovery?.allowedFailureClasses && new Set(recovery.allowedFailureClasses).size !== recovery.allowedFailureClasses.length) {
    ctx.addIssue({ code: "custom", path: ["recovery", "allowedFailureClasses"], message: "Each failure class may be listed once." });
  }
  if (recovery?.backoffCeilingSeconds !== undefined && recovery.backoffCeilingSeconds < recovery.graceSeconds) {
    ctx.addIssue({ code: "custom", path: ["recovery", "backoffCeilingSeconds"], message: "The backoff ceiling may not be shorter than the grace period." });
  }
  const coverageLabels = (policy.requiredCoverage ?? []).map(entry => entry.label.toLowerCase());
  if (new Set(coverageLabels).size !== coverageLabels.length) {
    ctx.addIssue({ code: "custom", path: ["requiredCoverage"], message: "Each coverage label may be listed once." });
  }
});

export const updateGovernancePolicySchema = z.object({
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  policy: governancePolicySchema,
}).strict();

export type GovernancePolicy = z.infer<typeof governancePolicySchema>;

/**
 * Why governed hiring (worker_hire) is refused under this policy, or null when it is enabled. The single
 * rule the server enforces (hireCaps) and the UI and coverage report display:
 * - "hire_caps": no policy.hire, maxActiveGovernedWorkers 0, or no allowed adapter types or roles;
 * - "catalog": no model and skill catalog (policy.experiments).
 */
export function governanceHireDisabledReason(policy: Pick<GovernancePolicy, "hire" | "experiments">): "hire_caps" | "catalog" | null {
  const hire = policy.hire;
  if (!hire || hire.maxActiveGovernedWorkers < 1 || !hire.allowedAdapterTypes.length || !hire.allowedRoles.length) return "hire_caps";
  if (!policy.experiments) return "catalog";
  return null;
}

export const DEFAULT_GOVERNANCE_POLICY: Readonly<GovernancePolicy> = Object.freeze({
  schemaVersion: 1,
  mode: "disabled",
  emergencyStop: false,
});

export const governancePolicyRevisionSchema = z.object({
  revision: z.number().int().nonnegative(),
  policy: governancePolicySchema,
  authorizedBy: z.string().nullable(),
  authorizedAt: z.string().datetime().nullable(),
});

/** One field-level policy difference (dotted path; arrays and scalars compared whole). */
export const governancePolicyChangeSchema = z.object({ path: z.string(), before: z.unknown(), after: z.unknown() });

/**
 * A policy revision with its field-level differences from the revision before it (revision 1 is compared with the
 * built-in default policy). previousRevision is null only when the earlier revision was not loaded.
 */
export const governancePolicyRevisionHistoryEntrySchema = governancePolicyRevisionSchema.extend({
  previousRevision: z.number().int().nonnegative().nullable(),
  changes: z.array(governancePolicyChangeSchema).nullable(),
});

export const governanceRecoveryIncidentSchema = z.object({
  id: z.uuid(),
  issueId: z.uuid(),
  runId: z.uuid().nullable(),
  kind: z.literal("native_provider_usage_limit"),
  state: z.string(),
  /** The failed run's native error code (its error class); null when the run is gone. */
  errorCode: z.string().nullable(),
  /** Native recovery action attempt counters. maxAttempts is null when native recovery sets no cap. */
  attemptCount: z.number().int().nonnegative(),
  maxAttempts: z.number().int().nullable(),
  lastAttemptAt: z.string().datetime().nullable(),
  resetAt: z.string().datetime().nullable(),
  resetSource: z.enum(["provider", "estimated", "unknown"]),
  automatic: z.boolean(),
  /**
   * When the automatic Retry is due: the reset plus the company recovery grace (Policy autonomy bounded recovery),
   * else the reset itself. Null when no automatic Retry is pending or the reset is unknown.
   */
  nextRetryAt: z.string().datetime().nullable(),
  nextRetryBasis: z.enum(["provider_reset", "reset_plus_grace"]).nullable(),
  retryRequestId: z.uuid().nullable(),
  /** Native wakeup queue status of the requested Retry, and the status of the run it started. */
  retryState: z.string().nullable(),
  retryRunId: z.uuid().nullable(),
  retryRunStatus: z.string().nullable(),
  /** The recorded automatic recovery outcome (requested, not_requested, cancelled) and its reason. Null while waiting. */
  outcome: z.object({ state: z.string(), reason: z.string().nullable(), decidedAt: z.string().nullable() }).nullable(),
  /**
   * Policy recovery configuration (spec 9.5), present only when the owner set one of its optional fields: the
   * deterministic wait after reset governance adds for the next attempt (grace, backoff and jitter), and the reason
   * governance will refuse the pending automatic Retry (excluded agent or attempts/age caps), else null.
   */
  policyDelaySeconds: z.number().int().nonnegative().nullable().optional(),
  policyRefusal: z.string().nullable().optional(),
  nextAction: z.string(),
  updatedAt: z.string().datetime(),
});

export type GovernancePolicyRevision = z.infer<typeof governancePolicyRevisionSchema>;
export type GovernancePolicyChange = z.infer<typeof governancePolicyChangeSchema>;
export type GovernancePolicyRevisionHistoryEntry = z.infer<typeof governancePolicyRevisionHistoryEntrySchema>;
export type GovernanceRecoveryIncident = z.infer<typeof governanceRecoveryIncidentSchema>;

export const GOVERNANCE_REQUEST_ACTIONS = [
  "cancel_provider_recovery", "routine_pause", "routine_resume", "routine_set_schedule", "issue_transfer",
  "agent_soft_retire", "agent_reinstate", "experiment_start", "experiment_rollback", "experiment_keep", "lesson_promote",
  "agent_set_model", "agent_set_skills", "worker_hire", "agent_delete",
] as const;
export const governanceRequestActionSchema = z.enum(GOVERNANCE_REQUEST_ACTIONS);

/**
 * Fixed risk class per request kind, for owner display. low: reversible and eligible for policy pre-authorization;
 * medium: reversible through a native restore or rollback, approval required; high: not automatically reversible.
 * `reversible` equals the server kind handler's flag (checked by a server test).
 */
export const GOVERNANCE_REQUEST_RISK: Readonly<Record<(typeof GOVERNANCE_REQUEST_ACTIONS)[number], {
  risk: "low" | "medium" | "high"; reversible: boolean; note: string;
}>> = Object.freeze({
  cancel_provider_recovery: { risk: "low", reversible: false, note: "Only stops one automatic retry; manual Retry stays available on the task." },
  routine_pause: { risk: "low", reversible: true, note: "Undo by restoring the routine's previous native revision." },
  routine_resume: { risk: "medium", reversible: true, note: "Undo by restoring the routine's previous native revision." },
  routine_set_schedule: { risk: "medium", reversible: true, note: "Undo by restoring the routine's previous native revision." },
  issue_transfer: { risk: "high", reversible: false, note: "Not automatically reversible; transfer the task back natively." },
  agent_soft_retire: { risk: "medium", reversible: true, note: "Reversible through reinstatement." },
  agent_reinstate: { risk: "high", reversible: false, note: "Reopens new assignments; retire again to undo." },
  experiment_start: { risk: "medium", reversible: true, note: "Rolled back to the recorded baseline when the experiment ends or is stopped." },
  experiment_rollback: { risk: "low", reversible: true, note: "Restores the experiment's recorded baseline." },
  experiment_keep: { risk: "high", reversible: false, note: "Keeps the candidate configuration; change the agent natively to undo." },
  lesson_promote: { risk: "medium", reversible: true, note: "Reversible by superseding or rejecting the lesson." },
  agent_set_model: { risk: "medium", reversible: true, note: "Undo with the native configuration revision rollback." },
  agent_set_skills: { risk: "medium", reversible: true, note: "Undo with the native configuration revision rollback." },
  worker_hire: { risk: "high", reversible: false, note: "Creates an agent; reject the native hire or terminate the agent natively." },
  agent_delete: { risk: "high", reversible: false, note: "Terminates and permanently deletes the agent. Never applied without a decision." },
});

/** Why a governance request closed without being applied. */
export const GOVERNANCE_REQUEST_CLOSE_REASONS = [
  "expired", "policy_changed", "stale_revision", "rejected", "approval_cancelled", "superseded",
] as const;
export const governanceRequestTargetTypeSchema = z.enum(["recovery_incident", "routine", "issue", "agent", "experiment", "lesson"]);
/** Most characters in the reason bound to a soft retirement proposal. */
export const GOVERNANCE_RETIREMENT_REASON_MAX = 500;
/** Most characters in the reason bound to an agent model or skills change proposal. */
export const GOVERNANCE_AGENT_CHANGE_REASON_MAX = 500;
/** Most desired skills one agent_set_skills proposal may name. */
export const GOVERNANCE_AGENT_SKILLS_MAX = 50;
/** The native agent configuration revision marker (configurationRevision of GET /agents/:id/configuration). */
const governanceAgentConfigurationRevision = z.string().regex(/^[a-f0-9]{64}$/);

/** Metrics an experiment may optimize. Each is a rate with a Wilson interval in the performance registry. */
export const GOVERNANCE_EXPERIMENT_METRICS = ["success_rate", "verified_rate", "rework_rate", "human_intervention_rate"] as const;
export const governanceExperimentMetricSchema = z.enum(GOVERNANCE_EXPERIMENT_METRICS);

/**
 * The only configuration an experiment candidate may change. Strict: prompts,
 * instructions, permissions, secrets, environment, adapter type and policy are
 * refused as unknown keys.
 */
export const governanceExperimentCandidateSchema = z.object({
  model: z.string().trim().min(1).max(200).optional(),
  /** Complete desired company skill list (keys); each key must be in the owner catalog. */
  desiredSkills: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
}).strict().refine(candidate => candidate.model !== undefined || candidate.desiredSkills !== undefined, {
  message: "A candidate changes the model, the desired skills, or both.",
});

/** Guardrail thresholds: largest allowed increase (absolute rate) of the candidate over the baseline. */
export const governanceExperimentGuardrailsSchema = z.object({
  maxReworkIncrease: z.number().min(0).max(1).optional(),
  maxHumanInterventionIncrease: z.number().min(0).max(1).optional(),
  maxProviderFailureIncrease: z.number().min(0).max(1).optional(),
}).strict();

export const GOVERNANCE_EXPERIMENT_DEFAULT_GUARDRAIL = 0.1;

const governanceRoutineStatusRequest = {
  routineId: z.uuid(),
  /** The routine's latestRevisionId the agent observed. Apply refuses any drift. */
  expectedRevisionId: z.uuid(),
  idempotencyKey: z.uuid(),
};

/**
 * One exact governance proposal. Each member is strict: unknown keys are
 * rejected. Termination, deletion, permission and budget changes are never kinds.
 */
export const governanceRequestInputSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("cancel_provider_recovery"),
    incidentId: z.uuid(),
    idempotencyKey: z.uuid(),
  }).strict(),
  z.object({ action: z.literal("routine_pause"), ...governanceRoutineStatusRequest }).strict(),
  z.object({ action: z.literal("routine_resume"), ...governanceRoutineStatusRequest }).strict(),
  z.object({
    action: z.literal("routine_set_schedule"),
    routineId: z.uuid(),
    triggerId: z.uuid(),
    cronExpression: z.string().trim().min(1).max(120),
    timezone: z.string().trim().min(1).max(64).optional(),
    expectedRevisionId: z.uuid(),
    idempotencyKey: z.uuid(),
  }).strict(),
  z.object({
    action: z.literal("issue_transfer"),
    issueId: z.uuid(),
    toAgentId: z.uuid(),
    /** The task's statusVersion the agent observed. Apply refuses any drift. */
    expectedStatusVersion: z.number().int().nonnegative(),
    idempotencyKey: z.uuid(),
  }).strict(),
  z.object({
    action: z.literal("agent_soft_retire"),
    /** The agent to retire. Named targetAgentId because agentId is the calling agent in route context. */
    targetAgentId: z.uuid(),
    /** The agent's native lifecycleVersion the proposer observed. Apply refuses any drift. */
    expectedLifecycleVersion: z.number().int().nonnegative(),
    reason: z.string().trim().min(1).max(GOVERNANCE_RETIREMENT_REASON_MAX),
    idempotencyKey: z.uuid(),
  }).strict(),
  z.object({
    action: z.literal("agent_delete"),
    /** The agent to delete for good. Named targetAgentId because agentId is the calling agent in route context. */
    targetAgentId: z.uuid(),
    /** The agent's native lifecycleVersion the proposer observed. Apply refuses any drift. */
    expectedLifecycleVersion: z.number().int().nonnegative(),
    reason: z.string().trim().min(1).max(GOVERNANCE_RETIREMENT_REASON_MAX),
    idempotencyKey: z.uuid(),
  }).strict(),
  z.object({
    action: z.literal("agent_reinstate"),
    targetAgentId: z.uuid(),
    retirementId: z.uuid(),
    idempotencyKey: z.uuid(),
  }).strict(),
  z.object({
    action: z.literal("experiment_start"),
    /** The agent to experiment on: the caller itself or an agent it manages. */
    targetAgentId: z.uuid(),
    /** The agent's latest configuration revision id the proposer observed (null when it has none). Apply refuses drift. */
    expectedBaselineRevisionId: z.uuid().nullable(),
    hypothesis: z.string().trim().min(1).max(1000),
    candidate: governanceExperimentCandidateSchema,
    primaryMetric: governanceExperimentMetricSchema,
    guardrails: governanceExperimentGuardrailsSchema.optional(),
    minSample: z.number().int().min(5).max(1000),
    maxDurationHours: z.number().int().min(1).max(720),
    /** Positive spend ceiling in cents. Unknown cost can never prove the ceiling is reached. */
    maxCostCents: z.number().int().positive().max(10_000_000),
    rollbackPlan: z.string().trim().min(1).max(1000),
    /** Required for a paperclip_runner model change, which deletes the agent's task sessions on apply and on rollback. */
    acknowledgeSessionReset: z.boolean().optional(),
    idempotencyKey: z.uuid(),
  }).strict(),
  z.object({ action: z.literal("experiment_rollback"), experimentId: z.uuid(), idempotencyKey: z.uuid() }).strict(),
  z.object({ action: z.literal("experiment_keep"), experimentId: z.uuid(), idempotencyKey: z.uuid() }).strict(),
  z.object({
    action: z.literal("agent_set_model"),
    /** The agent to change: the caller itself or an agent that reports directly to it. */
    targetAgentId: z.uuid(),
    /** The agent's native runtime-settings harness the proposer observed. A different harness (provider switch) is refused. */
    harness: z.string().trim().min(1).max(64),
    /** The new model: an owner-catalog entry for the agent's adapter type that the native adapter model list also offers. */
    model: z.string().trim().min(1).max(200),
    /** The configured model the proposer observed (null when none is configured). */
    expectedModel: z.string().trim().min(1).max(200).nullable(),
    /** The agent's native configurationRevision the proposer observed. Apply refuses any drift. */
    expectedConfigurationRevision: governanceAgentConfigurationRevision,
    reason: z.string().trim().min(1).max(GOVERNANCE_AGENT_CHANGE_REASON_MAX),
    /** Required for a paperclip_runner model change, which deletes the agent's task sessions. */
    acknowledgeSessionReset: z.boolean().optional(),
    idempotencyKey: z.uuid(),
  }).strict(),
  z.object({
    action: z.literal("agent_set_skills"),
    targetAgentId: z.uuid(),
    /** The complete desired company skill set (exact keys). Each key must be in the owner catalog and the company skill library. */
    desiredSkills: z.array(z.string().trim().min(1).max(200)).max(GOVERNANCE_AGENT_SKILLS_MAX)
      .refine(keys => new Set(keys).size === keys.length, { message: "Each skill may be listed once." }),
    expectedConfigurationRevision: governanceAgentConfigurationRevision,
    reason: z.string().trim().min(1).max(GOVERNANCE_AGENT_CHANGE_REASON_MAX),
    idempotencyKey: z.uuid(),
  }).strict(),
  z.object({
    action: z.literal("worker_hire"),
    /** Requested name; the native hire de-duplicates it. */
    name: z.string().trim().min(1).max(100),
    /** Must be in policy.hire.allowedRoles. */
    role: z.string().trim().min(1).max(32),
    title: z.string().trim().min(1).max(200).nullable().optional(),
    capabilities: z.string().trim().min(1).max(2000).nullable().optional(),
    /** Must be in policy.hire.allowedAdapterTypes. */
    adapterType: z.string().trim().min(1).max(64),
    /**
     * paperclip_runner only (required there, refused elsewhere): the runner provider, one of
     * GOVERNANCE_HIRE_RUNNER_PROFILES. A working company agent must already use the same profile.
     */
    provider: z.string().trim().min(1).max(64).optional(),
    /** paperclip_runner with provider "acpx" only: the ACP harness ("claude" by default). */
    acpxAgent: z.string().trim().min(1).max(64).optional(),
    /** An owner-catalog model (policy.experiments.allowedModels) for the adapter type that the native adapter list offers. */
    model: z.string().trim().min(1).max(200),
    /** Exact company skill keys, each in policy.experiments.allowedSkillKeys. */
    desiredSkills: z.array(z.string().trim().min(1).max(200)).max(GOVERNANCE_AGENT_SKILLS_MAX)
      .refine(keys => new Set(keys).size === keys.length, { message: "Each skill may be listed once." }),
    /** The manager of the new worker: the calling agent itself or an agent above it in its reportsTo chain. */
    reportsTo: z.uuid(),
    /** Positive monthly budget, at most policy.hire.maxMonthlyBudgetCents. Becomes the agent's hard stop when the owner approves the native hire. */
    budgetMonthlyCents: z.number().int().positive().max(GOVERNANCE_HIRE_MAX_BUDGET_CENTS),
    reason: z.string().trim().min(1).max(GOVERNANCE_AGENT_CHANGE_REASON_MAX),
    idempotencyKey: z.uuid(),
  }).strict(),
  z.object({
    action: z.literal("lesson_promote"),
    /** A verified lesson. The target skill is fixed (the shared governance lessons skill); no other target can be named. */
    lessonId: z.uuid(),
    /** The lesson revision the proposer read. It binds the immutable content and the current state. */
    expectedRevision: z.number().int().positive(),
    idempotencyKey: z.uuid(),
  }).strict(),
]);

export const governanceRequestSchema = z.object({
  id: z.uuid(),
  action: governanceRequestActionSchema,
  target: z.object({ type: governanceRequestTargetTypeSchema, id: z.uuid() }),
  /** The exact parameters the approval and apply are bound to. */
  params: z.record(z.string(), z.unknown()),
  /** sha256 of the canonical JSON of action, target and params. Null for requests created before Phase 3. */
  paramsHash: z.string().nullable(),
  expectedRevision: z.string().nullable(),
  incidentId: z.uuid().nullable(),
  issueId: z.uuid().nullable(),
  sourceRunId: z.uuid().nullable(),
  approvalId: z.uuid().nullable(),
  appliedBy: z.object({ type: z.enum(["user", "system"]), id: z.string() }).nullable(),
  /** awaiting_owner: a system-origin request (experiment evaluator or owner stop) the owner applies directly; it has no native approval. */
  state: z.enum(["awaiting_approval", "awaiting_owner", "authorized", "rejected", "expired", "canceled", "succeeded"]),
  /** agent: proposed by an agent run with a native approval; system: created by deterministic governance code. */
  origin: z.enum(["agent", "system"]),
  policyRevision: z.number().int(),
  expiresAt: z.string().datetime(),
  /** Native routine revision before and after a governed routine change, for native restore. */
  preRevisionId: z.uuid().nullable(),
  postRevisionId: z.uuid().nullable(),
  /** What an applied request did (for soft retirement: the impact plan). Null until applied. */
  result: z.record(z.string(), z.unknown()).nullable(),
  /** The proposing agent (for system requests, the subject agent) and its run. requesterRunId is null for system requests. */
  requestedByAgentId: z.uuid(),
  requesterRunId: z.uuid().nullable(),
  createdAt: z.string().datetime(),
  appliedAt: z.string().datetime().nullable(),
  /** The deterministic description the approval card shows, built from the bound parameters only. */
  description: z.object({ title: z.string(), summary: z.string() }).nullable(),
  /** params with credential-shaped keys and values removed and long strings, lists and depth cut, for display. */
  displayParams: z.record(z.string(), z.unknown()),
  /**
   * Why a request closed without being applied. source "recorded": stored when it was closed; "derived": the request
   * is closed by its current state (for example a rejected native approval) and is recorded at the next close.
   * decisionNote: the owner's note on a rejected native approval, when one was written. Null otherwise (owner view only;
   * agents always get null).
   */
  closure: z.object({
    reason: z.enum(GOVERNANCE_REQUEST_CLOSE_REASONS),
    source: z.enum(["recorded", "derived"]),
    closedAt: z.string().datetime().nullable(),
    decisionNote: z.string().nullable(),
  }).nullable(),
});

export type GovernanceRequestAction = z.infer<typeof governanceRequestActionSchema>;
export type GovernanceRequestInput = z.infer<typeof governanceRequestInputSchema>;
export type GovernanceRequest = z.infer<typeof governanceRequestSchema>;

export const GOVERNANCE_OBJECTIVE_PRIORITIES = ["low", "medium", "high", "critical"] as const;
export const governanceObjectivePrioritySchema = z.enum(GOVERNANCE_OBJECTIVE_PRIORITIES);
export type GovernanceObjectivePriority = z.infer<typeof governanceObjectivePrioritySchema>;
/** Most characters in an objective's success or stop criteria. */
export const GOVERNANCE_OBJECTIVE_CRITERIA_MAX = 1000;
/** Largest objective budget (cents); stored as a 32-bit integer. */
export const GOVERNANCE_OBJECTIVE_MAX_BUDGET_CENTS = 2_000_000_000;

export const governanceObjectiveInputSchema = z.object({
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  plannerAgentId: z.uuid(),
  metric: z.string().trim().min(1).max(120),
  target: z.number().positive(),
  progress: z.number().min(0),
  deadline: z.iso.datetime(),
  holdReason: z.enum(["external_dependency", "awaiting_approval", "budget", "provider", "owner_paused"]).nullable(),
  cooldownMinutes: z.number().int().min(15).max(1440),
  maxPlanningTasks: z.number().int().min(1).max(10),
  /**
   * Optional objective fields (spec 8). On save, an omitted field keeps the stored value and null clears it.
   * priority: orders planning when several objectives are due (critical first; unset ranks below low).
   * successCriteria / stopCriteria: shown to the planner in the planning task description as quoted data.
   * budgetCents: when the known spend on this goal's issues reaches it, planning waits (objective_budget_reached);
   * unpriced or unknown cost never counts.
   */
  priority: governanceObjectivePrioritySchema.nullable().optional(),
  successCriteria: z.string().trim().min(1).max(GOVERNANCE_OBJECTIVE_CRITERIA_MAX).nullable().optional(),
  stopCriteria: z.string().trim().min(1).max(GOVERNANCE_OBJECTIVE_CRITERIA_MAX).nullable().optional(),
  budgetCents: z.number().int().positive().max(GOVERNANCE_OBJECTIVE_MAX_BUDGET_CENTS).nullable().optional(),
}).strict();

export const governanceObjectiveSchema = governanceObjectiveInputSchema.omit({ expectedRevision: true }).extend({
  priority: governanceObjectivePrioritySchema.nullable(),
  successCriteria: z.string().nullable(),
  stopCriteria: z.string().nullable(),
  budgetCents: z.number().int().nullable(),
  /** Known spend (cents) on this goal's issues; null when no budget is set. */
  spentCents: z.number().nullable(),
  goalId: z.uuid(),
  revision: z.number().int(),
  planningCount: z.number().int(),
  lastPlanningIssueId: z.uuid().nullable(),
  lastDecision: z.string().nullable(),
});
export type GovernanceObjectiveInput = z.infer<typeof governanceObjectiveInputSchema>;
export type GovernanceObjective = z.infer<typeof governanceObjectiveSchema>;

// ─── Phase 2: capability registry, owner summary, starter routines ──────────

export const governanceTimerHeartbeatClassSchema = z.enum(["idle_llm_risk", "timer_guarded", "inert_config", "off"]);

/** Read-only capability view of one agent. Never carries adapter or runtime configuration. */
export const governanceCapabilitySchema = z.object({
  agentId: z.uuid(),
  name: z.string(),
  status: z.string(),
  pauseReason: z.string().nullable(),
  adapterType: z.string(),
  /** Null when neither the adapter nor the runtime configuration names a model. */
  model: z.string().nullable(),
  skills: z.array(z.object({ key: z.string(), name: z.string().nullable(), resolved: z.boolean() })),
  openAssignments: z.number().int().nonnegative(),
  runs: z.object({
    windowDays: z.number().int().positive(),
    sampleSize: z.number().int().nonnegative(),
    succeeded: z.number().int().nonnegative(),
    failed: z.number().int().nonnegative(),
    other: z.number().int().nonnegative(),
  }),
  cost: z.object({
    windowDays: z.number().int().positive(),
    /** Known spend. Null when no cost events exist, which means unknown, not zero. */
    costCents: z.number().nullable(),
    eventCount: z.number().int().nonnegative(),
    unpricedEventCount: z.number().int().nonnegative(),
    unknownBillingEventCount: z.number().int().nonnegative(),
    estimatedEventCount: z.number().int().nonnegative(),
    pendingRunCount: z.number().int().nonnegative(),
    completeness: z.enum(["unknown", "partial", "complete"]),
  }),
  timerHeartbeat: z.object({
    classification: governanceTimerHeartbeatClassSchema,
    enabled: z.boolean(),
    intervalSec: z.number().nonnegative(),
    skipWhenNoActionableWork: z.boolean(),
    maxDailyRuns: z.number().int().nullable(),
    maxDailyCostCents: z.number().int().nullable(),
    wellFormed: z.boolean(),
  }),
});

export const governanceCoverageEnforcementSchema = z.enum(["server_boundary", "approval_gated", "not_covered"]);

/** One governed action and how far governance actually reaches it. Static facts plus live flags. */
export const governanceCoverageActionSchema = z.object({
  key: z.string(),
  label: z.string(),
  enforcement: governanceCoverageEnforcementSchema,
  detail: z.string(),
  /** Native paths that reach the same effect without governance. */
  bypasses: z.array(z.string()),
});

export const governanceCoverageSchema = z.object({
  /** True when the native company setting forces Board approval for every new agent. */
  workerCreationGoverned: z.boolean(),
  /** True when soft retirement refuses new assignments (governance mode is not disabled). */
  assignmentsEnforced: z.boolean(),
  actions: z.array(governanceCoverageActionSchema),
  /**
   * Status per policy.requiredCoverage entry; absent when the policy has none. coveringAgentIds: agents that match
   * the entry, can run work and are not retiring. covered: two or more; single: exactly one (governed soft
   * retirement refuses to retire it); uncovered: none.
   */
  requiredCoverage: z.array(z.object({
    label: z.string(),
    status: z.enum(["covered", "single", "uncovered"]),
    coveringAgentIds: z.array(z.uuid()),
  })).optional(),
});

export const governanceCapabilitiesSchema = z.object({
  generatedAt: z.string().datetime(),
  windowStart: z.string().datetime(),
  agents: z.array(governanceCapabilitySchema),
  coverage: governanceCoverageSchema,
});

export type GovernanceTimerHeartbeatClass = z.infer<typeof governanceTimerHeartbeatClassSchema>;
export type GovernanceCapability = z.infer<typeof governanceCapabilitySchema>;
export type GovernanceCapabilities = z.infer<typeof governanceCapabilitiesSchema>;
export type GovernanceCoverage = z.infer<typeof governanceCoverageSchema>;
export type GovernanceCoverageAction = z.infer<typeof governanceCoverageActionSchema>;

export const governanceRetirementStateSchema = z.enum(["retiring", "retired", "reinstated"]);

/** One governed soft retirement. Open work counts are current for open rows and null once reinstated. */
export const governanceRetirementSchema = z.object({
  id: z.uuid(),
  agentId: z.uuid(),
  agentName: z.string().nullable(),
  agentStatus: z.string().nullable(),
  state: governanceRetirementStateSchema,
  reason: z.string(),
  requestId: z.uuid().nullable(),
  appliedByUserId: z.string(),
  appliedAt: z.string().datetime(),
  retiredAt: z.string().datetime().nullable(),
  reinstatedAt: z.string().datetime().nullable(),
  reinstatedByUserId: z.string().nullable(),
  openIssues: z.object({
    total: z.number().int().nonnegative(),
    byStatus: z.record(z.string(), z.number().int().nonnegative()),
  }).nullable(),
  activeRoutines: z.number().int().nonnegative().nullable(),
  routinesPaused: z.number().int().nonnegative(),
});

export type GovernanceRetirementState = z.infer<typeof governanceRetirementStateSchema>;
export type GovernanceRetirement = z.infer<typeof governanceRetirementSchema>;

export const governanceSummaryQuerySchema = z.object({
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
}).strict();

export const governanceSummaryDecisionSchema = z.object({
  kind: z.enum(["approve_request", "apply_request", "blocked_decision", "objective_hold"]),
  label: z.string(),
  severity: z.enum(["critical", "high", "medium", "low"]),
  since: z.string().datetime().nullable(),
  issueId: z.uuid().nullable(),
  approvalId: z.uuid().nullable(),
  goalId: z.uuid().nullable(),
  requestId: z.uuid().nullable(),
});

/**
 * Conditions where governance limits keep work from progressing and the owner is notified (spec 10 and 13).
 * Deterministic: each is a rule over persisted native and governance state, never an LLM judgement.
 */
export const GOVERNANCE_NOTIFICATION_CONDITIONS = [
  "provider_recovery_manual", "objective_planning_stalled", "experiment_decision_overdue",
  "governed_hire_withdrawn", "governed_hire_drift", "auto_apply_cap_reached",
  "objective_budget_reached", "objective_native_budget_block", "governed_hire_daily_cap", "governed_hire_worker_cap",
] as const;
export const governanceNotificationConditionSchema = z.enum(GOVERNANCE_NOTIFICATION_CONDITIONS);

/** One open owner notification: deduplicated per company, condition and subject, resent at most once per cooldown. */
export const governanceNotificationSchema = z.object({
  id: z.uuid(),
  condition: governanceNotificationConditionSchema,
  severity: z.enum(["critical", "high", "medium", "low"]),
  message: z.string(),
  subject: z.object({ type: z.enum(["recovery_action", "goal", "experiment", "governance_request", "agent", "company"]), id: z.string() }),
  issueId: z.uuid().nullable(),
  goalId: z.uuid().nullable(),
  agentId: z.uuid().nullable(),
  observedSince: z.string().datetime(),
  firstNotifiedAt: z.string().datetime(),
  lastNotifiedAt: z.string().datetime(),
  notifyCount: z.number().int().positive(),
  /** When the condition, if still observed, is notified again; null for one-off events that are never resent. */
  resendAfter: z.string().datetime().nullable(),
});
export type GovernanceNotificationCondition = z.infer<typeof governanceNotificationConditionSchema>;
export type GovernanceNotification = z.infer<typeof governanceNotificationSchema>;

export const GOVERNANCE_HEALTH_SIGNALS = [
  "observe_only", "emergency_stop", "overdue_recovery", "stuck_requests", "wakeup_backlog", "owner_notifications",
] as const;

/**
 * Deterministic governance health from current state (no LLM, no sampling). level is the worst signal level:
 * critical > attention > healthy. Each signal names its count; unmeasured lists what this read cannot measure.
 */
export const governanceHealthSchema = z.object({
  level: z.enum(["healthy", "attention", "critical"]),
  signals: z.array(z.object({
    key: z.enum(GOVERNANCE_HEALTH_SIGNALS),
    level: z.enum(["info", "attention", "critical"]),
    count: z.number().int().nonnegative(),
    message: z.string(),
  })),
  unmeasured: z.array(z.string()),
  rules: z.record(z.string(), z.string()),
});

export type GovernanceHealth = z.infer<typeof governanceHealthSchema>;

/** Governance deadline-work queues the health metrics report on. */
export const GOVERNANCE_HEALTH_QUEUES = ["objectives", "experiments", "notifications", "provider_recovery"] as const;

/** Nearest-rank percentiles over the measured durations; both null when nothing was measured (unknown, never zero). */
const governanceDurationStatsSchema = z.object({
  count: z.number().int().nonnegative(),
  p50Ms: z.number().nonnegative().nullable(),
  p90Ms: z.number().nonnegative().nullable(),
});

const governanceReasonCountSchema = z.object({ reason: z.string(), count: z.number().int().positive() });

/**
 * Deterministic governance observability metrics (spec section 13) for one owner-only read: computed from persisted
 * rows over a period of at most 31 days, no LLM and no sampling. A value that is not recorded is null, never zero.
 */
export const governanceHealthMetricsSchema = z.object({
  generatedAt: z.string().datetime(),
  range: z.object({ from: z.string().datetime(), to: z.string().datetime() }),
  mode: governanceModeSchema,
  queues: z.array(z.object({
    queue: z.enum(GOVERNANCE_HEALTH_QUEUES),
    /** Entries the queue still owes work on now. */
    open: z.number().int().nonnegative(),
    /** Open entries past their deadline (see rules). */
    overdue: z.number().int().nonnegative(),
    oldestOverdueSince: z.string().datetime().nullable(),
    /** Last successful pass of the deadline worker for this company; null when not recorded. */
    lastSuccessAt: z.string().datetime().nullable(),
    lastSuccessSource: z.enum(["process_memory", "activity_log"]).nullable(),
    /** True when the queue's read reached its row limit, so the counts are a lower bound. */
    truncated: z.boolean(),
  })),
  /** Provider usage-limit incidents opened in the period: open -> automatic Retry requested. */
  recoveryLatency: governanceDurationStatsSchema.extend({ truncated: z.boolean() }),
  /** Incidents opened in the period whose automatic Retry was not requested, by native reason; owner cancellations apart. */
  recoveryFailures: z.object({
    total: z.number().int().nonnegative(),
    byReason: z.array(governanceReasonCountSchema),
    ownerCancelled: z.number().int().nonnegative(),
  }),
  duplicateSuppression: z.object({
    /** Agent submissions that replayed an idempotency key and got the stored request back (governance.request_replayed rows). */
    idempotentReplays: z.number().int().nonnegative(),
    /** Submissions refused because the exact action already had an open request. */
    duplicateRequestsRefused: z.number().int().nonnegative(),
    /** Notification subjects observed again in the period after their last send without a resend (cooldown or one-off). */
    notificationsDeduplicated: z.number().int().nonnegative(),
  }),
  /** governance.request_denied rows in the period, by recorded reason. */
  policyDenials: z.object({
    total: z.number().int().nonnegative(),
    byReason: z.array(governanceReasonCountSchema.extend({ status: z.number().int() })),
    truncated: z.boolean(),
  }),
  /** Agent requests filed in the period with a native approval. */
  approvalDelays: z.object({
    createdToDecision: governanceDurationStatsSchema,
    decisionToApply: governanceDurationStatsSchema,
    createdToApply: governanceDurationStatsSchema,
    truncated: z.boolean(),
  }),
  /** Experiments that reached each closed state in the period (by last update). */
  experimentOutcomes: z.object({
    kept: z.number().int().nonnegative(),
    rolledBack: z.number().int().nonnegative(),
    stopped: z.number().int().nonnegative(),
    insufficientEvidence: z.number().int().nonnegative(),
  }),
  unmeasured: z.array(z.string()),
  rules: z.record(z.string(), z.string()),
});

export type GovernanceHealthMetrics = z.infer<typeof governanceHealthMetricsSchema>;

export const governanceSummarySchema = z.object({
  generatedAt: z.string().datetime(),
  range: z.object({ from: z.string().datetime(), to: z.string().datetime() }),
  mode: governanceModeSchema,
  emergencyStop: z.boolean(),
  objectives: z.array(governanceObjectiveSchema),
  blocked: z.object({
    total: z.number().int().nonnegative(),
    truncated: z.boolean(),
    rows: z.array(z.object({
      issueId: z.uuid(),
      identifier: z.string().nullable(),
      title: z.string(),
      state: z.string(),
      reason: z.string(),
      severity: z.enum(["critical", "high", "medium", "low"]),
      ownerType: z.string(),
      ownerLabel: z.string().nullable(),
      action: z.string(),
      approvalId: z.string().nullable(),
      stoppedSinceAt: z.string().datetime().nullable(),
    })),
  }),
  requests: z.array(governanceRequestSchema),
  recovery: z.array(governanceRecoveryIncidentSchema),
  cost: z.object({
    /** Null when no cost event exists in the period: unknown, never zero. */
    knownSpendCents: z.number().nullable(),
    eventCount: z.number().int().nonnegative(),
    unpricedEventCount: z.number().int().nonnegative(),
    unknownBillingEventCount: z.number().int().nonnegative(),
    estimatedEventCount: z.number().int().nonnegative(),
    pendingRunCount: z.number().int().nonnegative(),
    /** True only with at least one event, no unpriced or unknown-billing event and no run awaiting cost accounting. */
    complete: z.boolean(),
  }),
  decisions: z.array(governanceSummaryDecisionSchema),
  /** True when blocked work beyond the displayed rows may hold more pending decisions. */
  decisionsTruncated: z.boolean(),
  /** Open owner notifications the caller may read (task-bound ones follow native issue read rules). */
  notifications: z.array(governanceNotificationSchema),
  health: governanceHealthSchema,
});

export type GovernanceSummaryDecision = z.infer<typeof governanceSummaryDecisionSchema>;
export type GovernanceSummary = z.infer<typeof governanceSummarySchema>;

export const GOVERNANCE_STARTER_ROUTINE_KEYS = [
  "daily_strategy", "opportunity_discovery", "daily_summary", "learning_reflection", "weekly_optimization", "mission_continuity",
] as const;
export const governanceStarterRoutineKeySchema = z.enum(GOVERNANCE_STARTER_ROUTINE_KEYS);

export const governanceStarterRoutineSchema = z.object({
  key: governanceStarterRoutineKeySchema,
  title: z.string(),
  description: z.string(),
  cronExpression: z.string(),
  timezone: z.string(),
  timezoneSource: z.enum(["owner_preference", "default"]),
  concurrencyPolicy: z.enum(["skip_if_active", "coalesce_if_active"]),
  catchUpPolicy: z.literal("skip_missed"),
  activityGatePolicy: z.enum(["always", "require_external_activity"]),
  installed: z.boolean(),
  routineId: z.uuid().nullable(),
  routineStatus: z.string().nullable(),
});

export const governanceStarterRoutineInstallSchema = z.object({
  assigneeAgentId: z.uuid().nullable().optional(),
  goalId: z.uuid().nullable().optional(),
}).strict();

export const governanceStarterRoutineInstalledSchema = z.object({
  key: governanceStarterRoutineKeySchema,
  routineId: z.uuid(),
  triggerId: z.uuid(),
  routineStatus: z.literal("paused"),
  triggerEnabled: z.literal(false),
  timezone: z.string(),
});

export type GovernanceStarterRoutineKey = z.infer<typeof governanceStarterRoutineKeySchema>;
export type GovernanceStarterRoutine = z.infer<typeof governanceStarterRoutineSchema>;
export type GovernanceStarterRoutineInstall = z.infer<typeof governanceStarterRoutineInstallSchema>;
export type GovernanceStarterRoutineInstalled = z.infer<typeof governanceStarterRoutineInstalledSchema>;

export const GOVERNANCE_PERFORMANCE_DEFAULT_WINDOW_DAYS = 30;
export const GOVERNANCE_PERFORMANCE_MAX_WINDOW_DAYS = 90;
export const GOVERNANCE_PERFORMANCE_DEFAULT_MIN_SAMPLE = 10;

export const governancePerformanceQuerySchema = z.object({
  windowDays: z.coerce.number().int().min(1).max(GOVERNANCE_PERFORMANCE_MAX_WINDOW_DAYS).optional(),
  agentId: z.uuid().optional(),
  minSample: z.coerce.number().int().min(1).max(1000).optional(),
}).strict();

export const GOVERNANCE_PERFORMANCE_TASK_CLASSES = [
  "manual", "routine", "governance_planning", "chat", "onboarding", "system_recovery", "plugin", "other", "no_task",
] as const;
export const governancePerformanceTaskClassSchema = z.enum(GOVERNANCE_PERFORMANCE_TASK_CLASSES);

/** A proportion with its Wilson 95% interval. Value and bounds are null when the denominator is zero. */
export const governancePerformanceRateSchema = z.object({
  numerator: z.number().int().nonnegative(),
  denominator: z.number().int().nonnegative(),
  value: z.number().min(0).max(1).nullable(),
  lower: z.number().min(0).max(1).nullable(),
  upper: z.number().min(0).max(1).nullable(),
});

export const governancePerformanceMissingSchema = z.object({ metric: z.string(), reason: z.string() });

export const governancePerformanceCohortSchema = z.object({
  key: z.string(),
  agentId: z.uuid(),
  agentName: z.string().nullable(),
  /** Null for runs before the agent's first recorded configuration revision. */
  configRevisionId: z.uuid().nullable(),
  /** recorded: every run carried the run-preparation stamp; inferred: at least one run was attributed by time. */
  attribution: z.enum(["recorded", "inferred"]),
  attributionCounts: z.object({ recorded: z.number().int().nonnegative(), inferred: z.number().int().nonnegative() }),
  configuredModel: z.string().nullable(),
  modelSource: z.enum(["recorded", "revision_snapshot", "run_reported"]).nullable(),
  taskClass: governancePerformanceTaskClassSchema,
  sample: z.enum(["ok", "insufficient_sample"]),
  runs: z.object({
    total: z.number().int().nonnegative(),
    byStatus: z.record(z.string(), z.number().int().nonnegative()),
    succeeded: z.number().int().nonnegative(),
    /** Failed runs the model or agent caused (agent_error or unclassified). */
    taskFailures: z.number().int().nonnegative(),
    /** Failed runs the provider caused (limit or provider error): availability, not model quality. */
    providerFailures: z.number().int().nonnegative(),
    /** Access, platform, waiting-for-person and task-changed endings. */
    otherFailures: z.number().int().nonnegative(),
    nonTerminal: z.number().int().nonnegative(),
    /** Runs with retryOfRunId: automatic and user-requested retries alike. */
    retryRuns: z.number().int().nonnegative(),
    /** issue.retry_requested activity naming a cohort run; a user retry can also appear in retryRuns. */
    manualRetryRequests: z.number().int().nonnegative(),
  }),
  rates: z.object({
    /** succeeded / (succeeded + taskFailures): provider failures are excluded. */
    success: governancePerformanceRateSchema,
    /** providerFailures / terminal runs. */
    providerFailureShare: governancePerformanceRateSchema,
    /** retry runs (automatic or user-requested) / runs. */
    retry: governancePerformanceRateSchema,
    /** verified / completed issues. */
    verified: governancePerformanceRateSchema,
    /** reworked / (completed or reworked issues). */
    rework: governancePerformanceRateSchema,
    /** issues with a board-user intervention / issues touched. */
    humanIntervention: governancePerformanceRateSchema,
  }),
  wallTimeMs: z.object({ sampleSize: z.number().int().nonnegative(), p50: z.number().nullable(), p90: z.number().nullable() }),
  issues: z.object({
    touched: z.number().int().nonnegative(),
    completed: z.number().int().nonnegative(),
    verified: z.number().int().nonnegative(),
    reworked: z.number().int().nonnegative(),
    humanIntervened: z.number().int().nonnegative(),
  }),
  tokens: z.object({
    input: z.number().int().nonnegative().nullable(),
    cachedInput: z.number().int().nonnegative().nullable(),
    output: z.number().int().nonnegative().nullable(),
    runsWithUsage: z.number().int().nonnegative(),
  }),
  cost: z.object({
    /** Sum of priced, non-subscription cost events. Null when none exist: unknown, never zero. A lower bound unless completeness is complete. */
    knownCostCents: z.number().nonnegative().nullable(),
    pricedEventCount: z.number().int().nonnegative(),
    unpricedEventCount: z.number().int().nonnegative(),
    estimatedEventCount: z.number().int().nonnegative(),
    unknownBillingEventCount: z.number().int().nonnegative(),
    /** Subscription-included usage: tokens are counted, the monetary cost is unknown. */
    subscriptionEventCount: z.number().int().nonnegative(),
    runsWithoutCostEvents: z.number().int().nonnegative(),
    completeness: z.enum(["unknown", "partial", "complete"]),
    /**
     * knownCostCents / verified issues; null when cost is unknown or nothing was verified.
     * A lower bound, like knownCostCents, when completeness is not complete.
     */
    costPerVerifiedOutcomeCents: z.number().nonnegative().nullable(),
  }),
  /**
   * Issue created -> verified done (completedAt) for the cohort's verified issues in the window, nearest-rank
   * percentiles. No Wilson interval (a duration, not a proportion). Null percentiles when nothing was verified.
   */
  timeToOutcomeMs: z.object({ sampleSize: z.number().int().nonnegative(), p50: z.number().nullable(), p90: z.number().nullable() }),
  /**
   * Share of the cohort's runs spent coordinating rather than delivering: runs on governance_planning or system_recovery
   * tasks, plus comment-only runs (rule coordinationOverhead). Wilson 95% interval.
   */
  coordinationOverhead: governancePerformanceRateSchema.extend({
    planningOrRecoveryRuns: z.number().int().nonnegative(),
    commentOnlyRuns: z.number().int().nonnegative(),
  }),
  missing: z.array(governancePerformanceMissingSchema),
});

/**
 * Objective progress recorded by the owner's objective saves in the window (governance.objective_configured activity
 * with progress). delta is null when no save in the window recorded progress: not derivable, never zero.
 */
export const governancePerformanceObjectiveProgressSchema = z.object({
  goalId: z.uuid(),
  metric: z.string(),
  target: z.number(),
  currentProgress: z.number(),
  /** Sum of (progress - previousProgress) over the owner saves in the window. */
  delta: z.number().nullable(),
  /** delta / target; null when delta is null or target <= 0. */
  deltaShareOfTarget: z.number().nullable(),
  saves: z.number().int().nonnegative(),
  lastSavedAt: z.string().datetime().nullable(),
  missingReason: z.enum(["no_owner_progress_saves_in_window"]).nullable(),
});

export const governancePerformanceSchema = z.object({
  generatedAt: z.string().datetime(),
  window: z.object({ from: z.string().datetime(), to: z.string().datetime(), days: z.number().int().positive() }),
  agentId: z.uuid().nullable(),
  minSample: z.number().int().positive(),
  cohorts: z.array(governancePerformanceCohortSchema),
  /** Per objective, the progress the owner recorded in the window (spec 12.1 verified objective progress). */
  verifiedObjectiveProgress: z.array(governancePerformanceObjectiveProgressSchema),
  /** Revenue and profit are not recorded natively: always null, never estimated. */
  revenueProfit: z.object({
    revenueCents: z.null(),
    profitCents: z.null(),
    missingReason: z.literal("not_available_natively"),
  }),
  provenance: z.object({
    sources: z.array(z.string()),
    rules: z.record(z.string(), z.string()),
    runsConsidered: z.number().int().nonnegative(),
    runLimit: z.number().int().positive(),
    truncated: z.boolean(),
    notes: z.array(z.string()),
  }),
});

export type GovernancePerformanceQuery = z.infer<typeof governancePerformanceQuerySchema>;
export type GovernancePerformanceTaskClass = z.infer<typeof governancePerformanceTaskClassSchema>;
export type GovernancePerformanceRate = z.infer<typeof governancePerformanceRateSchema>;
export type GovernancePerformanceCohort = z.infer<typeof governancePerformanceCohortSchema>;
export type GovernancePerformance = z.infer<typeof governancePerformanceSchema>;
export type GovernancePerformanceObjectiveProgress = z.infer<typeof governancePerformanceObjectiveProgressSchema>;

// ─── Phase 4B: controlled experiments ───────────────────────────────────────

export const GOVERNANCE_EXPERIMENT_STATES = [
  "proposed", "running", "evaluating", "kept", "rolled_back", "stopped", "insufficient_evidence",
] as const;
export const governanceExperimentStateSchema = z.enum(GOVERNANCE_EXPERIMENT_STATES);

const experimentWindowMetricsSchema = z.object({
  from: z.string().datetime(),
  to: z.string().datetime(),
  runs: z.number().int().nonnegative(),
  /** Runs in the window left out: other task classes, or (candidate) another configuration revision. */
  excludedRuns: z.number().int().nonnegative(),
  rates: z.object({
    success: governancePerformanceRateSchema,
    verified: governancePerformanceRateSchema,
    rework: governancePerformanceRateSchema,
    humanIntervention: governancePerformanceRateSchema,
    providerFailureShare: governancePerformanceRateSchema,
  }),
  /** Known cost (lower bound unless complete); null when unknown, never zero. */
  knownCostCents: z.number().nonnegative().nullable(),
  costCompleteness: z.enum(["unknown", "partial", "complete"]),
  wallTimeP50Ms: z.number().nullable(),
  taskClassRuns: z.record(z.string(), z.number().int().nonnegative()),
});

export const governanceExperimentEvaluationSchema = z.object({
  evaluatedAt: z.string().datetime(),
  trigger: z.enum(["deadline", "cost_limit"]),
  decision: z.enum(["keep", "guardrail_breach", "insufficient_evidence", "inconclusive"]),
  recommendation: z.enum(["keep", "rollback"]),
  /** True when the comparison is confounded or the sample is too small; such a result is never presented as conclusive. */
  notConclusive: z.boolean(),
  confounders: z.array(z.string()),
  comparableTaskClasses: z.array(z.string()),
  taskMixDistance: z.number().min(0).max(1).nullable(),
  minSample: z.number().int().positive(),
  baseline: experimentWindowMetricsSchema,
  candidate: experimentWindowMetricsSchema,
  primary: z.object({
    metric: governanceExperimentMetricSchema,
    direction: z.enum(["higher_is_better", "lower_is_better"]),
    /** At least one comparable task class improved (non-overlapping intervals) and none got worse by point estimate. */
    improved: z.boolean(),
    /** The primary metric per comparable task class: the comparison is stratified so a task-mix shift alone cannot improve it. */
    byTaskClass: z.array(z.object({
      taskClass: z.string(),
      baseline: governancePerformanceRateSchema,
      candidate: governancePerformanceRateSchema,
      improved: z.boolean(),
      worse: z.boolean(),
    })).optional(),
  }),
  guardrails: z.array(z.object({
    metric: z.string(),
    rule: z.string(),
    threshold: z.number().nullable(),
    breached: z.boolean(),
    evaluated: z.boolean(),
  })),
  costLimit: z.object({ maxCostCents: z.number().int().positive(), knownCandidateCostCents: z.number().nullable(),
    reached: z.boolean(), costCompleteness: z.enum(["unknown", "partial", "complete"]) }),
  rules: z.record(z.string(), z.string()),
});

export const governanceExperimentSchema = z.object({
  id: z.uuid(),
  agentId: z.uuid(),
  agentName: z.string().nullable(),
  state: governanceExperimentStateSchema,
  hypothesis: z.string(),
  adapterType: z.string(),
  candidate: z.object({ model: z.string().nullable().optional(), desiredSkills: z.array(z.string()).nullable().optional() }),
  baselineValues: z.object({
    model: z.string().nullable().optional(),
    desiredSkills: z.array(z.union([z.string(), z.object({ key: z.string(), versionId: z.string().nullable() })])).nullable().optional(),
  }).nullable(),
  candidateHash: z.string(),
  baselineRevisionId: z.uuid().nullable(),
  candidateRevisionId: z.uuid().nullable(),
  primaryMetric: governanceExperimentMetricSchema,
  guardrails: governanceExperimentGuardrailsSchema,
  minSample: z.number().int(),
  maxDurationHours: z.number().int(),
  maxCostCents: z.number().int(),
  rollbackPlan: z.string(),
  sessionResetAcknowledged: z.boolean(),
  startedAt: z.string().datetime().nullable(),
  endsAt: z.string().datetime().nullable(),
  evaluatedAt: z.string().datetime().nullable(),
  evaluation: governanceExperimentEvaluationSchema.nullable(),
  restoredAt: z.string().datetime().nullable(),
  haltReason: z.string().nullable(),
  proposedByAgentId: z.uuid(),
  startedByUserId: z.string().nullable(),
  requestIds: z.array(z.uuid()),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type GovernanceExperimentMetric = z.infer<typeof governanceExperimentMetricSchema>;
export type GovernanceExperimentCandidate = z.infer<typeof governanceExperimentCandidateSchema>;
export type GovernanceExperimentGuardrails = z.infer<typeof governanceExperimentGuardrailsSchema>;
export type GovernanceExperimentPolicy = z.infer<typeof governanceExperimentPolicySchema>;
export type GovernanceExperimentState = z.infer<typeof governanceExperimentStateSchema>;
export type GovernanceExperimentEvaluation = z.infer<typeof governanceExperimentEvaluationSchema>;
export type GovernanceExperiment = z.infer<typeof governanceExperimentSchema>;

// ─── Phase 4C: verified shared lessons ──────────────────────────────────────

export const GOVERNANCE_LESSON_STATES = ["candidate", "verified", "promoted", "superseded", "rejected"] as const;
export const governanceLessonStateSchema = z.enum(GOVERNANCE_LESSON_STATES);
/** observed_fact: what the evidence shows. hypothesis and interpretation need an observed-fact lesson behind them to be promoted. */
export const GOVERNANCE_LESSON_KINDS = ["observed_fact", "hypothesis", "interpretation"] as const;
export const governanceLessonKindSchema = z.enum(GOVERNANCE_LESSON_KINDS);
export const GOVERNANCE_LESSON_EVIDENCE_TYPES = ["issue", "run", "artifact", "document"] as const;
export const governanceLessonEvidenceTypeSchema = z.enum(GOVERNANCE_LESSON_EVIDENCE_TYPES);
export const GOVERNANCE_LESSON_TITLE_MAX = 200;
export const GOVERNANCE_LESSON_STATEMENT_MAX = 4000;
export const GOVERNANCE_LESSON_APPLICABILITY_MAX = 1000;
export const GOVERNANCE_LESSON_MAX_EVIDENCE = 20;
/** Slug of the company skill that promoted lessons are rendered into. */
export const GOVERNANCE_LESSONS_SKILL_SLUG = "governance-lessons";

export const governanceLessonEvidenceInputSchema = z.object({
  type: governanceLessonEvidenceTypeSchema,
  id: z.uuid(),
}).strict();

export const governanceLessonApplicabilitySchema = z.object({
  text: z.string().trim().min(1).max(GOVERNANCE_LESSON_APPLICABILITY_MAX),
  /** Optional: the lesson applies to this agent only (an agent of the same company). */
  agentId: z.uuid().nullable().optional(),
  /** Optional: the lesson applies to this task class only (performance registry classes). */
  taskClass: governancePerformanceTaskClassSchema.nullable().optional(),
}).strict();

const governanceLessonContent = {
  title: z.string().trim().min(1).max(GOVERNANCE_LESSON_TITLE_MAX),
  statement: z.string().trim().min(1).max(GOVERNANCE_LESSON_STATEMENT_MAX),
  kind: governanceLessonKindSchema,
  applicability: governanceLessonApplicabilitySchema,
  /** Each {type, id} at most once: a repeated reference would inflate the counts behind verification and confidence. */
  evidence: z.array(governanceLessonEvidenceInputSchema).min(1).max(GOVERNANCE_LESSON_MAX_EVIDENCE)
    .refine(refs => new Set(refs.map(ref => `${ref.type}:${ref.id}`)).size === refs.length,
      { message: "Each evidence reference may appear only once." }),
  backingLessonIds: z.array(z.uuid()).max(5).optional(),
  idempotencyKey: z.uuid(),
};

/** A lesson draft. Strict: confidence, state and authorship are server-side and refused as unknown keys. */
export const governanceLessonInputSchema = z.object(governanceLessonContent).strict();

/** Owner correction: a new lesson that supersedes an earlier one, with a human-visible reason. */
export const governanceLessonSupersedeSchema = z.object({
  ...governanceLessonContent,
  correctionNote: z.string().trim().min(1).max(1000),
}).strict();

export const governanceLessonRejectSchema = z.object({ reason: z.string().trim().min(1).max(1000) }).strict();

export const governanceLessonQuerySchema = z.object({
  state: governanceLessonStateSchema.optional(),
  /** Lessons that apply to this agent: scoped to it or not scoped to any agent. */
  agentId: z.uuid().optional(),
}).strict();

export const governanceLessonVerificationSchema = z.object({
  passed: z.boolean(),
  checkedAt: z.string().datetime(),
  /** Refusal codes, empty when passed: evidence_unresolved, too_few_issues, no_independent_signal, proposer_inactive. */
  reasons: z.array(z.string()),
  distinctIssues: z.number().int().nonnegative(),
  independentSignals: z.number().int().nonnegative(),
  verifiedOutcomes: z.number().int().nonnegative(),
  /** Evidence references by position that did not resolve or were not readable by the proposer. */
  unresolved: z.array(z.number().int().nonnegative()),
  signals: z.array(z.object({ type: z.string(), issueId: z.uuid(), ref: z.string().nullable() })),
});

export const governanceLessonSchema = z.object({
  id: z.uuid(),
  state: governanceLessonStateSchema,
  title: z.string(),
  statement: z.string(),
  kind: governanceLessonKindSchema,
  applicability: z.object({ text: z.string(), agentId: z.uuid().nullable(), taskClass: z.string().nullable() }),
  /** Empty when evidenceHidden is true. */
  evidence: z.array(z.object({ type: governanceLessonEvidenceTypeSchema, id: z.uuid(), issueId: z.uuid() })),
  /**
   * Owner view only: a promoted lesson whose evidence tasks were deleted or are no longer readable by the owner. It is still
   * listed (its text is in the shared skill) so it can be superseded; its evidence references are withheld.
   */
  evidenceHidden: z.boolean(),
  backingLessonIds: z.array(z.uuid()),
  /** Server-computed heuristic score in [0, 1]; null until verified. Not a probability. */
  confidence: z.number().min(0).max(1).nullable(),
  confidenceBasis: z.object({
    formula: z.string(),
    sampleSize: z.number().int().nonnegative(),
    distinctIssues: z.number().int().nonnegative(),
    independentSignals: z.number().int().nonnegative(),
    verifiedOutcomes: z.number().int().nonnegative(),
    uncertainty: z.string(),
  }).nullable(),
  verification: governanceLessonVerificationSchema.nullable(),
  revision: z.number().int().positive(),
  supersedesLessonId: z.uuid().nullable(),
  supersededByLessonId: z.uuid().nullable(),
  correctionNote: z.string().nullable(),
  createdByAgentId: z.uuid().nullable(),
  createdByUserId: z.string().nullable(),
  verifiedAt: z.string().datetime().nullable(),
  promotedAt: z.string().datetime().nullable(),
  promotedSkillRef: z.object({
    skillId: z.uuid(), skillKey: z.string(), versionId: z.uuid(), revisionNumber: z.number().int().nullable(), requestId: z.uuid(),
  }).nullable(),
  rejectedReason: z.string().nullable(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type GovernanceLessonState = z.infer<typeof governanceLessonStateSchema>;
export type GovernanceLessonKind = z.infer<typeof governanceLessonKindSchema>;
export type GovernanceLessonInput = z.infer<typeof governanceLessonInputSchema>;
export type GovernanceLessonSupersede = z.infer<typeof governanceLessonSupersedeSchema>;
export type GovernanceLessonQuery = z.infer<typeof governanceLessonQuerySchema>;
export type GovernanceLessonVerification = z.infer<typeof governanceLessonVerificationSchema>;
export type GovernanceLesson = z.infer<typeof governanceLessonSchema>;

// ─── Phase 5C: organizational history, measured before/after and read-only recommendations ───

export const GOVERNANCE_HISTORY_MAX_DAYS = 31;
export const GOVERNANCE_HISTORY_DEFAULT_DAYS = 7;
export const GOVERNANCE_HISTORY_DEFAULT_LIMIT = 25;
export const GOVERNANCE_HISTORY_MAX_LIMIT = 50;
/** Longest free-text history search term. */
export const GOVERNANCE_HISTORY_QUERY_MAX = 100;
/** Recorded actor types (native activity_log actorType); plugin rows are activity only (e.g. plugin-managed hires). */
export const GOVERNANCE_HISTORY_ACTOR_TYPES = ["user", "agent", "system", "plugin"] as const;
export const GOVERNANCE_HISTORY_OUTCOMES = ["applied", "invalidated", "denied"] as const;

const historyFilterText = (max: number) => z.string().trim().min(1).max(max);

export const governanceHistoryQuerySchema = z.object({
  from: z.iso.datetime().optional(),
  to: z.iso.datetime().optional(),
  /** Opaque cursor from a previous page's nextCursor. Reuse it only with the same filters. */
  cursor: z.string().trim().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(GOVERNANCE_HISTORY_MAX_LIMIT).optional(),
  /** Audit-log filters (all optional, combined with AND). See the history `rules.filters` text for their exact meaning. */
  actorType: z.enum(GOVERNANCE_HISTORY_ACTOR_TYPES).optional(),
  actorId: historyFilterText(200).optional(),
  /** Exact request kind (e.g. agent_set_model) or activity action (e.g. governance.request_denied). */
  action: historyFilterText(100).regex(/^[a-z0-9_.]+$/, "Invalid action").optional(),
  entityType: historyFilterText(64).regex(/^[a-z0-9_]+$/, "Invalid entity type").optional(),
  entityId: historyFilterText(200).optional(),
  agentId: z.uuid().optional(),
  outcome: z.enum(GOVERNANCE_HISTORY_OUTCOMES).optional(),
  /** Case-insensitive substring over action/kind, invalidation state and the reason/summary text. */
  q: historyFilterText(GOVERNANCE_HISTORY_QUERY_MAX).optional(),
}).strict();

/** Kinds whose applied changes get a before/after measurement. */
export const GOVERNANCE_MEASURED_ACTIONS = [
  "agent_set_model", "agent_set_skills", "routine_set_schedule", "routine_pause", "routine_resume", "agent_soft_retire", "worker_hire",
] as const;

export const governanceMeasurementWindowSchema = experimentWindowMetricsSchema.extend({
  sample: z.enum(["ok", "insufficient_sample"]),
  /** Models billed in the window (cost_events.model): model -> runs with a cost event for it. */
  observedModels: z.record(z.string(), z.number().int().nonnegative()),
  /** The registry read only the newest runs of the window. */
  truncated: z.boolean(),
});

export const governanceMeasurementSchema = z.object({
  status: z.enum(["measured", "confounded", "insufficient_sample", "no_baseline", "pending", "not_activated", "not_measurable"]),
  /** Why the status is what it is, in plain words. */
  statusReason: z.string(),
  subjectAgentId: z.uuid().nullable(),
  /** The native change point the windows are split at, and where it came from. */
  changeAt: z.string().datetime().nullable(),
  changeSource: z.enum(["config_revision", "routine_revision", "applied_at", "hire_approval", "none"]),
  /** Length of each window in days; 0 while the after window has not opened. */
  windowDays: z.number().nonnegative(),
  exclusionHours: z.number().int().nonnegative(),
  minSample: z.number().int().positive(),
  before: governanceMeasurementWindowSchema.nullable(),
  after: governanceMeasurementWindowSchema.nullable(),
  /**
   * Other changes inside the windows. `revision_mismatch` (model/skills kinds): runs attributed by the Phase 4A
   * registry to a revision other than the post-change one in the after window, or to the post-change revision in
   * the before window; `runs` counts them.
   */
  confounders: z.array(z.object({ kind: z.string(), id: z.string(), at: z.string().datetime(),
    runs: z.number().int().nonnegative().optional() })),
  /** agent_set_model only: the new model appears in the after window's billed models (null when nothing was billed with a model). */
  modelConfirmed: z.boolean().nullable(),
  /**
   * agent_set_model only: the new model's share of the after window's billed (run, model) pairs, 0..1, so mixed
   * usage is visible (null when nothing was billed with a model).
   */
  modelShare: z.number().min(0).max(1).nullable(),
  /**
   * after - before. Each delta is null when withheld; deltaWithheld lists why. When status is `confounded` the
   * deltas are still reported but are not attributable to this change alone, and deltaWithheld contains `confounded`.
   */
  delta: z.object({
    successRate: z.number().nullable(),
    providerFailureShare: z.number().nullable(),
    verifiedRate: z.number().nullable(),
    costPerRunCents: z.number().nullable(),
  }),
  deltaWithheld: z.array(z.string()),
});

export const governanceHistoryActivitySchema = z.object({
  id: z.uuid(),
  action: z.string(),
  at: z.string().datetime(),
  actorType: z.string(),
  actorId: z.string().nullable(),
  entityType: z.string(),
  /** Null when redacted. */
  entityId: z.string().nullable(),
  governanceRequestId: z.uuid().nullable(),
  /** Sanitized details; null when redacted. */
  details: z.record(z.string(), z.unknown()).nullable(),
  /** The entry references a task the caller cannot read (or one that no longer exists). */
  redacted: z.boolean(),
});

export const governanceHistoryRequestSchema = z.object({
  id: z.uuid(),
  action: governanceRequestActionSchema,
  origin: z.enum(["agent", "system"]),
  outcome: z.enum(["applied", "invalidated"]),
  /** applied, or the invalidation reason (expired, rejected, policy_changed, stale_revision, approval_cancelled, superseded). */
  state: z.string(),
  at: z.string().datetime(),
  createdAt: z.string().datetime(),
  proposedByAgentId: z.uuid().nullable(),
  appliedBy: z.object({ type: z.enum(["user", "system"]), id: z.string() }).nullable(),
  target: z.object({ type: z.string(), id: z.string().nullable() }),
  policyRevision: z.number().int(),
  approvalId: z.uuid().nullable(),
  preRevisionId: z.uuid().nullable(),
  postRevisionId: z.uuid().nullable(),
  /** Sanitized parameters (strings truncated); null when redacted. */
  params: z.record(z.string(), z.unknown()).nullable(),
  /** Selected scalar fields of the apply result; null when redacted or invalidated. */
  result: z.record(z.string(), z.unknown()).nullable(),
  relatedActivity: z.array(z.object({ id: z.uuid(), action: z.string(), at: z.string().datetime() })),
  measurement: governanceMeasurementSchema.nullable(),
  redacted: z.boolean(),
});

export const governanceHistoryEntrySchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("request"), at: z.string().datetime(), request: governanceHistoryRequestSchema }),
  z.object({ type: z.literal("activity"), at: z.string().datetime(), activity: governanceHistoryActivitySchema }),
]);

export const governanceHistorySchema = z.object({
  generatedAt: z.string().datetime(),
  range: z.object({ from: z.string().datetime(), to: z.string().datetime() }),
  limit: z.number().int().positive(),
  /** The filters applied to this page (absent keys were not filtered). */
  filters: governanceHistoryQuerySchema.omit({ from: true, to: true, cursor: true, limit: true }).strict(),
  entries: z.array(governanceHistoryEntrySchema),
  nextCursor: z.string().nullable(),
  rules: z.record(z.string(), z.string()),
});

export const GOVERNANCE_RECOMMENDATION_KINDS = [
  "consolidation_candidate", "specialization_candidate", "unused_worker", "routine_frequency", "resource_allocation",
] as const;

export const governanceRecommendationSchema = z.object({
  /** Deterministic id: kind plus the subjects, so the same evidence yields the same id. */
  id: z.string(),
  kind: z.enum(GOVERNANCE_RECOMMENDATION_KINDS),
  title: z.string(),
  detail: z.string(),
  agentIds: z.array(z.uuid()),
  routineId: z.uuid().nullable(),
  /** The existing path to act on it: a governance request kind, a native Board control, or proposal text only. */
  via: z.object({
    type: z.enum(["governance_request", "native_board_control", "proposal_only"]),
    action: z.string().nullable(),
    path: z.string().nullable(),
  }),
  /** Runs or events the evidence rests on. */
  sampleSize: z.number().int().nonnegative(),
  evidence: z.record(z.string(), z.unknown()),
  rule: z.string(),
});

export const governanceRecommendationsSchema = z.object({
  generatedAt: z.string().datetime(),
  window: z.object({ from: z.string().datetime(), to: z.string().datetime(), days: z.number().int().positive() }),
  minSample: z.number().int().positive(),
  recommendations: z.array(governanceRecommendationSchema),
  thresholds: z.record(z.string(), z.string()),
  /** Changes governance never makes or proposes as executable kinds. */
  unsupported: z.array(z.object({ key: z.string(), reason: z.string() })),
  truncated: z.boolean(),
});

export type GovernanceEvolutionPolicy = z.infer<typeof governanceEvolutionPolicySchema>;
export type GovernanceHistoryQuery = z.infer<typeof governanceHistoryQuerySchema>;
export type GovernanceHistoryFilters = Omit<GovernanceHistoryQuery, "from" | "to" | "cursor" | "limit">;
export type GovernanceMeasurementWindow = z.infer<typeof governanceMeasurementWindowSchema>;
export type GovernanceMeasurement = z.infer<typeof governanceMeasurementSchema>;
export type GovernanceHistoryActivity = z.infer<typeof governanceHistoryActivitySchema>;
export type GovernanceHistoryRequest = z.infer<typeof governanceHistoryRequestSchema>;
export type GovernanceHistoryEntry = z.infer<typeof governanceHistoryEntrySchema>;
export type GovernanceHistory = z.infer<typeof governanceHistorySchema>;
export type GovernanceRecommendation = z.infer<typeof governanceRecommendationSchema>;
export type GovernanceRecommendations = z.infer<typeof governanceRecommendationsSchema>;

/**
 * Policy dry-run preview (spec section 14). The candidate policy is taken as a plain object so schema problems come
 * back as validation issues instead of a 400. Nothing is written.
 */
export const governancePolicyPreviewInputSchema = z.object({
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  policy: z.record(z.string(), z.unknown()),
}).strict();

export const GOVERNANCE_POLICY_PREVIEW_ISSUE_CODES = [
  "schema", "stale_revision", "unknown_protected_agents", "unknown_skill_keys", "unknown_recovery_excluded_agents",
  "unknown_coverage_agents", "unknown_request_kinds", "unknown_owner_decider",
] as const;

export const GOVERNANCE_POLICY_PREVIEW_EFFECTS = [
  "governance_enabled", "governance_disabled", "observe_read_only", "emergency_stop_engaged", "emergency_stop_released",
  "objectives_notified", "owner_decisions_enabled", "owner_decisions_disabled", "owner_decisions_decider_changed",
] as const;

const governancePolicyPreviewAgentSchema = z.object({ id: z.uuid(), name: z.string().nullable() });

export const governancePolicyPreviewSchema = z.object({
  currentRevision: z.number().int().nonnegative(),
  expectedRevision: z.number().int().nonnegative(),
  /** The revision a save would create. */
  nextRevision: z.number().int().positive(),
  /** True when a save of this candidate with this expectedRevision would be accepted now. */
  valid: z.boolean(),
  issues: z.array(z.object({
    code: z.enum(GOVERNANCE_POLICY_PREVIEW_ISSUE_CODES),
    path: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  })),
  /** The candidate as the server parses it; null when it fails the schema. */
  policy: governancePolicySchema.nullable(),
  /** Field-level differences from the current policy (dotted paths; arrays compared whole). */
  changes: z.array(governancePolicyChangeSchema),
  mode: z.object({
    before: governanceModeSchema,
    after: governanceModeSchema.nullable(),
    emergencyStopBefore: z.boolean(),
    emergencyStopAfter: z.boolean().nullable(),
    effects: z.array(z.enum(GOVERNANCE_POLICY_PREVIEW_EFFECTS)),
  }),
  autoApply: z.object({
    kindsAdded: z.array(z.enum(GOVERNANCE_AUTO_APPLY_KINDS)),
    kindsRemoved: z.array(z.enum(GOVERNANCE_AUTO_APPLY_KINDS)),
    /** Kinds that would apply without approval (Policy autonomy without the emergency stop). */
    effectiveBefore: z.array(z.enum(GOVERNANCE_AUTO_APPLY_KINDS)),
    effectiveAfter: z.array(z.enum(GOVERNANCE_AUTO_APPLY_KINDS)),
    dailyLimitBefore: z.number().int().nullable(),
    dailyLimitAfter: z.number().int().nullable(),
  }),
  catalog: z.object({
    modelsAdded: z.array(governanceExperimentModelSchema),
    modelsRemoved: z.array(governanceExperimentModelSchema),
    skillsAdded: z.array(z.string()),
    skillsRemoved: z.array(z.string()),
    maxConcurrentBefore: z.number().int().nullable(),
    maxConcurrentAfter: z.number().int().nullable(),
  }),
  hire: z.object({
    disabledReasonBefore: z.enum(["hire_caps", "catalog"]).nullable(),
    disabledReasonAfter: z.enum(["hire_caps", "catalog"]).nullable(),
  }),
  protectedAgents: z.object({ added: z.array(governancePolicyPreviewAgentSchema), removed: z.array(governancePolicyPreviewAgentSchema) }),
  /** Open requests the save would close: exactly the selection the save uses. Empty when invalid. */
  invalidatedRequests: z.array(z.object({
    id: z.uuid(),
    action: governanceRequestActionSchema,
    origin: z.enum(["agent", "system"]),
    targetType: z.string(),
    targetId: z.uuid().nullable(),
    approvalId: z.uuid().nullable(),
    policyRevision: z.number().int().nonnegative(),
    reason: z.enum(["policy_changed", "expired", "rejected"]),
    /** The request names a model or skill the candidate catalog no longer lists, so a re-proposal would be refused. */
    catalogConflict: z.boolean(),
  })),
  /** Experiments the save would affect. Empty when invalid. */
  experiments: z.array(z.object({
    experimentId: z.uuid(),
    agentId: z.uuid(),
    state: governanceExperimentStateSchema,
    /**
     * start_request_closed: a proposal whose start request is closed (recorded as stopped);
     * decision_refiled: a pending keep/rollback decision re-filed for the new revision, awaiting the owner;
     * rollback_auto_apply_eligible: a pending rollback re-filed under Policy autonomy with experiment_rollback
     *   pre-authorized; applied automatically when the candidate is still the agent's latest revision and the daily
     *   automatic-apply limit allows, otherwise it awaits the owner;
     * decision_paused: a pending decision not re-filed (Disabled, Observe or emergency stop);
     * evaluation_paused: a running experiment whose evaluator is dormant (Disabled or emergency stop);
     * catalog_only: unaffected now, but its candidate is outside the candidate catalog.
     */
    effect: z.enum(["start_request_closed", "decision_refiled", "rollback_auto_apply_eligible", "decision_paused", "evaluation_paused",
      "catalog_only"]),
    catalogConflict: z.boolean(),
  })),
  /** Governed hires still pending native approval that the save would withdraw (native rejectHire). Empty when invalid. */
  staleHires: z.array(z.object({
    requestId: z.uuid(), agentId: z.uuid(), agentName: z.string().nullable(), policyRevision: z.number().int().nonnegative(),
  })),
});

export type GovernancePolicyPreviewInput = z.infer<typeof governancePolicyPreviewInputSchema>;
export type GovernancePolicyPreview = z.infer<typeof governancePolicyPreviewSchema>;

// ─── Agent tool surface: decision outcomes, dry-run check, effective policy (spec 5.1, 6) ──────────

/** Decision outcomes of a governance dry-run check (spec 5.1). */
export const GOVERNANCE_DECISION_OUTCOMES = [
  "allowed", "requires_human_approval", "requires_verification", "denied", "disabled", "unsupported",
] as const;
export const governanceDecisionOutcomeSchema = z.enum(GOVERNANCE_DECISION_OUTCOMES);


/**
 * Result of POST …/agent-requests/check: the exact submit admission, evaluated without writing. Not a grant: the
 * state can change before a submit, and apply re-checks everything.
 */
export const governanceRequestCheckSchema = z.object({
  outcome: governanceDecisionOutcomeSchema,
  /** The proposed kind; null when the action is not a governance kind. */
  kind: governanceRequestActionSchema.nullable(),
  /** True when a submit now would apply without a native approval card (Policy autonomy pre-authorization). */
  wouldAutoApply: z.boolean(),
  policyRevision: z.number().int().nonnegative().nullable(),
  /** The HTTP status POST …/agent-requests would return for this body now. */
  submitStatus: z.number().int(),
  /** Set when the idempotency key replays an existing request: a submit returns that request unchanged. */
  replayOfRequestId: z.uuid().nullable(),
  reasons: z.array(z.object({
    code: z.string(),
    message: z.string(),
    details: z.record(z.string(), z.unknown()).optional(),
  })),
  nextStep: z.string(),
});

/** One request kind as the calling agent sees it under the effective policy. */
export const governanceAgentPolicyKindSchema = z.object({
  kind: governanceRequestActionSchema,
  /** False when a submit of this kind is refused for every target now (mode, emergency stop, cap, missing owner setting). */
  available: z.boolean(),
  unavailableReason: z.string().nullable(),
  /** Who may propose it and for which targets (the server enforces this per target; check for a specific body). */
  proposerScope: z.string(),
  /** Applies without a native card when proposed now (Policy autonomy pre-authorization, subject to the company daily cap). */
  autoApply: z.boolean(),
  risk: z.enum(["low", "medium", "high"]),
});

/** GET …/agent-policy: the caller-visible effective policy. Never other agents' data or secrets. */
export const governanceAgentPolicySchema = z.object({
  revision: z.number().int().nonnegative(),
  mode: governanceModeSchema,
  emergencyStop: z.boolean(),
  /** True when proposals are accepted (Approval or Policy autonomy, emergency stop off). */
  proposalsOpen: z.boolean(),
  kinds: z.array(governanceAgentPolicyKindSchema),
  autoApply: z.object({
    /** Pre-authorized kinds in effect now (empty outside Policy autonomy or under the emergency stop). */
    kinds: z.array(z.enum(GOVERNANCE_AUTO_APPLY_KINDS)),
    /** Company-wide rolling 24-hour cap on automatic applies; null when nothing is pre-authorized. */
    dailyLimit: z.number().int().positive().nullable(),
  }),
  caps: z.object({
    dailyProposalLimit: z.number().int().positive(),
    dailyProposalsUsed: z.number().int().nonnegative(),
    dailyProposalsLeft: z.number().int().nonnegative(),
    requestExpiryHours: z.number().int().positive(),
    minScheduleIntervalMinutes: z.number().int().positive(),
    experimentsMaxConcurrent: z.number().int().positive().nullable(),
  }),
  /** Owner catalog entries relevant to the caller: models for its own adapter type, and the skill keys. */
  catalog: z.object({
    configured: z.boolean(),
    adapterType: z.string().nullable(),
    models: z.array(z.string()),
    skillKeys: z.array(z.string()),
    /** True when the owner allows every company skill: any key of the company skill library may be proposed. */
    allSkills: z.boolean().optional(),
  }),
  /** Governed hiring caps; null while hiring is not enabled. */
  hire: z.object({
    allowedAdapterTypes: z.array(z.string()),
    allowedRoles: z.array(z.string()),
    maxMonthlyBudgetCents: z.number().int().positive(),
    maxHiresPerDay: z.number().int().positive(),
    models: z.array(governanceExperimentModelSchema),
    /**
     * paperclip_runner hires only: the runner runtimes a hire can name now (a working company agent uses each).
     * Send them as `provider` and `acpxAgent`. Empty when Runner hires are not allowed or no agent uses a supported runtime.
     * `models` are the models a hire on that runtime can name now: in the owner catalog and offered by the runtime.
     */
    runnerRuntimes: z.array(z.object({ provider: z.string(), acpxAgent: z.string().nullable(), models: z.array(z.string()).optional() })).optional(),
    /** Where the company stands against the hire caps now, so an agent need not learn them from a refusal. */
    usage: z.object({
      activeWorkers: z.number().int().nonnegative(), maxActiveWorkers: z.number().int().nonnegative(),
      hiresLastDay: z.number().int().nonnegative(), openHireRequests: z.number().int().nonnegative(),
    }).optional(),
  }).nullable(),
  /** Company provider-recovery bounds that apply to the caller's runs (Policy autonomy only; null otherwise). */
  recovery: z.object({
    graceSeconds: z.number().int().nonnegative(),
    dailyLimit: z.number().int().positive(),
    minSpacingSeconds: z.number().int().nonnegative().nullable(),
    /** True when the owner excluded the caller's tasks from automatic Retry (manual Retry stays). The list itself is not shown. */
    callerExcluded: z.boolean(),
    /** Recovery configuration (spec 9.5). Each field is present only when the owner set it; absent = native behaviour. */
    allowedFailureClasses: z.array(z.enum(GOVERNANCE_RECOVERY_FAILURE_CLASSES)).optional(),
    maxAttemptsPerIncident: z.number().int().positive().optional(),
    maxRecoveryAgeHours: z.number().int().positive().optional(),
    backoffCeilingSeconds: z.number().int().nonnegative().optional(),
    jitterSeconds: z.number().int().nonnegative().optional(),
  }).nullable(),
  /** True when the owner protected the caller from governed soft retirement. Other agents' protection is not shown. */
  callerProtected: z.boolean(),
  /** Owner decision delegation: whether it is on, whether the caller is the decider, and the owner's settings. */
  ownerDecisions: z.object({
    enabled: z.boolean(),
    isDecider: z.boolean(),
    waitMinutes: z.number().int().nonnegative(),
    waitHours: z.number().nonnegative(),
    kinds: z.array(z.enum(GOVERNANCE_OWNER_DECISION_KINDS)),
  }).optional(),
});

export const governanceAgentMetricsQuerySchema = z.object({
  windowDays: z.coerce.number().int().min(1).max(GOVERNANCE_PERFORMANCE_MAX_WINDOW_DAYS).optional(),
  minSample: z.coerce.number().int().min(1).max(1000).optional(),
}).strict();

/** GET …/agent-capabilities: the caller's own capability row and those of agents below it in the reportsTo chain. */
export const governanceAgentCapabilitiesSchema = z.object({
  generatedAt: z.string().datetime(),
  windowStart: z.string().datetime(),
  agentId: z.uuid(),
  agents: z.array(governanceCapabilitySchema.extend({ relation: z.enum(["self", "report"]) })),
});

export type GovernanceDecisionOutcome = z.infer<typeof governanceDecisionOutcomeSchema>;
export type GovernanceRequestCheck = z.infer<typeof governanceRequestCheckSchema>;
export type GovernanceAgentPolicyKind = z.infer<typeof governanceAgentPolicyKindSchema>;
export type GovernanceAgentPolicy = z.infer<typeof governanceAgentPolicySchema>;
export type GovernanceAgentMetricsQuery = z.infer<typeof governanceAgentMetricsQuerySchema>;
export type GovernanceAgentCapabilities = z.infer<typeof governanceAgentCapabilitiesSchema>;
