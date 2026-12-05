import { describe, expect, it } from "vitest";

/**
 * Governance modules are imported by native services (task-retry, issues, goals, session preparation).
 * A static import from those entry points into a governance module that pulls in agent lifecycle or
 * approvals closes a cycle through the recovery ownership modules and breaks module initialization
 * (ReferenceError: Cannot access '__vite_ssr_import_N__' before initialization). Loading the same
 * entry order as recovery-deadline-acceptance.test.ts must succeed.
 */
describe("governance import graph", () => {
  // Cold loading of these entry points takes about 30 s when other suites load in parallel; an initialization cycle
  // fails fast with a ReferenceError, so the longer timeout does not hide one.
  it("loads the recovery deadline entry points without an initialization cycle", async () => {
    await expect(import("./helpers/recovery-preparation-failure.js")).resolves.toBeDefined();
    await expect(import("../services/task-retry.js")).resolves.toBeDefined();
    await expect(import("../services/recovery/ownership-invariant-report.js")).resolves.toBeDefined();
    await expect(import("../services/governance/policy.js")).resolves.toBeDefined();
  }, 180_000);
});
