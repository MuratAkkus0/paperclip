# Company governance

All endpoints require an active company owner using a Board session or local-trusted Board authentication, with access to the company in the path.

| Method and path | Behavior |
| --- | --- |
| `GET /api/companies/{companyId}/governance` | Read the effective policy, revision, owner attribution and authorization time. Revision 0 denotes the implicit disabled policy. |
| `PATCH /api/companies/{companyId}/governance` | Append a policy revision, using the current revision as a concurrency precondition. |
| `GET /api/companies/{companyId}/governance/revisions` | Read up to 50 recent revisions in descending order. |
| `GET /api/companies/{companyId}/governance/recovery` | Inspect native provider-limit holds while governance is enabled. Results respect native task visibility. |
| `POST /api/companies/{companyId}/governance/recovery/{actionId}/cancel` | Cancel a pending visible automatic retry while governance is enabled. Repeating the cancellation returns 204. A committed retry receipt returns 409. |
| `GET /api/companies/{companyId}/governance/capabilities` | Read-only agent capabilities while governance is enabled: model (null = unknown), skills, open tasks, 30-day run outcomes and cost with completeness (`unknown`, `partial`, `complete`), and timer heartbeat class (`idle_llm_risk`, `timer_guarded`, `inert_config`, `off`). Never returns adapter or runtime configuration. |
| `GET /api/companies/{companyId}/governance/summary?from&to` | Deterministic owner summary while governance is enabled. Defaults to the last 7 days, at most 31 days. Cost reports known spend plus unpriced, unknown-billing and pending counts; `complete` is false when any are present or no events exist, and `knownSpendCents` is null when no events exist. `decisionsTruncated` is true when blocked work beyond the displayed rows may hold more decisions. |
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

## Agent policy read

`GET /api/companies/{companyId}/governance/agent-policy` requires an agent run JWT bound to a running agent in the same company. It returns `revision`, `mode`, and `emergencyStop` when governance is enabled. It omits owner identity and recovery incident details. Disabled governance, mismatched runs, and credentials outside this scope return 403.

### Scoped Agent tools

| Operation | Behavior |
| --- | --- |
| `GET /api/companies/{companyId}/governance/agent-recovery` | Read native recovery incidents for visible tasks assigned to this agent. |
| `GET /api/companies/{companyId}/governance/agent-requests` | Read this agent’s recent visible proposals and their status. |
| `POST /api/companies/{companyId}/governance/agent-requests` | Submit one exact proposal, discriminated on `action` (see below). Unknown keys are rejected. Requires Approval or Policy autonomy without an emergency stop. |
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

### Policy additions

```json
{
  "schemaVersion": 1,
  "mode": "policy_autonomy",
  "emergencyStop": false,
  "routines": { "minScheduleIntervalMinutes": 30 },
  "autoApply": { "kinds": ["routine_pause"], "dailyLimit": 3 }
}
```

`routines.minScheduleIntervalMinutes` (5 to 1440, default 15) is the smallest allowed gap between two runs of a governed schedule. `autoApply` is accepted only in `policy_autonomy` (400 otherwise) and only lists `routine_pause`. An allowlisted pause of a routine assigned to the requesting agent then applies at submit, without a native approval, when there is no emergency stop, the owner who authorized the policy revision is still an active owner, and fewer than `dailyLimit` (default 3) requests were applied automatically in the last 24 hours. Otherwise the request goes to native approval. The audit records `governance.request_auto_applied` with actor type `system`, the accountable owner and the policy revision. Governance never writes a decision into a native approval.

Every policy save closes all open requests and cancels their pending native approval cards through the native approval cancel, which is never an approval. Reading requests also closes expired ones the same way.
