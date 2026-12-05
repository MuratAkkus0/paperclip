import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { GovernancePolicy } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/utils";

export function GovernanceSettingsSection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const client = useQueryClient();
  const policyKey = ["governance", companyId, "policy"];
  const recoveryKey = ["governance", companyId, "recovery"];
  const policyQuery = useQuery({
    queryKey: policyKey, queryFn: () => governanceApi.get(companyId),
    retry: (attempt, error) => !(error instanceof ApiError && error.status === 403) && attempt < 2,
  });
  const current = policyQuery.data;
  const isObserving = current?.policy.mode === "observe";
  const recovery = useQuery({
    queryKey: recoveryKey, queryFn: () => governanceApi.recovery(companyId), enabled: isObserving,
  });
  const save = useMutation({
    mutationFn: ({ revision, policy }: { revision: number; policy: GovernancePolicy }) =>
      governanceApi.save(companyId, revision, policy),
    onSuccess: saved => { client.setQueryData(policyKey, saved); },
    onError: () => client.invalidateQueries({ queryKey: policyKey }),
  });
  const cancel = useMutation({
    mutationFn: (id: string) => governanceApi.cancelRecovery(companyId, id),
    onSettled: () => client.invalidateQueries({ queryKey: recoveryKey }),
  });

  if (policyQuery.error instanceof ApiError && policyQuery.error.status === 403) return null;
  if (!current && !policyQuery.error) return null;

  return (
    <section className="flex min-w-0 max-w-2xl flex-col gap-3" aria-label="AI governance">
      <h2 className="text-sm font-semibold">AI governance</h2>
      {policyQuery.error && <p role="alert" className="text-sm text-destructive">{describeError(policyQuery.error).body}</p>}
      {current && (
        <>
          <p className="text-sm text-muted-foreground">
            {isObserving ? "Observe mode shows native provider recovery activity." : "Governance is disabled for this company."}
          </p>
          <div className="flex items-center justify-between gap-2">
            {current.revision > 0 && <span className="font-mono text-xs text-muted-foreground">Revision {current.revision}</span>}
            <Button className="ml-auto" variant={isObserving ? "outline" : "default"} disabled={save.isPending}
              onClick={() => save.mutate({ revision: current.revision, policy: {
                ...current.policy, mode: isObserving ? "disabled" : "observe",
              } })}>
              {isObserving ? "Disable governance" : "Enable Observe"}
            </Button>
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
          {save.error && <p role="alert" className="text-sm text-destructive">{describeError(save.error).body}</p>}
        </>
      )}
      {isObserving && (
        <>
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
