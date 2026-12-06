// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GovernanceCapabilities, GovernanceCapability, GovernancePolicyRevision, GovernanceRetirement } from "@paperclipai/shared";

const api = vi.hoisted(() => ({ capabilities: vi.fn(), retirements: vi.fn(), reinstateRetirement: vi.fn() }));
vi.mock("@/api/governance", () => ({ governanceApi: api }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn().mockResolvedValue([]) } }));

import { GovernanceOrganizationTab } from "./GovernanceOrganizationTab";

const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;

function agent(n: number, name: string, overrides: Partial<GovernanceCapability> = {}): GovernanceCapability {
  return {
    agentId: ID(n), name, status: "idle", pauseReason: null, adapterType: "paperclip_runner", model: "claude-sonnet-5-5", skills: [],
    openAssignments: n, runs: { windowDays: 30, sampleSize: 0, succeeded: 0, failed: 0, other: 0 },
    cost: { windowDays: 30, costCents: null, eventCount: 0, unpricedEventCount: 0, unknownBillingEventCount: 0, estimatedEventCount: 0, pendingRunCount: 0, completeness: "unknown" },
    timerHeartbeat: { classification: "off", enabled: false, intervalSec: 0, skipWhenNoActionableWork: true, maxDailyRuns: null, maxDailyCostCents: null, wellFormed: true },
    ...overrides,
  };
}

function capabilities(agents: GovernanceCapability[], requiredCoverage?: GovernanceCapabilities["coverage"]["requiredCoverage"]): GovernanceCapabilities {
  return {
    generatedAt: "2026-12-05T00:00:00.000Z", windowStart: "2026-11-05T00:00:00.000Z", agents,
    coverage: { workerCreationGoverned: true, assignmentsEnforced: true, actions: [], requiredCoverage },
  };
}

const retirement: GovernanceRetirement = {
  id: ID(9), agentId: ID(2), agentName: "Beta", agentStatus: "idle", state: "retiring", reason: "Overlaps with Alpha", requestId: null,
  appliedByUserId: "u", appliedAt: "2026-12-01T00:00:00.000Z", retiredAt: null, reinstatedAt: null, reinstatedByUserId: null,
  openIssues: { total: 2, byStatus: { in_progress: 2 } }, activeRoutines: 0, routinesPaused: 1,
};

const current = { revision: 1, policy: { mode: "approval", protectedAgentIds: [ID(1)] } } as unknown as GovernancePolicyRevision;

async function act(callback: () => void | Promise<void>) {
  let result: void | Promise<void> = undefined;
  flushSync(() => { result = callback(); });
  await result;
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await new Promise(resolve => window.setTimeout(resolve, 0));
  }
}

describe("GovernanceOrganizationTab", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    Object.values(api).forEach(mock => mock.mockReset());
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
        <GovernanceOrganizationTab companyId="co" companyPrefix="CO" current={current} />
      </MemoryRouter></QueryClientProvider>,
    ));
  }

  const glance = () => container.querySelector("[aria-label='Organization at a glance']")!.textContent!;
  const button = (label: string) => container.querySelector<HTMLButtonElement>(`button[aria-label='${label}']`)!;

  it("summarizes the organization and shows the retirement first with its reinstate action", async () => {
    api.capabilities.mockResolvedValue(capabilities(
      [agent(1, "Alpha"), agent(2, "Beta"), agent(3, "Gamma", { status: "paused" })],
      [{ label: "Planning", status: "uncovered", coveringAgentIds: [] }, { label: "Execution", status: "covered", coveringAgentIds: [ID(1), ID(3)] }],
    ));
    api.retirements.mockResolvedValue([retirement]);
    api.reinstateRetirement.mockResolvedValue({});
    await render();
    expect(glance()).toContain("3Agents");
    expect(glance()).toContain("1 paused, 0 with errors");
    expect(glance()).toContain("1Retiring");
    expect(glance()).toContain("1/2Functions covered");
    expect(glance()).toContain("1Protected");
    const text = container.textContent!;
    expect(text.indexOf("Overlaps with Alpha")).toBeGreaterThan(-1);
    expect(text.indexOf("Overlaps with Alpha")).toBeLessThan(text.indexOf("Your agents"));
    expect(text).toContain("No available agent covers: Planning.");
    await act(() => button("Reinstate Beta").click());
    expect(api.reinstateRetirement).toHaveBeenCalledWith("co", ID(9));
  });

  it("explains what will appear when there are no agents and nothing needs attention", async () => {
    api.capabilities.mockResolvedValue(capabilities([]));
    api.retirements.mockResolvedValue([]);
    await render();
    expect(container.textContent).toContain("No agents yet.");
    expect(container.textContent).toContain("Nothing needs you right now.");
    expect(container.textContent).toContain("No required functions are set.");
  });

  it("shows a read error for its own block with a retry that reads again", async () => {
    api.capabilities.mockRejectedValueOnce(new Error("boom"));
    api.retirements.mockResolvedValue([]);
    await render();
    expect(container.textContent).toContain("Could not load agents.");
    api.capabilities.mockResolvedValue(capabilities([agent(1, "Alpha")]));
    const retry = [...container.querySelectorAll("button")].find(item => item.textContent?.includes("Try again"))!;
    await act(() => retry.click());
    expect(api.capabilities).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain("Alpha");
  });

  it("does not claim nothing needs attention when agent status could not be read", async () => {
    api.capabilities.mockRejectedValue(new Error("boom"));
    api.retirements.mockResolvedValue([]);
    await render();
    const block = container.querySelector("[aria-label='Needs your attention']")!;
    expect(block.textContent).toContain("Could not load agent status and coverage.");
    expect(block.textContent).not.toContain("Nothing needs you right now");
    expect(block.querySelector("h2")!.textContent).toBe("Needs your attention");
  });

  it("filters the agent table by search", async () => {
    api.capabilities.mockResolvedValue(capabilities([agent(1, "Alpha"), agent(2, "Zed Reviewer")]));
    api.retirements.mockResolvedValue([]);
    await render();
    const input = container.querySelector<HTMLInputElement>("input[aria-label='Search agents']")!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "zed");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const rows = [...container.querySelectorAll("table tbody tr")].map(row => row.textContent);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("Zed Reviewer");
  });
});
