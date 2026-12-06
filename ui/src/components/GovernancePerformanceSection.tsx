import { Fragment, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { ChevronRight, Gauge } from "lucide-react";
import type { GovernancePerformance, GovernancePerformanceCohort, GovernancePerformanceRate } from "@paperclipai/shared";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import { cn, formatCents, formatDateTime } from "@/lib/utils";
import {
  Disclosure, EmptyNote, FilterChips, QueryState, RateText, SearchBox, StatusChip, TabBlock, TableScroll, Unknown, thClass, thRightClass,
} from "./GovernanceTabParts";

export const PERFORMANCE_WINDOWS = [7, 30, 90] as const;

const COLLAPSED_ROWS = 10;

type Filter = "all" | "enough" | "few";
type Sort = "runs" | "success" | "cost" | "name";

export function useGovernancePerformance(companyId: string, windowDays: number) {
  return useQuery({
    queryKey: ["governance", companyId, "performance", windowDays],
    queryFn: () => governanceApi.performance(companyId, { windowDays }),
  });
}

function duration(ms: number | null) {
  if (ms === null) return null;
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  if (ms < 2 * 60 * 60_000) return `${Math.round(ms / 60_000)} min`;
  if (ms < 2 * 24 * 60 * 60_000) return `${Math.round(ms / (60 * 60_000))} h`;
  return `${Math.round(ms / (24 * 60 * 60_000))} d`;
}

function signed(value: number) {
  return `${value > 0 ? "+" : ""}${value}`;
}

function sumRates(rates: GovernancePerformanceRate[]) {
  const numerator = rates.reduce((sum, rate) => sum + rate.numerator, 0);
  const denominator = rates.reduce((sum, rate) => sum + rate.denominator, 0);
  return { numerator, denominator, value: denominator === 0 ? null : numerator / denominator, lower: null, upper: null } satisfies GovernancePerformanceRate;
}

function sumCost(cohorts: GovernancePerformanceCohort[]) {
  const known = cohorts.filter(cohort => cohort.cost.knownCostCents !== null);
  return {
    cents: known.length === 0 ? null : known.reduce((sum, cohort) => sum + (cohort.cost.knownCostCents ?? 0), 0),
    // A total is exact only when every cohort's cost is complete.
    complete: cohorts.length > 0 && cohorts.every(cohort => cohort.cost.completeness === "complete"),
  };
}

function CostText({ cents, complete }: { cents: number | null; complete: boolean }) {
  if (cents === null) return <Unknown />;
  return <span className="tabular-nums" title={complete ? undefined : "At least this much: some cost is unpriced or still being accounted"}>
    {!complete && <span className="text-muted-foreground">≥ </span>}{formatCents(cents)}
  </span>;
}

/** Whole-company headline for the tab summary: totals over every cohort in the window. */
export function summarizePerformance(data: GovernancePerformance) {
  return {
    runs: data.cohorts.reduce((sum, cohort) => sum + cohort.runs.total, 0),
    success: sumRates(data.cohorts.map(cohort => cohort.rates.success)),
    cost: sumCost(data.cohorts),
  };
}

interface AgentRow {
  agentId: string;
  name: string;
  cohorts: GovernancePerformanceCohort[];
  runs: number;
  success: GovernancePerformanceRate;
  verified: GovernancePerformanceRate;
  providerFailures: GovernancePerformanceRate;
  cost: ReturnType<typeof sumCost>;
}

function groupByAgent(cohorts: GovernancePerformanceCohort[]): AgentRow[] {
  const byAgent = new Map<string, GovernancePerformanceCohort[]>();
  for (const cohort of cohorts) byAgent.set(cohort.agentId, [...(byAgent.get(cohort.agentId) ?? []), cohort]);
  return [...byAgent.entries()].map(([agentId, list]) => ({
    agentId,
    name: list[0]?.agentName ?? agentId.slice(0, 8),
    cohorts: list,
    runs: list.reduce((sum, cohort) => sum + cohort.runs.total, 0),
    success: sumRates(list.map(cohort => cohort.rates.success)),
    verified: sumRates(list.map(cohort => cohort.rates.verified)),
    providerFailures: sumRates(list.map(cohort => cohort.rates.providerFailureShare)),
    cost: sumCost(list),
  }));
}

function CohortDetails({ cohorts, minSample }: { cohorts: GovernancePerformanceCohort[]; minSample: number }) {
  return (
    <TableScroll>
      <table className="w-full min-w-160 text-xs">
        <caption className="sr-only">Runs of this agent split by model and kind of task</caption>
        <thead>
          <tr className="border-b border-border">
            <th scope="col" className={thClass}>Model and task kind</th>
            <th scope="col" className={thRightClass}>Runs</th>
            <th scope="col" className={thRightClass}>Success</th>
            <th scope="col" className={thRightClass}>Verified</th>
            <th scope="col" className={thRightClass}>Median run time</th>
            <th scope="col" className={thRightClass}>Time to outcome</th>
            <th scope="col" className={`${thRightClass} pr-0`}>Cost</th>
          </tr>
        </thead>
        <tbody>
          {cohorts.map(cohort => (
            <tr key={cohort.key} className="border-b border-border/60 align-top last:border-b-0">
              <td className="py-2 pr-3">
                <span className="font-mono">{cohort.configuredModel ?? "Unknown model"}</span>
                <span className="block text-muted-foreground">
                  {cohort.taskClass.replaceAll("_", " ")} · {cohort.configRevisionId ? `revision ${cohort.configRevisionId.slice(0, 8)}` : "before the first revision"}
                  {cohort.attribution === "inferred" && " (matched by time)"}
                </span>
                {cohort.sample === "insufficient_sample" && (
                  <span className="block font-medium text-amber-700 dark:text-amber-400">Too few runs to compare (needs {minSample})</span>
                )}
              </td>
              <td className="py-2 pr-3 text-right tabular-nums">
                {cohort.runs.total}
                <span className="block text-muted-foreground">
                  {cohort.runs.succeeded} succeeded, {cohort.runs.taskFailures} task failures, {cohort.runs.otherFailures} other, {cohort.runs.providerFailures} provider, {cohort.runs.nonTerminal} running
                </span>
                <span className="block text-muted-foreground">
                  Retry runs: <RateText rate={cohort.rates.retry} />, {cohort.runs.manualRetryRequests} manual retry requests
                </span>
              </td>
              <td className="py-2 pr-3 text-right"><RateText rate={cohort.rates.success} /></td>
              <td className="py-2 pr-3 text-right">
                {cohort.issues.touched === 0 ? <span className="text-muted-foreground">No tasks</span> : <RateText rate={cohort.rates.verified} />}
                {cohort.issues.touched > 0 && (
                  <span className="block text-muted-foreground">{cohort.issues.completed} of {cohort.issues.touched} tasks done</span>
                )}
                {cohort.issues.touched > 0 && (
                  <>
                    <span className="block text-muted-foreground">Reopened: <RateText rate={cohort.rates.rework} /></span>
                    <span className="block text-muted-foreground">Human help: <RateText rate={cohort.rates.humanIntervention} /></span>
                  </>
                )}
              </td>
              <td className="py-2 pr-3 text-right tabular-nums">{cohort.wallTimeMs.p50 === null ? <Unknown /> : `${duration(cohort.wallTimeMs.p50)} median`}
                {cohort.wallTimeMs.p90 !== null && <span className="block text-muted-foreground">p90 {duration(cohort.wallTimeMs.p90)} (n={cohort.wallTimeMs.sampleSize})</span>}
              </td>
              <td className="py-2 pr-3 text-right tabular-nums">{cohort.timeToOutcomeMs.p50 === null ? <Unknown /> : `${duration(cohort.timeToOutcomeMs.p50)} median`}
                {cohort.timeToOutcomeMs.p90 !== null && (
                  <span className="block text-muted-foreground">p90 {duration(cohort.timeToOutcomeMs.p90)} (n={cohort.timeToOutcomeMs.sampleSize} verified)</span>
                )}
                <span className="block text-muted-foreground">Coordination: <RateText rate={cohort.coordinationOverhead} />
                  {cohort.coordinationOverhead.commentOnlyRuns > 0 && `, ${cohort.coordinationOverhead.commentOnlyRuns} comment-only`}
                </span>
              </td>
              <td className="py-2 text-right">
                <CostText cents={cohort.cost.knownCostCents} complete={cohort.cost.completeness === "complete"} />
                {cohort.cost.costPerVerifiedOutcomeCents !== null && (
                  <span className="block text-muted-foreground">{formatCents(cohort.cost.costPerVerifiedOutcomeCents)} per verified outcome</span>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </TableScroll>
  );
}

/** How the agents are doing: one row per agent, expandable into its model and task-kind detail. */
export function GovernancePerformanceSection({ companyId, companyPrefix, windowDays, onWindowDaysChange }: {
  companyId: string; companyPrefix: string; windowDays: number; onWindowDaysChange: (days: number) => void;
}) {
  const performance = useGovernancePerformance(companyId, windowDays);
  const data = performance.data;
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("runs");
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [expanded, setExpanded] = useState(false);
  const minSample = data?.minSample ?? 0;

  const agents = useMemo(() => groupByAgent(data?.cohorts ?? []), [data]);
  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = agents.filter(agent => {
      if (filter === "enough" && agent.runs < minSample) return false;
      if (filter === "few" && agent.runs >= minSample) return false;
      if (!needle) return true;
      return agent.name.toLowerCase().includes(needle)
        || agent.cohorts.some(cohort => (cohort.configuredModel ?? "").toLowerCase().includes(needle));
    });
    return [...filtered].sort((a, b) => {
      if (sort === "name") return a.name.localeCompare(b.name);
      if (sort === "cost") return (b.cost.cents ?? -1) - (a.cost.cents ?? -1) || b.runs - a.runs;
      // Lowest success first, agents with unknown success last; this surfaces the ones that need a look.
      if (sort === "success") return (a.success.value ?? 2) - (b.success.value ?? 2) || b.runs - a.runs;
      return b.runs - a.runs || a.name.localeCompare(b.name);
    });
  }, [agents, filter, minSample, query, sort]);
  const shown = expanded ? rows : rows.slice(0, COLLAPSED_ROWS);
  const toggle = (agentId: string) => setOpen(previous => {
    const next = new Set(previous);
    if (next.has(agentId)) next.delete(agentId); else next.add(agentId);
    return next;
  });

  return (
    <TabBlock title="Performance" icon={Gauge} count={data ? agents.length : undefined}
      description={`How each agent did over the last ${windowDays} days. Success leaves out provider failures, which are counted separately. Unknown means not measured, never zero.`}
      action={(
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          Time window
          <NativeSelect value={String(windowDays)} className="h-8 w-auto py-0" onChange={event => onWindowDaysChange(Number(event.target.value))}>
            {PERFORMANCE_WINDOWS.map(days => <option key={days} value={days}>Last {days} days</option>)}
          </NativeSelect>
        </label>
      )}>
      <QueryState what="performance" isPending={performance.isPending} hasData={performance.data !== undefined} error={performance.error} onRetry={() => void performance.refetch()}>
        {data?.provenance.truncated && (
          <p role="status" className="text-sm text-muted-foreground">Only the newest {data.provenance.runLimit} runs in the window were read.</p>
        )}
        {data && data.cohorts.length === 0 && (
          <EmptyNote>No runs in this window. Results appear here once agents have worked on tasks; try a longer time window.</EmptyNote>
        )}
        {data && data.cohorts.length > 0 && (
          <div className="flex min-w-0 flex-col gap-3">
            <div className="flex flex-wrap items-center gap-2">
              <SearchBox value={query} onChange={setQuery} label="Search performance by agent or model" placeholder="Search by agent or model" />
              <label className="flex items-center gap-2 text-xs text-muted-foreground">
                Sort by
                <NativeSelect value={sort} className="h-8 w-auto py-0" onChange={event => setSort(event.target.value as Sort)}>
                  <option value="runs">Most runs</option>
                  <option value="success">Lowest success rate</option>
                  <option value="cost">Highest cost</option>
                  <option value="name">Name</option>
                </NativeSelect>
              </label>
            </div>
            <FilterChips label="Filter performance" value={filter} onChange={setFilter} options={[
              { value: "all", label: "All agents", count: agents.length },
              { value: "enough", label: "Enough runs to judge", count: agents.filter(agent => agent.runs >= minSample).length },
              { value: "few", label: "Too few runs", count: agents.filter(agent => agent.runs < minSample).length },
            ]} />
            {rows.length === 0 ? <EmptyNote>No agent matches. Clear the search or pick another filter.</EmptyNote> : (
              <TableScroll>
                <table className="w-full min-w-160 text-sm">
                  <caption className="sr-only">Agent performance for the last {data.window.days} days</caption>
                  <thead>
                    <tr className="border-b border-border">
                      <th scope="col" className={thClass}>Agent</th>
                      <th scope="col" className={thRightClass}>Runs</th>
                      <th scope="col" className={thRightClass}>Success</th>
                      <th scope="col" className={thRightClass}>Verified tasks</th>
                      <th scope="col" className={thRightClass}>Provider failures</th>
                      <th scope="col" className={`${thRightClass} pr-0`}>Cost</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map(agent => {
                      const isOpen = open.has(agent.agentId);
                      return (
                        <Fragment key={agent.agentId}>
                          <tr className="border-b border-border/60 align-top">
                            <td className="max-w-64 py-2 pr-3">
                              <div className="flex items-start gap-1">
                                <Button size="icon-xs" variant="ghost" type="button" aria-expanded={isOpen}
                                  aria-label={`${isOpen ? "Hide" : "Show"} details for ${agent.name}`} onClick={() => toggle(agent.agentId)}>
                                  <ChevronRight className={cn("h-3.5 w-3.5 transition-transform", isOpen && "rotate-90")} />
                                </Button>
                                <div className="min-w-0">
                                  <Link className="block truncate font-medium underline-offset-2 hover:underline" title={agent.name}
                                    to={`/${companyPrefix}/agents/${agent.agentId}`}>{agent.name}</Link>
                                  <span className="text-xs text-muted-foreground">
                                    {agent.cohorts.length} {agent.cohorts.length === 1 ? "setup" : "setups"} (model and task kind)
                                  </span>
                                  {agent.runs < minSample && <StatusChip color="amber" className="ml-1.5">Too few runs</StatusChip>}
                                </div>
                              </div>
                            </td>
                            <td className="py-2 pr-3 text-right tabular-nums">{agent.runs}</td>
                            <td className="py-2 pr-3 text-right"><RateText rate={agent.success} /></td>
                            <td className="py-2 pr-3 text-right"><RateText rate={agent.verified} /></td>
                            <td className="py-2 pr-3 text-right"><RateText rate={agent.providerFailures} /></td>
                            <td className="py-2 text-right"><CostText cents={agent.cost.cents} complete={agent.cost.complete} /></td>
                          </tr>
                          {isOpen && (
                            <tr className="border-b border-border/60 bg-muted/30">
                              <td colSpan={6} className="px-3 py-3"><CohortDetails cohorts={agent.cohorts} minSample={data.minSample} /></td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </TableScroll>
            )}
            {rows.length > COLLAPSED_ROWS && (
              <Button size="sm" variant="outline" className="w-fit" type="button" onClick={() => setExpanded(value => !value)}>
                {expanded ? "Show fewer" : `Show all ${rows.length} agents`}
              </Button>
            )}

            {data.verifiedObjectiveProgress.length > 0 && (
              <div className="flex flex-col gap-1" aria-label="Objective progress">
                <h3 className="text-sm font-medium">Objective progress you recorded</h3>
                <ul className="flex flex-col gap-1 text-sm">
                  {data.verifiedObjectiveProgress.map(objective => (
                    <li key={objective.goalId} data-goal={objective.goalId}>
                      <Link className="underline underline-offset-2" to={`/${companyPrefix}/goals/${objective.goalId}`}>{objective.metric}</Link>
                      {": "}
                      {objective.delta === null
                        ? <span className="text-muted-foreground">no progress saved in this window</span>
                        : <span className="tabular-nums">{signed(objective.delta)} in {objective.saves} {objective.saves === 1 ? "save" : "saves"}</span>}
                      <span className="text-xs text-muted-foreground tabular-nums"> (now {objective.currentProgress} of {objective.target})</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
            <p className="text-xs text-muted-foreground">
              Revenue and profit: unknown (not recorded natively). {agents.filter(agent => agent.runs < minSample).length > 0
                && `Agents with fewer than ${data.minSample} runs are too small a sample to compare.`}
            </p>
            <Disclosure title="About this data">
              <p className="text-xs text-muted-foreground">
                Generated {formatDateTime(data.generatedAt)} from {data.provenance.runsConsidered} runs ({data.provenance.sources.join(", ")}).
                {" "}{data.provenance.notes.join(" ")} Rates show the share and the counts behind them; hover a rate for its 95% interval.
              </p>
            </Disclosure>
          </div>
        )}
      </QueryState>
    </TabBlock>
  );
}
