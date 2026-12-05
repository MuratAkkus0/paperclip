/**
 * Governance coverage report (Phase 3 increment B). Static facts about where
 * each governed action is enforced, combined with two live flags: the
 * governance mode and the native company setting that forces Board approval
 * for new agents. Read-only; it never changes either setting.
 */
import { eq } from "drizzle-orm";
import { companies, type Db } from "@paperclipai/db";
import type { GovernanceCoverage, GovernanceCoverageAction, GovernancePolicy } from "@paperclipai/shared";

export async function governanceCoverage(db: Pick<Db, "select">, companyId: string, policy: GovernancePolicy): Promise<GovernanceCoverage> {
  const [company] = await db.select({ requireBoardApprovalForNewAgents: companies.requireBoardApprovalForNewAgents })
    .from(companies).where(eq(companies.id, companyId));
  const workerCreationGoverned = company?.requireBoardApprovalForNewAgents === true;
  const assignmentsEnforced = policy.mode !== "disabled";
  const routineBypass = "PATCH /routines/:id and routine trigger routes by the agent assigned to the routine, or acting for its responsible user";
  const actions: GovernanceCoverageAction[] = [
    {
      key: "provider_recovery_cancel", label: "Cancel an automatic provider retry", enforcement: "approval_gated",
      detail: "Agents propose; the owner approves the native card and applies. Owners can also cancel directly.",
      bypasses: [],
    },
    {
      key: "routine_change", label: "Pause, resume or reschedule a routine", enforcement: "approval_gated",
      detail: "Governed proposals bind to the routine revision and the owner applies them through native routine services.",
      bypasses: [routineBypass],
    },
    {
      key: "issue_transfer", label: "Transfer a task to another agent", enforcement: "approval_gated",
      detail: "Governed transfers re-run native assignment checks at apply and never cancel runs.",
      bypasses: ["Native task reassignment by agents or members with tasks:assign (issue PATCH, runner reassign tool, headless task assign)"],
    },
    {
      key: "agent_soft_retire", label: "Close new assignments to a retiring agent",
      enforcement: assignmentsEnforced ? "server_boundary" : "not_covered",
      detail: assignmentsEnforced
        ? "Refused at the native assignment check for issue create, update and checkout, routine create, update, restore and runs, "
          + "case and blocker handoffs, the runner task tool, headless assignTask, handoffTask, labels batch create, group commit, "
          + "queue claim (a retiring agent claims only tasks it holds) and managed pool dispatch. Background sweeps (orphan blocker "
          + "recovery, task watchdog review) skip a retiring agent instead of failing. Held work stays with the agent so it can finish. "
          + "Enforced in Observe as well as Approval and Policy autonomy: an owner-approved retirement stays in force; the owner can "
          + "reinstate directly in any mode."
        : "Governance is disabled, so open retirements are dormant and assignments are allowed again.",
      bypasses: assignmentsEnforced
        ? ["Disabling governance reopens assignments (retirement rows stay and apply again when re-enabled)",
          "Direct database writes or plugins that write issues.assignee_agent_id without the native assignment check",
          "Reopening a closed task still assigned to the agent (a plain status change back to todo is not an assignment check)",
          "A channel managed pool can still be configured to a retiring agent; its dispatch then returns no items, so queued "
            + "channel work waits until the pool is changed or the agent is reinstated",
          "Agent-proposed reinstatement needs Approval or Policy autonomy mode to apply; in Observe use the owner's direct Reinstate"]
        : ["Governance mode is disabled"],
    },
    {
      key: "worker_creation", label: "Create a new agent", enforcement: workerCreationGoverned ? "approval_gated" : "not_covered",
      detail: workerCreationGoverned
        ? "The native company setting requires Board approval for every new agent (hire_agent approval)."
        : "The native company setting does not require Board approval for new agents. Governance does not cover worker creation.",
      bypasses: workerCreationGoverned ? [] : ["Any agent with native agents:create can create idle agents with default grants outside governance"],
    },
    {
      key: "agent_lifecycle", label: "Pause, resume, terminate or delete an agent", enforcement: "not_covered",
      detail: "Native Board actions only. Governance never pauses, resumes, terminates or deletes agents, and never changes agent status.",
      bypasses: [],
    },
  ];
  return { workerCreationGoverned, assignmentsEnforced, actions };
}
