import { useQuery } from "@tanstack/react-query";
import type { GovernanceObjective, GovernancePolicy, GovernancePolicyRevision } from "@paperclipai/shared";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";

type Mode = GovernancePolicy["mode"];

export const GOVERNANCE_ONBOARDING_ORDER: readonly Mode[] = ["disabled", "observe", "approval", "policy_autonomy"];

const STEP_TEXT: Record<Mode, { label: string; enables: string }> = {
  disabled: {
    label: "Disabled",
    enables: "Native behaviour only. Governed proposals are refused and nothing governed is filed or applied.",
  },
  observe: {
    label: "Observe",
    enables: "Read-only panels: health, summary, capabilities, performance and history. Nothing governed is applied or filed for a decision.",
  },
  approval: {
    label: "Approval",
    enables: "Agents can file governed proposals. Each one waits for your decision on a native approval card before it is applied.",
  },
  policy_autonomy: {
    label: "Policy autonomy",
    enables: "Bounded automatic recovery and the kinds you allow to apply automatically run under daily caps. Everything else still needs your approval.",
  },
};

export type GovernanceOnboardingCheck = {
  key: "owner" | "policy_revision" | "objective_or_recovery" | "catalog";
  label: string;
  met: boolean | null;
  /** Informational checks do not block the step; they gate later features. */
  required: boolean;
};

export type GovernanceOnboardingStep = {
  mode: Mode;
  label: string;
  enables: string;
  state: "done" | "current" | "next" | "later";
  /** Checks that must hold before this step is entered. */
  checks: GovernanceOnboardingCheck[];
  ready: boolean;
};

/**
 * Deterministic onboarding view over real data: the saved policy revision (readable only by the company owner,
 * so a loaded revision proves an active owner exists) and the configured objectives (null while not loaded).
 */
export function governanceOnboardingSteps(current: GovernancePolicyRevision, objectives: GovernanceObjective[] | null): GovernanceOnboardingStep[] {
  const index = GOVERNANCE_ONBOARDING_ORDER.indexOf(current.policy.mode);
  const owner: GovernanceOnboardingCheck = { key: "owner", label: "You are the active company owner", met: true, required: true };
  const revision: GovernanceOnboardingCheck = {
    key: "policy_revision", label: "A policy revision is saved", met: current.revision > 0, required: true,
  };
  const objectiveOrRecovery: GovernanceOnboardingCheck = {
    key: "objective_or_recovery", label: "At least one objective or bounded recovery is configured",
    met: current.policy.recovery ? true : objectives === null ? null : objectives.length > 0, required: true,
  };
  const catalog: GovernanceOnboardingCheck = {
    key: "catalog", label: "Model and skill catalog set (needed before experiments, model or skill changes and governed hires)",
    met: Boolean(current.policy.experiments), required: false,
  };
  const checksFor: Record<Mode, GovernanceOnboardingCheck[]> = {
    disabled: [],
    observe: [owner],
    approval: [owner, revision],
    policy_autonomy: [owner, revision, objectiveOrRecovery, catalog],
  };
  return GOVERNANCE_ONBOARDING_ORDER.map((mode, position) => {
    const checks = checksFor[mode];
    return {
      mode, ...STEP_TEXT[mode],
      state: position < index ? "done" : position === index ? "current" : position === index + 1 ? "next" : "later",
      checks,
      ready: checks.every(check => !check.required || check.met === true),
    };
  });
}

/** The policy the next step would save: only the mode changes; nothing else is switched on. */
export function governanceOnboardingDraft(policy: GovernancePolicy, mode: Mode): GovernancePolicy {
  return { ...policy, mode };
}

/**
 * Guided onboarding: shows each mode, what it enables and the prerequisites from real data. The button only
 * fills the policy editor with the next mode; the owner still saves it there, after confirming its effects.
 */
export function GovernanceOnboarding({ companyId, current, onPrepare }: {
  companyId: string; current: GovernancePolicyRevision; onPrepare: (policy: GovernancePolicy) => void;
}) {
  const objectives = useQuery({
    queryKey: ["governance", companyId, "objectives"], queryFn: () => governanceApi.objectives(companyId),
  });
  const steps = governanceOnboardingSteps(current, objectives.data ?? null);
  const next = steps.find(step => step.state === "next");
  return (
    <section className="flex flex-col gap-2 rounded-md border border-border p-3" aria-label="Governance onboarding">
      <h3 className="text-sm font-semibold">Onboarding</h3>
      <ol className="flex flex-wrap items-center gap-1 text-xs" aria-label="Governance steps">
        {steps.map((step, position) => (
          <li key={step.mode} className="flex items-center gap-1" aria-current={step.state === "current" ? "step" : undefined}>
            {position > 0 && <span aria-hidden="true" className="text-muted-foreground">→</span>}
            <span className={step.state === "current" ? "rounded bg-primary px-1.5 py-0.5 font-medium text-primary-foreground"
              : step.state === "done" ? "px-1.5 py-0.5 text-foreground" : "px-1.5 py-0.5 text-muted-foreground"}>
              {step.label}{step.state === "done" ? " (done)" : step.state === "current" ? " (current)" : ""}
            </span>
          </li>
        ))}
      </ol>
      <ul className="flex flex-col gap-2 text-sm">
        {steps.map(step => (
          <li key={step.mode} data-step={step.mode} className="flex flex-col gap-0.5">
            <span className="font-medium">{step.label}</span>
            <span className="text-muted-foreground">{step.enables}</span>
            {step.checks.length > 0 && (step.state === "next" || step.state === "later") && (
              <ul className="ml-3 flex flex-col text-xs">
                {step.checks.map(check => (
                  <li key={check.key} data-check={check.key} data-met={String(check.met)}>
                    {check.met === true ? "Done: " : check.met === null
                      // Only the objectives-backed check can be unknown (no cached data); a failed load is shown, never "Checking" forever.
                      ? (objectives.error ? "Could not load objectives: " : "Checking: ")
                      : check.required ? "Needed: " : "Optional: "}
                    {check.label}
                  </li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
      {next ? (
        <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={!next.ready}
            onClick={() => onPrepare(governanceOnboardingDraft(current.policy, next.mode))}>
            Prepare {next.label} in the policy editor
          </Button>
          <span className="text-xs text-muted-foreground">
            {next.ready ? "Fills the editor only. Save it there to change the mode." : "Complete the needed items first."}
          </span>
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">All onboarding steps are done.</p>
      )}
    </section>
  );
}
