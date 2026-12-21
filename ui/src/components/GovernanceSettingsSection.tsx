import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Link as CompanyLink } from "@/lib/router";
import { ArrowRight, ShieldCheck } from "lucide-react";
import type { GovernancePolicy, GovernancePolicyRevision, GovernanceRequest } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { NativeSelect } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { queryKeys } from "@/lib/queryKeys";
import { formatDateTime } from "@/lib/utils";
import {
  GovernanceAgentChange, GovernanceRetirementResult, GovernanceWorkerHire,
} from "./GovernanceRequestResults";
import { GovernanceRecoveryIncidentDetails, GovernanceRequestDetails } from "./GovernanceOwnerPanels";

export const REQUEST_LABELS: Record<GovernanceRequest["action"], string> = {
  cancel_provider_recovery: "Cancel automatic retry",
  routine_pause: "Pause routine",
  routine_resume: "Resume routine",
  routine_set_schedule: "Change routine schedule",
  issue_transfer: "Transfer task",
  agent_soft_retire: "Soft-retire agent",
  agent_reinstate: "Reinstate agent",
  experiment_start: "Start experiment",
  experiment_rollback: "Roll back experiment",
  experiment_keep: "Keep experiment candidate",
  lesson_promote: "Promote lesson",
  agent_set_model: "Change agent model",
  agent_set_skills: "Change agent skills",
  worker_hire: "Hire bounded worker",
  agent_delete: "Delete agent for good",
};

/** Automatic apply is accepted only in Policy autonomy, so leaving that mode drops it. */
function withoutAutoApply(policy: GovernancePolicy, mode: GovernancePolicy["mode"]): GovernancePolicy {
  if (mode === "policy_autonomy" || !policy.autoApply) return policy;
  const { autoApply: _autoApply, ...rest } = policy;
  return rest;
}

/** The optional recovery configuration fields (spec 9.5) the owner set, as one sentence; empty when none is set. */
export function describeRecoveryConfiguration(recovery: NonNullable<GovernancePolicy["recovery"]>): string {
  const parts: string[] = [];
  if (recovery.excludedAgentIds?.length) parts.push(`${recovery.excludedAgentIds.length} excluded agent(s)`);
  if (recovery.allowedFailureClasses) parts.push(`only ${recovery.allowedFailureClasses.map(name => name.replaceAll("_", " ")).join(" and ")}`);
  if (recovery.maxAttemptsPerIncident !== undefined) parts.push(`at most ${recovery.maxAttemptsPerIncident} attempt(s) in a row per task`);
  if (recovery.maxRecoveryAgeHours !== undefined) parts.push(`no retry ${recovery.maxRecoveryAgeHours} hours after the failure`);
  if (recovery.backoffCeilingSeconds !== undefined) parts.push(`backoff doubles the grace per attempt up to ${recovery.backoffCeilingSeconds} seconds`);
  if (recovery.jitterSeconds) parts.push(`up to ${recovery.jitterSeconds} seconds of stable jitter`);
  return parts.length ? ` Recovery policy: ${parts.join("; ")}.` : "";
}

/**
 * An apply can open a retirement, start or close an experiment, change history, health and the summary, so every
 * governance read for the company is refreshed. Model, skills, retirement, reinstatement and hires also change native
 * agent data that the governance panels read through the native agent queries, so those are refreshed too.
 */
export function invalidateAfterGovernanceApply(
  client: QueryClient, companyId: string, request?: Pick<GovernanceRequest, "target">,
) {
  const pending = [
    client.invalidateQueries({ queryKey: ["governance", companyId] }),
    client.invalidateQueries({ queryKey: queryKeys.agents.list(companyId) }),
  ];
  if (request?.target.type === "agent") {
    pending.push(
      client.invalidateQueries({ queryKey: queryKeys.agents.detail(request.target.id) }),
      client.invalidateQueries({ queryKey: queryKeys.agents.skills(request.target.id) }),
    );
  }
  return Promise.all(pending);
}

export const governancePolicyKey = (companyId: string) => ["governance", companyId, "policy"];

/**
 * The company's governance policy, shared by the settings section, the dashboard page and the sidebar entry: one
 * cache entry, so a saved mode shows everywhere at once. A 403 (no governance access) is not retried.
 */
export function useGovernancePolicy(companyId: string | null | undefined) {
  return useQuery({
    queryKey: governancePolicyKey(companyId ?? ""),
    queryFn: () => governanceApi.get(companyId!),
    enabled: !!companyId,
    retry: (attempt, error) => !(error instanceof ApiError && error.status === 403) && attempt < 2,
  });
}

/** True when governance is on for the company (any mode but Disabled) and the caller can read it. */
export function useGovernanceEnabled(companyId: string | null | undefined) {
  const policy = useGovernancePolicy(companyId);
  return Boolean(policy.data && policy.data.policy.mode !== "disabled");
}

/** Mode, emergency stop and the Policy autonomy switches: the owner's direct controls. */
export function GovernanceControls({ companyId, current }: { companyId: string; current: GovernancePolicyRevision }) {
  const client = useQueryClient();
  const policyKey = governancePolicyKey(companyId);
  const save = useMutation({
    mutationFn: ({ revision, policy }: { revision: number; policy: GovernancePolicy }) =>
      governanceApi.save(companyId, revision, policy),
    onSuccess: saved => {
      client.setQueryData(policyKey, saved);
      void client.invalidateQueries({ queryKey: ["governance", companyId, "requests"] });
      void client.invalidateQueries({ queryKey: ["governance", companyId, "revisions"] });
      void client.invalidateQueries({ queryKey: ["governance", companyId, "summary"] });
    },
    onError: () => client.invalidateQueries({ queryKey: policyKey }),
  });
  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <label className="flex items-center gap-2 text-sm">
          Mode
          <NativeSelect aria-label="Governance mode" value={current.policy.mode} disabled={save.isPending}
            onChange={event => save.mutate({ revision: current.revision, policy: {
              ...withoutAutoApply(current.policy, event.target.value as GovernancePolicy["mode"]),
              mode: event.target.value as GovernancePolicy["mode"],
            } })}>
            <option value="disabled">Disabled</option>
            <option value="observe">Observe</option>
            <option value="approval">Approval</option>
            <option value="policy_autonomy">Policy autonomy</option>
          </NativeSelect>
        </label>
        {current.revision > 0 && <span className="font-mono text-xs text-muted-foreground">Revision {current.revision}</span>}
      </div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {current.policy.emergencyStop
            ? "New automatic retries after a provider failure are stopped."
            : "Native recovery can automatically request a retry after a provider limit resets."}
        </p>
        <Button className="ml-auto" variant={current.policy.emergencyStop ? "outline" : "destructive"} disabled={save.isPending}
          onClick={() => save.mutate({ revision: current.revision, policy: {
            ...current.policy, emergencyStop: !current.policy.emergencyStop,
          } })}>
          {current.policy.emergencyStop ? "Allow future automatic retries" : "Stop automatic provider retries"}
        </Button>
      </div>
      {current.policy.mode === "policy_autonomy" && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm text-muted-foreground">
            {current.policy.recovery
              ? `Automatic recovery waits ${current.policy.recovery.graceSeconds} seconds after reset and allows ${current.policy.recovery.dailyLimit} requests per UTC day.${describeRecoveryConfiguration(current.policy.recovery)}`
              : "Native provider recovery limits apply."}
          </p>
          <Button size="sm" variant="outline" disabled={save.isPending} onClick={() => {
            const { recovery, ...policy } = current.policy;
            save.mutate({ revision: current.revision, policy: recovery ? policy : {
              ...policy, recovery: { graceSeconds: 120, dailyLimit: 5, minSpacingSeconds: 30 },
            } });
          }}>
            {current.policy.recovery ? "Use native recovery limits" : "Enable bounded recovery"}
          </Button>
        </div>
      )}
      {current.policy.mode === "policy_autonomy" && (
        <p className="text-sm text-muted-foreground">
          {current.policy.autoApply
            ? `Your agents do ${current.policy.autoApply.kinds.length} ${current.policy.autoApply.kinds.length === 1 ? "kind" : "kinds"} of change on their own, `
              + `up to ${current.policy.autoApply.dailyLimit ?? 3} a day in total. Everything else waits for your approval.`
            : "Every governed proposal waits for your approval."}
          {" "}Choose what runs without asking under AI Governance, Policy, "Done without asking you".
          Switching to another mode clears that list.
        </p>
      )}
      <p className="text-sm text-muted-foreground">
        {current.policy.ownerDecisions?.enabled
          ? "An agent decides in your place when other agents ask you something. Change it under AI Governance, Policy, \"Deciding in your place\"."
          : "No agent decides in your place: everything agents ask you waits for you."}
      </p>
      {save.error && <p role="alert" className="text-sm text-destructive">{describeError(save.error).body}</p>}
    </div>
  );
}

/** Governance requests with their apply buttons, links and outcome details. */
export function GovernanceRequestsPanel({ companyId, companyPrefix, current }: {
  companyId: string; companyPrefix: string; current: GovernancePolicyRevision;
}) {
  const client = useQueryClient();
  const requests = useQuery({ queryKey: ["governance", companyId, "requests"], queryFn: () => governanceApi.requests(companyId) });
  const apply = useMutation({
    mutationFn: (id: string) => governanceApi.applyRequest(companyId, id),
    onSettled: (_data, _error, id) =>
      invalidateAfterGovernanceApply(client, companyId, requests.data?.find(item => item.id === id)),
  });
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Governance requests">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Governance requests</h3>
        <Button size="sm" variant="outline" onClick={() => void requests.refetch()}>Refresh requests</Button>
      </div>
      {requests.isPending && <p role="status" className="text-sm text-muted-foreground">Loading requests…</p>}
      {requests.error && <p role="alert" className="text-sm text-destructive">{describeError(requests.error).body}</p>}
      {apply.error && <p role="alert" className="text-sm text-destructive">{describeError(apply.error).body}</p>}
      {requests.data?.length === 0 && <p className="text-sm text-muted-foreground">No governance requests.</p>}
      <div className="flex min-w-0 flex-col gap-3 max-h-[60vh] overflow-y-auto overscroll-contain pr-2 lg:max-h-[calc(100vh-18rem)]" role="list" aria-label="Request list" tabIndex={0}>
      {requests.data?.map(item => (
        <div key={item.id} role="listitem" className="flex flex-wrap items-center gap-2 border-b border-border pb-2 text-sm last:border-b-0">
          <span className="font-medium">{REQUEST_LABELS[item.action]}</span>
          <GovernanceStateChip state={item.state} />
          {item.appliedBy?.type === "system" && <span className="text-muted-foreground">applied by policy</span>}
          {item.origin === "system" && <span className="text-muted-foreground">governance recommendation</span>}
          {item.target.type === "routine" && (
            <Link className="underline" to={`/${companyPrefix}/routines/${item.target.id}`}>View routine</Link>
          )}
          {item.target.type === "agent" && (
            <Link className="underline" to={`/${companyPrefix}/agents/${item.target.id}`}>View agent</Link>
          )}
          {item.issueId && <Link className="underline" to={`/${companyPrefix}/issues/${item.issueId}`}>
            {item.action === "issue_transfer" ? "View task" : "View affected task"}
          </Link>}
          {item.approvalId && <Link className="underline" to={`/${companyPrefix}/approvals/${item.approvalId}`}>Open approval</Link>}
          {item.state === "authorized" && !current.policy.emergencyStop && (
            <Button size="sm" variant="outline" disabled={apply.isPending} onClick={() => apply.mutate(item.id)}>
              Apply approved request
            </Button>
          )}
          {item.state === "awaiting_owner" && (
            <Button size="sm" variant="outline" disabled={apply.isPending} onClick={() => apply.mutate(item.id)}>
              Apply recommendation
            </Button>
          )}
          {item.state === "succeeded" && item.target.type === "routine" && item.preRevisionId && (
            <span className="w-full text-xs text-muted-foreground">
              To undo, restore revision <span className="font-mono">{item.preRevisionId.slice(0, 8)}</span> in the{" "}
              <Link className="underline" to={`/${companyPrefix}/routines/${item.target.id}`}>routine's revision history</Link>.
              Check that no newer revision exists first.
            </span>
          )}
          {item.state === "succeeded" && item.target.type === "agent" && item.action !== "worker_hire" && item.action !== "agent_delete" && (
            <GovernanceRetirementResult item={item} companyPrefix={companyPrefix} />
          )}
          {item.action === "worker_hire" && <GovernanceWorkerHire item={item} companyPrefix={companyPrefix} />}
          {(item.action === "agent_set_model" || item.action === "agent_set_skills") && (
            <GovernanceAgentChange item={item} companyPrefix={companyPrefix} />
          )}
          <GovernanceRequestDetails item={item} currentRevision={current.revision} companyPrefix={companyPrefix} />
        </div>
      ))}
      </div>
    </section>
  );
}

const STATE_TONES: Record<string, string> = {
  succeeded: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400",
  authorized: "bg-sky-500/10 text-sky-700 dark:text-sky-400",
  awaiting_owner: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  awaiting_approval: "bg-amber-500/10 text-amber-700 dark:text-amber-400",
  rejected: "bg-destructive/10 text-destructive",
};

/** A request state as a small colored chip. */
export function GovernanceStateChip({ state }: { state: string }) {
  return (
    <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${STATE_TONES[state] ?? "bg-muted text-muted-foreground"}`}>
      {state.replaceAll("_", " ")}
    </span>
  );
}

/** Provider recovery incidents with the owner's cancel action. */
export function GovernanceRecoveryPanel({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const client = useQueryClient();
  const recoveryKey = ["governance", companyId, "recovery"];
  const recovery = useQuery({ queryKey: recoveryKey, queryFn: () => governanceApi.recovery(companyId) });
  const cancel = useMutation({
    mutationFn: (id: string) => governanceApi.cancelRecovery(companyId, id),
    onSettled: () => client.invalidateQueries({ queryKey: recoveryKey }),
  });
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Runtime recovery">
      <h3 className="text-sm font-semibold">Runtime recovery</h3>
      {cancel.error && <p role="alert" className="text-sm text-destructive">{describeError(cancel.error).body}</p>}
      {recovery.isPending && <p role="status" className="text-sm text-muted-foreground">Loading incidents…</p>}
      {recovery.error && <p role="alert" className="text-sm text-destructive">{describeError(recovery.error).body}</p>}
      {recovery.data?.length === 0 && <p className="text-sm text-muted-foreground">No provider recovery incidents.</p>}
      {!!recovery.data?.length && (
        <ul className="flex flex-col gap-3">
          {recovery.data.map(incident => (
            <li key={incident.id} className="flex flex-col gap-1 border-b border-border pb-3 text-sm last:border-b-0">
              <Link className="w-fit font-medium underline underline-offset-2" to={`/${companyPrefix}/issues/${incident.issueId}`}>
                View affected task
              </Link>
              <span>{incident.nextAction}</span>
              <span className="text-muted-foreground">
                {incident.resetAt
                  ? `${incident.resetSource === "estimated" ? "Estimated" : "Provider"} reset ${formatDateTime(incident.resetAt, { includeTimeZone: true })}`
                  : "Reset time unavailable"}
              </span>
              <GovernanceRecoveryIncidentDetails incident={incident} companyPrefix={companyPrefix} />
              {incident.automatic && incident.state === "active" && (
                <Button className="w-fit" size="sm" variant="outline" disabled={cancel.isPending}
                  onClick={() => cancel.mutate(incident.id)}>
                  Cancel automatic retry
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * The settings entry: the owner's direct controls and a way into the AI Governance page, where everything else
 * (requests, recovery, objectives, organization, policy editing, history) lives.
 */
export function GovernanceSettingsSection({ companyId }: { companyId: string; companyPrefix: string }) {
  const policyQuery = useGovernancePolicy(companyId);
  const current = policyQuery.data;
  const enabled = Boolean(current && current.policy.mode !== "disabled");

  if (policyQuery.error instanceof ApiError && policyQuery.error.status === 403) return null;
  if (!current && !policyQuery.error) return null;

  return (
    <section id="ai-governance" className="flex min-w-0 max-w-2xl flex-col gap-3" aria-label="AI governance">
      <h2 className="text-sm font-semibold">AI governance</h2>
      {policyQuery.error && <p role="alert" className="text-sm text-destructive">{describeError(policyQuery.error).body}</p>}
      {current && <GovernanceControls companyId={companyId} current={current} />}
      {current && (
        <CompanyLink to="/governance"
          className="flex items-center gap-3 rounded-lg border border-border p-3 text-sm no-underline text-inherit transition-colors hover:bg-accent/50">
          <ShieldCheck className="h-5 w-5 shrink-0 text-muted-foreground" />
          <span className="flex min-w-0 flex-1 flex-col">
            <span className="font-medium">{enabled ? "Open AI Governance" : "Set up AI Governance"}</span>
            <span className="text-muted-foreground">
              {enabled
                ? "Requests, recovery, objectives, organization, policy and history on one page. It is also in the sidebar."
                : "Prepare a policy and pick a mode. Once a mode other than Disabled is saved, AI Governance appears in the sidebar."}
            </span>
          </span>
          <ArrowRight className="h-4 w-4 shrink-0 text-muted-foreground" />
        </CompanyLink>
      )}
    </section>
  );
}
