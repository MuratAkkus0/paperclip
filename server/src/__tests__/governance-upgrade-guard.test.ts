import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as schema from "@paperclipai/db";
import {
  GOVERNANCE_AGENT_DAILY_PROPOSAL_LIMIT, GOVERNANCE_AUTO_APPLY_KINDS, GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT,
  GOVERNANCE_DEFAULT_REQUEST_EXPIRY_HOURS, GOVERNANCE_MAX_AGENT_DAILY_PROPOSAL_LIMIT, GOVERNANCE_MAX_AUTO_APPLY_DAILY_LIMIT,
  GOVERNANCE_MAX_REQUEST_EXPIRY_HOURS, GOVERNANCE_OWNER_DECISION_KINDS, GOVERNANCE_REQUEST_ACTIONS, governanceModeSchema,
  governanceOwnerDecisionSettings, governancePolicySchema, governanceRequestSchema,
} from "@paperclipai/shared";
import { getTableName } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { governanceRoutes } from "../routes/governance.js";
import { buildOpenApiDocument } from "../routes/openapi.js";
import { GOVERNANCE_KIND_HANDLERS } from "../services/governance/request-kinds.js";

/**
 * Fast, database-free guard for the fork's AI Governance feature. It fails with the file and the doc/governance/
 * upstream-patch-map.md section to look at when a merge from upstream (or an edit of our own code) drops a governance
 * hook, route, contract value, table, migration or runner source pin. Behaviour itself is covered by the
 * governance-*.integration.test.ts suites; this file only pins what must not disappear unnoticed.
 */
const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
const read = (path: string) => readFileSync(`${repoRoot}${path}`, "utf8");
/** Source without whole-line comments, so a call that was commented out no longer counts as present. */
const code = (path: string) => read(path).replace(/^\s*\/\*[\s\S]*?\*\//gm, "").replace(/^\s*\/\/.*$/gm, "");

// Upstream-owned files that carry a governance hook: [file, upstream-patch-map section, what must stay, patterns].
const SEAMS: Array<[string, string, string, RegExp[]]> = [
  ["server/src/app.ts", "Phase 1 increment", "mount the governance router under /api",
    [/import \{ governanceRoutes \} from "\.\/routes\/governance\.js"/, /api\.use\(governanceRoutes\(db,/]],
  ["server/src/index.ts", "Phase 2 objective planning, Phase 4 increment B, Spec 10 owner notifications",
    "register the governance-objectives, governance-experiments and governance-notifications delivery queues",
    [/registerGovernanceObjectiveWork\(db,/, /registerGovernanceExperimentWork\(db,/, /registerGovernanceNotificationWork\(db,/]],
  ["server/src/index.ts", "Owner decision delegation", "register the governance-owner-decisions delivery queue worker",
    [/registerGovernanceOwnerDecisionWork\(db,/]],
  ["server/src/services/delivery-work-notifications.ts", "Owner decision delegation", "name the governance-owner-decisions delivery queue",
    [/governanceOwnerDecisions: "governance-owner-decisions"/]],
  ["server/src/services/issue-thread-interactions.ts", "Owner decision delegation",
    "file a new delegable interaction for the decider inside the create transaction",
    [/import \{ notifyGovernanceOwnerDecision \} from "\.\/governance\/owner-decision-notify\.js"/,
      /notifyGovernanceOwnerDecision\(tx as unknown as Db, \{ itemType: "interaction", row \}\)/]],
  ["server/src/services/decisions.ts", "Owner decision delegation", "file a new decision card for the decider after it is created",
    [/import \{ notifyGovernanceOwnerDecision \} from "\.\/governance\/owner-decision-notify\.js"/,
      /notifyGovernanceOwnerDecision\(dbOrTx, \{ itemType: "decision", row: created \}\)/]],
  ["server/src/routes/issues.ts", "Owner decision delegation",
    "export queueResolvedInteractionContinuationWakeup (the decider's answer reproduces the native continuation wake)",
    [/export async function queueResolvedInteractionContinuationWakeup\(/]],
  ["server/src/routes/openapi.ts", "Owner decision delegation", "register the owner-decisions paths and their agent-or-owner security",
    [/registerGovernanceOwnerDecisionPaths\(registry, governancePath,/, /applyGovernanceOwnerDecisionSecurity\(operation, method, path, governancePath,/]],
  ["server/src/services/delivery-work-notifications.ts", "Phase 2 objective planning, Phase 4 increment B",
    "name the three governance delivery queues",
    [/governanceObjectives: "governance-objectives"/, /governanceExperiments: "governance-experiments"/, /governanceNotifications: "governance-notifications"/]],
  ["server/src/routes/openapi.ts", "Phase 1 increment",
    "register the governance paths and give agent-* paths agent run auth",
    [/const governancePath = "\/api\/companies\/\{companyId\}\/governance"/, /path\.startsWith\(`\$\{governancePath\}\/agent-`\)/]],
  ["server/src/services/issues.ts", "Phase 2 objective planning, Phase 3 increment B and continuity fixes",
    "notify governance objectives inside the issue update transaction and keep the retirement assignment checks",
    [/notifyGovernanceObjectives\(tx, receiptExisting\.companyId, goalId\)/, /assertExecutionPolicyParticipantsAcceptAssignment\(/,
      /retirementContinuation: options\.assignmentContinuation\?\.agentId === data\.assigneeAgentId/,
      /assignmentContinuation\?: \{ source: "execution_policy" \| "confirmation_return"; agentId: string \}/]],
  ["server/src/services/goals.ts", "Phase 2 objective planning", "notify governance objectives when a goal status changes inside the update transaction",
    [/notifyGovernanceObjectives\(tx, existing\.companyId, id\)/]],
  ["server/src/services/task-retry.ts", "Phase 1 increment",
    "check the owner stop and recovery limits at the native Retry commit boundary",
    [/assertProviderRecoveryEnabled\(tx, input\.companyId,/]],
  ["server/src/services/native-runtime/provider-limit-resume.ts", "Phase 1 increment, Spec 9.3-9.5 recovery configuration",
    "name the governance refusal reasons that end an automatic Retry",
    [/governance_recovery_daily_limit:/, /governance_recovery_stopped:/, /governance_recovery_agent_excluded:/,
      /governance_recovery_class_excluded:/, /governance_recovery_attempts_exhausted:/, /governance_recovery_expired:/]],
  ["server/src/services/heartbeat/session-preparation.ts", "Phase 4 increment A",
    "stamp run attribution when governance is not disabled",
    [/stampRunAttributionWhenGoverned\(db, agent\.companyId, context, buildRunAttributionStamp\(/]],
  ["server/src/services/agent-assignability.ts", "Phase 3 increment B and continuity fixes",
    "close new assignments to a retiring agent",
    [/export async function agentAssignmentsClosed\(/, /export async function assertAgentAcceptsNewAssignment\(/,
      /export async function assertExecutionPolicyParticipantsAcceptAssignment\(/, /retirementContinuation/]],
  ["server/src/services/company-skills.ts", "Phase 2 capabilities, summary and starter routines",
    "export resolveAgentConfiguredModel and use it for the agent config snapshot",
    [/export function resolveAgentConfiguredModel\(/, /model: resolveAgentConfiguredModel\(agent\)/]],
  ["server/src/modules/agent-lifecycle/index.ts", "Phase 4 increment B",
    "export updateAgentConfigurationInTransaction for governed model, skill and experiment changes",
    [/export function updateAgentConfigurationInTransaction\(/]],
  ["server/src/services/agent-lifecycle.ts", "Phase 4 increment B", "wrap updateAgentConfigurationInTransaction",
    [/export function updateAgentConfigurationInTransaction\(/]],
  ["server/src/services/issue-execution-policy.ts", "Phase 3 increment B, continuity fixes",
    "export executionPolicyAssignmentContinuation", [/export function executionPolicyAssignmentContinuation\(/]],
  ["server/src/routes/issues.ts", "Phase 3 increment B, continuity fixes",
    "pass the execution-policy continuation on issue PATCH and recovery-action resolve",
    [/executionPolicyAssignmentContinuation\(\{ transitionPatch: updateFields \}\)/, /executionPolicyAssignmentContinuation\(\{/]],
  ["server/src/services/execution-workspaces.ts", "Phase 3 increment B, continuity fixes", "pass the continuation on quarantine restore",
    [/executionPolicyAssignmentContinuation\(\{ transitionPatch: transition\.patch \}\)/]],
  ["server/src/services/native-runtime/status-decision-committer.ts", "Phase 3 increment B, continuity fixes",
    "let a retiring stage reviewer continue under the task's execution policy",
    [/assignmentContinuation: \{ source: "execution_policy", agentId: reviewStageAgentId \}/]],
  ["server/src/services/issue-thread-interactions.ts", "Phase 3 increment B, continuity fixes",
    "pass confirmation_return continuation for the creator agent", [/source: "confirmation_return"/]],
  ["server/src/services/heartbeat/scheduling.ts", "Phase 3 increment B, continuity fixes",
    "treat monitor recovery of a retiring assignee as continuation",
    [/agentAssignmentsClosed\(/, /assignmentContinuation: \{ source: "monitor_recovery"/]],
  ["server/src/services/routines.ts", "Phase 3 increment B, continuity fixes",
    "suppress automatic firing for a retiring assignee and keep activation strict",
    [/agentAssignmentsClosed\(db, routine\.companyId, routine\.assigneeAgentId\)/, /agentAssignmentsClosed\(db, row\.routine\.companyId, row\.routine\.assigneeAgentId\)/]],
  ["server/src/services/recovery/service.ts", "Phase 3 increment B", "skip a retiring creator in reconcileUnassignedBlockingIssues",
    [/agentAssignmentsClosed\(db, candidate\.companyId, creatorAgent\.id\)/]],
  ["server/src/services/task-watchdogs.ts", "Phase 3 increment B", "skip a retiring watchdog agent in evaluateWatchdog",
    [/agentAssignmentsClosed\(db, watchdog\.companyId, watchdog\.watchdogAgentId\)/]],
  ["server/src/services/headless-task-queue.ts", "Phase 3 increment B", "refuse a claim of new work by a retiring agent and let it pop only its own work",
    [/assertAgentAcceptsNewAssignment\(tx, companyId, actor\.agentId,/, /agentAssignmentsClosed\(tx, companyId, actor\.agentId\)/]],
  ["server/src/services/headless-task-workflows.ts", "Phase 3 increment B", "check assignment in assignTask and update",
    [/assertAgentAcceptsNewAssignment\(tx, issue\.companyId, resolvedAgentId,/, /assertAgentAcceptsNewAssignment\(tx, issue\.companyId, nextAssigneeAgentId,/]],
  ["server/src/services/headless-labels-batch.ts", "Phase 3 increment B", "check assignment in batch label updates",
    [/assertAgentAcceptsNewAssignment\(tx, companyId, assigneeAgentId\)/]],
  ["server/src/services/headless-post-group-commit.ts", "Phase 3 increment B", "check assignment on post group commit",
    [/assertAgentAcceptsNewAssignment\(tx, companyId, assigneeAgentId\)/]],
  ["server/src/services/headless-managed-pool.ts", "Phase 3 increment B", "keep new items queued for a retiring pool agent",
    [/agentAssignmentsClosed\(tx, companyId, agentRow\.id\)/]],
  ["server/src/routes/headless-channels-schemas.ts", "Phase 3 increment B", "check assignment when a channel task assignee changes",
    [/assertAgentAcceptsNewAssignment\(tx, locked\.companyId, nextAssigneeAgentId,/]],
  ["server/src/services/chat-channels.ts", "Phase 3 increment B, continuity fixes", "hold intake unassigned for a retiring endpoint agent",
    [/agentAssignmentsClosed\(/, /intakeAssignmentsClosed/]],
  ["server/src/services/email-channels.ts", "Phase 3 increment B, continuity fixes", "hold intake unassigned for a retiring endpoint agent",
    [/agentAssignmentsClosed\(tx, current\.companyId, current\.assignedAgentId\)/, /agentAssignmentsClosed\(tx, endpoint\.companyId, endpoint\.assignedAgentId\)/]],
];

describe("governance upgrade guard: upstream seams", () => {
  it.each(SEAMS)("%s keeps its governance hook (upstream-patch-map: %s)", (file, section, purpose, patterns) => {
    const src = code(file);
    const missing = patterns.filter(pattern => !pattern.test(src)).map(String);
    expect(missing, `${file} must still ${purpose} (upstream-patch-map: ${section}). Re-apply the fork hook after the merge; missing: ${missing.join(", ")}`).toEqual([]);
  });

  it("exposes the governance helpers that native services import", async () => {
    const assignability = await import("../services/agent-assignability.js");
    for (const name of ["agentAssignmentsClosed", "assertAgentAcceptsNewAssignment", "assertAssignableAgent", "assertExecutionPolicyParticipantsAcceptAssignment"]) {
      expect(typeof (assignability as Record<string, unknown>)[name], `agent-assignability.ts must export ${name} (upstream-patch-map: Phase 3 increment B)`).toBe("function");
    }
    const hostLinks = await import("../services/agent-invented-host-links.js");
    expect(hostLinks.BOARD_ROUTE_ROOTS.has("governance"), "agent-invented-host-links.ts BOARD_ROUTE_ROOTS lost \"governance\": agent-written /governance links would be treated as invented").toBe(true);
    const policy = await import("../services/issue-execution-policy.js");
    expect(typeof policy.executionPolicyAssignmentContinuation, "issue-execution-policy.ts must export executionPolicyAssignmentContinuation (upstream-patch-map: Phase 3 continuity fixes)").toBe("function");
  }, 60_000);
});

// Sorted, express-style. An accidental removal or rename of a route fails here; a deliberate addition updates this list.
const ROUTES = [
  "GET /companies/:companyId/governance",
  "GET /companies/:companyId/governance/agent-capabilities",
  "GET /companies/:companyId/governance/agent-lessons",
  "GET /companies/:companyId/governance/agent-metrics",
  "GET /companies/:companyId/governance/agent-policy",
  "GET /companies/:companyId/governance/agent-recovery",
  "GET /companies/:companyId/governance/agent-requests",
  "GET /companies/:companyId/governance/capabilities",
  "GET /companies/:companyId/governance/experiments",
  "GET /companies/:companyId/governance/health",
  "GET /companies/:companyId/governance/history",
  "GET /companies/:companyId/governance/lessons",
  "GET /companies/:companyId/governance/objectives",
  "GET /companies/:companyId/governance/owner-decisions",
  "GET /companies/:companyId/governance/performance",
  "GET /companies/:companyId/governance/recommendations",
  "GET /companies/:companyId/governance/recovery",
  "GET /companies/:companyId/governance/requests",
  "GET /companies/:companyId/governance/retirements",
  "GET /companies/:companyId/governance/revisions",
  "GET /companies/:companyId/governance/starter-routines",
  "GET /companies/:companyId/governance/summary",
  "PATCH /companies/:companyId/governance",
  "PATCH /companies/:companyId/governance/objectives/:goalId",
  "POST /companies/:companyId/governance/agent-lessons",
  "POST /companies/:companyId/governance/agent-requests",
  "POST /companies/:companyId/governance/agent-requests/check",
  "POST /companies/:companyId/governance/experiments/:experimentId/stop",
  "POST /companies/:companyId/governance/lessons",
  "POST /companies/:companyId/governance/lessons/:lessonId/reject",
  "POST /companies/:companyId/governance/lessons/:lessonId/supersede",
  "POST /companies/:companyId/governance/lessons/:lessonId/verify",
  "POST /companies/:companyId/governance/owner-decisions/:itemType/:itemId/answer",
  "POST /companies/:companyId/governance/owner-decisions/:itemType/:itemId/escalate",
  "POST /companies/:companyId/governance/policy/preview",
  "POST /companies/:companyId/governance/recovery/:actionId/cancel",
  "POST /companies/:companyId/governance/requests/:requestId/apply",
  "POST /companies/:companyId/governance/retirements/:retirementId/reinstate",
  "POST /companies/:companyId/governance/starter-routines/:templateKey",
];

describe("governance upgrade guard: route surface", () => {
  const stack = (governanceRoutes({} as never) as unknown as {
    stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }>;
  }).stack;
  const registered = stack.flatMap(layer => layer.route
    ? Object.keys(layer.route.methods).map(method => `${method.toUpperCase()} ${layer.route!.path}`) : []).sort();

  it("registers exactly the expected governance routes in server/src/routes/governance.ts", () => {
    expect(registered, "server/src/routes/governance.ts route list changed: update ROUTES in governance-upgrade-guard.test.ts only if the change is intended, and keep OpenAPI and docs/api/governance.md in step").toEqual(ROUTES);
  });

  it("lists every governance route in the OpenAPI catalog (agent-* with agent run auth)", () => {
    const paths = (buildOpenApiDocument() as unknown as { paths: Record<string, Record<string, { security?: unknown[] }>> }).paths;
    for (const route of ROUTES) {
      const [method, path] = route.split(" ") as [string, string];
      const operation = paths[`/api${path.replace(/:(\w+)/g, "{$1}")}`]?.[method.toLowerCase()];
      expect(operation, `${route} is missing from the OpenAPI document (server/src/routes/openapi.ts, upstream-patch-map: Phase 1 increment); agents discover governance through it`).toBeDefined();
      if (path.includes("/governance/agent-")) {
        expect(JSON.stringify(operation!.security), `${route} must require agent run auth in OpenAPI (openapi.ts governancePath/agent- branch)`).toMatch(/AGENT_RUN|agent/i);
      }
      if (path.includes("/governance/owner-decisions")) {
        // The decider agent run, plus the owner session for the list only (upstream-patch-map: Owner decision delegation).
        const schemes = (operation!.security as Array<Record<string, unknown>>).flatMap(requirement => Object.keys(requirement));
        expect(schemes, `${route} OpenAPI security`).toEqual(method === "GET" ? ["AgentRunAuth", "BoardSessionAuth"] : ["AgentRunAuth"]);
      }
    }
  }, 60_000);
});

describe("governance upgrade guard: shared contracts (packages/shared/src/governance.ts)", () => {
  it("pins request actions, auto-apply kinds, modes and limits", () => {
    expect([...GOVERNANCE_REQUEST_ACTIONS], "GOVERNANCE_REQUEST_ACTIONS changed: agents, the skill and policy catalogs depend on this list").toEqual([
      "cancel_provider_recovery", "routine_pause", "routine_resume", "routine_set_schedule", "issue_transfer",
      "agent_soft_retire", "agent_reinstate", "experiment_start", "experiment_rollback", "experiment_keep", "lesson_promote",
      "agent_set_model", "agent_set_skills", "worker_hire", "agent_delete",
    ]);
    expect([...GOVERNANCE_AUTO_APPLY_KINDS], "GOVERNANCE_AUTO_APPLY_KINDS must be every request action except cancel_provider_recovery and agent_delete (always decided)").toEqual([
      "routine_pause", "routine_resume", "routine_set_schedule", "issue_transfer", "agent_soft_retire", "agent_reinstate",
      "experiment_start", "experiment_rollback", "experiment_keep", "lesson_promote", "agent_set_model", "agent_set_skills", "worker_hire",
    ]);
    expect(governanceModeSchema.options).toEqual(["disabled", "observe", "approval", "policy_autonomy"]);
    expect(governanceRequestSchema.shape.state.options, "governance request states changed").toEqual(
      ["awaiting_approval", "awaiting_owner", "authorized", "rejected", "expired", "canceled", "succeeded"]);
    expect({
      defaultAutoApplyDailyLimit: GOVERNANCE_DEFAULT_AUTO_APPLY_DAILY_LIMIT, maxAutoApplyDailyLimit: GOVERNANCE_MAX_AUTO_APPLY_DAILY_LIMIT,
      agentDailyProposalLimit: GOVERNANCE_AGENT_DAILY_PROPOSAL_LIMIT, maxAgentDailyProposalLimit: GOVERNANCE_MAX_AGENT_DAILY_PROPOSAL_LIMIT,
      defaultRequestExpiryHours: GOVERNANCE_DEFAULT_REQUEST_EXPIRY_HOURS, maxRequestExpiryHours: GOVERNANCE_MAX_REQUEST_EXPIRY_HOURS,
    }, "a governance default or limit changed; owners rely on these values").toEqual({
      defaultAutoApplyDailyLimit: 3, maxAutoApplyDailyLimit: 500, agentDailyProposalLimit: 5, maxAgentDailyProposalLimit: 500,
      defaultRequestExpiryHours: 24, maxRequestExpiryHours: 720,
    });
  });

  it("keeps the policy top-level keys and parses the minimal and the documented full policy", () => {
    const keys = Object.keys((governancePolicySchema as unknown as { shape: Record<string, unknown> }).shape).sort();
    expect(keys, "governancePolicySchema top-level keys changed: update doc/governance/policy-example.json and docs/api/governance.md too").toEqual([
      "autoApply", "emergencyStop", "evolution", "experiments", "hire", "mode", "ownerDecisions", "proposals", "protectedAgentIds", "recovery",
      "requestKinds", "requiredCoverage", "routines", "schemaVersion",
    ]);
    expect(governancePolicySchema.safeParse({ schemaVersion: 1, mode: "disabled", emergencyStop: false }).success,
      "the implicit disabled policy must stay valid").toBe(true);
    const example = JSON.parse(read("doc/governance/policy-example.json")) as Record<string, unknown>;
    expect(Object.keys(example).filter(key => !keys.includes(key)), "doc/governance/policy-example.json uses a section the policy schema no longer has").toEqual([]);
    expect(governancePolicySchema.safeParse(example).success, "doc/governance/policy-example.json no longer parses").toBe(true);
  });

  it("pins the owner decision delegation policy contract (default off, strict, decider required)", () => {
    expect([...GOVERNANCE_OWNER_DECISION_KINDS], "policy.ownerDecisions.kinds changed: the skill, docs/api/governance.md and the item scope depend on it")
      .toEqual(["questions", "confirmations", "verdicts", "task_suggestions", "decisions", "governance_requests"]);
    expect(governanceOwnerDecisionSettings({}), "delegation must stay off by default").toEqual({
      enabled: false, deciderAgentId: null, waitMinutes: 0, kinds: [...GOVERNANCE_OWNER_DECISION_KINDS] });
    const base = { schemaVersion: 1, mode: "observe", emergencyStop: false } as const;
    const decider = "11111111-1111-4111-8111-111111111111";
    const readWait = (wait: Record<string, number>) => governanceOwnerDecisionSettings(governancePolicySchema.parse({
      ...base, ownerDecisions: { enabled: true, deciderAgentId: decider, ...wait },
    }));
    expect(readWait({})).toEqual({ enabled: true, deciderAgentId: decider, waitMinutes: 0, kinds: [...GOVERNANCE_OWNER_DECISION_KINDS] });
    expect(readWait({ waitHours: 2 }).waitMinutes).toBe(120);
    expect(readWait({ waitHours: 2, waitMinutes: 5 }).waitMinutes).toBe(5);
    for (const bad of [{ enabled: true }, { enabled: true, deciderAgentId: decider, waitHours: 721 },
      { enabled: true, deciderAgentId: decider, waitMinutes: 43_201 },
      { enabled: true, deciderAgentId: decider, kinds: ["questions", "questions"] }, { enabled: true, deciderAgentId: decider, amount: 5 }]) {
      expect(governancePolicySchema.safeParse({ ...base, ownerDecisions: bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("has a kind handler for every request action except the recovery cancel", () => {
    const handled = Object.keys(GOVERNANCE_KIND_HANDLERS).sort();
    expect(handled, "server/src/services/governance/request-kinds.ts GOVERNANCE_KIND_HANDLERS must cover every action except cancel_provider_recovery (applied by recovery.ts)")
      .toEqual(GOVERNANCE_REQUEST_ACTIONS.filter(action => action !== "cancel_provider_recovery").sort());
  });
});

describe("governance upgrade guard: database", () => {
  it("still exports every governance table from @paperclipai/db", () => {
    const tables = {
      governanceAgentRetirements: "governance_agent_retirements", governanceExperiments: "governance_experiments",
      governanceLessons: "governance_lessons", governanceNotifications: "governance_notifications",
      governanceObjectives: "governance_objectives", governanceOwnerDecisions: "governance_owner_decisions",
      governancePolicyRevisions: "governance_policy_revisions",
      governanceRequests: "governance_requests",
    };
    for (const [exportName, tableName] of Object.entries(tables)) {
      const table = (schema as Record<string, unknown>)[exportName];
      expect(table, `packages/db/src/schema/index.ts must export ${exportName} (packages/db/src/schema/${tableName}.ts)`).toBeDefined();
      expect(getTableName(table as never)).toBe(tableName);
    }
  });

  it("keeps the governance migrations and lists them in order in the journal", () => {
    // Upstream owns 0515-0520; the fork's governance migrations were renumbered to 0521-0529 when upstream took those slots;
    // 0530 adds governance_owner_decisions (owner decision delegation).
    const tags = [
      "0521_glorious_psynapse", "0522_living_master_chief", "0523_premium_enchantress", "0524_curious_invisible_woman",
      "0525_brainy_shen", "0526_bitter_sugar_man", "0527_gorgeous_lord_hawal", "0528_living_nighthawk", "0529_thankful_millenium_guard",
      "0530_graceful_iron_lad",
    ];
    const folder = "packages/db/src/migrations";
    for (const tag of tags) {
      expect(existsSync(`${repoRoot}${folder}/${tag}.sql`), `${folder}/${tag}.sql is gone: a merge renumbered or dropped a governance migration (upstream-patch-map: Consolidated list). Never edit an applied migration; add a new one.`).toBe(true);
    }
    const journal = (JSON.parse(read(`${folder}/meta/_journal.json`)) as { entries: Array<{ idx: number; tag: string }> }).entries;
    expect(journal.filter(entry => tags.includes(entry.tag)).map(entry => entry.tag),
      `${folder}/meta/_journal.json must list the governance migrations in order`).toEqual(tags);
    expect(journal.filter(entry => tags.includes(entry.tag)).map(entry => entry.idx), "governance journal idx must be contiguous").toEqual(tags.map((_, i) => journal.find(entry => entry.tag === tags[0])!.idx + i));
  });
});

describe("governance upgrade guard: bundled skill and runner pins", () => {
  it("ships skills/paperclip-governance/SKILL.md", () => {
    expect(existsSync(`${repoRoot}skills/paperclip-governance/SKILL.md`), "skills/paperclip-governance/SKILL.md is missing (upstream-patch-map: Deliverable 3)").toBe(true);
  });

  it("keeps the runner source pins of the shared governance contracts in step with the files", () => {
    const pins = (JSON.parse(read("tests/runner-e2e/source-sdk-public-inputs.json")) as { inputs: Record<string, string> }).inputs;
    for (const file of ["packages/shared/src/governance.ts", "packages/shared/src/index.ts"]) {
      const bytes = readFileSync(`${repoRoot}${file}`);
      const blob = createHash("sha1").update(`blob ${bytes.length}\0`).update(bytes).digest("hex");
      expect(pins[file], `${file} changed but tests/runner-e2e/source-sdk-public-inputs.json still pins the old blob. Commit, then run: node tests/runner-e2e/source-sdk-public-inputs.mjs $(git rev-parse HEAD) --write, and commit the registry`).toBe(blob);
    }
  });
});
