import { useEffect, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  AlertTriangle, Ban, CircleDollarSign, Gavel, HeartPulse, Inbox, LifeBuoy, OctagonX, RefreshCw, Settings, ShieldCheck, Target,
} from "lucide-react";
import type { GovernancePolicy, GovernancePolicyRevision, GovernanceSummary } from "@paperclipai/shared";
import { ApiError } from "@/api/client";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Link, useSearchParams } from "@/lib/router";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Tabs, TabsContent } from "@/components/ui/tabs";
import { MetricCard } from "../components/MetricCard";
import { PageTabBar } from "../components/PageTabBar";
import { PageSkeleton } from "../components/PageSkeleton";
import { useBreadcrumbs } from "../context/BreadcrumbContext";
import { useCompany } from "../context/CompanyContext";
import { cn, formatCents, formatDateTime } from "../lib/utils";
import {
  GovernanceControls, GovernanceRecoveryPanel, GovernanceRequestsPanel, REQUEST_LABELS, useGovernancePolicy,
} from "../components/GovernanceSettingsSection";
import { GovernanceOnboarding } from "../components/GovernanceOnboarding";
import { GovernancePolicyEditor } from "../components/GovernancePolicyEditor";
import { GovernanceObjectivesSection } from "../components/GovernanceObjectivesSection";
import { GovernanceOrganizationSection } from "../components/GovernanceOrganizationSection";
import {
  GovernanceCapabilitiesSection, GovernanceStarterRoutinesSection, governanceNotificationLabels, summaryCost,
} from "../components/GovernancePhase2Sections";
import { GovernancePerformanceSection } from "../components/GovernancePerformanceSection";
import { GovernanceExperimentsSection } from "../components/GovernanceExperimentsSection";
import { GovernanceLessonsSection } from "../components/GovernanceLessonsSection";
import { GovernanceHistorySection, GovernanceRecommendationsSection } from "../components/GovernanceHistorySection";
import { GovernanceHealthPanel, GovernancePolicyRevisionsSection } from "../components/GovernanceOwnerPanels";

const TABS = [
  { value: "overview", label: "Overview" },
  { value: "requests", label: "Requests" },
  { value: "recovery", label: "Recovery" },
  { value: "objectives", label: "Objectives" },
  { value: "organization", label: "Organization" },
  { value: "improvement", label: "Improvement" },
  { value: "history", label: "History" },
  { value: "policy", label: "Policy" },
] as const;
type TabValue = (typeof TABS)[number]["value"];

const MODE_META: Record<GovernancePolicy["mode"], { label: string; hint: string; tone: string }> = {
  disabled: { label: "Disabled", hint: "Governance is off; native behaviour only.", tone: "bg-muted text-muted-foreground" },
  observe: { label: "Observe", hint: "Governance watches and records, but changes nothing.", tone: "bg-sky-500/10 text-sky-700 dark:text-sky-400" },
  approval: { label: "Approval", hint: "Agents propose; every change waits for your approval.", tone: "bg-violet-500/10 text-violet-700 dark:text-violet-400" },
  policy_autonomy: { label: "Policy autonomy", hint: "Changes your policy allows apply on their own; the rest wait for you.", tone: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" },
};

const SEVERITY_DOT: Record<string, string> = {
  critical: "bg-red-500",
  high: "bg-orange-500",
  medium: "bg-amber-400",
  low: "bg-sky-400",
  info: "bg-sky-400",
  attention: "bg-amber-400",
};

const HEALTH_META: Record<GovernanceSummary["health"]["level"], { label: string; tone: string }> = {
  healthy: { label: "Healthy", tone: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" },
  attention: { label: "Needs attention", tone: "bg-amber-500/10 text-amber-700 dark:text-amber-400" },
  critical: { label: "Critical", tone: "bg-red-500/10 text-red-700 dark:text-red-400" },
};

function Pill({ className, children }: { className: string; children: ReactNode }) {
  return <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-xs font-medium", className)}>{children}</span>;
}

function Dot({ tone }: { tone: string }) {
  return <span aria-hidden="true" className={cn("mt-1.5 h-2 w-2 shrink-0 rounded-full", SEVERITY_DOT[tone] ?? "bg-muted-foreground")} />;
}

/** A titled card surface for one dashboard panel. */
function Panel({ title, icon: Icon, action, children, className }: {
  title: string; icon?: typeof Inbox; action?: ReactNode; children: ReactNode; className?: string;
}) {
  return (
    <Card elevation="low" className={cn("min-w-0 gap-3 px-5 py-4", className)}>
      <div className="flex items-center justify-between gap-2">
        <h2 className="flex items-center gap-2 text-sm font-semibold">
          {Icon && <Icon className="h-4 w-4 text-muted-foreground" />}
          {title}
        </h2>
        {action}
      </div>
      {children}
    </Card>
  );
}

/** Wraps an existing governance section in a card so every tab reads as the same dashboard. */
function SectionCard({ children }: { children: ReactNode }) {
  return <Card elevation="low" className="min-w-0 gap-3 px-5 py-4">{children}</Card>;
}

function ObjectiveProgress({ objective }: { objective: GovernanceSummary["objectives"][number] }) {
  const ratio = objective.target > 0 ? Math.min(1, objective.progress / objective.target) : 0;
  const budgetRatio = objective.budgetCents && objective.spentCents !== null ? Math.min(1, objective.spentCents / objective.budgetCents) : null;
  return (
    <li className="flex flex-col gap-1.5">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <Link to={`/goals/${objective.goalId}`} className="truncate font-medium underline-offset-2 hover:underline">{objective.metric}</Link>
        <span className="shrink-0 tabular-nums text-muted-foreground">{objective.progress} / {objective.target}</span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-label={`${objective.metric} progress`}
        aria-valuemin={0} aria-valuemax={objective.target} aria-valuenow={objective.progress}>
        <div className={cn("h-full rounded-full", objective.holdReason ? "bg-amber-400" : "bg-emerald-500")} style={{ width: `${ratio * 100}%` }} />
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
        <span>Due {formatDateTime(objective.deadline)}</span>
        {objective.priority && <span className="capitalize">{objective.priority} priority</span>}
        {objective.holdReason && <span className="text-amber-700 dark:text-amber-400">On hold: {objective.holdReason.replaceAll("_", " ")}</span>}
        {budgetRatio !== null && objective.budgetCents && (
          <span className={budgetRatio >= 1 ? "text-destructive" : undefined}>
            Budget {formatCents(objective.spentCents ?? 0)} of {formatCents(objective.budgetCents)}
          </span>
        )}
      </div>
    </li>
  );
}

function OverviewTab({ companyId, summary, onOpenTab }: {
  companyId: string; summary: GovernanceSummary; onOpenTab: (tab: TabValue) => void;
}) {
  const health = HEALTH_META[summary.health.level];
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-3 xl:grid-cols-6">
        <MetricCard appearance="card" icon={Gavel} value={summary.decisions.length} label="Decisions needed"
          description={summary.decisionsTruncated ? "More may be pending" : "Waiting for you"} />
        <MetricCard appearance="card" icon={Inbox} value={summary.requests.length} label="Open requests"
          description="Proposals in progress" onClick={() => onOpenTab("requests")} />
        <MetricCard appearance="card" icon={LifeBuoy} value={summary.recovery.length} label="Recovery incidents"
          description="Provider limits being handled" onClick={() => onOpenTab("recovery")} />
        <MetricCard appearance="card" icon={Ban} value={summary.blocked.total} label="Blocked tasks"
          description={summary.blocked.truncated ? `Showing ${summary.blocked.rows.length}` : "Stopped work"} />
        <MetricCard appearance="card" icon={Target} value={summary.objectives.length} label="Objectives"
          description={`${summary.objectives.filter(objective => objective.holdReason).length} on hold`} onClick={() => onOpenTab("objectives")} />
        <MetricCard appearance="card" icon={CircleDollarSign}
          value={summary.cost.knownSpendCents === null ? "—" : formatCents(summary.cost.knownSpendCents)}
          label="Spend this period" description={summary.cost.complete ? "Complete" : "Partial or unknown"} />
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <Panel title="Decisions needed" icon={Gavel}>
          {summary.decisions.length === 0 ? (
            <p className="text-sm text-muted-foreground">Nothing is waiting for you.</p>
          ) : (
            <ul className="flex flex-col gap-2.5">
              {summary.decisions.map((decision, index) => (
                <li key={`${decision.kind}:${decision.requestId ?? decision.issueId ?? decision.goalId ?? index}`} className="flex gap-2.5 text-sm">
                  <Dot tone={decision.severity} />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span>{decision.label}</span>
                    <span className="flex flex-wrap gap-3 text-xs text-muted-foreground">
                      {decision.since && <span>Since {formatDateTime(decision.since)}</span>}
                      {decision.approvalId && <Link className="underline" to={`/approvals/${decision.approvalId}`}>Open approval</Link>}
                      {decision.issueId && <Link className="underline" to={`/issues/${decision.issueId}`}>View task</Link>}
                      {decision.goalId && <Link className="underline" to={`/goals/${decision.goalId}`}>View goal</Link>}
                      {decision.requestId && (
                        <button type="button" className="underline" onClick={() => onOpenTab("requests")}>View request</button>
                      )}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
          {summary.decisionsTruncated && (
            <p className="text-xs text-muted-foreground">More blocked tasks exist than are shown, so more decisions may be pending.</p>
          )}
        </Panel>

        <Panel title="Health" icon={HeartPulse} action={<Pill className={health.tone}>{health.label}</Pill>}>
          {summary.health.signals.length === 0 ? (
            <p className="text-sm text-muted-foreground">No warning signals.</p>
          ) : (
            <ul className="flex flex-col gap-2.5">
              {summary.health.signals.map(signal => (
                <li key={signal.key} className="flex gap-2.5 text-sm">
                  <Dot tone={signal.level} />
                  <span className="min-w-0 flex-1">{signal.message}</span>
                  {signal.count > 0 && <span className="shrink-0 tabular-nums text-muted-foreground">{signal.count}</span>}
                </li>
              ))}
            </ul>
          )}
          {summary.health.unmeasured.length > 0 && (
            <p className="text-xs text-muted-foreground">Not measured: {summary.health.unmeasured.join(", ")}.</p>
          )}
        </Panel>

        <Panel title="Objectives" icon={Target}
          action={<Button size="sm" variant="ghost" onClick={() => onOpenTab("objectives")}>Manage</Button>}>
          {summary.objectives.length === 0 ? (
            <p className="text-sm text-muted-foreground">No objectives yet. Give a goal a metric and target in the Objectives tab.</p>
          ) : (
            <ul className="flex flex-col gap-4">
              {summary.objectives.map(objective => <ObjectiveProgress key={objective.goalId} objective={objective} />)}
            </ul>
          )}
        </Panel>

        <Panel title="Owner notifications" icon={AlertTriangle}>
          {summary.notifications.length === 0 ? (
            <p className="text-sm text-muted-foreground">No open notifications. The check runs about every 15 minutes.</p>
          ) : (
            <ul className="flex flex-col gap-2.5">
              {summary.notifications.map(notification => (
                <li key={notification.id} className="flex gap-2.5 text-sm">
                  <Dot tone={notification.severity} />
                  <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                    <span className="text-xs font-medium text-muted-foreground">
                      {governanceNotificationLabels[notification.condition] ?? notification.condition}
                    </span>
                    <span>{notification.message}</span>
                    <span className="flex flex-wrap gap-3 text-xs text-muted-foreground">
                      <span>Last sent {formatDateTime(notification.lastNotifiedAt)}</span>
                      {notification.issueId && <Link className="underline" to={`/issues/${notification.issueId}`}>View task</Link>}
                      {notification.goalId && <Link className="underline" to={`/goals/${notification.goalId}`}>View goal</Link>}
                      {notification.agentId && <Link className="underline" to={`/agents/${notification.agentId}`}>View agent</Link>}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </Panel>

        <Panel title="Blocked tasks" icon={Ban} className="lg:col-span-2">
          {summary.blocked.rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">No blocked tasks.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border text-left text-xs text-muted-foreground">
                    <th className="py-1.5 pr-3 font-medium">Task</th>
                    <th className="py-1.5 pr-3 font-medium">Reason</th>
                    <th className="py-1.5 pr-3 font-medium">Waiting on</th>
                    <th className="py-1.5 font-medium">Next step</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.blocked.rows.map(row => (
                    <tr key={row.issueId} className="border-b border-border/60 last:border-b-0 align-top">
                      <td className="py-2 pr-3">
                        <span className="flex gap-2">
                          <Dot tone={row.severity} />
                          <Link className="underline-offset-2 hover:underline" to={`/issues/${row.issueId}`}>{row.identifier ?? row.title}</Link>
                        </span>
                      </td>
                      <td className="py-2 pr-3 text-muted-foreground">{row.reason.replaceAll("_", " ")}</td>
                      <td className="py-2 pr-3 text-muted-foreground">{row.ownerLabel ?? row.ownerType}</td>
                      <td className="py-2">{row.action}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          <p className="text-xs text-muted-foreground">Cost: {summaryCost(summary.cost)}</p>
        </Panel>
      </div>

      <SectionCard>
        <h2 className="text-sm font-semibold">Health metrics</h2>
        <GovernanceHealthPanel companyId={companyId} />
      </SectionCard>
    </div>
  );
}

function PolicyTab({ companyId, companyPrefix, current }: { companyId: string; companyPrefix: string; current: GovernancePolicyRevision }) {
  const [prefill, setPrefill] = useState<{ policy: GovernancePolicy; nonce: number } | null>(null);
  return (
    <div className="flex flex-col gap-4">
      <SectionCard>
        <h2 className="text-sm font-semibold">Mode and emergency stop</h2>
        <GovernanceControls companyId={companyId} current={current} />
      </SectionCard>
      <GovernanceOnboarding companyId={companyId} current={current}
        onPrepare={policy => setPrefill(previous => ({ policy, nonce: (previous?.nonce ?? 0) + 1 }))} />
      <SectionCard>
        <GovernancePolicyEditor companyId={companyId} companyPrefix={companyPrefix} current={current}
          requestLabels={REQUEST_LABELS} prefill={prefill} />
      </SectionCard>
      <SectionCard><GovernancePolicyRevisionsSection companyId={companyId} /></SectionCard>
      <SectionCard><GovernanceStarterRoutinesSection companyId={companyId} companyPrefix={companyPrefix} /></SectionCard>
    </div>
  );
}

export function GovernanceDashboard() {
  const { selectedCompany } = useCompany();
  const { setBreadcrumbs } = useBreadcrumbs();
  const companyId = selectedCompany?.id ?? "";
  const companyPrefix = selectedCompany?.issuePrefix ?? "";
  const [searchParams, setSearchParams] = useSearchParams();
  const requested = searchParams.get("tab");
  const policyQuery = useGovernancePolicy(companyId || null);
  const current = policyQuery.data;
  const enabled = Boolean(current && current.policy.mode !== "disabled");
  const summary = useQuery({
    queryKey: ["governance", companyId, "summary"], queryFn: () => governanceApi.summary(companyId), enabled,
  });

  useEffect(() => { setBreadcrumbs([{ label: "AI Governance" }]); }, [setBreadcrumbs]);

  const tab: TabValue = !enabled ? "policy" : (TABS.find(item => item.value === requested)?.value ?? "overview");
  const openTab = (next: string) => {
    const params = new URLSearchParams(searchParams);
    if (next === "overview") params.delete("tab"); else params.set("tab", next);
    setSearchParams(params, { replace: true });
  };

  if (!selectedCompany || policyQuery.isPending) return <PageSkeleton variant="dashboard" />;
  if (policyQuery.error instanceof ApiError && policyQuery.error.status === 403) {
    return <p className="p-6 text-sm text-muted-foreground">Only the company owner can see AI Governance.</p>;
  }
  if (policyQuery.error || !current) {
    return <p role="alert" className="p-6 text-sm text-destructive">{describeError(policyQuery.error).body}</p>;
  }

  const mode = MODE_META[current.policy.mode];
  const health = summary.data ? HEALTH_META[summary.data.health.level] : null;

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <header className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-1.5">
          <h1 className="flex items-center gap-2 text-xl font-semibold">
            <ShieldCheck className="h-5 w-5 text-muted-foreground" /> AI Governance
          </h1>
          <div className="flex flex-wrap items-center gap-2">
            <Pill className={mode.tone}>{mode.label}</Pill>
            {current.policy.emergencyStop && (
              <Pill className="bg-red-500/10 text-red-700 dark:text-red-400"><OctagonX className="h-3 w-3" /> Emergency stop on</Pill>
            )}
            {health && <Pill className={health.tone}><HeartPulse className="h-3 w-3" /> {health.label}</Pill>}
            {current.revision > 0 && <span className="font-mono text-xs text-muted-foreground">Policy revision {current.revision}</span>}
          </div>
          <p className="text-sm text-muted-foreground">{mode.hint}</p>
        </div>
        <div className="flex items-center gap-2">
          {enabled && (
            <Button size="sm" variant="outline" disabled={summary.isFetching} onClick={() => void summary.refetch()}>
              <RefreshCw className={cn("h-3.5 w-3.5", summary.isFetching && "animate-spin")} /> Refresh
            </Button>
          )}
          <Button size="sm" variant="ghost" asChild>
            <Link to="/company/settings#ai-governance"><Settings className="h-3.5 w-3.5" /> Settings</Link>
          </Button>
        </div>
      </header>

      {!enabled ? (
        <div className="flex flex-col gap-4">
          <Card elevation="low" className="gap-2 border-dashed px-5 py-4">
            <h2 className="text-sm font-semibold">Governance is off</h2>
            <p className="text-sm text-muted-foreground">
              Nothing changes in how your company runs until you choose a mode. Start with Observe to see what governance would
              do without it acting. The other tabs appear once a mode is on.
            </p>
          </Card>
          <PolicyTab companyId={companyId} companyPrefix={companyPrefix} current={current} />
        </div>
      ) : (
        <Tabs className="min-w-0" value={tab} onValueChange={openTab}>
          <PageTabBar items={TABS} value={tab} onValueChange={openTab} align="start" ariaLabel="AI Governance section" />
          <TabsContent value="overview" className="mt-4">
            {summary.isPending && <PageSkeleton variant="dashboard" />}
            {summary.error && <p role="alert" className="text-sm text-destructive">{describeError(summary.error).body}</p>}
            {summary.data && <OverviewTab companyId={companyId} summary={summary.data} onOpenTab={openTab} />}
          </TabsContent>
          <TabsContent value="requests" className="mt-4">
            <SectionCard><GovernanceRequestsPanel companyId={companyId} companyPrefix={companyPrefix} current={current} /></SectionCard>
          </TabsContent>
          <TabsContent value="recovery" className="mt-4">
            <SectionCard><GovernanceRecoveryPanel companyId={companyId} companyPrefix={companyPrefix} /></SectionCard>
          </TabsContent>
          <TabsContent value="objectives" className="mt-4">
            <SectionCard><GovernanceObjectivesSection companyId={companyId} companyPrefix={companyPrefix} /></SectionCard>
          </TabsContent>
          <TabsContent value="organization" className="mt-4 flex flex-col gap-4">
            <SectionCard><GovernanceOrganizationSection companyId={companyId} companyPrefix={companyPrefix} current={current} /></SectionCard>
            <SectionCard><GovernanceCapabilitiesSection companyId={companyId} companyPrefix={companyPrefix} /></SectionCard>
          </TabsContent>
          <TabsContent value="improvement" className="mt-4 flex flex-col gap-4">
            <SectionCard><GovernancePerformanceSection companyId={companyId} companyPrefix={companyPrefix} /></SectionCard>
            <SectionCard><GovernanceExperimentsSection companyId={companyId} companyPrefix={companyPrefix} /></SectionCard>
            <SectionCard><GovernanceLessonsSection companyId={companyId} companyPrefix={companyPrefix} /></SectionCard>
            <SectionCard><GovernanceRecommendationsSection companyId={companyId} companyPrefix={companyPrefix} /></SectionCard>
          </TabsContent>
          <TabsContent value="history" className="mt-4">
            <SectionCard><GovernanceHistorySection companyId={companyId} companyPrefix={companyPrefix} /></SectionCard>
          </TabsContent>
          <TabsContent value="policy" className="mt-4">
            <PolicyTab companyId={companyId} companyPrefix={companyPrefix} current={current} />
          </TabsContent>
        </Tabs>
      )}
    </div>
  );
}
