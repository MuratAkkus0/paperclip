// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GovernanceHistory } from "@paperclipai/shared";

const history = vi.hoisted(() => vi.fn());
const listAgents = vi.hoisted(() => vi.fn());
vi.mock("@/api/governance", () => ({ governanceApi: { history } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: listAgents } }));

import { GovernanceHistorySection } from "./GovernanceHistorySection";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";

function page(overrides: Partial<GovernanceHistory> = {}): GovernanceHistory {
  return {
    generatedAt: "2026-12-05T00:00:00.000Z", range: { from: "2026-11-21T00:00:00.000Z", to: "2026-12-05T00:00:00.000Z" }, limit: 25,
    filters: {}, entries: [], nextCursor: null, rules: {}, ...overrides,
  };
}

async function act(callback: () => void | Promise<void>, waitMs = 0) {
  let result: void | Promise<void> = undefined;
  flushSync(() => { result = callback(); });
  await result;
  if (waitMs) await new Promise(resolve => window.setTimeout(resolve, waitMs));
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await new Promise(resolve => window.setTimeout(resolve, 0));
  }
}

function setValue(element: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = element instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
  element.dispatchEvent(new Event(element instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
}

function byLabel<T extends HTMLElement>(container: HTMLElement, label: string) {
  const found = container.querySelector(`[aria-label="${label}"]`);
  if (!found) throw new Error(`No control ${label}`);
  return found as T;
}

describe("GovernanceHistorySection filters", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    history.mockReset();
    listAgents.mockReset();
    listAgents.mockResolvedValue([{ id: AGENT_ID, name: "Reviewer" }]);
    history.mockResolvedValue(page());
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(() => root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <GovernanceHistorySection companyId="co" companyPrefix="CO" />
        </MemoryRouter>
      </QueryClientProvider>,
    ), 350);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    container.remove();
  });

  it("sends the chosen filters to the history endpoint and shows denied attempts from the response", async () => {
    expect(history).toHaveBeenCalledWith("co", expect.not.objectContaining({ q: expect.anything() }));
    expect(container.textContent).toContain("No governed changes in this period.");

    history.mockResolvedValue(page({
      filters: { outcome: "denied", agentId: AGENT_ID, q: "policy" },
      entries: [{ type: "activity", at: "2026-12-04T10:00:00.000Z", activity: {
        id: "22222222-2222-4222-8222-222222222222", action: "governance.request_denied", at: "2026-12-04T10:00:00.000Z",
        actorType: "agent", actorId: AGENT_ID, entityType: "company", entityId: "co", governanceRequestId: null,
        details: { attempt: "policy_update", reason: "Only the company owner can change governance policy", status: 403 }, redacted: false,
      } }],
    }));
    await act(() => setValue(byLabel<HTMLSelectElement>(container, "Filter history by outcome"), "denied"));
    await act(() => setValue(byLabel<HTMLSelectElement>(container, "Filter history by agent"), AGENT_ID));
    await act(() => setValue(byLabel<HTMLInputElement>(container, "Search history"), "  policy "), 350);
    expect(history).toHaveBeenLastCalledWith("co", expect.objectContaining({ outcome: "denied", agentId: AGENT_ID, q: "policy", limit: 25 }));
    expect(container.textContent).toContain("governance.request_denied");
    expect(container.textContent).toContain("policy update: Only the company owner can change governance policy");
  });

  it("names known agents and the applying user, and falls back to short ids for unknown agents", async () => {
    const UNKNOWN = "33333333-3333-4333-8333-333333333333";
    history.mockResolvedValue(page({
      entries: [
        { type: "request", at: "2026-12-04T11:00:00.000Z", request: {
          id: "44444444-4444-4444-8444-444444444444", action: "agent_soft_retire", origin: "agent", outcome: "applied", state: "applied",
          at: "2026-12-04T11:00:00.000Z", createdAt: "2026-12-04T10:30:00.000Z", proposedByAgentId: UNKNOWN,
          appliedBy: { type: "user", id: "local-board" }, target: { type: "agent", id: AGENT_ID }, policyRevision: 1,
          approvalId: null, preRevisionId: null, postRevisionId: null, params: {}, result: {}, relatedActivity: [], measurement: null,
          redacted: false,
        } },
        { type: "request", at: "2026-12-04T10:30:00.000Z", request: {
          id: "55555555-5555-4555-8555-555555555555", action: "experiment_rollback", origin: "system", outcome: "applied", state: "applied",
          at: "2026-12-04T10:30:00.000Z", createdAt: "2026-12-04T10:00:00.000Z", proposedByAgentId: null,
          appliedBy: { type: "system", id: "governance" }, target: { type: "agent", id: UNKNOWN }, policyRevision: 1,
          approvalId: null, preRevisionId: null, postRevisionId: null, params: {}, result: {}, relatedActivity: [], measurement: null,
          redacted: false,
        } },
        { type: "activity", at: "2026-12-04T10:00:00.000Z", activity: {
          id: "66666666-6666-4666-8666-666666666666", action: "governance.request_submitted", at: "2026-12-04T10:00:00.000Z",
          actorType: "agent", actorId: AGENT_ID, entityType: "agent", entityId: AGENT_ID, governanceRequestId: null,
          details: null, redacted: false,
        } },
      ],
    }));
    await act(() => setValue(byLabel<HTMLSelectElement>(container, "Filter history by outcome"), "applied"), 350);
    const text = container.textContent ?? "";
    expect(text).toContain("agent soft retire — applied on Reviewer by user local-board");
    expect(text).toContain("experiment rollback — applied on agent 33333333 by the system");
    expect(text).toContain("governance.request_submitted by agent Reviewer");
  });

  it("offers the plugin actor type and disables Clear filters once every field is blank", async () => {
    const clear = () => [...container.querySelectorAll("button")].find(button => button.textContent?.trim() === "Clear filters")!;
    expect(clear().disabled).toBe(true);
    await act(() => setValue(byLabel<HTMLSelectElement>(container, "Filter history by actor type"), "plugin"), 350);
    expect(history).toHaveBeenLastCalledWith("co", expect.objectContaining({ actorType: "plugin" }));
    await act(() => setValue(byLabel<HTMLInputElement>(container, "Filter history by actor id"), "plugin-x"));
    expect(clear().disabled).toBe(false);
    // Emptied by hand rather than with the button: no filter is active, so the button is disabled again.
    await act(() => setValue(byLabel<HTMLInputElement>(container, "Filter history by actor id"), "  "));
    await act(() => setValue(byLabel<HTMLSelectElement>(container, "Filter history by actor type"), ""));
    expect(clear().disabled).toBe(true);
  });

  it("does not send a malformed kind and labels empty filtered pages honestly", async () => {
    await act(() => setValue(byLabel<HTMLInputElement>(container, "Filter history by exact kind or action"), "Agent Set Model"), 350);
    expect(container.textContent).toContain("not applied until it is valid");
    for (const call of history.mock.calls) expect(call[1]).not.toHaveProperty("action");

    history.mockResolvedValue(page({ filters: { action: "agent_set_model" }, nextCursor: "abc" }));
    await act(() => setValue(byLabel<HTMLInputElement>(container, "Filter history by exact kind or action"), "agent_set_model"), 350);
    expect(history).toHaveBeenLastCalledWith("co", expect.objectContaining({ action: "agent_set_model" }));
    expect(container.textContent).toContain("No entries match these filters on the pages read so far");
  });
});
