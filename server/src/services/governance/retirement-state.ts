/**
 * Soft retirement state (Phase 3 increment B).
 *
 * A retirement row closes new assignments to one agent while governance is
 * enabled (enforced in agent-assignability.ts). The agent's status and
 * lifecycle state are never touched, so it keeps running the work it holds.
 * 'retired' is derived: an open row whose agent holds no open task and runs
 * no active routine. It is reconciled on read and at apply; no background loop.
 */
import { and, desc, eq, inArray, isNotNull, isNull, notInArray, sql } from "drizzle-orm";
import { agents, governanceAgentRetirements, issues, routines, type Db } from "@paperclipai/db";
import { isAgentStatusInvokable, type GovernanceCoverage, type GovernanceRequiredCoverageEntry, type GovernanceRetirement } from "@paperclipai/shared";
import { persistActivity, publishActivity, type ActivityPublication } from "../activity-log.js";

type Reader = Pick<Db, "select">;
type Writer = Pick<Db, "select" | "update" | "insert">;
type RetirementRow = typeof governanceAgentRetirements.$inferSelect;

export const OPEN_RETIREMENT_STATES = ["retiring", "retired"] as const;
/** Task statuses an impact plan reports. Closed tasks (done, cancelled) are not open work. */
export const IMPACT_ISSUE_STATUSES = ["backlog", "todo", "in_progress", "in_review", "blocked"] as const;
const CLOSED_ISSUE_STATUSES = ["done", "cancelled"];
const IMPACT_IDS_PER_STATUS = 50;

export async function findOpenRetirement(db: Reader, companyId: string, agentId: string) {
  const [row] = await db.select().from(governanceAgentRetirements).where(and(
    eq(governanceAgentRetirements.companyId, companyId), eq(governanceAgentRetirements.agentId, agentId),
    inArray(governanceAgentRetirements.state, [...OPEN_RETIREMENT_STATES]),
  )).limit(1);
  return row ?? null;
}

type RequiredCoverageStatus = NonNullable<GovernanceCoverage["requiredCoverage"]>[number];

/** Whether an agent matches a required coverage entry (listed id or listed native role), whatever its status. */
export function matchesRequiredCoverage(entry: GovernanceRequiredCoverageEntry, agent: { id: string; role: string }) {
  return (entry.agentIds?.includes(agent.id) ?? false) || (entry.roles?.includes(agent.role) ?? false);
}

/**
 * Status of each required coverage entry (spec 7): the company agents that match it, can run work (invokable
 * status) and are not in an open retirement, sorted by id. excludeAgentId leaves one agent out, to ask what
 * retiring it would leave.
 */
export async function requiredCoverageStatus(db: Reader, companyId: string, entries: GovernanceRequiredCoverageEntry[],
  excludeAgentId?: string): Promise<RequiredCoverageStatus[]> {
  if (!entries.length) return [];
  const companyAgents = await db.select({ id: agents.id, role: agents.role, status: agents.status }).from(agents)
    .where(eq(agents.companyId, companyId));
  const retiring = new Set((await db.select({ agentId: governanceAgentRetirements.agentId }).from(governanceAgentRetirements)
    .where(and(eq(governanceAgentRetirements.companyId, companyId),
      inArray(governanceAgentRetirements.state, [...OPEN_RETIREMENT_STATES])))).map(row => row.agentId));
  const available = companyAgents.filter(agent => agent.id !== excludeAgentId && isAgentStatusInvokable(agent.status)
    && !retiring.has(agent.id));
  return entries.map(entry => {
    const coveringAgentIds = available.filter(agent => matchesRequiredCoverage(entry, agent)).map(agent => agent.id).sort();
    const status = coveringAgentIds.length >= 2 ? "covered" : coveringAgentIds.length === 1 ? "single" : "uncovered";
    return { label: entry.label, status, coveringAgentIds };
  });
}

/** Open (not done or cancelled, not hidden) tasks assigned to the agent, by status. Hidden ones: hiddenOpenWorkCounts. */
export async function openWorkByStatus(db: Reader, companyId: string, agentIds: string[]) {
  if (!agentIds.length) return new Map<string, Record<string, number>>();
  const rows = await db.select({ agentId: issues.assigneeAgentId, status: issues.status, count: sql<number>`count(*)::int` })
    .from(issues).where(and(
      eq(issues.companyId, companyId), inArray(issues.assigneeAgentId, agentIds), isNull(issues.hiddenAt),
      notInArray(issues.status, CLOSED_ISSUE_STATUSES),
    )).groupBy(issues.assigneeAgentId, issues.status);
  const byAgent = new Map<string, Record<string, number>>();
  for (const row of rows) {
    const entry = byAgent.get(row.agentId!) ?? {};
    entry[row.status] = row.count;
    byAgent.set(row.agentId!, entry);
  }
  return byAgent;
}

export async function activeRoutineCounts(db: Reader, companyId: string, agentIds: string[]) {
  if (!agentIds.length) return new Map<string, number>();
  const rows = await db.select({ agentId: routines.assigneeAgentId, count: sql<number>`count(*)::int` }).from(routines)
    .where(and(eq(routines.companyId, companyId), inArray(routines.assigneeAgentId, agentIds), eq(routines.status, "active")))
    .groupBy(routines.assigneeAgentId);
  return new Map(rows.map(row => [row.agentId!, row.count]));
}

/**
 * Open tasks assigned to the agent that are hidden (hiddenAt set). They are not
 * listed by status, but they still count as held work: an agent holding hidden
 * open tasks is never derived 'retired', and the impact plan reports them.
 */
export async function hiddenOpenWorkCounts(db: Reader, companyId: string, agentIds: string[]) {
  if (!agentIds.length) return new Map<string, number>();
  const rows = await db.select({ agentId: issues.assigneeAgentId, count: sql<number>`count(*)::int` })
    .from(issues).where(and(
      eq(issues.companyId, companyId), inArray(issues.assigneeAgentId, agentIds), isNotNull(issues.hiddenAt),
      notInArray(issues.status, CLOSED_ISSUE_STATUSES),
    )).groupBy(issues.assigneeAgentId);
  return new Map(rows.map(row => [row.agentId!, row.count]));
}

/** The impact plan of a retirement: open tasks by status with their ids, plus hidden open tasks. Nothing is reassigned. */
export async function retirementImpactPlan(db: Reader, companyId: string, agentId: string) {
  const rows = await db.select({ id: issues.id, status: issues.status }).from(issues).where(and(
    eq(issues.companyId, companyId), eq(issues.assigneeAgentId, agentId), isNull(issues.hiddenAt),
    notInArray(issues.status, CLOSED_ISSUE_STATUSES),
  )).orderBy(issues.status, issues.createdAt, issues.id);
  const byStatus: Record<string, { count: number; issueIds: string[]; truncated: boolean }> = {};
  for (const status of IMPACT_ISSUE_STATUSES) byStatus[status] = { count: 0, issueIds: [], truncated: false };
  for (const row of rows) {
    const entry = byStatus[row.status] ??= { count: 0, issueIds: [], truncated: false };
    entry.count += 1;
    if (entry.issueIds.length < IMPACT_IDS_PER_STATUS) entry.issueIds.push(row.id);
    else entry.truncated = true;
  }
  const hiddenOpenTotal = (await hiddenOpenWorkCounts(db, companyId, [agentId])).get(agentId) ?? 0;
  return { total: rows.length, byStatus, hiddenOpenTotal };
}

function total(counts: Record<string, number> | undefined) {
  return Object.values(counts ?? {}).reduce((sum, value) => sum + value, 0);
}

/**
 * Persist the derived state of open rows: 'retired' once the agent holds no
 * open task (hidden ones included) and no active routine, back to 'retiring'
 * if work came back (for example while governance was disabled). Never touches
 * the agent. Every persisted change is audited; the caller publishes the
 * returned activity publications after commit.
 */
export async function reconcileRetirements(db: Writer, companyId: string, rows: RetirementRow[], now = new Date()) {
  const open = rows.filter(row => row.state === "retiring" || row.state === "retired");
  const agentIds = [...new Set(open.map(row => row.agentId))];
  const [work, active, hidden] = await Promise.all([openWorkByStatus(db, companyId, agentIds),
    activeRoutineCounts(db, companyId, agentIds), hiddenOpenWorkCounts(db, companyId, agentIds)]);
  const result = new Map<string, { state: RetirementRow["state"]; retiredAt: Date | null }>();
  const publications: ActivityPublication[] = [];
  for (const row of open) {
    const drained = total(work.get(row.agentId)) === 0 && (hidden.get(row.agentId) ?? 0) === 0
      && (active.get(row.agentId) ?? 0) === 0;
    const state = drained ? "retired" : "retiring";
    if (state !== row.state) {
      const retiredAt = drained ? now : null;
      // Compare-and-set on the observed state, so concurrent readers audit one change.
      const [changed] = await db.update(governanceAgentRetirements).set({ state, retiredAt }).where(and(
        eq(governanceAgentRetirements.companyId, companyId), eq(governanceAgentRetirements.id, row.id),
        eq(governanceAgentRetirements.state, row.state),
      )).returning({ id: governanceAgentRetirements.id });
      if (changed) {
        publications.push((await persistActivity(db as unknown as Db, {
          companyId, actorType: "system", actorId: "governance-retirements", action: "governance.agent_retirement_state_changed",
          entityType: "agent", entityId: row.agentId,
          details: { retirementId: row.id, fromState: row.state, toState: state, retiredAt: retiredAt?.toISOString() ?? null,
            openIssues: total(work.get(row.agentId)), hiddenOpenIssues: hidden.get(row.agentId) ?? 0,
            activeRoutines: active.get(row.agentId) ?? 0 },
        })).publication);
      }
      result.set(row.id, { state, retiredAt });
    } else {
      result.set(row.id, { state: row.state, retiredAt: row.retiredAt });
    }
  }
  return { result, work, active, publications };
}

/** Owner list of recent retirements, with derived state reconciled and open work counted. */
export async function listGovernanceRetirements(db: Db, companyId: string): Promise<GovernanceRetirement[]> {
  const rows = await db.select({ retirement: governanceAgentRetirements, agentName: agents.name, agentStatus: agents.status })
    .from(governanceAgentRetirements)
    .leftJoin(agents, and(eq(agents.companyId, companyId), eq(agents.id, governanceAgentRetirements.agentId)))
    .where(eq(governanceAgentRetirements.companyId, companyId))
    .orderBy(desc(governanceAgentRetirements.appliedAt)).limit(50);
  const { result, work, active, publications } = await reconcileRetirements(db, companyId, rows.map(row => row.retirement));
  for (const publication of publications) publishActivity(publication);
  return rows.map(({ retirement, agentName, agentStatus }) => {
    const reconciled = result.get(retirement.id);
    const isOpen = Boolean(reconciled);
    const counts = work.get(retirement.agentId) ?? {};
    return {
      id: retirement.id, agentId: retirement.agentId, agentName: agentName ?? null, agentStatus: agentStatus ?? null,
      state: reconciled?.state ?? retirement.state, reason: retirement.reason, requestId: retirement.requestId,
      appliedByUserId: retirement.appliedByUserId, appliedAt: retirement.appliedAt.toISOString(),
      retiredAt: (reconciled ? reconciled.retiredAt : retirement.retiredAt)?.toISOString() ?? null,
      reinstatedAt: retirement.reinstatedAt?.toISOString() ?? null, reinstatedByUserId: retirement.reinstatedByUserId,
      openIssues: isOpen ? { total: total(counts), byStatus: counts } : null,
      activeRoutines: isOpen ? active.get(retirement.agentId) ?? 0 : null,
      routinesPaused: retirement.routineSnapshot.length,
    };
  });
}
