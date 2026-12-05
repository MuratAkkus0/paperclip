import { z } from "zod";

export const governanceModeSchema = z.enum(["disabled", "observe", "approval", "policy_autonomy"]);

/** Request kinds an owner may allow to apply without a per-action approval. Narrowing only. */
export const GOVERNANCE_AUTO_APPLY_KINDS = ["routine_pause", "experiment_rollback"] as const;
/** Default minimum interval between two runs of a governed routine schedule. */
export const GOVERNANCE_DEFAULT_MIN_SCHEDULE_INTERVAL_MINUTES = 15;
/** Default rolling 24-hour cap on automatically applied governance requests per company. */
export const GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT = 3;
/** Most agents an owner may mark as protected from governed soft retirement. */
export const GOVERNANCE_MAX_PROTECTED_AGENTS = 50;
/** Default and largest company limit on running or evaluating governed experiments. */
export const GOVERNANCE_DEFAULT_EXPERIMENTS_MAX_CONCURRENT = 1;
export const GOVERNANCE_MAX_EXPERIMENTS_CONCURRENT = 3;

/** One owner-approved model: experiments may switch an agent of this adapter type to this model only. */
export const governanceExperimentModelSchema = z.object({
  adapterType: z.string().trim().min(1).max(64),
  model: z.string().trim().min(1).max(200),
}).strict();

/**
 * Owner catalog for governed experiments. Without it every experiment_start is
 * refused. Candidates may only change the configured model (to an entry for the
 * agent's adapter type) and/or the desired company skills (to listed keys).
 */
export const governanceExperimentPolicySchema = z.object({
  maxConcurrent: z.number().int().min(1).max(GOVERNANCE_MAX_EXPERIMENTS_CONCURRENT).optional(),
  allowedModels: z.array(governanceExperimentModelSchema).max(50),
  allowedSkillKeys: z.array(z.string().trim().min(1).max(200)).max(100),
}).strict();

export const governancePolicySchema = z.object({
  schemaVersion: z.literal(1),
  mode: governanceModeSchema,
  emergencyStop: z.boolean(),
  recovery: z.object({
    graceSeconds: z.number().int().min(0).max(900),
    dailyLimit: z.number().int().min(1).max(50),
    minSpacingSeconds: z.number().int().min(0).max(300).optional(),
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
    dailyLimit: z.number().int().min(1).max(20).optional(),
  }).strict().optional(),
  /** Owner catalog and limits for governed experiments (Phase 4B). */
  experiments: governanceExperimentPolicySchema.optional(),
}).strict().superRefine((policy, ctx) => {
  if (policy.autoApply && policy.mode !== "policy_autonomy") {
    ctx.addIssue({ code: "custom", path: ["autoApply"], message: "Automatic apply is accepted only in Policy autonomy mode." });
  }
  if (policy.autoApply && new Set(policy.autoApply.kinds).size !== policy.autoApply.kinds.length) {
    ctx.addIssue({ code: "custom", path: ["autoApply", "kinds"], message: "Each kind may be listed once." });
  }
  if (policy.protectedAgentIds && new Set(policy.protectedAgentIds).size !== policy.protectedAgentIds.length) {
    ctx.addIssue({ code: "custom", path: ["protectedAgentIds"], message: "Each agent may be listed once." });
  }
  const models = policy.experiments?.allowedModels.map(entry => `${entry.adapterType}\u0000${entry.model}`) ?? [];
  if (new Set(models).size !== models.length) {
    ctx.addIssue({ code: "custom", path: ["experiments", "allowedModels"], message: "Each adapter type and model may be listed once." });
  }
  const skills = policy.experiments?.allowedSkillKeys ?? [];
  if (new Set(skills).size !== skills.length) {
    ctx.addIssue({ code: "custom", path: ["experiments", "allowedSkillKeys"], message: "Each skill may be listed once." });
  }
});

export const updateGovernancePolicySchema = z.object({
  expectedRevision: z.number().int().min(0).max(2_147_483_646),
  policy: governancePolicySchema,
}).strict();

export type GovernancePolicy = z.infer<typeof governancePolicySchema>;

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

export const governanceRecoveryIncidentSchema = z.object({
  id: z.uuid(),
  issueId: z.uuid(),
  runId: z.uuid().nullable(),
  kind: z.literal("native_provider_usage_limit"),
  state: z.string(),
  resetAt: z.string().datetime().nullable(),
  resetSource: z.enum(["provider", "estimated", "unknown"]),
  automatic: z.boolean(),
  retryRequestId: z.uuid().nullable(),
  retryState: z.string().nullable(),
  retryRunId: z.uuid().nullable(),
  nextAction: z.string(),
  updatedAt: z.string().datetime(),
});

export type GovernancePolicyRevision = z.infer<typeof governancePolicyRevisionSchema>;
export type GovernanceRecoveryIncident = z.infer<typeof governanceRecoveryIncidentSchema>;

export const GOVERNANCE_REQUEST_ACTIONS = [
  "cancel_provider_recovery", "routine_pause", "routine_resume", "routine_set_schedule", "issue_transfer",
  "agent_soft_retire", "agent_reinstate", "experiment_start", "experiment_rollback", "experiment_keep", "lesson_promote",
] as const;
export const governanceRequestActionSchema = z.enum(GOVERNANCE_REQUEST_ACTIONS);
export const governanceRequestTargetTypeSchema = z.enum(["recovery_incident", "routine", "issue", "agent", "experiment", "lesson"]);
/** Most characters in the reason bound to a soft retirement proposal. */
export const GOVERNANCE_RETIREMENT_REASON_MAX = 500;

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
});

export type GovernanceRequestAction = z.infer<typeof governanceRequestActionSchema>;
export type GovernanceRequestInput = z.infer<typeof governanceRequestInputSchema>;
export type GovernanceRequest = z.infer<typeof governanceRequestSchema>;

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
}).strict();

export const governanceObjectiveSchema = governanceObjectiveInputSchema.omit({ expectedRevision: true }).extend({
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
  missing: z.array(governancePerformanceMissingSchema),
});

export const governancePerformanceSchema = z.object({
  generatedAt: z.string().datetime(),
  window: z.object({ from: z.string().datetime(), to: z.string().datetime(), days: z.number().int().positive() }),
  agentId: z.uuid().nullable(),
  minSample: z.number().int().positive(),
  cohorts: z.array(governancePerformanceCohortSchema),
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
