import { useState, type ReactNode } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { ChevronRight, Plus, X } from "lucide-react";
import {
  AGENT_ROLE_LABELS, AGENT_ROLES, GOVERNANCE_AUTO_APPLY_KINDS, GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT, GOVERNANCE_MAX_AUTO_APPLY_DAILY_LIMIT, GOVERNANCE_HIRE_ADAPTER_TYPES, GOVERNANCE_HIRE_ROLES,
  GOVERNANCE_AGENT_DAILY_PROPOSAL_LIMIT, GOVERNANCE_DEFAULT_REQUEST_EXPIRY_HOURS, GOVERNANCE_HIRE_RUNNER_PROFILES,
  GOVERNANCE_MAX_AGENT_DAILY_PROPOSAL_LIMIT, GOVERNANCE_MAX_REQUEST_EXPIRY_HOURS, GOVERNANCE_RECOVERY_FAILURE_CLASSES, GOVERNANCE_RECOVERY_MAX_AGE_HOURS, GOVERNANCE_RECOVERY_MAX_ATTEMPTS,
  GOVERNANCE_RECOVERY_MAX_BACKOFF_CEILING_SECONDS, GOVERNANCE_RECOVERY_MAX_JITTER_SECONDS, GOVERNANCE_MAX_EXPERIMENTS_CONCURRENT,
  GOVERNANCE_REQUEST_ACTIONS, GOVERNANCE_OWNER_DECISION_KINDS, GOVERNANCE_MAX_OWNER_DECISION_WAIT_MINUTES, governanceHireRunnerProfile,
  type GovernanceOwnerDecisionKind, type Agent, type GovernanceRequest,
} from "@paperclipai/shared";
import { adaptersApi } from "@/api/adapters";
import { agentsApi } from "@/api/agents";
import { companySkillsApi } from "@/api/companySkills";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { NativeSelect } from "@/components/ui/select";
import { GovernancePicker } from "./GovernancePicker";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

/**
 * Form view of the governance policy. It edits the same JSON draft as the advanced JSON editor: every change here
 * rewrites the draft, and nothing is saved until the owner previews and saves it. Validation stays on the server's
 * preview, so the form only offers values inside the schema bounds and leaves the final word to the preview.
 *
 * Each section says in plain words what it does; rarely needed fields sit under "More options".
 */

type Draft = Record<string, unknown>;

function asObject(value: unknown): Draft | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Draft : undefined;
}

function asStrings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Sets or removes one key, keeping the order of the other keys. */
function withKey(target: Draft, key: string, value: unknown): Draft {
  const next = { ...target };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return next;
}

const AUTO_APPLY_LABELS: Record<(typeof GOVERNANCE_AUTO_APPLY_KINDS)[number], { label: string; hint: string }> = {
  routine_pause: { label: "Pause a routine", hint: "An agent may pause a routine it runs." },
  routine_resume: { label: "Resume a routine", hint: "An agent may switch a paused routine of its own back on." },
  routine_set_schedule: { label: "Change a routine's schedule", hint: "Within the shortest gap between runs you allow." },
  issue_transfer: { label: "Hand a task to another agent", hint: "Only tasks with no run in progress. Not undone automatically." },
  agent_soft_retire: { label: "Retire an agent", hint: "Stops new work for it; nothing is deleted. Protected agents and jobs that must stay covered are never touched." },
  agent_reinstate: { label: "Bring a retired agent back", hint: "Reopens its work and resumes its routines." },
  experiment_start: { label: "Start an experiment", hint: "Try another allowed model or skill set on an agent and measure the result." },
  experiment_rollback: { label: "Roll back an experiment", hint: "A failing experiment returns to the agent's previous setup." },
  experiment_keep: { label: "Keep an experiment's result", hint: "Only when the measured result recommends keeping it." },
  lesson_promote: { label: "Publish a lesson", hint: "A verified lesson becomes shared guidance for all agents." },
  agent_set_model: { label: "Change an agent's model", hint: "Only to a model in your allowed list for that agent's runtime." },
  agent_set_skills: { label: "Change an agent's skills", hint: "Only skills your allowed list permits." },
  worker_hire: { label: "Hire a new agent", hint: "Within your hiring limits and budget. The new agent normally starts at once: no approval card here, and Paperclip's own hire card is approved for you." },
};

const FAILURE_CLASS_LABELS: Record<(typeof GOVERNANCE_RECOVERY_FAILURE_CLASSES)[number], string> = {
  quota_exhausted: "Usage limit used up",
  rate_limit: "Too many requests (rate limit)",
};

const RUNNER = "paperclip_runner";

function roleLabel(role: string) {
  return (AGENT_ROLE_LABELS as Record<string, string>)[role] ?? role;
}

// ─── Small form parts ───────────────────────────────────────────────────────

function Section({ title, description, enabled, onEnabledChange, toggleLabel, switchLabel, note, explain, children }: {
  title: string; description: string; enabled?: boolean; onEnabledChange?: (next: boolean) => void;
  /** Words next to the switch, when "on" needs saying (for example "Use my own limits"). */
  toggleLabel?: string; /** Accessible name of the switch when it should read as a sentence instead of "<title>: on". */ switchLabel?: string; note?: ReactNode;
  /** Plain-language "how it works" lines, folded away by default. */
  explain?: ReactNode[]; children?: ReactNode;
}) {
  const open = enabled === undefined || enabled;
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border p-4" aria-label={title}>
      <div className="flex items-start justify-between gap-4">
        <div className="flex min-w-0 flex-col gap-1">
          <h4 className="text-sm font-semibold">{title}</h4>
          <p className="text-sm text-muted-foreground">{description}</p>
        </div>
        {onEnabledChange && (
          <label className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
            {toggleLabel}
            <ToggleSwitch aria-label={switchLabel ?? `${title}: ${enabled ? "on" : "off"}`} checked={!!enabled} onCheckedChange={onEnabledChange} />
          </label>
        )}
      </div>
      {explain && explain.length > 0 && (
        <Fold label="How this works">
          <ul className="flex list-disc flex-col gap-1 pl-4 text-xs text-muted-foreground">
            {explain.map((line, index) => <li key={index}>{line}</li>)}
          </ul>
        </Fold>
      )}
      {note && <p className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">{note}</p>}
      {open && children}
    </section>
  );
}

/** A folded block: "How this works" text or rarely needed fields. */
function Fold({ label, children, className }: { label: string; children: ReactNode; className?: string }) {
  return (
    <details className={cn("group", className)}>
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1 rounded-sm text-xs font-medium text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
        <ChevronRight className="h-3.5 w-3.5 transition-transform group-open:rotate-90" />
        {label}
      </summary>
      <div className="mt-2 flex flex-col gap-3 border-l-2 border-border pl-3">{children}</div>
    </details>
  );
}

/**
 * A labelled field. Single inputs sit inside a <label>; pickers and chip groups (`group`) use a plain container,
 * because a click on a label activates its first button, which would remove a chip.
 */
function Field({ label, hint, children, className, group = false }: {
  label: string; hint?: ReactNode; children: ReactNode; className?: string; group?: boolean;
}) {
  const Tag = group ? "div" : "label";
  return (
    <Tag className={cn("flex min-w-0 flex-col gap-1 text-sm", className)}>
      <span className="font-medium">{label}</span>
      {children}
      {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </Tag>
  );
}

const inputClass = "h-8 w-full rounded-md border border-border bg-transparent px-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

/** A whole-number input; empty means "not set" (the default applies). */
function NumberInput({ value, onChange, min, max, placeholder, scale = 1 }: {
  value: number | undefined; onChange: (next: number | undefined) => void; min: number; max: number; placeholder?: string;
  /** Shown value = stored value / scale (for example cents shown as dollars). */
  scale?: number;
}) {
  const shown = value === undefined ? "" : String(value / scale);
  return (
    <input type="number" inputMode="numeric" className={inputClass} min={min / scale} max={max / scale} step={1}
      placeholder={placeholder} value={shown}
      onChange={event => {
        const raw = event.target.value.trim();
        if (raw === "") return onChange(undefined);
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) onChange(Math.round(parsed * scale));
      }} />
  );
}

/** A set of on/off chips over a fixed list. */
function ChipGroup<T extends string>({ options, selected, onChange, labels, minSelected = 0, ariaLabel }: {
  options: readonly T[]; selected: readonly string[]; onChange: (next: T[]) => void; labels?: (value: T) => string;
  minSelected?: number; ariaLabel: string;
}) {
  return (
    <div className="flex flex-wrap gap-1.5" role="group" aria-label={ariaLabel}>
      {options.map(option => {
        const on = selected.includes(option);
        const locked = on && selected.length <= minSelected;
        return (
          <button key={option} type="button" aria-pressed={on} disabled={locked}
            title={locked ? "At least one must stay selected" : undefined}
            className={cn(
              "rounded-full border px-2.5 py-1 text-xs transition-colors disabled:cursor-not-allowed",
              on ? "border-primary bg-primary text-primary-foreground" : "border-border text-muted-foreground hover:bg-accent/50",
            )}
            onClick={() => onChange(on ? options.filter(item => item !== option && selected.includes(item))
              : options.filter(item => item === option || selected.includes(item)))}>
            {labels ? labels(option) : option}
          </button>
        );
      })}
    </div>
  );
}

// ─── Runtimes (adapter, or Runner provider) ─────────────────────────────────

/**
 * One way an agent runs: a native adapter, or a provider inside the Paperclip Runner adapter. The catalog stores only
 * the adapter type and the model, so a Runner runtime is a view over "paperclip_runner" entries: it picks the right
 * model list and tells the owner which agents the models are for.
 */
interface Runtime {
  key: string; adapterType: string; provider?: string; acpxAgent?: string; label: string;
  /** Working agents that use it. */
  agents: number;
  /** Governed hiring can create a worker on it (a Runner runtime also needs a working agent that uses it). */
  hireable: boolean;
}

function runnerKey(provider: string, acpxAgent?: string | null) {
  return `${RUNNER}:${provider}:${acpxAgent ?? ""}`;
}

function runnerRuntime(provider: string, acpxAgent: string | undefined, agents: number): Runtime {
  const profile = governanceHireRunnerProfile(provider, acpxAgent);
  const harness = profile?.acpxAgent ?? acpxAgent;
  return {
    key: runnerKey(provider, harness), adapterType: RUNNER, provider, ...(harness ? { acpxAgent: harness } : {}),
    label: `Runner · ${profile?.label ?? [provider, acpxAgent].filter(Boolean).join(" / ")}`, agents, hireable: !!profile && agents > 0,
  };
}

/**
 * Runtimes to offer, most relevant first: what the company's agents use now, then the other Runner providers
 * governance supports, then every other adapter Paperclip has enabled (its own adapter list, never a fixed one).
 */
function buildRuntimes(liveAgents: Agent[], adapters: { type: string; label: string; disabled: boolean }[]): Runtime[] {
  const adapterLabel = (type: string) => adapters.find(adapter => adapter.type === type)?.label ?? type;
  const byKey = new Map<string, Runtime>();
  for (const agent of liveAgents) {
    const type = agent.adapterType as string;
    const provider = type === RUNNER ? asObject(agent.adapterConfig)?.provider : undefined;
    const acpxAgent = asObject(agent.adapterConfig)?.acpxAgent;
    const runtime = type === RUNNER && typeof provider === "string"
      ? runnerRuntime(provider, typeof acpxAgent === "string" ? acpxAgent : undefined, 1)
      : { key: type, adapterType: type, label: adapterLabel(type), agents: 1,
          hireable: type !== RUNNER && (GOVERNANCE_HIRE_ADAPTER_TYPES as readonly string[]).includes(type) };
    const known = byKey.get(runtime.key);
    if (known) { known.agents += 1; known.hireable = runtime.hireable; } else byKey.set(runtime.key, runtime);
  }
  const runnerAvailable = [...byKey.values()].some(runtime => runtime.adapterType === RUNNER)
    || adapters.some(adapter => adapter.type === RUNNER && !adapter.disabled);
  if (runnerAvailable) {
    for (const profile of GOVERNANCE_HIRE_RUNNER_PROFILES) {
      const key = runnerKey(profile.provider, profile.acpxAgent);
      if (!byKey.has(key)) byKey.set(key, runnerRuntime(profile.provider, profile.acpxAgent ?? undefined, 0));
    }
  }
  for (const adapter of adapters) {
    if (adapter.disabled || adapter.type === RUNNER || adapter.type === "process" || adapter.type === "http" || byKey.has(adapter.type)) continue;
    byKey.set(adapter.type, { key: adapter.type, adapterType: adapter.type, label: adapter.label, agents: 0,
      hireable: (GOVERNANCE_HIRE_ADAPTER_TYPES as readonly string[]).includes(adapter.type) });
  }
  return [...byKey.values()].sort((a, b) => Number(b.agents > 0) - Number(a.agents > 0));
}

/** Adapter types a hire may use: those of the allowed models that governed hiring supports. Kept in step by the form. */
function hireAdapterTypes(draft: Draft) {
  const models = asObject(draft.experiments)?.allowedModels;
  return GOVERNANCE_HIRE_ADAPTER_TYPES.filter(type => Array.isArray(models) && models.some(entry => asObject(entry)?.adapterType === type));
}

/** Hires follow the allowed models: the adapter list of the hiring caps is derived, never picked by hand. */
function syncHireAdapters(previous: Draft, next: Draft): Draft {
  const hire = asObject(next.hire);
  if (!hire || (next.hire === previous.hire && next.experiments === previous.experiments)) return next;
  const types = hireAdapterTypes(next);
  if (JSON.stringify(types) === JSON.stringify(asStrings(hire.allowedAdapterTypes))) return next;
  return withKey(next, "hire", withKey(hire, "allowedAdapterTypes", types));
}

// ─── Sections ───────────────────────────────────────────────────────────────

interface SectionProps {
  draft: Draft;
  onChange: (next: Draft) => void;
  agentOptions: { value: string; label: string }[];
  roleOptions: { value: string; label: string }[];
}

function AutomaticActionsSection({ draft, onChange }: SectionProps) {
  const autoApply = asObject(draft.autoApply);
  const kinds = asStrings(autoApply?.kinds);
  const autonomy = draft.mode === "policy_autonomy";
  const all = GOVERNANCE_AUTO_APPLY_KINDS.every(kind => kinds.includes(kind));
  const limit = asNumber(autoApply?.dailyLimit);
  function write(nextKinds: string[], dailyLimit: number | undefined) {
    const { dailyLimit: _previous, ...rest } = autoApply ?? {};
    onChange(withKey(draft, "autoApply", nextKinds.length
      ? { ...rest, kinds: nextKinds, ...(dailyLimit === undefined ? {} : { dailyLimit }) }
      : undefined));
  }
  const update = (nextKinds: string[]) => write(nextKinds, limit);
  const rules = (asObject(draft.requestKinds) ?? {}) as Record<string, { allowed?: boolean }>;
  const switchedOff = kinds.filter(kind => rules[kind]?.allowed === false);
  const hire = asObject(draft.hire);
  const allSkills = asObject(draft.experiments)?.allowAllSkills === true;
  const warnings = [
    kinds.length > 1 && (limit ?? GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT) < 10
      ? `Only ${limit ?? GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT} actions a day run on their own for the whole company; every further one waits for you until the next day. `
        + "Raise \"At most per day\" below if you want to step out."
      : null,
    switchedOff.length > 0
      ? `Ticked here but switched off under \"What agents may propose\", so no agent can use it: ${switchedOff.map(kind => AUTO_APPLY_LABELS[kind as keyof typeof AUTO_APPLY_LABELS]?.label ?? kind).join(", ")}.`
      : null,
    kinds.includes("worker_hire") && hire && asNumber(hire.maxActiveGovernedWorkers) === 0
      ? "Hiring is ticked here, but the number of agents that may be hired is 0, so no agent can be hired."
      : null,
    kinds.includes("worker_hire") && hire && (asNumber(hire.maxHiresPerDay) ?? 1) <= 1
      ? "Hiring is automatic, but at most 1 agent a day can be hired. Raise the daily hire limit under \"Hiring new agents\" if you want more."
      : null,
    !kinds.includes("agent_set_skills") && allSkills && kinds.some(kind => kind === "worker_hire" || kind === "experiment_start")
      ? "Every company skill is allowed and hires or experiments are automatic: a new hire or an experiment can get any skill of the library without you seeing it."
      : null,
    kinds.includes("agent_set_skills") && asObject(draft.experiments)?.allowAllSkills === true
      ? "Skill changes are automatic and every company skill is allowed: an agent can add a skill to the library and give it to itself or its reports without you seeing it."
      : null,
    kinds.includes("worker_hire") && !asObject(draft.hire)
      ? "Hiring is ticked here but switched off under \"Hiring new agents\", so no agent can be hired yet."
      : null,
    kinds.some(kind => ["agent_set_model", "agent_set_skills", "experiment_start", "worker_hire"].includes(kind)) && !asObject(draft.experiments)
      ? "Model, skill, experiment and hire changes need \"Allowed models and skills\" switched on; until then they are refused."
      : null,
  ].filter((warning): warning is string => warning !== null);
  return (
    <Section title="Done without asking you" enabled={autonomy || !!autoApply}
      description="Tick what your agents may do on their own. A ticked action is applied at once in your name, with no approval card. Everything not ticked still waits for you."
      explain={[
        "Nothing is ticked by default. Tick everything and your agents run the company inside the limits you set on this page; untick everything and you approve each change yourself.",
        "Your limits always hold: the allowed models and skills, the hiring limits and budget, the protected agents and the daily limit below. The emergency stop pauses all of it at once.",
        "Every automatic action is recorded in the governance history with the policy revision that allowed it.",
      ]}
      note={autonomy ? undefined : "Works only in Policy autonomy mode. In the current mode every change waits for your approval."}>
      {!autonomy && autoApply && (
        <p className="text-xs text-muted-foreground">
          This list is not accepted in the current mode, so the policy cannot be saved with it.{" "}
          <button type="button" className="underline" onClick={() => onChange(withKey(draft, "autoApply", undefined))}>Remove the list</button>
        </p>
      )}
      <label className="flex items-center gap-2.5 border-b border-border pb-2 text-sm font-medium">
        <input type="checkbox" aria-label="Tick every action" checked={all} disabled={!autonomy}
          onChange={event => update(event.target.checked ? [...GOVERNANCE_AUTO_APPLY_KINDS] : [])} />
        Everything ({kinds.length} of {GOVERNANCE_AUTO_APPLY_KINDS.length} ticked)
      </label>
      <div className="grid gap-2 sm:grid-cols-2">
        {GOVERNANCE_AUTO_APPLY_KINDS.map(kind => (
          <label key={kind} className="flex items-start gap-2.5 text-sm">
            <input type="checkbox" className="mt-0.5" aria-label={AUTO_APPLY_LABELS[kind].label} checked={kinds.includes(kind)} disabled={!autonomy}
              onChange={event => update(event.target.checked
                ? GOVERNANCE_AUTO_APPLY_KINDS.filter(item => item === kind || kinds.includes(item))
                : kinds.filter(item => item !== kind))} />
            <span className="flex flex-col">
              <span className="font-medium">{AUTO_APPLY_LABELS[kind].label}</span>
              <span className="text-xs text-muted-foreground">{AUTO_APPLY_LABELS[kind].hint}</span>
            </span>
          </label>
        ))}
      </div>
      {warnings.map(warning => (
        <p key={warning} className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs">{warning}</p>
      ))}
      {kinds.length > 0 && (
        <Field label="At most per day"
          hint={`Automatic actions per 24 hours for the whole company (1–${GOVERNANCE_MAX_AUTO_APPLY_DAILY_LIMIT}). Empty: 3. Past the limit, proposals wait for you.`}
          className="max-w-72">
          <NumberInput value={limit} min={1} max={GOVERNANCE_MAX_AUTO_APPLY_DAILY_LIMIT} placeholder="3"
            onChange={value => write(kinds, value)} />
        </Field>
      )}
    </Section>
  );
}

function ProposalsSection({ draft, onChange, roleOptions, requestLabels }: SectionProps & {
  requestLabels: Record<GovernanceRequest["action"], string>;
}) {
  const raw = draft.requestKinds;
  const wellFormed = raw === undefined || !!asObject(raw);
  const rules = (asObject(raw) ?? {}) as Record<string, { allowed?: boolean; requesterRoles?: string[] }>;
  function setRule(kind: string, allowed: boolean, roles: string[]) {
    const next = { ...rules };
    if (allowed && roles.length === 0) delete next[kind];
    else next[kind] = { ...(allowed ? {} : { allowed: false }), ...(roles.length ? { requesterRoles: roles } : {}) };
    onChange(withKey(draft, "requestKinds", Object.keys(next).length ? next : undefined));
  }
  const limits = (asObject(draft.proposals) ?? {}) as Record<string, unknown>;
  function setLimit(key: "dailyLimitPerAgent" | "expiryHours", value: number | undefined) {
    const { [key]: _previous, ...rest } = limits;
    const next = value === undefined ? rest : { ...rest, [key]: value };
    onChange(withKey(draft, "proposals", Object.keys(next).length ? next : undefined));
  }
  return (
    <Section title="What agents may propose"
      description="Every kind of change an agent can ask for. Switch one off and no agent may propose it. Paperclip's own safety checks (for example rolling back a failed experiment) are not affected."
      explain={[
        "A proposal changes nothing by itself: it becomes an approval card for you, unless it is listed under \"Done without asking you\".",
        "\"Only these roles\" is optional. Leave it empty and any agent may propose that kind. Fill it and only agents carrying one of those role labels may.",
      ]}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Proposals per agent per day"
          hint={`1–${GOVERNANCE_MAX_AGENT_DAILY_PROPOSAL_LIMIT}. Empty: ${GOVERNANCE_AGENT_DAILY_PROPOSAL_LIMIT}. Past it, that agent's next proposal is refused until 24 hours have passed.`}>
          <NumberInput value={asNumber(limits.dailyLimitPerAgent)} min={1} max={GOVERNANCE_MAX_AGENT_DAILY_PROPOSAL_LIMIT}
            placeholder={String(GOVERNANCE_AGENT_DAILY_PROPOSAL_LIMIT)} onChange={value => setLimit("dailyLimitPerAgent", value)} />
        </Field>
        <Field label="A waiting proposal expires after (hours)"
          hint={`1–${GOVERNANCE_MAX_REQUEST_EXPIRY_HOURS}. Empty: ${GOVERNANCE_DEFAULT_REQUEST_EXPIRY_HOURS}. Only matters for proposals that wait for you; ones done without asking apply at once.`}>
          <NumberInput value={asNumber(limits.expiryHours)} min={1} max={GOVERNANCE_MAX_REQUEST_EXPIRY_HOURS}
            placeholder={String(GOVERNANCE_DEFAULT_REQUEST_EXPIRY_HOURS)} onChange={value => setLimit("expiryHours", value)} />
        </Field>
      </div>
      {!wellFormed ? (
        <p className="text-xs text-muted-foreground">requestKinds in the JSON is not an object; fix it in the JSON editor.</p>
      ) : (
        <div className="flex flex-col divide-y divide-border">
          <div className="hidden grid-cols-[minmax(0,14rem)_auto_minmax(0,1fr)] gap-4 pb-1.5 text-xs text-muted-foreground sm:grid">
            <span>Kind of change</span><span className="w-9 text-center">Allowed</span><span>Only these roles (optional)</span>
          </div>
          {GOVERNANCE_REQUEST_ACTIONS.map(kind => {
            const rule = rules[kind] ?? {};
            const allowed = rule.allowed !== false;
            const roles = rule.requesterRoles ?? [];
            return (
              <div key={kind} className="grid grid-cols-1 items-start gap-2 py-2.5 sm:grid-cols-[minmax(0,14rem)_auto_minmax(0,1fr)] sm:items-center sm:gap-4">
                <span className={cn("text-sm", !allowed && "text-muted-foreground line-through")}>{requestLabels[kind]}</span>
                <ToggleSwitch aria-label={`Allow ${kind}`} checked={allowed} onCheckedChange={next => setRule(kind, next, roles)} />
                {allowed ? (
                  <GovernancePicker ariaLabel={`Requester roles for ${kind}`} title={`Who may propose: ${requestLabels[kind]}`}
                    description="Tick the role labels that may propose this. Leave all empty to let any agent propose it."
                    selected={roles} options={roleOptions} emptyLabel="Any agent" chooseLabel="Limit to roles…"
                    onChange={next => setRule(kind, allowed, next)} />
                ) : <span className="text-xs text-muted-foreground">No agent may propose this</span>}
              </div>
            );
          })}
        </div>
      )}
    </Section>
  );
}

function RecoverySection({ draft, onChange, agentOptions }: SectionProps) {
  const recovery = asObject(draft.recovery);
  const autonomy = draft.mode === "policy_autonomy";
  const set = (key: string, value: unknown) => recovery && onChange(withKey(draft, "recovery", withKey(recovery, key, value)));
  const classes = recovery?.allowedFailureClasses === undefined
    ? [...GOVERNANCE_RECOVERY_FAILURE_CLASSES] : asStrings(recovery.allowedFailureClasses);
  return (
    <Section title="Retry after a provider limit" enabled={!!recovery} toggleLabel="Use my own limits"
      description="When an AI provider stops a task because its usage limit ran out, Paperclip waits until the limit resets and then retries the task once."
      explain={[
        "It never retries in a loop. It reads the reset time the provider reports, waits until then, and asks for one retry.",
        "If the provider reports no reset time: a rate limit is retried after one hour; a used-up allowance waits for a person.",
        `One task is retried at most ${GOVERNANCE_RECOVERY_MAX_ATTEMPTS} times in a row without a successful run. A reset more than 8 days away is never waited for.`,
        "This built-in behaviour runs even with the switch off. The switch only adds your own, tighter limits on top, and they apply in Policy autonomy mode.",
      ]}
      note={recovery && !autonomy ? "Your limits below are saved, but they are only used in Policy autonomy mode. Until then the built-in behaviour applies." : undefined}
      onEnabledChange={on => onChange(withKey(draft, "recovery", on ? { graceSeconds: 120, dailyLimit: 5, minSpacingSeconds: 30 } : undefined))}>
      {recovery && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Extra wait after the reset (seconds)" hint="0–900. A safety margin before the retry. Example: 120 retries two minutes after the reset.">
              <NumberInput value={asNumber(recovery.graceSeconds)} min={0} max={900} onChange={value => set("graceSeconds", value ?? 0)} />
            </Field>
            <Field label="Automatic retries per day" hint="1–50, for the whole company per day (UTC). Past it, tasks wait for a person.">
              <NumberInput value={asNumber(recovery.dailyLimit)} min={1} max={50} onChange={value => set("dailyLimit", value ?? 1)} />
            </Field>
          </div>
          <Fold label="More options">
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="Retries in a row per task" hint={`1–${GOVERNANCE_RECOVERY_MAX_ATTEMPTS}. Empty: ${GOVERNANCE_RECOVERY_MAX_ATTEMPTS}.`}>
                <NumberInput value={asNumber(recovery.maxAttemptsPerIncident)} min={1} max={GOVERNANCE_RECOVERY_MAX_ATTEMPTS}
                  placeholder={String(GOVERNANCE_RECOVERY_MAX_ATTEMPTS)} onChange={value => set("maxAttemptsPerIncident", value)} />
              </Field>
              <Field label="Give up after (hours)" hint={`1–${GOVERNANCE_RECOVERY_MAX_AGE_HOURS}. No retry for a failure older than this. Empty: built-in.`}>
                <NumberInput value={asNumber(recovery.maxRecoveryAgeHours)} min={1} max={GOVERNANCE_RECOVERY_MAX_AGE_HOURS}
                  onChange={value => set("maxRecoveryAgeHours", value)} />
              </Field>
              <Field label="Gap between two retries (seconds)" hint="0–300. Keeps several waiting tasks from restarting at the same moment. Empty: no gap.">
                <NumberInput value={asNumber(recovery.minSpacingSeconds)} min={0} max={300} onChange={value => set("minSpacingSeconds", value)} />
              </Field>
              <Field label="Longer wait on each retry, up to (seconds)"
                hint={`0–${GOVERNANCE_RECOVERY_MAX_BACKOFF_CEILING_SECONDS}. Doubles the extra wait on every retry of the same task, up to this. Empty: same wait every time.`}>
                <NumberInput value={asNumber(recovery.backoffCeilingSeconds)} min={0} max={GOVERNANCE_RECOVERY_MAX_BACKOFF_CEILING_SECONDS}
                  onChange={value => set("backoffCeilingSeconds", value)} />
              </Field>
              <Field label="Random extra wait, up to (seconds)" hint={`0–${GOVERNANCE_RECOVERY_MAX_JITTER_SECONDS}. Spreads retries apart. Empty: none.`}>
                <NumberInput value={asNumber(recovery.jitterSeconds)} min={0} max={GOVERNANCE_RECOVERY_MAX_JITTER_SECONDS}
                  onChange={value => set("jitterSeconds", value)} />
              </Field>
              <Field group label="Retry after these limits" hint="At least one. Other failures are never retried automatically.">
                <ChipGroup ariaLabel="Failure classes" options={GOVERNANCE_RECOVERY_FAILURE_CLASSES} selected={classes} minSelected={1}
                  labels={value => FAILURE_CLASS_LABELS[value]}
                  onChange={next => set("allowedFailureClasses", next.length === GOVERNANCE_RECOVERY_FAILURE_CLASSES.length ? undefined : next)} />
              </Field>
              <Field group label="Never retry these agents automatically" className="sm:col-span-2" hint="You can still press Retry on their tasks yourself.">
                <GovernancePicker ariaLabel="Excluded agents" title="Never retry these agents automatically"
                  selected={asStrings(recovery.excludedAgentIds)} options={agentOptions} emptyLabel="No agent is excluded" chooseLabel="Choose agents…"
                  onChange={next => set("excludedAgentIds", next.length ? next : undefined)} />
              </Field>
            </div>
          </Fold>
        </>
      )}
    </Section>
  );
}

function ProtectionsSection({ draft, onChange, agentOptions, roleOptions }: SectionProps) {
  const coverage = Array.isArray(draft.requiredCoverage) ? draft.requiredCoverage.map(entry => asObject(entry) ?? {}) : [];
  const routines = asObject(draft.routines);
  function setCoverage(next: Draft[]) {
    onChange(withKey(draft, "requiredCoverage", next.length ? next : undefined));
  }
  function setEntry(index: number, key: string, value: unknown) {
    setCoverage(coverage.map((entry, position) => position === index ? withKey(entry, key, value) : entry));
  }
  return (
    <Section title="Protections" description="Limits that hold whatever agents propose. All of them are optional."
      explain={[
        "Agents may propose to retire another agent. These rules refuse a retirement you would not want.",
        "A job is any name you choose (for example \"Planning\" or \"Code review\"), with the agents that can do it. A retirement is refused when it would leave a job with no working agent.",
      ]}>
      <Field group label="Agents that can never be retired" hint="A proposal to retire one of them is refused.">
        <GovernancePicker ariaLabel="Protected agents" title="Agents that can never be retired"
          selected={asStrings(draft.protectedAgentIds)} options={agentOptions} emptyLabel="No agent is protected" chooseLabel="Choose agents…"
          onChange={next => onChange(withKey(draft, "protectedAgentIds", next.length ? next : undefined))} />
      </Field>
      <div className="flex flex-col gap-2">
        <div className="flex flex-col gap-0.5">
          <span className="text-sm font-medium">Jobs that must always have an agent</span>
          <span className="text-xs text-muted-foreground">Name the job and pick the agents that can do it. One of them must always stay working.</span>
        </div>
        {coverage.map((entry, index) => (
          <div key={index} className="flex flex-col gap-2 rounded-md border border-border p-3">
            <div className="grid gap-2 sm:grid-cols-[12rem_minmax(0,1fr)_auto] sm:items-start">
              <Field label="Job">
                <input className={inputClass} value={typeof entry.label === "string" ? entry.label : ""} placeholder="Planning" maxLength={60}
                  onChange={event => setEntry(index, "label", event.target.value)} />
              </Field>
              <Field group label="Agents that can do it">
                <GovernancePicker ariaLabel={`Agents covering ${String(entry.label ?? "")}`}
                  title={`Agents that can do ${typeof entry.label === "string" && entry.label ? `"${entry.label}"` : "this job"}`}
                  selected={asStrings(entry.agentIds)} options={agentOptions} emptyLabel="No agent chosen" chooseLabel="Choose agents…"
                  onChange={next => setEntry(index, "agentIds", next.length ? next : undefined)} />
              </Field>
              <Button type="button" size="sm" variant="ghost" className="sm:mt-6" aria-label="Remove this job"
                onClick={() => setCoverage(coverage.filter((_, position) => position !== index))}>
                <X className="h-4 w-4" />
              </Button>
            </div>
            <Fold label={asStrings(entry.roles).length ? `Also by role label (${asStrings(entry.roles).length})` : "Also by role label"}>
              <Field group label="Role labels" hint="Optional. Every agent that carries one of these role labels also counts for this job, including agents added later.">
                <GovernancePicker ariaLabel={`Roles covering ${String(entry.label ?? "")}`} title="Role labels that count for this job"
                  selected={asStrings(entry.roles)} options={roleOptions} emptyLabel="No role label" chooseLabel="Choose roles…"
                  onChange={next => setEntry(index, "roles", next.length ? next : undefined)} />
              </Field>
            </Fold>
          </div>
        ))}
        <Button type="button" size="sm" variant="outline" className="w-fit"
          onClick={() => setCoverage([...coverage, { label: "" }])}>
          <Plus className="h-3.5 w-3.5" /> Add a job
        </Button>
      </div>
      <Fold label="More options">
        <Field label="Shortest routine schedule (minutes)" className="max-w-80"
          hint="5–1440. An agent may not propose running a routine more often than this. Empty: 15.">
          <NumberInput value={asNumber(routines?.minScheduleIntervalMinutes)} min={5} max={1440} placeholder="15"
            onChange={value => onChange(withKey(draft, "routines", value === undefined ? undefined : { minScheduleIntervalMinutes: value }))} />
        </Field>
      </Fold>
    </Section>
  );
}

const OTHER_RUNNER_KEY = `${RUNNER}:?`;

function ModelsSection({ draft, onChange, companyId, runtimes }: SectionProps & { companyId: string; runtimes: Runtime[] }) {
  const experiments = asObject(draft.experiments);
  const [opened, setOpened] = useState<string[]>([]);
  const entries = Array.isArray(experiments?.allowedModels) ? experiments.allowedModels.map(entry => asObject(entry) ?? {}) : [];
  const skills = useQuery({
    queryKey: queryKeys.companySkills.list(companyId), queryFn: () => companySkillsApi.list(companyId), enabled: !!experiments,
  });
  const skillOptions = (skills.data ?? []).map(skill => ({ value: skill.key, label: skill.name, ...(skill.name !== skill.key ? { hint: skill.key } : {}) }));
  const allSkills = experiments?.allowAllSkills === true;
  const set = (key: string, value: unknown) => experiments && onChange(withKey(draft, "experiments", withKey(experiments, key, value)));

  // Runtimes with a card: used by agents, holding a stored model, or opened by hand.
  const storedTypes = new Set(entries.map(entry => entry.adapterType).filter((type): type is string => typeof type === "string"));
  const shown = runtimes.filter(runtime => runtime.agents > 0 || opened.includes(runtime.key)
    || (runtime.adapterType !== RUNNER && storedTypes.has(runtime.adapterType)));
  const lists = useQueries({
    queries: (experiments ? runtimes.filter(runtime => runtime.adapterType === RUNNER || shown.includes(runtime)) : []).map(runtime => ({
      queryKey: ["governance-builder", companyId, "adapter-models", runtime.key],
      queryFn: () => agentsApi.adapterModels(companyId, runtime.adapterType,
        runtime.provider ? { provider: runtime.provider, acpxAgent: runtime.acpxAgent } : undefined),
      staleTime: 5 * 60_000,
      select: (models: { id: string; label: string }[]) => ({ key: runtime.key, models }),
    })),
  });
  const modelsOf = (key: string) => lists.find(list => list.data?.key === key)?.data?.models ?? [];
  // A Runner entry names its provider. One saved before that (no provider) is shown under the runtime whose native
  // list offers the model, and is allowed for every Runner runtime until it is re-added here.
  const runnerRuntimes = runtimes.filter(runtime => runtime.adapterType === RUNNER);
  const runtimeKeyOf = (entry: Draft) => {
    if (entry.adapterType !== RUNNER) return String(entry.adapterType ?? "");
    if (typeof entry.provider === "string")
      return runnerRuntime(entry.provider, typeof entry.acpxAgent === "string" ? entry.acpxAgent : undefined, 0).key;
    return runnerRuntimes.find(runtime => modelsOf(runtime.key).some(item => item.id === entry.model))?.key ?? OTHER_RUNNER_KEY;
  };
  type Group = { key: string; adapterType: string; provider?: string; acpxAgent?: string };
  const selectedOf = (runtime: Group) => [...new Set(entries.filter(entry => runtimeKeyOf(entry) === runtime.key).map(entry => String(entry.model ?? "")))];
  function setModels(runtime: Group, next: string[]) {
    // Entries of this group that stay keep their stored shape; new ones name the Runner provider.
    const kept = entries.filter(entry => runtimeKeyOf(entry) !== runtime.key || next.includes(String(entry.model ?? "")));
    const added = next.filter(model => !kept.some(entry => runtimeKeyOf(entry) === runtime.key && entry.model === model))
      .map(model => ({ adapterType: runtime.adapterType, model,
        ...(runtime.provider ? { provider: runtime.provider, ...(runtime.acpxAgent ? { acpxAgent: runtime.acpxAgent } : {}) } : {}) }));
    set("allowedModels", [...kept, ...added]);
  }
  const cards: Runtime[] = [
    ...shown,
    ...runnerRuntimes.filter(runtime => !shown.includes(runtime) && selectedOf(runtime).length > 0),
  ];
  // Runner entries for a provider governance does not handle, or (no provider) offered by no Runner list.
  const placedKeys = new Set(cards.map(runtime => runtime.key));
  const strayKeys = [...new Set(entries.filter(entry => entry.adapterType === RUNNER).map(runtimeKeyOf))].filter(key => !placedKeys.has(key));
  const unplaced = entries.filter(entry => entry.adapterType === RUNNER && strayKeys.includes(runtimeKeyOf(entry))).map(entry => String(entry.model ?? ""));
  const unknownTypes = [...storedTypes].filter(type => type !== RUNNER && !runtimes.some(runtime => runtime.adapterType === type));
  const addable = runtimes.filter(runtime => !cards.includes(runtime));

  return (
    <Section title="Allowed models and skills" enabled={!!experiments}
      description="Your whitelist. When an agent proposes a model change, a skill change, an experiment or a new hire, it may only pick from here."
      explain={[
        "Listing a model or a skill here gives it to no one. It only makes it something agents are allowed to propose; each proposal still waits for you, unless you ticked that kind under \"Done without asking you\".",
        "Models are grouped by how an agent runs: for example \"Runner · Claude\" is the list for your agents that run on Claude. Add the models you are happy to see used there.",
        "An agent's model can only move within its own group. To use another provider, agents propose hiring a new worker on it.",
        "Switched off, every proposal of these kinds is refused.",
      ]}
      onEnabledChange={on => onChange(withKey(draft, "experiments", on ? { allowedModels: [], allowedSkillKeys: [], allowAllSkills: true } : undefined))}>
      {experiments && (
        <>
          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium">Models</span>
            {entries.length === 0 && (
              <span className="text-xs text-muted-foreground">No model is allowed yet, so agents cannot propose a model or a hire.</span>
            )}
            {cards.map(runtime => (
              <div key={runtime.key} className="flex flex-col gap-1.5 rounded-md border border-border p-3">
                <div className="flex flex-wrap items-baseline justify-between gap-x-3">
                  <span className="text-sm font-medium">{runtime.label}</span>
                  <span className="text-xs text-muted-foreground">
                    {runtime.agents > 0 ? `${runtime.agents} ${runtime.agents === 1 ? "agent runs" : "agents run"} on it` : "No agent runs on it yet"}
                    {runtime.hireable ? " · new hires can use it" : ""}
                  </span>
                </div>
                <GovernancePicker ariaLabel={`Allowed models for ${runtime.label}`} title={`Allowed models: ${runtime.label}`}
                  description="Tick the models agents may propose for this runtime. The list comes from Paperclip; a model added there later is not allowed until you tick it."
                  selected={selectedOf(runtime)} allowCustom emptyLabel="No model allowed" chooseLabel="Choose models…"
                  options={modelsOf(runtime.key).map(model => ({ value: model.id, label: model.label || model.id,
                    ...(model.label && model.label !== model.id ? { hint: model.id } : {}) }))}
                  onChange={next => setModels(runtime, next)} />
              </div>
            ))}
            {unplaced.length > 0 && (
              <div className="flex flex-col gap-1.5 rounded-md border border-dashed border-border p-3">
                <span className="text-sm font-medium">Runner · other models</span>
                <span className="text-xs text-muted-foreground">These fit no Runner provider above, so no agent can use them. Remove them and add the model under its provider.</span>
                <GovernancePicker ariaLabel="Other Runner models" title="Runner models that fit no provider" selected={unplaced} options={[]}
                  onChange={next => set("allowedModels", entries.filter(entry => !(entry.adapterType === RUNNER
                    && strayKeys.includes(runtimeKeyOf(entry)) && !next.includes(String(entry.model ?? "")))))} />
              </div>
            )}
            {unknownTypes.map(type => (
              <div key={type} className="flex flex-col gap-1.5 rounded-md border border-dashed border-border p-3">
                <span className="text-sm font-medium">{type}</span>
                <span className="text-xs text-muted-foreground">This adapter is not enabled in Paperclip right now.</span>
                <GovernancePicker ariaLabel={`Allowed models for ${type}`} title={`Allowed models: ${type}`}
                  selected={selectedOf({ key: type, adapterType: type })} options={[]} allowCustom
                  onChange={next => setModels({ key: type, adapterType: type }, next)} />
              </div>
            ))}
            {addable.length > 0 && (
              <select className={cn(inputClass, "max-w-80")} value="" aria-label="Add models for another runtime"
                onChange={event => event.target.value && setOpened([...opened, event.target.value])}>
                <option value="">Add models for another runtime…</option>
                {addable.map(runtime => <option key={runtime.key} value={runtime.key}>{runtime.label}</option>)}
              </select>
            )}
          </div>
          <div className="flex flex-col gap-2">
            <div className="flex items-start justify-between gap-4">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium">Skills</span>
                <span className="text-xs text-muted-foreground">Company skills agents may propose to add to an agent or give to a new hire.</span>
              </div>
              <label className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
                Allow every skill
                <ToggleSwitch aria-label={`Allow every company skill: ${allSkills ? "on" : "off"}`} checked={allSkills}
                  onCheckedChange={on => set("allowAllSkills", on ? true : undefined)} />
              </label>
            </div>
            {allSkills ? (
              <p className="rounded-md bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
                Every skill in the company library is allowed{skills.data ? ` (${skills.data.length} now)` : ""}, including skills your agents
                add later. Nothing to pick. Skills Paperclip never lets agents hand out (connector skills, skills from a restricted source
                and built-in runtime skills) stay excluded. Each skill change and each hire waits for your approval, unless you ticked it under "Done without asking you".
              </p>
            ) : (
              <GovernancePicker ariaLabel="Allowed skills" title="Skills agents may propose" loading={skills.isPending}
                description="Tick the company skills agents may propose. A skill added to the library later is not allowed until you tick it."
                selected={asStrings(experiments.allowedSkillKeys)} options={skillOptions} emptyLabel="No skill allowed" chooseLabel="Choose skills…"
                onChange={next => set("allowedSkillKeys", next)} />
            )}
          </div>
          <Fold label="More options">
            <Field label="Experiments at the same time" className="max-w-80"
              hint={`1–${GOVERNANCE_MAX_EXPERIMENTS_CONCURRENT}. An experiment tries a model or skill on one agent for a while and compares the results. Empty: 1.`}>
              <NumberInput value={asNumber(experiments.maxConcurrent)} min={1} max={GOVERNANCE_MAX_EXPERIMENTS_CONCURRENT} placeholder="1"
                onChange={value => set("maxConcurrent", value)} />
            </Field>
          </Fold>
        </>
      )}
    </Section>
  );
}

function HiringSection({ draft, onChange, runtimes }: SectionProps & { runtimes: Runtime[] }) {
  const hire = asObject(draft.hire);
  const set = (key: string, value: unknown) => hire && onChange(withKey(draft, "hire", withKey(hire, key, value)));
  const types = hireAdapterTypes(draft);
  const usable = runtimes.filter(runtime => runtime.hireable && types.includes(runtime.adapterType as (typeof types)[number]));
  const roles = asStrings(hire?.allowedRoles);
  return (
    <Section title="Hiring new agents" enabled={!!hire}
      description={"Lets agents propose a new worker agent, inside the limits below. You approve each hire, unless you ticked hiring under \"Done without asking you\"."}
      explain={[
        "The agent names the worker, its job, how it runs and its model. The model and skills must be in your allowed list above.",
        "The worker need not run like the agent that proposes it: an agent on Claude may propose a worker on Codex, as long as you allowed a Codex model.",
        "A worker on the Paperclip Runner takes its settings and account from an agent of yours that already runs the same way. For a provider none of your agents use yet, create the first agent yourself.",
        "A new worker cannot hire others and does not wake up on its own; it works when it is given a task.",
      ]}
      note={!hire ? undefined : !asObject(draft.experiments) ? "Hiring needs \"Allowed models and skills\" to be on."
        : types.length === 0 ? "No allowed model can be used for a hire yet. Add a model above for a runtime marked \"new hires can use it\"." : undefined}
      onEnabledChange={on => onChange(withKey(draft, "hire", on
        ? { maxActiveGovernedWorkers: 1, maxMonthlyBudgetCents: 5000, allowedAdapterTypes: hireAdapterTypes(draft), allowedRoles: ["general"] }
        : undefined))}>
      {hire && (
        <>
          <div className="grid gap-3 sm:grid-cols-3">
            <Field label="Hired workers at once" hint="0–50. Workers hired this way that may exist at the same time. 0 turns hiring off.">
              <NumberInput value={asNumber(hire.maxActiveGovernedWorkers)} min={0} max={50} onChange={value => set("maxActiveGovernedWorkers", value ?? 0)} />
            </Field>
            <Field label="Hires per day" hint="1–10. Empty: 1.">
              <NumberInput value={asNumber(hire.maxHiresPerDay)} min={1} max={10} placeholder="1" onChange={value => set("maxHiresPerDay", value)} />
            </Field>
            <Field label="Highest monthly budget per worker ($)"
              hint="The agent asks for a budget up to this. The worker stops for the month when its spending reaches it.">
              <NumberInput value={asNumber(hire.maxMonthlyBudgetCents)} min={100} max={100_000_00} scale={100}
                onChange={value => set("maxMonthlyBudgetCents", value)} />
            </Field>
          </div>
          <p className="rounded-md bg-muted/60 px-3 py-2 text-xs text-muted-foreground">
            Spending is counted at API prices. Work done on a subscription account is recorded as $0, so the budget does not stop a
            worker that runs on a subscription. There, "Hired workers at once" is the limit that counts.
          </p>
          <div className="flex flex-col gap-1 text-sm">
            <span className="font-medium">A new worker can run on</span>
            {usable.length > 0 ? (
              <div className="flex flex-wrap gap-1.5">
                {usable.map(runtime => <span key={runtime.key} className="rounded-full bg-muted px-2.5 py-1 text-xs">{runtime.label}</span>)}
              </div>
            ) : <span className="text-xs text-muted-foreground">Nothing yet.</span>}
            <span className="text-xs text-muted-foreground">This follows the models you allowed above; there is nothing to pick here.</span>
          </div>
          <Fold label="More options">
            <Field group label="Role labels a worker may carry"
              hint={"A role is only a label on the agent; apart from CEO it changes nothing about what the agent can do. \"General\" fits any worker: its job is described in its title. Add others only if you use role labels in your rules."}>
              <ChipGroup ariaLabel="Hire roles" options={GOVERNANCE_HIRE_ROLES} selected={roles} minSelected={1}
                labels={roleLabel} onChange={next => set("allowedRoles", next)} />
            </Field>
          </Fold>
        </>
      )}
    </Section>
  );
}

const OWNER_DECISION_KIND_LABELS: Record<GovernanceOwnerDecisionKind, { label: string; hint: string }> = {
  questions: { label: "Questions", hint: "An agent asks you to choose between answers." },
  confirmations: { label: "Confirmations", hint: "An agent asks you to accept or reject something." },
  verdicts: { label: "Item-by-item verdicts", hint: "An agent asks for a verdict on each item of a list." },
  task_suggestions: { label: "Suggested tasks", hint: "An agent suggests tasks and asks which ones to create." },
  decisions: { label: "Decision cards", hint: "An agent puts a decision card in front of you." },
  governance_requests: { label: "Governance requests", hint: "Changes agents propose that are not applied on their own, such as deleting an agent for good. The decider approves and applies them, or rejects them." },
};

function OwnerDecisionsSection({ draft, onChange, agentOptions }: SectionProps) {
  const current = asObject(draft.ownerDecisions) ?? {};
  const enabled = current.enabled === true;
  const deciderId = typeof current.deciderAgentId === "string" ? current.deciderAgentId : "";
  const kinds = Array.isArray(current.kinds) ? asStrings(current.kinds) : [...GOVERNANCE_OWNER_DECISION_KINDS];
  const legacyWaitHours = asNumber(current.waitHours);
  const waitMinutes = asNumber(current.waitMinutes) ?? (legacyWaitHours === undefined ? undefined : legacyWaitHours * 60);
  const set = (key: string, value: unknown) => onChange(withKey(draft, "ownerDecisions", withKey(current, key, value)));
  const known = agentOptions.some(option => option.value === deciderId);
  return (
    <Section title="Deciding in your place" switchLabel="Let an agent decide in my place"
      description="Name one agent to answer in your name, including eligible cards marked human only. It can also hand an item back to you."
      enabled={enabled}
      onEnabledChange={on => onChange(withKey(draft, "ownerDecisions", {
        enabled: on, deciderAgentId: deciderId || null, waitMinutes: waitMinutes ?? 0, kinds,
      }))}>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Agent that decides for me" hint="Pick one agent of your company.">
          <NativeSelect aria-label="Agent that decides for me" value={deciderId}
            onChange={event => set("deciderAgentId", event.target.value || null)}>
            <option value="">Choose an agent…</option>
            {!known && deciderId && <option value={deciderId}>Chosen agent (not in the list)</option>}
            {agentOptions.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </NativeSelect>
        </Field>
        <Field label="Minutes to wait for me first" hint="0 routes the card at once. Maximum 30 days.">
          <NumberInput value={waitMinutes} min={0} max={GOVERNANCE_MAX_OWNER_DECISION_WAIT_MINUTES} placeholder="0"
            onChange={value => onChange(withKey(draft, "ownerDecisions",
              withKey(withKey(current, "waitHours", undefined), "waitMinutes", value ?? 0)))} />
        </Field>
      </div>
      {!deciderId && (
        <p role="alert" className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
          Choose the agent that decides for you. Without one this cannot be saved.
        </p>
      )}
      <Field group label="What the agent may decide for me" hint="Keep at least one ticked.">
        <div className="flex flex-col gap-1.5" role="group" aria-label="What the agent may decide for me">
          {GOVERNANCE_OWNER_DECISION_KINDS.map(kind => {
            const on = kinds.includes(kind);
            return (
              <label key={kind} className="flex items-start gap-2 text-sm">
                <Checkbox className="mt-0.5" checked={on} disabled={on && kinds.length <= 1} aria-label={OWNER_DECISION_KIND_LABELS[kind].label}
                  onCheckedChange={next => set("kinds", GOVERNANCE_OWNER_DECISION_KINDS.filter(item => item === kind ? next === true : kinds.includes(item)))} />
                <span className="flex flex-col">
                  <span>{OWNER_DECISION_KIND_LABELS[kind].label}</span>
                  <span className="text-xs text-muted-foreground">{OWNER_DECISION_KIND_LABELS[kind].hint}</span>
                </span>
              </label>
            );
          })}
        </div>
      </Field>
      <p className="rounded-md bg-muted/50 px-3 py-2 text-xs text-muted-foreground">
        These always stay with you: approvals for tool permissions and secrets, questions written to you directly in a chat,
        requests to connect an account, native approvals, and anything the agent hands back.
      </p>
    </Section>
  );
}

function MeasurementSection({ draft, onChange }: SectionProps) {
  const evolution = asObject(draft.evolution) ?? {};
  const set = (key: string, value: unknown) => {
    const next = withKey(evolution, key, value);
    onChange(withKey(draft, "evolution", Object.keys(next).length ? next : undefined));
  };
  return (
    <Section title="Judging whether a change helped"
      description="After a change (a new model, a new skill, a new schedule), Paperclip compares the agent's results before and after. These two numbers set how. They only affect reports and recommendations; nothing is changed because of them."
      explain={[
        "Example with the defaults: an agent gets a new model. Paperclip compares its 7 days before with its 7 days after.",
        "If either side has fewer than 10 finished runs, the report says \"not enough data\" instead of guessing.",
      ]}>
      <Fold label="Change the defaults">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Runs needed on each side" hint="5–1000. With fewer, the result reads as not enough data. Empty: 10.">
            <NumberInput value={asNumber(evolution.minSample)} min={5} max={1000} placeholder="10" onChange={value => set("minSample", value)} />
          </Field>
          <Field label="Days compared on each side" hint="1–30. Empty: 7.">
            <NumberInput value={asNumber(evolution.measurementWindowDays)} min={1} max={30} placeholder="7"
              onChange={value => set("measurementWindowDays", value)} />
          </Field>
        </div>
      </Fold>
    </Section>
  );
}

// ─── Builder ────────────────────────────────────────────────────────────────

export function GovernancePolicyBuilder({ companyId, draft, onChange, requestLabels }: {
  companyId: string; draft: Draft | null; onChange: (next: Draft) => void; requestLabels: Record<GovernanceRequest["action"], string>;
}) {
  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const adapters = useQuery({
    queryKey: ["governance-builder", companyId, "adapters"], queryFn: () => adaptersApi.list({ companyId }), staleTime: 5 * 60_000,
  });
  if (!draft) {
    return (
      <p role="alert" className="rounded-md border border-dashed border-border p-3 text-sm text-muted-foreground">
        The JSON below is not a valid policy object, so the form is paused. Fix the JSON or discard the draft to use the form again.
      </p>
    );
  }
  const liveAgents = (agents.data ?? []).filter((agent: Agent) => agent.status !== "terminated");
  const agentOptions = liveAgents.map(agent => ({ value: agent.id, label: `${agent.name} · ${roleLabel(agent.role)}` }));
  const roleOptions = [...new Set<string>([...AGENT_ROLES, ...liveAgents.map(agent => agent.role)])]
    .map(role => ({ value: role, label: roleLabel(role) }));
  const runtimes = buildRuntimes(liveAgents.filter(agent => agent.status !== "pending_approval"), adapters.data ?? []);
  const props: SectionProps = { draft, onChange: next => onChange(syncHireAdapters(draft, next)), agentOptions, roleOptions };
  return (
    <div className="flex flex-col gap-3" aria-label="Policy builder">
      <ProposalsSection {...props} requestLabels={requestLabels} />
      <AutomaticActionsSection {...props} />
      <OwnerDecisionsSection {...props} />
      <ModelsSection {...props} companyId={companyId} runtimes={runtimes} />
      <HiringSection {...props} runtimes={runtimes} />
      <ProtectionsSection {...props} />
      <RecoverySection {...props} />
      <MeasurementSection {...props} />
    </div>
  );
}
