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
| `POST /api/companies/{companyId}/governance/agent-requests` | Submit `{ "action": "cancel_provider_recovery", "incidentId": "<uuid>", "idempotencyKey": "<uuid>" }`. Requires Approval or Policy autonomy. |
| `GET /api/companies/{companyId}/governance/requests` | List recent visible governance requests for a company owner. |
| `POST /api/companies/{companyId}/governance/requests/{requestId}/apply` | Apply an exact, current request following native Board approval by the applying owner. |

Proposals expire after 24 hours. An unchanged action can have one request per incident, source run and policy revision. The company lock serializes the 24-hour proposal cap and the recovery limit. Native Board approval records remain the source of truth for the decision.
