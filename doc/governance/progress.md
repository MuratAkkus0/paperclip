# AI-native governance implementation progress

## Phase 0 — Discovery and proof

- The specification was read in full. This ledger follows its phase gates.
- Checkout is `main` at `7b5e5df1a72cd21460a4de0eeb54e70ee5b4b5ce` with local upstream merge base `e2e22650854904c45aab5bdac780c347d5a09eb0`. The two dirty files are preserved. They strengthen ACPX classification for a hyphenated allowance such as Claude's five-hour window.
- Committed fork changes cover the default organization view, configured Codex host-folder grants, Claude setup-token short links, the local deployment script, and Graphify configuration. The main worktree is the verification artifact. The live deployment and its PostgreSQL instance are outside this work.
- Recorded the [capability matrix](capability-matrix.md), [ADR](adr.md), and [patch map](upstream-patch-map.md). Graphify helps identify boundaries. Source and tests establish behavior.
- Verification platform is macOS with Node v24.22.0 and pnpm 9.15.4. Server tests use their disposable embedded PostgreSQL fixtures and mocked/stored provider results.

| Check | Result |
| --- | --- |
| Root Vitest selection for plugin lifecycle delivery, scheduled work, dispatcher UUID, tenant isolation, issue scheduled Retry routes, and native provider cooldown | 6 files, 147 tests passed. The root config does not include the Runner project. |
| `pnpm --filter @paperclipai/paperclip-runner exec vitest run src/drivers/provider-failure.test.ts` | 15 passed, including the owner's existing five-hour classifier test. |
| `pnpm exec vitest run server/src/services/native-runtime/native-provider-limit-cooldown.integration.test.ts` | 6 passed. Mocked startup refusal at a five-hour allowance with Europe/Berlin time. No intent before reset, cross-company lookup rejected, two concurrent workers produce one durable retry and one system audit event. Redelivery after settlement does not enqueue again. |
| `pnpm --filter @paperclipai/server typecheck` | Passed before production changes. |
| `pnpm exec vitest run server/src/__tests__/plugin-sdk-testing.test.ts server/src/__tests__/tool-gateway-oauth-and-plugins.test.ts` | 2 files, 22 tests passed. SDK lifecycle uses the in-memory harness. The gateway tests exercise database-backed host behavior with a simulated worker. |

The five-hour proof stops at creation of the durable native Retry intent. Completion through a replacement provider run, recovery after process restart, and explicit owner stop policy require Phase 1 acceptance.

## Phase 1 — Owner policy and native recovery controls

Implemented in the first Phase 1 increment.

- Added immutable, company-scoped policy revisions with optimistic concurrency, strict schema validation and authenticated owner attribution. Existing companies start with implicit revision 0. No automatic enablement or migration backfill.
- Added the owner settings section and API for Disabled and Observe, policy history and task-scoped recovery evidence. The agent-policy read uses the authenticated, active run binding. It exposes the effective mode, revision and stop flag.
- Added a company emergency stop for new automatic post-failure provider Retries, plus authenticated per-incident cancellation. The stop check shares a transaction boundary with native Retry intent insertion. Clearing a stop does not rearm older failures. Cancel and native Retry are serialized using the task row lock.
- Retained native provider classification, reset deadlines, task Retry, durable receipts, coalescing and delivery. Native pre-dispatch waits and human Retry continue through their existing paths. Already committed native Retry intents continue through native admission and controls.
- Added the [operator runbook](README.md) and [API reference](../../docs/api/governance.md).

| Check | Result |
| --- | --- |
| `pnpm db:generate` and `pnpm --filter @paperclipai/db build` | Passed. Generated migration 0515, pruned one old snapshot per repository rules, and checked migration compatibility. |
| `pnpm --filter @paperclipai/ui typecheck` | Passed with the company settings view and cancellation. |
| `pnpm exec vitest run server/src/services/native-runtime/native-provider-limit-cooldown.integration.test.ts server/src/services/task-retry.test.ts server/src/__tests__/openapi-routes.test.ts` | 3 files, 193 tests passed on the final implementation. The worker reconstructed the persisted hold and handed off a single Retry intent to a simulated continuation owner. The suite also covers the active agent-policy binding and failures observed before and during a stop. |
| Chrome smoke on an isolated source server | Passed. Company had no governance row at startup. Enabled Observe through the UI, persisted the stop through reload, cleared the stop and disabled Observe. The API corroborated four revisions and a 403 for recovery while disabled. No model or provider calls. |
| `pnpm --filter @paperclipai/server typecheck` | Passed on the Phase 1 server and test layers. |
| `pnpm verify` against upstream and the original fork revision | Exit 2 for global CI inputs. Upstream comparison includes the fork's Claude settings. Fork comparison includes the new governance runbook. Focused checks ran. Broad CI was not run. |
| SDK source pin synchronization | Passed. Lock and runtime pins unchanged. |

The initial OpenAPI route coverage check reported the new route file missing from its mount registry. Registered the mount and reran the suite successfully. The verification launch helper initially found the user's existing default service. A uniquely named disposable instance avoided that collision, then the onboarding doctor reported a missing managed-install manifest. The documented `dev:once` path migrated the disposable database, but the Runner build required Cargo, which was absent. The isolated server ran directly from TypeScript with Vite dev middleware for the browser checks. The disposable HTTP process was stopped afterward. The existing live service was untouched.

Browser evidence resides under `/var/folders/gy/02s2wbvs54d058d1n8rdm_6m0000gn/T/paperclip-governance-live-proof-mdzhsjxp`. The smoke ran on macOS, Node v24.22.0, local-trusted Board authority, fresh embedded PostgreSQL and Chrome, against source revision `d7cf491c5781d00bb1595971ffcb088eed477499` plus local changes. See `governance-smoke.json` and `governance-trace.zip`. The browser only exercised the owner settings. Server tests cover incidents and the agent-policy boundary.

## Phase 1 — MVP acceptance

- Agents on an active standard Runner run can discover and call the scoped governance operations through native `search_api` and `call_api`. The current typed action is cancellation of automatic recovery for an exact provider-limit incident assigned to that agent.
- Requests deduplicate durably, expire after 24 hours, and use the native Board approval queue. Application requires the approving owner’s authenticated session and revalidates the policy revision, approval payload, source run, task ownership, and pending Retry state. An exact approval can be applied once.
- Policy autonomy offers an independent opt-in for provider reset grace, UTC daily company limits and company-wide request spacing, inside native Retry admission. The defaults for the opt-in are 120 seconds, five requests, and 30 seconds. Native cooldown, attempt, authorization, safety, and accounting rules remain in force. Known billing refusals remain manual even if their payload contains a retry timestamp.
- The assembled heartbeat test created a stored mock five-hour limit failure, reconstructed and ran the real deadline owner, admitted the Retry, executed a fake model adapter once, and persisted a successful successor run. It consumed no live provider quota. The first assembled test reached the successor but failed safely because its fixture lacked the native source task snapshot. Adding the task binding to that fixture proved the normal admission path without changing execution safeguards.
- The native approval integration runs the real Board approval and governance routes against disposable PostgreSQL. It verifies concurrent submission and apply, direct agent approval denial, rejection of a stale policy revision and modified approval payload, one audit application and cancellation of the exact pending Retry.
- Added migration 0516 without changing any existing company policy. Migration generation and database build passed. The focused provider recovery, task Retry, and OpenAPI suites passed **198 tests** on the delivery code. UI and server typechecks passed. The full local verifier exited 2 for the runbook as a global CI input. Required broad CI remains unrun.
- Chrome verified Disabled by default, Observe, Approval, Policy autonomy, persisted opt-in limits after reload, and the emergency stop against a disposable local-trusted server. The first browser attempt timed out looking for the mode control's accessible name. The explicit control label and rerun passed. Evidence is `governance-mvp-rerun.json` and `governance-mvp-rerun-trace.zip` in the same evidence directory above. Browser results cover settings and API corroboration. The native approval journey was verified at the server integration boundary.

The Phase 1 MVP is implemented and verified within its supported scope. Generic agent administration, unsafe replay, and automatic operations requiring missing accountable-user authority remain outside the authorization surface. The per-company spacing policy is a conservative throttle across all providers. Exact account-level continuation still depends on native evidence. Unsupported actions require a native owner workflow.

## Phase 2 — Bounded objective planning (increment 1)

- Owners attach a governance objective to a native Goal: planner agent, measurable metric, target, progress, deadline, hold reason, cooldown and a rolling 24-hour planning task limit. Stored in `governance_objectives` (migration 0517), revisioned with optimistic concurrency and audited. No existing company or goal is changed by the migration.
- A durable deadline-work owner (`registerGovernanceObjectiveWork`) evaluates an objective only when relevant native state changes: goal status, issue status or goal membership, objective settings, or a policy mode or stop change. A restart scan reconstructs pending deadlines. No LLM, timer heartbeat or idle agent run is involved.
- The evaluator creates at most one planning task, and only when the company is in Policy autonomy without an emergency stop, the goal is active and unmet, the deadline has not passed, no hold reason is set, the recorded owner is still an active owner, the planner is available, no work under the goal is open, no planning run is active, the rolling limit allows it, and there is new evidence (a completed non-planning task or recorded progress) since the last planning task, after the cooldown. Native budget blocks hold planning.
- The planning task is created as `todo`, assigned to the planner, with the configuring owner as the accountable user, through the native issue service and an idempotency key. After commit it uses the native assignment wake, as system status cards do. If waking fails the task is cancelled. If the process stops between commit and wake, the next evaluation wakes a still-`todo` planning task that never received a wake request, and nothing else.
- A completed planning task alone never counts as evidence, which prevents recursive planning storms.
- Correction to the earlier draft: it created planning tasks in `backlog`, which the native assignment path never wakes, and capped planning per objective for its whole lifetime. Both were fixed before commit.

| Check | Result |
| --- | --- |
| `pnpm exec vitest run server/src/__tests__/governance-objectives.integration.test.ts` | 2 passed. Owner route and agent denial, stale revision, policy-disabled quiet state, event-driven creation exactly once under concurrency, native wake once, restart without duplicate, no recursion after planning completes, external hold, blocked work, met target, crash-between-commit-and-wake reconciliation (one wake only), rolling limit with release time, cooldown, achieved goal and cross-company denial. |
| Phase 1 suites plus objectives (`native-provider-limit-cooldown`, `task-retry`, `openapi-routes`) | 4 files, 200 passed. |
| Goal and issue service suites (`goal-parent-company-validation`, `runner-goals`, `issues-service`, `issue-update-lock-contention-postgres`) | 4 files, 198 passed. |
| `pnpm --filter @paperclipai/db build` (migration numbering, safety, compatibility) | Passed. |
| Server and UI typechecks | Passed. |

## Phase 2 — Capabilities, summary, starter routines

- **Capability registry** (`GET /companies/:id/governance/capabilities`, `services/governance/capabilities.ts`). Read-only, owner-only, refused while governance is Disabled (same gate as provider recovery). Lists each non-terminated agent with its status, pause reason, adapter type and model. The model comes from adapter config, then runtime config; null means unknown. A new exported `resolveAgentConfiguredModel` in `company-skills.ts` now also backs the private `snapshotAgentConfig`. The entry also lists desired skills, matched to the company skill library by key or slug, with unmatched keys marked unresolved. The library is read directly because `companySkillService.list` lazily reconciles bundled skills, which writes. Each entry also has the open assignment count, 30-day run outcomes with an explicit sample size, and 30-day cost from `costService.byAgent`. Cost is null with completeness `unknown` when no events exist. It is `partial` when there are unpriced or unknown-billing events or runs still awaiting cost accounting. The last field is timer heartbeat risk, from native `parseHeartbeatPolicy`, `agentWakesOnItsOwn` and `supportsUnscopedTimerHeartbeat`. A zero daily run or cost cap counts as off, as in native `projectTimerHeartbeatSchedule`. Adapter config, runtime config, env and secrets are never serialized.
- **Owner summary** (`GET /companies/:id/governance/summary?from&to`, `services/governance/summary.ts`). Deterministic, stateless, no push or LLM. Composes objectives, native blocked attention (`issueService.list` and `count` with `attention: "blocked"`, capped at 25 rows, filtered by the owner's `issueReadSqlCondition`), pending and authorized governance requests, active or escalated recovery incidents, and `costService.summary` for the period. Cost is `complete` only if at least one event exists, nothing is unpriced or has unknown billing, and no run awaits accounting. The UI then renders "At least X, N unpriced". The decisions list is a union of requests awaiting approval, authorized requests awaiting apply, blocked rows with `pending_board_decision` or `pending_user_decision`, and objectives with a hold. It is sorted by severity, then age. The period defaults to the last 7 days, may cover at most 31 days, and must start before it ends.
- **Starter routines** (`GET /companies/:id/governance/starter-routines`, `POST …/starter-routines/:templateKey`, `services/governance/starter-routines.ts`). Owner-only, agents denied, allowed in any mode. A static catalog of six templates has variable-free prompts and local times outside 01:00–03:59. All use `skip_missed`. `mission_continuity` uses `coalesce_if_active` and the others use `skip_if_active`. `daily_summary` and `learning_reflection` require external company activity. Install goes through native `routineService.create`, which creates the routine `paused` with origin `governance_starter:<key>`, and `createTrigger`, which creates a schedule trigger with `enabled: false` in the owner's workspace time zone, or Europe/Berlin when that is missing or invalid. A second install returns the native 409 `routine_origin_exists`. If trigger creation fails, the half-installed routine is archived. The install is audited as `governance.starter_routine_installed`, and nothing is enabled. Origin consumers checked: the routine list UI labels unknown origins generically ("governance starter"). Company portability exports these as ordinary routines, and only `built_in_agent_bundle` and managed routines are skipped.
- **Activation finding (verified by test).** Routine `update()` does not recompute an existing trigger's `nextRunAt` when the status changes from paused to active. `updateTrigger()` recomputes it from now. If an owner enables the trigger first and resumes the routine much later, the stale `nextRunAt` is due at once. `nextScheduledTriggerAt` then returns the stale time, so the trigger would fire once under `skip_missed`. The documented safe order is to resume the routine first, then enable its schedule ([README](README.md#starter-routines)).
- **No idle heartbeat dependency.** The objectives integration test now gives the planner `runtimeConfig.heartbeat = { enabled: false, intervalSec: 0 }`. It asserts that planning still creates and wakes the task, that every wake used `source: "assignment"` and none used `timer`, that `agentWakesOnItsOwn(planner)` is false, and that the planner's runtime config is unchanged.
- **UI.** In company settings, `GovernancePhase2Sections.tsx` adds the Starter routines list for owners in any mode, with Install buttons, an optional default agent and links to native `/:prefix/routines/:id`. It also adds the Owner summary and a read-only Capabilities table with a timer heartbeat column and explicit Unknown labels. Both appear only when governance is enabled.

| Check | Result |
| --- | --- |
| `pnpm exec vitest run server/src/__tests__/governance-phase2.integration.test.ts server/src/__tests__/governance-objectives.integration.test.ts server/src/__tests__/openapi-routes.test.ts` | 3 files, 65 tests passed. Phase 2 suite has 3 tests. They cover owner, agent, non-owner member and cross-company access on all new routes, and Disabled refusal of capabilities and summary. Capability bodies leak no `adapterConfig`, `runtimeConfig`, `env` or secret value. Timer classification is checked for each class (claude_local risk, guarded, Runner inert, paused off, disabled off). Cost is unknown with no events and partial with one unpriced event. Summary cost is incomplete (`knownSpendCents` 120, 1 unpriced) and also incomplete for an empty period. A blocked task appears in the summary. Summary period validation is checked. The read leaves agent rows unchanged. Starter install creates a paused routine with one disabled trigger in the owner's time zone. Default Europe/Berlin is listed. A second install returns 409, the audit row is written, unknown keys and a malformed body are rejected, and a foreign assignee is refused. `nextScheduledTriggerAt` is null and `tickScheduledTriggers(+400 days)` triggers 0. The suite also characterizes safe and unsafe activation order. |
| `pnpm --filter @paperclipai/server typecheck` | Passed. |
| `pnpm --filter @paperclipai/ui typecheck` | Passed. |
| `pnpm --filter @paperclipai/shared typecheck` | Passed. |
| SDK source pins | `source-sdk-public-inputs.mjs --write` refuses a dirty working tree because it requires sources to equal `HEAD`. The two changed pins (`packages/shared/src/governance.ts` and `index.ts`) were updated to their `git hash-object` blob IDs. That is the value the sync would write after commit. A local comparison found 0 mismatches across all pinned shared and SDK sources. Run `node tests/runner-e2e/source-sdk-public-inputs.mjs $(git rev-parse HEAD) --check` after committing. |
| `graphify update .` | Graph rebuilt. |

Not verified in this increment: no browser smoke of the new sections. Upstream issue, routine and cost suites were not rerun, because no upstream service behavior changed. The only upstream edit is the model helper export in `company-skills.ts`. Broad CI was not run. Whether a task-less timer wake actually invokes an LLM is inferred per adapter, not traced. The `idle_llm_risk` label means the native scheduler would wake the agent with no task. The capability classification uses `agentWakesOnItsOwn`, not the scheduler's full `evaluateAgentInvokability`. An agent the scheduler skips for other reasons, such as an error state or an invalid org chain, can therefore be over-reported as a risk, never under-reported.

### Independent review and fixes

Three independent reviewers (security, correctness, spec compliance) found no blocking issue. The following findings were applied:

- The owner summary returned `knownSpendCents: 0` for a period without cost events. It is now `null`, so missing cost is never shown as zero.
- Capability assignment counts now apply the caller's native `issueReadSqlCondition`, like the owner summary.
- Runs awaiting cost accounting are counted by finish time, matching native `costService.summary`, so capability cost completeness agrees with the owner summary. Run samples stay windowed by start time.
- A paused or pending-approval Runner agent with a configured timer is now `off`, not `inert_config`. A test case was added.
- The capability cost label lists unpriced, unknown-billing and pending parts separately instead of adding them up.
- The summary exposes `decisionsTruncated`, and the UI says so, when blocked work beyond the 25 displayed rows may hold more decisions.
- README wording: only cost is limited to the period. The rest is current state.

| Check | Result |
| --- | --- |
| `pnpm exec vitest run` on `governance-phase2`, `governance-objectives`, `openapi-routes`, `native-provider-limit-cooldown` and `task-retry` | 5 files, 203 passed. |
| `pnpm exec vitest run` on `company-skills-service`, `company-skills`, `issues-service` and `goal-parent-company-validation` | 271 passed, 2 failed. Both failures are in `company-skills.test.ts` project workspace skill discovery: the expected temporary path is `/var/folders/...` and the received one is `/private/var/folders/...` (macOS symlink). This is environmental and unrelated to the model helper export. |
| Shared, server and UI typechecks | Passed. |
| Source pins | `packages/shared/src/governance.ts` pin refreshed to its `git hash-object` value. |

## Remaining work

- Phase 2 follow-ups. Browser smoke of the new settings sections. Optional tool and connector counts in the capability registry. Native fix or guard so that resuming a routine recomputes stale schedule triggers, which would remove the activation-order caveat.
- Phase 3. Reversible organization controls and approval integration for additional action classes.
- Phase 4. Performance, learning and a verified experiment with rollback.
- Phase 5. Bounded organizational evolution and full demonstration.
