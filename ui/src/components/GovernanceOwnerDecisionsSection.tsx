import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { UserCheck } from "lucide-react";
import type { GovernanceOwnerDecisionKind } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import {
  governanceApi, type GovernanceOwnerDecisionItem, type GovernanceOwnerDecisionOutcome, type GovernanceOwnerDecisions,
} from "@/api/governance";
import { queryKeys } from "@/lib/queryKeys";
import type { BrandChipColor } from "@/lib/status-colors";
import { cn, formatDateTime } from "@/lib/utils";
import { EmptyNote, FilterChips, QueryState, SearchBox, StatusChip, TabBlock } from "./GovernanceTabParts";

export const OWNER_DECISION_KIND_LABELS: Record<GovernanceOwnerDecisionKind, string> = {
  questions: "Question",
  confirmations: "Confirmation",
  verdicts: "Item-by-item verdict",
  task_suggestions: "Suggested tasks",
  decisions: "Decision card",
  governance_requests: "Governance request",
};

const STATE: Record<GovernanceOwnerDecisionOutcome["state"], { label: string; color: BrandChipColor }> = {
  escalated: { label: "Handed back to you", color: "amber" },
  answered: { label: "Answered", color: "green" },
  refused: { label: "Refused", color: "red" },
  skipped: { label: "Not routed", color: "gray" },
};

const KNOWN_REASONS: Record<string, string> = {
  decider_did_not_answer: "The agent was woken three times and did not answer.",
  owner_lacks_permission: "You do not have the permission this decision needs, so it could not be applied in your name.",
  accountable_owner_unavailable: "The owner who saved the policy is no longer an owner of this company. Save the policy again.",
};

const SKIP_REASONS: Record<string, string> = {
  delegation_off: "Deciding in your place was switched off.",
  item_resolved: "It was settled before the agent got it.",
  kind_not_delegated: "That kind of item is not handed to the agent.",
  decider_unavailable: "The agent stayed unavailable for a day, so it is left to you.",
  decider_missing: "The agent chosen to decide no longer exists.",
  decider_is_creator: "The agent that asked cannot decide its own request.",
};

type Filter = "all" | "handed_back" | "answered" | "other";

function skipReason(reason: string | null) {
  return reason ? SKIP_REASONS[reason] ?? "It was not routed to the agent." : "It was not routed to the agent.";
}

function kindChip(kind: GovernanceOwnerDecisionKind | null) {
  return kind ? <StatusChip color="gray">{OWNER_DECISION_KIND_LABELS[kind]}</StatusChip> : null;
}

function TaskLink({ companyPrefix, issue, label = "Open the task" }: { companyPrefix: string; issue: string | null; label?: string }) {
  if (!issue) return null;
  return <Link className="underline underline-offset-2" to={`/${companyPrefix}/issues/${issue}`}>{label}</Link>;
}

function ItemRow({ item, companyPrefix, note }: { item: GovernanceOwnerDecisionItem; companyPrefix: string; note: string }) {
  const title = item.title ?? item.issueTitle ?? "Untitled request";
  return (
    <li className="flex flex-col gap-1 py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 break-words font-medium">{title}</span>
        {kindChip(item.kind)}
      </div>
      <p className="text-xs text-muted-foreground">
        Asked by {item.createdByAgentName ?? "an agent"}. {note}
      </p>
      <p className="text-sm"><TaskLink companyPrefix={companyPrefix} issue={item.issueIdentifier || item.issueId} /></p>
    </li>
  );
}

function OutcomeRow({ row, companyPrefix, names }: { row: GovernanceOwnerDecisionOutcome; companyPrefix: string; names: Map<string, string> }) {
  const state = STATE[row.state];
  const needsYou = row.state === "escalated";
  const decider = row.deciderAgentId ? names.get(row.deciderAgentId) ?? "The agent" : "The agent";
  const asker = row.createdByAgentId ? names.get(row.createdByAgentId) : undefined;
  return (
    <li className={cn("flex flex-col gap-1 py-3 first:pt-0 last:pb-0", needsYou && "-mx-2 rounded-md border-l-2 border-amber-500 bg-amber-500/5 px-2 first:pt-3 last:pb-3")}>
      <div className="flex flex-wrap items-center gap-2">
        <StatusChip color={state.color}>{state.label}</StatusChip>
        <span className="min-w-0 break-words font-medium">{row.title ?? "A request that is no longer available"}</span>
        {kindChip(row.kind)}
      </div>
      {needsYou && <p className="text-sm font-medium text-amber-800 dark:text-amber-300">This one needs you: it is waiting on the task for your answer.</p>}
      {row.state === "skipped" && <p className="text-sm text-muted-foreground">{skipReason(row.reason)}</p>}
      {(row.state === "refused" || row.state === "escalated") && row.reason
        && <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{KNOWN_REASONS[row.reason] ?? row.reason}</p>}
      {row.rationale && row.state !== "skipped" && (
        <p className="whitespace-pre-wrap break-words text-sm">
          <span className="text-muted-foreground">{decider} said: </span>{row.rationale}
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        {asker ? `Asked by ${asker}. ` : ""}{row.resolvedAt ? formatDateTime(row.resolvedAt) : ""}
        {row.issueId ? <> · <TaskLink companyPrefix={companyPrefix} issue={row.issueId} /></> : null}
      </p>
    </li>
  );
}

const matches = (needle: string, ...parts: Array<string | null | undefined>) =>
  !needle || parts.some(part => part?.toLowerCase().includes(needle));

function Body({ data, companyPrefix, names }: { data: GovernanceOwnerDecisions; companyPrefix: string; names: Map<string, string> }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const needle = search.trim().toLowerCase();
  const decider = data.deciderAgentId ? names.get(data.deciderAgentId) ?? "the agent" : "the agent";
  const ordered = useMemo(() => [...data.recent.filter(row => row.state === "escalated"), ...data.recent.filter(row => row.state !== "escalated")], [data.recent]);
  const handedBack = data.recent.filter(row => row.state === "escalated").length;
  const answered = data.recent.filter(row => row.state === "answered").length;
  const shown = ordered.filter(row => matches(needle, row.title, row.rationale, row.createdByAgentId ? names.get(row.createdByAgentId) : null)
    && (filter === "all" || (filter === "handed_back" ? row.state === "escalated" : filter === "answered" ? row.state === "answered"
      : row.state === "refused" || row.state === "skipped")));
  const nothing = data.items.length === 0 && data.waiting.length === 0 && data.recent.length === 0;

  return (
    <div className="flex min-w-0 flex-col gap-4 max-h-[60vh] overflow-y-auto overscroll-contain pr-2 lg:max-h-[calc(100vh-18rem)]" tabIndex={0} aria-label="Decisions list">
      {!data.enabled ? (
        <p className="text-sm text-muted-foreground">
          No agent decides in your place: every question and confirmation addressed to you waits for you.{" "}
          <Link className="underline underline-offset-2" to={`/${companyPrefix}/governance?tab=policy`}>Turn it on in the Policy tab</Link>.
        </p>
      ) : !data.active ? (
        <p className="text-sm text-muted-foreground">
          It is switched on, but the chosen agent cannot decide right now, so nothing is routed.{" "}
          <Link className="underline underline-offset-2" to={`/${companyPrefix}/governance?tab=policy`}>Check it in the Policy tab</Link>.
        </p>
      ) : (
        <p className="text-sm text-muted-foreground">
          {decider} decides in your name
          {data.waitMinutes > 0 ? ` after waiting ${data.waitMinutes} ${data.waitMinutes === 1 ? "minute" : "minutes"} for you` : " at once"}.
        </p>
      )}

      {nothing && (
        <EmptyNote>
          Nothing has been decided in your place yet. When an agent asks you a question, a confirmation or a decision and the agent you named
          decides in your place, it shows up here with its reason. Anything it hands back stays with you.
        </EmptyNote>
      )}

      {data.items.length > 0 && (
        <section aria-label="With the agent now" className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">With the agent now <span className="text-xs font-normal tabular-nums text-muted-foreground">{data.items.length}</span></h3>
          <ul className="flex flex-col divide-y divide-border">
            {data.items.map(item => <ItemRow key={`${item.itemType}:${item.itemId}`} item={item} companyPrefix={companyPrefix}
              note={`${decider} is deciding this now.`} />)}
          </ul>
        </section>
      )}

      {data.waiting.length > 0 && (
        <section aria-label="Waiting for you first" className="flex flex-col gap-2">
          <h3 className="text-sm font-medium">Waiting for you first <span className="text-xs font-normal tabular-nums text-muted-foreground">{data.waiting.length}</span></h3>
          <ul className="flex flex-col divide-y divide-border">
            {data.waiting.map(item => <ItemRow key={`${item.itemType}:${item.itemId}`} item={item} companyPrefix={companyPrefix}
              note={`You can still answer it yourself. It goes to ${decider} on ${formatDateTime(item.dueAt)}.`} />)}
          </ul>
        </section>
      )}

      {data.recent.length > 0 && (
        <section aria-label="Recent outcomes" className="flex flex-col gap-3">
          <h3 className="text-sm font-medium">Recent outcomes <span className="text-xs font-normal text-muted-foreground">last 30 days</span></h3>
          <div className="flex flex-wrap items-center gap-2">
            <SearchBox value={search} onChange={setSearch} label="Search recent outcomes" placeholder="Search by title or reason" />
            <FilterChips label="Filter outcomes" value={filter} onChange={setFilter} options={[
              { value: "all", label: "All", count: data.recent.length },
              { value: "handed_back", label: "Handed back", count: handedBack },
              { value: "answered", label: "Answered", count: answered },
              { value: "other", label: "Refused or not routed", count: data.recent.length - handedBack - answered },
            ]} />
          </div>
          {shown.length === 0
            ? <EmptyNote>No outcome matches. Clear the search or pick another filter.</EmptyNote>
            : <ul className="flex flex-col divide-y divide-border">
              {shown.map(row => <OutcomeRow key={row.id} row={row} companyPrefix={companyPrefix} names={names} />)}
            </ul>}
        </section>
      )}
    </div>
  );
}

/** Requests tab: what an agent decided, or is about to decide, in the owner's place; handed-back items come first. */
export function GovernanceOwnerDecisionsSection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const query = useQuery({ queryKey: ["governance", companyId, "owner-decisions"], queryFn: () => governanceApi.ownerDecisions(companyId) });
  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const names = useMemo(() => new Map((agents.data ?? []).map(agent => [agent.id, agent.name] as const)), [agents.data]);
  return (
    <TabBlock title="Decided in your place" icon={UserCheck}
      description="Questions, confirmations and decisions agents addressed to you that the agent you named answers for you.">
      <QueryState what="decisions made in your place" isPending={query.isPending} hasData={!!query.data} error={query.error}
        onRetry={() => void query.refetch()}>
        {query.data && <Body data={query.data} companyPrefix={companyPrefix} names={names} />}
      </QueryState>
    </TabBlock>
  );
}
