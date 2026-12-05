import { z } from "zod";

export const governanceModeSchema = z.enum(["disabled", "observe", "approval", "policy_autonomy"]);

/** Request kinds an owner may allow to apply without a per-action approval. Narrowing only. */
export const GOVERNANCE_AUTO_APPLY_KINDS = ["routine_pause"] as const;
/** Default minimum interval between two runs of a governed routine schedule. */
export const GOVERNANCE_DEFAULT_MIN_SCHEDULE_INTERVAL_MINUTES = 15;
/** Default rolling 24-hour cap on automatically applied governance requests per company. */
export const GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT = 3;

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
  /** Policy autonomy only: kinds applied without a native approval, under a daily company cap. */
  autoApply: z.object({
    kinds: z.array(z.enum(GOVERNANCE_AUTO_APPLY_KINDS)).min(1).max(GOVERNANCE_AUTO_APPLY_KINDS.length),
    dailyLimit: z.number().int().min(1).max(20).optional(),
  }).strict().optional(),
}).strict().superRefine((policy, ctx) => {
  if (policy.autoApply && policy.mode !== "policy_autonomy") {
    ctx.addIssue({ code: "custom", path: ["autoApply"], message: "Automatic apply is accepted only in Policy autonomy mode." });
  }
  if (policy.autoApply && new Set(policy.autoApply.kinds).size !== policy.autoApply.kinds.length) {
    ctx.addIssue({ code: "custom", path: ["autoApply", "kinds"], message: "Each kind may be listed once." });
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
] as const;
export const governanceRequestActionSchema = z.enum(GOVERNANCE_REQUEST_ACTIONS);
export const governanceRequestTargetTypeSchema = z.enum(["recovery_incident", "routine", "issue"]);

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
  state: z.enum(["awaiting_approval", "authorized", "rejected", "expired", "canceled", "succeeded"]),
  policyRevision: z.number().int(),
  expiresAt: z.string().datetime(),
  /** Native routine revision before and after a governed routine change, for native restore. */
  preRevisionId: z.uuid().nullable(),
  postRevisionId: z.uuid().nullable(),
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

export const governanceCapabilitiesSchema = z.object({
  generatedAt: z.string().datetime(),
  windowStart: z.string().datetime(),
  agents: z.array(governanceCapabilitySchema),
});

export type GovernanceTimerHeartbeatClass = z.infer<typeof governanceTimerHeartbeatClassSchema>;
export type GovernanceCapability = z.infer<typeof governanceCapabilitySchema>;
export type GovernanceCapabilities = z.infer<typeof governanceCapabilitiesSchema>;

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
