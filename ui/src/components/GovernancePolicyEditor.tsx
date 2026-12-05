import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  GOVERNANCE_REQUEST_ACTIONS, type GovernancePolicy, type GovernancePolicyPreview, type GovernancePolicyRevision, type GovernanceRequest,
  type GovernanceRequestKindRule,
} from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

const EFFECT_LABELS: Record<GovernancePolicyPreview["mode"]["effects"][number], string> = {
  governance_enabled: "Governance turns on: agents can file governed proposals.",
  governance_disabled: "Governance turns off: governed proposals are refused and native behaviour applies.",
  observe_read_only: "Observe is read-only: nothing governed is applied or filed for a decision.",
  emergency_stop_engaged: "Emergency stop: automatic provider retries, automatic apply and experiment evaluation stop.",
  emergency_stop_released: "Emergency stop released: automatic behaviour allowed by the policy resumes.",
  objectives_notified: "Objective planners are notified of the mode or emergency stop change.",
};

const EXPERIMENT_EFFECT_LABELS: Record<GovernancePolicyPreview["experiments"][number]["effect"], string> = {
  start_request_closed: "start proposal closed (recorded as stopped)",
  decision_refiled: "pending decision re-filed for the new revision (awaits the owner)",
  rollback_auto_apply_eligible:
    "pending rollback re-filed; applied automatically if the candidate is still the agent's latest revision and the daily limit allows, otherwise awaits the owner",
  decision_paused: "pending decision not re-filed in this mode",
  evaluation_paused: "evaluation paused",
  catalog_only: "no change now",
};

const HIRE_REASON_LABELS = { hire_caps: "off (hire caps)", catalog: "off (no catalog)" } as const;

function json(value: unknown) {
  return value === null || value === undefined ? "not set" : JSON.stringify(value);
}

function list(values: string[]) {
  return values.length ? values.join(", ") : "none";
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/**
 * Compact per-kind rules (policy.requestKinds, spec 5.1) that edit the JSON draft: unchecking Allowed refuses agent
 * proposals of the kind; roles (comma separated, exact native role text) narrow who may propose it. A kind left
 * allowed with no roles is removed from the draft, so it keeps native governance behaviour. Saved through the same
 * preview-then-save path as any other edit.
 */
function GovernanceRequestKindRules({ draft, disabled, requestLabels, onChange }: {
  draft: Record<string, unknown> | null; disabled: boolean; requestLabels: Record<GovernanceRequest["action"], string>;
  onChange: (next: Record<string, unknown>) => void;
}) {
  const raw = draft?.requestKinds;
  const wellFormed = raw === undefined || (typeof raw === "object" && raw !== null && !Array.isArray(raw));
  // A malformed requestKinds (array, string, ...) is left for the preview to report, never silently replaced.
  const editable = Boolean(draft) && wellFormed;
  const rules = (wellFormed && raw ? raw : {}) as Record<string, GovernanceRequestKindRule>;
  function setRule(kind: string, rule: GovernanceRequestKindRule) {
    if (!draft || !editable) return;
    const next = { ...rules };
    const roles = rule.requesterRoles ?? [];
    if (rule.allowed !== false && !roles.length) delete next[kind];
    else next[kind] = { ...(rule.allowed === false ? { allowed: false } : {}), ...(roles.length ? { requesterRoles: roles } : {}) };
    if (Object.keys(next).length) {
      // Spreading keeps an existing requestKinds key in its place in the draft.
      onChange({ ...draft, requestKinds: next });
    } else {
      const { requestKinds: _previous, ...rest } = draft;
      onChange(rest);
    }
  }
  return (
    <details className="rounded-md border border-border p-2 text-sm" aria-label="Request kind rules">
      <summary className="cursor-pointer font-medium">Request kinds ({Object.keys(rules).length} with rules)</summary>
      <p className="my-1 text-xs text-muted-foreground">
        Which kinds agents may propose and which native roles may propose them. Roles only narrow the built-in proposer scope;
        leave a kind allowed with no roles to keep the default. Changes edit the JSON draft; preview and save as usual.
      </p>
      {!draft && <p className="text-xs text-muted-foreground">Fix the JSON draft to edit request kinds here.</p>}
      {draft && !wellFormed && (
        <p className="text-xs text-muted-foreground">requestKinds in the JSON draft is not an object; fix it in the JSON to edit request kinds here.</p>
      )}
      <table className="w-full text-left text-xs">
        <thead><tr className="text-muted-foreground"><th className="pr-2">Kind</th><th className="pr-2">Allowed</th><th>Requester roles</th></tr></thead>
        <tbody>
          {GOVERNANCE_REQUEST_ACTIONS.map(kind => {
            const rule = rules[kind] ?? {};
            const roles = (rule.requesterRoles ?? []).join(", ");
            return (
              <tr key={kind} className="border-t border-border">
                <td className="pr-2">{requestLabels[kind]}</td>
                <td className="pr-2">
                  <input type="checkbox" aria-label={`Allow ${kind}`} checked={rule.allowed !== false} disabled={disabled || !editable}
                    onChange={event => setRule(kind, { ...rule, allowed: event.target.checked })} />
                </td>
                <td>
                  <input key={`${kind}:${roles}`} aria-label={`Requester roles for ${kind}`} defaultValue={roles} placeholder="any role"
                    disabled={disabled || !editable} className="w-full rounded border border-border bg-transparent px-1 font-mono"
                    onBlur={event => {
                      const next = [...new Set(event.target.value.split(",").map(role => role.trim()).filter(Boolean))];
                      if (next.join(", ") !== roles) setRule(kind, { ...rule, requesterRoles: next });
                    }} />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </details>
  );
}

/**
 * Validated policy editor with a dry-run preview. Save is offered only for the exact text and revision that was
 * previewed and found valid, so the owner always sees what a save closes, re-files or withdraws first.
 */
export function GovernancePolicyEditor({ companyId, companyPrefix, current, requestLabels, prefill }: {
  companyId: string; companyPrefix: string; current: GovernancePolicyRevision; requestLabels: Record<GovernanceRequest["action"], string>;
  /** Draft placed in the editor by onboarding (a new nonce replaces the draft); it is never previewed or saved automatically. */
  prefill?: { policy: GovernancePolicy; nonce: number } | null;
}) {
  const client = useQueryClient();
  const initial = JSON.stringify(current.policy, null, 2);
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? initial;
  const [parseError, setParseError] = useState<string | null>(null);
  const [previewed, setPreviewed] = useState<{ text: string; result: GovernancePolicyPreview } | null>(null);
  const result = previewed && previewed.text === text && previewed.result.expectedRevision === current.revision ? previewed.result : null;
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const prefillNonce = prefill?.nonce;
  useEffect(() => {
    if (!prefill) return;
    setDraft(JSON.stringify(prefill.policy, null, 2));
    setPreviewed(null);
    setParseError(null);
    textareaRef.current?.scrollIntoView?.({ block: "center" });
    textareaRef.current?.focus();
    // Only a new prefill request replaces the draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillNonce]);

  const preview = useMutation({
    mutationFn: (input: { text: string; policy: Record<string, unknown> }) => governanceApi.previewPolicy(companyId, current.revision, input.policy),
    onSuccess: (value, input) => setPreviewed({ text: input.text, result: value }),
  });
  const save = useMutation({
    mutationFn: (value: GovernancePolicyPreview) => governanceApi.save(companyId, value.expectedRevision, value.policy!),
    onSuccess: saved => {
      client.setQueryData(["governance", companyId, "policy"], saved);
      setDraft(null);
      setPreviewed(null);
      void client.invalidateQueries({ queryKey: ["governance", companyId] });
    },
    onError: () => client.invalidateQueries({ queryKey: ["governance", companyId, "policy"] }),
  });

  function runPreview() {
    setParseError(null);
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (error) {
      setParseError(error instanceof Error ? error.message : "The policy is not valid JSON.");
      return;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      setParseError("The policy must be a JSON object.");
      return;
    }
    preview.mutate({ text, policy: parsed as Record<string, unknown> });
  }

  return (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-semibold">Policy editor</h3>
      <p className="text-sm text-muted-foreground">
        Edit revision {current.revision} as JSON. Preview the change to see what saving it would do; nothing is saved until you choose Save.
      </p>
      <p className="text-xs text-muted-foreground" aria-label="Recovery configuration help">
        Recovery (Policy autonomy, optional): <span className="font-mono">excludedAgentIds</span> (never retried automatically),{" "}
        <span className="font-mono">allowedFailureClasses</span> (quota_exhausted, rate_limit),{" "}
        <span className="font-mono">maxAttemptsPerIncident</span> (1–3), <span className="font-mono">maxRecoveryAgeHours</span> (1–216),{" "}
        <span className="font-mono">backoffCeilingSeconds</span> (doubles the grace per attempt up to this cap, at least the grace; jitter is added on top) and{" "}
        <span className="font-mono">jitterSeconds</span> (0–300, stable per incident). Leave them out to keep native behaviour.
      </p>
      <Textarea ref={textareaRef} aria-label="Governance policy JSON" className="font-mono text-xs" rows={12} spellCheck={false} value={text}
        disabled={save.isPending} onChange={event => setDraft(event.target.value)} />
      <GovernanceRequestKindRules draft={parseObject(text)} disabled={save.isPending} requestLabels={requestLabels}
        onChange={next => setDraft(JSON.stringify(next, null, 2))} />
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="outline" disabled={preview.isPending || save.isPending} onClick={runPreview}>Preview changes</Button>
        <Button size="sm" disabled={!result?.valid || !result.policy || save.isPending} onClick={() => result && save.mutate(result)}>
          Save policy
        </Button>
        {draft !== null && (
          <Button size="sm" variant="outline" disabled={save.isPending} onClick={() => { setDraft(null); setPreviewed(null); setParseError(null); }}>
            Discard
          </Button>
        )}
      </div>
      {parseError && <p role="alert" className="text-sm text-destructive">{parseError}</p>}
      {preview.error && <p role="alert" className="text-sm text-destructive">{describeError(preview.error).body}</p>}
      {save.error && <p role="alert" className="text-sm text-destructive">{describeError(save.error).body}</p>}
      {previewed && !result && <p className="text-sm text-muted-foreground">The policy or the draft changed since the preview. Preview again.</p>}
      {result && <GovernancePolicyPreviewPanel preview={result} companyPrefix={companyPrefix} requestLabels={requestLabels} />}
    </div>
  );
}

function GovernancePolicyPreviewPanel({ preview, companyPrefix, requestLabels }: {
  preview: GovernancePolicyPreview; companyPrefix: string; requestLabels: Record<GovernanceRequest["action"], string>;
}) {
  const { autoApply, catalog, hire, protectedAgents } = preview;
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border p-3 text-sm" aria-label="Policy preview">
      <p className="font-medium">
        {preview.valid ? `Saving creates revision ${preview.nextRevision}.` : "This policy cannot be saved."}
      </p>
      {preview.issues.length > 0 && (
        <ul className="flex flex-col gap-1" role="alert">
          {preview.issues.map((issue, index) => (
            <li key={`${issue.code}-${issue.path}-${index}`} className="text-destructive">
              {issue.path ? <span className="font-mono">{issue.path}</span> : "Policy"}: {issue.message}
              {issue.details && <span className="font-mono text-xs"> {JSON.stringify(issue.details)}</span>}
            </li>
          ))}
        </ul>
      )}
      {preview.policy && (
        <>
          <h4 className="font-medium">Changes</h4>
          {preview.changes.length === 0 ? <p className="text-muted-foreground">No field changes. A save still creates a new revision.</p> : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead><tr className="text-muted-foreground"><th className="pr-2">Field</th><th className="pr-2">Current</th><th>New</th></tr></thead>
                <tbody>
                  {preview.changes.map(change => (
                    <tr key={change.path} className="border-t border-border align-top">
                      <td className="pr-2 font-mono">{change.path}</td>
                      <td className="pr-2 font-mono break-all">{json(change.before)}</td>
                      <td className="font-mono break-all">{json(change.after)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p>Mode: {preview.mode.before.replaceAll("_", " ")} → {preview.mode.after?.replaceAll("_", " ")}.
            Emergency stop: {preview.mode.emergencyStopBefore ? "on" : "off"} → {preview.mode.emergencyStopAfter ? "on" : "off"}.</p>
          {preview.mode.effects.map(effect => <p key={effect} className="text-muted-foreground">{EFFECT_LABELS[effect]}</p>)}
          <p>
            Applied without approval: {list(autoApply.effectiveBefore)} → {list(autoApply.effectiveAfter)}
            {autoApply.dailyLimitBefore !== autoApply.dailyLimitAfter &&
              ` (daily cap ${autoApply.dailyLimitBefore ?? "default"} → ${autoApply.dailyLimitAfter ?? "default"})`}.
          </p>
          {(catalog.modelsAdded.length + catalog.modelsRemoved.length + catalog.skillsAdded.length + catalog.skillsRemoved.length > 0
            || catalog.maxConcurrentBefore !== catalog.maxConcurrentAfter) && (
            <p>
              Catalog: models added {list(catalog.modelsAdded.map(entry => `${entry.adapterType}/${entry.model}`))}, removed{" "}
              {list(catalog.modelsRemoved.map(entry => `${entry.adapterType}/${entry.model}`))}; skills added {list(catalog.skillsAdded)},
              removed {list(catalog.skillsRemoved)}
              {catalog.maxConcurrentBefore !== catalog.maxConcurrentAfter &&
                `; simultaneous experiments ${catalog.maxConcurrentBefore ?? "default"} → ${catalog.maxConcurrentAfter ?? "default"}`}.
            </p>
          )}
          <p>
            Governed hiring: {hire.disabledReasonBefore ? HIRE_REASON_LABELS[hire.disabledReasonBefore] : "on"} →{" "}
            {hire.disabledReasonAfter ? HIRE_REASON_LABELS[hire.disabledReasonAfter] : "on"}.
          </p>
          {(protectedAgents.added.length > 0 || protectedAgents.removed.length > 0) && (
            <p>
              Protected agents added {list(protectedAgents.added.map(agent => agent.name ?? `unknown agent ${agent.id.slice(0, 8)}`))}, removed{" "}
              {list(protectedAgents.removed.map(agent => agent.name ?? `deleted agent ${agent.id.slice(0, 8)}`))}.
            </p>
          )}
        </>
      )}
      {preview.valid && (
        <>
          <h4 className="font-medium">Open requests closed by the save ({preview.invalidatedRequests.length})</h4>
          {preview.invalidatedRequests.length === 0 && <p className="text-muted-foreground">None.</p>}
          {preview.invalidatedRequests.map(item => (
            <div key={item.id} className="flex flex-wrap gap-2">
              <span>{requestLabels[item.action]}</span>
              <span className="text-muted-foreground">{item.reason.replaceAll("_", " ")}</span>
              {item.origin === "system" && <span className="text-muted-foreground">governance recommendation</span>}
              {item.catalogConflict && <span className="text-muted-foreground">outside the new catalog</span>}
              {item.approvalId && <Link className="underline" to={`/${companyPrefix}/approvals/${item.approvalId}`}>Approval card withdrawn</Link>}
            </div>
          ))}
          <h4 className="font-medium">Experiments affected ({preview.experiments.length})</h4>
          {preview.experiments.length === 0 && <p className="text-muted-foreground">None.</p>}
          {preview.experiments.map(item => (
            <div key={item.experimentId} className="flex flex-wrap gap-2">
              <Link className="underline" to={`/${companyPrefix}/agents/${item.agentId}`}>View agent</Link>
              <span>{item.state.replaceAll("_", " ")}: {EXPERIMENT_EFFECT_LABELS[item.effect]}</span>
              {item.catalogConflict && <span className="text-muted-foreground">candidate outside the new catalog</span>}
            </div>
          ))}
          <h4 className="font-medium">Pending governed hires withdrawn ({preview.staleHires.length})</h4>
          {preview.staleHires.length === 0 && <p className="text-muted-foreground">None.</p>}
          {preview.staleHires.map(item => (
            <div key={item.requestId}>
              <Link className="underline" to={`/${companyPrefix}/agents/${item.agentId}`}>{item.agentName ?? "Unnamed agent"}</Link>
              <span className="text-muted-foreground"> hired under revision {item.policyRevision}</span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
