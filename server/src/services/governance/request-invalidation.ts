import { and, eq, isNull, lte, ne, or } from "drizzle-orm";
import { governanceRequests, type Db } from "@paperclipai/db";
import { approvalRecords } from "../approvals.js";

type Transaction = Parameters<Parameters<Db["transaction"]>[0]>[0];

export type GovernanceInvalidationReason = "expired" | "policy_changed" | "stale_revision" | "rejected" | "approval_cancelled" | "superseded";

/**
 * Close one open governance request without applying it, and withdraw its
 * native Board approval card through the native cancel. A native cancel never
 * counts as an approval and is a no-op on an approval already decided.
 */
export async function invalidateGovernanceRequest(tx: Transaction, row: { id: string; companyId: string; approvalId: string | null },
  reason: GovernanceInvalidationReason) {
  const [closed] = await tx.update(governanceRequests)
    .set({ invalidatedAt: new Date(), applyResult: { invalidated: reason } })
    .where(and(eq(governanceRequests.companyId, row.companyId), eq(governanceRequests.id, row.id),
      isNull(governanceRequests.appliedAt), isNull(governanceRequests.invalidatedAt)))
    .returning({ id: governanceRequests.id });
  if (closed && row.approvalId)
    await approvalRecords(tx as unknown as Db).cancel(row.approvalId, `Governance request closed: ${reason.replaceAll("_", " ")}`);
  return Boolean(closed);
}

/**
 * Close open requests that can no longer be applied because the policy
 * revision moved or they expired. Called under the company lock by policy
 * saves (every policy save closes all open requests) and by request reads.
 */
export async function invalidateStaleGovernanceRequests(tx: Transaction, companyId: string, currentRevision: number, now = new Date()) {
  const rows = await tx.select({
    id: governanceRequests.id, companyId: governanceRequests.companyId, approvalId: governanceRequests.approvalId,
    policyRevision: governanceRequests.policyRevision,
  }).from(governanceRequests).where(and(
    eq(governanceRequests.companyId, companyId), isNull(governanceRequests.appliedAt), isNull(governanceRequests.invalidatedAt),
    or(ne(governanceRequests.policyRevision, currentRevision), lte(governanceRequests.expiresAt, now)),
  )).for("update");
  for (const row of rows)
    await invalidateGovernanceRequest(tx, row, row.policyRevision !== currentRevision ? "policy_changed" : "expired");
  return rows.length;
}
