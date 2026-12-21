// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GOVERNANCE_AUTO_APPLY_KINDS, GOVERNANCE_REQUEST_ACTIONS } from "@paperclipai/shared";

vi.mock("@/api/governance", () => ({ governanceApi: {} }));
vi.mock("@/api/adapters", () => ({ adaptersApi: { list: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/api/agents", () => ({ agentsApi: { list: vi.fn().mockResolvedValue([]), adapterModels: vi.fn().mockResolvedValue([]) } }));
vi.mock("@/api/companySkills", () => ({ companySkillsApi: { list: vi.fn().mockResolvedValue([]) } }));

import { agentsApi } from "@/api/agents";
import { GovernancePolicyBuilder } from "./GovernancePolicyBuilder";
import { REQUEST_LABELS } from "./GovernanceSettingsSection";

type Draft = Record<string, unknown>;

async function settle() {
  for (let i = 0; i < 4; i += 1) {
    await Promise.resolve();
    await new Promise(resolve => window.setTimeout(resolve, 0));
  }
}

describe("GovernancePolicyBuilder", () => {
  let container: HTMLDivElement;
  let root: Root;
  const onChange = vi.fn();

  async function mount(draft: Draft) {
    onChange.mockReset();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    flushSync(() => root.render(
      <QueryClientProvider client={client}>
        <GovernancePolicyBuilder companyId="co" draft={draft} onChange={onChange} requestLabels={REQUEST_LABELS} />
      </QueryClientProvider>,
    ));
    await settle();
  }

  const byLabel = (name: string) => {
    const found = container.querySelector<HTMLElement>(`[aria-label="${name}"]`);
    if (!found) throw new Error(`No control with aria-label "${name}"`);
    return found;
  };
  const click = async (name: string) => { byLabel(name).click(); await settle(); };
  /** The number input inside the <label> whose caption is `caption`. */
  const numberField = (caption: string) => {
    const label = [...container.querySelectorAll("label")].find(item => item.querySelector("span")?.textContent?.trim() === caption);
    const input = label?.querySelector("input");
    if (!input) throw new Error(`No number field "${caption}"`);
    return input;
  };
  async function typeInto(input: HTMLInputElement, value: string) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    await settle();
  }
  const emitted = () => onChange.mock.lastCall![0] as Draft;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
  });

  describe("Done without asking you", () => {
    const autonomy: Draft = { schemaVersion: 1, mode: "policy_autonomy", emergencyStop: false };

    it("ticking a kind adds it to autoApply.kinds and leaves the rest of the draft alone", async () => {
      await mount(autonomy);
      await click("Pause a routine");
      expect(emitted()).toEqual({ ...autonomy, autoApply: { kinds: ["routine_pause"] } });
    });

    it("keeps the canonical kind order and the daily limit when another kind is ticked", async () => {
      await mount({ ...autonomy, autoApply: { kinds: ["routine_resume"], dailyLimit: 5 } });
      await click("Pause a routine");
      expect(emitted().autoApply).toEqual({ kinds: ["routine_pause", "routine_resume"], dailyLimit: 5 });
    });

    it("the tick-everything box lists every auto-apply kind", async () => {
      await mount(autonomy);
      await click("Tick every action");
      expect((emitted().autoApply as { kinds: string[] }).kinds).toEqual([...GOVERNANCE_AUTO_APPLY_KINDS]);
    });

    it("clearing the daily limit field removes dailyLimit instead of writing 0 or NaN", async () => {
      await mount({ ...autonomy, autoApply: { kinds: ["routine_pause"], dailyLimit: 5 } });
      await typeInto(numberField("At most per day") as HTMLInputElement, "");
      const autoApply = emitted().autoApply as Record<string, unknown>;
      expect(autoApply).toEqual({ kinds: ["routine_pause"] });
      expect("dailyLimit" in autoApply).toBe(false);
    });

    it("typing a daily limit writes it as a number", async () => {
      await mount({ ...autonomy, autoApply: { kinds: ["routine_pause"] } });
      await typeInto(numberField("At most per day") as HTMLInputElement, "7");
      expect(emitted().autoApply).toEqual({ kinds: ["routine_pause"], dailyLimit: 7 });
    });

    it("unticking the last kind removes autoApply, daily limit included", async () => {
      await mount({ ...autonomy, autoApply: { kinds: ["routine_pause"], dailyLimit: 5 } });
      await click("Pause a routine");
      expect("autoApply" in emitted()).toBe(false);
    });

    it("is hidden outside Policy autonomy mode, and a leftover list there cannot be ticked", async () => {
      await mount({ schemaVersion: 1, mode: "approval", emergencyStop: false });
      expect(container.querySelector('[aria-label="Pause a routine"]')).toBeNull();
      await mount({ schemaVersion: 1, mode: "approval", emergencyStop: false, autoApply: { kinds: ["routine_pause"] } });
      expect((byLabel("Pause a routine") as HTMLInputElement).disabled).toBe(true);
    });
  });

  describe("What agents may propose", () => {
    it("switching a kind off writes requestKinds[kind].allowed=false and keeps other rules", async () => {
      await mount({ requestKinds: { routine_resume: { requesterRoles: ["cto"] } } });
      await click("Allow worker_hire");
      expect(emitted().requestKinds).toEqual({ routine_resume: { requesterRoles: ["cto"] }, worker_hire: { allowed: false } });
    });

    it("switching a kind back on removes its entry, and requestKinds when it was the last", async () => {
      await mount({ requestKinds: { worker_hire: { allowed: false } } });
      await click("Allow worker_hire");
      expect("requestKinds" in emitted()).toBe(false);
    });

    it("writes the per-agent daily limit and the expiry hours under proposals", async () => {
      await mount({});
      await typeInto(numberField("Proposals per agent per day") as HTMLInputElement, "4");
      expect(emitted().proposals).toEqual({ dailyLimitPerAgent: 4 });
      await mount({ proposals: { dailyLimitPerAgent: 4 } });
      await typeInto(numberField("A waiting proposal expires after (hours)") as HTMLInputElement, "12");
      expect(emitted().proposals).toEqual({ dailyLimitPerAgent: 4, expiryHours: 12 });
    });

    it("clearing one field keeps the other, clearing both removes proposals", async () => {
      await mount({ proposals: { dailyLimitPerAgent: 4, expiryHours: 12 } });
      await typeInto(numberField("Proposals per agent per day") as HTMLInputElement, "");
      expect(emitted().proposals).toEqual({ expiryHours: 12 });
      await mount({ proposals: { expiryHours: 12 } });
      await typeInto(numberField("A waiting proposal expires after (hours)") as HTMLInputElement, "");
      expect("proposals" in emitted()).toBe(false);
    });
  });

  describe("Allowed models and skills", () => {
    const experiments = { allowedModels: [], allowedSkillKeys: [] };

    it("'Allow every skill' writes experiments.allowAllSkills=true when switched on", async () => {
      await mount({ experiments });
      await click("Allow every company skill: off");
      expect(emitted().experiments).toEqual({ ...experiments, allowAllSkills: true });
    });

    it("'Allow every skill' removes the key (not false) when switched off", async () => {
      await mount({ experiments: { ...experiments, allowAllSkills: true } });
      await click("Allow every company skill: on");
      const next = emitted().experiments as Record<string, unknown>;
      expect(next).toEqual(experiments);
      expect("allowAllSkills" in next).toBe(false);
    });
  });

  describe("Deciding in your place", () => {
    const DECIDER = "00000000-0000-4000-8000-000000000001";
    const ownerDecisions = { enabled: true, deciderAgentId: DECIDER, kinds: ["questions", "decisions"] };
    const withDecider = { schemaVersion: 1, mode: "approval", ownerDecisions: { ...ownerDecisions, waitHours: 6 } };
    const agent = { id: DECIDER, name: "Jarvis", role: "general", status: "idle" };
    const section = () => container.querySelector<HTMLElement>('section[aria-label="Deciding in your place"]')!;

    it("shows the saved decider, wait and kinds", async () => {
      vi.mocked(agentsApi.list).mockResolvedValueOnce([agent] as never);
      await mount(withDecider);
      expect((byLabel("Agent that decides for me") as HTMLSelectElement).value).toBe(DECIDER);
      expect(numberField("Minutes to wait for me first").value).toBe("360");
      expect(byLabel("Questions").getAttribute("aria-checked")).toBe("true");
      expect(byLabel("Confirmations").getAttribute("aria-checked")).toBe("false");
      expect(section().textContent).toContain("anything the agent hands back");
    });

    it("editing the wait and a kind rewrites only ownerDecisions in the draft", async () => {
      vi.mocked(agentsApi.list).mockResolvedValueOnce([agent] as never);
      await mount(withDecider);
      await typeInto(numberField("Minutes to wait for me first"), "5");
      expect(emitted().ownerDecisions).toEqual({ ...ownerDecisions, waitMinutes: 5 });
      await click("Confirmations");
      expect(emitted().ownerDecisions).toEqual({ ...withDecider.ownerDecisions, kinds: ["questions", "confirmations", "decisions"] });
      expect(emitted().mode).toBe("approval");
    });

    it("turning it on without a decider writes enabled and shows the hint", async () => {
      await mount({ schemaVersion: 1, mode: "approval" });
      await click("Let an agent decide in my place");
      expect(emitted().ownerDecisions).toMatchObject({ enabled: true, deciderAgentId: null, waitMinutes: 0 });
      await mount({ schemaVersion: 1, mode: "approval", ownerDecisions: { enabled: true, deciderAgentId: null, waitMinutes: 0, kinds: ["questions"] } });
      expect(section().textContent).toContain("Choose the agent that decides for you");
    });
  });

  describe("labels", () => {
    it("every request kind has a visible label row and every automatic kind a labelled checkbox", async () => {
      await mount({ mode: "policy_autonomy" });
      const text = container.textContent ?? "";
      for (const kind of GOVERNANCE_REQUEST_ACTIONS) {
        expect(REQUEST_LABELS[kind], `No label for request kind "${kind}" in REQUEST_LABELS (ui/src/components/GovernanceSettingsSection.tsx)`).toBeTruthy();
        expect(text, `Request kind "${kind}" has no visible row in "What agents may propose" (ui/src/components/GovernancePolicyBuilder.tsx)`)
          .toContain(REQUEST_LABELS[kind]);
        byLabel(`Allow ${kind}`);
      }
      const section = container.querySelector<HTMLElement>('section[aria-label="Done without asking you"]')!;
      const labels = [...section.querySelectorAll<HTMLInputElement>('input[type=checkbox]:not([aria-label="Tick every action"])')]
        .map(input => input.getAttribute("aria-label"));
      expect(labels, "An auto-apply kind has no label in AUTO_APPLY_LABELS (ui/src/components/GovernancePolicyBuilder.tsx)")
        .toHaveLength(GOVERNANCE_AUTO_APPLY_KINDS.length);
      expect(labels.every(label => !!label && label !== "undefined")).toBe(true);
      expect(new Set(labels).size).toBe(labels.length);
    });
  });
});
