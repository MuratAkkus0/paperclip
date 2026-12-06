import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { FlaskConical } from "lucide-react";
import type { GovernanceExperiment, GovernanceExperimentEvaluation } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import type { BrandChipColor } from "@/lib/status-colors";
import { formatCents, formatDateTime } from "@/lib/utils";
import { Disclosure, EmptyNote, FilterChips, QueryState, RateText, StatusChip, TabBlock, Unknown } from "./GovernanceTabParts";

type Filter = "all" | "waiting" | "running" | "finished";

export function useGovernanceExperiments(companyId: string) {
  return useQuery({ queryKey: ["governance", companyId, "experiments"], queryFn: () => governanceApi.experiments(companyId) });
}

/** Experiments the owner has to approve or decide on: not started yet, or evaluated and awaiting a keep or roll back. */
export const isWaitingExperiment = (experiment: GovernanceExperiment) => experiment.state === "proposed" || experiment.state === "evaluating";
const isActive = (experiment: GovernanceExperiment) => isWaitingExperiment(experiment) || experiment.state === "running";

const STATE: Record<GovernanceExperiment["state"], { label: string; color: BrandChipColor }> = {
  proposed: { label: "Waiting for approval to start", color: "amber" },
  running: { label: "Running", color: "blue" },
  evaluating: { label: "Finished, waiting for your decision", color: "amber" },
  kept: { label: "Kept", color: "green" },
  rolled_back: { label: "Rolled back", color: "gray" },
  stopped: { label: "Stopped", color: "gray" },
  insufficient_evidence: { label: "Not enough evidence", color: "gray" },
};

const DECISION_LABELS: Record<GovernanceExperimentEvaluation["decision"], string> = {
  keep: "The candidate improved the main measure with no guardrail breach",
  guardrail_breach: "A guardrail was breached",
  insufficient_evidence: "Too few runs to compare",
  inconclusive: "No clear improvement",
};

const METRIC_LABELS: Record<GovernanceExperiment["primaryMetric"], string> = {
  success_rate: "success rate", verified_rate: "verified rate", rework_rate: "rework rate", human_intervention_rate: "human help rate",
};

const PRIMARY_RATE: Record<GovernanceExperimentEvaluation["primary"]["metric"], string> = {
  success_rate: "success", verified_rate: "verified", rework_rate: "rework", human_intervention_rate: "humanIntervention",
};

function Change({ experiment }: { experiment: GovernanceExperiment }) {
  const parts: string[] = [];
  if (experiment.candidate.model) parts.push(`model ${experiment.baselineValues?.model ?? "?"} → ${experiment.candidate.model}`);
  if (experiment.candidate.desiredSkills) parts.push(`skills → ${experiment.candidate.desiredSkills.join(", ") || "none"}`);
  return <span className="break-words font-mono text-xs">{parts.join("; ") || "No change recorded"}</span>;
}

function costCell(window: GovernanceExperimentEvaluation["baseline"]) {
  if (window.knownCostCents === null) return <Unknown />;
  return <span className="tabular-nums">{window.costCompleteness === "complete" ? "" : "At least "}{formatCents(window.knownCostCents)}</span>;
}

function Evaluation({ evaluation }: { evaluation: GovernanceExperimentEvaluation }) {
  const rows: Array<[string, keyof GovernanceExperimentEvaluation["baseline"]["rates"]]> = [
    ["Success", "success"], ["Verified", "verified"], ["Reopened for rework", "rework"], ["Needed human help", "humanIntervention"],
    ["Provider failures", "providerFailureShare"],
  ];
  const breached = evaluation.guardrails.filter(rule => rule.breached);
  return (
    <div className="flex flex-col gap-2 text-sm">
      <p>
        <span className="font-medium">{DECISION_LABELS[evaluation.decision]}.</span>{" "}
        Recommendation: {evaluation.recommendation === "keep" ? "keep the candidate" : "keep the baseline (roll back)"}.
        {evaluation.notConclusive && (
          <span className="text-destructive"> Not conclusive{evaluation.confounders.length
            ? `: ${evaluation.confounders.map(item => item.replaceAll("_", " ")).join(", ")}` : ""}.</span>
        )}
      </p>
      {breached.length > 0 && <p className="text-destructive">Breached: {breached.map(rule => rule.metric.replaceAll("_", " ")).join(", ")}.</p>}
      <div className="overflow-x-auto">
        <table className="w-full min-w-88 text-xs">
          <caption className="sr-only">Baseline compared with the candidate</caption>
          <thead>
            <tr className="border-b border-border text-muted-foreground">
              <th scope="col" className="py-1.5 pr-3 text-left font-medium">Measure</th>
              <th scope="col" className="py-1.5 pr-3 text-right font-medium">Before (baseline)</th>
              <th scope="col" className="py-1.5 text-right font-medium">Candidate</th>
            </tr>
          </thead>
          <tbody>
            <tr className="border-b border-border/60">
              <td className="py-1.5 pr-3">Runs</td>
              <td className="py-1.5 pr-3 text-right tabular-nums">{evaluation.baseline.runs}</td>
              <td className="py-1.5 text-right tabular-nums">{evaluation.candidate.runs}</td>
            </tr>
            {rows.map(([label, key]) => (
              <tr key={key} className="border-b border-border/60">
                <td className="py-1.5 pr-3">{label}{PRIMARY_RATE[evaluation.primary.metric] === key ? " (main measure)" : ""}</td>
                <td className="py-1.5 pr-3 text-right"><RateText rate={evaluation.baseline.rates[key]} /></td>
                <td className="py-1.5 text-right"><RateText rate={evaluation.candidate.rates[key]} /></td>
              </tr>
            ))}
            <tr>
              <td className="py-1.5 pr-3">Known cost</td>
              <td className="py-1.5 pr-3 text-right">{costCell(evaluation.baseline)}</td>
              <td className="py-1.5 text-right">{costCell(evaluation.candidate)}</td>
            </tr>
          </tbody>
        </table>
      </div>
      <p className="text-xs text-muted-foreground">
        Evaluated {formatDateTime(evaluation.evaluatedAt)} ({evaluation.trigger === "cost_limit" ? "cost limit reached" : "deadline reached"}).
        At least {evaluation.minSample} runs per period are needed. Compared task kinds: {evaluation.comparableTaskClasses.join(", ") || "none"}.
      </p>
    </div>
  );
}

function ExperimentCard({ experiment, companyPrefix, onStop, stopping }: {
  experiment: GovernanceExperiment; companyPrefix: string; onStop: (id: string) => void; stopping: boolean;
}) {
  const state = STATE[experiment.state];
  const agent = experiment.agentName ?? "Agent";
  return (
    <li className="flex flex-col gap-2 rounded-md border border-border px-4 py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <Link className="font-medium underline-offset-2 hover:underline" to={`/${companyPrefix}/agents/${experiment.agentId}`}>{agent}</Link>
            <StatusChip color={state.color}>{state.label}</StatusChip>
          </div>
          <Change experiment={experiment} />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {isWaitingExperiment(experiment) && (
            <Button size="sm" variant="outline" asChild>
              <Link to={`/${companyPrefix}/governance?tab=requests`}>{experiment.state === "proposed" ? "Approve in Requests" : "Decide in Requests"}</Link>
            </Button>
          )}
          {isActive(experiment) && (
            <Button size="sm" variant="outline" type="button" disabled={stopping} aria-label={`Stop the experiment on ${agent}`} onClick={() => onStop(experiment.id)}>
              Stop experiment
            </Button>
          )}
        </div>
      </div>
      {experiment.haltReason && (
        <p role="alert" className="text-sm text-destructive">Rollback halted: review the agent&apos;s configuration, someone else changed it.</p>
      )}
      <p className="text-sm text-muted-foreground">{experiment.hypothesis}</p>
      <p className="text-xs text-muted-foreground">
        Judged by {METRIC_LABELS[experiment.primaryMetric]}; stops after {experiment.maxDurationHours} h or {formatCents(experiment.maxCostCents)} of known cost.
        {experiment.state === "running" && experiment.endsAt && ` Ends ${formatDateTime(experiment.endsAt)}.`}
        {experiment.restoredAt && ` Baseline restored ${formatDateTime(experiment.restoredAt)}.`}
        {experiment.requestIds.length > 1 && ` ${experiment.requestIds.length} related requests (see Requests).`}
      </p>
      {experiment.evaluation && (
        <Disclosure title="Results" defaultOpen={experiment.state === "evaluating"}>
          <Evaluation evaluation={experiment.evaluation} />
        </Disclosure>
      )}
    </li>
  );
}

/** Time-limited trials of another model or skill set on an agent, decisions first. */
export function GovernanceExperimentsSection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const queryClient = useQueryClient();
  const experiments = useGovernanceExperiments(companyId);
  const [filter, setFilter] = useState<Filter>("all");
  const stop = useMutation({
    mutationFn: (experimentId: string) => governanceApi.stopExperiment(companyId, experimentId),
    onSuccess: async () => { await queryClient.invalidateQueries({ queryKey: ["governance", companyId] }); },
  });
  const all = experiments.data;
  const rows = useMemo(() => {
    const list = (all ?? []).filter(experiment => filter === "all"
      || (filter === "waiting" && isWaitingExperiment(experiment))
      || (filter === "running" && experiment.state === "running")
      || (filter === "finished" && !isActive(experiment)));
    // Decisions first, then running (soonest end first), then finished (newest first).
    const rank = (experiment: GovernanceExperiment) => isWaitingExperiment(experiment) ? 0 : experiment.state === "running" ? 1 : 2;
    const endsAt = (experiment: GovernanceExperiment) => experiment.endsAt ? new Date(experiment.endsAt).getTime() : Number.MAX_SAFE_INTEGER;
    return [...list].sort((a, b) => rank(a) - rank(b)
      || (rank(a) === 1 ? endsAt(a) - endsAt(b) : new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()));
  }, [all, filter]);

  return (
    <TabBlock title="Experiments" icon={FlaskConical} count={all?.length}
      description="Agents try another model or skill set for a limited time. Server code compares before and after and recommends keeping or rolling back; you decide.">
      <QueryState what="experiments" isPending={experiments.isPending} hasData={experiments.data !== undefined} error={experiments.error} onRetry={() => void experiments.refetch()}>
        {all && all.length === 0 ? (
          <EmptyNote>
            No experiments yet. Agents start one when they want to try another model or skill. You approve the start, unless your policy
            does it automatically, and you can stop any experiment here.
          </EmptyNote>
        ) : all && (
          <div className="flex flex-col gap-3">
            <FilterChips label="Filter experiments" value={filter} onChange={setFilter} options={[
              { value: "all", label: "All", count: all.length },
              { value: "waiting", label: "Waiting for you", count: all.filter(isWaitingExperiment).length },
              { value: "running", label: "Running", count: all.filter(experiment => experiment.state === "running").length },
              { value: "finished", label: "Finished", count: all.filter(experiment => !isActive(experiment)).length },
            ]} />
            {stop.error && <p role="alert" className="text-sm text-destructive">{describeError(stop.error).body}</p>}
            {rows.length === 0 ? <EmptyNote>No experiment in this group.</EmptyNote> : (
              <ul className="flex flex-col gap-3">
                {rows.map(experiment => (
                  <ExperimentCard key={experiment.id} experiment={experiment} companyPrefix={companyPrefix}
                    stopping={stop.isPending} onStop={id => stop.mutate(id)} />
                ))}
              </ul>
            )}
          </div>
        )}
      </QueryState>
    </TabBlock>
  );
}
