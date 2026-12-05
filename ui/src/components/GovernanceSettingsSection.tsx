import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { GovernancePolicy } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { NativeSelect } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/utils";
import { GovernanceObjectivesSection } from "./GovernanceObjectivesSection";
import { GovernanceCapabilitiesSection, GovernanceStarterRoutinesSection, GovernanceSummarySection } from "./GovernancePhase2Sections";

export function GovernanceSettingsSection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const client = useQueryClient();
  const policyKey = ["governance", companyId, "policy"];
  const recoveryKey = ["governance", companyId, "recovery"];
  const policyQuery = useQuery({
    queryKey: policyKey, queryFn: () => governanceApi.get(companyId),
    retry: (attempt, error) => !(error instanceof ApiError && error.status === 403) && attempt < 2,
  });
  const current = policyQuery.data;
  const enabled = Boolean(current && current.policy.mode !== "disabled");
  const recovery = useQuery({
    queryKey: recoveryKey, queryFn: () => governanceApi.recovery(companyId), enabled,
  });
  const save = useMutation({
    mutationFn: ({ revision, policy }: { revision: number; policy: GovernancePolicy }) =>
      governanceApi.save(companyId, revision, policy),
    onSuccess: saved => { client.setQueryData(policyKey, saved); void client.invalidateQueries({ queryKey: ["governance", companyId, "requests"] }); },
    onError: () => client.invalidateQueries({ queryKey: policyKey }),
  });
  const cancel = useMutation({
    mutationFn: (id: string) => governanceApi.cancelRecovery(companyId, id),
    onSettled: () => client.invalidateQueries({ queryKey: recoveryKey }),
  });

  const requestsKey = ["governance", companyId, "requests"];
  const requests = useQuery({ queryKey: requestsKey, queryFn: () => governanceApi.requests(companyId), enabled });
  const apply = useMutation({
    mutationFn: (id: string) => governanceApi.applyRequest(companyId, id),
    onSettled: async () => {
      await Promise.all([client.invalidateQueries({ queryKey: requestsKey }), client.invalidateQueries({ queryKey: recoveryKey })]);
    },
  });

  if (policyQuery.error instanceof ApiError && policyQuery.error.status === 403) return null;
  if (!current && !policyQuery.error) return null;

  return (
    <section className="flex min-w-0 max-w-2xl flex-col gap-3" aria-label="AI governance">
      <h2 className="text-sm font-semibold">AI governance</h2>
      {policyQuery.error && <p role="alert" className="text-sm text-destructive">{describeError(policyQuery.error).body}</p>}
      {current && (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-sm">
              Mode
              <NativeSelect aria-label="Governance mode" value={current.policy.mode} disabled={save.isPending}
                onChange={event => save.mutate({ revision: current.revision, policy: {
                  ...current.policy, mode: event.target.value as GovernancePolicy["mode"],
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
                  ? `Automatic recovery waits ${current.policy.recovery.graceSeconds} seconds after reset and allows ${current.policy.recovery.dailyLimit} requests per UTC day.`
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
          {save.error && <p role="alert" className="text-sm text-destructive">{describeError(save.error).body}</p>}
          <GovernanceStarterRoutinesSection companyId={companyId} companyPrefix={companyPrefix} />
        </>
      )}
      {enabled && (
        <>
          <GovernanceSummarySection companyId={companyId} companyPrefix={companyPrefix} />
          <GovernanceCapabilitiesSection companyId={companyId} companyPrefix={companyPrefix} />
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-sm font-semibold">Governance requests</h3>
            <Button size="sm" variant="outline" onClick={() => void requests.refetch()}>Refresh requests</Button>
          </div>
          {requests.error && <p role="alert" className="text-sm text-destructive">{describeError(requests.error).body}</p>}
          {apply.error && <p role="alert" className="text-sm text-destructive">{describeError(apply.error).body}</p>}
          {requests.data?.length === 0 && <p className="text-sm text-muted-foreground">No governance requests.</p>}
          {requests.data?.map(item => (
            <div key={item.id} className="flex flex-wrap items-center gap-2 border-b border-border pb-2 text-sm">
              <span>Cancel automatic retry</span>
              <span className="text-muted-foreground">{item.state.replaceAll("_", " ")}</span>
              <Link className="underline" to={`/${companyPrefix}/issues/${item.issueId}`}>View affected task</Link>
              {item.approvalId && <Link className="underline" to={`/${companyPrefix}/approvals/${item.approvalId}`}>Open approval</Link>}
              {item.state === "authorized" && !current?.policy.emergencyStop && (
                <Button size="sm" variant="outline" disabled={apply.isPending} onClick={() => apply.mutate(item.id)}>
                  Apply approved cancellation
                </Button>
              )}
            </div>
          ))}
          <GovernanceObjectivesSection companyId={companyId} companyPrefix={companyPrefix} />
          <h3 className="text-sm font-semibold">Runtime recovery</h3>
          {cancel.error && <p role="alert" className="text-sm text-destructive">{describeError(cancel.error).body}</p>}
          {recovery.isPending && <p role="status" className="text-sm text-muted-foreground">Loading incidents…</p>}
          {recovery.error && <p role="alert" className="text-sm text-destructive">{describeError(recovery.error).body}</p>}
          {recovery.data?.length === 0 && <p className="text-sm text-muted-foreground">No provider recovery incidents.</p>}
          {!!recovery.data?.length && (
            <ul className="flex flex-col gap-3">
              {recovery.data.map(incident => (
                <li key={incident.id} className="flex flex-col gap-1 border-b border-border pb-3 text-sm">
                  <Link className="w-fit font-medium underline underline-offset-2" to={`/${companyPrefix}/issues/${incident.issueId}`}>
                    View affected task
                  </Link>
                  <span>{incident.nextAction}</span>
                  <span className="text-muted-foreground">
                    {incident.resetAt
                      ? `${incident.resetSource === "estimated" ? "Estimated" : "Provider"} reset ${formatDateTime(incident.resetAt, { includeTimeZone: true })}`
                      : "Reset time unavailable"}
                  </span>
                  {incident.retryState && <span className="text-muted-foreground">Retry {incident.retryState.replaceAll("_", " ")}</span>}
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
        </>
      )}
    </section>
  );
}
