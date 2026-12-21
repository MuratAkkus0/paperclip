import { useState } from "react";
import { BookOpenCheck, CircleDollarSign, FlaskConical, Gauge, Hourglass, Lightbulb } from "lucide-react";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { formatCents } from "@/lib/utils";
import { MetricCard } from "./MetricCard";
import { GovernanceExperimentsSection, isWaitingExperiment, useGovernanceExperiments } from "./GovernanceExperimentsSection";
import { GovernanceLessonsSection, useGovernanceLessons } from "./GovernanceLessonsSection";
import { GovernancePerformanceSection, summarizePerformance, useGovernancePerformance } from "./GovernancePerformanceSection";
import { GovernanceRecommendationsSection, useGovernanceRecommendations } from "./GovernanceRecommendationsSection";
import { percent } from "./GovernanceTabParts";

const SECTION_IDS = {
  experiments: "governance-improvement-experiments",
  lessons: "governance-improvement-lessons",
  recommendations: "governance-improvement-recommendations",
} as const;

function scrollTo(id: string) {
  document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
}

/**
 * Improvement: how the company is getting better. Tiles for the headline numbers, a strip for what waits for the
 * owner, then experiments, lessons, recommendations and the detailed performance.
 */
export function GovernanceImprovementTab({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const [windowDays, setWindowDays] = useState<number>(30);
  // The same queries the sections below use, so each read happens once.
  const experiments = useGovernanceExperiments(companyId);
  const lessons = useGovernanceLessons(companyId);
  const recommendations = useGovernanceRecommendations(companyId);
  const performance = useGovernancePerformance(companyId, windowDays);

  const running = experiments.data?.filter(experiment => experiment.state === "running").length;
  const waiting = experiments.data?.filter(isWaitingExperiment).length;
  const toVerify = lessons.data?.filter(lesson => lesson.state === "candidate").length;
  const open = recommendations.data?.recommendations.length;
  const headline = performance.data ? summarizePerformance(performance.data) : null;

  const attention = [
    { key: "experiments", count: waiting ?? 0, text: (n: number) => `${n} ${n === 1 ? "experiment is" : "experiments are"} waiting for your approval or decision`, id: SECTION_IDS.experiments },
    { key: "lessons", count: toVerify ?? 0, text: (n: number) => `${n} ${n === 1 ? "lesson is" : "lessons are"} waiting for verification`, id: SECTION_IDS.lessons },
  ].filter(item => item.count > 0);

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6" role="group" aria-label="Improvement at a glance">
        <MetricCard appearance="card" icon={FlaskConical} value={running ?? "—"} label="Experiments running"
          description={experiments.error ? "Could not load" : "Trying another model or skill"} />
        <MetricCard appearance="card" icon={Hourglass} value={waiting ?? "—"} label="Experiments waiting"
          description="For your approval or decision" />
        <MetricCard appearance="card" icon={BookOpenCheck} value={toVerify ?? "—"} label="Lessons to verify"
          description="Written by agents, not checked yet" />
        <MetricCard appearance="card" icon={Lightbulb} value={open ?? "—"} label="Recommendations"
          description={recommendations.data ? `Open, last ${recommendations.data.window.days} days` : "Open suggestions"} />
        <MetricCard appearance="card" icon={Gauge}
          value={headline ? (headline.success.value === null ? "Unknown" : percent(headline.success.value)) : "—"}
          label="Run success rate"
          description={headline ? `${headline.success.numerator} of ${headline.success.denominator} runs, last ${windowDays} days` : "Not loaded"} />
        <MetricCard appearance="card" icon={CircleDollarSign}
          value={headline ? (headline.cost.cents === null ? "Unknown" : `${headline.cost.complete ? "" : "≥ "}${formatCents(headline.cost.cents)}`) : "—"}
          label={`Known spend, ${windowDays} days`}
          description={headline ? (headline.cost.complete ? "All cost recorded" : "Some cost not recorded yet") : "Not loaded"} />
      </div>

      {attention.length > 0 && (
        <Card elevation="low" className="gap-2 border-amber-500/40 px-5 py-4" role="region" aria-label="Waiting for you">
          <h2 className="text-sm font-semibold">Waiting for you</h2>
          <ul className="flex flex-col gap-2">
            {attention.map(item => (
              <li key={item.key} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span>{item.text(item.count)}</span>
                <Button size="sm" variant="outline" type="button" onClick={() => scrollTo(item.id)}>Show</Button>
              </li>
            ))}
          </ul>
        </Card>
      )}

      <div id={SECTION_IDS.experiments} className="scroll-mt-4">
        <GovernanceExperimentsSection companyId={companyId} companyPrefix={companyPrefix} />
      </div>
      <div id={SECTION_IDS.lessons} className="scroll-mt-4">
        <GovernanceLessonsSection companyId={companyId} companyPrefix={companyPrefix} />
      </div>
      <div id={SECTION_IDS.recommendations} className="scroll-mt-4">
        <GovernanceRecommendationsSection companyId={companyId} companyPrefix={companyPrefix} />
      </div>
      <GovernancePerformanceSection companyId={companyId} companyPrefix={companyPrefix} windowDays={windowDays} onWindowDaysChange={setWindowDays} />
    </div>
  );
}
