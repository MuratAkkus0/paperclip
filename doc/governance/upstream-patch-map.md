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

## Phase 4 increment A: performance registry

| Path | Rationale | Verification |
| --- | --- | --- |
| **Upstream:** `server/src/services/heartbeat/session-preparation.ts` | One import and one call after `configuredModel` is computed: `stampRunAttributionWhenGoverned(db, agent.companyId, context, buildRunAttributionStamp({ runId, agentConfigRevisionId: latestAgentConfigRevision?.id, configuredModel, instructionsContentHash: managedInstructions?.contentHash }))`. When the company's latest policy mode is not `disabled` it sets `context.paperclipRunAttribution` (later native `contextSnapshot: context` writes keep it, and `runtime-execution.ts` spreads the context into `adapterContext`, so adapters see the key) and merges it into the stored snapshot with the native jsonb `||` pattern from `execution-configuration.ts`. Disabled (or no policy): one indexed read of `governance_policy_revisions`, no write, no context key, so native behaviour is unchanged. Observability only: no native decision reads it, errors are logged and swallowed. | `governance-phase4a` (real `prepareHeartbeatSession` call), heartbeat session and execution suites (17 files). |
| `server/src/services/governance/run-attribution.ts`, `performance.ts` | Stamp helper and the read-only registry. | `governance-phase4a.integration.test.ts`. |
| `server/src/routes/governance.ts`, `server/src/routes/openapi.ts` | `GET …/governance/performance` behind `enabledOwnerRead`; OpenAPI entry worded so it does not outrank `GET /api/issues/{id}/runs` in runner API search. | `openapi-routes`, `runner-api`, `runner-api-reference`. |
| `packages/shared/src/governance.ts`, `index.ts` | `governancePerformanceQuerySchema`, `governancePerformanceSchema` and related types. | Shared typecheck; response parsed by the schema in the test. |
| `ui/src/components/GovernancePerformanceSection.tsx`, `GovernanceSettingsSection.tsx`, `ui/src/api/governance.ts` | Performance table with intervals, sample flags and unknown values. | UI typecheck. No browser smoke yet. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the two changed shared files. | Run the sync with `--check` after commit. |

On rebase, recheck that `prepareHeartbeatSession` still loads `latestAgentConfigRevision`, the managed instructions fingerprint and `configuredModel` before the session decision, and that runs still persist the whole in-memory `context` as `contextSnapshot`. If upstream starts recording the revision on `heartbeat_runs`, read that instead and drop the stamp. Recheck `agentRunFailureCause` categories, the `issue.updated` activity `changes.status { from, to }` shape and `reopened`/`reopenedFrom`, and `issue_execution_decisions.outcome` values.

## Phase 4 increment B: controlled experiments

| Path | Rationale | Verification |
| --- | --- | --- |
| **Upstream:** `server/src/modules/agent-lifecycle/index.ts` | New 11-line export `updateAgentConfigurationInTransaction(tx, effects, publications, id, data, options?)`, modelled on the existing `initializeImportedAgentConfigurationInTransaction`: it refuses a non-transaction handle and calls the unchanged internal `updateAgentConfiguration` (same `expectedConfiguration` guard, secret normalization, `recordRevision` with `source` and optional `rolledBackFromRevisionId`). No existing function changes, so native callers are untouched. Lifecycle scheduling stays with the caller (governance calls `scheduleAgentLifecycle` after commit). | `src/modules/agent-lifecycle/__tests__`, `agent-configuration-save`, `agent-configuration-revision`, `agent-config-snapshot-patch` (12 files, 258 passed); `governance-phase4b`. |
| **Upstream:** `server/src/services/agent-lifecycle.ts` | Six-line wrapper that supplies `createAgentLifecycleEffects()`, like the neighbouring in-transaction wrappers. | Server typecheck. |
| **Upstream:** `server/src/services/delivery-work-notifications.ts` | One queue name, `governanceExperiments: "governance-experiments"`. | Server typecheck; `governance-phase4b` coordinator test. |
| **Upstream:** `server/src/index.ts` | `registerGovernanceExperimentWork` registered next to the objectives work with the same `canRun` gates. | `governance-phase4b` (restart test uses the same registration). |
| **Schema:** `packages/db/src/schema/governance_experiments.ts`, `governance_requests.ts`, `index.ts`; migration `0520_bitter_sugar_man.sql` and snapshot | Additive: new `governance_experiments` table; `governance_requests.requester_run_id` becomes nullable and a new `origin` column (default `agent`) marks system requests. Snapshot `0515` pruned to keep five. | `pnpm db:generate`, DB build with migration checks. |
| `server/src/services/governance/experiment-kinds.ts`, `experiments.ts` | Kind handlers, evaluator, list and stop. | `governance-phase4b.integration.test.ts`. |
| `server/src/services/governance/requests.ts`, `request-kinds.ts`, `retirement-kinds.ts`, `performance.ts`, `policy.ts`, `summary.ts` | System-origin requests (`createSystemGovernanceRequest`, `awaiting_owner`), `afterSubmit` hook, `lifecycleAgentId`, exported proposer scope, registry `from`/`to`, catalog validation and queue notification, summary labels. | Governance suites (10 files, 243 passed). |
| `server/src/routes/governance.ts`, `server/src/routes/openapi.ts`, `server/src/__tests__/openapi-routes.test.ts` | `GET …/governance/experiments`, `POST …/experiments/:id/stop`; request union now 10 members. | `openapi-routes`. |
| `packages/shared/src/governance.ts`, `index.ts` | Policy catalog, three request kinds, experiment and evaluation schemas, `awaiting_owner`, `origin`. | Shared typecheck. |
| `ui/src/components/GovernanceExperimentsSection.tsx`, `GovernanceSettingsSection.tsx`, `ui/src/api/governance.ts` | Experiments section; Apply recommendation for system requests. | UI typecheck. No browser smoke yet. |
| `server/src/services/governance/requests.ts`, `experiments.ts`, `experiment-kinds.ts`, `policy.ts` (review fixes) | Verified active-owner reader instead of a synthetic session actor; stale system/agent matches closed before reuse; Observe read-only for system apply and stop; queue woken on every policy save; company cap counts live candidates. Fork files only: no upstream file changed in this round. | `governance-phase4b` (11 tests) and the governance verification set. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the two changed shared files. | Run the sync with `--check` after commit. |

On rebase, recheck that the internal `updateAgentConfiguration` still holds the whole native configuration update (secret normalization, `expectedConfiguration`, `recordRevision` sources, the `paperclip_runner` task-session reset at `agent-configuration.ts` around lines 171–180), that the route-only normalizers (codex key isolation, mediated persistence, Claude runner options, antigravity) still do not touch `model` or `desiredSkills`, that router-mode AI connections still drop the model key, and that `registerScopedDeadlineWork` keeps its signature.

## Phase 4 increment C: verified shared lessons

No native (upstream) service, route or schema file changed behaviour in this increment. Governance calls the existing company skill service (`companySkillService(tx, { packageDb })` → `createLocalSkill` / `updateFile`) through its public options.

| Path | Rationale | Verification |
| --- | --- | --- |
| **Schema:** `packages/db/src/schema/governance_lessons.ts`, `governance_requests.ts` (action type union only), `index.ts`; migration `0521_gorgeous_lord_hawal.sql` and snapshot | Additive: new fork-owned `governance_lessons` table. Snapshot `0516` pruned to keep five. The migration only creates the table and its indexes, so the safety check classifies it online-compatible without an override header. | `pnpm db:generate`, DB build with migration checks. |
| `server/src/services/governance/lessons.ts`, `lesson-kinds.ts` | Intake, deterministic verification, confidence, retrieval, reject, supersede, skill rendering and publication; the `lesson_promote` kind. Review fixes: distinct evidence counting, owner view of promoted lessons with hidden evidence, skill file-inventory check, withdrawal under the emergency stop, supersede replay check, agent proposer status check. No native file touched. | `governance-phase4c.integration.test.ts`. |
| `server/src/services/governance/request-kinds.ts`, `requests.ts`, `summary.ts`, `starter-routines.ts` | `lesson` target type; `apply` receives `{ db }` (root connection for skill package preparation); lesson requests listed for the owner; summary label; the learning reflection starter template now points at the lessons endpoint (new installs only). | Governance suites. |
| `server/src/routes/governance.ts`, `server/src/routes/openapi.ts`, `server/src/__tests__/openapi-routes.test.ts` | Owner lesson routes and agent `agent-lessons` routes; request union now 11 members. | `openapi-routes`, `runner-api`, `runner-api-reference`. |
| `packages/shared/src/governance.ts`, `index.ts` | Lesson schemas, `lesson_promote`, `lesson` target type. | Shared typecheck. |
| `ui/src/components/GovernanceLessonsSection.tsx`, `GovernanceSettingsSection.tsx`, `ui/src/api/governance.ts` | Lessons section (state filter, confidence with basis, evidence links, supersession, re-check, reject). | UI typecheck. No browser smoke yet. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the two changed shared files. | Run the sync with `--check` after commit. |

On rebase, recheck that `companySkillService(db, { packageDb })` still prepares package bytes on `packageDb` and publishes through `db.transaction` (a savepoint when `db` is a transaction), that `updateFile` on a managed skill still writes `companySkills.markdown` for `SKILL.md`, that `createLocalSkill` keys managed skills `company/<companyId>/<slug>`, that the skill route checks (`skill_config:update` with the tolerated legacy denials, company skill policy) are unchanged, and that `directHumanCommentCondition` and `issue_execution_decisions.outcome` keep their meaning.

## Phase 4 audit fixes

No native (upstream) file changed in this round. The performance registry now filters runs on the native `heartbeat_runs.scope_kind` column (read only), so recheck on rebase that the `set_heartbeat_run_scope_kind` trigger still keeps a deleted or unresolved private task's runs at scope `issue` and that `scope_kind = 'company'` still implies `issue_id is null`.

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/governance/requests.ts` | System idempotency key replayed only for the same open or applied system decision (fresh random key otherwise); agent submissions refused (409) while any request of the same action and params is open, including `awaiting_owner`; daily proposal cap counts `origin = 'agent'` rows only. | `governance-phase4b` (pre-claimed key, agent duplicate, cap). |
| `server/src/services/governance/experiments.ts`, `experiment-kinds.ts` | Cost guardrail; per-task-class primary comparison and issue de-duplication; purged subject agent halts (`agent_missing`); repeat prevention for owner-rejected starts and across other experiments' governance revisions. | `governance-phase4b`. |
| `server/src/services/governance/performance.ts` | Native run read rule by `scope_kind`; reported model no longer splits cohorts; `getGovernancePerformanceWithIssues` exposes per-issue outcomes to the evaluator. | `governance-phase4a`. |
| `server/src/services/governance/lessons.ts`, `lesson-kinds.ts` | Reconciliation after a native skill restore; cascade withdrawal of unbacked dependents; withdrawal exempt from the daily limit; skill ownership check when nothing is promoted; line-ending normalization; extra redaction patterns. | `governance-phase4c`. |
| `packages/shared/src/governance.ts` | Optional `primary.byTaskClass` on the experiment evaluation. | Shared typecheck. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pin for the changed shared file. | Run the sync with `--check` after commit. |

## Phase 5 increment A: agent model and skills changes

No native (upstream) service or route behaviour changed. The native helpers are called as they are: `updateAgentConfigurationInTransaction` (added in Phase 4B), `listAdapterModels`, `findActiveServerAdapter`, `agentConfigurationRevision`, `agentRuntimeSettingsHarness`, `writePaperclipSkillSyncPreference` / `readPaperclipSkillSyncPreference`, `isConnectorSkill`, `containsRedactedMarker`, `buildConfigSnapshot` and `agentRecordQueries().normalizeAgentRow` (the reversibility check compares the snapshot the native update would record for the live agent with the latest revision's `afterConfig`), `resolvePaperclipRunnerProviderProfile`. `resolveDesiredSkillAssignment` was deliberately not extracted from `routes/agents.ts` (see progress.md). Recheck on rebase that the native models route mapping for `paperclip_runner` ACPX (`grok` → `grok_local`, else `claude_local`) is unchanged, that `buildConfigSnapshot` still lists every field `configPatchFromSnapshot` restores, that `updateAgentConfiguration` still checks `expectedConfigurationRevision` under the row lock, and that rollback still restores a revision's `afterConfig`.

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/governance/agent-change-kinds.ts` (new) | `agent_set_model` and `agent_set_skills` handlers. | `governance-phase5a.integration.test.ts`. |
| `server/src/services/governance/request-kinds.ts` | Registry entries and proposer note (`requests.ts` is unchanged after the 5A review: the post-commit adapter sync hook was removed). | `governance-phase5a`, governance verification set. |
| `server/src/services/governance/experiment-kinds.ts` | Exported helpers; `experiment_start` refused while a change request on the agent is open. | `governance-phase5a`, `governance-phase4b`. |
| `server/src/services/governance/summary.ts`, `coverage.ts` | Labels; coverage row `agent_model_skills`. | Server typecheck, `governance-phase3b`. |
| **Upstream:** `server/src/routes/openapi.ts`, `server/src/__tests__/openapi-routes.test.ts` | Proposal description text; request union now 13 members. | `openapi-routes`. |
| **Schema:** `packages/db/src/schema/governance_requests.ts` | TypeScript action union only (plain text column); no migration. | DB build. |
| `packages/shared/src/governance.ts` | Two strict request members, reason and skill limits; catalog comment. | Shared typecheck and build. |
| `ui/src/components/GovernanceSettingsSection.tsx`, `GovernanceOrganizationSection.tsx` | Labels and before/after rendering with the rollback revision and adapter sync status. | UI typecheck. No browser smoke. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pin for the changed shared file. | Run the sync with `--check` after commit. |

## Phase 5 increment B: bounded worker creation

No native (upstream) service or route behaviour changed. The native helpers are called as they are: `requestAgentHireInTransaction` (lifecycle hire inside the caller's transaction), `approvalRecords().create` for the `hire_agent` card, lifecycle `rejectHire` through `createAgentLifecycle(db)` for withdrawal, `listAdapterModels`, `findActiveServerAdapter`, `adapterSettingsService().getDisabledTypes`, `writePaperclipSkillSyncPreference`, `isConnectorSkill`, `agentWakesOnItsOwn`, `agentAssignmentsClosed`, `authorizationService().decide` (`agents:create`). Recheck on rebase: that `records.create` still persists explicit `permissions.canCreateAgents: false` for non-CEO roles (`normalizeAgentPermissions` create context), that a `pending_approval` create still sets no budget policy and no grants, that `activatePendingApproval` still patches only the payload fields (`configPatchFromApprovalPayload`; the governed payload carries no `permissions`), that hire approval still calls `setAgentBudget` only for a positive payload budget, that the resubmit route still limits agents to the card's `requestedByAgentId` (a Board user can still edit and resubmit the payload; governance only reports the resulting drift through `governedWorkerBoundsDrift`), and which create defaults `handleAgentHire` applies per adapter (the governed adapter set assumes none for `claude_local` and `gemini_local` with an explicit model).

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/governance/hire-kinds.ts` (new) | `worker_hire` handler, the post-save withdrawal of stale pending governed hires (credited to the policy revision's authorizing owner), the native `approval.created` row, and the bounds drift report. | `governance-phase5b.integration.test.ts`. |
| `server/src/services/governance/prepared.ts` (new), `requests.ts`, `agent-change-kinds.ts` | Optional `prepare` step: native model lists read before the submit and apply transactions, never under the company lock; `requestParams` sorts skill sets for idempotent replay. | `governance-phase5b` (claude_local stub), `governance-phase5a`. |
| `server/src/services/governance/request-kinds.ts`, `policy.ts`, `summary.ts`, `coverage.ts` | Registry entry; withdrawal after a policy save commits (`hire` in the policy audit); label; worker-creation coverage text with the shared hire rule and drift entries. | `governance-phase5b`, governance verification set. |
| `server/src/routes/governance.ts` | Owner request list re-runs the withdrawal (retry). | `governance-phase5b`. |
| **Upstream:** `server/src/routes/openapi.ts`, `server/src/__tests__/openapi-routes.test.ts` | Proposal description text; request union now 14 members. | `openapi-routes`. |
| **Upstream:** `packages/shared/src/index.ts` | Exports of the hire constants, policy schema and `governanceHireDisabledReason`. | Shared typecheck and build. |
| **Schema:** `packages/db/src/schema/governance_requests.ts` | TypeScript action union only (plain text column); no migration. | DB build. |
| `packages/shared/src/governance.ts` | `policy.hire` schema, supported adapters and roles, strict `worker_hire` request member. | Shared typecheck and build; policy schema assertions in `governance-phase5b`. |
| `ui/src/components/GovernanceSettingsSection.tsx`, `GovernanceOrganizationSection.tsx` | Label, worker summary, hire caps line. | UI typecheck. No browser smoke. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the two changed shared files. | Run the sync with `--check` after commit. |

## Phase 5 increment C: organizational history, measured results and recommendations

No native (upstream) service or route behaviour changed and no migration. Native helpers called as they are: `sanitizeRecord` (`server/src/redaction.ts`), `authorizationService().decideReads`, and the governance capability and performance registries. Recheck on rebase: that `activity_log` keeps the `(company_id, created_at)` index the history scan relies on, that native agent/approval activity details stay redacted at write (`redactActivityDetails`), that `cost_events.model` stays the billed model, that routine revision ids remain what governed routine applies record as `postRevisionId`, and that native `approval.*` activity keeps naming linked tasks under a `…IssueIds` key (today `linkedIssueIds`, `server/src/routes/approvals.ts`) so history redaction keeps covering unlinked approvals.

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/governance/history.ts` (new) | History ledger, timeline merge, cursor, privacy redaction (any `…IssueId(s)` detail key, e.g. native `linkedIssueIds`), before/after measurement (`modelShare`, `revision_mismatch` from the Phase 4A stamp, confounded deltas flagged). | `governance-phase5c.integration.test.ts`. |
| `server/src/services/governance/recommendations.ts` (new) | Deterministic read-only recommendations and the unsupported list. | `governance-phase5c`. |
| `server/src/services/governance/performance.ts`, `experiments.ts` | Internal per-issue detail adds billed models per cohort (public response unchanged); `mergeWindow` exported for reuse. | `governance-phase4a`, `governance-phase4b`, `governance-phase5c`. |
| `server/src/services/governance/policy.ts` | `evolution` included in the `governance.policy_revised` audit. | `governance-phase5c`. |
| `server/src/routes/governance.ts` | Two owner read routes (history: owner check before query validation). | `governance-phase5c`. |
| **Upstream:** `server/src/routes/openapi.ts`, `server/src/__tests__/openapi-routes.test.ts` | Registration of the two read-only owner routes; test asserts GET-only and owner authorization metadata. | `openapi-routes`. |
| **Upstream:** `packages/shared/src/index.ts` | Exports of the history, measurement and recommendation schemas and constants. | Shared typecheck and build. |
| `packages/shared/src/governance.ts` | `policy.evolution`, history query and response, measurement and recommendation schemas. | Shared typecheck and build. |
| `ui/src/api/governance.ts`, `ui/src/components/GovernanceHistorySection.tsx` (new), `GovernanceSettingsSection.tsx` | History and Recommendations sections. | UI typecheck. No browser smoke. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the two changed shared files. | All 603 pins match `git hash-object`; run the sync with `--check` after commit. |

## Final: demonstration fixtures and documentation

No production file changed. Added test and documentation files only:

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/__tests__/governance-demonstration.integration.test.ts` (new) | Five end-to-end scenarios over real services and routes (spec section 16, deliverable 6). Fork-owned test. | Itself; part of the `governance-*` verification set. |
| `server/src/__tests__/governance-policy-example.test.ts` (new), `doc/governance/policy-example.json` (new) | Keeps the example policy valid against `governancePolicySchema`. | Itself. |
| `doc/governance/architecture.md`, `runbook.md`, `final-report.md` (new); `README.md`, `adr.md`, `capability-matrix.md`, `progress.md`, this file; `docs/api/governance.md` | Final documentation set. | Review. |

### Final review fixes: denial audit

No upstream (native) file changed. Fork-owned changes only:

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/governance/denials.ts` (new) | `recordGovernanceDenial`: one best-effort `governance.request_denied` activity row per refused (403/409/422) governance write, after rollback, through the native `logActivity`. ADR 008. | Demonstration scenario 3. |
| `server/src/routes/governance.ts` (fork-owned) | Write routes wrapped with `audited(attempt, handler, target)`; recorded only for callers that pass native company access. | Demonstration scenario 3; all `governance-*` suites; `openapi-routes`. |
| `server/src/__tests__/governance-phase5a.integration.test.ts` | Concurrent double-apply for `agent_set_model` and `agent_set_skills`. | Itself. |

The native approve route (`server/src/routes/approvals.ts`) is deliberately **not** patched: approving a governance card stays native Board behaviour (any Board actor with company access); governance enforces the owner rule at Apply. Native behaviour with governance Disabled is unchanged (only governance routes write the new row).

## Spec section 14: policy dry-run preview

Native (upstream) files touched only for registration and exports (already in the consolidated list): `server/src/routes/openapi.ts` (one `registerPath` for `POST …/governance/policy/preview`, worded so it does not outrank runner API searches) and `packages/shared/src/index.ts` (exports). No native service, route or schema behaviour changed; no migration.

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/governance/policy-preview.ts` (new) | Read-only `previewGovernancePolicy`: owner check, schema and reference validation, stale-revision check, field diff, mode/emergency effects, auto-apply, catalog, hire and protected-agent changes, affected requests, experiments and pending governed hires. | `governance-policy-preview.integration.test.ts`. |
| `server/src/services/governance/policy.ts`, `request-invalidation.ts`, `hire-kinds.ts`, `experiments.ts` | Extracted so preview and save share one implementation: `governancePolicyReferenceIssues` (save refuses the first issue with the same 422), `selectStaleGovernanceRequests` (now ordered by creation; the save locks the same rows), `selectStaleGovernedHires` (ordered by apply time), `experimentPendingDecision`. Save behaviour unchanged. | All `governance-*` suites. |
| `server/src/routes/governance.ts` | `POST …/governance/policy/preview` with the owner context; not wrapped in `audited` (a preview writes nothing, a refused one neither). | Preview suite; `openapi-routes`. |
| `packages/shared/src/governance.ts` | `governancePolicyPreviewInputSchema` (candidate as a plain object so schema problems are returned as issues) and `governancePolicyPreviewSchema`. | Shared typecheck. |
| `ui/src/components/GovernancePolicyEditor.tsx` (new), `GovernanceSettingsSection.tsx`, `ui/src/api/governance.ts` | Policy editor with one Save: the dry run runs on Save, validation problems show in the form, and a save with side effects asks for confirmation before saving the exact checked policy and revision. | `GovernancePolicyEditor.test.tsx`; UI typecheck. No browser smoke. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the two changed shared files. | All 603 pins equal `git hash-object`; run the sync with `--check` after commit. |

## Spec section 14: searchable, filterable audit log

Extends the existing history endpoint and service; no parallel route. Native (upstream) files touched only for documentation and exports (already in the consolidated list): `server/src/routes/openapi.ts` (the existing history `registerPath` description names the filters, the plugin actor type and the visible-only paging; the query schema is the shared one) and `packages/shared/src/index.ts` (exports). No native service, route or schema behaviour changed; no migration; the native activity route is not extended.

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/governance/history.ts` | Optional filters (actorType, actorId, action, entityType, entityId, agentId, outcome, q) applied in SQL before cursor pagination; q is a bounded, parameterized `ILIKE … ESCAPE` with `%`, `_` and `\` escaped; a visible-text check (displayed `summarizeForHistory` text, kind and state only when redacted) skips rows whose match relies on withheld or sanitized data, and the scan continues in batches until `limit + 1` visible entries so `nextCursor` and more-pages never depend on skipped rows (review fix F2). `actorType` also accepts `plugin` (activity rows only). Response echoes `filters`; rules gain `filters` and `filterPrivacy`. | `governance-history-filters.integration.test.ts`, `governance-phase5c`. |
| `server/src/routes/governance.ts` | Passes the parsed filters; owner check still precedes query validation. | Same suites. |
| `packages/shared/src/governance.ts` | Filter fields on `governanceHistoryQuerySchema` (strict, bounded, enum/uuid/regex validated), `filters` on `governanceHistorySchema`, `GovernanceHistoryFilters`. | Shared typecheck and build. |
| `ui/src/components/GovernanceHistorySection.tsx`, `ui/src/api/governance.ts` | Filter toolbar on History (native `ToolbarSearch`, `NativeSelect`, `Input`, debounced), denied attempts shown with attempt and reason. | `GovernanceHistorySection.test.tsx`; UI typecheck. No browser smoke. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the two changed shared files. | Equal `git hash-object`; run the sync with `--check` after commit. |

## Spec sections 10, 13 and 14: owner notifications

Native owner surfaces reviewed first: the "Needs you" attention feed (`server/src/services/attention.ts`) is a closed `AttentionSourceKind` union derived live from native rows, so a persisted governance source would change the shared union, eight `Record<AttentionSourceKind, …>` maps, decision retention and the UI card kit (about 20 upstream files); chat channels carry conversation messages; the plugin lifecycle inbox is for plugins. None was patched. Native (upstream) files touched only for registration (already in the consolidated list): `server/src/services/delivery-work-notifications.ts` (one queue name, `governanceNotifications: "governance-notifications"`), `server/src/index.ts` (one `pass("GovernanceNotifications", …)` registration with the same run gates as the other governance queues), `packages/db/src/schema/index.ts` and `packages/shared/src/index.ts` (exports).

| Path | Rationale | Verification |
| --- | --- | --- |
| `packages/db/src/schema/governance_notifications.ts` (new), migration `0522` | Fork-owned table, unique on company, condition and subject; persisted observation start, last send and count. No foreign key to subjects. Additive. | `pnpm --filter @paperclipai/db build` (numbering, safety, compatibility). |
| `server/src/services/governance/notifications.ts` (new) | Deterministic evaluator (company row lock, conditional send update, 24-hour cooldown, one-off events, resolve on clear), `governance.owner_notified` activity rows, read filter through native `decideReads`, background owner on `governance-notifications`. Silent while disabled. | `governance-notifications.integration.test.ts`. |
| `server/src/services/governance/policy.ts`, `summary.ts` | Policy save notifies the new queue; the owner summary returns `notifications`. | All `governance-*` suites. |
| `packages/shared/src/governance.ts` | `GOVERNANCE_NOTIFICATION_CONDITIONS`, `governanceNotificationSchema`, `notifications` on `governanceSummarySchema`. | Shared typecheck; `openapi-routes`. |
| `ui/src/components/GovernancePhase2Sections.tsx` | Owner notifications list in the owner summary (native `Link`, `formatDateTime`; empty state labelled). | `GovernanceSummaryNotifications.test.tsx`; UI typecheck. No browser smoke. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the changed shared files. | Equal `git hash-object`; run the sync with `--check` after commit. |

On rebase, recheck that the provider-limit hold still records `providerLimitResume.state = not_requested` when automatic recovery gives up, and that `registerScopedDeadlineWork` still re-checks an entry at the `dueAt` its `check` returns.

## Spec section 14: owner UI completeness (G1)

Native (upstream) files touched only for documentation and exports (already in the consolidated list): `server/src/routes/openapi.ts` (the existing `/revisions` `registerPath` now names the history entry schema) and `packages/shared/src/index.ts` (exports). No native service, route or schema behaviour changed; no migration.

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/governance/requests.ts` | Request view adds `requestedByAgentId`, `requesterRunId`, `createdAt`, `appliedAt`, `description` (kind `approvalText`), `displayParams` (display sanitizer) and `closure` (recorded `applyResult.invalidated` or derived from state; owner rejection note, stripped for agents). | `governance-owner-ui.integration.test.ts`; all `governance-*` suites. |
| `server/src/services/governance/display-sanitize.ts` (new), `history.ts` | `summarizeForHistory` moved out of `history.ts` (re-exported there) so `requests.ts` can use it without importing history's service graph. Behaviour unchanged. | `governance-phase5c`, `governance-history-filters`, `governance-import-cycle`. |
| `server/src/services/governance/recovery.ts` | Incident adds `errorCode` (aliased left join on the failed run by uuid-shaped id), attempt counters, `nextRetryAt`/`nextRetryBasis` (`nextAutomaticRetry`), `retryRunStatus`, `outcome`. | Owner UI suite; `native-provider-limit-cooldown`, `governance-demonstration`. |
| `server/src/services/governance/summary.ts` | `health` from `computeGovernanceHealth` and one count of queued native wakeups. | Owner UI suite; `governance-notifications`. |
| `server/src/services/governance/policy.ts`, `policy-preview.ts`, `server/src/routes/governance.ts` | `listGovernancePolicies` takes a limit; `listGovernancePolicyRevisionHistory` adds the preview diff to each revision; the revisions route returns it. | Owner UI suite; `openapi-routes`. |
| `packages/shared/src/governance.ts` | `governancePolicyChangeSchema`, `governancePolicyRevisionHistoryEntrySchema`, `GOVERNANCE_REQUEST_RISK`, `GOVERNANCE_REQUEST_CLOSE_REASONS`, `governanceHealthSchema`; new fields on request, recovery incident and summary schemas. | Shared typecheck and build. |
| `ui/src/components/GovernanceOwnerPanels.tsx` (new), `GovernanceSettingsSection.tsx`, `ui/src/api/governance.ts` | Health panel, request details, recovery details, revision history (native `Button`, `Link`, `formatDateTime`, `describeError`). | `GovernanceOwnerPanels.test.tsx`; UI typecheck. No browser smoke. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the two changed shared files. | Equal `git hash-object`; run the sync with `--check` after commit. |

## Spec section 13: governance health metrics (G2)

No migration, no native service or route behaviour change. Native (upstream) files touched only for documentation and exports (already in the consolidated list): `server/src/routes/openapi.ts` (one `registerPath` for `GET …/governance/health`) and `packages/shared/src/index.ts` (exports). The provider-recovery worker (`provider-limit-resume.ts`) is not touched: its last pass is read from its existing `issue.provider_limit_retry_settled` activity rows.

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/governance/health.ts` (new) | `getGovernanceHealthMetrics`: queue backlog, recovery latency and failures, duplicate suppression, denials, approval delays, experiment outcomes; explicit nulls, row limits with `truncated`, native issue read access for every task-bound value (denial reasons sanitized with `summarizeForHistory` and withheld for unreadable tasks; provider-recovery queue read directly). Imported only by `routes/governance.ts`. | `governance-health-metrics` (7). |
| `server/src/services/governance/worker-runs.ts` (new) | Dependency-free per-company record of the last successful deadline-worker check of any entry (not a full pass), in process memory. | `governance-health-metrics`; `governance-import-cycle`. |
| `server/src/services/governance/objectives.ts`, `experiments.ts`, `notifications.ts` | One `recordGovernanceWorkerSuccess` call after a completed `check`. | Governance suites. |
| `server/src/services/governance/requests.ts` | An agent's idempotent replay writes one `governance.request_replayed` activity row, at most one per request and agent run (returned request unchanged); the duplicate-open conflict carries `code: governance_request_duplicate_open`. | `governance-health-metrics`, `governance-phase3a`, `governance-phase5b`. |
| `server/src/services/governance/summary.ts` | `health.unmeasured` text points to the health metrics read. | Owner UI suite. |
| `server/src/routes/governance.ts` | `GET /companies/:companyId/governance/health` (owner, enabled modes, summary period schema). | `governance-health-metrics`; `openapi-routes`. |
| `packages/shared/src/governance.ts` | `GOVERNANCE_HEALTH_QUEUES`, `governanceHealthMetricsSchema`. | Shared typecheck. |
| `ui/src/components/GovernanceOwnerPanels.tsx`, `ui/src/api/governance.ts` | Health panel shows the metrics (`governanceApi.health`); "Unknown" / "Not recorded" labels; read failure keeps the panel. | `GovernanceOwnerPanels.test.tsx`; UI typecheck. No browser smoke. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the two changed shared files. | Equal `git hash-object`; run the sync with `--check` after commit. |

## Spec section 15: acceptance traceability (G3)

Tests and documentation only. No production file, schema, OpenAPI route, upstream file or SDK pin changed ([acceptance-traceability.md](acceptance-traceability.md), decision D3).

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/__tests__/governance-recovery-safety.integration.test.ts` (new) | Upgrade without side effects, forged identity, unknown or delayed resets, crash reconciliation, throttled resumption, credential, pause, budget and task-state refusals, unproven turns, prompt injection. | 12 tests. |
| `server/src/__tests__/governance-experiment-guardrails.integration.test.ts` (new) | Quality guardrail breaches without a cost signal, and rollback both with and without pre-authorization. | 8 tests. |
| `doc/governance/acceptance-traceability.md` (new) | Maps every section 15 criterion to a test or a recorded limitation. | Docs. |

## Deliverable 4: committed UI end-to-end test (G4)

| Path | Rationale | Verification |
| --- | --- | --- |
| `tests/e2e/governance.spec.ts`, `tests/e2e/helpers/governance-disposable-db.ts` (new files in the upstream-managed `tests/e2e/` lane) | Playwright spec of the owner controls on the throwaway e2e server, with a guard that refuses to seed any database but the disposable one. The e2e config and shard script are unchanged; `scripts/e2e-shard.mjs` picks the spec up automatically. On rebase, recheck that `start-e2e-server.ts` still writes `<tmpdir>/paperclip-e2e-home-*/instances/playwright-e2e/config.json`, because the guard depends on that path. | 2 Playwright tests; `governance-e2e-db-guard` (6); `e2e-shard` tests. |
| `ui/src/components/GovernanceSettingsSection.tsx` (fork-owned) | After an apply, invalidates every governance read and the native agent queries. | `GovernanceSettingsSection.test.tsx` (2). |

## Deliverable 3: shared governance skill (G5)

No native (upstream) file changed. [ADR 009](adr.md#adr-009--shared-governance-skill-delivered-through-the-native-bundled-skill-mechanism), [skill notes](skill-notes.md).

| Path | Rationale | Verification |
| --- | --- | --- |
| `skills/paperclip-governance/SKILL.md` (new folder in the upstream-managed `skills/` bundle) | Agent guide to the governance routes, delivered through the native bundled-skill import (`ensureBundledSkills`, key `paperclipai/paperclip/<slug>`, read-only). Not a core or feedback default skill, so agents opt in. On rebase, recheck three things: `ensureBundledSkills` still imports every folder under `skills/`; bundled keys stay `paperclipai/paperclip/<slug>`; and the default selection (`resolveLegacyPaperclipDesiredSkillNames`, `PAPERCLIP_CORE_SKILL_KEYS`) still does not include every bundled skill. | `governance-skill` (5, drift guard against the shared schemas, OpenAPI catalog and default skill selection). |
| `server/src/__tests__/governance-phase4b.integration.test.ts` (one test) | Pins the actual `experiment_rollback` auto-apply rule for an agent's own rollback proposal. | `governance-phase4b`. |
| `docs/api/governance.md` | `experiment_rollback` auto-apply has no origin restriction. | Docs. |

## Docs accuracy and baseline comparison (G6)

Documentation only (`doc/governance/*`). No code, schema, upstream file or pinned file changed. Phase 0 baseline suites rerun (results in [progress.md](progress.md#docs-accuracy-and-baseline-comparison-g6)).

## Spec 5.1 and 6: agent tool surface (H1)

Native (upstream) files touched only for registration (already in the consolidated list): `server/src/routes/openapi.ts` (three new `registerPath` entries: `agent-requests/check`, `agent-capabilities`, `agent-metrics`; the `agent-policy` response now uses `governanceAgentPolicySchema`; H2–H4 response shapes flow through the shared schemas already registered) and `packages/shared/src/index.ts` (exports). [ADR 010](adr.md#adr-010--agent-tool-surface-spec-section-6-tool-names-and-section-51-outcomes-mapped-to-http-routes).

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/governance/requests.ts` | Submit split into `prepareSubmission`, `admitGovernanceRequest` (shared with the check) and `executeAdmission`; the check runs the admission in a transaction that always rolls back; gate refusals carry `details.code`. | `governance-agent-surface` (8) and every governance suite. |
| `server/src/services/governance/caller-views.ts` (new) | Caller-scoped effective policy, capabilities and metrics views. | `governance-agent-surface`. |
| `server/src/services/governance/lesson-kinds.ts` | Evidence readability first (404), `details.state` on a state refusal. | `governance-agent-surface`, `governance-phase4c`. |
| `server/src/routes/governance.ts` | Three agent routes. | `openapi-routes`, `governance-skill` (route table equals the catalog). |
| `skills/paperclip-governance/SKILL.md`, `server/src/__tests__/governance-skill.test.ts` | New routes and outcomes; drift regex accepts a nested agent path. | `governance-skill`. |
| `server/src/services/native-runtime/native-provider-limit-cooldown.integration.test.ts` (native test) | The exact agent-policy body assertion became `toMatchObject` with the original fields plus `proposalsOpen`. | The suite itself. |

## Spec 9.3–9.5: recovery configuration (H2)

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/native-runtime/provider-limit-resume.ts` (native) | Exports `PROVIDER_LIMIT_RESUME_STALE_RESET_MS`, `PROVIDER_LIMIT_MAX_AUTOMATIC_RESUMES` and `holdStartupLimit`; the "in a row" count moved unchanged into the exported `countRecentAutomaticResumes`; `ProviderLimitReset.failureClass` (optional); passes `providerLimitFailureClass` and `providerLimitPriorAttempts` to Retry; the four new governance codes are terminal `not_requested` reasons with NOT_RETRIED texts. Disabled or without the fields: same decisions, same query. On rebase, recheck `LIMIT_CATEGORIES`, the stale and maximum-wait constants and the NOT_RETRIED map. | `governance-recovery-configuration` (15), `native-provider-limit-cooldown`, `task-retry`, native suites importing the file (H5 verification). |
| `server/src/services/task-retry.ts` (native) | Two optional request fields passed to `assertProviderRecoveryEnabled` as `context` (holdId, assignee agent, failure class, prior attempts). Manual Retry unchanged. | Same. |
| `server/src/services/governance/recovery-policy.ts` (new), `policy.ts`, `recovery.ts` | Pure refusal and delay rules; admission context; view prediction (`policyDelaySeconds`, `policyRefusal`). | `governance-recovery-configuration`, `governance-import-cycle`. |
| `packages/shared/src/governance.ts` | Optional recovery fields, refusal codes, failure classes. | Shared typecheck. |
| UI `GovernancePolicyEditor.tsx`, `GovernanceOwnerPanels.tsx`, `GovernanceSettingsSection.tsx` | Help text, summary sentence, incident policy delay and decision. | `GovernanceRecoveryConfiguration.test.tsx`. |

## Spec 7 and 8: objective fields and required coverage (H3)

| Path | Rationale | Verification |
| --- | --- | --- |
| `packages/db/src/schema/governance_objectives.ts`, migration `0523_thankful_millenium_guard.sql`, `meta/0523_snapshot.json`, `_journal.json`; `meta/0518_snapshot.json` removed by `prune:snapshots` (keeps the latest five) | Four nullable columns; additive. | `pnpm --filter @paperclipai/db build`; `governance-objective-coverage`. |
| `server/src/services/governance/objectives.ts` | Priority rank, budget wait, quoted criteria, grouped known-spend query, progress fields in the audit row. | `governance-objective-coverage`, `governance-objectives`, `governance-h4-metrics`. |
| `server/src/services/governance/retirement-state.ts`, `retirement-kinds.ts`, `coverage.ts`, `policy.ts` | `requiredCoverage` matching, refusal and report; audit summary. No import into modules native services load. | `governance-objective-coverage`, `governance-import-cycle`. |
| UI `GovernanceObjectivesSection.tsx`, `GovernanceOrganizationSection.tsx` | Fields and the Required coverage list. | UI typecheck. |

## Spec 4, 12.1 and 14: onboarding and remaining metrics (H4)

No native (upstream) file changed. Governance-owned files only: `server/src/services/governance/{performance,objectives,experiments}.ts`, `packages/shared/src/{governance,index}.ts`, `ui/src/components/GovernanceOnboarding.tsx` (new), `GovernancePerformanceSection.tsx`, `GovernancePolicyEditor.tsx` (optional `prefill` prop), `GovernanceSettingsSection.tsx`, `docs/api/governance.md`. Verification: `governance-h4-metrics` (4), `GovernanceOnboarding.test.tsx` (9), `GovernancePerformanceSection.test.tsx` (2).

## Docs and verification pass (H5)

Documentation and source pins only: the H1–H4 notes merged into the docs set and deleted; `tests/runner-e2e/source-sdk-public-inputs.json` pins for `packages/shared/src/governance.ts` and `index.ts` refreshed to `git hash-object`. Results in [progress.md](progress.md#docs-and-verification-pass-h5).

## Spec 5.1: per-kind request rules (I1)

Native (upstream) file touched only for exports (already in the consolidated list): `packages/shared/src/index.ts` (`governanceRequestKindRuleSchema`, `governanceRequestKindRefusal`, the two refusal codes and the two limits). No other upstream file, no schema change, no migration.

| Path | Rationale | Verification |
| --- | --- | --- |
| `packages/shared/src/governance.ts` | Optional strict `requestKinds` field, rule schema, refusal helper and codes, preview issue code `unknown_request_kinds`. | Shared typecheck; `governance-policy-example` (the example now carries `requestKinds`). |
| `server/src/services/governance/requests.ts` | Rule check at submit and check (after the proposal gate, again under the company lock) and at apply for agent-origin requests (`governanceRequestKindPolicyRefusal`). | `governance-request-kinds` (8). |
| `server/src/services/governance/caller-views.ts` | `agent-policy` kind annotation, rule before the daily cap. | `governance-request-kinds`. |
| `server/src/services/governance/policy.ts` | Unknown-kind reference issue (422 on save, preview issue); audit summary only when a revision has the field. | `governance-request-kinds`, `governance-policy-preview`. |
| UI `GovernancePolicyEditor.tsx` | Collapsible "Request kinds" table editing the JSON draft. | `GovernancePolicyEditor.test.tsx`. |
| `skills/paperclip-governance/SKILL.md` | One proposal-rules bullet naming both codes. | `governance-skill`. |

## Spec 10: limit notifications (I2)

No native (upstream) file changed, no migration (`governance_notifications.condition` is text). Governance-owned files only.

| Path | Rationale | Verification |
| --- | --- | --- |
| `packages/shared/src/governance.ts` | Four new `GOVERNANCE_NOTIFICATION_CONDITIONS`. | Shared typecheck. |
| `server/src/services/governance/notifications.ts` | Four conditions with live re-checks (known spend, read-only native `getInvocationBlock` at the evaluator's `now`), goal gate, 25-hour refusal lookback. Reads the native `goals` table; no new static import of heavy governance modules. | `governance-limit-notifications` (7), `governance-notifications`, `governance-import-cycle`. |
| `server/src/services/governance/hire-kinds.ts` | `governance.hire_cap_refused` row after a cap refusal, deduplicated per hour under `pg_advisory_xact_lock(hashtextextended(...))`; `GOVERNANCE_HIRE_CAP_REFUSAL_DEDUPE_MS`, `GOVERNANCE_HIRE_CAP_REFUSAL_LOOKBACK_MS`. | `governance-limit-notifications`. |
| UI `GovernancePhase2Sections.tsx` | Short label per condition in the owner summary. | `GovernanceSummaryNotifications.test.tsx`. |

## Docs and verification pass (I3)

Documentation, the policy example and source pins only: the I1 and I2 notes merged into the docs set and deleted; critic findings corrected (agent catalog visibility, spec 7/8/10 limitations, spec 5.3 state mapping, architecture update); `doc/governance/policy-example.json` extended to every policy section; pins of changed pinned files refreshed to `git hash-object`. Results in [progress.md](progress.md#docs-and-verification-pass-i3).

## Owner decision delegation

A decider agent answers, in the owner's name, the questions, confirmations, item verdicts, task suggestions and decision cards agents file for the owner (policy `ownerDecisions`, default off). Every upstream touch is a one-line seam into a fork-owned function, pinned in `server/src/__tests__/governance-upgrade-guard.test.ts` (`SEAMS`).

| Path | Rationale | Verification |
| --- | --- | --- |
| `packages/db/src/schema/governance_owner_decisions.ts`, migration 0528, `packages/db/src/schema/index.ts` | Fork-owned routing state (waiting, routed, answering, answered, escalated, refused, skipped; `attempts` and `dueAt` drive the bounded follow-up) no native table can carry; unique per item, no foreign key to it. | Guard test (table and journal), embedded PostgreSQL suite. |
| `server/src/services/governance/owner-decision-notify.ts`, `owner-decisions.ts`, `routes/governance.ts`, `routes/governance-owner-decisions-openapi.ts`, `policy.ts`, `policy-preview.ts`, `caller-views.ts`, `packages/shared/src/governance.ts`, `index.ts` | Scope rules, in-transaction filing, the worker, the answer and escalate services and routes, the policy section and its save and preview checks. | `governance-owner-decisions.integration.test.ts`, guard test. |
| `server/src/services/issue-thread-interactions.ts` | One import and one line after `options.afterInsertInTransaction`: `notifyGovernanceOwnerDecision(tx, { itemType: "interaction", row })`. A no-op unless delegation is in force and the card is delegable. | Guard test seam, integration test. |
| `server/src/services/decisions.ts` | One import and one line in `createInStore` after the `decision.created` activity (fresh insert only): `notifyGovernanceOwnerDecision(dbOrTx, { itemType: "decision", row: created })`. | Guard test seam, integration test. |
| `server/src/services/delivery-work-notifications.ts`, `server/src/index.ts` | The `governance-owner-decisions` queue name and its worker registration, with the same run gates as the other governance workers. | Guard test seam. |
| `server/src/routes/issues.ts` | `queueResolvedInteractionContinuationWakeup` is exported (one word) so the decider's answer reproduces the native continuation wake instead of copying it. | Guard test seam. |
| `server/src/routes/openapi.ts` | One import, one `registerGovernanceOwnerDecisionPaths(...)` call and one `applyGovernanceOwnerDecisionSecurity(...)` call (list: decider agent run or owner session; answer and escalate: decider agent run). | Guard test seam and OpenAPI check. |
| `skills/paperclip-governance/SKILL.md`, `docs/api/governance.md`, `doc/governance/policy-example.json` | Decider guide, API reference, documented full policy. | Skill catalog test, policy example test. |

On rebase, keep the seam inside the interaction insert transaction (after the row exists, only on a fresh insert) and in the decision create path, recheck that `acceptInteraction`, `rejectInteraction`, `answerQuestions` and `submitItemVerdicts` still accept a `systemId` actor, that the route-only side effects reproduced in `owner-decisions.ts` (activity, `queueResolvedInteractionContinuationWakeup`, `questionResponseDeliveries.deliver`, assignment wakes for accepted suggestions) still match the native accept, reject, respond and verdicts routes, and that `decisionService.decide` still runs effects as the passed user actor. The Cloud trial work gate the native accept route applies to created tasks is not reproduced.

## Consolidated list of native (upstream) files touched

For a rebase, these are the files outside fork-owned governance modules that differ from the upstream merge `7b5e5df1a` (Phases 0–5, F1–F5 and G1–G6 committed through `dfb7e7748`; H1–H5 and I1–I3 are in the working tree, not committed yet, and are to be committed together as one commit). Everything under `server/src/services/governance/`, `server/src/routes/governance.ts`, `packages/shared/src/governance.ts`, `packages/db/src/schema/governance_*.ts`, `ui/src/components/Governance*.tsx`, `ui/src/api/governance.ts`, `server/src/__tests__/governance-*.test.ts` and `doc/governance/` is fork-owned.

| Group | Files | Behaviour when governance is Disabled |
| --- | --- | --- |
| Registration and exports | `server/src/app.ts`, `server/src/index.ts`, `server/src/routes/openapi.ts`, `server/src/services/delivery-work-notifications.ts`, `packages/shared/src/index.ts`, `packages/db/src/schema/index.ts`, `ui/src/pages/CompanySettings.tsx` | Routes and queues exist; owner reads and agent proposals refuse; queues find nothing to do. |
| Migrations | `packages/db/src/migrations/0515`–`0523` and snapshots `0519`–`0523` (`prune:snapshots` keeps five), `_journal.json` | Additive governance tables and columns only. |
| Provider recovery (Phase 1, H2) | `server/src/services/task-retry.ts`, `server/src/services/native-runtime/provider-limit-resume.ts` | One policy read at the Retry commit boundary; no stop, no grace, no H2 refusal or delay; native behaviour. The H2 count extraction runs the same query as before. |
| Objective notifications (Phase 2) | `server/src/services/issues.ts`, `server/src/services/goals.ts` | Notification only; the evaluator returns `policy_disabled`. |
| Model helper export (Phase 2) | `server/src/services/company-skills.ts` | Same behaviour. |
| Soft retirement enforcement and continuity (Phase 3B) | `server/src/services/agent-assignability.ts`, `issues.ts`, `routines.ts`, `headless-task-queue.ts`, `headless-task-workflows.ts`, `headless-labels-batch.ts`, `headless-post-group-commit.ts`, `headless-managed-pool.ts`, `server/src/routes/headless-channels-schemas.ts`, `recovery/service.ts`, `task-watchdogs.ts`, `issue-execution-policy.ts`, `server/src/routes/issues.ts`, `native-runtime/status-decision-committer.ts`, `execution-workspaces.ts`, `issue-thread-interactions.ts`, `heartbeat/scheduling.ts`, `email-channels.ts`, `chat-channels.ts` | `agentAssignmentsClosed` returns false; every native check and call shape unchanged. |
| Run attribution (Phase 4A) | `server/src/services/heartbeat/session-preparation.ts` | One indexed policy read, no write, no context key. |
| Owner decision delegation | `server/src/services/issue-thread-interactions.ts`, `server/src/services/decisions.ts`, `server/src/routes/issues.ts` (one `export`), `server/src/routes/openapi.ts`, `delivery-work-notifications.ts`, `index.ts`, `packages/db` migration 0528 | One policy read per interaction or decision create; with delegation off nothing is written. See [Owner decision delegation](#owner-decision-delegation). |
| Transactional config update (Phase 4B) | `server/src/modules/agent-lifecycle/index.ts`, `server/src/services/agent-lifecycle.ts` | New exports only; native callers untouched. |
| Native tests extended | `server/src/__tests__/openapi-routes.test.ts`, `plugin-sdk-testing.test.ts`, `email-channels.integration.test.ts`, `chat-channels/slack-ingress-and-threads.integration.test.ts`, `server/src/services/task-retry.test.ts`, `native-runtime/native-provider-limit-cooldown.integration.test.ts`, `native-runtime/native-execution-policy-review-stage.test.ts` | Regression coverage of the patched paths. |
| Source pins | `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for `packages/shared/src/governance.ts` and `index.ts`. |
| New files in upstream-managed directories | `skills/paperclip-governance/SKILL.md` (G5), `tests/e2e/governance.spec.ts` and `tests/e2e/helpers/governance-disposable-db.ts` (G4) | The skill stays in the library but no agent receives it unless selected; its first call returns 403 and it says to stop. The e2e spec only runs in the e2e lane against its throwaway server. |

`packages/paperclip-runner/src/drivers/acpx/provider-failure.ts` and `provider-failure.test.ts` also differ from upstream; they are the owner's own ACPX classification changes, not part of governance.


## Native test fixes (after `76318a7ff`)

Test-only patches to two upstream tests; no production file changed. See [progress.md](progress.md#final-verification-and-native-test-fixes-after-76318a7ff).

- `server/src/__tests__/interrupted-preparation-hold-settle.test.ts`: `afterEach` repeats the run-scoped deletes until no late `activity_log` row from the background successor run remains.
- `server/src/services/retry-workspace-continuity.test.ts`: the `live_source_operation` case stamps `finishedAt` 10 ms in the past to avoid a same-millisecond tie with the Retry request time.
