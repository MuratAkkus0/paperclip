import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  GOVERNANCE_REQUEST_RISK,
  type GovernanceHealth, type GovernanceHealthMetrics, type GovernancePerformance, type GovernancePolicyChange, type GovernanceRecoveryIncident, type GovernanceRequest,
} from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/utils";

/** The performance window the overview's intervention metric reads (the registry default). */
export const GOVERNANCE_OVERVIEW_PERFORMANCE_DAYS = 30;

const muted = (text: string) => <span className="text-muted-foreground">{text}</span>;

function shortId(id: string) {
  return id.slice(0, 8);
}

function when(value: string | null | undefined) {
  return value ? formatDateTime(value, { includeTimeZone: true }) : null;
}

function compactJson(value: unknown, max = 160) {
  const text = value === undefined ? "unset" : JSON.stringify(value);
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

const HEALTH_LABELS: Record<GovernanceHealth["level"], string> = {
  healthy: "Healthy", attention: "Needs attention", critical: "Critical",
};

/**
 * Pooled human intervention rate over the registry's agent cohorts. An issue touched by several cohorts counts once in
 * each, so this is a share of cohort-issue pairs, not of distinct issues. Null (unknown) when no issue was observed.
 */
export function pooledInterventionRate(performance: Pick<GovernancePerformance, "cohorts">) {
  let numerator = 0;
  let denominator = 0;
  for (const cohort of performance.cohorts) {
    numerator += cohort.rates.humanIntervention.numerator;
    denominator += cohort.rates.humanIntervention.denominator;
  }
  return { numerator, denominator, value: denominator > 0 ? numerator / denominator : null };
}

/** A duration in a compact unit (seconds, minutes, hours, days). */
export function formatGovernanceDuration(ms: number) {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m`;
  if (ms < 48 * 3_600_000) return `${(ms / 3_600_000).toFixed(1)}h`;
  return `${(ms / 86_400_000).toFixed(1)}d`;
}

const QUEUE_LABELS: Record<GovernanceHealthMetrics["queues"][number]["queue"], string> = {
  objectives: "Objectives", experiments: "Experiments", notifications: "Owner notifications", provider_recovery: "Provider recovery",
};

type DurationStats = GovernanceHealthMetrics["approvalDelays"]["createdToDecision"];

function percentiles(stats: DurationStats, empty: string) {
  return stats.count === 0 || stats.p50Ms === null || stats.p90Ms === null ? muted(`Unknown: ${empty}`)
    : <span>p50 {formatGovernanceDuration(stats.p50Ms)} · p90 {formatGovernanceDuration(stats.p90Ms)}
      <span className="text-xs text-muted-foreground"> (n={stats.count})</span></span>;
}

function topReasons(rows: Array<{ reason: string; count: number }>) {
  return rows.slice(0, 3).map(row => `${row.reason.replaceAll("_", " ")} (${row.count})`).join("; ");
}

/** Overview: governance health metrics (spec section 13) from the owner-only health read; missing values are labelled. */
function GovernanceHealthMetricsList({ metrics }: { metrics: GovernanceHealthMetrics }) {
  const lower = (truncated: boolean) => truncated ? <span className="text-xs text-muted-foreground"> (row limit reached: at least)</span> : null;
  const d = metrics.duplicateSuppression;
  const o = metrics.experimentOutcomes;
  return (
    <div className="flex flex-col gap-1 text-sm" aria-label="Governance health metrics">
      <p className="text-xs text-muted-foreground">Metrics from {when(metrics.range.from)} to {when(metrics.range.to)}</p>
      <table className="w-full text-xs">
        <thead><tr className="text-left text-muted-foreground">
          <th className="font-medium">Queue</th><th className="font-medium">Open</th><th className="font-medium">Overdue</th>
          <th className="font-medium">Last worker pass</th>
        </tr></thead>
        <tbody>
          {metrics.queues.map(queue => (
            <tr key={queue.queue} data-queue={queue.queue} title={metrics.rules[queue.queue]}>
              <td>{QUEUE_LABELS[queue.queue]}</td>
              <td>{queue.open}{lower(queue.truncated)}</td>
              <td className={queue.overdue ? "text-destructive" : undefined}>{queue.overdue}
                {queue.oldestOverdueSince ? <span className="text-muted-foreground"> since {when(queue.oldestOverdueSince)}</span> : null}</td>
              <td>{queue.lastSuccessAt
                ? <>{when(queue.lastSuccessAt)}<span className="text-muted-foreground">
                  {queue.lastSuccessSource === "activity_log" ? " (last recorded settlement)" : " (this server process)"}</span></>
                : muted("Not recorded")}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p title={metrics.rules.recoveryLatency}><span className="font-medium">Recovery latency (open → automatic Retry): </span>
        {percentiles(metrics.recoveryLatency, "no automatic Retry was requested in this period.")}{lower(metrics.recoveryLatency.truncated)}</p>
      <p title={metrics.rules.recoveryFailures}><span className="font-medium">Recovery failures: </span>
        {metrics.recoveryFailures.total}{metrics.recoveryFailures.total ? ` · ${topReasons(metrics.recoveryFailures.byReason)}` : ""}
        <span className="text-muted-foreground"> · owner cancelled {metrics.recoveryFailures.ownerCancelled}</span></p>
      <p title={metrics.rules.duplicateSuppression}><span className="font-medium">Duplicates suppressed: </span>
        {d.idempotentReplays} idempotent replays · {d.duplicateRequestsRefused} duplicate requests refused · {d.notificationsDeduplicated} notifications deduplicated</p>
      <p title={metrics.rules.policyDenials}><span className="font-medium">Policy denials: </span>
        {metrics.policyDenials.total}{metrics.policyDenials.total ? ` · ${topReasons(metrics.policyDenials.byReason)}` : ""}</p>
      <p title={metrics.rules.approvalDelays}><span className="font-medium">Approval delay (filed → decision): </span>
        {percentiles(metrics.approvalDelays.createdToDecision, "no request was decided in this period.")}</p>
      <p title={metrics.rules.approvalDelays}><span className="font-medium">Apply delay (approved → applied): </span>
        {percentiles(metrics.approvalDelays.decisionToApply, "no approved request was applied in this period.")}</p>
      <p title={metrics.rules.experimentOutcomes}><span className="font-medium">Experiment outcomes: </span>
        {o.kept} kept · {o.rolledBack} rolled back · {o.stopped} stopped · {o.insufficientEvidence} insufficient evidence</p>
      {metrics.unmeasured.map(note => <p key={note} className="text-xs text-muted-foreground">Not measured: {note}</p>)}
    </div>
  );
}

/** Overview: deterministic governance health (from the owner summary), its metrics (health read) and the intervention metric. */
export function GovernanceHealthPanel({ companyId }: { companyId: string }) {
  const summary = useQuery({ queryKey: ["governance", companyId, "summary"], queryFn: () => governanceApi.summary(companyId) });
  const performance = useQuery({
    queryKey: ["governance", companyId, "performance", GOVERNANCE_OVERVIEW_PERFORMANCE_DAYS],
    queryFn: () => governanceApi.performance(companyId, { windowDays: GOVERNANCE_OVERVIEW_PERFORMANCE_DAYS }),
  });
  const metrics = useQuery({ queryKey: ["governance", companyId, "health"], queryFn: () => governanceApi.health(companyId) });
  const health = summary.data?.health;
  const intervention = performance.data ? pooledInterventionRate(performance.data) : null;
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label="Governance health">
      <h3 className="text-sm font-semibold">Governance health</h3>
      {summary.isPending && <p role="status" className="text-sm text-muted-foreground">Loading health…</p>}
      {summary.error && <p role="alert" className="text-sm text-destructive">{describeError(summary.error).body}</p>}
      {health && (
        <div className="flex flex-col gap-1 text-sm">
          <p>
            <span className="font-medium">Status: </span>
            <span className={health.level === "critical" ? "text-destructive" : undefined} data-health-level={health.level}>
              {HEALTH_LABELS[health.level]}
            </span>
            <span className="text-muted-foreground"> · mode {summary.data!.mode.replaceAll("_", " ")}
              {summary.data!.emergencyStop ? ", emergency stop on" : ""}</span>
          </p>
          {health.signals.length === 0 ? muted("No overdue recovery, stuck request, queued wakeup backlog or open owner notification.") : (
            <ul className="flex flex-col gap-0.5" aria-label="Health signals">
              {health.signals.map(signal => (
                <li key={signal.key} className={signal.level === "critical" ? "text-destructive" : undefined}
                  title={health.rules[signal.key]}>
                  {signal.message}
                </li>
              ))}
            </ul>
          )}
          {health.unmeasured.map(note => <p key={note} className="text-xs text-muted-foreground">Not measured: {note}</p>)}
        </div>
      )}
      {metrics.isPending && <p role="status" className="text-sm text-muted-foreground">Loading health metrics…</p>}
      {metrics.error && <p className="text-sm text-muted-foreground">Health metrics unavailable: {describeError(metrics.error).body}</p>}
      {metrics.data && <GovernanceHealthMetricsList metrics={metrics.data} />}
      <p className="text-sm">
        <span className="font-medium">Human intervention ({GOVERNANCE_OVERVIEW_PERFORMANCE_DAYS} days): </span>
        {performance.isPending ? muted("Loading…")
          : performance.error ? muted("Unknown: the performance registry could not be read.")
            : intervention?.value === null || !intervention ? muted("Unknown: no issue was observed in this window.")
              : <span>{Math.round(intervention.value * 100)}% <span className="text-xs text-muted-foreground">
                  ({intervention.numerator}/{intervention.denominator} cohort-issue pairs with a board-user intervention)</span></span>}
      </p>
      {performance.data?.provenance.truncated && (
        <p className="text-xs text-muted-foreground">The registry hit its run limit, so the intervention rate covers the most recent runs only.</p>
      )}
    </section>
  );
}

const RISK_LABELS = { low: "Low", medium: "Medium", high: "High" } as const;

const CLOSE_REASON_LABELS: Record<NonNullable<GovernanceRequest["closure"]>["reason"], string> = {
  expired: "Expired before it was applied (requests wait 24 hours unless the policy sets another time).",
  policy_changed: "Closed because the governance policy changed after it was filed.",
  stale_revision: "Closed because the target changed after approval.",
  rejected: "The native approval was rejected.",
  approval_cancelled: "The native approval was cancelled or no longer matches the request.",
  superseded: "Superseded by a newer request for the same action.",
};

function policyResult(item: GovernanceRequest) {
  if (item.appliedBy?.type === "system") return "Applied automatically: the kind was pre-authorized in Policy autonomy.";
  if (item.origin === "system") return "Governance recommendation: needs the owner's own apply (no native approval).";
  return "Needs native Board approval, then the approving owner's apply.";
}

/** Requests & approvals: the exact bound scope, evidence, impact, risk, policy and closure of one request. */
export function GovernanceRequestDetails({ item, currentRevision, companyPrefix }: {
  item: GovernanceRequest; currentRevision: number | null; companyPrefix: string;
}) {
  const risk = GOVERNANCE_REQUEST_RISK[item.action];
  return (
    <details className="w-full text-xs">
      <summary className="cursor-pointer text-muted-foreground">Request details</summary>
      <dl className="mt-1 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-1">
        <dt className="font-medium">Description</dt>
        <dd>{item.description ? <><span className="font-medium">{item.description.title}</span> · {item.description.summary}</> : muted("Not available")}</dd>
        <dt className="font-medium">Risk</dt>
        <dd>
          {risk ? <>{RISK_LABELS[risk.risk]} · {risk.reversible ? "reversible" : "not automatically reversible"} · {risk.note}</> : muted("Unknown")}
        </dd>
        <dt className="font-medium">Scope</dt>
        <dd><span className="font-mono">{item.target.type} {shortId(item.target.id)}</span>
          {item.paramsHash ? <span className="text-muted-foreground"> · params hash <span className="font-mono">{item.paramsHash.slice(0, 12)}</span></span> : null}
          {item.expectedRevision ? <span className="text-muted-foreground"> · expected revision <span className="font-mono">{item.expectedRevision.slice(0, 12)}</span></span> : null}
        </dd>
        <dt className="font-medium">Parameters</dt>
        <dd><pre aria-label="Request parameters" className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-1 font-mono">
          {JSON.stringify(item.displayParams, null, 2)}</pre>
          <span className="text-muted-foreground">Sanitized for display: credential-shaped values removed, long values cut.</span></dd>
        <dt className="font-medium">Evidence</dt>
        <dd className="flex flex-wrap gap-2">
          <Link className="underline" to={`/${companyPrefix}/agents/${item.requestedByAgentId}`}>
            {item.origin === "system" ? "Subject agent" : "Proposing agent"}
          </Link>
          {item.requesterRunId
            ? <Link className="underline" to={`/${companyPrefix}/agents/${item.requestedByAgentId}/runs/${item.requesterRunId}`}>Proposing run</Link>
            : muted(item.origin === "system" ? "Filed by governance code, no run" : "No run recorded")}
          {item.sourceRunId && <span className="font-mono">failed run {shortId(item.sourceRunId)}</span>}
          {item.incidentId && <span className="font-mono">recovery incident {shortId(item.incidentId)}</span>}
        </dd>
        <dt className="font-medium">Impact plan</dt>
        <dd>
          {item.result ? <pre aria-label="Applied result" className="max-h-48 overflow-auto whitespace-pre-wrap break-all rounded bg-muted p-1 font-mono">
            {JSON.stringify(item.result, null, 2)}</pre>
            : muted("Not computed before apply. The description above is the exact change apply makes; apply re-checks the target first.")}
        </dd>
        <dt className="font-medium">Policy</dt>
        <dd>
          {policyResult(item)} Bound to policy revision {item.policyRevision}
          {currentRevision === null ? "." : item.policyRevision === currentRevision ? " (current)." : ` (current is ${currentRevision}).`}
          {item.approvalId && <> <Link className="underline" to={`/${companyPrefix}/approvals/${item.approvalId}`}>Native approval</Link></>}
        </dd>
        <dt className="font-medium">Execution</dt>
        <dd>
          {item.state.replaceAll("_", " ")} · filed {when(item.createdAt)}
          {item.appliedAt ? ` · applied ${when(item.appliedAt)} by ${item.appliedBy?.type === "system" ? "policy" : "the owner"}`
            : ` · expires ${when(item.expiresAt)}`}
        </dd>
        {item.closure && <>
          <dt className="font-medium">Closed</dt>
          <dd>
            {CLOSE_REASON_LABELS[item.closure.reason]}
            {item.closure.closedAt ? ` Recorded ${when(item.closure.closedAt)}.` : " Not recorded yet."}
            {item.closure.decisionNote && <span className="block">Decision note: {item.closure.decisionNote}</span>}
          </dd>
        </>}
      </dl>
    </details>
  );
}

/** Recovery configuration refusals (spec 9.5); the same codes appear as outcome reasons once the Retry was due. */
const RECOVERY_REFUSAL_LABELS: Record<string, string> = {
  governance_recovery_agent_excluded: "Agent excluded from automatic recovery",
  governance_recovery_class_excluded: "Failure class not allowed for automatic recovery",
  governance_recovery_attempts_exhausted: "Company attempt limit for this task reached",
  governance_recovery_expired: "Older than the company maximum recovery age",
};

const OUTCOME_LABELS: Record<string, string> = {
  requested: "Automatic Retry requested",
  not_requested: "Automatic Retry not requested",
  cancelled: "Automatic Retry cancelled by the owner",
};

/** Runtime recovery: one native provider usage-limit incident with its retry schedule, queue state and outcome. */
export function GovernanceRecoveryIncidentDetails({ incident, companyPrefix }: { incident: GovernanceRecoveryIncident; companyPrefix: string }) {
  return (
    <dl className="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-xs" aria-label="Recovery incident details">
      <dt className="font-medium">Error class</dt>
      <dd className="font-mono">{incident.errorCode ?? incident.kind}{incident.errorCode ? "" : " (failed run not found)"}</dd>
      <dt className="font-medium">Attempts</dt>
      <dd>{incident.attemptCount}{incident.maxAttempts !== null ? ` of ${incident.maxAttempts}` : ""}
        {incident.lastAttemptAt ? `, last ${when(incident.lastAttemptAt)}` : ""}</dd>
      <dt className="font-medium">Next retry</dt>
      <dd>
        {incident.nextRetryAt
          ? `${when(incident.nextRetryAt)} (${incident.policyDelaySeconds != null
            ? `reset plus ${incident.policyDelaySeconds}s company grace, backoff and jitter`
            : incident.nextRetryBasis === "reset_plus_grace" ? "reset plus company grace" : "provider reset"}; the daily limit can defer it)`
          : muted(incident.policyRefusal ? "Not retried automatically under the company recovery policy"
            : incident.retryRequestId ? "Already requested" : incident.automatic ? "Unknown: no reset time" : "No automatic retry pending")}
      </dd>
      {incident.policyRefusal && (
        <>
          <dt className="font-medium">Policy decision</dt>
          <dd>{RECOVERY_REFUSAL_LABELS[incident.policyRefusal] ?? incident.policyRefusal.replaceAll("_", " ")}</dd>
        </>
      )}
      <dt className="font-medium">Native queue</dt>
      <dd>
        {incident.retryState ? `Retry request ${incident.retryState.replaceAll("_", " ")}` : muted("No Retry request queued")}
        {incident.retryRunStatus ? ` · run ${incident.retryRunStatus.replaceAll("_", " ")}` : ""}
      </dd>
      <dt className="font-medium">Outcome</dt>
      <dd>
        {incident.outcome
          ? <>{OUTCOME_LABELS[incident.outcome.state] ?? incident.outcome.state.replaceAll("_", " ")}
            {incident.outcome.reason ? ` (${RECOVERY_REFUSAL_LABELS[incident.outcome.reason] ?? incident.outcome.reason.replaceAll("_", " ")})` : ""}
            {incident.outcome.decidedAt ? ` · ${when(incident.outcome.decidedAt)}` : ""}</>
          : muted(`Pending · incident ${incident.state}`)}
      </dd>
      <dt className="font-medium">Manual recovery</dt>
      <dd><Link className="underline" to={`/${companyPrefix}/issues/${incident.issueId}`}>Open the task to use native Retry</Link></dd>
    </dl>
  );
}

function ChangeLine({ change }: { change: GovernancePolicyChange }) {
  return (
    <li className="font-mono">
      {change.path}: <span className="text-muted-foreground">{compactJson(change.before)}</span> → {compactJson(change.after)}
    </li>
  );
}

/** Constitution & policies: recent policy revisions with field-level differences from the previous revision. */
export function GovernancePolicyRevisionsSection({ companyId }: { companyId: string }) {
  const revisions = useQuery({ queryKey: ["governance", companyId, "revisions"], queryFn: () => governanceApi.revisions(companyId) });
  return (
    <section className="flex min-w-0 flex-col gap-2" aria-label="Policy revision history">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Policy revision history</h3>
        <Button size="sm" variant="outline" type="button" onClick={() => void revisions.refetch()}>Refresh revisions</Button>
      </div>
      {revisions.isPending && <p role="status" className="text-sm text-muted-foreground">Loading revisions…</p>}
      {revisions.error && <p role="alert" className="text-sm text-destructive">{describeError(revisions.error).body}</p>}
      {revisions.data?.length === 0 && <p className="text-sm text-muted-foreground">No policy has been saved yet; the built-in default (Disabled) applies.</p>}
      {!!revisions.data?.length && (
        <ol className="flex flex-col gap-2 text-sm">
          {revisions.data.map(entry => (
            <li key={entry.revision} className="flex flex-col gap-0.5 border-b border-border pb-2">
              <span>
                <span className="font-medium">Revision {entry.revision}</span>
                <span className="text-muted-foreground"> · {entry.policy.mode.replaceAll("_", " ")}
                  {entry.policy.emergencyStop ? ", emergency stop" : ""}
                  {entry.authorizedAt ? ` · ${when(entry.authorizedAt)}` : ""}
                  {entry.authorizedBy ? ` · by user ${shortId(entry.authorizedBy)}` : ""}</span>
              </span>
              {entry.changes === null ? muted("Changes not computed: the previous revision is outside the listed range.")
                : entry.changes.length === 0 ? muted(`No field changed from revision ${entry.previousRevision}.`) : (
                  <ul className="flex flex-col text-xs" aria-label={`Changes in revision ${entry.revision}`}>
                    {entry.changes.map(change => <ChangeLine key={change.path} change={change} />)}
                  </ul>
                )}
              {entry.changes !== null && entry.previousRevision === 0 && entry.changes.length > 0 && (
                <span className="text-xs text-muted-foreground">Compared with the built-in default policy.</span>
              )}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
