// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GovernancePerformance, GovernancePerformanceCohort, GovernancePerformanceRate } from "@paperclipai/shared";

const performance = vi.hoisted(() => vi.fn());
vi.mock("@/api/governance", () => ({ governanceApi: { performance } }));

import { GovernancePerformanceSection } from "./GovernancePerformanceSection";

const HOUR = 60 * 60_000;
const rate = (numerator: number, denominator: number): GovernancePerformanceRate => denominator === 0
  ? { numerator, denominator: 0, value: null, lower: null, upper: null }
  : { numerator, denominator, value: numerator / denominator, lower: 0.1, upper: 0.6 };

function cohort(overrides: Partial<GovernancePerformanceCohort> = {}): GovernancePerformanceCohort {
  return {
    key: "a|baseline|m|manual", agentId: "11111111-1111-4111-8111-111111111111", agentName: "Worker", configRevisionId: null,
    attribution: "inferred", attributionCounts: { recorded: 0, inferred: 4 }, configuredModel: "m", modelSource: "revision_snapshot",
    taskClass: "manual", sample: "ok",
    runs: { total: 4, byStatus: { succeeded: 4 }, succeeded: 4, taskFailures: 0, providerFailures: 0, otherFailures: 0, nonTerminal: 0,
      retryRuns: 0, manualRetryRequests: 0 },
    rates: { success: rate(4, 4), providerFailureShare: rate(0, 4), retry: rate(0, 4), verified: rate(3, 4), rework: rate(0, 4),
      humanIntervention: rate(1, 4) },
    wallTimeMs: { sampleSize: 4, p50: 60_000, p90: 60_000 },
    issues: { touched: 4, completed: 4, verified: 3, reworked: 0, humanIntervened: 1 },
    tokens: { input: null, cachedInput: null, output: null, runsWithUsage: 0 },
    cost: { knownCostCents: null, pricedEventCount: 0, unpricedEventCount: 0, estimatedEventCount: 0, unknownBillingEventCount: 0,
      subscriptionEventCount: 0, runsWithoutCostEvents: 4, completeness: "unknown", costPerVerifiedOutcomeCents: null },
    timeToOutcomeMs: { sampleSize: 3, p50: 10 * HOUR, p90: 30 * HOUR },
    coordinationOverhead: { ...rate(1, 4), planningOrRecoveryRuns: 0, commentOnlyRuns: 1 },
    missing: [],
    ...overrides,
  };
}

function data(cohorts: GovernancePerformanceCohort[], objectives: GovernancePerformance["verifiedObjectiveProgress"]): GovernancePerformance {
  return {
    generatedAt: "2026-12-05T00:00:00.000Z", window: { from: "2026-11-05T00:00:00.000Z", to: "2026-12-05T00:00:00.000Z", days: 30 },
    agentId: null, minSample: 1, cohorts, verifiedObjectiveProgress: objectives,
    revenueProfit: { revenueCents: null, profitCents: null, missingReason: "not_available_natively" },
    provenance: { sources: [], rules: {}, runsConsidered: 4, runLimit: 5000, truncated: false, notes: [] },
  };
}

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => { result = callback(); });
  await result;
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await new Promise(resolve => window.setTimeout(resolve, 0));
  }
}

describe("GovernancePerformanceSection H4 metrics", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    performance.mockReset();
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
        <GovernancePerformanceSection companyId="co" companyPrefix="CO" windowDays={30} onWindowDaysChange={() => undefined} />
      </MemoryRouter></QueryClientProvider>,
    ));
  }

  async function expandFirstAgent() {
    const toggle = container.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    await act(() => toggle.click());
  }

  it("shows time to outcome, coordination overhead, objective progress and unknown revenue", async () => {
    performance.mockResolvedValue(data([cohort()], [
      { goalId: "22222222-2222-4222-8222-222222222222", metric: "Signups", target: 10, currentProgress: 6, delta: 5,
        deltaShareOfTarget: 0.5, saves: 2, lastSavedAt: "2026-12-04T00:00:00.000Z", missingReason: null },
      { goalId: "33333333-3333-4333-8333-333333333333", metric: "Churn", target: 5, currentProgress: 1, delta: null,
        deltaShareOfTarget: null, saves: 0, lastSavedAt: null, missingReason: "no_owner_progress_saves_in_window" },
    ]));
    await render();
    await expandFirstAgent();
    const text = container.textContent!;
    expect(text).toContain("Time to outcome");
    expect(text).toContain("10 h median");
    expect(text).toContain("p90 30 h (n=3 verified)");
    expect(text).toContain("25% (1/4)");
    expect(container.querySelector("[title*='95% interval 10%–60%']")).not.toBeNull();
    expect(text).toContain("1 comment-only");
    expect(container.querySelector("[data-goal='22222222-2222-4222-8222-222222222222']")!.textContent).toContain("+5 in 2 saves");
    expect(container.querySelector("[data-goal='33333333-3333-4333-8333-333333333333']")!.textContent)
      .toContain("no progress saved in this window");
    expect(text).toContain("Revenue and profit: unknown (not recorded natively).");
  });

  it("shows unknown time to outcome and coordination instead of zero", async () => {
    performance.mockResolvedValue(data([cohort({
      timeToOutcomeMs: { sampleSize: 0, p50: null, p90: null },
      coordinationOverhead: { ...rate(0, 0), planningOrRecoveryRuns: 0, commentOnlyRuns: 0 },
    })], []));
    await render();
    await expandFirstAgent();
    const detail = container.querySelectorAll("table")[1]!;
    const cells = [...detail.querySelectorAll("tbody td")].map(cell => cell.textContent);
    // Columns: model and task kind, runs, success, verified, median run time, time to outcome (with coordination), cost.
    expect(cells[5]).toBe("UnknownCoordination: Unknown");
    expect(container.querySelector("[aria-label='Objective progress']")).toBeNull();
  });
});
