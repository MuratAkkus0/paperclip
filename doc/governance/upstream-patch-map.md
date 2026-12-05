# Upstream patch map

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/native-runtime/native-provider-limit-cooldown.integration.test.ts` | Characterize real native recovery intent creation for the fork's five-hour limit wording, tenant scope, concurrent delivery and settled redelivery. | See [progress](progress.md). |
| `server/src/__tests__/plugin-sdk-testing.test.ts` | Exercise read-only worker wiring for SDK event, shutdown, job and tool context. | See [progress](progress.md). |
| `doc/governance/` | Record fork-specific decisions, verification and remaining delivery. | Review against current native contracts before rebasing. |

On rebase, recheck native `requestTaskRetry` and provider-limit hold generation before reapplying these changes. Re-run the listed test suites. Preserve the fork changes recorded in [progress](progress.md). In Phase 0 there is no production authorization, schema or runtime patch.

## Phase 1 increment

| Path | Rationale | Verification |
| --- | --- | --- |
| `packages/db/src/schema/governance_policy_revisions.ts`, migration 0515, and `packages/shared/src/governance.ts` | Add scoped, append-only owner policy revisions and Board API contracts. New companies and upgrades share the implicit disabled policy. | Migration generation, database build, embedded PostgreSQL route tests. |
| `server/src/routes/governance.ts`, `server/src/services/governance/`, app and OpenAPI registration | Authorize Board owners, read scoped native recovery evidence, serialize stops and cancel pending automatic retries. | Owner, agent, Board key, visibility, stale revision, cancellation and contract coverage. |
| `server/src/services/task-retry.ts`, `server/src/services/native-runtime/provider-limit-resume.ts` | Check the owner stop and pending hold at the native Retry commit boundary. Keep native idempotency, admission, attribution, runtime state and deadlines. | Provider integration and native task Retry tests. |
| `ui/src/components/GovernanceSettingsSection.tsx`, company settings and API client | Show owner policy controls and native recovery links in existing settings. | UI typecheck. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Refresh committed source identity for the shared contracts using the repo sync command. | Source pin verification. |

On rebase, generate the additive migration again only if the migration sequence changed. Keep the latest five Drizzle snapshots. Check the ordering of the company policy lock and issue Retry lock. Preserve the existing request key, and keep recovery cancellation synchronized with the native Retry receipt.

## Phase 1 request and recovery acceptance

| Path | Rationale | Verification |
| --- | --- | --- |
| `governance_requests`, migration 0516, shared request contracts | Bind one scoped agent proposal to a native approval, effective policy and source run. | Migration generation, database build and embedded PostgreSQL tests. |
| Governance routes, request service, and OpenAPI | Add run-bound API discovery, deduplication, and owner application through the real approval contract. | Native Board route and governance application integration. |
| Native Retry admission and governance policy | Serialize per-company recovery limits with Retry intent insertion. Reuse existing deadlines for grace and spacing. | Concurrent provider-limit fixtures and real heartbeat completion through a mock adapter. |
| Company settings | Select company mode, opt into bounded recovery, and navigate to or apply a native approval. | UI typecheck and isolated settings smoke. |

## Phase 2 objective planning

| Path | Rationale | Verification |
| --- | --- | --- |
| `governance_objectives`, migration 0517, shared objective contracts | Owner-configured planning bounds keyed to native Goals. | Migration checks, embedded PostgreSQL tests. |
| `server/src/services/governance/objectives.ts`, `objective-notifications.ts`, governance routes, OpenAPI | Event-driven evaluator and durable deadline owner. Creates and wakes planning work through native issue and assignment services. | `governance-objectives.integration.test.ts`. |
| `server/src/services/issues.ts`, `goals.ts`, `governance/policy.ts` | One-line transactional notifications when issue status or goal membership, goal status, or policy mode changes. No behavior change otherwise. | Issue and goal service suites. |
| `server/src/index.ts`, `delivery-work-notifications.ts` | Register the `governance-objectives` delivery queue with the same run gates as provider recovery. | Server typecheck, integration test with a real coordinator. |
| `ui/src/components/GovernanceObjectivesSection.tsx` | Owner objective form in governance settings. | UI typecheck. |

On rebase, keep the issue update notification inside the issue update transaction, and recheck that `queueIssueAssignmentWakeup` still skips `backlog` and records the issue ID in the wake payload.

## Phase 2 capabilities, summary and starter routines

| Path | Rationale | Verification |
| --- | --- | --- |
| `packages/shared/src/governance.ts`, `index.ts` | Capability, summary and starter routine contracts. | Shared typecheck, OpenAPI route test. |
| `server/src/services/governance/capabilities.ts`, `summary.ts`, `starter-routines.ts`, governance routes, OpenAPI | Read-only composition of native reads, and starter install through native routine service. No new table or migration. | `governance-phase2.integration.test.ts`, `openapi-routes.test.ts`. |
| `server/src/services/company-skills.ts` | Export `resolveAgentConfiguredModel` (adapter config model, then runtime config model) and use it in the private `snapshotAgentConfig`. Same behavior. | Server typecheck. |
| `ui/src/components/GovernancePhase2Sections.tsx`, `GovernanceSettingsSection.tsx`, `ui/src/api/governance.ts` | Capabilities table, owner summary and starter routine list in governance settings. | UI typecheck. No browser smoke yet. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the two changed shared files, set to their blob IDs. | Run the sync with `--check` after commit. |

On rebase, recheck that `parseHeartbeatPolicy`, `agentWakesOnItsOwn`, `costService.byAgent`/`summary`, `issueService.list` blocked attention, and `routineService.create`/`createTrigger` origin handling keep their contracts. Recheck whether upstream now recomputes `nextRunAt` when a routine is resumed; if so, the activation-order caveat in the README can be dropped.

## Phase 3 increment A: governed routine changes and task transfer

| Path | Rationale | Verification |
| --- | --- | --- |
| `packages/db/src/schema/governance_requests.ts`, migration 0518 | Additive: nullable `issue_id`/`source_run_id`/`incident_id`; `target_type`, `target_id`, `params`, `params_hash`, `expected_revision`, `applied_by_type`, `applied_by_id`, `apply_result`, `invalidated_at`; partial unique index on open requests by company, agent, action and params hash. Marked `online_compatible` with justification (older releases never write `params_hash`). No Postgres enum, no backfill. | `pnpm --filter @paperclipai/db build` (numbering, safety, compatibility). |
| `packages/shared/src/governance.ts`, `index.ts` | Discriminated request union with strict members, generalized response, policy `routines.minScheduleIntervalMinutes` and `autoApply` (Policy autonomy only, superRefine). | Shared typecheck, OpenAPI route test. |
| `server/src/services/governance/request-kinds.ts`, `request-invalidation.ts`, `requests.ts`, `policy.ts`, `summary.ts` | Per-kind registry; apply through native routine and issue services; native approval cancel on expiry and policy change; per-kind decision labels. | `governance-phase3a.integration.test.ts` and existing governance suites. |
| `server/src/routes/governance.ts`, `server/src/app.ts` | Owner apply receives the native heartbeat for the post-commit assignment wake. | Phase 3A integration test with a mocked heartbeat. |
| `server/src/routes/openapi.ts`, `server/src/__tests__/openapi-routes.test.ts` | Union body and summary naming every kind, so `search_api` ranks it. The agent-recovery summary no longer says "run", which made it outrank `GET /api/issues/{id}/runs` in an existing search test. | `openapi-routes.test.ts`, `runner-api.test.ts`. |
| `ui/src/components/GovernanceSettingsSection.tsx` | Request rows per kind with routine, task and approval links, the native restore hint, and the automatic routine pause switch. | UI typecheck. No browser smoke. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the two changed shared files set to their blob IDs. | Run the sync with `--check` after commit. |

No upstream service file changed in this increment. On rebase, recheck that `routineService.update` still honours `baseRevisionId` under the row lock, that `updateTrigger` still recomputes `nextRunAt` and keeps `enabled`, that `issueService.update` still calls `beforeLockedUpdate` under the row lock and enforces `expectedExecutionLock`, that `approvalRecords.cancel` still only touches resolvable approvals, and that native services keep working when given a transaction handle (nested savepoints).

## Phase 3 increment B: soft retirement and coverage

| Path | Rationale | Verification |
| --- | --- | --- |
| `packages/db/src/schema/governance_agent_retirements.ts`, migration 0519 | New governance-owned table (no change to existing tables). Partial unique index admits one open (`retiring`/`retired`) row per company and agent. No foreign key to `agents`, so native agent deletion is unchanged and history is kept. | `pnpm --filter @paperclipai/db build` (numbering, safety, compatibility). |
| `packages/shared/src/governance.ts`, `index.ts` | `agent_soft_retire` and `agent_reinstate` union members (`targetAgentId`, because the route merges the caller's `agentId` into the body), `agent` target type, policy `protectedAgentIds`, request `result`, coverage and retirement schemas. `GOVERNANCE_AUTO_APPLY_KINDS` unchanged, so autoApply refuses the new kinds. | Shared typecheck, OpenAPI route test. |
| **Upstream:** `server/src/services/agent-assignability.ts` | Adds `agentAssignmentsClosed`, `assertAgentAcceptsNewAssignment`, the `assignments_closed` conflict reason and an optional `currentAssigneeAgentId` on `assertAssignableAgent`. The check runs only after the native checks pass and only when agentId differs from the current assignee; one indexed query with a policy-mode subquery. | Phase 3B suite, `issues-service`, `routines-service` and the other native suites listed in progress. |
| **Upstream:** `server/src/services/issues.ts` (update `nextAssigneeAgentId` validation, checkout) | Pass `existing.assigneeAgentId` / the issue's current assignee so held work can drain. At checkout, when the held-work exemption admitted a retiring agent (`agentAssignmentsClosed`), the conditional update requires the row to be still assigned to it, so an issue unassigned in between is not claimed as new work. The extra lookup runs only when the current assignee equals the agent. | As above. |
| **Upstream:** `server/src/services/headless-task-queue.ts` (`claimTask`) | By id: `assertAgentAcceptsNewAssignment` with the locked row's assignee. Ready pop: a retiring agent pops only tasks assigned to it (`unassigned` mode returns nothing). | Phase 3B queue claim test, `headless-queues-leases-events`. |
| **Upstream:** `server/src/services/recovery/service.ts` (`reconcileUnassignedBlockingIssues`), `server/src/services/task-watchdogs.ts` (`evaluateWatchdog`) | Skip a retiring agent (counted as skipped) instead of letting the native assignment check throw and abort the sweep. | Phase 3B sweep tests, `recovery-*` and `task-watchdogs` suites. |
| **Upstream:** `server/src/services/routines.ts` (update) | Pass `existing.assigneeAgentId` unless the patch activates the routine (activation stays strict). | As above. |
| **Upstream:** `server/src/services/headless-task-workflows.ts`, `headless-labels-batch.ts`, `headless-post-group-commit.ts`, `headless-managed-pool.ts`, `server/src/routes/headless-channels-schemas.ts` | One call each to `assertAgentAcceptsNewAssignment` (or `agentAssignmentsClosed` in pool dispatch) after the native assignee resolution. `resolveAssigneeAgent` itself is unchanged because it also serves filters and channel admin. | Phase 3B headless `assignTask` test, `headless-task-workflows`, `headless-channels-schemas-batch`, `headless-queues-leases-events`. |
| `server/src/services/governance/retirement-kinds.ts`, `retirement-state.ts`, `coverage.ts`, `request-kind-helpers.ts` (helpers moved out of `request-kinds.ts` to avoid an import cycle), `request-kinds.ts`, `requests.ts`, `policy.ts`, `summary.ts`, `capabilities.ts` | Kinds, derived state (state changes audited as `governance.agent_retirement_state_changed`), owner direct reinstatement (`ownerReinstateRetirement`, shares `reinstateRetirement` with the request kind), coverage, protected-agent validation on policy save (only newly added ids), `agent` requests in the owner list, agent-facing request results without impact-plan task ids. | `governance-phase3b.integration.test.ts`. |
| `server/src/routes/governance.ts`, `openapi.ts`, `openapi-routes.test.ts` | `GET …/governance/retirements`, owner `POST …/governance/retirements/{retirementId}/reinstate`; union with seven members. | `openapi-routes.test.ts`. |
| `ui/src/components/GovernanceOrganizationSection.tsx`, `GovernanceSettingsSection.tsx`, `ui/src/api/governance.ts` | Organization section: retirements with an owner Reinstate button, protected agents, coverage table, worker-creation warning; request rows render the impact plan. | UI typecheck. No browser smoke. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the two changed shared files. | Run the sync with `--check` after commit. |

### Phase 3B continuity fixes

| Path | Rationale | Verification |
| --- | --- | --- |
| **Upstream:** `server/src/services/agent-assignability.ts` | Optional `retirementContinuation` on `assertAssignableAgent`: after the native checks pass, skip only the retirement check. `assertExecutionPolicyParticipantsAcceptAssignment(db, companyId, previousPolicy, nextPolicy)`: refuses each agent participant the next policy adds while that agent's assignments are closed (no-op when governance is disabled). | Continuity suite. |
| **Upstream:** `server/src/services/issues.ts` (update options, assignee validation, chat binding lock) | Fifth-argument option `assignmentContinuation {source: "execution_policy" \| "confirmation_return", agentId}`; applies only when the next assignee equals `agentId`. Not in `data`, so request bodies cannot reach it. Fourth-argument create option `assignmentContinuation {source: "monitor_recovery", agentId}` with the same rule. Create and update call the policy participant check when a policy is written. The chat binding lock allows assigning an unassigned bound task back to its endpoint agent only when intake recorded `chat.intake_unassigned` for that task; a natively released bound task keeps the native lock. | Continuity suite, `issues-service`, `issue-runtime-workspace-binding`, `slack-ingress-and-threads`. |
| **Upstream:** `server/src/services/issue-execution-policy.ts` | `executionPolicyAssignmentContinuation({transitionPatch, previousPolicy, nextPolicy})`: option only for a transition-chosen agent and an unchanged policy. | `issue-execution-policy*` suites. |
| **Upstream:** `server/src/routes/issues.ts` (PATCH, comment auto-approval, recovery-action resolve) | Pass the helper result; when empty, the native `svc.update` call shape (argument count) is unchanged, because route tests assert it. | `issue-execution-policy-routes`, `issue-recovery-actions`, continuity suite. |
| **Upstream:** `server/src/services/native-runtime/status-decision-committer.ts` | Completion review stage start passes the option for the stage participant; a blocker handoff in the same update stays strict (agent mismatch). | `native-execution-policy-review-stage` (new retiring reviewer test; fails without the fix). |
| **Upstream:** `server/src/services/execution-workspaces.ts` (quarantine restore) | Pass the helper result for the policy transition. | `execution-workspaces-service`. |
| **Upstream:** `server/src/services/issue-thread-interactions.ts` (accepted confirmation return) | `confirmation_return` option for the creator agent. | Continuity suite, `issue-thread-interactions-service`. |
| **Upstream:** `server/src/services/routines.ts` (`tickScheduledTriggers`, `firePublicTrigger`, `recordSuppressedAutomaticRun` status text) | Check `agentAssignmentsClosed` before dispatch; claim and advance like native suppressions, record `assignments_closed`, continue. Webhook returns a suppressed run after the delivery is recorded received. | Continuity suite, `routines-service`, `routines-routes`, `routines-e2e`. |
| **Upstream:** `server/src/services/heartbeat/scheduling.ts` (`performIssueMonitorRecovery`) Recovery of a retiring assignee's own monitored task is continuation: the recovery issue is assigned to it with the create option (passed only then, so the native call shape is unchanged) and woken; activity details `recoveryAssignee: continuation`. | Continuity suite, `issue-monitor-scheduler`. |
| **Upstream:** `server/src/services/email-channels.ts` (inbound new conversation, wake decision) | Create unassigned for a retiring endpoint agent with `email.intake_unassigned`; no wake for an unassigned held task. | `email-channels.integration` (new test). |
| **Upstream:** `server/src/services/chat-channels.ts` (`persistTaskMutation`, post-commit) Create unassigned with `chat.intake_unassigned`; an unassigned bound task whose endpoint agent's assignments are closed (`agentAssignmentsClosed`) skips wake staging and settles the delivery as processed with a neutral note (the native wake authority would deny the wake). Attachments on such input cannot be imported (import is authorized by the inbound wake), so the saved comment and delivery note state the count and `chat.held_attachments_not_imported` is recorded. A natively unassigned bound task keeps the native path. | `slack-ingress-and-threads` (new test), chat-channels suites. |
| `server/src/services/governance/objectives.ts` | Evaluator waits `planner_unavailable`; save refuses a retiring new planner. | Continuity suite, `governance-objectives`. |

Rebase notes for these: keep the option in the fifth `issueService.update` parameter, never in `data`; any new upstream caller that hands a task to a participant of the task's own execution policy should pass `executionPolicyAssignmentContinuation`. If upstream changes `recordSuppressedAutomaticRun` statuses or the chat wake authority (`authorizeInboundWakeup` requiring assignee = endpoint agent), recheck the suppressed-run and held-conversation branches. Bound channel tasks can become unassigned natively (`issueService.release`); the held branch and the binding-lock exception are therefore gated on the retirement (`agentAssignmentsClosed`, `chat.intake_unassigned`). If upstream lets chat attachment import run without an inbound wake action, ingest held attachments instead of noting them.

On rebase, recheck every `assertAssignableAgent` caller: new upstream callers that re-check work the agent already holds must pass `currentAssigneeAgentId`, otherwise a retiring agent is blocked on its own work; callers that create a new assignment must not. Recheck that `resolveAssigneeAgent` callers that assign are still the five patched sites, that managed pool dispatch still selects `pool.agentId` in one place, and that `agents.lifecycleVersion` still increments on lifecycle transitions (it is the retirement revision marker).
