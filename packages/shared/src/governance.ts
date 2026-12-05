import { z } from "zod";

export const governanceModeSchema = z.enum(["disabled", "observe", "approval", "policy_autonomy"]);

export const governancePolicySchema = z.object({
  schemaVersion: z.literal(1),
  mode: governanceModeSchema,
  emergencyStop: z.boolean(),
  recovery: z.object({
    graceSeconds: z.number().int().min(0).max(900),
    dailyLimit: z.number().int().min(1).max(50),
    minSpacingSeconds: z.number().int().min(0).max(300).optional(),
  }).strict().optional(),
}).strict();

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

export const governanceRequestInputSchema = z.object({
  action: z.literal("cancel_provider_recovery"),
  incidentId: z.uuid(),
  idempotencyKey: z.uuid(),
}).strict();

export const governanceRequestSchema = governanceRequestInputSchema.omit({ idempotencyKey: true }).extend({
  id: z.uuid(),
  issueId: z.uuid(),
  sourceRunId: z.uuid(),
  approvalId: z.uuid().nullable(),
  state: z.enum(["awaiting_approval", "authorized", "rejected", "expired", "canceled", "succeeded"]),
  policyRevision: z.number().int(),
  expiresAt: z.string().datetime(),
});

export type GovernanceRequestInput = z.infer<typeof governanceRequestInputSchema>;
export type GovernanceRequest = z.infer<typeof governanceRequestSchema>;
