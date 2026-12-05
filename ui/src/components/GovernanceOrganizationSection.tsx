import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { GovernanceCoverageAction, GovernancePolicyRevision, GovernanceRequest } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import { queryKeys } from "@/lib/queryKeys";
import { formatDateTime } from "@/lib/utils";

const enforcementLabels: Record<GovernanceCoverageAction["enforcement"], string> = {
  server_boundary: "Enforced by the server",
  approval_gated: "Needs approval when proposed",
  not_covered: "Not covered",
};

const RETIREMENT_STATES = { retiring: "Retiring", retired: "Retired", reinstated: "Reinstated" } as const;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Impact plan of an applied soft retirement or reinstatement, rendered from the request result. */
export function GovernanceRetirementResult({ item, companyPrefix }: { item: GovernanceRequest; companyPrefix: string }) {
  const result = item.result as Record<string, unknown> | null;
  if (!result) return null;
  if (item.action === "agent_soft_retire") {
    const open = result.openIssues as { total: number; byStatus: Record<string, { count: number; issueIds: string[]; truncated: boolean }> } | undefined;
    const paused = (result.routinesPaused as Array<{ routineId: string }> | undefined) ?? [];
    return (
      <div className="w-full text-xs text-muted-foreground">
        <div>{open?.total ?? 0} open tasks stay with the agent to finish. Nothing was reassigned.</div>
        {open && Object.entries(open.byStatus).filter(([, entry]) => entry.count > 0).map(([status, entry]) => (
          <div key={status}>
            {status.replaceAll("_", " ")}: {entry.count}{" "}
            {entry.issueIds.map((id, index) => (
              <span key={id}>{index > 0 && ", "}<Link className="underline" to={`/${companyPrefix}/issues/${id}`}>{id.slice(0, 8)}</Link></span>
            ))}
            {entry.truncated && " and more"}
          </div>
        ))}
        <div>
          {paused.length ? "Routines paused: " : "No active routines to pause."}
          {paused.map((routine, index) => (
            <span key={routine.routineId}>{index > 0 && ", "}
              <Link className="underline" to={`/${companyPrefix}/routines/${routine.routineId}`}>{routine.routineId.slice(0, 8)}</Link>
            </span>
          ))}
        </div>
      </div>
    );
  }
  if (item.action === "agent_reinstate") {
    const restored = (result.routinesRestored as Array<{ routineId: string }> | undefined) ?? [];
    const skipped = (result.routinesSkipped as Array<{ routineId: string; reason: string }> | undefined) ?? [];
    return (
      <div className="w-full text-xs text-muted-foreground">
        <div>New assignments are open again. {restored.length} routines resumed with schedules recomputed from now.</div>
        {skipped.length > 0 && (
          <div>
            Not resumed (changed since retirement or not assignable):{" "}
            {skipped.map((routine, index) => (
              <span key={routine.routineId}>{index > 0 && ", "}
                <Link className="underline" to={`/${companyPrefix}/routines/${routine.routineId}`}>{routine.routineId.slice(0, 8)}</Link>
                {` (${routine.reason.replaceAll("_", " ")})`}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }
  return null;
}

/**
 * Organization: soft retirements, protected agents, governance coverage and the
 * worker-creation warning. Owner-only like the rest of the governance settings.
 */
export function GovernanceOrganizationSection({ companyId, companyPrefix, current }: {
  companyId: string; companyPrefix: string; current: GovernancePolicyRevision;
}) {
  const client = useQueryClient();
  const policyKey = ["governance", companyId, "policy"];
  const retirements = useQuery({ queryKey: ["governance", companyId, "retirements"], queryFn: () => governanceApi.retirements(companyId) });
  const capabilities = useQuery({ queryKey: ["governance", companyId, "capabilities"], queryFn: () => governanceApi.capabilities(companyId) });
  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const [selected, setSelected] = useState<string[] | null>(null);
  const protectedIds = selected ?? current.policy.protectedAgentIds ?? [];
  const companyAgents = (agents.data ?? []).filter(agent => agent.status !== "terminated");
  const knownIds = new Set((agents.data ?? []).map(agent => agent.id));
  const invalid = protectedIds.filter(id => !UUID.test(id) || (agents.data && !knownIds.has(id)));
  const save = useMutation({
    mutationFn: () => {
      const { protectedAgentIds: _previous, ...policy } = current.policy;
      return governanceApi.save(companyId, current.revision, protectedIds.length ? { ...policy, protectedAgentIds: protectedIds } : policy);
    },
    onSuccess: saved => {
      client.setQueryData(policyKey, saved);
      setSelected(null);
      void client.invalidateQueries({ queryKey: ["governance", companyId, "requests"] });
    },
  });
  const reinstate = useMutation({
    mutationFn: (retirementId: string) => governanceApi.reinstateRetirement(companyId, retirementId),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["governance", companyId, "retirements"] });
      void client.invalidateQueries({ queryKey: ["governance", companyId, "requests"] });
    },
  });
  const coverage = capabilities.data?.coverage;
  const dirty = selected !== null;

  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Organization">
      <h3 className="text-sm font-semibold">Organization</h3>
      {coverage && !coverage.workerCreationGoverned && (
        <p role="alert" className="text-sm text-destructive">
          Worker creation is not governed. Agents allowed to create agents (native agents:create) can add workers without your approval.
          To change this, turn on Board approval for new agents in the company settings.
        </p>
      )}

      <h4 className="text-sm font-medium">Soft retirements</h4>
      <p className="text-sm text-muted-foreground">
        A retiring agent gets no new tasks or routines while governance is on. It keeps and can finish its open tasks; its status is never changed.
        To reinstate, use Reinstate here, or approve and apply an agent_reinstate request that the agent or its manager proposed.
        Reinstating resumes only routines nobody changed since the retirement.
      </p>
      {retirements.error && <p role="alert" className="text-sm text-destructive">{describeError(retirements.error).body}</p>}
      {retirements.data?.length === 0 && <p className="text-sm text-muted-foreground">No retirements.</p>}
      {!!retirements.data?.length && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Agent soft retirements</caption>
            <thead className="text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="py-1 pr-3 font-medium">Agent</th>
                <th scope="col" className="py-1 pr-3 font-medium">State</th>
                <th scope="col" className="py-1 pr-3 font-medium">Open tasks</th>
                <th scope="col" className="py-1 pr-3 font-medium">Routines paused</th>
                <th scope="col" className="py-1 font-medium">Since</th>
              </tr>
            </thead>
            <tbody>
              {retirements.data.map(row => (
                <tr key={row.id} className="border-t border-border align-top">
                  <td className="py-2 pr-3">
                    <Link className="underline underline-offset-2" to={`/${companyPrefix}/agents/${row.agentId}`}>{row.agentName ?? row.agentId.slice(0, 8)}</Link>
                    <div className="text-xs text-muted-foreground">{row.reason}</div>
                  </td>
                  <td className="py-2 pr-3">{RETIREMENT_STATES[row.state]}</td>
                  <td className="py-2 pr-3">
                    {row.openIssues === null ? <span className="text-muted-foreground">-</span> : row.openIssues.total}
                    {row.openIssues && row.openIssues.total > 0 && (
                      <div className="text-xs text-muted-foreground">
                        {Object.entries(row.openIssues.byStatus).map(([status, count]) => `${status.replaceAll("_", " ")} ${count}`).join(", ")}
                      </div>
                    )}
                  </td>
                  <td className="py-2 pr-3">{row.routinesPaused}</td>
                  <td className="py-2">
                    {formatDateTime(row.reinstatedAt ?? row.retiredAt ?? row.appliedAt, { includeTimeZone: true })}
                    {row.state !== "reinstated" && (
                      <Button size="sm" variant="outline" className="mt-1" disabled={reinstate.isPending}
                        onClick={() => reinstate.mutate(row.id)}>
                        Reinstate
                      </Button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {reinstate.error && <p role="alert" className="text-sm text-destructive">{describeError(reinstate.error).body}</p>}

      <h4 className="text-sm font-medium">Protected agents</h4>
      <p className="text-sm text-muted-foreground">
        Governance refuses to retire these agents. Built-in agents, objective planners and the last agent that can run work are always protected.
      </p>
      {agents.error && <p role="alert" className="text-sm text-destructive">{describeError(agents.error).body}</p>}
      <div className="flex flex-wrap gap-3">
        {companyAgents.map(agent => (
          <label key={agent.id} className="flex items-center gap-1 text-sm">
            <input type="checkbox" checked={protectedIds.includes(agent.id)} disabled={save.isPending}
              onChange={event => setSelected(event.target.checked
                ? [...protectedIds, agent.id] : protectedIds.filter(id => id !== agent.id))} />
            {agent.name}
          </label>
        ))}
      </div>
      {invalid.length > 0 && (
        <p role="alert" className="text-sm text-destructive">Some protected entries are not agents of this company. Remove them before saving.</p>
      )}
      {invalid.length > 0 && (
        <Button size="sm" variant="outline" className="w-fit" onClick={() => setSelected(protectedIds.filter(id => !invalid.includes(id)))}>
          Remove unknown entries
        </Button>
      )}
      {dirty && (
        <div className="flex gap-2">
          <Button size="sm" disabled={save.isPending || invalid.length > 0} onClick={() => save.mutate()}>Save protected agents</Button>
          <Button size="sm" variant="outline" disabled={save.isPending} onClick={() => setSelected(null)}>Discard</Button>
        </div>
      )}
      {save.error && <p role="alert" className="text-sm text-destructive">{describeError(save.error).body}</p>}

      <h4 className="text-sm font-medium">Coverage</h4>
      {capabilities.error && <p role="alert" className="text-sm text-destructive">{describeError(capabilities.error).body}</p>}
      {coverage && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Where governance is enforced</caption>
            <thead className="text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="py-1 pr-3 font-medium">Action</th>
                <th scope="col" className="py-1 pr-3 font-medium">Coverage</th>
                <th scope="col" className="py-1 font-medium">Ways around it</th>
              </tr>
            </thead>
            <tbody>
              {coverage.actions.map(action => (
                <tr key={action.key} className="border-t border-border align-top">
                  <td className="py-2 pr-3">
                    {action.label}
                    <div className="text-xs text-muted-foreground">{action.detail}</div>
                  </td>
                  <td className={`py-2 pr-3 ${action.enforcement === "not_covered" ? "text-destructive" : ""}`}>{enforcementLabels[action.enforcement]}</td>
                  <td className="py-2">
                    {action.bypasses.length === 0 ? <span className="text-muted-foreground">None known</span>
                      : action.bypasses.map(bypass => <div key={bypass}>{bypass}</div>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
