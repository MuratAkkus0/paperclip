// @vitest-environment jsdom

import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { GovernanceRecoveryIncident } from "@paperclipai/shared";

vi.mock("@/api/governance", () => ({ governanceApi: {} }));

import { GovernanceRecoveryIncidentDetails } from "./GovernanceOwnerPanels";
import { describeRecoveryConfiguration } from "./GovernanceSettingsSection";

const ISSUE_ID = "33333333-3333-4333-8333-333333333333";

function incident(overrides: Partial<GovernanceRecoveryIncident> = {}): GovernanceRecoveryIncident {
  return {
    id: "77777777-7777-4777-8777-777777777777", issueId: ISSUE_ID, runId: null, kind: "native_provider_usage_limit", state: "active",
    errorCode: "native_provider_usage_limit", attemptCount: 0, maxAttempts: null, lastAttemptAt: null,
    resetAt: "2026-12-05T10:00:00.000Z", resetSource: "provider", automatic: true,
    nextRetryAt: "2026-12-05T10:02:41.000Z", nextRetryBasis: "reset_plus_grace",
    retryRequestId: null, retryState: null, retryRunId: null, retryRunStatus: null, outcome: null,
    nextAction: "Paperclip will retry.", updatedAt: "2026-12-05T09:00:00.000Z", ...overrides,
  };
}

describe("governance recovery configuration (UI)", () => {
  let container: HTMLDivElement | undefined;
  let root: Root | undefined;

  function render(value: GovernanceRecoveryIncident) {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    flushSync(() => root!.render(<MemoryRouter><GovernanceRecoveryIncidentDetails incident={value} companyPrefix="CO" /></MemoryRouter>));
    return container.textContent ?? "";
  }

  afterEach(() => {
    if (root) flushSync(() => root!.unmount());
    container?.remove();
    root = undefined;
    container = undefined;
  });

  it("describes only the optional fields the owner set", () => {
    expect(describeRecoveryConfiguration({ graceSeconds: 120, dailyLimit: 5 })).toBe("");
    expect(describeRecoveryConfiguration({ graceSeconds: 120, dailyLimit: 5, jitterSeconds: 0 })).toBe("");
    const text = describeRecoveryConfiguration({ graceSeconds: 120, dailyLimit: 5,
      excludedAgentIds: ["11111111-1111-4111-8111-111111111111"], allowedFailureClasses: ["rate_limit"], maxAttemptsPerIncident: 2,
      maxRecoveryAgeHours: 48, backoffCeilingSeconds: 600, jitterSeconds: 30 });
    for (const part of ["1 excluded agent(s)", "only rate limit", "at most 2 attempt(s)", "48 hours", "up to 600 seconds", "30 seconds of stable jitter"])
      expect(text).toContain(part);
  });

  it("shows the policy delay, a pending policy refusal and a refusal outcome", () => {
    expect(render(incident({ policyDelaySeconds: 161, policyRefusal: null }))).toContain("reset plus 161s company grace, backoff and jitter");
    flushSync(() => root!.unmount());
    container!.remove();

    let text = render(incident({ nextRetryAt: null, nextRetryBasis: null, policyDelaySeconds: null,
      policyRefusal: "governance_recovery_agent_excluded" }));
    expect(text).toContain("Not retried automatically under the company recovery policy");
    expect(text).toContain("Agent excluded from automatic recovery");
    flushSync(() => root!.unmount());
    container!.remove();

    text = render(incident({ nextRetryAt: null, nextRetryBasis: null, automatic: false,
      outcome: { state: "not_requested", reason: "governance_recovery_expired", decidedAt: "2026-12-05T10:00:00.000Z" } }));
    expect(text).toContain("Older than the company maximum recovery age");
    // Without the optional fields the existing wording is unchanged.
    flushSync(() => root!.unmount());
    container!.remove();
    expect(render(incident())).toContain("reset plus company grace;");
  });
});
