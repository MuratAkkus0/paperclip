import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DEFAULT_GOVERNANCE_POLICY, governancePolicySchema, updateGovernancePolicySchema } from "@paperclipai/shared";
import { describe, expect, it } from "vitest";

/** Keeps doc/governance/policy-example.json valid against the shared policy schema. */
const examplePath = fileURLToPath(new URL("../../../doc/governance/policy-example.json", import.meta.url));
const example = JSON.parse(readFileSync(examplePath, "utf8")) as Record<string, unknown>;

describe("governance policy example", () => {
  it("parses unchanged against the shared policy schema and the owner update body", () => {
    expect(governancePolicySchema.parse(example)).toEqual(example);
    expect(updateGovernancePolicySchema.safeParse({ expectedRevision: 0, policy: example }).success).toBe(true);
  });

  it("documents the rules the schema enforces", () => {
    // The default (no row) policy is Disabled.
    expect(governancePolicySchema.parse(DEFAULT_GOVERNANCE_POLICY)).toMatchObject({ mode: "disabled", emergencyStop: false });
    // Automatic apply only in Policy autonomy; the owner may list any kind except the approval-free recovery cancel.
    const autonomy = { ...example, mode: "policy_autonomy", autoApply: { kinds: ["routine_pause", "experiment_rollback"], dailyLimit: 3 } };
    expect(governancePolicySchema.safeParse(autonomy).success).toBe(true);
    expect(governancePolicySchema.safeParse({ ...autonomy, mode: "approval" }).success).toBe(false);
    for (const kind of ["agent_set_model", "agent_set_skills", "worker_hire", "agent_soft_retire", "experiment_start"]) {
      expect(governancePolicySchema.safeParse({ ...autonomy, autoApply: { kinds: [kind] } }).success, kind).toBe(true);
    }
    expect(governancePolicySchema.safeParse({ ...autonomy, autoApply: { kinds: ["cancel_provider_recovery"] } }).success).toBe(false);
    expect(governancePolicySchema.safeParse({ ...autonomy, autoApply: { kinds: ["routine_pause"], dailyLimit: 501 } }).success).toBe(false);
    // A governed hire needs a positive budget cap (zero means no cap natively) and never allows the ceo role.
    const hire = example.hire as Record<string, unknown>;
    expect(governancePolicySchema.safeParse({ ...example, hire: { ...hire, maxMonthlyBudgetCents: 0 } }).success).toBe(false);
    expect(governancePolicySchema.safeParse({ ...example, hire: { ...hire, allowedRoles: ["ceo"] } }).success).toBe(false);
    // Unknown keys are refused (strict schema), so a typo never silently widens anything.
    expect(governancePolicySchema.safeParse({ ...example, budgets: { autoRaise: true } }).success).toBe(false);
  });
});
