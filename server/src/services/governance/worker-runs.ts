/**
 * Last successful pass of each governance deadline worker, per company, in this server process (spec section 13).
 * Deliberately dependency-free: the deadline workers record here and the health read reads here, so importing it
 * never adds a module to the native import graph. Process memory only: empty after a restart until a worker
 * completes a pass, and other server instances are not seen. The health metrics label this source.
 */
export type GovernanceWorkerQueue = "objectives" | "experiments" | "notifications";

const lastSuccess = new Map<GovernanceWorkerQueue, Map<string, Date>>();

export function recordGovernanceWorkerSuccess(queue: GovernanceWorkerQueue, companyId: string, at = new Date()) {
  let byCompany = lastSuccess.get(queue);
  if (!byCompany) lastSuccess.set(queue, byCompany = new Map());
  const previous = byCompany.get(companyId);
  if (!previous || previous < at) byCompany.set(companyId, at);
}

export function governanceWorkerLastSuccess(queue: GovernanceWorkerQueue, companyId: string): Date | null {
  return lastSuccess.get(queue)?.get(companyId) ?? null;
}

/** Test helper: forgets every recorded pass. */
export function resetGovernanceWorkerRuns() {
  lastSuccess.clear();
}
