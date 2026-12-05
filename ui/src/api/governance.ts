import type {
  GovernanceCapabilities, GovernanceObjective, GovernanceObjectiveInput, GovernancePolicy, GovernancePolicyRevision,
  GovernanceRequest, GovernanceRecoveryIncident, GovernanceRetirement, GovernanceStarterRoutine, GovernanceStarterRoutineInstall,
  GovernanceStarterRoutineInstalled, GovernanceStarterRoutineKey, GovernanceSummary,
} from "@paperclipai/shared";
import { api } from "./client";

export interface GovernanceRetirementReinstateResult {
  agentId: string;
  retirementId: string;
  routinesRestored: Array<{ routineId: string; preRevisionId: string; postRevisionId: string | null; triggersRecomputed: number }>;
  routinesSkipped: Array<{ routineId: string; reason: string }>;
}

function governancePath(companyId: string) {
  return `/companies/${companyId}/governance`;
}

export const governanceApi = {
  get: (companyId: string) => api.get<GovernancePolicyRevision>(governancePath(companyId)),
  save: (companyId: string, expectedRevision: number, policy: GovernancePolicy) =>
    api.patch<GovernancePolicyRevision>(governancePath(companyId), { expectedRevision, policy }),
  recovery: (companyId: string) => api.get<GovernanceRecoveryIncident[]>(`${governancePath(companyId)}/recovery`),
  objectives: (companyId: string) => api.get<GovernanceObjective[]>(`${governancePath(companyId)}/objectives`),
  saveObjective: (companyId: string, goalId: string, input: GovernanceObjectiveInput) =>
    api.patch<GovernanceObjective>(`${governancePath(companyId)}/objectives/${goalId}`, input),
  requests: (companyId: string) => api.get<GovernanceRequest[]>(`${governancePath(companyId)}/requests`),
  applyRequest: (companyId: string, requestId: string) =>
    api.post<GovernanceRequest>(`${governancePath(companyId)}/requests/${requestId}/apply`, {}),
  capabilities: (companyId: string) => api.get<GovernanceCapabilities>(`${governancePath(companyId)}/capabilities`),
  retirements: (companyId: string) => api.get<GovernanceRetirement[]>(`${governancePath(companyId)}/retirements`),
  reinstateRetirement: (companyId: string, retirementId: string) =>
    api.post<GovernanceRetirementReinstateResult>(`${governancePath(companyId)}/retirements/${retirementId}/reinstate`, {}),
  summary: (companyId: string) => api.get<GovernanceSummary>(`${governancePath(companyId)}/summary`),
  starterRoutines: (companyId: string) => api.get<GovernanceStarterRoutine[]>(`${governancePath(companyId)}/starter-routines`),
  installStarterRoutine: (companyId: string, key: GovernanceStarterRoutineKey, input: GovernanceStarterRoutineInstall) =>
    api.post<GovernanceStarterRoutineInstalled>(`${governancePath(companyId)}/starter-routines/${key}`, input),
  cancelRecovery: (companyId: string, actionId: string) => api.post<void>(`${governancePath(companyId)}/recovery/${actionId}/cancel`, {}),
};
