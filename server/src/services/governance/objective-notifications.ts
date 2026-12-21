import { DELIVERY_QUEUES, notifyDeliveryWork } from "../delivery-work-notifications.js";

export const GOVERNANCE_PLANNING_ORIGIN = "governance_planning";

export function notifyGovernanceObjectives(tx: object, companyId: string, goalId?: string) {
  return notifyDeliveryWork(tx, DELIVERY_QUEUES.governanceObjectives, JSON.stringify({ companyId, goalId }));
}
