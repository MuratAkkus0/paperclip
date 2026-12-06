import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { GovernanceExperiment, GovernanceExperimentEvaluation, GovernancePerformanceRate } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import { formatCents, formatDateTime } from "@/lib/utils";

const unknown = <span className="text-muted-foreground">Unknown</span>;

const STATE_LABELS: Record<GovernanceExperiment["state"], string> = {
  proposed: "Proposed (awaiting approval)",
  running: "Running",
  evaluating: "Evaluated (awaiting decision)",
  kept: "Kept",
  rolled_back: "Rolled back",
  stopped: "Stopped",
  insufficient_evidence: "Insufficient evidence",
};

const DECISION_LABELS: Record<GovernanceExperimentEvaluation["decision"], string> = {
  keep: "Candidate improved the primary metric with no guardrail breach",
  guardrail_breach: "A guardrail was breached",
  insufficient_evidence: "Too few runs to compare",
  inconclusive: "No clear improvement",
};

const PRIMARY_RATE: Record<GovernanceExperimentEvaluation["primary"]["metric"], string> = {
  success_rate: "success", verified_rate: "verified", rework_rate: "rework", human_intervention_rate: "humanIntervention",
};

function percent(value: number) {
  return `${Math.round(value * 100)}%`;
}

function Rate({ rate }: { rate: GovernancePerformanceRate }) {
  if (rate.value === null || rate.lower === null || rate.upper === null) return unknown;
  return (
    <span>
      {percent(rate.value)} <span className="text-xs text-muted-foreground">
        ({rate.numerator}/{rate.denominator}, 95% {percent(rate.lower)}–{percent(rate.upper)})
      </span>
    </span>
  );
}

function candidateLabel(experiment: GovernanceExperiment) {
  return [
    experiment.candidate.model ? `model ${experiment.baselineValues?.model ?? "?"} → ${experiment.candidate.model}` : "",
    experiment.candidate.desiredSkills ? `skills → ${experiment.candidate.desiredSkills.join(", ") || "none"}` : "",
  ].filter(Boolean).join("; ");
}

function cost(window: GovernanceExperimentEvaluation["baseline"]) {
  if (window.knownCostCents === null) return unknown;
  return <span>{window.costCompleteness === "complete" ? "" : "At least "}{formatCents(window.knownCostCents)}</span>;
}

function Evaluation({ evaluation }: { evaluation: GovernanceExperimentEvaluation }) {
  const rows: Array<[string, keyof GovernanceExperimentEvaluation["baseline"]["rates"]]> = [
    ["Success", "success"], ["Verified", "verified"], ["Rework", "rework"], ["Human intervention", "humanIntervention"],
    ["Provider failures", "providerFailureShare"],
  ];
  return (
    <div className="flex flex-col gap-1 text-xs">
      <p>
        <span className="font-medium">{DECISION_LABELS[evaluation.decision]}.</span>{" "}
        Recommendation: {evaluation.recommendation === "keep" ? "keep the candidate" : "keep the baseline (roll back)"}.
        {evaluation.notConclusive && <span className="text-destructive"> Not conclusive{evaluation.confounders.length
          ? `: ${evaluation.confounders.map(item => item.replaceAll("_", " ")).join(", ")}` : ""}.</span>}
      </p>
      <p className="text-muted-foreground">
        Evaluated {formatDateTime(evaluation.evaluatedAt)} ({evaluation.trigger === "cost_limit" ? "cost limit reached" : "deadline"}).
        Minimum sample {evaluation.minSample} runs per window. Compared task classes: {evaluation.comparableTaskClasses.join(", ") || "none"}.
      </p>
      <table className="w-full text-left">
        <thead className="text-muted-foreground">
          <tr><th className="pr-2 font-normal">Metric</th><th className="pr-2 font-normal">Baseline</th><th className="font-normal">Candidate</th></tr>
        </thead>
        <tbody>
          <tr><td className="pr-2">Runs</td><td className="pr-2">{evaluation.baseline.runs}</td><td>{evaluation.candidate.runs}</td></tr>
          {rows.map(([label, key]) => (
            <tr key={key}>
              <td className="pr-2">{label}{PRIMARY_RATE[evaluation.primary.metric] === key ? " (primary)" : ""}</td>
              <td className="pr-2"><Rate rate={evaluation.baseline.rates[key]} /></td>
              <td><Rate rate={evaluation.candidate.rates[key]} /></td>
            </tr>
          ))}
          <tr><td className="pr-2">Known cost</td><td className="pr-2">{cost(evaluation.baseline)}</td><td>{cost(evaluation.candidate)}</td></tr>
        </tbody>
      </table>
      {evaluation.guardrails.some(rule => rule.breached) && (
        <p className="text-destructive">Breached: {evaluation.guardrails.filter(rule => rule.breached).map(rule => rule.metric).join(", ")}.</p>
      )}
    </div>
  );
}

export function GovernanceExperimentsSection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const queryClient = useQueryClient();
  const experiments = useQuery({
    queryKey: ["governance", companyId, "experiments"],
    queryFn: () => governanceApi.experiments(companyId),
  });
  const stop = useMutation({
    mutationFn: (experimentId: string) => governanceApi.stopExperiment(companyId, experimentId),
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["governance", companyId] });
    },
  });
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Experiments">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Experiments</h3>
        <Button size="sm" variant="outline" type="button" onClick={() => void experiments.refetch()}>Refresh experiments</Button>
      </div>
      <p className="text-sm text-muted-foreground">
        Agents propose time-limited experiments that change only an agent's model or skills within your experiment catalog.
        You approve the start, unless you made it automatic in the policy; server code compares the baseline and candidate periods and recommends keeping or rolling back.
        Rollback restores only the changed settings and stops for your review if anyone else changed the agent.
      </p>
      {experiments.isPending && <p role="status" className="text-sm text-muted-foreground">Loading experiments…</p>}
      {experiments.error && <p role="alert" className="text-sm text-destructive">{describeError(experiments.error).body}</p>}
      {stop.error && <p role="alert" className="text-sm text-destructive">{describeError(stop.error).body}</p>}
      {experiments.data?.length === 0 && <p className="text-sm text-muted-foreground">No experiments.</p>}
      {experiments.data?.map(experiment => (
        <div key={experiment.id} className="flex flex-col gap-1 border-b border-border pb-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <Link className="underline" to={`/${companyPrefix}/agents/${experiment.agentId}`}>{experiment.agentName ?? "Agent"}</Link>
            <span>{candidateLabel(experiment)}</span>
            <span className="text-muted-foreground">{STATE_LABELS[experiment.state]}</span>
            {experiment.haltReason && <span className="text-destructive">Rollback halted: review the agent's configuration</span>}
            {(experiment.state === "proposed" || experiment.state === "running" || experiment.state === "evaluating") && (
              <Button size="sm" variant="outline" type="button" disabled={stop.isPending} onClick={() => stop.mutate(experiment.id)}>
                Stop experiment
              </Button>
            )}
          </div>
          <p className="text-xs text-muted-foreground">
            {experiment.hypothesis} Primary metric {experiment.primaryMetric.replaceAll("_", " ")}; at most {experiment.maxDurationHours} h
            or {formatCents(experiment.maxCostCents)} of known cost.
            {experiment.endsAt && ` Ends ${formatDateTime(experiment.endsAt)}.`}
            {experiment.restoredAt && ` Baseline restored ${formatDateTime(experiment.restoredAt)}.`}
            {experiment.requestIds.length > 1 && ` ${experiment.requestIds.length} related requests (see Governance requests).`}
          </p>
          {experiment.evaluation && <Evaluation evaluation={experiment.evaluation} />}
        </div>
      ))}
    </section>
  );
}
