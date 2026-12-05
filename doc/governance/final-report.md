# AI-native governance: final implementation report

Date: 2026-12-05. Repository: this Paperclip fork, branch `main`. Spec: `AI_NATIVE_GOVERNANCE_SPEC.md` (sections 7, 10, 12.3, 14–16).

## 1. Commits

Governance commits on `main` after the upstream merge `7b5e5df1a` (`git log --oneline 7b5e5df1a..HEAD`):

| Commit | Summary |
| --- | --- |
| `755280811` | test(governance): establish native integration and recovery baseline (Phase 0) |
| `d7cf491c5` | feat(governance): define company policy and recovery contracts |
| `cfdde1838` | feat(governance): add owner policy and native recovery controls (Phase 1) |
| `bf71ff29b` | feat(governance): define proposal and bounded recovery contracts |
| `991733b3a` | feat(governance): complete provider recovery policy and approval MVP (Phase 1 MVP) |
| `b307cf601` | feat(governance): define objective planning contracts |
| `293ec7f49` | feat(governance): add objective planning, capability registry, owner summary and starter routines (Phase 2) |
| `df4777051` | feat(governance): govern routine changes and safe task transfer (Phase 3A) |
| `d3470dcb7` | feat(governance): add reversible soft retirement and coverage reporting (Phase 3B) |
| `095cd4869` | feat(governance): add performance registry, controlled experiments and verified lessons (Phase 4) |

**Not committed:** Phase 5 (increments A, B, C) and this final increment are in the working tree only. No commit was made in this step.

## 2. Changed paths (summary)

Against `7b5e5df1a`, including the working tree: 107 tracked files changed (+15,098 / −46 lines) plus new untracked files (Phase 5 services, Phase 5 and demonstration suites, the History UI section, new docs).

| Area | Paths |
| --- | --- |
| Governance services (fork-owned) | `server/src/services/governance/*` (policy, requests, request kinds, recovery, objectives, capabilities, summary, starter routines, retirement, coverage, run attribution, performance, experiments, lessons, agent changes, hires, prepared, history, recommendations, denials) |
| Routes and API | `server/src/routes/governance.ts`; registration in `server/src/app.ts`, `server/src/index.ts`, `server/src/routes/openapi.ts` |
| Contracts and schema | `packages/shared/src/governance.ts`, `index.ts`; `packages/db/src/schema/governance_*.ts`; migrations `0515`–`0521` |
| Native patches | Listed in [upstream-patch-map.md](upstream-patch-map.md#consolidated-list-of-native-upstream-files-touched): Retry commit boundary, objective notifications, assignment check for soft retirement and its callers, run attribution stamp, transactional config update export |
| UI | `ui/src/components/Governance*.tsx`, `ui/src/api/governance.ts`, `ui/src/pages/CompanySettings.tsx` |
| Tests | `server/src/__tests__/governance-*.test.ts` (13 suites), extended native suites (OpenAPI, cooldown, task retry, review stage, email, Slack, plugin SDK) |
| Docs | `doc/governance/*` (README, architecture, runbook, ADRs, capability matrix, patch map, progress, policy example, this report), `docs/api/governance.md` |

The owner's own `packages/paperclip-runner/src/drivers/acpx/provider-failure.ts` and its test also differ from upstream; they are not part of governance and were not touched.

## 3. Tests actually run in the final increment

All server suites use a disposable embedded PostgreSQL and mocked providers; no real quota or customer was involved. Results below are from this increment only; earlier phase results are in [progress.md](progress.md).

| Command (in `server/` unless noted) | Result |
| --- | --- |
| `npx vitest run src/__tests__/governance-demonstration.integration.test.ts` | First run: 1 file, 5 passed (about 37 s including database start). Teardown logs `CONNECTION_ENDED` and a failed `agent_instruction_working_copies` query from native wakes that run after the database closed; the suite passes. |
| `npx vitest run src/__tests__/governance-policy-example.test.ts` | 1 file, 2 passed. |
| `npx vitest run src/__tests__/governance- src/__tests__/openapi-routes.test.ts src/services/native-runtime/runner-api-reference.test.ts src/services/native-runtime/native-provider-limit-cooldown.integration` | First run: 15 files passed, 1 failed (`governance-phase5a` "changes the model through the native update…": `socket hang up` from supertest under load); 171/172. `governance-phase5a` alone: 13 passed. Full rerun: **16 files, 172 tests passed** (165 before this increment plus 5 demonstration and 2 policy-example tests). |
| `pnpm --filter @paperclipai/shared typecheck`, `@paperclipai/server typecheck`, `@paperclipai/ui typecheck` (repository root) | Exit 0 each. |
| DB build | Not run: no schema change in this increment. |
| SDK source pins | No pinned file changed; `packages/shared/src/governance.ts` (`b542623f…`) and `index.ts` (`543bd848…`) still equal `git hash-object`. |
| Native suites of touched upstream files | None: no upstream file changed in this increment. |
| `graphify update .` (repository root) | Code graph rebuilt (90755 nodes, 316036 edges). |

**Review fixes (after the table above).** Denial audit (`governance.request_denied`), scenario 3 extended with an agent policy change and denial assertions, a 5A concurrent-apply test, and documentation corrections. Rerun: the same verification set gave exit 0, **16 files, 173 tests passed**; shared, server and UI typechecks exit 0; no schema or pinned file changed; graph updated (90762 nodes, 316058 edges). Details in [progress.md](progress.md#final-review-fixes-denial-audit-approval-authority-report-accuracy).

**Phase 5 audit fixes.** Reversibility now refuses a revision whose rollback would not reproduce the raw live configuration; before/after measurement searches confounders across the exclusion gaps (task transfers included), gates each rate on its own denominator, treats in-flight runs as partial cost and measures routines on the assignee at the change point; the governed-hire withdrawal is retry-safe, also rejects edited cards bound to the request and never fails the policy save; drift reports role-aware hiring authority, role, skills and unbound workers; `unused_worker` ignores agents with open work the owner cannot read; documentation corrected. Rerun: **16 files, 179 tests passed**; shared, server and UI typechecks exit 0; no schema or pinned file changed. Details in [progress.md](progress.md#phase-5-audit-fixes-independently-confirmed-findings).

## 4. Demonstration (spec deliverable 6)

`server/src/__tests__/governance-demonstration.integration.test.ts`, one company per scenario, real services and routes:

1. **Objective continuity.** Planner with timer heartbeat off; completing a native task under the goal makes the durable objective owner create one planning task and request its wake through the native heartbeat `wakeup` entry with source `assignment` (the heartbeat is a stub in this scenario, as in `governance-objectives`, so it proves the request, not native delivery; native wake delivery and a real run are shown in scenario 2); after the planner closes it and the follow-up mission completes, the next evaluation (after the cooldown) creates and wakes the second planning task. No timer wake, no change to the planner's configuration, no planning while work is open.
2. **Transient provider recovery after reset.** Policy autonomy with 30 s grace and a daily limit of 1. Before reset plus grace the service reports the deadline and requests nothing; after it, the native deadline owner records one Retry and a mocked model adapter completes the task in a successor run (`issue.retry_requested` by the system actor `provider-limit-reset`). A second incident the same day is refused with `governance_recovery_daily_limit`.
3. **Denied unauthorized operations.** A model change for an owner-protected agent is refused (409); after unprotecting, the proposer and the subject agent both get 403 on the native approve and on apply, the owner gets 409 before approval, another company's owner gets 403 (a local-trusted Board, which passes native company access for every company, so its refusal is recorded in this company's log), soft-retiring a protected agent is refused (409), and the manager agent's well-formed `PATCH` of the policy (lifting the protection) is refused (403). An agent of another company calling the agent proposal route is refused by native company access (403 "Agent key cannot access another company"). Nothing changes (model, retirements, policy revision and protection, request row). Each governance refusal by a caller with company access writes one `governance.request_denied` row (actor, attempt, target, status, reason code, policy revision); native approval-route refusals and the foreign agent's attempt write none, in either company.
4. **Approved reversible change.** `agent_set_model` proposed by the manager, approved natively and applied by the owner through the native agent update with a governance-sourced config revision; idempotent re-apply; native config rollback to the recorded pre-change revision restores the old model.
5. **Verified optimization experiment.** `experiment_start` approved and applied; seeded runs (baseline 10/20, candidate 20/20); deterministic evaluation at the deadline recommends keep with non-overlapping Wilson intervals and unknown cost kept null; the system keep request is refused for the agent and applied by the owner.

## 5. Supported operations

| Operation | How |
| --- | --- |
| Opt-in per company, four modes, emergency stop, immutable policy history | Owner session only |
| Provider-limit recovery after a reported reset, owner stop, per-incident cancel, opt-in grace/daily limit/spacing | Native deadline owner and Task Retry |
| Objective planning without timer heartbeats | Native issue create + assignment wake, Policy autonomy only |
| Routine pause / resume / schedule change; task transfer | Approval-gated; automatic `routine_pause` under a daily cap in Policy autonomy |
| Soft retirement, reinstatement, protected agents, coverage report | Approval-gated; enforced at the native assignment check |
| Model and skill changes | Approval-gated; native config revision; undo by native rollback |
| Bounded worker hire | Approval-gated bridge to the native hire; native hire approval activates |
| Performance registry, controlled experiments, before/after, history, recommendations | Read-only except experiments (approval-gated start, owner-applied keep/rollback) |
| Verified lessons and promotion into a company skill | Approval-gated promotion; owner supersede |

## 6. Unsupported operations (by design)

Budget raises or company limit changes; permission or grant changes (including `canCreateAgents: true`); agent termination or deletion; merging agents; adapter, harness, environment, AI connection or router pool changes; switching provider to evade limits; instructions, persona, secrets, policy, audit or owner changes by any agent; hires with budget 0, the `ceo` role or without native approval; automatic apply of any structural change (only `routine_pause` and pre-authorized `experiment_rollback` can apply automatically); blind replay of possibly non-idempotent provider work.

## 7. Security boundaries

- **Identity.** Owner actions need an active owner Board session or local-trusted Board; Board API keys and agent credentials cannot change policy or apply. Deciding a native card is native Board behaviour: any Board member or Board API key with company access can approve; governance enforces the owner rule at Apply (active owner, session or local-trusted, same user who decided). A governed hire is activated by its native `hire_agent` approval alone, so any Board actor with company access can activate it. Agent calls need a run-bound JWT for a running run in the same company; body fields never establish identity (`targetAgentId` exists because the route merges the caller's own `agentId`).
- **No forged Board decisions.** Governance creates native `request_board_approval` / `hire_agent` cards but never decides them; withdrawals use the native cancel or `rejectHire`. The proposer cannot approve (native 403) or apply (owner-only). Automatic applies are system actions on behalf of a named, still-active owner, with no native approval involved.
- **Exact binding.** Approval payload binds request id, params hash, target, expected native revision, policy revision and expiry. Apply re-checks all of them under the company lock and re-resolves the target; drift, expiry or a policy change closes the request (409).
- **Idempotency and concurrency.** Idempotency keys, partial unique indexes on open requests, company lock, native row locks and expected revisions; concurrent applies produce one effect. Concurrent double-apply is tested for `routine_pause`, `issue_transfer` (3A), `agent_soft_retire` (3B), `agent_set_model` and `agent_set_skills` (5A); concurrent evaluation for objectives and experiments (4B). The other kinds (`routine_resume`, `routine_set_schedule`, reinstatement, experiment start/keep/rollback, `worker_hire`, `lesson_promote`, recovery cancel) rely on the same company lock and `succeeded` short-circuit in `applyGovernanceRequest` without a dedicated concurrency test.
- **Deny by default.** Missing catalog, caps or allowlists refuse; proposer scope limited to self or the reporting chain; protected, built-in, retiring, terminated and pending agents refused where relevant.
- **Isolation.** Every query is company-scoped; cross-company targets 404, foreign owners 403 (tested in every suite). Reads apply native task visibility (`issueReadSqlCondition`, `decideReads`).
- **Disabled means native.** With `mode: disabled` every patched native path behaves as upstream (tested for retirement enforcement, attribution, recovery and experiments).
- **No secrets in governance records.** Capabilities never serialize adapter/runtime config or env; experiments store only changed keys; history sanitizes params; lessons are redacted at intake.

## 8. Limitations

- **Denial audit scope.** Refused governance writes are audited (`governance.request_denied`), but refusals on native routes (approval decisions) stay native, attempts by callers without company access (agents of another company, authenticated non-members) are not written into the other company's log (a local-trusted Board has access everywhere, so its refused attempts are recorded), and 400/404 responses are not recorded. An apply refused because the request is expired, rejected, stale or from an older policy revision also commits the request's closure and native card cancel before the denial row.
- Approval cards show ids, not names (deterministic text).
- Before/after windows are split by time; the run-to-revision stamp only flags `revision_mismatch` (model/skills changes). Ordinary non-governed task assignments are not confounders.
- Model changes for agents with AI connection bindings or non-ACPX runner providers, and hires for adapters other than `claude_local`/`gemini_local`, are refused rather than supported.
- A Board user can edit and resubmit a governed native hire card; the coverage report shows the drift (role-aware hiring authority, role, skills and unbound workers included) but does not prevent it. The policy-change withdrawal runs after the save commits; until it succeeds (it is retried on the request list), a Board user can still approve the old card natively.
- Promoted lesson text is visible to every agent using the skill, including agents that cannot read the evidence.
- Native paths that bypass governance remain (agent `PATCH /routines/:id` on its own routine, native reassignment with `tasks:assign`, native worker creation while Board approval for new agents is off); the coverage report lists them.
- No browser smoke of the Phase 2–5 UI sections; UI is verified by typecheck only.
- No dry-run preview of policy changes, no owner notifications, no searchable audit screen beyond History.
- Several suites log `CONNECTION_ENDED` / failed queries at teardown from native wakes that outlive the test database; under full-suite load an occasional `socket hang up` or timing failure has been observed and passed on rerun (recorded in progress.md).
- Phase 5 is not committed; `source-sdk-public-inputs.mjs --check` has to be run after the commit.

## 9. Remaining work

1. Commit Phase 5 and the final increment, then run `node tests/runner-e2e/source-sdk-public-inputs.mjs $(git rev-parse HEAD) --check`.
2. Browser smoke of the Phase 2–5 settings sections.
3. Trigger enable/disable kind, transfer with a native run stop, bulk transfer of a retiring agent's tasks.
4. More hire adapters and AI-connection-bound model changes once the route-only logic is available as services.
5. Splitting before/after windows by the recorded run stamp; a test for `registry_truncated`.
6. Canary experiments on an issue subset, skill set as a cohort dimension, measured effect of promoted lessons, agent-proposed supersede.
7. Policy dry-run preview and owner notifications (spec section 14).
8. Optional: a governance-aware check on the native approve route (owner-only decisions for governance cards), and dedicated concurrent-apply tests for the kinds listed under Idempotency and concurrency.

## 10. Implemented vs planned

Everything in sections 4 and 5 is implemented and covered by automated tests in this repository. Provider and model adapters are mocked **only in tests**. Items in section 9 are planned and not implemented. Nothing in production code returns mock values.
