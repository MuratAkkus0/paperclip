# Company governance

All endpoints require an active company owner using a Board session or local-trusted Board authentication, with access to the company in the path.

| Method and path | Behavior |
| --- | --- |
| `GET /api/companies/{companyId}/governance` | Read the effective policy, revision, owner attribution and authorization time. Revision 0 denotes the implicit disabled policy. |
| `PATCH /api/companies/{companyId}/governance` | Append a policy revision, using the current revision as a concurrency precondition. |
| `GET /api/companies/{companyId}/governance/revisions` | Read up to 50 recent revisions in descending order. |
| `POST /api/companies/{companyId}/governance/policy/preview` | Dry run of `PATCH …/governance`: body `{ expectedRevision, policy }` (`policy` any JSON object). Same owner check as the save; writes nothing and records no audit row. Returns validation issues, the field diff and every effect the save would have. See [Policy dry-run preview](#policy-dry-run-preview). |
| `GET /api/companies/{companyId}/governance/recovery` | Inspect native provider-limit holds while governance is enabled. Results respect native task visibility. |
| `POST /api/companies/{companyId}/governance/recovery/{actionId}/cancel` | Cancel a pending visible automatic retry while governance is enabled. Repeating the cancellation returns 204. A committed retry receipt returns 409. |
| `GET /api/companies/{companyId}/governance/capabilities` | Read-only agent capabilities while governance is enabled: model (null = unknown), skills, open tasks, 30-day run outcomes and cost with completeness (`unknown`, `partial`, `complete`), and timer heartbeat class (`idle_llm_risk`, `timer_guarded`, `inert_config`, `off`). Never returns adapter or runtime configuration. Also returns `coverage { workerCreationGoverned, assignmentsEnforced, actions[] }`, where each action has `key`, `label`, `enforcement` (`server_boundary`, `approval_gated`, `not_covered`), `detail` and `bypasses`. `workerCreationGoverned` reads the native company setting `requireBoardApprovalForNewAgents`; governance never changes it. |
| `GET /api/companies/{companyId}/governance/retirements` | Owner list (latest 50) of governed soft retirements while governance is enabled: agent, `state` (`retiring`, `retired`, `reinstated`), reason, applied and reinstated times, `openIssues { total, byStatus }` and `activeRoutines` for open rows (null once reinstated), and `routinesPaused`. Reading persists the derived `retired` / `retiring` state (hidden open tasks count as held work) and audits each change as `governance.agent_retirement_state_changed`; it never changes agents. |
| `POST /api/companies/{companyId}/governance/retirements/{retirementId}/reinstate` | Owner-only direct reinstatement in every governance mode. Closes the open retirement, resumes only routines nobody changed since (schedules recomputed from now), closes pending `agent_reinstate` requests for it and audits `governance.agent_reinstated` with `source: owner_direct`. Returns `{ agentId, retirementId, routinesRestored, routinesSkipped }`. `404` unknown retirement, `409` already closed. Never changes agent status. |
| `GET /api/companies/{companyId}/governance/summary?from&to` | Deterministic owner summary while governance is enabled. Defaults to the last 7 days, at most 31 days. Cost reports known spend plus unpriced, unknown-billing and pending counts; `complete` is false when any are present or no events exist, and `knownSpendCents` is null when no events exist. `decisionsTruncated` is true when blocked work beyond the displayed rows may hold more decisions. `notifications` lists open owner notifications (see [Owner notifications](#owner-notifications)). |
| `GET /api/companies/{companyId}/governance/performance?windowDays&agentId&minSample` | Read-only performance registry while governance is enabled (owner session; agents get 403). `windowDays` 1 to 90 (default 30), `minSample` 1 to 1000 (default 10), optional `agentId`. Returns cohorts keyed by agent, configuration revision, configured model and task class, each with run counts, rates with Wilson 95% intervals, wall time p50/p90, issue outcomes, tokens, known cost (null when unknown) and a `missing` list, plus `provenance`. See [Performance registry](#performance-registry). |
| `GET /api/companies/{companyId}/governance/history?from&to&cursor&limit&actorType&actorId&action&entityType&entityId&agentId&outcome&q` | Read-only organizational history and searchable company audit log while governance is enabled (owner session; agents get 403). Period at most 31 days (default the last 7), `limit` 1 to 50 (default 25), opaque `cursor` from `nextCursor`, optional audit filters (see [History](#history)). See [Organizational history and recommendations](#organizational-history-and-recommendations-phase-5-increment-c). |
| `GET /api/companies/{companyId}/governance/recommendations` | Read-only, deterministic evolution recommendations while governance is enabled (owner session; agents get 403). Never acts. See [Organizational history and recommendations](#organizational-history-and-recommendations-phase-5-increment-c). |
| `GET /api/companies/{companyId}/governance/experiments` | Owner list of governed experiments while governance is enabled (agents get 403): state, candidate, baseline values, limits, evaluation and related request ids. See [Controlled experiments](#controlled-experiments). |
| `POST /api/companies/{companyId}/governance/experiments/{experimentId}/stop` | Owner-only stop in Approval or Policy autonomy mode (403 when disabled or in Observe, which is read-only; edit the agent natively there). Marks a `proposed`, `running` or `evaluating` experiment `stopped`; a live candidate gets a system rollback request for the owner to apply (an agent's pending rollback proposal is superseded and its native card withdrawn). A closed experiment returns 409 `governance_experiment_closed`. |
| `GET /api/companies/{companyId}/governance/objectives` | Owner list of governance objectives in any mode: goal, planner, metric, target, progress, deadline, hold reason, cooldown, planning limit, revision, `planningCount`, `lastPlanningIssueId`, `lastDecision` (the evaluator's last reason, for example `planning_created`, `planning_cooldown`, `work_remaining`, `policy_disabled`). |
| `PATCH /api/companies/{companyId}/governance/objectives/{goalId}` | Body `{ expectedRevision, plannerAgentId, metric (1–120), target (> 0), progress (≥ 0), deadline (ISO), holdReason (external_dependency \| awaiting_approval \| budget \| provider \| owner_paused \| null), cooldownMinutes (15–1440), maxPlanningTasks (1–10 per rolling 24 h) }`. Owner only (agents 403). Goal and planner must belong to the company (404 otherwise); a stale `expectedRevision` returns 409; a retiring agent cannot become the planner (409 `governance_planner_retiring`). Revisioned and audited (`governance.objective_configured`). Planning tasks are created only in `policy_autonomy` without an emergency stop (see the [README](../../doc/governance/README.md#objective-planning)). |
| `GET /api/companies/{companyId}/governance/starter-routines` | List starter routine templates with installed state, routine ID and suggested time zone. Available in any mode. |
| `POST /api/companies/{companyId}/governance/starter-routines/{templateKey}` | Body `{ "assigneeAgentId"?: uuid \| null, "goalId"?: uuid \| null }`. Creates a paused native routine with a disabled schedule trigger (201). A second install returns 409 `routine_origin_exists`. Never activates anything. |

Example update body

```json
{
  "expectedRevision": 0,
  "policy": {
    "schemaVersion": 1,
    "mode": "observe",
    "emergencyStop": false
  }
}
```

The implementation accepts `disabled`, `observe`, `approval`, and `policy_autonomy`. A `recovery` object is effective in `policy_autonomy` mode. It accepts `graceSeconds` from 0 to 900, `dailyLimit` from 1 to 50, and optional `minSpacingSeconds` from 0 to 300. A stale revision returns 409. A successful update returns the new revision. See the [operator runbook](../../doc/governance/README.md) for the stop and retry semantics.

## Policy schema

The policy body is the strict zod schema `governancePolicySchema` in `packages/shared/src/governance.ts` (unknown keys are refused). Sections: `schemaVersion` (1), `mode`, `emergencyStop`, optional `recovery`, `routines`, `protectedAgentIds`, `autoApply`, `experiments` (owner catalog: `maxConcurrent`, `allowedModels [{adapterType, model}]`, `allowedSkillKeys`), `hire` (`maxActiveGovernedWorkers`, `maxMonthlyBudgetCents` > 0, `allowedAdapterTypes` ⊆ {claude_local, gemini_local}, `allowedRoles` without `ceo`, `maxHiresPerDay`) and `evolution` (`minSample`, `measurementWindowDays`). A complete example is [`doc/governance/policy-example.json`](../../doc/governance/policy-example.json); `server/src/__tests__/governance-policy-example.test.ts` parses it against the schema. On save the server additionally checks that newly added protected ids are company agents and catalog skill keys are company skills (422).

## Policy dry-run preview

`POST /api/companies/{companyId}/governance/policy/preview` answers "what would saving this policy do now?" without saving it. Authorization is the save's: an active company owner with a Board session or local-trusted Board and access to the company (Board API keys, other members and agents get 403; another company's owner gets 403). A malformed envelope (missing `expectedRevision`, `policy` not an object) is 400. Nothing is written: no revision, no request change, no approval cancel, no queue notification, no `governance.request_denied` row. Repeating the same call on unchanged data returns the same body.

Response (`governancePolicyPreviewSchema`):

| Field | Meaning |
| --- | --- |
| `currentRevision`, `expectedRevision`, `nextRevision` | `nextRevision` is the revision a save would create. |
| `valid` | True when the same `PATCH` would be accepted now. |
| `issues[]` | `{ code, path, message, details? }`. `schema` (one per schema problem, dotted `path`), `stale_revision` (`details.currentRevision`; the save returns 409), `unknown_protected_agents` (`details.unknownAgentIds`) and `unknown_skill_keys` (`details.unknownSkillKeys`), in the order the save checks them; the save refuses the first with the same 422 message. |
| `policy` | The candidate as parsed; null when it fails the schema (all other "after" values are then null or empty). |
| `changes[]` | `{ path, before, after }` per changed field, sorted by dotted path; arrays are compared whole; a missing field is `null`. |
| `mode` | `before`, `after`, `emergencyStopBefore`, `emergencyStopAfter` and `effects[]`: `governance_enabled`, `governance_disabled`, `observe_read_only`, `emergency_stop_engaged`, `emergency_stop_released`, `objectives_notified` (the save wakes objective planners when the mode or the stop changes). |
| `autoApply` | `kindsAdded`, `kindsRemoved`, `effectiveBefore` / `effectiveAfter` (kinds applied without approval: Policy autonomy without the emergency stop), `dailyLimitBefore` / `dailyLimitAfter` (null = default 3). |
| `catalog` | `modelsAdded`, `modelsRemoved`, `skillsAdded`, `skillsRemoved`, `maxConcurrentBefore` / `maxConcurrentAfter` (null = default). |
| `hire` | `disabledReasonBefore` / `disabledReasonAfter` from `governanceHireDisabledReason` (`hire_caps`, `catalog`, null = hiring on). |
| `protectedAgents` | `added[]` / `removed[]` as `{ id, name }` (`name` null when the id is not an agent of the company). |
| `invalidatedRequests[]` | Only when `valid`. Every open request the save closes (and whose native approval card it cancels), selected by the same function the save uses at `nextRevision`: `id`, `action`, `origin`, `targetType`, `targetId`, `approvalId`, `policyRevision`, `reason` (`policy_changed`), `catalogConflict` (it names a model or skill outside the candidate catalog, so a re-proposal would be refused). |
| `experiments[]` | Only when `valid`. `effect`: `start_request_closed` (proposal recorded as stopped), `decision_refiled` (pending keep/rollback re-filed for the new revision and awaiting the owner, Approval or Policy autonomy without the stop), `rollback_auto_apply_eligible` (pending rollback re-filed in Policy autonomy with `experiment_rollback` in the effective `autoApply.kinds`: applied automatically at save time when the candidate is still the agent's latest revision and the daily automatic-apply limit allows, otherwise it awaits the owner; the preview does not claim it will be applied), `decision_paused` (Disabled, Observe or the stop), `evaluation_paused` (running, evaluator dormant under Disabled or the stop), `catalog_only` (no change now; candidate outside the candidate catalog). `catalogConflict` as above. |
| `staleHires[]` | Only when `valid`. Applied `worker_hire` requests whose worker is still pending native approval (or whose withdrawal was started and not finished); the post-commit sweep rejects them natively. Selected by the same function the sweep uses. |

The preview is a snapshot: requests filed between the preview and the save are also closed by the save, and the save still requires the same `expectedRevision`.

## Request kinds index

| `action` | Target | Reversible | Can apply automatically | Section |
| --- | --- | --- | --- | --- |
| `cancel_provider_recovery` | recovery incident | no | no | [Agent policy read](#agent-policy-read) |
| `routine_pause` | routine | yes (routine revision restore) | Policy autonomy with `autoApply`, own routine | [Phase 3 increment A](#proposal-kinds-phase-3-increment-a) |
| `routine_resume` | routine | yes | no | same |
| `routine_set_schedule` | routine | yes | no | same |
| `issue_transfer` | issue | no (transfer back natively) | no | same |
| `agent_soft_retire` | agent | yes (reinstate) | no | [Phase 3 increment B](#proposal-kinds-phase-3-increment-b-soft-retirement) |
| `agent_reinstate` | agent | no | no | same |
| `experiment_start` | agent | yes (`experiment_rollback`) | no | [Controlled experiments](#controlled-experiments) |
| `experiment_rollback` | experiment | – | Policy autonomy with `autoApply`, system decision only | same |
| `experiment_keep` | experiment | – | no | same |
| `agent_set_model` | agent | yes (native config rollback) | no | [Phase 5 increment A](#agent-model-and-skills-changes-phase-5-increment-a) |
| `agent_set_skills` | agent | yes (native config rollback) | no | same |
| `worker_hire` | agent (pre-allocated id) | no (reject the native hire) | no | [Phase 5 increment B](#bounded-worker-creation-phase-5-increment-b) |
| `lesson_promote` | lesson | yes (supersede) | no | [Verified shared lessons](#verified-shared-lessons) |

Common rules for every kind: submit needs `approval` or `policy_autonomy` without an emergency stop and a running agent run in the same company; at most five agent proposals per agent per rolling 24 hours; one open request per company, agent, action and params hash; requests expire after 24 hours; apply needs the same owner who approved the native card (system decisions: any active owner session) and re-checks policy revision, payload, target and native revision. Refusals return 400 (schema), 403 (identity, mode, owner), 404 (target outside the proposer's scope or company) or 409/422 with `details.code`. Submissions and applies are audited (`governance.request_submitted`, `governance.request_applied`, `governance.request_auto_applied`, `governance.request_created`). Refusals are audited too, see [Denied attempts](#denied-attempts).

## Denied attempts

Every governance write route (policy `PATCH`, agent `POST /agent-requests`, owner `POST /requests/{id}/apply`, recovery cancel, objective `PATCH`, retirement reinstate, experiment stop, lesson record/verify/reject/supersede, agent lesson record, starter routine install) appends one `activity_log` row with action `governance.request_denied` when it refuses with 403, 409 or 422. For most refusals the row is written after the refused call rolled back, so it is the only write. Exception: an apply refused because the request is expired, rejected, stale (`stale_revision`) or belongs to an older policy revision also closes the request (`invalidatedAt`, `applyResult.invalidated`) and cancels its native card; that closure commits before the denial row is written.

| Field | Value |
| --- | --- |
| `actorType` / `actorId` | `agent` / agent id (also `agentId`) for agent credentials; `user` / user id (`board` without one) for Board actors |
| `entityType` / `entityId` | The route's target when it has one (`governance_request`, `recovery_incident`, `goal`, `governance_retirement`, `governance_experiment`, `governance_lesson`), otherwise `company` / company id |
| `details` | `attempt` (`policy_update`, `request_submit`, `request_apply`, `recovery_cancel`, `objective_update`, `retirement_reinstate`, `experiment_stop`, `lesson_record`, `lesson_verify`, `lesson_reject`, `lesson_supersede`, `starter_routine_install`), `status`, `reason` (the error message), `code` (`details.code` or null), `actorSource`, `runId` (agents), `policyRevision` (current) |

Not recorded: 400 schema errors and 404s; callers without access to the company (an agent of another company or an authenticated non-member is refused by native company access and never writes into another company's log; a local-trusted Board passes native company access for every company, so its refused attempt is recorded in the targeted company); refusals on native routes such as `POST /approvals/{id}/approve` (native behaviour, unchanged). Auditing is best effort: if the row cannot be written, the original refusal is still returned and a warning is logged.

## Agent policy read

`GET /api/companies/{companyId}/governance/agent-policy` requires an agent run JWT bound to a running agent in the same company. It returns `revision`, `mode`, and `emergencyStop` when governance is enabled. It omits owner identity and recovery incident details. Disabled governance, mismatched runs, and credentials outside this scope return 403.

### Scoped Agent tools

| Operation | Behavior |
| --- | --- |
| `GET /api/companies/{companyId}/governance/agent-recovery` | Read native recovery incidents for visible tasks assigned to this agent. |
| `GET /api/companies/{companyId}/governance/agent-requests` | Read this agent’s recent visible proposals and their status. |
| `POST /api/companies/{companyId}/governance/agent-requests` | Submit one exact proposal, discriminated on `action` (see below). Unknown keys are rejected. Requires Approval or Policy autonomy without an emergency stop. |
| `GET /api/companies/{companyId}/governance/agent-lessons` | Read lessons whose evidence tasks this agent can read (`?state=&agentId=`). Lesson text is untrusted data. |
| `POST /api/companies/{companyId}/governance/agent-lessons` | Record a lesson draft (see [Verified shared lessons](#verified-shared-lessons)). |
| `GET /api/companies/{companyId}/governance/requests` | List recent visible governance requests for a company owner. |
| `POST /api/companies/{companyId}/governance/requests/{requestId}/apply` | Apply an exact, current request following native Board approval by the applying owner. |

Proposals expire after 24 hours. An unchanged action can have one request per incident, source run and policy revision. The company lock serializes the 24-hour proposal cap and the recovery limit. Native Board approval records remain the source of truth for the decision.

### Proposal kinds (Phase 3 increment A)

| `action` | Body (plus `idempotencyKey`) | Who may propose | Apply |
| --- | --- | --- | --- |
| `cancel_provider_recovery` | `incidentId` | Assignee of the affected task | Unchanged from Phase 1. |
| `routine_pause` | `routineId`, `expectedRevisionId` | Only for a routine assigned to the calling agent | Native `routineService.update({ status: "paused", baseRevisionId })`. |
| `routine_resume` | `routineId`, `expectedRevisionId` | Same | Native update to `active`, then each enabled schedule trigger is recomputed from now in the same transaction (safe activation order). Owner needs `tasks:assign`. |
| `routine_set_schedule` | `routineId`, `triggerId`, `cronExpression`, `timezone?`, `expectedRevisionId` | Same | Native `updateTrigger` (keeps the trigger's enabled state). Cron, time zone and the policy schedule floor (default 15 minutes between runs) are checked at submit and again at apply. Owner needs `tasks:assign`. |
| `issue_transfer` | `issueId`, `toAgentId`, `expectedStatusVersion` | A task the calling agent is assigned to or created and can read | Native `issueService.update` under the task row lock, with the expected status version, assignee and an empty execution lock. Adds a comment and an `issue.reassigned` activity, then wakes the new assignee once after commit unless the task is in `backlog` (native reassignment rule). The approving owner must pass the native issue-scoped `tasks:assign` decision for the target agent, as in the native issue PATCH route (403 otherwise). |

`expectedRevisionId` is the routine's `latestRevisionId`. A mismatch at submit returns 409. Drift after approval closes the request at apply (409) and withdraws its native approval card.

`issue_transfer` is refused (409 with `details.code`) for conversation tasks (`governance_transfer_conversation`), a task not in `todo`, `backlog` or `blocked` or a pending review stage (`governance_transfer_state`; `in_progress` only without any run), any execution lock or queued/running run (`governance_transfer_active_run`; governance never cancels runs), Case work or a pending case handoff (`governance_transfer_case`), and a target that is not assignable or is paused, terminated or pending approval (`governance_transfer_target`).

The response carries `action`, `target { type, id }`, `params` (the bound parameters; routine schedules include the resolved time zone), `paramsHash` (sha256 of the canonical JSON of action, target and params; null for requests created before Phase 3), `expectedRevision`, `approvalId` (null when applied automatically), `appliedBy { type: "user" | "system", id }`, `state`, and `preRevisionId` / `postRevisionId` for routine changes. Use `preRevisionId` with the native `POST /api/routines/{id}/revisions/{revisionId}/restore` to undo.

The native approval payload binds the request id, action hash, params hash, target, expected revision, policy revision and expiry. Its title and summary are generated from the bound parameters only. Apply requires the same authenticated owner who approved, re-checks the policy, re-resolves the target as the requesting agent, compares the native revision and re-runs the route-level checks the native services skip. Applying twice returns the same succeeded request.

Dedupe: one open request per company, agent, action and params hash (partial unique index). An expired, rejected or superseded request is closed first, so a fresh proposal is accepted.

### Proposal kinds (Phase 3 increment B): soft retirement

| `action` | Body (plus `idempotencyKey`) | Who may propose | Apply |
| --- | --- | --- | --- |
| `agent_soft_retire` | `targetAgentId`, `expectedLifecycleVersion`, `reason` (1 to 500 characters) | The calling agent itself, or an agent above the target in the native `reportsTo` chain | Inserts an open retirement, pauses each active routine assigned to the target through native `routineService.update({ status: "paused", baseRevisionId })`, and returns the impact plan in `result`: `openIssues { total, hiddenOpenTotal, byStatus: { todo, in_progress, in_review, blocked, backlog: { count, issueIds, truncated } } }` (agent reads get `byStatus` counts only, without `issueIds`) and `routinesPaused [{ routineId, priorRevisionId, pausedRevisionId }]`. Nothing is reassigned, archived or deleted; the agent's status and lifecycle state are not changed. |
| `agent_reinstate` | `targetAgentId`, `retirementId` | Same | Closes the retirement (`reinstated`), then resumes only routines whose `latestRevisionId` still equals the recorded paused revision (resume first, then recompute enabled schedule triggers). `result` lists `routinesRestored` and `routinesSkipped [{ routineId, reason }]`. Owner needs `tasks:assign` when a routine is resumed. The owner can also reinstate directly with `POST …/retirements/{retirementId}/reinstate`. |

The body field is `targetAgentId` because the route merges the calling agent's id into the request as `agentId`. `expectedLifecycleVersion` is the agent's native `lifecycleVersion` (it moves on pause, resume, termination or approval, not on run status). Both kinds are approval-only: they never apply automatically and `autoApply.kinds` rejects them.

`agent_soft_retire` is refused (409 with `details.code`) for terminated or pending-approval agents (`governance_retire_state`), agents in `protectedAgentIds` or built-in agents (`governance_retire_protected`), planners of a governance objective (`governance_retire_planner`), an agent already retiring (`governance_retire_exists`), and the company's last invokable agent that is not retiring (`governance_retire_last_agent`). The same checks run again at apply. A target outside the proposer's scope returns 404.

While governance is not `disabled`, any new assignment to a retiring agent fails at the native assignment check with 409, `details.code: "agent_not_assignable"`, `details.reason: "assignments_closed"`. Work the agent already holds stays updatable and can be checked out and completed. With governance `disabled` the retirement is dormant and native behaviour is unchanged.

### Policy additions

```json
{
  "schemaVersion": 1,
  "mode": "policy_autonomy",
  "emergencyStop": false,
  "routines": { "minScheduleIntervalMinutes": 30 },
  "autoApply": { "kinds": ["routine_pause"], "dailyLimit": 3 },
  "protectedAgentIds": ["<agent uuid>"]
}
```

`protectedAgentIds` (at most 50, unique) lists agents governed soft retirement must refuse. Each newly added id (not in the previous revision) must be an agent of the company (422 otherwise); ids carried over from the previous revision are not re-checked, so an agent deleted later never blocks a save such as `mode: "disabled"` or `emergencyStop`.

`routines.minScheduleIntervalMinutes` (5 to 1440, default 15) is the smallest allowed gap between two runs of a governed schedule. `autoApply` is accepted only in `policy_autonomy` (400 otherwise) and lists only `routine_pause` and `experiment_rollback`. Both kinds share one `dailyLimit` counter (all requests applied automatically in the company in the last 24 hours). `experiment_rollback` auto-applies only for a system decision filed by the experiment evaluator or an owner stop, and only while the candidate is still the agent's latest revision (see [Controlled experiments](#controlled-experiments)). An allowlisted pause of a routine assigned to the requesting agent applies at submit, without a native approval, when there is no emergency stop, the owner who authorized the policy revision is still an active owner, and fewer than `dailyLimit` (default 3) requests were applied automatically in the last 24 hours. Otherwise the request goes to native approval. The audit records `governance.request_auto_applied` with actor type `system`, the accountable owner and the policy revision. Governance never writes a decision into a native approval.

Every policy save closes all open requests and cancels their pending native approval cards through the native approval cancel, which is never an approval. Reading requests also closes expired ones the same way.

## Performance registry

`GET /api/companies/{companyId}/governance/performance` is a deterministic read over native records only (`heartbeat_runs`, `agent_config_revisions`, `issues`, `cost_events`, `activity_log`, `issue_comments`, `issue_execution_decisions`, `issue_approvals`, `approvals`). It adds no table and makes no LLM call. The response repeats every rule below in `provenance.rules`.

- **Window.** Runs whose `coalesce(startedAt, createdAt)` is in `[now - windowDays, now)`. The newest 5000 runs are read; `provenance.truncated` says when more exist.
- **Privacy.** Runs on an issue the caller cannot read (native `issueReadSqlCondition`) are left out entirely, and issue metrics only use readable issues.
- **Cohort key.** `agentId | configRevisionId | configuredModel | taskClass`.
  - `configRevisionId`: from the run's `contextSnapshot.paperclipRunAttribution` stamp when it was written for that run (`attribution: "recorded"`); otherwise the latest `agent_config_revisions` row created at or before the run start, ties broken by the highest id (`"inferred"`). Null means the run predates the agent's first recorded revision. A cohort is `recorded` only if every run in it was stamped.
  - `configuredModel`: stamped model (`modelSource: "recorded"`), else the model in the revision's `adapterConfig`/`runtimeConfig` snapshot (`revision_snapshot`), else null. The agent's current configuration is never used. A model a run reported (`usageJson.model`) never splits a cohort: when a cohort has no configured model, the model its runs reported most often (ties alphabetical, not `unknown`) is shown with `modelSource: "run_reported"`.
  - `taskClass` from the run's issue `originKind`:

| `originKind` | `taskClass` |
| --- | --- |
| `manual` or none | `manual` |
| `routine_execution` | `routine` |
| `governance_planning` | `governance_planning` |
| `chat_channel`, `onboarding_chat`, `responsibility_bar`, `responsibility_status_update`, `responsibility_dashboard`, `automation_conversation` | `chat` |
| `onboarding_first_task` | `onboarding` |
| `stale_active_run_evaluation`, `harness_liveness_escalation`, `issue_productivity_review`, `stranded_issue_recovery`, `task_watchdog`, `task_watchdog_product_bug` | `system_recovery` |
| `plugin:*` | `plugin` |
| anything else | `other` |
| company-scoped run (no task) | `no_task` |

- **Run outcomes.** Failed, timed-out and interrupted runs go through the native `agentRunFailureCause`: `provider_limit` and `provider_error` are `providerFailures` (availability); `agent_error` and `unknown` are `taskFailures`; `missing_access`, `platform_error`, `waiting_for_person`, `task_changed` and cancelled runs are `otherFailures`. `rates.success` = succeeded / (succeeded + task failures), so provider outages do not count against the model; `rates.providerFailureShare` = provider failures / terminal runs. `retryRuns` counts runs with `retryOfRunId`: automatic retries and user-requested retries alike, because native user retries also set `retryOfRunId`; `rates.retry` = retry runs / runs. `manualRetryRequests` counts `issue.retry_requested` activity naming a cohort run, so a user retry can appear in both.
- **Run scope.** The native run read rule applies: company-scoped runs, and task-scoped runs whose task still exists and is readable. A task-scoped run whose private task was deleted (`issue_id` set null, `scope_kind` stays `issue`) or whose context task never resolved is left out entirely, never counted as `no_task`.
- **Issue outcomes.** Each readable issue a cohort's runs touched counts for that cohort (an issue touched by several cohorts counts in each; the experiment evaluator merges cohorts by issue and counts it once). `completed`: status `done` with `completedAt` in the window. `verified`: completed AND evidence recorded at or after the issue's last reopen from `done` (any time, not only the window): the latest `issue_execution_decisions` row of a stage is `approved`, by a board user or by an agent other than the cohort's agent (a later `changes_requested` on the same stage cancels it); OR a board user moved it to `done`; OR a native `request_board_approval` linked through `issue_approvals` was approved by a board user (`hire_agent`, `budget_override_required` and `approve_ceo_strategy` do not count). The cohort's own agent approving its work never verifies it. `reworked`: in the window an `issue.updated` activity moved the status from `done` to another status, or recorded `reopened: true` with `reopenedFrom: "done"`; `rates.rework` = reworked / (completed or reworked). `humanIntervened`: in the window a board user changed status or assignee (activity `actorType: "user"`) or wrote a direct human comment (native `directHumanCommentCondition`: no agent, derived agent or run author, `authorType` user, not channel or provider relayed; deleted comments excluded); `rates.humanIntervention` = intervened / touched.
- **Tokens and cost.** From `cost_events` joined by `heartbeatRunId`. `knownCostCents` sums `reported` and `estimated` events except `subscription_included`; it is null when no such event exists, never zero. Subscription-included usage contributes tokens and `subscriptionEventCount`, but its monetary cost is unknown. `completeness` is `unknown` (no priced event), `partial` (any unpriced, unknown-billing or subscription event, or a terminal run without cost events) or `complete`. `costPerVerifiedOutcomeCents` is null when cost is unknown or nothing was verified. When `completeness` is not `complete`, `knownCostCents` and `costPerVerifiedOutcomeCents` are lower bounds (the UI prefixes both with "at least"). No money is derived from tokens.
- **Uncertainty.** Every rate is `{ numerator, denominator, value, lower, upper }` with a Wilson 95% interval; all three are null when the denominator is zero. Cohorts with fewer runs than `minSample` are `sample: "insufficient_sample"`. Every unknown metric is null and listed in `missing` with a reason (for example `no_priced_cost_events`, `subscription_usage_monetary_cost_unknown`, `model_unknown`, `no_revision_recorded_before_run`, `no_completed_issues`).

**Run attribution stamp.** At native session preparation each run records `contextSnapshot.paperclipRunAttribution = { v: 1, runId, agentConfigRevisionId, configuredModel, instructionsContentHash }` (the revision, effective configured model and managed instructions hash already loaded there). It is written only while the company's latest governance policy mode is not `disabled` (one indexed read of the latest policy revision per run decides); a Disabled company keeps the native `contextSnapshot` and adapter context unchanged, and its runs are attributed by time (`inferred`). It is observability only (no native decision reads it) and never fails a run. A retry that copies its parent's context is not attributed by the parent's stamp, because the stamp's `runId` must match.

## Controlled experiments

A governed experiment changes one existing agent's `model` or `desiredSkills` for a limited time, compares the period before with the period after, and then restores the baseline or keeps the candidate. Server code decides; no LLM is called. Native behaviour is unchanged while governance is `disabled`.

### Policy catalog

```json
{
  "experiments": {
    "maxConcurrent": 1,
    "allowedModels": [{ "adapterType": "claude_local", "model": "claude-sonnet-4-6" }],
    "allowedSkillKeys": ["company/<companyId>/code-review"]
  }
}
```

Without `experiments` every `experiment_start` is refused (`governance_experiment_no_catalog`). `maxConcurrent` (1 to 3, default 1) limits experiments per company that are running or evaluating, or whose candidate is still live (stopped or insufficient evidence before the rollback is applied). Entries must be unique. Each newly added skill key must be a company skill (422): use the full `company_skills.key` from the skills library (for example `company/<companyId>/<slug>` for a skill created in the company, `<owner>/<repo>/<slug>` for an imported one), not the bare slug. `experiment_rollback` may be listed in `autoApply.kinds` (`policy_autonomy` only).

### Proposal kinds (Phase 4 increment B)

| `action` | Body (plus `idempotencyKey`) | Who may propose | Apply |
| --- | --- | --- | --- |
| `experiment_start` | `targetAgentId`, `expectedBaselineRevisionId` (latest `agent_config_revisions` id or null), `hypothesis`, `candidate { model?, desiredSkills? }` (strict, at least one; `desiredSkills` is the complete skill key list, at most 50), `primaryMetric` (`success_rate`, `verified_rate`, `rework_rate`, `human_intervention_rate`), `guardrails?` (`maxReworkIncrease`, `maxHumanInterventionIncrease`, `maxProviderFailureIncrease`, each 0 to 1, default 0.1), `minSample` 5–1000, `maxDurationHours` 1–720, `maxCostCents` 1–10 000 000, `rollbackPlan`, `acknowledgeSessionReset?` | The target agent itself or a manager above it in the `reportsTo` chain | Approval-only. Owner needs `agent_config:update`. Native configuration update in the governance transaction with source `governance:experiment:<id>:start`; records `baselineValues` of the changed keys, `startedAt` and `endsAt`; schedules the agent lifecycle after commit. |
| `experiment_rollback` | `experimentId` | Same | Restores only the changed keys (source `governance:experiment:<id>:rollback`, `rolledBackFromRevisionId` = candidate revision). If the latest revision is not the candidate or the live values differ, nothing is written: the experiment becomes `stopped` with `haltReason: "agent_config_changed"` and `result.reviewRequired: true`. Applies automatically only when listed in `autoApply.kinds`, within the daily cap. |
| `experiment_keep` | `experimentId` | Same | Approval-only, accepted only when the latest evaluation recommends keep. Marks the experiment `kept`; no configuration write. |

Supported adapters: `claude_local`, `codex_local`, `gemini_local` and `paperclip_runner` with an ACPX provider profile (`governance_experiment_adapter_unsupported` otherwise). Agents whose AI connection is in router mode are refused (`governance_experiment_router`); a fixed connection must stay compatible with the candidate model (`governance_experiment_connection`). A `paperclip_runner` model change requires `acknowledgeSessionReset: true` (`governance_experiment_session_reset`), because the native save deletes the agent's task sessions.

Other refusals (409 or 422 with `details.code`): model or skill outside the catalog (`governance_experiment_catalog`), unknown skill (`governance_experiment_skill_missing`), no effective change (`governance_experiment_no_change`), agent terminated, pending approval, in setup or retiring (`governance_experiment_agent_state`), an earlier candidate still live on the agent (`governance_experiment_agent_busy`), company limit (`governance_experiment_limit`), repeat of a rejected or failed candidate (`governance_experiment_repeat`: the same candidate after an experiment that ran and ended without being kept, while no native revision was recorded after its baseline revision and the agent's current values for the candidate's keys still equal its baseline values; or after the owner rejected its start approval or stopped it while proposed, while the agent's latest revision is still its baseline; governance experiment revisions of other experiments are not new evidence), keep without a keep recommendation (`governance_experiment_keep_refused`), closed experiment (`governance_experiment_closed`). A baseline revision that moved returns 409 at submit and closes the request at apply.

Repeat rule: the same agent and candidate hash are refused after a `rolled_back`, `insufficient_evidence` or `stopped` experiment that applied a candidate, while the agent's latest revision is still that experiment's baseline or its governance rollback. Any other native revision allows a new proposal.

### System requests

At the deadline the evaluator files the decision as a `governance_requests` row with `origin: "system"`, `requesterRunId: null` and `approvalId: null`, unless an agent proposal for the same decision can still be applied (awaiting or holding native approval; that one is reused). Its `state` is `awaiting_owner` until it expires after 24 hours. While it is open, an agent's proposal of the same action and parameters is refused with 409 and the open `requestId`; an agent can never close it. The evaluator's idempotency key is only replayed for the same open or applied system decision: a key already held by any other row (for example an agent request under a pre-claimed key) gets a fresh random key instead. System requests never count toward the subject agent's daily proposal limit. When the subject agent no longer exists (purged natively), the evaluator and the owner stop halt the experiment (`stopped`, `haltReason: "agent_missing"`, audit `governance.experiment_rollback_halted` with `reviewRequired: true`) instead of filing a request. The durable deadline owner re-checks at expiry, closes the expired row (also rejected or cancelled agent proposals, and rows of an older policy revision) and files a new one; an expired row is never reused. Every policy save closes open requests and wakes the experiments queue, so a decision closed by a save is re-filed at once (and applied when the save pre-authorized `experiment_rollback`). In Observe the evaluator records the evaluation but files no decision request. An active owner applies a system request with `POST /api/companies/{companyId}/governance/requests/{requestId}/apply` in Approval or Policy autonomy only (403 in Observe); under the emergency stop only `experiment_rollback` can be applied. Governance never writes a native approval as the system and never acts as a Board user.

### Evaluation

The experiment's `evaluation` is deterministic and repeats its rules in `provenance.rules`.

- **Windows.** Baseline `[startedAt − maxDurationHours, startedAt)`, candidate `[startedAt, min(evaluation time, endsAt))`, same agent, through the [performance registry](#performance-registry) with the accountable owner as reader (issue privacy through `issueReadSqlCondition`). The reader is the owner who started the experiment, else the owner who authorized the current policy, each verified as an active company owner at evaluation time and passed as a read-only privacy principal (no session, no instance-admin bypass). Without one, no issue data is read and the result is not conclusive (`no_accountable_reader`). The audit `governance.experiment_evaluated` records `issueReader`.
- **Cohorts.** Candidate runs count only when attributed to the candidate revision. Only task classes present in both windows are compared (`comparableTaskClasses`). Run rates are merged from summed numerators and denominators; issue rates (verified, rework, human intervention) count each issue once per window over the union of the included cohorts' issues. Every rate carries a Wilson 95% interval.
- **Decision.** Fewer runs than `minSample` in either window: `insufficient_evidence`. A guardrail breach: `guardrail_breach` (success breaches when the candidate upper bound is below the baseline lower bound; rework, human intervention and provider-failure share breach when the candidate exceeds the baseline by more than the threshold, default 0.1; `cost` breaches when the known candidate cost reached `maxCostCents`). The primary metric is compared per comparable task class (`primary.byTaskClass`): it improved when at least one class has non-overlapping intervals in the better direction and no class with data in both windows is worse by point estimate, so a task-mix shift alone never counts as an improvement. Improved, no breach and no confounder: `keep`. Otherwise `inconclusive`. Only `keep` recommends keeping; everything else recommends rollback.
- **Confounders.** `task_mix_differs` (total variation distance >= 0.25), `candidate_config_changed`, `baseline_mixed_revisions`, `no_comparable_task_classes`, `registry_truncated`. Any confounder sets `notConclusive: true`.
- **Cost.** Known cost is the sum of priced, non-subscription `cost_events` of the agent since `startedAt`, checked every 15 minutes. Reaching `maxCostCents` evaluates early (`trigger: "cost_limit"`) and is a stop criterion: the `cost` guardrail is breached, so the evaluator recommends rollback (applied automatically when `experiment_rollback` is pre-authorized). Unknown cost is null, never zero, and never proves the ceiling. No money is derived from tokens.

States: `proposed` → `running` → `evaluating` (decision pending) or `insufficient_evidence` → `kept` or `rolled_back`; `stopped` from any open state. With governance `disabled` or the emergency stop the evaluator is dormant.

## Agent model and skills changes (Phase 5 increment A)

Two approval-only proposal kinds, submitted through `POST /companies/:companyId/governance/agent-requests` by an agent run in Approval or Policy autonomy. Neither can be listed in `autoApply.kinds`. Both use the experiments catalog (`policy.experiments.allowedModels`, `allowedSkillKeys`); without it they are refused (403, `governance_agent_change_no_catalog`).

| Kind | Body (strict) | Who may propose | Apply |
| --- | --- | --- | --- |
| `agent_set_model` | `targetAgentId`, `harness` (the agent's runtime-settings harness), `model`, `expectedModel` (string or null), `expectedConfigurationRevision` (64 hex, `configurationRevision` of `GET /agents/:id/configuration`), `reason` (≤ 500), `acknowledgeSessionReset?` | The target agent or the agent it reports to directly | Owner with `agent_config:update`. Native configuration update in the governance transaction with the bound revision and `recordRevision` source `governance:request:<id>` (createdByUserId = owner). Only `adapterConfig.model` changes. |
| `agent_set_skills` | `targetAgentId`, `desiredSkills` (complete set of exact company skill keys, unique, ≤ 50), `expectedConfigurationRevision`, `reason` | Same | Same write path for `adapterConfig.paperclipSkillSync.desiredSkills`; governance runs no adapter skill sync (the native sync needs the resolved runtime config, which governance does not resolve). `result.adapterSync` is always `{ status: "deferred", nativeSyncAvailable, detail }`: runtime skills are prepared at the agent's next run, and the native skills page syncs now. |

The server binds `adapterType` (and for skills the sorted set and `previousSkills`) into the approval. The applied request's `preRevisionId` and `postRevisionId` are native `agent_config_revisions` ids; `POST /agents/:id/config-revisions/:preRevisionId/rollback` undoes the change. Native rollback restores the revision's whole snapshot (name, role, `reportsTo`, adapter and runtime config, `budgetMonthlyCents` and its budget policy, metadata), and some native writes such as budget changes record no revision. So both kinds are refused (409 `governance_agent_change_not_reversible`, `details.driftedFields`) unless the latest revision's `afterConfig` equals the snapshot the native update would record for the live agent in every field, checked at proposal and again at apply. Both are sanitized, so they are also refused (`details.lossyFields`) unless the patch native rollback would write from that revision equals the raw live configuration: a revision that stores part of a value redacted (for example a credential-shaped substring in a prompt or command) would otherwise write the redacted text over the real value. Save the agent natively once to record a matching revision. Before rolling back, check that no newer revision exists and that nothing changed after the apply, because rollback reverts those too.

Refusal codes: `governance_model_harness` (409, different harness), `governance_agent_change_catalog`, `governance_model_not_offered`, `governance_model_list_unavailable`, `governance_model_adapter_unsupported`, `governance_model_connection_binding`, `governance_model_session_reset`, `governance_skills_missing`, `governance_skills_restricted`, `governance_skills_reserved`, `governance_skills_version_pins`, `governance_skills_adapter_unsupported`, `governance_agent_change_no_change` (422); `governance_agent_change_state`, `governance_agent_change_protected`, `governance_agent_change_lifecycle`, `governance_agent_change_experiment`, `governance_agent_change_not_reversible`, `governance_stale_revision` (409). An unrelated proposer gets 404. `experiment_start` returns 409 `governance_experiment_agent_change_pending` while a change request on the same agent is open.

## Bounded worker creation (Phase 5 increment B)

`worker_hire` is an approval-only proposal kind submitted through `POST /companies/:companyId/governance/agent-requests`. It cannot be listed in `autoApply.kinds`.

Body (strict): `name` (≤ 100), `role`, `title?`, `capabilities?`, `adapterType`, `model`, `desiredSkills` (exact company skill keys, unique, ≤ 50), `reportsTo` (the caller or an agent above it in its reportsTo chain), `budgetMonthlyCents` (positive integer), `reason` (≤ 500), `idempotencyKey`. The server allocates the worker's id (`params.newAgentId`, also the request target) and binds it into the approval.

Policy (`policy.hire`, all required except `maxHiresPerDay`): `maxActiveGovernedWorkers` (0–50; 0 refuses), `maxMonthlyBudgetCents` (positive, ≤ 10 000 000), `allowedAdapterTypes` (subset of `claude_local`, `gemini_local`), `allowedRoles` (any agent role except `ceo`), `maxHiresPerDay` (1–10, default 1). Model and skills must be in `policy.experiments` (`allowedModels` for the adapter type, `allowedSkillKeys`); the model must also be in the native adapter model list.

Apply (owner with native `agents:create`): creates the agent through the native lifecycle hire with `status: pending_approval` regardless of `requireBoardApprovalForNewAgents`, `permissions.canCreateAgents: false`, `runtimeConfig.heartbeat.enabled: false`, `adapterConfig` = model + desired skills, and metadata `{ governanceRequestId, policyRevision }`; then a native `hire_agent` approval with the native payload shape plus `governanceRequestId` and no requesting agent or user. `result`: `agentId`, `approvalId`, `status`, `budgetMonthlyCents`, `canCreateAgents: false`, `heartbeatEnabled: false`, and the bound values. Approving that native card (Board only) activates the worker and sets the agent budget hard stop. Apply also writes the native `approval.created` activity for the card. After any later policy save, a governed hire still pending native approval is rejected through the native lifecycle, together with every open `hire_agent` card whose `payload.governanceRequestId` names the request (an edited card without `agentId` included) (`result.withdrawn` with `decidedBy` and `approvalIds`, activity `governance.hire_withdrawn` with `policyAuthorizedBy`, `triggeredBy` and `approvalIds`), credited to the owner who authorized the current policy revision while still active, else to the owner who triggered it. `result.withdrawing` is committed before the native rejection and replaced by `result.withdrawn` in the same transaction as the audit row, so `GET …/governance/requests` resumes a half-finished withdrawal and records it once. The post-save sweep never fails the save or the list (failures are logged and retried on the next list read). The coverage view's worker-creation bypasses list governed workers whose row no longer matches the bound parameters (effective role-aware hiring authority, role, heartbeat, budget, adapter type, model, desired skills, manager) and `unboundWorker` agents that carry a worker_hire's `governanceRequestId` but are not its worker. The native model list is read before the transaction, never under the company lock. Replaying a proposal with the same `idempotencyKey` and the same skills in another order returns the original request.

Native edits are not blocked: a Board user can request a revision of the native hire card and resubmit an edited payload, and activation applies it. The capabilities coverage (`worker_creation.bypasses`) then lists every governed worker whose native row no longer matches its bound parameters (`canCreateAgents`, heartbeat, `budgetMonthlyCents`, `adapterType`, model, `reportsTo`). Hiring is enabled only when `policy.hire` allows at least one worker, adapter type and role and `policy.experiments` exists (`governanceHireDisabledReason`, shared by the server, coverage and UI).

Refusal codes: `governance_hire_disabled`, `governance_agent_change_no_catalog` (403); `governance_hire_budget`, `governance_hire_catalog` (`details.field`), `governance_hire_adapter_unavailable`, `governance_model_list_unavailable`, `governance_model_not_offered`, `governance_skills_missing`, `governance_skills_restricted`, `governance_skills_reserved` (422); `governance_hire_worker_cap`, `governance_hire_daily_limit`, `governance_hire_manager_state`, `governance_hire_bounds` (409). A manager outside the chain or another company gets 404; a zero budget or an unknown key is 400.

## Organizational history and recommendations (Phase 5 increment C)

### History

`GET …/governance/history` returns `{ generatedAt, range, limit, filters, entries[], nextCursor, rules }`, newest first by (time, id). Each entry is `{ type: "request", at, request }` or `{ type: "activity", at, activity }`.

- `request`: governance requests applied or invalidated in the period, dated `appliedAt`, else `least(invalidatedAt, expiresAt)`. Fields: `id`, `action`, `origin`, `outcome` (`applied`, `invalidated`), `state` (`applied` or the invalidation reason: `expired`, `rejected`, `policy_changed`, `stale_revision`, `approval_cancelled`, `superseded`), `createdAt`, `proposedByAgentId`, `appliedBy`, `target`, `policyRevision`, `approvalId`, `preRevisionId`, `postRevisionId`, `params` (sanitized), `result` (selected scalar apply-result fields; impact-plan task lists reduced to counts), `relatedActivity[]` (activity naming the request), `measurement`, `redacted`.
- `activity`: `activity_log` rows of the company in the period whose action starts with `governance.` or `approval.`, or is `agent.updated`, `agent.config_rolled_back`, `agent.skills_synced` or `agent.hire_created`: `id`, `action`, `actorType`, `actorId`, `entityType`, `entityId`, `governanceRequestId`, `details` (sanitized), `redacted`.
- Privacy: an entry referencing a task the caller cannot read, or one that no longer exists, has `redacted: true` and null `params`, `result`, `details` and task id. Task references are the issue entity, every top-level detail key `issueId`/`issueIds` or ending in `IssueId`/`IssueIds` (for example `linkedIssueIds` on native `approval.*` rows, so an approval unlinked from a task later stays redacted), the named request's task, and the current `issue_approvals` links of approval rows.
- Reading history never closes stale requests or withdraws approval cards. The owner check runs first (403 for agents, non-owners, other companies and Disabled governance, whatever the query); then 400 for a period over 31 days, an inverted period, a bad cursor or limit, an unknown query key or an invalid filter.

#### Audit-log filters (spec section 14)

All optional, combined with AND, applied in the database before cursor pagination (the cursor works with the same filters). `filters` in the response echoes the filters applied.

| Filter | Matches |
| --- | --- |
| `actorType` (`user`, `agent`, `system`, `plugin`), `actorId` (≤ 200) | Activity: the recorded actor. Requests: the proposer (origin `agent`: type `agent`, id the agent; origin `system`: type `system`, no id) or the applier (`appliedBy` type `user`/`system`, id `appliedBy.id`); one party must match both given values. `plugin` selects activity rows a plugin recorded (for example `approval.created` for a plugin-managed hire); no request has a plugin proposer or applier, so it never returns request entries. |
| `action` (≤ 100, `[a-z0-9_.]`) | The exact request kind (`agent_set_model`) or activity action (`governance.request_denied`). |
| `entityType` (≤ 64, `[a-z0-9_]`), `entityId` (≤ 200) | Requests: `target.type` and the target id (or recovery incident id). Activity: `entityType`, `entityId`. |
| `agentId` (uuid) | Requests of that agent (`agentId` column, proposer or experiment agent) or targeting it; activity recorded for it (`agent_id`), by it as actor, or about it as entity. |
| `outcome` (`applied`, `invalidated`, `denied`) | `applied`/`invalidated` keep request entries with that outcome only; `denied` keeps `governance.request_denied` activity rows only (refused governance writes, with actor, attempt, status, reason and code). |
| `q` (1–100 characters, trimmed) | Case-insensitive substring of the request kind or activity action, the request state, and `params.reason`/`params.summary` or `details.summary`/`details.reason`/`details.attempt` as the entry displays them: text past the 300-character display cut is not matched. A bound parameter in `ILIKE … ESCAPE '\'` with `%`, `_` and `\` escaped, so they are literal characters; each candidate row is then re-checked against its displayed (sanitized, cut) text with JavaScript lower-casing, so non-ASCII case folding follows the stricter of the two. |

Filters never reveal withheld data: on a redacted entry `q` matches only the kind/action and state, `entityId` never matches a withheld task id, and text removed by the native sanitizer (credential-shaped values) never matches. Rows that match only on withheld text are skipped before the page is cut: the server keeps scanning (in growing batches, up to 500 rows per round) until it has `limit` visible entries plus one, or the period is exhausted. A page is therefore full unless it is the last one, and `nextCursor` names the last visible entry and is null exactly when no further visible entry matches, so neither the page size nor the cursor reveals whether withheld text matched.

### Before/after measurement

`request.measurement` is set for applied `agent_set_model`, `agent_set_skills`, `routine_set_schedule`, `routine_pause`, `routine_resume`, `agent_soft_retire` and `worker_hire`:

| Field | Meaning |
| --- | --- |
| `status` | `measured`, `confounded`, `insufficient_sample`, `no_baseline` (hire), `pending` (after window not open), `not_activated` (native hire not approved), `not_measurable` (routine gone or unassigned). `statusReason` explains it. |
| `changeAt`, `changeSource` | The native change point: `config_revision` (post-change agent config revision), `routine_revision` (post-change routine revision), `applied_at`, `hire_approval` (native hire approval decision), `none`. |
| `windowDays`, `exclusionHours`, `minSample` | Each window's length (default 7 days, `policy.evolution.measurementWindowDays`; shortened equally on both sides while the after window is still open), 12 hours excluded on each side of the change, and the minimum runs per side (`policy.evolution.minSample`, default 10). |
| `before`, `after` | Window metrics from the performance registry for the subject agent (`subjectAgentId`; for routines the assignee recorded in the post-change routine revision, else the current assignee): `runs`, `rates` (success, verified, rework, human intervention, provider failure share, each with Wilson 95% interval), `knownCostCents` (null = unknown), `costCompleteness`, `observedModels` (billed `cost_events.model` → runs), `sample`, `truncated`. |
| `modelConfirmed`, `modelShare` | `agent_set_model` only: whether the new model appears in the after window's billed models, and its share (0–1) of the after window's billed (run, model) pairs, so mixed usage is visible; both null when nothing was billed with a model. |
| `delta` | after − before for `successRate`, `providerFailureShare`, `verifiedRate`, `costPerRunCents`; null when withheld. `deltaWithheld` lists why: `insufficient_sample`, `no_baseline`, `cost_incomplete` (either side's cost not complete; a window holding queued or running runs is `partial`), `<rate>_no_data`, `<rate>_insufficient_sample` (that rate's own denominator, such as finished runs for the success rate or completed tasks for the verified rate, is below `minSample` on either side). When the status is `confounded` the deltas are still reported but are not attributable to the change alone, and `deltaWithheld` contains `confounded`. |
| `confounders` | `{ kind, id, at, runs? }`: other native config revisions of the subject, other revisions of the same routine, other applied governance requests on the subject, the routine or a routine assigned to the subject, task transfers onto (`params.toAgentId`) or off (`applyResult.fromAgentId`) the subject, dated anywhere from the start of the before window to the end of the after window (the 12-hour gaps around the change included; for a hire, from activation to the end of the after window); `registry_truncated`; and, for model/skills changes, `revision_mismatch` (id = post-change revision, `runs` = after-window runs the Phase 4A registry attributes to another revision plus before-window runs attributed to the post-change revision; attribution from the governance run stamp, else inferred by time). Any confounder makes the status `confounded`. |

Policy (optional): `"evolution": { "minSample": 5–1000, "measurementWindowDays": 1–30 }`. Read-only settings; saving them is audited in `governance.policy_revised`.

### Recommendations

`GET …/governance/recommendations` returns `{ generatedAt, window (30 days), minSample, recommendations[], thresholds, unsupported[], truncated }`. Each recommendation has a deterministic `id`, `kind`, `title`, `detail`, `agentIds`, `routineId`, `via { type: governance_request | native_board_control | proposal_only, action, path }`, `sampleSize`, `evidence` and `rule`. At most 20 per kind, strongest evidence first.

| Kind | Rule | Path |
| --- | --- | --- |
| `consolidation_candidate` | Two eligible agents with the same role, resolved skill overlap (Jaccard) ≥ 0.5, both below `minSample` runs. | Proposal only (merging is unsupported). |
| `specialization_candidate` | Agent and task class with ≥ `minSample` runs, ≥ 3 task failures and success Wilson upper bound < 0.5 (provider failures excluded). | `agent_set_skills` (or `issue_transfer`). |
| `unused_worker` | Eligible, not protected, created before the window, no runs, open assignments (including tasks the caller cannot read, checked as a yes/no without revealing them), active routines or active direct reports. | `agent_soft_retire`. |
| `routine_frequency` | Active routine with an enabled schedule trigger, ≥ `minSample` runs, ≥ 50% skipped or coalesced. | `routine_set_schedule`. |
| `resource_allocation` | Positive monthly budget with spend ≥ 80%, or paused by budget. | Native Board-only `PATCH /api/agents/{agentId}/budgets`. |

Eligible agents are not terminated, not pending approval and not in an open soft retirement. `unsupported` lists: `budget_raise`, `permission_or_grant_change`, `agent_termination_or_deletion`, `adapter_harness_environment_connection_change`, `router_pool_change`, `agent_merge`, `auto_apply_structural_change`, `instructions_persona_secrets_policy`.

## Verified shared lessons

Agents (or the company owner) draft lessons; governance redacts, checks, scores, gates and renders them. No LLM is called, and lesson text is never injected into prompts by governance: it reaches agents only as a native company skill after an approved promotion. Everything is refused while governance is `disabled`.

### Routes

| Route | Who | Behavior |
| --- | --- | --- |
| `POST …/governance/agent-lessons` | Agent run JWT | Record a lesson. 201 with the lesson. Any enabled mode; 409 under the emergency stop. |
| `GET …/governance/agent-lessons?state=&agentId=` | Agent run JWT | Lessons the agent can read. |
| `POST …/governance/lessons` | Owner session | Record a lesson as the owner. |
| `GET …/governance/lessons?state=&agentId=` | Owner session | Lessons the owner can read, plus promoted lessons whose evidence is now deleted or unreadable, listed with `evidence: []` and `evidenceHidden: true` so they can be superseded. |
| `POST …/governance/lessons/{lessonId}/verify` | Owner session | Re-run verification with the proposer's current access (candidate or verified only). Records the outcome; a failure returns 422 `governance_lesson_unverified` with `reasons`. |
| `POST …/governance/lessons/{lessonId}/reject` | Owner session | `{ reason }`. Candidate or verified only. |
| `POST …/governance/lessons/{lessonId}/supersede` | Owner session | Lesson body plus `correctionNote`: records a replacement (verified like any lesson), marks the old one `superseded` with `supersededByLessonId`, and, when the old one was promoted, publishes a new skill version without it in the same transaction. Returns `{ superseded, replacement, skill }`. Under the emergency stop only a promoted lesson can be superseded (withdrawal); other lessons are 409. Allowed in Observe as an owner-direct correction (nothing can be promoted in Observe, so it can only remove content from the skill). Withdrawing a promoted lesson is not limited by the 20-per-day intake limit. Promoted hypotheses and interpretations whose last verified or promoted observed-fact backing is the withdrawn lesson leave the skill in the same version (state `superseded`, no replacement, audit `governance.lesson_withdrawn` with `reason: "backing_withdrawn"`). Refused while disabled (use the native "restore previous skill version" then). The same `idempotencyKey` replays only the same correction (same lesson, owner, content and note); otherwise 409. |

`agentId` keeps lessons scoped to that agent or not scoped to any agent. A lesson is hidden when the reader cannot read every task its evidence belongs to (owner exception above for promoted lessons). Every lesson response carries `evidenceHidden` (false except in that case).

### Lesson body

Strict (unknown keys 400; confidence, state and authorship are server-side): `title` (≤ 200, one line), `statement` (≤ 4000), `kind` (`observed_fact`, `hypothesis`, `interpretation`), `applicability { text ≤ 1000, agentId?, taskClass? }` (`taskClass` uses the performance registry classes; `agentId` must be an agent of the company), `evidence` (1–20 of `{ type: issue | run | artifact | document, id }`, each `{type, id}` at most once: a repeat is 400), `backingLessonIds?` (≤ 5 lessons of the company), `idempotencyKey`. The same key with the same content returns the existing lesson; other content is 409. At most 20 lessons per author per 24 hours.

Text is redacted with the native `redactSensitiveText` (API keys, bearer tokens, `KEY=value` secrets, JSON secret fields) plus PEM private-key blocks, URL credentials (`scheme://user:password@`), secret-named assignments (for example `AWS_SECRET_ACCESS_KEY=…`) and standalone 40-character base64 keys with mixed case (AWS secret key shape; hex hashes are kept) before it is stored or audited. Line endings (`\r\n`, bare `\r`, U+2028, U+2029) are normalized to `\n`, so text cannot escape the quoted block. Redaction is best effort; the owner sees the exact text in the promotion approval.

### Verification (deterministic)

1. Every reference resolves in the same company to a task the proposer can read (native `decideReads`): an issue; a run with `issueId` or `contextSnapshot.issueId` (runs without a task are refused); a document attached to a task (`issue_documents`); a work product (`issue_work_products`). Otherwise the intake is refused with 422 `governance_lesson_evidence_unresolved` and the failing `positions`, without saying whether the record exists elsewhere.
2. The references span at least 2 distinct tasks (`too_few_issues`).
3. At least one independent signal (`no_independent_signal`): an item not authored by the proposer (an issue neither created by nor assigned to it, another agent's run, a document by someone else, a work product of another agent's run), a direct board-user comment on an evidence task (`directHumanCommentCondition`, not deleted), or a verified outcome (the latest execution decision of a stage is `approved` by someone other than the proposer).

A lesson that passes is `verified`; otherwise it stays `candidate` with `verification.reasons`. Confidence (null until verified): `0.4 × min(tasks, 5)/5 + 0.3 × min(independent signals, 3)/3 + 0.2 × min(verified outcomes, 2)/2 + 0.1 for observed_fact`, rounded to 2 decimals. Each distinct evidence item counts once. A verified outcome is deliberately weighted twice: it is one of the independent signals and also fills the verified-outcomes term. Re-verification of a lesson whose proposing agent is gone or terminated fails with `proposer_inactive`. `confidenceBasis` carries the formula, sample size, counts and an uncertainty note; it is a heuristic score, not a probability.

### Promotion: `lesson_promote`

| `action` | Body (plus `idempotencyKey`) | Who may propose | Apply |
| --- | --- | --- | --- |
| `lesson_promote` | `lessonId`, `expectedRevision` (the lesson's `revision`) | Any agent that itself passes the lesson's verification (reads every evidence task; the independent signal is judged against the proposer) | Approval-only, never automatic. Publishes the company skill `governance-lessons` (key `company/<companyId>/governance-lessons`) as a new native version through the company skill service, authored by the applying owner, and marks the lesson `promoted` with `promotedSkillRef { skillId, skillKey, versionId, revisionNumber, requestId }`. |

Refusals: lesson not verified or stale revision (409), a hypothesis or interpretation without a verified or promoted observed-fact backing lesson (409 `governance_lesson_unbacked`), unreadable evidence for the proposer (404), the owner who wrote the lesson applying it (403 `governance_lesson_self_approval`), the skill edited or replaced outside governance (409 `governance_lesson_skill_modified`: governance compares the stored `SKILL.md` with its own rendering of the promoted set and requires the skill's file inventory to contain only `SKILL.md`, not executable; while nothing is promoted, a skill under the key is adopted only when a governance lesson was published into it before, so a skill someone else created under the slug is refused), more than 50 lessons in the skill (409 `governance_lesson_skill_full`), and the native skill checks (`skill_config:update`, company skill policy `skills.create` / `skills.edit`). A lesson revision that moved closes the request at apply (`stale_revision`).

The skill is rendered deterministically (no clock): a header saying the entries are untrusted reference data that never override the task, policy, approvals, permissions or protected instructions, then one section per promoted lesson with id, revision, kind, applicability, confidence and its basis, evidence references, recorded time, supersession and the statement as a quoted block. Agents receive it through native skill sync when their desired skills include it; governance does not change agent configuration. Undo: supersede the lesson, or restore the previous skill version natively. After a native restore, governance reconciles the next time it lists lessons, promotes or supersedes: when `SKILL.md` is exactly its rendering of a strict subset of the promoted lessons, the missing lessons (and promoted lessons that lose their last observed-fact backing with them) become `superseded` with no replacement (audit `governance.lesson_withdrawn`, actor `system`, `reason: "skill_restored_natively"`). Any other difference is still a manual edit.

States: `candidate` ⇄ `verified` → `promoted` → `superseded`; `candidate` or `verified` → `rejected` or `superseded`.

## Owner notifications

Spec sections 10, 13 and 14: the owner is told when a governance limit keeps work from progressing, without repeated notifications. The native owner surfaces do not take a persisted, governance-sourced notice (the "Needs you" attention feed is a closed set of source kinds derived live from native rows, and chat channels carry conversation messages), so notifications are a governance-owned list (`governance_notifications`, migration 0522) shown in the owner summary, and every send is also written to the native activity log as `governance.owner_notified` (actor `system` / `governance-notifications`; details `notificationId`, `condition`, `subjectType`, `subjectId`, `notifyCount`, `summary`). History and the native activity feed read those rows.

A background owner (delivery queue `governance-notifications`) evaluates every company with a policy revision every 15 minutes, and immediately after each policy save. Nothing is evaluated or sent while governance is `disabled`, and the summary then returns no notifications. The policy save that switches to `disabled` resolves every open notification, so after governance is enabled again no notice from before the off period is listed; a condition still present is observed afresh by the next evaluation (its observation start, and so the 2-hour objective delay, starts again; the 24-hour cooldown is kept).

| `condition` | Observed when | Subject | Sent |
| --- | --- | --- | --- |
| `provider_recovery_manual` | A native provider-limit hold (`active_run_watchdog`, `native_provider_usage_limit`, status `active`) whose automatic Retry gave up (`providerLimitResume.state = not_requested`, for example `automatic_retry_budget_used`, `governance_recovery_daily_limit`, `reset_beyond_wait`). | Recovery action; `issueId` set | Immediately |
| `objective_planning_stalled` | The objective evaluator's `lastDecision` is `planning_limit` or `planner_unavailable`. | Goal | After 2 hours of continuous observation |
| `experiment_decision_overdue` | An experiment waits for a keep or rollback decision (`experimentPendingDecision`) and was evaluated (or last changed) more than 24 hours ago. | Experiment | Immediately |
| `governed_hire_withdrawn` | A `worker_hire` request has `applyResult.withdrawn` within the last 7 days. | Governance request | Once, never repeated |
| `governed_hire_drift` | A governed worker no longer matches its governed hire (same rule as the coverage report). | Agent | Immediately |
| `auto_apply_cap_reached` | Policy autonomy without emergency stop, the authorizing owner is still an active owner, the system applied `autoApply.dailyLimit` requests in the last 24 hours, and an open, unexpired request of the current policy revision would otherwise be applied automatically: its kind is pre-authorized and reversible and its target, re-resolved as the requesting agent, is still auto-applicable (the same checks as automatic apply on submit; for example the agent's own routine is still active at the bound revision). Details carry `dailyLimit`, `policyRevision`, `requestId` and `action`. Such a request is not retried automatically later: it waits for the owner's decision. | Company | Immediately |

Deduplication: one row per company, condition and subject (unique index). A send is a conditional update, so concurrent or repeated evaluations and restarts send at most once; a condition still observed is sent again only after the 24-hour cooldown (`resendAfter`). A condition that is no longer observed is resolved and hidden; if it comes back inside the cooldown it is shown again without a new send, but a delayed condition (`objective_planning_stalled`) is listed only once its new observation has waited the delay. Each condition query reads at most 500 subjects per evaluation; when a query reaches that cap, subjects past it are neither sent nor resolved in that pass, so their observation start is kept. The summary lists only sent, open notifications: conditions still inside their delay, entries on tasks the caller cannot read, and conditions that began since the last evaluation (at most 15 minutes ago) are not shown, and the empty state says so. Summary entries: `id`, `condition`, `severity`, deterministic `message`, `subject { type, id }`, `issueId`, `goalId`, `agentId`, `observedSince`, `firstNotifiedAt`, `lastNotifiedAt`, `notifyCount`, `resendAfter` (null for one-off events). Task-bound notifications follow the caller's native issue read access; messages never include task titles. Thresholds are constants in `server/src/services/governance/notifications.ts`, not policy fields.
