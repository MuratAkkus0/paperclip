import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { GovernancePolicy, GovernancePolicyPreview, GovernancePolicyRevision, GovernanceRequest } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { GovernancePolicyBuilder } from "./GovernancePolicyBuilder";

const EFFECT_LABELS: Record<GovernancePolicyPreview["mode"]["effects"][number], string> = {
  governance_enabled: "Governance turns on: agents can file governed proposals.",
  governance_disabled: "Governance turns off: governed proposals are refused and native behaviour applies.",
  observe_read_only: "Observe is read-only: nothing governed is applied or filed for a decision.",
  emergency_stop_engaged: "Emergency stop: automatic provider retries, automatic apply and experiment evaluation stop.",
  emergency_stop_released: "Emergency stop released: automatic behaviour allowed by the policy resumes.",
  objectives_notified: "Objective planners are notified of the mode or emergency stop change.",
  owner_decisions_enabled: "An agent starts deciding in your place: new questions, confirmations and decisions you did not answer go to it.",
  owner_decisions_disabled: "No agent decides in your place any more: everything addressed to you waits for you again.",
  owner_decisions_decider_changed: "A different agent decides in your place from now on.",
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

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** One plain line on how much runs without the owner under the saved policy, so widened autonomy is never a surprise. */
function autonomySummary(policy: GovernancePolicy) {
  if (policy.mode !== "policy_autonomy" || !policy.autoApply) return "Every change your agents propose waits for your approval.";
  const count = policy.autoApply.kinds.length;
  return `Your agents do ${count} ${count === 1 ? "kind" : "kinds"} of change on their own, up to ${policy.autoApply.dailyLimit ?? 3} a day in total.`;
}

/** Experiments the save changes now; an experiment that only stays in the catalog is not a side effect. */
function affectedExperiments(preview: GovernancePolicyPreview) {
  return preview.experiments.filter(item => item.effect !== "catalog_only");
}

/** Requests this save closes. A rejected or expired request closes anyway, so it is not an effect of the save. */
function closedRequests(preview: GovernancePolicyPreview) {
  return preview.invalidatedRequests.filter(item => item.reason === "policy_changed");
}

/** True when saving does more than store the new settings, so the owner is asked first. */
function hasSideEffects(preview: GovernancePolicyPreview) {
  return closedRequests(preview).length > 0 || preview.staleHires.length > 0 || affectedExperiments(preview).length > 0
    || preview.mode.effects.length > 0;
}

/**
 * Policy editor with one Save button. Save first asks the server for a dry run of exactly this draft and revision: a
 * policy that is not valid shows its problems and is not saved; one whose save closes requests, withdraws hires, touches
 * experiments or changes the mode asks for confirmation with those effects listed; anything else is saved at once.
 */
export function GovernancePolicyEditor({ companyId, companyPrefix, current, requestLabels, prefill }: {
  companyId: string; companyPrefix: string; current: GovernancePolicyRevision; requestLabels: Record<GovernanceRequest["action"], string>;
  /** Draft placed in the editor by onboarding (a new nonce replaces the draft); it is never checked or saved automatically. */
  prefill?: { policy: GovernancePolicy; nonce: number } | null;
}) {
  const client = useQueryClient();
  const initial = JSON.stringify(current.policy, null, 2);
  const [draft, setDraft] = useState<string | null>(null);
  const text = draft ?? initial;
  const [parseError, setParseError] = useState<string | null>(null);
  /** Problems the server found in the draft with this exact text. */
  const [rejected, setRejected] = useState<{ text: string; issues: GovernancePolicyPreview["issues"] } | null>(null);
  /** A valid dry run waiting for the owner's confirmation. */
  const [confirming, setConfirming] = useState<GovernancePolicyPreview | null>(null);
  const issues = rejected && rejected.text === text ? rejected.issues : [];
  const containerRef = useRef<HTMLDivElement>(null);
  const prefillNonce = prefill?.nonce;
  useEffect(() => {
    if (!prefill) return;
    setDraft(JSON.stringify(prefill.policy, null, 2));
    setRejected(null);
    setParseError(null);
    containerRef.current?.scrollIntoView?.({ block: "start" });
    // Only a new prefill request replaces the draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prefillNonce]);

  const save = useMutation({
    mutationFn: (value: GovernancePolicyPreview) => governanceApi.save(companyId, value.expectedRevision, value.policy!),
    onSuccess: saved => {
      client.setQueryData(["governance", companyId, "policy"], saved);
      setDraft(null);
      setRejected(null);
      setConfirming(null);
      void client.invalidateQueries({ queryKey: ["governance", companyId] });
    },
    onError: () => {
      setConfirming(null);
      void client.invalidateQueries({ queryKey: ["governance", companyId, "policy"] });
    },
  });
  const check = useMutation({
    mutationFn: (input: { text: string; policy: Record<string, unknown> }) => governanceApi.previewPolicy(companyId, current.revision, input.policy),
    onSuccess: (value, input) => {
      if (!value.valid || !value.policy) {
        setRejected({ text: input.text, issues: value.issues });
        // Someone saved a newer revision: load it, so the next Save is checked against it. The draft is kept.
        if (value.issues.some(issue => issue.code === "stale_revision"))
          void client.invalidateQueries({ queryKey: ["governance", companyId, "policy"] });
      }
      else if (hasSideEffects(value)) setConfirming(value);
      else save.mutate(value);
    },
  });

  function runSave() {
    setParseError(null);
    setRejected(null);
    save.reset();
    const parsed = parseObject(text);
    if (!parsed) {
      setParseError("The policy is not a valid JSON object. Fix it under “Advanced: edit as JSON”, or discard the changes.");
      return;
    }
    check.mutate({ text, policy: parsed });
  }

  const dirty = draft !== null;
  const busy = check.isPending || save.isPending;
  return (
    <div ref={containerRef} className="flex flex-col gap-3">
      <div className="flex flex-col gap-0.5">
        <h3 className="text-sm font-semibold">Policy</h3>
        <p className="text-sm text-muted-foreground">
          Choose what agents may do on their own and what waits for you. Nothing changes until you save. If saving would close open
          requests or affect running work, you are asked first.
        </p>
      </div>
      <fieldset disabled={busy} className="contents">
        <GovernancePolicyBuilder companyId={companyId} draft={parseObject(text)} requestLabels={requestLabels}
          onChange={next => { setDraft(JSON.stringify(next, null, 2)); setParseError(null); }} />
        <details className="rounded-lg border border-border p-3 text-sm" open={parseObject(text) === null || undefined}>
          <summary className="cursor-pointer font-medium">Advanced: edit as JSON</summary>
          <p className="my-2 text-xs text-muted-foreground">
            The same draft as the form above. Edits here show in the form as soon as the JSON is a valid object.
          </p>
          <Textarea aria-label="Governance policy JSON" className="font-mono text-xs" rows={14} spellCheck={false} value={text}
            onChange={event => setDraft(event.target.value)} />
        </details>
      </fieldset>
      {parseError && <p role="alert" className="text-sm text-destructive">{parseError}</p>}
      {check.error && <p role="alert" className="text-sm text-destructive">{describeError(check.error).body}</p>}
      {save.error && <p role="alert" className="text-sm text-destructive">{describeError(save.error).body}</p>}
      {issues.length > 0 && (
        <div role="alert" className="flex flex-col gap-1 rounded-md border border-destructive/40 bg-destructive/5 p-3 text-sm">
          <p className="font-medium text-destructive">Not saved. Fix {issues.length === 1 ? "this" : "these"} first:</p>
          <ul className="flex list-disc flex-col gap-1 pl-5">
            {issues.map((issue, index) => (
              <li key={`${issue.code}-${issue.path}-${index}`}>
                {issue.code === "stale_revision"
                  ? "The policy was changed somewhere else while you were editing. Your edits are kept, but they are based on the older policy: saving them puts the other change back. Check your settings and press Save again, or Discard to see the new policy."
                  : issue.message}
                {issue.path && issue.code !== "stale_revision" && <span className="text-xs text-muted-foreground"> (setting: <span className="font-mono">{issue.path}</span>)</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background/95 p-3 backdrop-blur">
        <span className="mr-auto text-sm text-muted-foreground">
          {check.isPending ? "Checking…" : save.isPending ? "Saving…" : dirty ? "Unsaved changes." : `No changes. Saved as revision ${current.revision}. ${autonomySummary(current.policy)}`}
        </span>
        {dirty && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => { setDraft(null); setRejected(null); setParseError(null); }}>
            Discard
          </Button>
        )}
        <Button size="sm" disabled={busy || !dirty} onClick={runSave}>Save</Button>
      </div>
      <Dialog open={confirming !== null} onOpenChange={open => { if (!open && !save.isPending) setConfirming(null); }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Saving also changes this</DialogTitle>
            <DialogDescription>Your settings are fine. Saving them has these effects right away:</DialogDescription>
          </DialogHeader>
          {confirming && <SaveEffects preview={confirming} companyPrefix={companyPrefix} requestLabels={requestLabels} />}
          <DialogFooter>
            <Button size="sm" variant="outline" disabled={save.isPending} onClick={() => setConfirming(null)}>Cancel</Button>
            <Button size="sm" disabled={save.isPending} onClick={() => confirming && save.mutate(confirming)}>Save anyway</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}

function count(amount: number, one: string, many: string) {
  return `${amount} ${amount === 1 ? one : many}`;
}

/** What a save does beyond storing the settings, in the owner's words. */
function SaveEffects({ preview, companyPrefix, requestLabels }: {
  preview: GovernancePolicyPreview; companyPrefix: string; requestLabels: Record<GovernanceRequest["action"], string>;
}) {
  const experiments = affectedExperiments(preview);
  const closed = closedRequests(preview);
  return (
    <div className="flex flex-col gap-3 text-sm" aria-label="Effects of saving">
      {preview.mode.effects.length > 0 && (
        <ul className="flex list-disc flex-col gap-1 pl-5">
          {preview.mode.effects.map(effect => <li key={effect}>{EFFECT_LABELS[effect]}</li>)}
        </ul>
      )}
      {closed.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="font-medium">
            {count(closed.length, "open proposal is closed", "open proposals are closed")}. An agent can propose it again if the new
            policy still allows it.
          </p>
          <ul className="flex list-disc flex-col gap-0.5 pl-5 text-muted-foreground">
            {closed.map(item => (
              <li key={item.id}>
                {requestLabels[item.action]}
                {item.catalogConflict && " (the new policy no longer allows it)"}
                {item.approvalId && <> · <Link className="underline" to={`/${companyPrefix}/approvals/${item.approvalId}`}>approval card</Link></>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {preview.staleHires.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="font-medium">
            {count(preview.staleHires.length, "hire waiting for approval is withdrawn", "hires waiting for approval are withdrawn")}.
          </p>
          <ul className="flex list-disc flex-col gap-0.5 pl-5 text-muted-foreground">
            {preview.staleHires.map(item => (
              <li key={item.requestId}>
                <Link className="underline" to={`/${companyPrefix}/agents/${item.agentId}`}>{item.agentName ?? "Unnamed agent"}</Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      {experiments.length > 0 && (
        <div className="flex flex-col gap-1">
          <p className="font-medium">{count(experiments.length, "running experiment is affected", "running experiments are affected")}.</p>
          <ul className="flex list-disc flex-col gap-0.5 pl-5 text-muted-foreground">
            {experiments.map(item => (
              <li key={item.experimentId}>
                <Link className="underline" to={`/${companyPrefix}/agents/${item.agentId}`}>Agent</Link>: {EXPERIMENT_EFFECT_LABELS[item.effect]}
                {item.catalogConflict && " (its candidate is no longer allowed)"}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
