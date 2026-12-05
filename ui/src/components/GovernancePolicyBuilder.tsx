import { useId, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Plus, X } from "lucide-react";
import {
  AGENT_ROLE_LABELS, AGENT_ROLES, GOVERNANCE_AUTO_APPLY_KINDS, GOVERNANCE_HIRE_ADAPTER_TYPES, GOVERNANCE_HIRE_ROLES,
  GOVERNANCE_RECOVERY_FAILURE_CLASSES, GOVERNANCE_RECOVERY_MAX_AGE_HOURS, GOVERNANCE_RECOVERY_MAX_ATTEMPTS,
  GOVERNANCE_RECOVERY_MAX_BACKOFF_CEILING_SECONDS, GOVERNANCE_RECOVERY_MAX_JITTER_SECONDS, GOVERNANCE_MAX_EXPERIMENTS_CONCURRENT,
  GOVERNANCE_REQUEST_ACTIONS, type Agent, type GovernanceRequest,
} from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { companySkillsApi } from "@/api/companySkills";
import { Button } from "@/components/ui/button";
import { ToggleSwitch } from "@/components/ui/toggle-switch";
import { queryKeys } from "@/lib/queryKeys";
import { cn } from "@/lib/utils";

/**
 * Form view of the governance policy. It edits the same JSON draft as the advanced JSON editor: every change here
 * rewrites the draft, and nothing is saved until the owner previews and saves it. Validation stays on the server's
 * preview, so the form only offers values inside the schema bounds and leaves the final word to the preview.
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
  experiment_rollback: { label: "Roll back an experiment", hint: "A failing experiment returns to the agent's previous setup." },
};

const FAILURE_CLASS_LABELS: Record<(typeof GOVERNANCE_RECOVERY_FAILURE_CLASSES)[number], string> = {
  quota_exhausted: "Quota used up",
  rate_limit: "Rate limit",
};

const ADAPTER_LABELS: Record<string, string> = { claude_local: "Claude (local)", gemini_local: "Gemini (local)" };

function roleLabel(role: string) {
  return (AGENT_ROLE_LABELS as Record<string, string>)[role] ?? role;
}

// ─── Small form parts ───────────────────────────────────────────────────────

function Section({ title, description, enabled, onEnabledChange, note, children }: {
  title: string; description: string; enabled?: boolean; onEnabledChange?: (next: boolean) => void; note?: ReactNode; children?: ReactNode;
}) {
  const open = enabled === undefined || enabled;
  return (
    <section className="flex flex-col gap-3 rounded-lg border border-border p-4" aria-label={title}>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <h4 className="text-sm font-semibold">{title}</h4>
          <p className="text-xs text-muted-foreground">{description}</p>
        </div>
        {onEnabledChange && (
          <ToggleSwitch aria-label={`${title}: ${enabled ? "on" : "off"}`} checked={!!enabled} onCheckedChange={onEnabledChange} />
        )}
      </div>
      {note && <p className="rounded-md bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">{note}</p>}
      {open && children}
    </section>
  );
}

/**
 * A labelled field. Single inputs sit inside a <label>; pickers and chip groups (`group`) use a plain container,
 * because a click on a label activates its first button, which would remove a chip.
 */
function Field({ label, hint, children, className, group = false }: {
  label: string; hint?: string; children: ReactNode; className?: string; group?: boolean;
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

/** Selected values as removable chips plus a picker for the rest; free text is allowed when `allowCustom` is set. */
function MultiPicker({ selected, options, onChange, placeholder, allowCustom = false, ariaLabel }: {
  selected: string[]; options: { value: string; label: string }[]; onChange: (next: string[]) => void; placeholder: string;
  allowCustom?: boolean; ariaLabel: string;
}) {
  const listId = useId();
  const [text, setText] = useState("");
  const labelOf = (value: string) => options.find(option => option.value === value)?.label ?? value;
  const remaining = options.filter(option => !selected.includes(option.value));
  function add(value: string) {
    const trimmed = value.trim();
    if (!trimmed || selected.includes(trimmed)) return;
    if (!allowCustom && !options.some(option => option.value === trimmed)) return;
    onChange([...selected, trimmed]);
  }
  return (
    <div className="flex flex-col gap-1.5" aria-label={ariaLabel} role="group">
      {selected.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {selected.map(value => (
            <span key={value} className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-xs">
              {labelOf(value)}
              <button type="button" aria-label={`Remove ${labelOf(value)}`} className="text-muted-foreground hover:text-foreground"
                onClick={() => onChange(selected.filter(item => item !== value))}>
                <X className="h-3 w-3" />
              </button>
            </span>
          ))}
        </div>
      )}
      {allowCustom ? (
        <>
          <input className={inputClass} list={listId} placeholder={placeholder} value={text}
            onChange={event => {
              const value = event.target.value;
              // Picking a suggestion from the list adds it at once.
              if (options.some(option => option.value === value)) { add(value); setText(""); } else setText(value);
            }}
            onKeyDown={event => {
              if (event.key === "Enter") { event.preventDefault(); add(text); setText(""); }
            }}
            onBlur={() => { add(text); setText(""); }} />
          <datalist id={listId}>
            {remaining.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </datalist>
        </>
      ) : (
        <select className={inputClass} value="" aria-label={placeholder} disabled={remaining.length === 0}
          onChange={event => add(event.target.value)}>
          <option value="">{remaining.length === 0 ? "Nothing left to add" : placeholder}</option>
          {remaining.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      )}
    </div>
  );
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
  function update(nextKinds: string[], dailyLimit = asNumber(autoApply?.dailyLimit)) {
    onChange(withKey(draft, "autoApply", nextKinds.length
      ? { ...(autoApply ?? {}), kinds: nextKinds, ...(dailyLimit === undefined ? {} : { dailyLimit }) }
      : undefined));
  }
  return (
    <Section title="Done without asking you" enabled={autonomy || !!autoApply}
      description="Actions an agent's proposal applies on its own, without an approval card. Everything else waits for you."
      note={autonomy ? undefined : "Works only in Policy autonomy mode. In other modes every change waits for your approval."}>
      <div className="flex flex-col gap-2">
        {GOVERNANCE_AUTO_APPLY_KINDS.map(kind => (
          <label key={kind} className="flex items-start gap-2.5 text-sm">
            <input type="checkbox" className="mt-0.5" checked={kinds.includes(kind)} disabled={!autonomy}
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
      {kinds.length > 0 && (
        <Field label="Daily limit" hint="Most automatic applies per 24 hours for the whole company (1–20). Empty: 3." className="max-w-56">
          <NumberInput value={asNumber(autoApply?.dailyLimit)} min={1} max={20} placeholder="3"
            onChange={value => update(kinds, value)} />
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
  return (
    <Section title="What agents may propose"
      description="Turn a kind off to refuse every agent proposal of it. Pick roles to let only agents with those roles propose it; no roles keeps the default.">
      {!wellFormed ? (
        <p className="text-xs text-muted-foreground">requestKinds in the JSON is not an object; fix it in the JSON editor.</p>
      ) : (
        <div className="flex flex-col divide-y divide-border">
          {GOVERNANCE_REQUEST_ACTIONS.map(kind => {
            const rule = rules[kind] ?? {};
            const allowed = rule.allowed !== false;
            const roles = rule.requesterRoles ?? [];
            return (
              <div key={kind} className="grid grid-cols-1 items-start gap-2 py-2.5 sm:grid-cols-[minmax(0,14rem)_auto_minmax(0,1fr)] sm:items-center sm:gap-4">
                <span className={cn("text-sm", !allowed && "text-muted-foreground line-through")}>{requestLabels[kind]}</span>
                <ToggleSwitch aria-label={`Allow ${kind}`} checked={allowed} onCheckedChange={next => setRule(kind, next, roles)} />
                {allowed ? (
                  <MultiPicker ariaLabel={`Requester roles for ${kind}`} selected={roles} options={roleOptions} allowCustom
                    placeholder="Any role" onChange={next => setRule(kind, allowed, next)} />
                ) : <span className="text-xs text-muted-foreground">Refused</span>}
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
    <Section title="Automatic recovery" enabled={!!recovery}
      description="When a provider limit stops a task, retry it automatically after the limit resets, within these bounds. Off: native recovery limits apply."
      note={recovery && !autonomy ? "These bounds are used in Policy autonomy mode." : undefined}
      onEnabledChange={on => onChange(withKey(draft, "recovery", on ? { graceSeconds: 120, dailyLimit: 5, minSpacingSeconds: 30 } : undefined))}>
      {recovery && (
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Wait after reset (seconds)" hint="0–900">
            <NumberInput value={asNumber(recovery.graceSeconds)} min={0} max={900} onChange={value => set("graceSeconds", value ?? 0)} />
          </Field>
          <Field label="Retries per day" hint="Per UTC day, whole company (1–50)">
            <NumberInput value={asNumber(recovery.dailyLimit)} min={1} max={50} onChange={value => set("dailyLimit", value ?? 1)} />
          </Field>
          <Field label="Gap between retries (seconds)" hint="0–300. Empty: no gap">
            <NumberInput value={asNumber(recovery.minSpacingSeconds)} min={0} max={300} onChange={value => set("minSpacingSeconds", value)} />
          </Field>
          <Field label="Retries in a row per task" hint={`1–${GOVERNANCE_RECOVERY_MAX_ATTEMPTS}. Empty: native (${GOVERNANCE_RECOVERY_MAX_ATTEMPTS})`}>
            <NumberInput value={asNumber(recovery.maxAttemptsPerIncident)} min={1} max={GOVERNANCE_RECOVERY_MAX_ATTEMPTS}
              placeholder={String(GOVERNANCE_RECOVERY_MAX_ATTEMPTS)} onChange={value => set("maxAttemptsPerIncident", value)} />
          </Field>
          <Field label="Give up after (hours)" hint={`1–${GOVERNANCE_RECOVERY_MAX_AGE_HOURS}. Empty: native`}>
            <NumberInput value={asNumber(recovery.maxRecoveryAgeHours)} min={1} max={GOVERNANCE_RECOVERY_MAX_AGE_HOURS}
              onChange={value => set("maxRecoveryAgeHours", value)} />
          </Field>
          <Field label="Growing wait, up to (seconds)" hint={`Doubles the wait per attempt up to this cap (0–${GOVERNANCE_RECOVERY_MAX_BACKOFF_CEILING_SECONDS}). Empty: off`}>
            <NumberInput value={asNumber(recovery.backoffCeilingSeconds)} min={0} max={GOVERNANCE_RECOVERY_MAX_BACKOFF_CEILING_SECONDS}
              onChange={value => set("backoffCeilingSeconds", value)} />
          </Field>
          <Field label="Random extra wait (seconds)" hint={`0–${GOVERNANCE_RECOVERY_MAX_JITTER_SECONDS}. Spreads retries apart. Empty: none`}>
            <NumberInput value={asNumber(recovery.jitterSeconds)} min={0} max={GOVERNANCE_RECOVERY_MAX_JITTER_SECONDS}
              onChange={value => set("jitterSeconds", value)} />
          </Field>
          <Field group label="Retry these failures" className="sm:col-span-2" hint="At least one. Other failures are never retried automatically.">
            <ChipGroup ariaLabel="Failure classes" options={GOVERNANCE_RECOVERY_FAILURE_CLASSES} selected={classes} minSelected={1}
              labels={value => FAILURE_CLASS_LABELS[value]}
              onChange={next => set("allowedFailureClasses", next.length === GOVERNANCE_RECOVERY_FAILURE_CLASSES.length ? undefined : next)} />
          </Field>
          <Field group label="Never retry these agents automatically" className="sm:col-span-3" hint="A person can still press Retry.">
            <MultiPicker ariaLabel="Excluded agents" selected={asStrings(recovery.excludedAgentIds)} options={agentOptions}
              placeholder="Add an agent…" onChange={next => set("excludedAgentIds", next.length ? next : undefined)} />
          </Field>
        </div>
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
    <Section title="Protections" description="Limits that hold whatever agents propose.">
      <Field group label="Agents that can never be retired" hint="Governed retirement of these agents is refused.">
        <MultiPicker ariaLabel="Protected agents" selected={asStrings(draft.protectedAgentIds)} options={agentOptions}
          placeholder="Add an agent…" onChange={next => onChange(withKey(draft, "protectedAgentIds", next.length ? next : undefined))} />
      </Field>
      <Field label="Shortest routine schedule (minutes)" hint="A governed schedule change may not run a routine more often (5–1440). Empty: 15." className="max-w-72">
        <NumberInput value={asNumber(routines?.minScheduleIntervalMinutes)} min={5} max={1440} placeholder="15"
          onChange={value => onChange(withKey(draft, "routines", value === undefined ? undefined : { minScheduleIntervalMinutes: value }))} />
      </Field>
      <div className="flex flex-col gap-2">
        <div className="flex flex-col gap-0.5">
          <span className="text-sm font-medium">Must always be covered</span>
          <span className="text-xs text-muted-foreground">
            A retirement is refused when it would leave a job below with no other working agent. An agent covers a job when it is listed or has a listed role.
          </span>
        </div>
        {coverage.map((entry, index) => (
          <div key={index} className="grid gap-2 rounded-md border border-border p-3 sm:grid-cols-[12rem_minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-start">
            <Field label="Job">
              <input className={inputClass} value={typeof entry.label === "string" ? entry.label : ""} placeholder="Planning" maxLength={60}
                onChange={event => setEntry(index, "label", event.target.value)} />
            </Field>
            <Field group label="Agents">
              <MultiPicker ariaLabel={`Agents covering ${String(entry.label ?? "")}`} selected={asStrings(entry.agentIds)} options={agentOptions}
                placeholder="Add an agent…" onChange={next => setEntry(index, "agentIds", next.length ? next : undefined)} />
            </Field>
            <Field group label="Roles">
              <MultiPicker ariaLabel={`Roles covering ${String(entry.label ?? "")}`} selected={asStrings(entry.roles)} options={roleOptions}
                allowCustom placeholder="Add a role…" onChange={next => setEntry(index, "roles", next.length ? next : undefined)} />
            </Field>
            <Button type="button" size="sm" variant="ghost" className="sm:mt-6" aria-label="Remove coverage rule"
              onClick={() => setCoverage(coverage.filter((_, position) => position !== index))}>
              <X className="h-4 w-4" />
            </Button>
          </div>
        ))}
        <Button type="button" size="sm" variant="outline" className="w-fit"
          onClick={() => setCoverage([...coverage, { label: "" }])}>
          <Plus className="h-3.5 w-3.5" /> Add a job to cover
        </Button>
      </div>
    </Section>
  );
}

function ModelRow({ companyId, adapterTypes, entry, onChange, onRemove }: {
  companyId: string; adapterTypes: string[]; entry: Draft; onChange: (next: Draft) => void; onRemove: () => void;
}) {
  const listId = useId();
  const adapterType = typeof entry.adapterType === "string" ? entry.adapterType : "";
  const models = useQuery({
    queryKey: ["governance-builder", companyId, "adapter-models", adapterType],
    queryFn: () => agentsApi.adapterModels(companyId, adapterType),
    enabled: !!adapterType,
    staleTime: 5 * 60_000,
    retry: false,
  });
  return (
    <div className="grid gap-2 sm:grid-cols-[14rem_minmax(0,1fr)_auto] sm:items-end">
      <Field label="Adapter">
        <select className={inputClass} value={adapterType} onChange={event => onChange(withKey(entry, "adapterType", event.target.value))}>
          <option value="">Choose…</option>
          {[...new Set([...adapterTypes, ...(adapterType ? [adapterType] : [])])].map(type => (
            <option key={type} value={type}>{ADAPTER_LABELS[type] ?? type}</option>
          ))}
        </select>
      </Field>
      <Field label="Model">
        <input className={inputClass} list={listId} value={typeof entry.model === "string" ? entry.model : ""} placeholder="Model id"
          onChange={event => onChange(withKey(entry, "model", event.target.value))} />
        <datalist id={listId}>
          {(models.data ?? []).map(model => <option key={model.id} value={model.id}>{model.label}</option>)}
        </datalist>
      </Field>
      <Button type="button" size="sm" variant="ghost" aria-label="Remove model" onClick={onRemove}><X className="h-4 w-4" /></Button>
    </div>
  );
}

function ModelsSection({ draft, onChange, companyId, adapterTypes }: SectionProps & { companyId: string; adapterTypes: string[] }) {
  const experiments = asObject(draft.experiments);
  const models = Array.isArray(experiments?.allowedModels) ? experiments.allowedModels.map(entry => asObject(entry) ?? {}) : [];
  const skills = useQuery({
    queryKey: queryKeys.companySkills.list(companyId), queryFn: () => companySkillsApi.list(companyId), enabled: !!experiments,
  });
  const skillOptions = (skills.data ?? []).map(skill => ({ value: skill.key, label: skill.name }));
  const set = (key: string, value: unknown) => experiments && onChange(withKey(draft, "experiments", withKey(experiments, key, value)));
  return (
    <Section title="Allowed models and skills" enabled={!!experiments}
      description="The only models and skills experiments, model changes, skill changes and new hires may use. Off: those proposals are refused."
      onEnabledChange={on => onChange(withKey(draft, "experiments", on ? { allowedModels: [], allowedSkillKeys: [] } : undefined))}>
      {experiments && (
        <>
          <div className="flex flex-col gap-2">
            <span className="text-sm font-medium">Models</span>
            {models.length === 0 && <span className="text-xs text-muted-foreground">No models yet: no model can be switched to.</span>}
            {models.map((entry, index) => (
              <ModelRow key={index} companyId={companyId} adapterTypes={adapterTypes} entry={entry}
                onChange={next => set("allowedModels", models.map((item, position) => position === index ? next : item))}
                onRemove={() => set("allowedModels", models.filter((_, position) => position !== index))} />
            ))}
            <Button type="button" size="sm" variant="outline" className="w-fit"
              onClick={() => set("allowedModels", [...models, { adapterType: adapterTypes[0] ?? "", model: "" }])}>
              <Plus className="h-3.5 w-3.5" /> Add a model
            </Button>
          </div>
          <Field group label="Skills">
            <MultiPicker ariaLabel="Allowed skills" selected={asStrings(experiments.allowedSkillKeys)} options={skillOptions} allowCustom
              placeholder={skills.isPending ? "Loading skills…" : "Add a skill…"} onChange={next => set("allowedSkillKeys", next)} />
          </Field>
          <Field label="Experiments at the same time" hint={`1–${GOVERNANCE_MAX_EXPERIMENTS_CONCURRENT}. Empty: 1`} className="max-w-56">
            <NumberInput value={asNumber(experiments.maxConcurrent)} min={1} max={GOVERNANCE_MAX_EXPERIMENTS_CONCURRENT} placeholder="1"
              onChange={value => set("maxConcurrent", value)} />
          </Field>
        </>
      )}
    </Section>
  );
}

function HiringSection({ draft, onChange }: SectionProps) {
  const hire = asObject(draft.hire);
  const set = (key: string, value: unknown) => hire && onChange(withKey(draft, "hire", withKey(hire, key, value)));
  return (
    <Section title="Hiring new agents" enabled={!!hire}
      description="Lets agents propose hiring a bounded worker. Each hire still needs your approval and uses the allowed models and skills above."
      note={hire && !asObject(draft.experiments) ? "Hiring also needs Allowed models and skills to be on." : undefined}
      onEnabledChange={on => onChange(withKey(draft, "hire", on
        ? { maxActiveGovernedWorkers: 1, maxMonthlyBudgetCents: 5000, allowedAdapterTypes: ["claude_local"], allowedRoles: ["engineer"] }
        : undefined))}>
      {hire && (
        <div className="grid gap-3 sm:grid-cols-3">
          <Field label="Hired workers at once" hint="0–50. 0 turns hiring off">
            <NumberInput value={asNumber(hire.maxActiveGovernedWorkers)} min={0} max={50} onChange={value => set("maxActiveGovernedWorkers", value ?? 0)} />
          </Field>
          <Field label="Monthly budget per hire ($)" hint="Largest budget one hire may carry">
            <NumberInput value={asNumber(hire.maxMonthlyBudgetCents)} min={100} max={100_000_00} scale={100}
              onChange={value => set("maxMonthlyBudgetCents", value)} />
          </Field>
          <Field label="Hires per day" hint="1–10. Empty: 1">
            <NumberInput value={asNumber(hire.maxHiresPerDay)} min={1} max={10} placeholder="1" onChange={value => set("maxHiresPerDay", value)} />
          </Field>
          <Field group label="Adapters" className="sm:col-span-3">
            <ChipGroup ariaLabel="Hire adapters" options={GOVERNANCE_HIRE_ADAPTER_TYPES} selected={asStrings(hire.allowedAdapterTypes)}
              labels={value => ADAPTER_LABELS[value] ?? value} onChange={next => set("allowedAdapterTypes", next)} />
          </Field>
          <Field group label="Roles" className="sm:col-span-3">
            <ChipGroup ariaLabel="Hire roles" options={GOVERNANCE_HIRE_ROLES} selected={asStrings(hire.allowedRoles)}
              labels={roleLabel} onChange={next => set("allowedRoles", next)} />
          </Field>
        </div>
      )}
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
    <Section title="Measuring results" description="How history and recommendations judge whether a change helped. Read-only effect.">
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Smallest sample (runs)" hint="5–1000. Fewer runs reads as not enough data. Empty: default">
          <NumberInput value={asNumber(evolution.minSample)} min={5} max={1000} onChange={value => set("minSample", value)} />
        </Field>
        <Field label="Window each side (days)" hint="1–30. Empty: 7">
          <NumberInput value={asNumber(evolution.measurementWindowDays)} min={1} max={30} placeholder="7"
            onChange={value => set("measurementWindowDays", value)} />
        </Field>
      </div>
    </Section>
  );
}

// ─── Builder ────────────────────────────────────────────────────────────────

export function GovernancePolicyBuilder({ companyId, draft, onChange, requestLabels }: {
  companyId: string; draft: Draft | null; onChange: (next: Draft) => void; requestLabels: Record<GovernanceRequest["action"], string>;
}) {
  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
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
  const adapterTypes = [...new Set(liveAgents.map(agent => agent.adapterType as string))];
  const props: SectionProps = { draft, onChange, agentOptions, roleOptions };
  return (
    <div className="flex flex-col gap-3" aria-label="Policy builder">
      <AutomaticActionsSection {...props} />
      <ProposalsSection {...props} requestLabels={requestLabels} />
      <RecoverySection {...props} />
      <ProtectionsSection {...props} />
      <ModelsSection {...props} companyId={companyId} adapterTypes={adapterTypes} />
      <HiringSection {...props} />
      <MeasurementSection {...props} />
    </div>
  );
}
