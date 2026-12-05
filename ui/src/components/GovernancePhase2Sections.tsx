import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { GovernanceCapability, GovernanceNotificationCondition, GovernanceSummary } from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import { queryKeys } from "@/lib/queryKeys";
import { formatCents, formatDateTime } from "@/lib/utils";

const timerLabels: Record<GovernanceCapability["timerHeartbeat"]["classification"], string> = {
  idle_llm_risk: "Risk: wakes on a timer without work",
  timer_guarded: "Timer, skipped without assigned work",
  inert_config: "Configured, but this adapter ignores timers",
  off: "Off",
};

/** Short label for each owner notification condition, shown above its message. */
export const governanceNotificationLabels: Record<GovernanceNotificationCondition, string> = {
  provider_recovery_manual: "Provider recovery needs a manual retry",
  objective_planning_stalled: "Objective planning stalled",
  experiment_decision_overdue: "Experiment decision overdue",
  governed_hire_withdrawn: "Governed hire withdrawn",
  governed_hire_drift: "Governed worker drifted from its hire",
  auto_apply_cap_reached: "Daily automatic apply limit reached",
  objective_budget_reached: "Objective budget reached",
  objective_native_budget_block: "Objective planner blocked by a native budget",
  governed_hire_daily_cap: "Daily governed hire cap reached",
  governed_hire_worker_cap: "Governed worker cap reached",
};

function capabilityCost(cost: GovernanceCapability["cost"]) {
  if (cost.completeness === "unknown" || cost.costCents === null) return "Unknown";
  const known = formatCents(cost.costCents);
  if (cost.completeness === "complete") return known;
  const parts = [
    cost.unpricedEventCount ? `${cost.unpricedEventCount} unpriced` : "",
    cost.unknownBillingEventCount ? `${cost.unknownBillingEventCount} with unknown billing` : "",
    cost.pendingRunCount ? `${cost.pendingRunCount} runs awaiting cost accounting` : "",
  ].filter(Boolean);
  return `At least ${known}${parts.length ? `, ${parts.join(", ")}` : ""}`;
}

export function summaryCost(cost: GovernanceSummary["cost"]) {
  if (cost.knownSpendCents === null) {
    return cost.pendingRunCount
      ? `Unknown: no cost events recorded yet, ${cost.pendingRunCount} runs awaiting cost accounting.`
      : "Unknown: no cost events recorded in this period.";
  }
  const known = formatCents(cost.knownSpendCents);
  if (cost.complete) return `${known} recorded spend.`;
  const parts = [
    cost.unpricedEventCount ? `${cost.unpricedEventCount} unpriced` : "",
    cost.unknownBillingEventCount ? `${cost.unknownBillingEventCount} with unknown billing` : "",
    cost.pendingRunCount ? `${cost.pendingRunCount} runs awaiting cost accounting` : "",
  ].filter(Boolean);
  return `At least ${known}${parts.length ? `, ${parts.join(", ")}` : ""}.`;
}

export function GovernanceCapabilitiesSection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const capabilities = useQuery({
    queryKey: ["governance", companyId, "capabilities"], queryFn: () => governanceApi.capabilities(companyId),
  });
  const rows = capabilities.data?.agents;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Agent capabilities">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Capabilities</h3>
        <Button size="sm" variant="outline" type="button" onClick={() => void capabilities.refetch()}>Refresh capabilities</Button>
      </div>
      <p className="text-sm text-muted-foreground">Read-only. Runs and cost cover the last 30 days. Missing data is shown as unknown.</p>
      {capabilities.isPending && <p role="status" className="text-sm text-muted-foreground">Loading capabilities…</p>}
      {capabilities.error && <p role="alert" className="text-sm text-destructive">{describeError(capabilities.error).body}</p>}
      {rows?.length === 0 && <p className="text-sm text-muted-foreground">No agents.</p>}
      {!!rows?.length && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <caption className="sr-only">Agent capabilities for the last 30 days</caption>
            <thead className="text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="py-1 pr-3 font-medium">Agent</th>
                <th scope="col" className="py-1 pr-3 font-medium">Model</th>
                <th scope="col" className="py-1 pr-3 font-medium">Skills</th>
                <th scope="col" className="py-1 pr-3 font-medium">Open tasks</th>
                <th scope="col" className="py-1 pr-3 font-medium">Runs</th>
                <th scope="col" className="py-1 pr-3 font-medium">Cost</th>
                <th scope="col" className="py-1 font-medium">Timer heartbeat</th>
              </tr>
            </thead>
            <tbody>
              {rows.map(agent => (
                <tr key={agent.agentId} className="border-t border-border align-top">
                  <td className="py-2 pr-3">
                    <Link className="underline underline-offset-2" to={`/${companyPrefix}/agents/${agent.agentId}`}>{agent.name}</Link>
                    <div className="text-xs text-muted-foreground">
                      {agent.status}{agent.pauseReason ? ` (${agent.pauseReason})` : ""} · {agent.adapterType}
                    </div>
                  </td>
                  <td className="py-2 pr-3">{agent.model ?? <span className="text-muted-foreground">Unknown</span>}</td>
                  <td className="py-2 pr-3">
                    {agent.skills.length === 0 ? <span className="text-muted-foreground">None assigned</span>
                      : agent.skills.map(skill => (
                        <div key={skill.key}>{skill.name ?? skill.key}{!skill.resolved && <span className="text-muted-foreground"> (unresolved)</span>}</div>
                      ))}
                  </td>
                  <td className="py-2 pr-3">{agent.openAssignments}</td>
                  <td className="py-2 pr-3">
                    {agent.runs.sampleSize === 0 ? <span className="text-muted-foreground">No runs</span>
                      : `${agent.runs.succeeded} succeeded, ${agent.runs.failed} failed, ${agent.runs.other} other (n=${agent.runs.sampleSize})`}
                  </td>
                  <td className="py-2 pr-3">{capabilityCost(agent.cost)}</td>
                  <td className={`py-2 ${agent.timerHeartbeat.classification === "idle_llm_risk" ? "text-destructive" : ""}`}>
                    {timerLabels[agent.timerHeartbeat.classification]}
                    {agent.timerHeartbeat.enabled && agent.timerHeartbeat.intervalSec > 0 && (
                      <div className="text-xs text-muted-foreground">Every {agent.timerHeartbeat.intervalSec} seconds</div>
                    )}
                    {!agent.timerHeartbeat.wellFormed && <div className="text-xs text-muted-foreground">Heartbeat settings are malformed</div>}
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

export function GovernanceSummarySection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const summary = useQuery({ queryKey: ["governance", companyId, "summary"], queryFn: () => governanceApi.summary(companyId) });
  const data = summary.data;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Owner summary">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Owner summary</h3>
        <Button size="sm" variant="outline" type="button" onClick={() => void summary.refetch()}>Refresh summary</Button>
      </div>
      {summary.isPending && <p role="status" className="text-sm text-muted-foreground">Loading summary…</p>}
      {summary.error && <p role="alert" className="text-sm text-destructive">{describeError(summary.error).body}</p>}
      {data && (
        <div className="flex flex-col gap-2 text-sm">
          <p className="text-muted-foreground">
            {formatDateTime(data.range.from, { includeTimeZone: true })} to {formatDateTime(data.range.to, { includeTimeZone: true })}
          </p>
          <p><span className="font-medium">Cost: </span>{summaryCost(data.cost)}</p>
          <p>
            <span className="font-medium">Blocked tasks: </span>{data.blocked.total}
            {data.blocked.truncated && ` (showing ${data.blocked.rows.length})`}
          </p>
          {data.blocked.rows.length > 0 && (
            <ul className="flex flex-col gap-1">
              {data.blocked.rows.map(row => (
                <li key={row.issueId}>
                  <Link className="underline underline-offset-2" to={`/${companyPrefix}/issues/${row.issueId}`}>{row.identifier ?? row.title}</Link>
                  <span className="text-muted-foreground"> · {row.action}</span>
                </li>
              ))}
            </ul>
          )}
          <p><span className="font-medium">Open governance requests: </span>{data.requests.length}</p>
          <p><span className="font-medium">Active provider recovery incidents: </span>{data.recovery.length}</p>
          <p>
            <span className="font-medium">Objectives: </span>
            {data.objectives.length === 0 ? "None configured." : data.objectives.map(objective =>
              `${objective.metric} ${objective.progress} of ${objective.target}${objective.holdReason ? " (on hold)" : ""}`).join("; ")}
          </p>
          <h4 className="font-medium">Decisions needed</h4>
          {data.decisions.length === 0 ? <p className="text-muted-foreground">No owner decisions are pending.</p> : (
            <ul className="flex flex-col gap-1">
              {data.decisions.map((decision, index) => (
                <li key={`${decision.kind}:${decision.requestId ?? decision.issueId ?? decision.goalId ?? index}`} className="flex flex-wrap gap-2">
                  <span>{decision.label}</span>
                  {decision.approvalId && <Link className="underline" to={`/${companyPrefix}/approvals/${decision.approvalId}`}>Open approval</Link>}
                  {decision.issueId && <Link className="underline" to={`/${companyPrefix}/issues/${decision.issueId}`}>View task</Link>}
                </li>
              ))}
            </ul>
          )}
          {data.decisionsTruncated && (
            <p className="text-muted-foreground">More blocked tasks exist than are shown, so more decisions may be pending. Open the blocked inbox for the full list.</p>
          )}
          <h4 className="font-medium">Owner notifications</h4>
          {data.notifications.length === 0 ? (
            <p className="text-muted-foreground">
              No owner notification has been sent for a current limit. Conditions still inside their wait period and tasks you
              cannot read are not listed, and the check runs about every 15 minutes, so a new limit can take that long to appear.
            </p>
          ) : (
            <ul className="flex flex-col gap-2" aria-label="Owner notifications">
              {data.notifications.map(notification => (
                <li key={notification.id} className="flex flex-col gap-0.5">
                  <span className="text-xs font-medium">{governanceNotificationLabels[notification.condition] ?? notification.condition}</span>
                  <span className={notification.severity === "high" || notification.severity === "critical" ? "text-destructive" : undefined}>
                    {notification.message}
                  </span>
                  <span className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                    <span>
                      Notified {notification.notifyCount === 1 ? "once" : `${notification.notifyCount} times`}, last{" "}
                      {formatDateTime(notification.lastNotifiedAt, { includeTimeZone: true })}
                      {notification.resendAfter
                        ? `; repeated after ${formatDateTime(notification.resendAfter, { includeTimeZone: true })} if still present`
                        : "; not repeated"}
                    </span>
                    {notification.issueId && <Link className="underline" to={`/${companyPrefix}/issues/${notification.issueId}`}>View task</Link>}
                    {notification.goalId && <Link className="underline" to={`/${companyPrefix}/goals/${notification.goalId}`}>View goal</Link>}
                    {notification.agentId && <Link className="underline" to={`/${companyPrefix}/agents/${notification.agentId}`}>View agent</Link>}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}

export function GovernanceStarterRoutinesSection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const client = useQueryClient();
  const [assigneeAgentId, setAssigneeAgentId] = useState("");
  const key = ["governance", companyId, "starter-routines"];
  const templates = useQuery({ queryKey: key, queryFn: () => governanceApi.starterRoutines(companyId) });
  const agents = useQuery({ queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId) });
  const install = useMutation({
    mutationFn: (templateKey: Parameters<typeof governanceApi.installStarterRoutine>[1]) =>
      governanceApi.installStarterRoutine(companyId, templateKey, { assigneeAgentId: assigneeAgentId || null }),
    onSettled: () => client.invalidateQueries({ queryKey: key }),
  });
  const error = templates.error ?? install.error ?? agents.error;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Starter routines">
      <h3 className="text-sm font-semibold">Starter routines</h3>
      <p className="text-sm text-muted-foreground">
        Installing creates a paused routine with a disabled schedule. To activate it, open the routine, resume it, then enable its schedule.
      </p>
      {error && <p role="alert" className="text-sm text-destructive">{describeError(error).body}</p>}
      <label className="flex flex-col gap-1 text-sm">
        Default agent for new installs
        <NativeSelect aria-label="Default agent for starter routines" value={assigneeAgentId}
          onChange={event => setAssigneeAgentId(event.target.value)}>
          <option value="">No agent yet</option>
          {agents.data?.filter(agent => agent.status !== "terminated").map(agent => (
            <option key={agent.id} value={agent.id}>{agent.name}</option>
          ))}
        </NativeSelect>
      </label>
      {templates.data && (
        <ul className="flex flex-col gap-2">
          {templates.data.map(template => (
            <li key={template.key} className="flex flex-wrap items-center justify-between gap-2 border-b border-border pb-2 text-sm">
              <div className="flex min-w-0 flex-col">
                <span className="font-medium">{template.title}</span>
                <span className="text-xs text-muted-foreground">
                  <code>{template.cronExpression}</code> in {template.timezone}
                  {template.activityGatePolicy === "require_external_activity" ? " · only after new activity" : ""}
                </span>
              </div>
              {template.installed && template.routineId ? (
                <Link className="underline" to={`/${companyPrefix}/routines/${template.routineId}`}>
                  Open routine ({template.routineStatus})
                </Link>
              ) : (
                <Button size="sm" variant="outline" disabled={install.isPending} aria-label={`Install ${template.title}`}
                  onClick={() => install.mutate(template.key)}>
                  Install
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
