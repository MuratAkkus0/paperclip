import { useState } from "react";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type {
  GovernanceHistoryEntry, GovernanceMeasurement, GovernanceMeasurementWindow, GovernancePerformanceRate, GovernanceRecommendation,
} from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import { NativeSelect } from "@/components/ui/select";
import { formatCents, formatDateTime } from "@/lib/utils";

const DAY_MS = 24 * 60 * 60_000;
const PERIODS = [7, 14, 31] as const;

const unknown = <span className="text-muted-foreground">Unknown</span>;

function percent(value: number) {
  return `${Math.round(value * 100)}%`;
}

function Rate({ rate }: { rate: GovernancePerformanceRate }) {
  if (rate.value === null || rate.lower === null || rate.upper === null) return unknown;
  return <span>{percent(rate.value)} <span className="text-xs text-muted-foreground">({rate.numerator}/{rate.denominator}, 95% {percent(rate.lower)}–{percent(rate.upper)})</span></span>;
}

function signed(value: number, format: (value: number) => string) {
  return `${value > 0 ? "+" : value < 0 ? "−" : "±"}${format(Math.abs(value))}`;
}

const STATUS_LABELS: Record<GovernanceMeasurement["status"], string> = {
  measured: "Measured",
  confounded: "Confounded",
  insufficient_sample: "Insufficient sample",
  no_baseline: "No baseline (new worker)",
  pending: "Waiting for the after window",
  not_activated: "Not activated",
  not_measurable: "Not measurable",
};

function WindowCell({ label, window }: { label: string; window: GovernanceMeasurementWindow | null }) {
  if (!window) return <div className="text-xs text-muted-foreground">{label}: none</div>;
  const models = Object.entries(window.observedModels).map(([model, runs]) => `${model} (${runs})`).join(", ");
  const lowerBound = window.costCompleteness === "complete" ? "" : "at least ";
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-xs">
      <span className="font-medium">{label}: {formatDateTime(window.from)} – {formatDateTime(window.to)}</span>
      <span>{window.runs} runs{window.sample === "insufficient_sample" ? " (insufficient sample)" : ""}</span>
      <span>Success <Rate rate={window.rates.success} /></span>
      <span>Verified <Rate rate={window.rates.verified} /></span>
      <span>Cost {window.knownCostCents === null ? "unknown" : `${lowerBound}${formatCents(window.knownCostCents)}`} ({window.costCompleteness})</span>
      <span className="truncate">Billed models: {models || "none recorded"}</span>
    </div>
  );
}

function MeasurementCard({ measurement }: { measurement: GovernanceMeasurement }) {
  const { delta } = measurement;
  // "confounded" marks reported-but-not-attributable deltas; it is explained in the status line, not listed as withheld.
  const withheld = measurement.deltaWithheld.filter(item => item !== "confounded");
  return (
    <div className="mt-1 rounded-md border border-border p-2">
      <p className="text-xs">
        <span className="font-medium">{STATUS_LABELS[measurement.status]}.</span> {measurement.statusReason}
        {measurement.modelConfirmed !== null && (
          <> New model {measurement.modelConfirmed
            ? `seen in billed usage (${percent(measurement.modelShare ?? 0)} of billed runs${(measurement.modelShare ?? 0) < 1 ? ", mixed with other models" : ""}).`
            : "not seen in billed usage after the change."}</>
        )}
        {measurement.status === "confounded" && <> The changes below are shown but cannot be attributed to this change alone.</>}
      </p>
      {(measurement.before || measurement.after) && (
        <div className="mt-1 grid gap-2 sm:grid-cols-2">
          <WindowCell label="Before" window={measurement.before} />
          <WindowCell label="After" window={measurement.after} />
        </div>
      )}
      {(delta.successRate !== null || delta.costPerRunCents !== null) && (
        <p className="mt-1 text-xs">
          Change: {delta.successRate !== null && <>success {signed(delta.successRate, percent)} </>}
          {delta.verifiedRate !== null && <>verified {signed(delta.verifiedRate, percent)} </>}
          {delta.costPerRunCents !== null && <>cost per run {signed(delta.costPerRunCents, value => formatCents(value))}</>}
        </p>
      )}
      {withheld.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">Withheld: {withheld.map(item => item.replaceAll("_", " ")).join(", ")}</p>
      )}
      {measurement.confounders.length > 0 && (
        <p className="mt-1 text-xs text-muted-foreground">
          Other changes in the windows: {measurement.confounders.map(item => `${item.kind.replaceAll("_", " ")}${item.runs !== undefined ? ` (${item.runs} runs)` : ""} at ${formatDateTime(item.at)}`).join("; ")}
        </p>
      )}
    </div>
  );
}

function EntryRow({ entry, companyPrefix }: { entry: GovernanceHistoryEntry; companyPrefix: string }) {
  if (entry.type === "activity") {
    const row = entry.activity;
    return (
      <li className="text-sm">
        <span className="text-xs text-muted-foreground">{formatDateTime(entry.at)}</span> {row.action}
        <span className="text-muted-foreground"> by {row.actorType}{row.redacted ? " (details withheld: references a task you cannot read)" : ""}</span>
      </li>
    );
  }
  const row = entry.request;
  const agentId = row.target.type === "agent" ? row.target.id : null;
  return (
    <li className="text-sm">
      <span className="text-xs text-muted-foreground">{formatDateTime(entry.at)}</span>{" "}
      <span className="font-medium">{row.action.replaceAll("_", " ")}</span> — {row.outcome === "applied" ? "applied" : `closed (${row.state.replaceAll("_", " ")})`}
      {agentId && <> on <Link className="underline underline-offset-2" to={`/${companyPrefix}/agents/${agentId}`}>agent {agentId.slice(0, 8)}</Link></>}
      {row.appliedBy && <span className="text-muted-foreground"> by {row.appliedBy.type}</span>}
      {(row.preRevisionId || row.postRevisionId) && (
        <span className="text-xs text-muted-foreground"> · revision {row.preRevisionId?.slice(0, 8) ?? "none"} → {row.postRevisionId?.slice(0, 8) ?? "none"}</span>
      )}
      {row.redacted && <span className="text-xs text-muted-foreground"> · details withheld (references a task you cannot read)</span>}
      {row.measurement && <MeasurementCard measurement={row.measurement} />}
    </li>
  );
}

/** Read-only organizational history: governed changes with before/after cards, plus the related native activity. */
export function GovernanceHistorySection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const [days, setDays] = useState<number>(14);
  const history = useInfiniteQuery({
    queryKey: ["governance", companyId, "history", days],
    // The period is fixed by the first page: later pages reuse its returned range with the cursor, so loading older
    // entries never shifts `from` and drops the tail of the list.
    initialPageParam: undefined as { cursor: string; from: string; to: string } | undefined,
    queryFn: ({ pageParam }) => {
      if (pageParam) return governanceApi.history(companyId, { ...pageParam, limit: 25 });
      const to = new Date();
      return governanceApi.history(companyId, { from: new Date(to.getTime() - days * DAY_MS).toISOString(), to: to.toISOString(), limit: 25 });
    },
    getNextPageParam: last => (last.nextCursor ? { cursor: last.nextCursor, from: last.range.from, to: last.range.to } : undefined),
  });
  const entries = history.data?.pages.flatMap(page => page.entries) ?? [];
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Organizational history">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">History</h3>
        <div className="flex items-center gap-2">
          <label className="text-xs text-muted-foreground" htmlFor="governance-history-period">Period</label>
          <NativeSelect id="governance-history-period" value={String(days)} onChange={event => setDays(Number(event.target.value))}>
            {PERIODS.map(value => <option key={value} value={value}>Last {value} days</option>)}
          </NativeSelect>
          <Button size="sm" variant="outline" type="button" onClick={() => void history.refetch()}>Refresh history</Button>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">
        Read-only. Applied and closed governance requests with the related native activity. Applied model, skill, routine,
        retirement and hire changes show measured results before and after the change; small or confounded samples are labeled,
        and no cost change is shown when cost is incomplete.
      </p>
      {history.isPending && <p role="status" className="text-sm text-muted-foreground">Loading history…</p>}
      {history.error && <p role="alert" className="text-sm text-destructive">{describeError(history.error).body}</p>}
      {history.data && entries.length === 0 && <p className="text-sm text-muted-foreground">No governed changes in this period.</p>}
      {entries.length > 0 && (
        <ol className="flex flex-col gap-2">
          {entries.map(entry => (
            <EntryRow key={entry.type === "request" ? `r:${entry.request.id}` : `a:${entry.activity.id}`} entry={entry} companyPrefix={companyPrefix} />
          ))}
        </ol>
      )}
      {history.hasNextPage && (
        <Button size="sm" variant="outline" type="button" disabled={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
          {history.isFetchingNextPage ? "Loading…" : "Load older entries"}
        </Button>
      )}
    </section>
  );
}

const VIA_LABELS: Record<GovernanceRecommendation["via"]["type"], string> = {
  governance_request: "Agents can propose it as an approval-gated request",
  native_board_control: "Native Board-only control",
  proposal_only: "Proposal only (not supported as an action)",
};

/** Read-only recommendations: nothing here acts; each item names the existing path to act on it. */
export function GovernanceRecommendationsSection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const recommendations = useQuery({
    queryKey: ["governance", companyId, "recommendations"],
    queryFn: () => governanceApi.recommendations(companyId),
  });
  const data = recommendations.data;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Evolution recommendations">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Recommendations</h3>
        <Button size="sm" variant="outline" type="button" onClick={() => void recommendations.refetch()}>Refresh recommendations</Button>
      </div>
      <p className="text-sm text-muted-foreground">
        Read-only and deterministic. Nothing is changed automatically. Each recommendation shows its evidence, sample size and rule.
      </p>
      {recommendations.isPending && <p role="status" className="text-sm text-muted-foreground">Loading recommendations…</p>}
      {recommendations.error && <p role="alert" className="text-sm text-destructive">{describeError(recommendations.error).body}</p>}
      {data && data.recommendations.length === 0 && <p className="text-sm text-muted-foreground">No recommendations for the last {data.window.days} days.</p>}
      {data && data.recommendations.length > 0 && (
        <ul className="flex flex-col gap-2">
          {data.recommendations.map(item => (
            <li key={item.id} className="rounded-md border border-border p-2 text-sm">
              <p className="font-medium">{item.title}</p>
              <p className="text-xs text-muted-foreground">{item.detail}</p>
              <p className="text-xs">
                {VIA_LABELS[item.via.type]}{item.via.action ? `: ${item.via.action.replaceAll("_", " ")}` : ""}{item.via.path ? ` (${item.via.path})` : ""}
                {" · "}sample {item.sampleSize}
                {item.agentIds.map(agentId => (
                  <span key={agentId}> · <Link className="underline underline-offset-2" to={`/${companyPrefix}/agents/${agentId}`}>agent {agentId.slice(0, 8)}</Link></span>
                ))}
              </p>
              <details className="text-xs">
                <summary className="cursor-pointer text-muted-foreground">Evidence and rule</summary>
                <pre className="mt-1 whitespace-pre-wrap break-all">{JSON.stringify(item.evidence, null, 2)}</pre>
                <p className="mt-1 text-muted-foreground">{item.rule}</p>
              </details>
            </li>
          ))}
        </ul>
      )}
      {data && (
        <details className="text-xs">
          <summary className="cursor-pointer text-muted-foreground">Not supported by governance</summary>
          <ul className="mt-1 list-disc pl-4">
            {data.unsupported.map(item => <li key={item.key}>{item.key.replaceAll("_", " ")}: {item.reason}</li>)}
          </ul>
        </details>
      )}
    </section>
  );
}
