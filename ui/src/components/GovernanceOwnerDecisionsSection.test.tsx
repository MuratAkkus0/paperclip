// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({ ownerDecisions: vi.fn() }));
vi.mock("@/api/governance", () => ({ governanceApi: api }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn().mockResolvedValue([{ id: "a1", name: "Jarvis" }, { id: "a2", name: "Scout" }]) } }));

import { GovernanceOwnerDecisionsSection } from "./GovernanceOwnerDecisionsSection";

const base = { enabled: true, active: true, deciderAgentId: "a1", waitMinutes: 0, kinds: ["questions"], items: [], waiting: [], recent: [] };
const outcome = (id: string, state: string, extra: Record<string, unknown> = {}) => ({
  id, itemType: "interaction", itemId: id, issueId: "iss-1", kind: "questions", title: `Item ${id}`, createdByAgentId: "a2", state,
  reason: null, rationale: null, deciderAgentId: "a1", accountableUserId: "u1", routedAt: null, resolvedAt: "2026-12-05T10:00:00.000Z", outcome: {}, ...extra,
});

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await new Promise(resolve => window.setTimeout(resolve, 0));
  }
}

describe("GovernanceOwnerDecisionsSection", () => {
  let container: HTMLDivElement;
  let root: Root;

  async function mount() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    flushSync(() => root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter><GovernanceOwnerDecisionsSection companyId="co" companyPrefix="CO" /></MemoryRouter>
      </QueryClientProvider>,
    ));
    await settle();
  }

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    api.ownerDecisions.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
  });

  it("says delegation is off and links to the Policy tab", async () => {
    api.ownerDecisions.mockResolvedValue({ ...base, enabled: false, active: false, deciderAgentId: null });
    await mount();
    expect(container.textContent).toContain("No agent decides in your place");
    expect(container.querySelector('a[href="/CO/governance?tab=policy"]')).not.toBeNull();
  });

  it("lists items and puts handed-back outcomes first, with the rationale as plain text", async () => {
    const item = { itemType: "interaction", itemId: "i1", kind: "questions", nativeKind: "ask_user_questions", issueId: "iss-1", issueIdentifier: "CO-7",
      issueTitle: "Fix it", createdByAgentId: "a2", createdByAgentName: "Scout", title: "Which database?", prompt: null, details: {},
      createdAt: "2026-12-05T09:00:00.000Z", dueAt: "2026-12-05T09:00:00.000Z", routedAt: "2026-12-05T09:01:00.000Z", expiresAt: null };
    api.ownerDecisions.mockResolvedValue({ ...base, items: [item], recent: [
      outcome("o1", "answered", { rationale: "<b>Postgres</b> fits" }),
      outcome("o2", "escalated", { rationale: "Needs a budget call" }),
      outcome("o3", "skipped", { reason: "decider_is_creator" }),
    ] });
    await mount();
    expect(container.querySelector('a[href="/CO/issues/CO-7"]')).not.toBeNull();
    const rows = [...container.querySelectorAll('section[aria-label="Recent outcomes"] li')];
    expect(rows[0]!.textContent).toContain("Handed back to you");
    expect(rows[1]!.textContent).toContain("Answered");
    expect(rows[1]!.querySelector("b")).toBeNull();
    expect(rows[1]!.textContent).toContain("<b>Postgres</b> fits");
    expect(rows[2]!.textContent).toContain("cannot decide its own request");
  });

  it("shows an error with Try again, and keeps loaded data when a refetch fails", async () => {
    api.ownerDecisions.mockRejectedValueOnce(new Error("boom"));
    await mount();
    expect(container.querySelector('[role="alert"]')!.textContent).toContain("Could not load");
    api.ownerDecisions.mockResolvedValueOnce({ ...base, recent: [outcome("o1", "answered")] });
    [...container.querySelectorAll("button")].find(button => button.textContent?.includes("Try again"))!.click();
    await settle();
    expect(container.textContent).toContain("Item o1");
    api.ownerDecisions.mockRejectedValue(new Error("boom"));
  });
});
