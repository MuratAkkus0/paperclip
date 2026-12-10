import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Briefcase, Network, ShieldCheck, UserCheck, UserMinus, Users } from "lucide-react";
import {
  governanceHireDisabledReason, type GovernanceCapability, type GovernanceCoverageAction, type GovernancePolicyRevision,
  type GovernanceRetirement, type GovernanceRetirementState,
} from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { queryKeys } from "@/lib/queryKeys";
import { formatCents, formatDateTime } from "@/lib/utils";
import { MetricCard } from "./MetricCard";
import { GovernanceAgentsTable, agentState } from "./GovernanceAgentsTable";
import { Disclosure, EmptyNote, ErrorBanner, QueryState, SearchBox, StatusChip, TabBlock } from "./GovernanceTabParts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ENFORCEMENT: Record<GovernanceCoverageAction["enforcement"], { label: string; color: "green" | "blue" | "red" }> = {
  server_boundary: { label: "Enforced by the server", color: "green" },
  approval_gated: { label: "Needs approval", color: "blue" },
  not_covered: { label: "Not covered", color: "red" },
};

const RETIREMENT_COPY: Record<GovernanceRetirementState, { label: string; hint: string }> = {
  retiring: { label: "Retiring", hint: "Finishing its open work, gets nothing new" },
  retired: { label: "Retired", hint: "No open work left, gets nothing new" },
  reinstated: { label: "Reinstated", hint: "Back to normal" },
};

const COVERAGE_COPY = {
  covered: { label: "Covered", color: "green" },
  single: { label: "One agent only", color: "amber" },
  uncovered: { label: "Not covered", color: "red" },
} as const;

function openTasksText(row: GovernanceRetirement) {
  if (row.openIssues === null) return null;
  if (row.openIssues.total === 0) return "No open tasks";
  const detail = Object.entries(row.openIssues.byStatus).filter(([, count]) => count > 0)
    .map(([status, count]) => `${count} ${status.replaceAll("_", " ")}`).join(", ");
  return `${row.openIssues.total} open ${row.openIssues.total === 1 ? "task" : "tasks"} (${detail})`;
}

function RetirementRow({ row, companyPrefix, onReinstate, busy }: {
  row: GovernanceRetirement; companyPrefix: string; onReinstate: (id: string) => void; busy: boolean;
}) {
  const name = row.agentName ?? row.agentId.slice(0, 8);
  const copy = RETIREMENT_COPY[row.state];
  const tasks = openTasksText(row);
  return (
    <li className="flex flex-wrap items-start justify-between gap-3 py-3 first:pt-0 last:pb-0">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex flex-wrap items-center gap-2">
          <Link className="truncate font-medium underline-offset-2 hover:underline" to={`/${companyPrefix}/agents/${row.agentId}`}>{name}</Link>
          <StatusChip color={row.state === "retiring" ? "amber" : "gray"}>{copy.label}</StatusChip>
        </div>
        <p className="text-sm text-muted-foreground">{row.reason}</p>
        <p className="text-xs text-muted-foreground">
          {copy.hint}.{tasks && ` ${tasks}.`} {row.routinesPaused} {row.routinesPaused === 1 ? "routine" : "routines"} paused.
          {" "}{row.state === "reinstated" ? "Reinstated" : "Since"} {formatDateTime(row.reinstatedAt ?? row.retiredAt ?? row.appliedAt)}.
        </p>
      </div>
      {row.state !== "reinstated" && (
        <Button size="sm" variant="outline" type="button" disabled={busy} aria-label={`Reinstate ${name}`} onClick={() => onReinstate(row.id)}>
          Reinstate
        </Button>
      )}
    </li>
  );
}

/** Edits the policy's list of agents governance refuses to retire. */
function ProtectedAgents({ companyId, current }: { companyId: string; current: GovernancePolicyRevision }) {
  const client = useQueryClient();
  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const [selected, setSelected] = useState<string[] | null>(null);
  const [search, setSearch] = useState("");
  const protectedIds = selected ?? current.policy.protectedAgentIds ?? [];
  const companyAgents = (agents.data ?? []).filter(agent => agent.status !== "terminated");
  const knownIds = new Set((agents.data ?? []).map(agent => agent.id));
  const invalid = protectedIds.filter(id => !UUID.test(id) || (agents.data && !knownIds.has(id)));
  const visible = companyAgents.filter(agent => agent.name.toLowerCase().includes(search.trim().toLowerCase()));
  const save = useMutation({
    mutationFn: () => {
      const { protectedAgentIds: _previous, ...policy } = current.policy;
      return governanceApi.save(companyId, current.revision, protectedIds.length ? { ...policy, protectedAgentIds: protectedIds } : policy);
    },
    onSuccess: saved => {
      client.setQueryData(["governance", companyId, "policy"], saved);
      setSelected(null);
      void client.invalidateQueries({ queryKey: ["governance", companyId, "requests"] });
    },
  });
  const dirty = selected !== null;
  return (
    <TabBlock title="Protected agents" icon={ShieldCheck} count={protectedIds.length}
      description="Governance refuses to retire these agents. Built-in agents, objective planners and the last agent that can run work are always protected.">
      {invalid.length > 0 && (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">
          Some protected entries are not agents of this company. Remove them before saving.
          <Button size="sm" variant="outline" type="button" onClick={() => setSelected(protectedIds.filter(id => !invalid.includes(id)))}>
            Remove unknown entries
          </Button>
        </div>
      )}
      <Disclosure title="Choose protected agents" hint={dirty ? "Unsaved changes" : undefined}>
        <QueryState what="agents" isPending={agents.isPending} hasData={agents.data !== undefined} error={agents.error} onRetry={() => void agents.refetch()}>
          <div className="flex flex-col gap-3">
            <SearchBox value={search} onChange={setSearch} label="Search agents to protect" placeholder="Search agents" />
            <ul className="grid gap-x-4 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
              {visible.map(agent => (
                <li key={agent.id}>
                  <label className="flex min-w-0 cursor-pointer items-center gap-2 text-sm">
                    <Checkbox checked={protectedIds.includes(agent.id)} disabled={save.isPending}
                      onCheckedChange={checked => setSelected(checked === true
                        ? [...protectedIds, agent.id] : protectedIds.filter(id => id !== agent.id))} />
                    <span className="truncate" title={agent.name}>{agent.name}</span>
                  </label>
                </li>
              ))}
            </ul>
            {visible.length === 0 && <p className="text-sm text-muted-foreground">No agent matches your search.</p>}
            {dirty && (
              <div className="flex gap-2">
                <Button size="sm" type="button" disabled={save.isPending || invalid.length > 0} onClick={() => save.mutate()}>Save protected agents</Button>
                <Button size="sm" variant="outline" type="button" disabled={save.isPending} onClick={() => setSelected(null)}>Discard</Button>
              </div>
            )}
            {save.error && <p role="alert" className="text-sm text-destructive">{describeError(save.error).body}</p>}
          </div>
        </QueryState>
      </Disclosure>
    </TabBlock>
  );
}

/**
 * Organization: who the agents are, which need the owner, whether the required functions are covered,
 * how hiring is limited and how far governance reaches. Owner-only like the rest of governance.
 */
export function GovernanceOrganizationTab({ companyId, companyPrefix, current }: {
  companyId: string; companyPrefix: string; current: GovernancePolicyRevision;
}) {
  const client = useQueryClient();
  const retirements = useQuery({ queryKey: ["governance", companyId, "retirements"], queryFn: () => governanceApi.retirements(companyId) });
  const capabilities = useQuery({ queryKey: ["governance", companyId, "capabilities"], queryFn: () => governanceApi.capabilities(companyId) });
  const reinstate = useMutation({
    mutationFn: (retirementId: string) => governanceApi.reinstateRetirement(companyId, retirementId),
    onSuccess: () => {
      void client.invalidateQueries({ queryKey: ["governance", companyId, "retirements"] });
      void client.invalidateQueries({ queryKey: ["governance", companyId, "capabilities"] });
      void client.invalidateQueries({ queryKey: ["governance", companyId, "requests"] });
    },
  });

  const agents: GovernanceCapability[] | undefined = capabilities.data?.agents;
  const coverage = capabilities.data?.coverage;
  const retirementRows = retirements.data;
  const openRetirements = useMemo(() => (retirementRows ?? []).filter(row => row.state !== "reinstated"), [retirementRows]);
  const pastRetirements = useMemo(() => (retirementRows ?? []).filter(row => row.state === "reinstated"), [retirementRows]);
  const retirementByAgent = useMemo(
    () => new Map(openRetirements.map(row => [row.agentId, row.state] as const)), [openRetirements]);
  const protectedIds = useMemo(() => new Set(current.policy.protectedAgentIds ?? []), [current.policy.protectedAgentIds]);
  const nameById = useMemo(() => new Map((agents ?? []).map(agent => [agent.agentId, agent.name] as const)), [agents]);

  const hireDisabled = governanceHireDisabledReason(current.policy);
  const hire = current.policy.hire;
  const required = coverage?.requiredCoverage;
  const notCovered = required?.filter(entry => entry.status === "uncovered") ?? [];
  const troubled = (agents ?? []).filter(agent => !retirementByAgent.has(agent.agentId) && (agent.status === "error" || agent.status === "paused"));
  const counts = {
    agents: agents?.filter(agent => agent.status !== "terminated").length,
    paused: agents?.filter(agent => agent.status === "paused").length ?? 0,
    errors: agents?.filter(agent => agent.status === "error").length ?? 0,
    retiring: retirementRows ? openRetirements.filter(row => row.state === "retiring").length : undefined,
    retired: retirementRows ? openRetirements.filter(row => row.state === "retired").length : undefined,
  };
  // Without capabilities, coverage and agent status are unknown: never claim that nothing needs attention.
  const statusUnknown = capabilities.data === undefined && !!capabilities.error;
  const attentionCount = openRetirements.length + notCovered.length + troubled.length + (coverage && !coverage.workerCreationGoverned ? 1 : 0);
  const attentionLoading = retirements.isPending || capabilities.isPending;

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6" role="group" aria-label="Organization at a glance">
        <MetricCard appearance="card" icon={Users} value={counts.agents ?? "—"} label="Agents"
          description={agents ? `${counts.paused} paused, ${counts.errors} with errors` : "Not loaded"} />
        <MetricCard appearance="card" icon={UserMinus} value={counts.retiring ?? "—"} label="Retiring"
          description="Finishing open work" />
        <MetricCard appearance="card" icon={UserMinus} value={counts.retired ?? "—"} label="Retired"
          description="Gets no new work" />
        <MetricCard appearance="card" icon={ShieldCheck} value={protectedIds.size} label="Protected"
          description="Plus built-in agents" />
        <MetricCard appearance="card" icon={Network}
          value={required ? `${required.filter(entry => entry.status !== "uncovered").length}/${required.length}` : "—"}
          label="Functions covered"
          description={required ? `${notCovered.length} not covered, ${required.filter(entry => entry.status === "single").length} single`
            : capabilities.isPending ? "Not loaded" : "No required functions set"} />
        <MetricCard appearance="card" icon={Briefcase} value={hireDisabled || !hire ? "Off" : hire.maxActiveGovernedWorkers}
          label="Hire limit"
          description={hireDisabled || !hire ? "No governed hiring" : "Workers at most; use not reported"} />
      </div>

      <TabBlock title="Needs your attention" icon={UserCheck} count={attentionLoading || statusUnknown ? undefined : attentionCount}
        description="Agents being retired, functions nobody covers and agents that are stuck. Act on them here.">
        <QueryState what="retirements" isPending={retirements.isPending} hasData={retirements.data !== undefined} error={retirements.error} onRetry={() => void retirements.refetch()}>
          {statusUnknown && <ErrorBanner what="agent status and coverage" error={capabilities.error} onRetry={() => void capabilities.refetch()} />}
          {coverage && !coverage.workerCreationGoverned && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 text-destructive">
                Worker creation is not governed. Agents allowed to create agents can add workers without your approval.
              </span>
              <Button size="sm" variant="outline" asChild>
                <Link to={`/${companyPrefix}/company/settings#ai-governance`}>Open company settings</Link>
              </Button>
            </div>
          )}
          {notCovered.length > 0 && (
            <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-destructive/40 bg-destructive/5 px-3 py-2 text-sm">
              <span className="min-w-0 flex-1 text-destructive">
                No available agent covers: {notCovered.map(entry => entry.label).join(", ")}.
              </span>
              <Button size="sm" variant="outline" asChild>
                <Link to={`/${companyPrefix}/governance?tab=policy`}>Review in Policy</Link>
              </Button>
            </div>
          )}
          {openRetirements.length > 0 && (
            <ul className="flex flex-col divide-y divide-border" aria-label="Agents being retired">
              {openRetirements.map(row => (
                <RetirementRow key={row.id} row={row} companyPrefix={companyPrefix} busy={reinstate.isPending}
                  onReinstate={id => reinstate.mutate(id)} />
              ))}
            </ul>
          )}
          {troubled.length > 0 && (
            <ul className="flex flex-col divide-y divide-border" aria-label="Agents that are stuck">
              {troubled.map(agent => {
                const state = agentState(agent, undefined);
                return (
                  <li key={agent.agentId} className="flex flex-wrap items-center justify-between gap-2 py-2 first:pt-0 last:pb-0">
                    <span className="flex min-w-0 items-center gap-2">
                      <span className="truncate font-medium" title={agent.name}>{agent.name}</span>
                      <StatusChip color={state.color}>{state.label}</StatusChip>
                      {agent.pauseReason && <span className="text-xs text-muted-foreground">{agent.pauseReason.replaceAll("_", " ")}</span>}
                    </span>
                    <Button size="sm" variant="outline" asChild>
                      <Link to={`/${companyPrefix}/agents/${agent.agentId}`} aria-label={`Open ${agent.name}`}>Open agent</Link>
                    </Button>
                  </li>
                );
              })}
            </ul>
          )}
          {reinstate.error && <p role="alert" className="text-sm text-destructive">{describeError(reinstate.error).body}</p>}
          {!attentionLoading && !statusUnknown && attentionCount === 0 && (
            <EmptyNote>
              Nothing needs you right now. Agents show up here when one is being retired (an agent or its manager proposes it and you approve,
              or your policy applies it), when a required function loses its last agent, or when an agent is paused or in error.
            </EmptyNote>
          )}
          {pastRetirements.length > 0 && (
            <Disclosure title="Reinstated agents" hint={`${pastRetirements.length}`}>
              <ul className="flex flex-col divide-y divide-border" aria-label="Reinstated agents">
                {pastRetirements.map(row => (
                  <RetirementRow key={row.id} row={row} companyPrefix={companyPrefix} busy={reinstate.isPending} onReinstate={id => reinstate.mutate(id)} />
                ))}
              </ul>
            </Disclosure>
          )}
        </QueryState>
      </TabBlock>

      <TabBlock title="Your agents" icon={Users} count={agents?.length}
        description="Who is on the team, what each runs on and what it has done in the last 30 days. Names open the agent.">
        <QueryState what="agents" isPending={capabilities.isPending} hasData={capabilities.data !== undefined} error={capabilities.error} onRetry={() => void capabilities.refetch()}>
          {agents && agents.length === 0 ? (
            <EmptyNote>No agents yet. Hire agents from the Agents page and they will be listed here with their model, skills and cost.</EmptyNote>
          ) : agents && (
            <GovernanceAgentsTable agents={agents} companyPrefix={companyPrefix} retirementByAgent={retirementByAgent} protectedIds={protectedIds} />
          )}
        </QueryState>
      </TabBlock>

      <div className="grid gap-4 lg:grid-cols-2">
        <TabBlock title="Required functions" icon={Network}
          description="Jobs your company must always have someone for. Governance refuses to retire the last agent that covers one.">
          <QueryState what="required functions" isPending={capabilities.isPending} hasData={capabilities.data !== undefined} error={capabilities.error} onRetry={() => void capabilities.refetch()}>
            {!required || required.length === 0 ? (
              <EmptyNote>No required functions are set. Add them in the Policy tab to stop governance retiring the only agent for a job.</EmptyNote>
            ) : (
              <ul className="flex flex-col divide-y divide-border">
                {required.map(entry => (
                  <li key={entry.label} className="flex flex-col gap-1 py-2 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-medium">{entry.label}</span>
                      <StatusChip color={COVERAGE_COPY[entry.status].color}>{COVERAGE_COPY[entry.status].label}</StatusChip>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {entry.coveringAgentIds.length === 0 ? "No available agent does this job."
                        : entry.coveringAgentIds.map((id, index) => (
                          <span key={id}>{index > 0 && ", "}
                            <Link className="underline underline-offset-2" to={`/${companyPrefix}/agents/${id}`}>{nameById.get(id) ?? id.slice(0, 8)}</Link>
                          </span>
                        ))}
                      {entry.status === "single" && " Cannot be retired."}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </QueryState>
        </TabBlock>

        <TabBlock title="Hiring" icon={Briefcase}
          description="Limits for agents that hire new workers under governance. Each hire still needs your hire approval.">
          {hireDisabled || !hire ? (
            <EmptyNote>
              {hireDisabled === "catalog"
                ? "Governed hiring is off: it also needs the model and skill catalog (used for experiments). Set it in the Policy tab."
                : "Governed hiring is off: set a worker limit above 0 with at least one adapter and role in the Policy tab."}
            </EmptyNote>
          ) : (
            <dl className="grid grid-cols-2 gap-x-4 gap-y-1.5 text-sm">
              <dt className="text-muted-foreground">Governed workers</dt><dd>Up to {hire.maxActiveGovernedWorkers} active</dd>
              <dt className="text-muted-foreground">New hires per day</dt><dd>{hire.maxHiresPerDay ?? 1}</dd>
              <dt className="text-muted-foreground">Budget per worker</dt><dd>{formatCents(hire.maxMonthlyBudgetCents)} per month at most</dd>
              <dt className="text-muted-foreground">Adapters</dt><dd className="break-words">{hire.allowedAdapterTypes.join(", ")}</dd>
              <dt className="text-muted-foreground">Roles</dt><dd className="break-words">{hire.allowedRoles.join(", ")}</dd>
            </dl>
          )}
          <p className="text-xs text-muted-foreground">How many governed workers are active right now is not reported by the server.</p>
        </TabBlock>
      </div>

      <ProtectedAgents companyId={companyId} current={current} />

      <TabBlock title="How far governance reaches" icon={ShieldCheck}
        description="Which actions governance controls, and the paths that still go around it.">
        <QueryState what="governance coverage" isPending={capabilities.isPending} hasData={capabilities.data !== undefined} error={capabilities.error} onRetry={() => void capabilities.refetch()}>
          {coverage && (
            <Disclosure title="Show every governed action"
              hint={`${coverage.actions.filter(action => action.enforcement !== "not_covered").length} of ${coverage.actions.length} covered`}>
              <ul className="flex flex-col divide-y divide-border">
                {coverage.actions.map(action => (
                  <li key={action.key} className="flex flex-col gap-1 py-2 first:pt-0 last:pb-0">
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                      <span className="font-medium">{action.label}</span>
                      <StatusChip color={ENFORCEMENT[action.enforcement].color}>{ENFORCEMENT[action.enforcement].label}</StatusChip>
                    </div>
                    <p className="text-xs text-muted-foreground">{action.detail}</p>
                    <p className="text-xs">
                      <span className="text-muted-foreground">Ways around it: </span>
                      {action.bypasses.length === 0 ? <span className="text-muted-foreground">none known</span> : action.bypasses.join("; ")}
                    </p>
                  </li>
                ))}
              </ul>
            </Disclosure>
          )}
        </QueryState>
      </TabBlock>
    </div>
  );
}
