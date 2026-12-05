import type { GovernancePolicy, GovernancePolicyRevision, GovernanceRequest, GovernanceRecoveryIncident } from "@paperclipai/shared";
import { api } from "./client";

function governancePath(companyId: string) {
  return `/companies/${companyId}/governance`;
}

export const governanceApi = {
  get: (companyId: string) => api.get<GovernancePolicyRevision>(governancePath(companyId)),
  save: (companyId: string, expectedRevision: number, policy: GovernancePolicy) =>
    api.patch<GovernancePolicyRevision>(governancePath(companyId), { expectedRevision, policy }),
  recovery: (companyId: string) => api.get<GovernanceRecoveryIncident[]>(`${governancePath(companyId)}/recovery`),
  requests: (companyId: string) => api.get<GovernanceRequest[]>(`${governancePath(companyId)}/requests`),
  applyRequest: (companyId: string, requestId: string) =>
    api.post<GovernanceRequest>(`${governancePath(companyId)}/requests/${requestId}/apply`, {}),
  cancelRecovery: (companyId: string, actionId: string) => api.post<void>(`${governancePath(companyId)}/recovery/${actionId}/cancel`, {}),
};
