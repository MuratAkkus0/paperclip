// @vitest-environment jsdom

import type { ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  GovernanceHealthMetrics, GovernancePerformance, GovernancePolicyRevisionHistoryEntry, GovernanceRecoveryIncident, GovernanceRequest, GovernanceSummary,
} from "@paperclipai/shared";

const summary = vi.hoisted(() => vi.fn());
const performance = vi.hoisted(() => vi.fn());
const revisions = vi.hoisted(() => vi.fn());
const health = vi.hoisted(() => vi.fn());
vi.mock("@/api/governance", () => ({ governanceApi: { summary, performance, revisions, health } }));

import {
  GovernanceHealthPanel, GovernancePolicyRevisionsSection, GovernanceRecoveryIncidentDetails, GovernanceRequestDetails, formatGovernanceDuration, pooledInterventionRate,
} from "./GovernanceOwnerPanels";

const AGENT_ID = "11111111-1111-4111-8111-111111111111";
const RUN_ID = "22222222-2222-4222-8222-222222222222";
const ISSUE_ID = "33333333-3333-4333-8333-333333333333";
const APPROVAL_ID = "44444444-4444-4444-8444-444444444444";
const ROUTINE_ID = "55555555-5555-4555-8555-555555555555";

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await new Promise(resolve => window.setTimeout(resolve, 0));
  }
}

function summaryData(overrides: Partial<GovernanceSummary> = {}): GovernanceSummary {
  return {
    generatedAt: "2026-12-05T00:00:00.000Z", range: { from: "2026-11-28T00:00:00.000Z", to: "2026-12-05T00:00:00.000Z" },
    mode: "approval", emergencyStop: false, objectives: [], blocked: { total: 0, truncated: false, rows: [] }, requests: [], recovery: [],
    cost: { knownSpendCents: null, eventCount: 0, unpricedEventCount: 0, unknownBillingEventCount: 0, estimatedEventCount: 0,
      pendingRunCount: 0, complete: false },
    decisions: [], decisionsTruncated: false, notifications: [],
    health: { level: "healthy", signals: [], unmeasured: ["Deadline-work queues are not measured."], rules: {} }, ...overrides,
  };
}

const noStats = { count: 0, p50Ms: null, p90Ms: null };

function healthMetrics(overrides: Partial<GovernanceHealthMetrics> = {}): GovernanceHealthMetrics {
  const queue = (name: GovernanceHealthMetrics["queues"][number]["queue"]) => ({
    queue: name, open: 0, overdue: 0, oldestOverdueSince: null, lastSuccessAt: null, lastSuccessSource: null, truncated: false,
  });
  return {
    generatedAt: "2026-12-05T00:00:00.000Z", range: { from: "2026-11-28T00:00:00.000Z", to: "2026-12-05T00:00:00.000Z" }, mode: "approval",
    queues: [queue("objectives"), queue("experiments"), queue("notifications"), queue("provider_recovery")],
    recoveryLatency: { ...noStats, truncated: false }, recoveryFailures: { total: 0, byReason: [], ownerCancelled: 0 },
    duplicateSuppression: { idempotentReplays: 0, duplicateRequestsRefused: 0, notificationsDeduplicated: 0 },
    policyDenials: { total: 0, byReason: [], truncated: false },
    approvalDelays: { createdToDecision: noStats, decisionToApply: noStats, createdToApply: noStats, truncated: false },
    experimentOutcomes: { kept: 0, rolledBack: 0, stopped: 0, insufficientEvidence: 0 },
    unmeasured: ["Worker run times are process-local."], rules: {}, ...overrides,
  };
}

function rate(numerator: number, denominator: number) {
  return { numerator, denominator, value: denominator ? numerator / denominator : null, lower: null, upper: null };
}

function performanceData(pairs: Array<[number, number]>): GovernancePerformance {
  return {
    generatedAt: "2026-12-05T00:00:00.000Z", window: { from: "2026-11-05T00:00:00.000Z", to: "2026-12-05T00:00:00.000Z", days: 30 },
    agentId: null, minSample: 10,
    cohorts: pairs.map(([n, d]) => ({ rates: { humanIntervention: rate(n, d) } }) as unknown as GovernancePerformance["cohorts"][number]),
    verifiedObjectiveProgress: [],
    revenueProfit: { revenueCents: null, profitCents: null, missingReason: "not_available_natively" },
    provenance: { sources: [], rules: {}, runsConsidered: 0, runLimit: 1000, truncated: false, notes: [] },
  };
}

function request(overrides: Partial<GovernanceRequest> = {}): GovernanceRequest {
  return {
    id: "66666666-6666-4666-8666-666666666666", action: "routine_pause", target: { type: "routine", id: ROUTINE_ID },
    params: { routineId: ROUTINE_ID }, paramsHash: "a".repeat(64), expectedRevision: "rev-1", incidentId: null, issueId: null,
    sourceRunId: null, approvalId: APPROVAL_ID, appliedBy: null, state: "rejected", origin: "agent", policyRevision: 3,
    expiresAt: "2026-12-06T00:00:00.000Z", preRevisionId: null, postRevisionId: null, result: null,
    requestedByAgentId: AGENT_ID, requesterRunId: RUN_ID, createdAt: "2026-12-05T00:00:00.000Z", appliedAt: null,
    description: { title: "Pause routine", summary: "Pause the routine until resumed." },
    displayParams: { routineId: ROUTINE_ID, apiKey: "***REDACTED***" },
    closure: { reason: "rejected", source: "derived", closedAt: null, decisionNote: "Not this week." },
    ...overrides,
  };
}

function incident(overrides: Partial<GovernanceRecoveryIncident> = {}): GovernanceRecoveryIncident {
  return {
    id: "77777777-7777-4777-8777-777777777777", issueId: ISSUE_ID, runId: RUN_ID, kind: "native_provider_usage_limit", state: "active",
    errorCode: "native_provider_usage_limit", attemptCount: 1, maxAttempts: 3, lastAttemptAt: null,
    resetAt: "2026-12-05T10:00:00.000Z", resetSource: "provider", automatic: true,
    nextRetryAt: "2026-12-05T10:02:00.000Z", nextRetryBasis: "reset_plus_grace",
    retryRequestId: null, retryState: null, retryRunId: null, retryRunStatus: null, outcome: null,
    nextAction: "Paperclip will retry.", updatedAt: "2026-12-05T09:00:00.000Z", ...overrides,
  };
}

describe("governance owner panels", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  async function render(node: ReactNode) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    flushSync(() => root!.render(
      <QueryClientProvider client={client}><MemoryRouter>{node}</MemoryRouter></QueryClientProvider>,
    ));
    await settle();
  }

  afterEach(() => {
    if (root) flushSync(() => root!.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
    summary.mockReset();
    performance.mockReset();
    revisions.mockReset();
    health.mockReset();
  });

  it("pools the intervention rate over cohorts and reports unknown without observed issues", () => {
    expect(pooledInterventionRate(performanceData([[1, 4], [2, 6]]))).toEqual({ numerator: 3, denominator: 10, value: 0.3 });
    expect(pooledInterventionRate(performanceData([[0, 0]])).value).toBeNull();
  });

  it("shows the health level, its signals, what is not measured and the intervention metric", async () => {
    summary.mockResolvedValue(summaryData({ emergencyStop: true, health: {
      level: "critical", unmeasured: ["Deadline-work queues are not measured."], rules: { overdue_recovery: "rule text" },
      signals: [
        { key: "emergency_stop", level: "attention", count: 1, message: "The emergency stop is on." },
        { key: "overdue_recovery", level: "critical", count: 2, message: "2 automatic provider retries are overdue." },
      ],
    } }));
    performance.mockResolvedValue(performanceData([[1, 4], [2, 6]]));
    await render(<GovernanceHealthPanel companyId="co" />);
    expect(container!.querySelector("[data-health-level]")?.textContent).toBe("Critical");
    expect(container!.textContent).toContain("emergency stop on");
    const signals = container!.querySelector('[aria-label="Health signals"]')!;
    expect(signals.textContent).toContain("2 automatic provider retries are overdue.");
    expect(container!.textContent).toContain("Not measured: Deadline-work queues are not measured.");
    expect(container!.textContent).toContain("30% (3/10 cohort-issue pairs");
    expect(performance).toHaveBeenCalledWith("co", { windowDays: 30 });
  });

  it("shows the health metrics from the health read, labelling unknown and unrecorded values", async () => {
    summary.mockResolvedValue(summaryData());
    performance.mockResolvedValue(performanceData([]));
    const metrics = healthMetrics();
    metrics.queues[0] = { ...metrics.queues[0]!, open: 3, overdue: 1, oldestOverdueSince: "2026-12-04T00:00:00.000Z",
      lastSuccessAt: "2026-12-05T08:00:00.000Z", lastSuccessSource: "process_memory" };
    metrics.queues[3] = { ...metrics.queues[3]!, lastSuccessAt: "2026-12-05T07:00:00.000Z", lastSuccessSource: "activity_log" };
    health.mockResolvedValue({ ...metrics,
      recoveryLatency: { count: 2, p50Ms: 10 * 60_000, p90Ms: 30 * 60_000, truncated: false },
      recoveryFailures: { total: 1, byReason: [{ reason: "reset_stale", count: 1 }], ownerCancelled: 2 },
      duplicateSuppression: { idempotentReplays: 4, duplicateRequestsRefused: 1, notificationsDeduplicated: 2 },
      policyDenials: { total: 1, byReason: [{ reason: "Daily governance proposal limit reached.", status: 403, count: 1 }], truncated: false },
      experimentOutcomes: { kept: 1, rolledBack: 2, stopped: 0, insufficientEvidence: 0 } });
    await render(<GovernanceHealthPanel companyId="co" />);
    const list = container!.querySelector('[aria-label="Governance health metrics"]')!;
    const objectives = list.querySelector('[data-queue="objectives"]')!.textContent!;
    expect(objectives).toContain("Objectives");
    expect(objectives).toContain("(this server process)");
    expect(list.querySelector('[data-queue="experiments"]')!.textContent).toContain("Not recorded");
    expect(list.querySelector('[data-queue="provider_recovery"]')!.textContent).toContain("(last recorded settlement)");
    const text = list.textContent!;
    expect(text).toContain("p50 10m · p90 30m");
    expect(text).toContain("reset stale (1)");
    expect(text).toContain("owner cancelled 2");
    expect(text).toContain("4 idempotent replays · 1 duplicate requests refused · 2 notifications deduplicated");
    expect(text).toContain("Daily governance proposal limit reached. (1)");
    expect(text).toContain("Unknown: no request was decided in this period.");
    expect(text).toContain("1 kept · 2 rolled back");
    expect(text).toContain("Not measured: Worker run times are process-local.");
    expect(health).toHaveBeenCalledWith("co");
  });

  it("keeps the health panel usable when the health metrics read fails", async () => {
    summary.mockResolvedValue(summaryData());
    performance.mockResolvedValue(performanceData([]));
    health.mockRejectedValue(new Error("Enable governance to read governance health metrics."));
    await render(<GovernanceHealthPanel companyId="co" />);
    expect(container!.querySelector("[data-health-level]")?.textContent).toBe("Healthy");
    expect(container!.textContent).toContain("Health metrics unavailable");
  });

  it("formats durations compactly", () => {
    expect(formatGovernanceDuration(5_000)).toBe("5s");
    expect(formatGovernanceDuration(10 * 60_000)).toBe("10m");
    expect(formatGovernanceDuration(3 * 3_600_000)).toBe("3.0h");
    expect(formatGovernanceDuration(72 * 3_600_000)).toBe("3.0d");
  });

  it("labels a healthy state and an unknown intervention rate", async () => {
    summary.mockResolvedValue(summaryData());
    performance.mockResolvedValue(performanceData([]));
    await render(<GovernanceHealthPanel companyId="co" />);
    expect(container!.querySelector("[data-health-level]")?.textContent).toBe("Healthy");
    expect(container!.textContent).toContain("No overdue recovery, stuck request");
    expect(container!.textContent).toContain("Unknown: no issue was observed in this window.");
  });

  it("shows a rejected request's scope, sanitized parameters, risk, policy, evidence and rejection reason", async () => {
    await render(<GovernanceRequestDetails item={request()} currentRevision={4} companyPrefix="CO" />);
    const text = container!.textContent!;
    expect(text).toContain("Pause routine · Pause the routine until resumed.");
    expect(text).toContain("Low · reversible");
    expect(container!.querySelector('[aria-label="Request parameters"]')!.textContent).toContain("***REDACTED***");
    expect(text).toContain("Not computed before apply.");
    expect(text).toContain("Needs native Board approval");
    expect(text).toContain("Bound to policy revision 3 (current is 4).");
    expect(text).toContain("The native approval was rejected.");
    expect(text).toContain("Decision note: Not this week.");
    expect(container!.querySelector(`a[href="/CO/approvals/${APPROVAL_ID}"]`)).not.toBeNull();
    expect(container!.querySelector(`a[href="/CO/agents/${AGENT_ID}/runs/${RUN_ID}"]`)).not.toBeNull();
  });

  it("shows the applied result as the impact plan and the automatic policy result", async () => {
    await render(<GovernanceRequestDetails companyPrefix="CO" currentRevision={3} item={request({
      action: "worker_hire", state: "succeeded", appliedBy: { type: "system", id: "governance-requests" }, approvalId: null,
      appliedAt: "2026-12-05T01:00:00.000Z", closure: null, result: { agentId: AGENT_ID },
    })} />);
    const text = container!.textContent!;
    expect(text).toContain("High · not automatically reversible");
    expect(container!.querySelector('[aria-label="Applied result"]')!.textContent).toContain(AGENT_ID);
    expect(text).toContain("Applied automatically");
    expect(text).toContain("(current).");
    expect(text).not.toContain("Closed");
  });

  it("shows a recovery incident's error class, attempts, next retry, queue state, outcome and manual retry link", async () => {
    await render(<GovernanceRecoveryIncidentDetails incident={incident()} companyPrefix="CO" />);
    let text = container!.textContent!;
    expect(text).toContain("native_provider_usage_limit");
    expect(text).toContain("1 of 3");
    expect(text).toContain("reset plus company grace");
    expect(text).toContain("No Retry request queued");
    expect(text).toContain("Pending · incident active");
    expect(container!.querySelector(`a[href="/CO/issues/${ISSUE_ID}"]`)!.textContent).toContain("native Retry");
    flushSync(() => root!.unmount());
    container!.remove();
    root = undefined;

    await render(<GovernanceRecoveryIncidentDetails companyPrefix="CO" incident={incident({
      nextRetryAt: null, nextRetryBasis: null, automatic: false, retryRequestId: RUN_ID, retryState: "completed", retryRunStatus: "succeeded",
      outcome: { state: "requested", reason: null, decidedAt: "2026-12-05T10:02:00.000Z" },
    })} />);
    text = container!.textContent!;
    expect(text).toContain("Already requested");
    expect(text).toContain("Retry request completed · run succeeded");
    expect(text).toContain("Automatic Retry requested");
  });

  it("lists policy revisions with changes from the previous revision", async () => {
    const policy = { schemaVersion: 1 as const, mode: "approval" as const, emergencyStop: false };
    const entries: GovernancePolicyRevisionHistoryEntry[] = [
      { revision: 3, policy: { ...policy, emergencyStop: true }, authorizedBy: "user-123456789", authorizedAt: "2026-12-05T00:00:00.000Z",
        previousRevision: 2, changes: [{ path: "emergencyStop", before: false, after: true }] },
      { revision: 2, policy, authorizedBy: null, authorizedAt: null, previousRevision: 1, changes: [] },
      { revision: 1, policy, authorizedBy: null, authorizedAt: null, previousRevision: null, changes: null },
    ];
    revisions.mockResolvedValue(entries);
    await render(<GovernancePolicyRevisionsSection companyId="co" />);
    expect(container!.querySelector('[aria-label="Changes in revision 3"]')!.textContent).toBe("emergencyStop: false → true");
    expect(container!.textContent).toContain("No field changed from revision 1.");
    expect(container!.textContent).toContain("Changes not computed: the previous revision is outside the listed range.");
    expect(container!.textContent).toContain("by user user-123");
  });

  it("labels an empty revision history", async () => {
    revisions.mockResolvedValue([]);
    await render(<GovernancePolicyRevisionsSection companyId="co" />);
    expect(container!.textContent).toContain("No policy has been saved yet");
  });
});
