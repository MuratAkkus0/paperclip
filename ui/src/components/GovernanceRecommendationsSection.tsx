import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Lightbulb } from "lucide-react";
import type { GovernanceRecommendation } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import { queryKeys } from "@/lib/queryKeys";
import { Disclosure, EmptyNote, FilterChips, QueryState, SearchBox, StatusChip, TabBlock } from "./GovernanceTabParts";

type Filter = "all" | GovernanceRecommendation["kind"];

export function useGovernanceRecommendations(companyId: string) {
  return useQuery({ queryKey: ["governance", companyId, "recommendations"], queryFn: () => governanceApi.recommendations(companyId) });
}

const KIND_LABELS: Record<GovernanceRecommendation["kind"], string> = {
  consolidation_candidate: "Merge overlapping agents",
  specialization_candidate: "Specialize an agent",
  unused_worker: "Unused agent",
  routine_frequency: "Change a routine's schedule",
  resource_allocation: "Rebalance resources",
};

/** Recommendations the owner can act on through a request or a setting rank above plain advice. */
const viaRank = (item: GovernanceRecommendation) => item.via.type === "proposal_only" ? 1 : 0;

function ActionRow({ item, companyPrefix, agentNames }: { item: GovernanceRecommendation; companyPrefix: string; agentNames: Map<string, string> }) {
  const path = item.via.path;
  return (
    <div className="flex flex-col gap-2">
      <p className="text-sm">
        {item.via.type === "governance_request" && (
          <>Agents can propose this{item.via.action ? ` (${item.via.action.replaceAll("_", " ")})` : ""}. The proposal waits for your approval in Requests.</>
        )}
        {item.via.type === "native_board_control" && <>You change this yourself{path ? <>: <span className="font-mono text-xs">{path}</span></> : "."}</>}
        {item.via.type === "proposal_only" && <>Nothing here can be applied automatically. Look at the agents and decide.</>}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {item.via.type === "governance_request" && (
          <Button size="sm" variant="outline" asChild><Link to={`/${companyPrefix}/governance?tab=requests`}>Open Requests</Link></Button>
        )}
        {item.via.type === "native_board_control" && path?.startsWith("/") && (
          <Button size="sm" variant="outline" asChild><Link to={`/${companyPrefix}${path}`}>Open the setting</Link></Button>
        )}
        {item.agentIds.map(agentId => {
          const name = agentNames.get(agentId) ?? `agent ${agentId.slice(0, 8)}`;
          return (
            <Button key={agentId} size="sm" variant="outline" asChild>
              <Link to={`/${companyPrefix}/agents/${agentId}`} aria-label={`Open ${name}`}><span className="max-w-48 truncate">{name}</span></Link>
            </Button>
          );
        })}
        {item.routineId && (
          <Button size="sm" variant="outline" asChild><Link to={`/${companyPrefix}/routines/${item.routineId}`}>Open routine</Link></Button>
        )}
      </div>
    </div>
  );
}

/** Deterministic suggestions with evidence. Nothing changes by itself; each one leads to where the owner can act. */
export function GovernanceRecommendationsSection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const recommendations = useGovernanceRecommendations(companyId);
  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const data = recommendations.data;
  const agentNames = useMemo(() => new Map((agents.data ?? []).map(agent => [agent.id, agent.name] as const)), [agents.data]);
  const kinds = useMemo(() => [...new Set((data?.recommendations ?? []).map(item => item.kind))], [data]);
  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (data?.recommendations ?? [])
      .filter(item => (filter === "all" || item.kind === filter) && (!needle || `${item.title} ${item.detail}`.toLowerCase().includes(needle)))
      .sort((a, b) => viaRank(a) - viaRank(b) || b.sampleSize - a.sampleSize);
  }, [data, filter, search]);

  return (
    <TabBlock title="Recommendations" icon={Lightbulb} count={data?.recommendations.length}
      description="Suggestions the server worked out from the last runs. Nothing changes by itself: each one shows its evidence and where you can act.">
      <QueryState what="recommendations" isPending={recommendations.isPending} hasData={recommendations.data !== undefined} error={recommendations.error} onRetry={() => void recommendations.refetch()}>
        {data && data.recommendations.length === 0 ? (
          <EmptyNote>
            No recommendations for the last {data.window.days} days. They appear when agents have enough runs (at least {data.minSample}) to show
            overlap, idle agents or schedules worth changing.
          </EmptyNote>
        ) : data && (
          <div className="flex flex-col gap-3">
            {data.recommendations.length > 4 && <SearchBox value={search} onChange={setSearch} label="Search recommendations" placeholder="Search recommendations" />}
            {kinds.length > 1 && (
              <FilterChips label="Filter recommendations" value={filter} onChange={setFilter} options={[
                { value: "all" as Filter, label: "All", count: data.recommendations.length },
                ...kinds.map(kind => ({ value: kind as Filter, label: KIND_LABELS[kind], count: data.recommendations.filter(item => item.kind === kind).length })),
              ]} />
            )}
            {rows.length === 0 ? <EmptyNote>No recommendation matches. Clear the search or pick another group.</EmptyNote> : (
              <ul className="flex flex-col gap-3">
                {rows.map(item => (
                  <li key={item.id} className="flex flex-col gap-2 rounded-md border border-border px-4 py-3">
                    <div className="flex flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <StatusChip color={item.via.type === "proposal_only" ? "gray" : "blue"}>{KIND_LABELS[item.kind]}</StatusChip>
                        {item.sampleSize > 0 && <span className="text-xs tabular-nums text-muted-foreground">Based on {item.sampleSize} runs or events</span>}
                      </div>
                      <p className="text-sm font-medium">{item.title}</p>
                      <p className="text-sm text-muted-foreground">{item.detail}</p>
                    </div>
                    <ActionRow item={item} companyPrefix={companyPrefix} agentNames={agentNames} />
                    <Disclosure title="Evidence and rule">
                      <pre className="whitespace-pre-wrap break-all text-xs">{JSON.stringify(item.evidence, null, 2)}</pre>
                      <p className="mt-2 text-xs text-muted-foreground">{item.rule}</p>
                    </Disclosure>
                  </li>
                ))}
              </ul>
            )}
            {data.unsupported.length > 0 && (
              <Disclosure title="Changes governance never makes" hint={`${data.unsupported.length}`}>
                <ul className="list-disc pl-5 text-xs">
                  {data.unsupported.map(item => <li key={item.key}>{item.key.replaceAll("_", " ")}: {item.reason}</li>)}
                </ul>
              </Disclosure>
            )}
          </div>
        )}
      </QueryState>
    </TabBlock>
  );
}
