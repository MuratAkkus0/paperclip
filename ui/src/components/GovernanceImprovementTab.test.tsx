// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  GovernanceExperiment, GovernanceLesson, GovernancePerformance, GovernanceRecommendation, GovernanceRecommendations,
} from "@paperclipai/shared";

const api = vi.hoisted(() => ({
  experiments: vi.fn(), lessons: vi.fn(), recommendations: vi.fn(), performance: vi.fn(), verifyLesson: vi.fn(), rejectLesson: vi.fn(),
  stopExperiment: vi.fn(),
}));
vi.mock("@/api/governance", () => ({ governanceApi: api }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn().mockResolvedValue([]) } }));

import { GovernanceImprovementTab } from "./GovernanceImprovementTab";

const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const rate = (numerator: number, denominator: number) => ({ numerator, denominator, value: denominator ? numerator / denominator : null, lower: 0.1, upper: 0.9 });

const experiment = (n: number, state: GovernanceExperiment["state"]) => ({
  id: ID(n), agentId: ID(n), agentName: `Agent ${n}`, state, hypothesis: "A cheaper model is as good", candidate: { model: "m2" },
  baselineValues: { model: "m1" }, primaryMetric: "success_rate", maxDurationHours: 24, maxCostCents: 500, endsAt: null, restoredAt: null,
  haltReason: null, evaluation: null, requestIds: [], updatedAt: "2026-12-04T00:00:00.000Z",
}) as unknown as GovernanceExperiment;

const lesson = (n: number, state: GovernanceLesson["state"], createdAt: string) => ({
  id: ID(n), state, title: `Lesson ${n}`, statement: "Do it this way", kind: "observed_fact", applicability: { text: "everywhere", agentId: null, taskClass: null },
  evidence: [], evidenceHidden: false, confidence: null, confidenceBasis: null, verification: null, revision: 1, supersedesLessonId: null,
  supersededByLessonId: null, correctionNote: null, createdByAgentId: ID(1), verifiedAt: null, promotedAt: null, promotedSkillRef: null,
  rejectedReason: null, createdAt,
}) as unknown as GovernanceLesson;

const recommendation = {
  id: "r1", kind: "unused_worker", title: "Scout is unused", detail: "No runs", agentIds: [ID(1)], routineId: null,
  via: { type: "proposal_only", action: null, path: null }, sampleSize: 12, evidence: {}, rule: "rule",
} as unknown as GovernanceRecommendation;

const performance = {
  generatedAt: "2026-12-05T00:00:00.000Z", window: { from: "2026-11-05T00:00:00.000Z", to: "2026-12-05T00:00:00.000Z", days: 30 },
  agentId: null, minSample: 1, verifiedObjectiveProgress: [], revenueProfit: {},
  provenance: { sources: [], rules: {}, runsConsidered: 4, runLimit: 5000, truncated: false, notes: [] },
  cohorts: [{
    key: "k", agentId: ID(1), agentName: "Scout", configuredModel: "m1", taskClass: "manual", configRevisionId: null, attribution: "recorded", sample: "ok",
    runs: { total: 4, succeeded: 4, taskFailures: 0, otherFailures: 0, providerFailures: 0 },
    rates: { success: rate(4, 4), verified: rate(0, 0), providerFailureShare: rate(0, 4) },
    issues: { touched: 0, completed: 0 }, wallTimeMs: { p50: null, p90: null, sampleSize: 0 }, timeToOutcomeMs: { p50: null, p90: null, sampleSize: 0 },
    coordinationOverhead: { ...rate(0, 0), commentOnlyRuns: 0 },
    cost: { knownCostCents: 250, completeness: "complete", costPerVerifiedOutcomeCents: null },
  }],
} as unknown as GovernancePerformance;

const recommendations = (items: GovernanceRecommendation[]) => ({
  generatedAt: "2026-12-05T00:00:00.000Z", window: { from: "", to: "", days: 30 }, minSample: 10, recommendations: items,
  thresholds: {}, unsupported: [], truncated: false,
}) as unknown as GovernanceRecommendations;

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => { result = callback(); });
  await result;
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await new Promise(resolve => window.setTimeout(resolve, 0));
  }
}

describe("GovernanceImprovementTab", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    Object.values(api).forEach(mock => mock.mockReset());
    api.performance.mockResolvedValue(performance);
    api.recommendations.mockResolvedValue(recommendations([recommendation]));
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    container.remove();
  });

  async function render() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(() => root.render(
      <QueryClientProvider client={client}><MemoryRouter>
        <GovernanceImprovementTab companyId="co" companyPrefix="CO" />
      </MemoryRouter></QueryClientProvider>,
    ));
  }

  const glance = () => container.querySelector("[aria-label='Improvement at a glance']")!.textContent!;
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label='${label}']`)!;

  it("summarizes experiments, lessons, recommendations and headline performance from the data", async () => {
    api.experiments.mockResolvedValue([experiment(1, "running"), experiment(2, "evaluating")]);
    api.lessons.mockResolvedValue([lesson(3, "candidate", "2026-12-01T00:00:00.000Z"), lesson(4, "promoted", "2026-12-02T00:00:00.000Z")]);
    await render();
    expect(glance()).toContain("1Experiments running");
    expect(glance()).toContain("1Experiments waiting");
    expect(glance()).toContain("1Lessons to verify");
    expect(glance()).toContain("1Recommendations");
    expect(glance()).toContain("100%Run success rate");
    expect(glance()).toContain("4 of 4 runs, last 30 days");
    expect(glance()).toContain("$2.50");
    expect(container.querySelector("[aria-label='Waiting for you']")!.textContent).toContain("1 experiment is waiting");
  });

  it("lists the lesson that needs a decision first with its verify action", async () => {
    api.experiments.mockResolvedValue([]);
    api.lessons.mockResolvedValue([lesson(4, "promoted", "2026-12-02T00:00:00.000Z"), lesson(3, "candidate", "2026-12-01T00:00:00.000Z")]);
    api.verifyLesson.mockResolvedValue({});
    await render();
    const titles = [...container.querySelectorAll("[aria-label='Lessons'] li p.font-medium")].map(item => item.textContent);
    expect(titles).toEqual(["Lesson 3", "Lesson 4"]);
    await act(() => button("Verify: Lesson 3").click());
    expect(api.verifyLesson).toHaveBeenCalledWith("co", ID(3));
  });

  it("filters lessons by group", async () => {
    api.experiments.mockResolvedValue([]);
    api.lessons.mockResolvedValue([lesson(4, "promoted", "2026-12-02T00:00:00.000Z"), lesson(3, "candidate", "2026-12-01T00:00:00.000Z")]);
    await render();
    const chip = [...container.querySelectorAll<HTMLButtonElement>("[aria-label='Filter lessons'] button")].find(item => item.textContent?.startsWith("To verify"))!;
    await act(() => chip.click());
    const titles = [...container.querySelectorAll("[aria-label='Lessons'] li p.font-medium")].map(item => item.textContent);
    expect(titles).toEqual(["Lesson 3"]);
  });

  it("says what will appear in each empty block", async () => {
    api.experiments.mockResolvedValue([]);
    api.lessons.mockResolvedValue([]);
    api.recommendations.mockResolvedValue(recommendations([]));
    await render();
    expect(container.textContent).toContain("No experiments yet. Agents start one when they want to try another model or skill.");
    expect(container.textContent).toContain("No lessons yet.");
    expect(container.textContent).toContain("No recommendations for the last 30 days.");
  });

  it("shows an error for the failing block only and retries it", async () => {
    api.experiments.mockRejectedValueOnce(new Error("boom"));
    api.lessons.mockResolvedValue([lesson(3, "candidate", "2026-12-01T00:00:00.000Z")]);
    await render();
    const block = container.querySelector("[aria-label='Experiments']")!;
    expect(block.textContent).toContain("Could not load experiments.");
    expect(container.textContent).toContain("Lesson 3");
    api.experiments.mockResolvedValue([experiment(1, "running")]);
    const retry = [...block.querySelectorAll("button")].find(item => item.textContent?.includes("Try again"))!;
    await act(() => retry.click());
    expect(api.experiments).toHaveBeenCalledTimes(2);
    expect(container.querySelector("[aria-label='Experiments']")!.textContent).toContain("Agent 1");
  });
});
