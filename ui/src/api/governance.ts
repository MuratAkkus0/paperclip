import type {
  GovernanceCapabilities, GovernanceObjective, GovernanceObjectiveInput, GovernancePolicy, GovernancePolicyRevision,
  GovernanceRequest, GovernanceRecoveryIncident, GovernanceStarterRoutine, GovernanceStarterRoutineInstall,
  GovernanceStarterRoutineInstalled, GovernanceStarterRoutineKey, GovernanceSummary,
} from "@paperclipai/shared";
import { api } from "./client";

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
  summary: (companyId: string) => api.get<GovernanceSummary>(`${governancePath(companyId)}/summary`),
  starterRoutines: (companyId: string) => api.get<GovernanceStarterRoutine[]>(`${governancePath(companyId)}/starter-routines`),
  installStarterRoutine: (companyId: string, key: GovernanceStarterRoutineKey, input: GovernanceStarterRoutineInstall) =>
    api.post<GovernanceStarterRoutineInstalled>(`${governancePath(companyId)}/starter-routines/${key}`, input),
  cancelRecovery: (companyId: string, actionId: string) => api.post<void>(`${governancePath(companyId)}/recovery/${actionId}/cancel`, {}),
};
