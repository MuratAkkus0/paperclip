// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GovernanceObjective, GovernancePolicy, GovernancePolicyRevision, GovernanceRequest } from "@paperclipai/shared";

const objectives = vi.hoisted(() => vi.fn());
const previewPolicy = vi.hoisted(() => vi.fn());
const save = vi.hoisted(() => vi.fn());
vi.mock("@/api/governance", () => ({ governanceApi: { objectives, previewPolicy, save } }));

import { GovernanceOnboarding, governanceOnboardingDraft, governanceOnboardingSteps } from "./GovernanceOnboarding";
import { GovernancePolicyEditor } from "./GovernancePolicyEditor";

const revision = (policy: Partial<GovernancePolicy>, number = 1): GovernancePolicyRevision => ({
  revision: number, policy: { schemaVersion: 1, mode: "disabled", emergencyStop: false, ...policy } as GovernancePolicy,
  authorizedBy: number > 0 ? "owner" : null, authorizedAt: number > 0 ? "2026-12-01T00:00:00.000Z" : null,
});
const objective = { goalId: "11111111-1111-4111-8111-111111111111" } as GovernanceObjective;
const labels = new Proxy({}, { get: (_target, key) => `label:${String(key)}` }) as Record<GovernanceRequest["action"], string>;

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
  const found = [...container.querySelectorAll("button")].find(item => item.textContent === name);
  if (!found) throw new Error(`No button ${name}`);
  return found as HTMLButtonElement;
}

describe("governanceOnboardingSteps", () => {
  it("marks done, current and next steps from the saved mode", () => {
    const steps = governanceOnboardingSteps(revision({ mode: "observe" }), []);
    expect(steps.map(step => [step.mode, step.state])).toEqual([
      ["disabled", "done"], ["observe", "current"], ["approval", "next"], ["policy_autonomy", "later"],
    ]);
  });

  it("requires a saved revision before Approval", () => {
    const unsaved = governanceOnboardingSteps(revision({ mode: "observe" }, 0), []);
    expect(unsaved.find(step => step.mode === "approval")).toMatchObject({ ready: false });
    expect(unsaved.find(step => step.mode === "approval")!.checks.find(check => check.key === "policy_revision")!.met).toBe(false);
    expect(governanceOnboardingSteps(revision({ mode: "observe" }, 2), []).find(step => step.mode === "approval")!.ready).toBe(true);
  });

  it("requires an objective or bounded recovery before Policy autonomy; the catalog is informational", () => {
    const autonomy = (current: GovernancePolicyRevision, list: GovernanceObjective[] | null) =>
      governanceOnboardingSteps(current, list).find(step => step.mode === "policy_autonomy")!;
    expect(autonomy(revision({ mode: "approval" }, 3), []).ready).toBe(false);
    // Unknown while objectives load: not ready and shown as checking.
    const loading = autonomy(revision({ mode: "approval" }, 3), null);
    expect(loading.ready).toBe(false);
    expect(loading.checks.find(check => check.key === "objective_or_recovery")!.met).toBeNull();
    expect(autonomy(revision({ mode: "approval" }, 3), [objective]).ready).toBe(true);
    const withRecovery = autonomy(revision({ mode: "approval", recovery: { graceSeconds: 60, dailyLimit: 3 } }, 3), null);
    expect(withRecovery.ready).toBe(true);
    const catalog = withRecovery.checks.find(check => check.key === "catalog")!;
    expect(catalog).toMatchObject({ met: false, required: false });
    expect(autonomy(revision({ mode: "approval", experiments: { allowedModels: [], allowedSkillKeys: [] } }, 3), [])
      .checks.find(check => check.key === "catalog")!.met).toBe(true);
  });

  it("drafts only a mode change and keeps the rest of the policy", () => {
    const policy = { schemaVersion: 1, mode: "approval", emergencyStop: true, routines: { minScheduleIntervalMinutes: 30 } } as GovernancePolicy;
    expect(governanceOnboardingDraft(policy, "policy_autonomy")).toEqual({ ...policy, mode: "policy_autonomy" });
  });
});

describe("GovernanceOnboarding", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    objectives.mockReset();
    previewPolicy.mockReset();
    save.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(() => root.unmount());
    container.remove();
  });

  function render(node: React.ReactNode) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return act(() => root.render(<QueryClientProvider client={client}><MemoryRouter>{node}</MemoryRouter></QueryClientProvider>));
  }

  it("disables the next step until its prerequisites hold from real data", async () => {
    objectives.mockResolvedValue([]);
    const onPrepare = vi.fn();
    await render(<GovernanceOnboarding companyId="co" current={revision({ mode: "approval" }, 3)} onPrepare={onPrepare} />);
    expect(objectives).toHaveBeenCalledWith("co");
    expect(container.querySelector("[aria-current=step]")!.textContent).toContain("Approval");
    expect(container.querySelector("[data-check=objective_or_recovery]")!.textContent).toContain("Needed:");
    expect(container.querySelector("[data-check=catalog]")!.textContent).toContain("Optional:");
    const prepare = button(container, "Prepare Policy autonomy in the policy editor");
    expect(prepare.disabled).toBe(true);
    expect(container.textContent).toContain("Complete the needed items first.");
  });

  it("shows a failed objectives load instead of checking forever, and stays not ready", async () => {
    objectives.mockRejectedValue(new Error("403"));
    await render(<GovernanceOnboarding companyId="co" current={revision({ mode: "approval" }, 3)} onPrepare={vi.fn()} />);
    for (let i = 0; i < 20 && !container.textContent?.includes("Could not load objectives"); i += 1) {
      await act(() => new Promise(resolve => setTimeout(resolve, 0)));
    }
    const check = container.querySelector("[data-check=objective_or_recovery]")!;
    expect(check.textContent).toContain("Could not load objectives:");
    expect(check.textContent).not.toContain("Checking:");
    expect(button(container, "Prepare Policy autonomy in the policy editor").disabled).toBe(true);
  });

  it("prepares the next mode for the editor without saving or previewing", async () => {
    objectives.mockResolvedValue([objective]);
    const onPrepare = vi.fn();
    await render(<GovernanceOnboarding companyId="co" current={revision({ mode: "approval" }, 3)} onPrepare={onPrepare} />);
    const prepare = button(container, "Prepare Policy autonomy in the policy editor");
    expect(prepare.disabled).toBe(false);
    await act(() => prepare.click());
    expect(onPrepare).toHaveBeenCalledWith({ schemaVersion: 1, mode: "policy_autonomy", emergencyStop: false });
    expect(save).not.toHaveBeenCalled();
    expect(previewPolicy).not.toHaveBeenCalled();
  });

  it("shows completion in Policy autonomy", async () => {
    objectives.mockResolvedValue([]);
    await render(<GovernanceOnboarding companyId="co" current={revision({ mode: "policy_autonomy" }, 5)} onPrepare={vi.fn()} />);
    expect(container.textContent).toContain("All onboarding steps are done.");
    expect(container.querySelector("button")).toBeNull();
  });

  it("fills the policy editor with the prefill and still requires preview before save", async () => {
    const current = revision({ mode: "observe" }, 2);
    await render(<GovernancePolicyEditor companyId="co" companyPrefix="CO" current={current} requestLabels={labels}
      prefill={{ policy: { ...current.policy, mode: "approval" }, nonce: 1 }} />);
    const textarea = container.querySelector("textarea")!;
    expect(JSON.parse(textarea.value)).toEqual({ schemaVersion: 1, mode: "approval", emergencyStop: false });
    expect(button(container, "Save policy").disabled).toBe(true);
    expect(previewPolicy).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });
});
