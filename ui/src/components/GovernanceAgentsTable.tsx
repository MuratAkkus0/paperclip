import { useMemo, useState } from "react";
import { Link } from "react-router-dom";
import type { GovernanceCapability, GovernanceRetirementState } from "@paperclipai/shared";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import type { BrandChipColor } from "@/lib/status-colors";
import { formatCents } from "@/lib/utils";
import { EmptyNote, FilterChips, SearchBox, StatusChip, TableScroll, Unknown, thClass, thRightClass } from "./GovernanceTabParts";

type Filter = "all" | "attention" | "protected" | "retiring";
type Sort = "attention" | "name" | "tasks" | "runs" | "cost";

const COLLAPSED_ROWS = 12;

const TIMER_LABELS: Record<GovernanceCapability["timerHeartbeat"]["classification"], string> = {
  idle_llm_risk: "Risk: wakes on a timer with no work",
  timer_guarded: "Timer, skipped without work",
  inert_config: "Timer set, but ignored by this adapter",
  off: "Off",
};

/** The owner-facing state of one agent: a retirement beats the agent's own status. */
export function agentState(agent: GovernanceCapability, retirement: GovernanceRetirementState | undefined): { label: string; color: BrandChipColor } {
  if (retirement === "retiring") return { label: "Retiring", color: "amber" };
  if (retirement === "retired") return { label: "Retired", color: "gray" };
  if (agent.status === "error") return { label: "Error", color: "red" };
  if (agent.status === "paused") return { label: "Paused", color: "amber" };
  if (agent.status === "running") return { label: "Working", color: "blue" };
  if (agent.status === "pending_approval") return { label: "Awaiting approval", color: "violet" };
  if (agent.status === "terminated") return { label: "Terminated", color: "gray" };
  return { label: "Ready", color: "green" };
}

function needsAttention(agent: GovernanceCapability, retirement: GovernanceRetirementState | undefined) {
  return retirement === "retiring" || agent.status === "error" || agent.status === "paused"
    || agent.timerHeartbeat.classification === "idle_llm_risk" || agent.skills.some(skill => !skill.resolved);
}

function costValue(cost: GovernanceCapability["cost"]) {
  if (cost.completeness === "unknown" || cost.costCents === null) return null;
  return cost.costCents;
}

function CostCell({ cost }: { cost: GovernanceCapability["cost"] }) {
  const cents = costValue(cost);
  if (cents === null) return <Unknown />;
  if (cost.completeness === "complete") return <span>{formatCents(cents)}</span>;
  const notes = [
    cost.unpricedEventCount ? `${cost.unpricedEventCount} unpriced` : "",
    cost.unknownBillingEventCount ? `${cost.unknownBillingEventCount} with unknown billing` : "",
    cost.pendingRunCount ? `${cost.pendingRunCount} runs awaiting cost accounting` : "",
  ].filter(Boolean).join(", ");
  return <span title={`At least this much${notes ? `: ${notes}` : ""}`}><span className="text-muted-foreground">≥ </span>{formatCents(cents)}</span>;
}

/** Every agent with what it runs on, how busy it is and what it costs; searchable and filterable. */
export function GovernanceAgentsTable({ agents, companyPrefix, retirementByAgent, protectedIds }: {
  agents: GovernanceCapability[];
  companyPrefix: string;
  retirementByAgent: Map<string, GovernanceRetirementState>;
  protectedIds: Set<string>;
}) {
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("attention");
  const [expanded, setExpanded] = useState(false);

  const counts = useMemo(() => ({
    all: agents.length,
    attention: agents.filter(agent => needsAttention(agent, retirementByAgent.get(agent.agentId))).length,
    protected: agents.filter(agent => protectedIds.has(agent.agentId)).length,
    retiring: agents.filter(agent => retirementByAgent.has(agent.agentId)).length,
  }), [agents, protectedIds, retirementByAgent]);

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase();
    const filtered = agents.filter(agent => {
      const retirement = retirementByAgent.get(agent.agentId);
      if (filter === "attention" && !needsAttention(agent, retirement)) return false;
      if (filter === "protected" && !protectedIds.has(agent.agentId)) return false;
      if (filter === "retiring" && !retirement) return false;
      if (!needle) return true;
      return [agent.name, agent.model ?? "", agent.adapterType, ...agent.skills.map(skill => skill.name ?? skill.key)]
        .some(text => text.toLowerCase().includes(needle));
    });
    const byName = (a: GovernanceCapability, b: GovernanceCapability) => a.name.localeCompare(b.name);
    return [...filtered].sort((a, b) => {
      if (sort === "tasks") return b.openAssignments - a.openAssignments || byName(a, b);
      if (sort === "runs") return b.runs.sampleSize - a.runs.sampleSize || byName(a, b);
      if (sort === "cost") return (costValue(b.cost) ?? -1) - (costValue(a.cost) ?? -1) || byName(a, b);
      if (sort === "attention") {
        const flag = (agent: GovernanceCapability) => needsAttention(agent, retirementByAgent.get(agent.agentId)) ? 0 : 1;
        return flag(a) - flag(b) || byName(a, b);
      }
      return byName(a, b);
    });
  }, [agents, filter, protectedIds, query, retirementByAgent, sort]);

  const shown = expanded ? rows : rows.slice(0, COLLAPSED_ROWS);

  return (
    <div className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2">
        <SearchBox value={query} onChange={setQuery} label="Search agents" placeholder="Search by name, model or skill" />
        <label className="flex items-center gap-2 text-xs text-muted-foreground">
          Sort by
          <NativeSelect value={sort} className="h-8 w-auto py-0" onChange={event => setSort(event.target.value as Sort)}>
            <option value="attention">Needs attention first</option>
            <option value="name">Name</option>
            <option value="tasks">Most open tasks</option>
            <option value="runs">Most runs</option>
            <option value="cost">Highest cost</option>
          </NativeSelect>
        </label>
      </div>
      <FilterChips label="Filter agents" value={filter} onChange={setFilter} options={[
        { value: "all", label: "All", count: counts.all },
        { value: "attention", label: "Needs attention", count: counts.attention },
        { value: "protected", label: "Protected", count: counts.protected },
        { value: "retiring", label: "Retiring or retired", count: counts.retiring },
      ]} />
      {rows.length === 0 ? (
        <EmptyNote>No agent matches. Clear the search or pick another filter.</EmptyNote>
      ) : (
        <TableScroll>
          <table className="w-full min-w-176 text-sm">
            <caption className="sr-only">Agents, their model, skills, workload and cost over the last 30 days</caption>
            <thead>
              <tr className="border-b border-border">
                <th scope="col" className={thClass}>Agent</th>
                <th scope="col" className={thClass}>Model</th>
                <th scope="col" className={thClass}>Skills</th>
                <th scope="col" className={thRightClass}>Open tasks</th>
                <th scope="col" className={thRightClass}>Runs (30 d)</th>
                <th scope="col" className={thRightClass}>Cost (30 d)</th>
                <th scope="col" className={`${thClass} pr-0`}>Timer</th>
              </tr>
            </thead>
            <tbody>
              {shown.map(agent => {
                const state = agentState(agent, retirementByAgent.get(agent.agentId));
                const skillNames = agent.skills.map(skill => skill.name ?? skill.key);
                const unresolved = agent.skills.filter(skill => !skill.resolved).length;
                return (
                  <tr key={agent.agentId} className="border-b border-border/60 align-top last:border-b-0">
                    <td className="max-w-64 py-2 pr-3">
                      <Link className="block truncate font-medium underline-offset-2 hover:underline" title={agent.name}
                        to={`/${companyPrefix}/agents/${agent.agentId}`}>{agent.name}</Link>
                      <div className="mt-1 flex flex-wrap items-center gap-1.5">
                        <StatusChip color={state.color}>{state.label}</StatusChip>
                        {protectedIds.has(agent.agentId) && <StatusChip color="violet">Protected</StatusChip>}
                        {agent.pauseReason && <span className="text-xs text-muted-foreground">{agent.pauseReason.replaceAll("_", " ")}</span>}
                      </div>
                    </td>
                    <td className="max-w-40 py-2 pr-3">
                      {agent.model ? <span className="block truncate font-mono text-xs" title={agent.model}>{agent.model}</span> : <Unknown />}
                      <span className="block truncate text-xs text-muted-foreground" title={agent.adapterType}>{agent.adapterType}</span>
                    </td>
                    <td className="py-2 pr-3">
                      {agent.skills.length === 0 ? <span className="text-muted-foreground">None</span> : (
                        <span title={skillNames.join(", ")} className="tabular-nums">
                          {agent.skills.length} {agent.skills.length === 1 ? "skill" : "skills"}
                          {unresolved > 0 && <span className="block text-xs text-destructive">{unresolved} not found</span>}
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums">{agent.openAssignments}</td>
                    <td className="py-2 pr-3 text-right tabular-nums">
                      {agent.runs.sampleSize === 0 ? <span className="text-muted-foreground">None</span> : (
                        <span title={`${agent.runs.succeeded} succeeded, ${agent.runs.failed} failed, ${agent.runs.other} other`}>
                          {agent.runs.sampleSize}
                          {agent.runs.failed > 0 && <span className="block text-xs text-destructive">{agent.runs.failed} failed</span>}
                        </span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-right tabular-nums"><CostCell cost={agent.cost} /></td>
                    <td className="py-2 text-xs">
                      <span className={agent.timerHeartbeat.classification === "idle_llm_risk" ? "text-destructive" : "text-muted-foreground"}>
                        {TIMER_LABELS[agent.timerHeartbeat.classification]}
                      </span>
                      {!agent.timerHeartbeat.wellFormed && <span className="block text-muted-foreground">Settings are malformed</span>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScroll>
      )}
      {rows.length > COLLAPSED_ROWS && (
        <Button size="sm" variant="outline" className="w-fit" type="button" onClick={() => setExpanded(value => !value)}>
          {expanded ? "Show fewer" : `Show all ${rows.length} agents`}
        </Button>
      )}
      <p className="text-xs text-muted-foreground">A "≥" before a cost means at least that much: some cost events are not priced yet. Unknown means nothing was recorded, not zero.</p>
    </div>
  );
}
