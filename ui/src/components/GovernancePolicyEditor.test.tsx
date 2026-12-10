// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GovernancePolicyPreview, GovernancePolicyRevision, GovernanceRequest } from "@paperclipai/shared";

const previewPolicy = vi.hoisted(() => vi.fn());
const save = vi.hoisted(() => vi.fn());
vi.mock("@/api/governance", () => ({ governanceApi: { previewPolicy, save } }));
vi.mock("@/api/adapters", () => ({ adaptersApi: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn().mockResolvedValue([]), adapterModels: vi.fn().mockResolvedValue([]) } }));

import { GovernancePolicyEditor } from "./GovernancePolicyEditor";

const current: GovernancePolicyRevision = {
  revision: 3, policy: { schemaVersion: 1, mode: "approval", emergencyStop: false }, authorizedBy: "owner", authorizedAt: "2026-12-01T00:00:00.000Z",
};
const labels = new Proxy({}, { get: (_target, key) => `label:${String(key)}` }) as Record<GovernanceRequest["action"], string>;

function previewResult(overrides: Partial<GovernancePolicyPreview> = {}): GovernancePolicyPreview {
  return {
    currentRevision: 3, expectedRevision: 3, nextRevision: 4, valid: true, issues: [],
    policy: { schemaVersion: 1, mode: "observe", emergencyStop: false },
    changes: [{ path: "mode", before: "approval", after: "observe" }],
    mode: { before: "approval", after: "observe", emergencyStopBefore: false, emergencyStopAfter: false, effects: ["observe_read_only", "objectives_notified"] },
    autoApply: { kindsAdded: [], kindsRemoved: [], effectiveBefore: [], effectiveAfter: [], dailyLimitBefore: null, dailyLimitAfter: null },
    catalog: { modelsAdded: [], modelsRemoved: [], skillsAdded: [], skillsRemoved: [], maxConcurrentBefore: null, maxConcurrentAfter: null },
    hire: { disabledReasonBefore: "hire_caps", disabledReasonAfter: "hire_caps" },
    protectedAgents: { added: [], removed: [] },
    invalidatedRequests: [{ id: "11111111-1111-4111-8111-111111111111", action: "worker_hire", origin: "agent", targetType: "agent",
      targetId: null, approvalId: "22222222-2222-4222-8222-222222222222", policyRevision: 3, reason: "policy_changed", catalogConflict: false }],
    experiments: [],
    staleHires: [{ requestId: "33333333-3333-4333-8333-333333333333", agentId: "44444444-4444-4444-8444-444444444444", agentName: "Pending Worker",
      policyRevision: 3 }],
    ...overrides,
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

function button(container: HTMLElement, name: string) {
  const found = [...container.querySelectorAll("button")].find(item => item.textContent?.trim() === name);
  if (!found) throw new Error(`No button ${name}`);
  return found as HTMLButtonElement;
}

function type(textarea: HTMLTextAreaElement, value: string) {
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, value);
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

describe("GovernancePolicyEditor", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    previewPolicy.mockReset();
    save.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(() => root.render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <GovernancePolicyEditor companyId="co" companyPrefix="CO" current={current} requestLabels={labels} />
        </MemoryRouter>
      </QueryClientProvider>,
    ));
  });

  afterEach(async () => {
    await act(() => root.unmount());
    container.remove();
  });

  it("saves at once when the save has no side effects", async () => {
    const textarea = container.querySelector("textarea")!;
    await act(() => type(textarea, JSON.stringify({ schemaVersion: 1, mode: "approval", emergencyStop: false, protectedAgentIds: [] })));
    const policy = { schemaVersion: 1 as const, mode: "approval" as const, emergencyStop: false, protectedAgentIds: [] };
    previewPolicy.mockResolvedValue(previewResult({ policy, invalidatedRequests: [], staleHires: [],
      mode: { before: "approval", after: "approval", emergencyStopBefore: false, emergencyStopAfter: false, effects: [] } }));
    save.mockResolvedValue({ ...current, revision: 4 });
    await act(() => button(container, "Save").click());
    expect(previewPolicy).toHaveBeenCalledWith("co", 3, policy);
    expect(save).toHaveBeenCalledWith("co", 3, policy);
    expect(document.querySelector("[role=dialog]")).toBeNull();
  });

  it("asks before a save with side effects and saves exactly the checked policy and revision", async () => {
    const textarea = container.querySelector("textarea")!;
    await act(() => type(textarea, JSON.stringify({ schemaVersion: 1, mode: "observe", emergencyStop: false })));
    previewPolicy.mockResolvedValue(previewResult());
    await act(() => button(container, "Save").click());
    expect(save).not.toHaveBeenCalled();
    const dialog = document.querySelector<HTMLElement>("[role=dialog]")!;
    expect(dialog.textContent).toContain("1 open proposal is closed");
    expect(dialog.textContent).toContain("label:worker_hire");
    expect(dialog.textContent).toContain("Pending Worker");
    expect(dialog.textContent).toContain("Observe is read-only");
    // Cancel keeps the draft and saves nothing.
    await act(() => button(dialog, "Cancel").click());
    expect(document.querySelector("[role=dialog]")).toBeNull();
    expect(save).not.toHaveBeenCalled();
    expect(JSON.parse(textarea.value).mode).toBe("observe");
    save.mockResolvedValue({ ...current, revision: 4 });
    await act(() => button(container, "Save").click());
    await act(() => button(document.querySelector<HTMLElement>("[role=dialog]")!, "Save anyway").click());
    expect(save).toHaveBeenCalledWith("co", 3, { schemaVersion: 1, mode: "observe", emergencyStop: false });
  });

  it("shows validation issues in the form and saves nothing", async () => {
    previewPolicy.mockResolvedValue(previewResult({ valid: false, policy: null, changes: [], invalidatedRequests: [], staleHires: [],
      issues: [{ code: "schema", path: "mode", message: "Invalid option" }],
      mode: { before: "approval", after: null, emergencyStopBefore: false, emergencyStopAfter: null, effects: [] } }));
    // Nothing to save until the draft differs from the saved policy.
    expect(button(container, "Save").disabled).toBe(true);
    await act(() => type(container.querySelector("textarea")!, JSON.stringify({ schemaVersion: 1, mode: "nope", emergencyStop: false })));
    await act(() => button(container, "Save").click());
    expect(container.textContent).toContain("Not saved.");
    expect(container.textContent).toContain("Invalid option");
    expect(save).not.toHaveBeenCalled();
  });

  it("edits per-kind request rules in the draft through the checkbox window", async () => {
    const textarea = container.querySelector("textarea")!;
    const allow = () => container.querySelector<HTMLButtonElement>("[aria-label='Allow worker_hire']")!;
    expect(allow().getAttribute("aria-checked")).toBe("true");
    await act(() => allow().click());
    expect(JSON.parse(textarea.value).requestKinds).toEqual({ worker_hire: { allowed: false } });
    const roles = () => container.querySelector<HTMLElement>("[aria-label='Requester roles for routine_pause']")!;
    await act(() => button(roles(), "Limit to roles…").click());
    const dialog = () => document.querySelector<HTMLElement>("[role=dialog]")!;
    for (const role of ["Engineer", "QA"]) {
      await act(() => dialog().querySelector<HTMLButtonElement>(`[aria-label='${role}']`)!.click());
    }
    await act(() => button(dialog(), "Done").click());
    expect(JSON.parse(textarea.value).requestKinds).toEqual({
      worker_hire: { allowed: false }, routine_pause: { requesterRoles: ["engineer", "qa"] },
    });
    // Allowed with no roles removes the rule; no rules removes the field.
    await act(() => allow().click());
    for (const role of ["Engineer", "QA"]) {
      await act(() => container.querySelector<HTMLButtonElement>(`[aria-label='Remove ${role}']`)!.click());
    }
    expect(JSON.parse(textarea.value)).toEqual({ schemaVersion: 1, mode: "approval", emergencyStop: false });
    expect(previewPolicy).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("never overwrites a malformed requestKinds and keeps the key in place when editing", async () => {
    const textarea = container.querySelector("textarea")!;
    const malformed = JSON.stringify({ schemaVersion: 1, requestKinds: ["worker_hire"], mode: "approval", emergencyStop: false }, null, 2);
    await act(() => type(textarea, malformed));
    expect(container.querySelector("[aria-label='Allow worker_hire']")).toBeNull();
    expect(container.textContent).toContain("requestKinds in the JSON is not an object");
    expect(textarea.value).toBe(malformed);
    // A well-formed field keeps its position in the draft when a rule is edited.
    await act(() => type(textarea, JSON.stringify({ schemaVersion: 1, requestKinds: { routine_pause: { allowed: false } }, mode: "approval" })));
    await act(() => container.querySelector<HTMLButtonElement>("[aria-label='Allow worker_hire']")!.click());
    expect(Object.keys(JSON.parse(textarea.value))).toEqual(["schemaVersion", "requestKinds", "mode"]);
    expect(JSON.parse(textarea.value).requestKinds).toEqual({ routine_pause: { allowed: false }, worker_hire: { allowed: false } });
  });

  it("pauses the form while the JSON is not a valid object", async () => {
    await act(() => type(container.querySelector("textarea")!, "{ not json"));
    expect(container.textContent).toContain("the form is paused");
    expect(container.querySelector("[aria-label='Policy builder']")).toBeNull();
  });

  it("reports malformed JSON locally without calling the server", async () => {
    await act(() => type(container.querySelector("textarea")!, "{ not json"));
    await act(() => button(container, "Save").click());
    expect(previewPolicy).not.toHaveBeenCalled();
    expect(container.querySelector("[role=alert]")).not.toBeNull();
  });
});
