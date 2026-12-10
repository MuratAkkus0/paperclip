import type {
  GovernanceOwnerDecisionKind, GovernanceCapabilities, GovernanceExperiment, GovernanceHistory, GovernanceHistoryFilters, GovernanceRecommendations, GovernanceLesson, GovernanceObjective, GovernancePerformance, GovernanceObjectiveInput, GovernancePolicy, GovernancePolicyPreview, GovernancePolicyRevision, GovernancePolicyRevisionHistoryEntry,
  GovernanceRequest, GovernanceRecoveryIncident, GovernanceRetirement, GovernanceStarterRoutine, GovernanceStarterRoutineInstall,
  GovernanceStarterRoutineInstalled, GovernanceStarterRoutineKey, GovernanceSummary, GovernanceHealthMetrics,
} from "@paperclipai/shared";
import { api } from "./client";

export interface GovernanceRetirementReinstateResult {
  agentId: string;
  retirementId: string;
  routinesRestored: Array<{ routineId: string; preRevisionId: string; postRevisionId: string | null; triggersRecomputed: number }>;
  routinesSkipped: Array<{ routineId: string; reason: string }>;
}

/** One question, confirmation, verdict list, task suggestion or decision card addressed to the owner and routed to the decider agent. */
export interface GovernanceOwnerDecisionItem {
  itemType: "interaction" | "decision" | "governance_request";
  itemId: string;
  kind: GovernanceOwnerDecisionKind;
  nativeKind: string;
  issueId: string | null;
  issueIdentifier: string | null;
  issueTitle: string | null;
  createdByAgentId: string | null;
  createdByAgentName: string | null;
  title: string | null;
  prompt: string | null;
  details: unknown;
  createdAt: string;
  dueAt: string;
  routedAt: string | null;
  expiresAt: string | null;
}

export type GovernanceOwnerDecisionState = "answered" | "escalated" | "refused" | "skipped";

/** An outcome of the past 30 days. `kind` and `title` are null when the card behind it is gone; `rationale` is agent-written text. */
export interface GovernanceOwnerDecisionOutcome {
  id: string;
  itemType: "interaction" | "decision" | "governance_request";
  itemId: string;
  issueId: string | null;
  kind: GovernanceOwnerDecisionKind | null;
  title: string | null;
  createdByAgentId: string | null;
  state: GovernanceOwnerDecisionState;
  reason: string | null;
  rationale: string | null;
  deciderAgentId: string | null;
  accountableUserId: string | null;
  routedAt: string | null;
  resolvedAt: string | null;
  outcome: unknown;
}

export interface GovernanceOwnerDecisions {
  enabled: boolean;
  /** True only while delegation is in force (switched on, with a usable decider). */
  active: boolean;
  deciderAgentId: string | null;
  waitMinutes: number;
  kinds: GovernanceOwnerDecisionKind[];
  items: GovernanceOwnerDecisionItem[];
  waiting: GovernanceOwnerDecisionItem[];
  recent: GovernanceOwnerDecisionOutcome[];
}

function governancePath(companyId: string) {
  return `/companies/${companyId}/governance`;
}

export const governanceApi = {
  get: (companyId: string) => api.get<GovernancePolicyRevision>(governancePath(companyId)),
  save: (companyId: string, expectedRevision: number, policy: GovernancePolicy) =>
    api.patch<GovernancePolicyRevision>(governancePath(companyId), { expectedRevision, policy }),
  /** Dry run of save: validation, field changes and the requests, experiments and hires the save would affect. Writes nothing. */
  previewPolicy: (companyId: string, expectedRevision: number, policy: Record<string, unknown>) =>
    api.post<GovernancePolicyPreview>(`${governancePath(companyId)}/policy/preview`, { expectedRevision, policy }),
  /** Up to 50 recent policy revisions, newest first, each with its field changes from the previous revision. */
  revisions: (companyId: string) => api.get<GovernancePolicyRevisionHistoryEntry[]>(`${governancePath(companyId)}/revisions`),
  recovery: (companyId: string) => api.get<GovernanceRecoveryIncident[]>(`${governancePath(companyId)}/recovery`),
  objectives: (companyId: string) => api.get<GovernanceObjective[]>(`${governancePath(companyId)}/objectives`),
  saveObjective: (companyId: string, goalId: string, input: GovernanceObjectiveInput) =>
    api.patch<GovernanceObjective>(`${governancePath(companyId)}/objectives/${goalId}`, input),
  requests: (companyId: string) => api.get<GovernanceRequest[]>(`${governancePath(companyId)}/requests`),
  applyRequest: (companyId: string, requestId: string) =>
    api.post<GovernanceRequest>(`${governancePath(companyId)}/requests/${requestId}/apply`, {}),
  capabilities: (companyId: string) => api.get<GovernanceCapabilities>(`${governancePath(companyId)}/capabilities`),
  performance: (companyId: string, query: { windowDays?: number; agentId?: string } = {}) => {
    const params = new URLSearchParams();
    if (query.windowDays) params.set("windowDays", String(query.windowDays));
    if (query.agentId) params.set("agentId", query.agentId);
    const search = params.toString();
    return api.get<GovernancePerformance>(`${governancePath(companyId)}/performance${search ? `?${search}` : ""}`);
  },
  retirements: (companyId: string) => api.get<GovernanceRetirement[]>(`${governancePath(companyId)}/retirements`),
  reinstateRetirement: (companyId: string, retirementId: string) =>
    api.post<GovernanceRetirementReinstateResult>(`${governancePath(companyId)}/retirements/${retirementId}/reinstate`, {}),
  experiments: (companyId: string) => api.get<GovernanceExperiment[]>(`${governancePath(companyId)}/experiments`),
  stopExperiment: (companyId: string, experimentId: string) =>
    api.post<{ experiment: GovernanceExperiment; rollbackRequestId: string | null }>(
      `${governancePath(companyId)}/experiments/${experimentId}/stop`, {}),
  lessons: (companyId: string, state?: GovernanceLesson["state"]) =>
    api.get<GovernanceLesson[]>(`${governancePath(companyId)}/lessons${state ? `?state=${state}` : ""}`),
  verifyLesson: (companyId: string, lessonId: string) =>
    api.post<GovernanceLesson>(`${governancePath(companyId)}/lessons/${lessonId}/verify`, {}),
  rejectLesson: (companyId: string, lessonId: string, reason: string) =>
    api.post<GovernanceLesson>(`${governancePath(companyId)}/lessons/${lessonId}/reject`, { reason }),
  summary: (companyId: string) => api.get<GovernanceSummary>(`${governancePath(companyId)}/summary`),
  /** Deterministic health metrics (queue backlog, latencies, denials, duplicates, outcomes) for the last 7 days; owner-only. */
  health: (companyId: string) => api.get<GovernanceHealthMetrics>(`${governancePath(companyId)}/health`),
  history: (companyId: string, query: { from?: string; to?: string; cursor?: string; limit?: number } & GovernanceHistoryFilters = {}) => {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query)) if (value !== undefined) params.set(key, String(value));
    const search = params.toString();
    return api.get<GovernanceHistory>(`${governancePath(companyId)}/history${search ? `?${search}` : ""}`);
  },
  recommendations: (companyId: string) => api.get<GovernanceRecommendations>(`${governancePath(companyId)}/recommendations`),
  starterRoutines: (companyId: string) => api.get<GovernanceStarterRoutine[]>(`${governancePath(companyId)}/starter-routines`),
  installStarterRoutine: (companyId: string, key: GovernanceStarterRoutineKey, input: GovernanceStarterRoutineInstall) =>
    api.post<GovernanceStarterRoutineInstalled>(`${governancePath(companyId)}/starter-routines/${key}`, input),
  /** Owner view of decision delegation: settings, items with the decider, items still in the owner's wait, recent outcomes. */
  ownerDecisions: (companyId: string) => api.get<GovernanceOwnerDecisions>(`${governancePath(companyId)}/owner-decisions`),
  cancelRecovery: (companyId: string, actionId: string) => api.post<void>(`${governancePath(companyId)}/recovery/${actionId}/cancel`, {}),
};
