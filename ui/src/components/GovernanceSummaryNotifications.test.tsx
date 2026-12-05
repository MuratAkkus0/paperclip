// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GovernanceSummary } from "@paperclipai/shared";

const summary = vi.hoisted(() => vi.fn());
vi.mock("@/api/governance", () => ({ governanceApi: { summary } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn() } }));

import { GovernanceSummarySection } from "./GovernancePhase2Sections";

const ISSUE_ID = "33333333-3333-4333-8333-333333333333";

function data(overrides: Partial<GovernanceSummary> = {}): GovernanceSummary {
  return {
    generatedAt: "2026-12-05T00:00:00.000Z", range: { from: "2026-11-28T00:00:00.000Z", to: "2026-12-05T00:00:00.000Z" },
    mode: "approval", emergencyStop: false, objectives: [], blocked: { total: 0, truncated: false, rows: [] }, requests: [], recovery: [],
    cost: { knownSpendCents: null, eventCount: 0, unpricedEventCount: 0, unknownBillingEventCount: 0, estimatedEventCount: 0,
      pendingRunCount: 0, complete: false },
    decisions: [], decisionsTruncated: false, notifications: [],
    health: { level: "healthy", signals: [], unmeasured: [], rules: {} }, ...overrides,
  };
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await new Promise(resolve => window.setTimeout(resolve, 0));
  }
}

describe("GovernanceSummarySection owner notifications", () => {
  let container: HTMLDivElement;
  let root: Root;

  async function render() {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    flushSync(() => root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter><GovernanceSummarySection companyId="co" companyPrefix="CO" /></MemoryRouter>
      </QueryClientProvider>,
    ));
    await settle();
  }

  afterEach(async () => {
    flushSync(() => root.unmount());
    container.remove();
    summary.mockReset();
  });

  it("labels an empty list", async () => {
    summary.mockResolvedValue(data());
    await render();
    expect(container.textContent).toContain("No owner notification has been sent for a current limit.");
    expect(container.textContent).toContain("Conditions still inside their wait period and tasks you");
    expect(container.textContent).not.toContain("No limit is currently keeping work from progressing.");
  });

  it("shows each notification with its send history and task link", async () => {
    summary.mockResolvedValue(data({ notifications: [{
      id: "44444444-4444-4444-8444-444444444444", condition: "provider_recovery_manual", severity: "high",
      message: "Automatic provider recovery stopped (automatic retry budget used).",
      subject: { type: "recovery_action", id: "55555555-5555-4555-8555-555555555555" }, issueId: ISSUE_ID, goalId: null, agentId: null,
      observedSince: "2026-12-04T00:00:00.000Z", firstNotifiedAt: "2026-12-04T00:00:00.000Z", lastNotifiedAt: "2026-12-05T00:00:00.000Z",
      notifyCount: 2, resendAfter: "2026-12-06T00:00:00.000Z",
    }] }));
    await render();
    const list = container.querySelector('[aria-label="Owner notifications"]')!;
    expect(list.textContent).toContain("Automatic provider recovery stopped (automatic retry budget used).");
    expect(list.textContent).toContain("Notified 2 times");
    expect(list.querySelector(`a[href="/CO/issues/${ISSUE_ID}"]`)).not.toBeNull();
    expect(list.textContent).toContain("Provider recovery needs a manual retry");
  });

  it("labels the budget and hire cap conditions", async () => {
    const base = {
      severity: "medium" as const, issueId: null, agentId: null, observedSince: "2026-12-04T00:00:00.000Z",
      firstNotifiedAt: "2026-12-04T00:00:00.000Z", lastNotifiedAt: "2026-12-05T00:00:00.000Z", notifyCount: 1,
      resendAfter: "2026-12-06T00:00:00.000Z",
    };
    const goal = "66666666-6666-4666-8666-666666666666";
    summary.mockResolvedValue(data({ notifications: [
      { ...base, id: "44444444-4444-4444-8444-444444444441", condition: "objective_budget_reached", goalId: goal,
        message: "Objective budget message.", subject: { type: "goal", id: goal } },
      { ...base, id: "44444444-4444-4444-8444-444444444442", condition: "objective_native_budget_block", goalId: goal,
        message: "Native budget message.", subject: { type: "goal", id: goal } },
      { ...base, id: "44444444-4444-4444-8444-444444444443", condition: "governed_hire_daily_cap", goalId: null,
        message: "Daily hire cap message.", subject: { type: "company", id: "co" } },
      { ...base, id: "44444444-4444-4444-8444-444444444444", condition: "governed_hire_worker_cap", goalId: null,
        message: "Worker cap message.", subject: { type: "company", id: "co" } },
    ] }));
    await render();
    const list = container.querySelector('[aria-label="Owner notifications"]')!;
    for (const text of ["Objective budget reached", "Objective planner blocked by a native budget", "Daily governed hire cap reached",
      "Governed worker cap reached", "Objective budget message.", "Worker cap message."]) expect(list.textContent).toContain(text);
    expect(list.querySelectorAll(`a[href="/CO/goals/${goal}"]`)).toHaveLength(2);
  });
});
