import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { GovernancePerformanceCohort, GovernancePerformanceRate } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import { formatCents, formatDateTime } from "@/lib/utils";

const WINDOWS = [7, 30, 90] as const;

const unknown = <span className="text-muted-foreground">Unknown</span>;

function percent(value: number) {
  return `${Math.round(value * 100)}%`;
}

/** A rate with its sample and Wilson 95% interval; unknown when nothing was observed. */
function RateCell({ rate }: { rate: GovernancePerformanceRate }) {
  if (rate.value === null || rate.lower === null || rate.upper === null) return unknown;
  return (
    <span>
      {percent(rate.value)} <span className="text-xs text-muted-foreground">
        ({rate.numerator}/{rate.denominator}, 95% {percent(rate.lower)}–{percent(rate.upper)})
      </span>
    </span>
  );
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

function costLabel(cost: GovernancePerformanceCohort["cost"]) {
  const notes = [
    cost.subscriptionEventCount ? `${cost.subscriptionEventCount} subscription events, monetary cost unknown` : "",
    cost.unpricedEventCount ? `${cost.unpricedEventCount} unpriced` : "",
    cost.unknownBillingEventCount ? `${cost.unknownBillingEventCount} unknown billing` : "",
    cost.runsWithoutCostEvents ? `${cost.runsWithoutCostEvents} ${cost.runsWithoutCostEvents === 1 ? "run" : "runs"} without cost events` : "",
  ].filter(Boolean).join(", ");
  // Partial cost makes both values lower bounds.
  const lowerBound = cost.completeness === "complete" ? "" : "At least ";
  const known = cost.knownCostCents === null ? "Unknown" : `${lowerBound}${formatCents(cost.knownCostCents)}`;
  const perOutcome = cost.costPerVerifiedOutcomeCents === null ? "per verified outcome unknown"
    : `${lowerBound ? "at least " : ""}${formatCents(cost.costPerVerifiedOutcomeCents)} per verified outcome`;
  return { known, detail: [perOutcome, notes].filter(Boolean).join("; ") };
}

export function GovernancePerformanceSection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const [windowDays, setWindowDays] = useState<number>(30);
  const performance = useQuery({
    queryKey: ["governance", companyId, "performance", windowDays],
    queryFn: () => governanceApi.performance(companyId, { windowDays }),
  });
  const data = performance.data;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Agent performance">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Performance</h3>
        <div className="flex items-center gap-2">
          <label className="text-xs text-muted-foreground" htmlFor="governance-performance-window">Window</label>
          <NativeSelect id="governance-performance-window" value={String(windowDays)}
            onChange={event => setWindowDays(Number(event.target.value))}>
            {WINDOWS.map(days => <option key={days} value={days}>Last {days} days</option>)}
          </NativeSelect>
          <Button size="sm" variant="outline" type="button" onClick={() => void performance.refetch()}>Refresh performance</Button>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">
        Read-only. One row per agent, configuration revision, model and task class. Rates show the sample and a 95% interval;
        success excludes provider failures, which are shown separately. Missing data is shown as unknown, never as zero.
      </p>
      {performance.isPending && <p role="status" className="text-sm text-muted-foreground">Loading performance…</p>}
      {performance.error && <p role="alert" className="text-sm text-destructive">{describeError(performance.error).body}</p>}
      {data?.provenance.truncated && (
        <p role="status" className="text-sm text-muted-foreground">Only the newest {data.provenance.runLimit} runs in the window were read.</p>
      )}
      {data?.cohorts.length === 0 && <p className="text-sm text-muted-foreground">No runs in this window.</p>}
      {!!data?.cohorts.length && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Agent performance cohorts for the last {data.window.days} days</caption>
            <thead className="text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="py-1 pr-3 font-medium">Cohort</th>
                <th scope="col" className="py-1 pr-3 font-medium">Runs</th>
                <th scope="col" className="py-1 pr-3 font-medium">Success</th>
                <th scope="col" className="py-1 pr-3 font-medium">Provider failures</th>
                <th scope="col" className="py-1 pr-3 font-medium">Tasks</th>
                <th scope="col" className="py-1 pr-3 font-medium">Wall time</th>
                <th scope="col" className="py-1 pr-3 font-medium">Time to outcome</th>
                <th scope="col" className="py-1 pr-3 font-medium">Coordination</th>
                <th scope="col" className="py-1 font-medium">Cost</th>
              </tr>
            </thead>
            <tbody>
              {data.cohorts.map(cohort => {
                const cost = costLabel(cohort.cost);
                return (
                  <tr key={cohort.key} className="border-t border-border align-top">
                    <td className="py-2 pr-3">
                      <Link className="underline underline-offset-2" to={`/${companyPrefix}/agents/${cohort.agentId}`}>
                        {cohort.agentName ?? cohort.agentId.slice(0, 8)}
                      </Link>
                      <div className="text-xs text-muted-foreground">
                        {cohort.configuredModel ?? "Unknown model"} · {cohort.taskClass.replaceAll("_", " ")}
                      </div>
                      <div className="text-xs text-muted-foreground">
                        {cohort.configRevisionId ? `Revision ${cohort.configRevisionId.slice(0, 8)}` : "Before the first revision"}
                        {` (${cohort.attribution === "recorded" ? "recorded" : "inferred by time"})`}
                      </div>
                      {cohort.sample === "insufficient_sample" && (
                        <div className="text-xs font-medium text-amber-700 dark:text-amber-400">
                          Too few runs to compare (n={cohort.runs.total}, needs {data.minSample})
                        </div>
                      )}
                    </td>
                    <td className="py-2 pr-3">
                      {cohort.runs.total}
                      <div className="text-xs text-muted-foreground">
                        {cohort.runs.succeeded} succeeded, {cohort.runs.taskFailures} task failures, {cohort.runs.otherFailures} other,
                        {" "}{cohort.runs.nonTerminal} running
                      </div>
                      <div className="text-xs text-muted-foreground">
                        Retry runs (automatic or requested): <RateCell rate={cohort.rates.retry} />,
                        {" "}{cohort.runs.manualRetryRequests} manual retry requests
                      </div>
                    </td>
                    <td className="py-2 pr-3"><RateCell rate={cohort.rates.success} /></td>
                    <td className="py-2 pr-3"><RateCell rate={cohort.rates.providerFailureShare} /></td>
                    <td className="py-2 pr-3">
                      {cohort.issues.touched === 0 ? <span className="text-muted-foreground">No tasks</span> : (
                        <>
                          <div>{cohort.issues.completed} done of {cohort.issues.touched}</div>
                          <div className="text-xs text-muted-foreground">Verified: <RateCell rate={cohort.rates.verified} /></div>
                          <div className="text-xs text-muted-foreground">Reopened: <RateCell rate={cohort.rates.rework} /></div>
                          <div className="text-xs text-muted-foreground">Human help: <RateCell rate={cohort.rates.humanIntervention} /></div>
                        </>
                      )}
                    </td>
                    <td className="py-2 pr-3">
                      {cohort.wallTimeMs.p50 === null ? unknown : (
                        <>
                          {duration(cohort.wallTimeMs.p50)} median
                          <div className="text-xs text-muted-foreground">p90 {duration(cohort.wallTimeMs.p90)} (n={cohort.wallTimeMs.sampleSize})</div>
                        </>
                      )}
                    </td>
                    <td className="py-2 pr-3">
                      {cohort.timeToOutcomeMs.p50 === null ? unknown : (
                        <>
                          {duration(cohort.timeToOutcomeMs.p50)} median
                          <div className="text-xs text-muted-foreground">
                            p90 {duration(cohort.timeToOutcomeMs.p90)} (n={cohort.timeToOutcomeMs.sampleSize} verified)
                          </div>
                        </>
                      )}
                    </td>
                    <td className="py-2 pr-3">
                      <RateCell rate={cohort.coordinationOverhead} />
                      {cohort.coordinationOverhead.commentOnlyRuns > 0 && (
                        <div className="text-xs text-muted-foreground">{cohort.coordinationOverhead.commentOnlyRuns} comment-only</div>
                      )}
                    </td>
                    <td className="py-2">
                      {cost.known}
                      <div className="text-xs text-muted-foreground">{cost.detail}</div>
                      <div className="text-xs text-muted-foreground">
                        Tokens: {cohort.tokens.input === null ? "unknown"
                          : `${cohort.tokens.input} in, ${cohort.tokens.cachedInput} cached, ${cohort.tokens.output} out`}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {data && data.verifiedObjectiveProgress.length > 0 && (
        <div className="flex flex-col gap-1" aria-label="Objective progress">
          <h4 className="text-sm font-medium">Objective progress you recorded</h4>
          <ul className="flex flex-col gap-1 text-sm">
            {data.verifiedObjectiveProgress.map(objective => (
              <li key={objective.goalId} data-goal={objective.goalId}>
                <Link className="underline underline-offset-2" to={`/${companyPrefix}/goals/${objective.goalId}`}>{objective.metric}</Link>
                {": "}
                {objective.delta === null
                  ? <span className="text-muted-foreground">no progress saved in this window</span>
                  : <span>{signed(objective.delta)} in {objective.saves} {objective.saves === 1 ? "save" : "saves"}</span>}
                <span className="text-xs text-muted-foreground"> (now {objective.currentProgress} of {objective.target})</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      {data && (
        <p className="text-xs text-muted-foreground">
          Revenue and profit: unknown (not recorded natively).
        </p>
      )}
      {data && (
        <p className="text-xs text-muted-foreground">
          Generated {formatDateTime(data.generatedAt)} from {data.provenance.runsConsidered} runs
          ({data.provenance.sources.join(", ")}). {data.provenance.notes.join(" ")}
        </p>
      )}
    </section>
  );
}
