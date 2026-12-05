# Company governance

All endpoints require an active company owner using a Board session or local-trusted Board authentication, with access to the company in the path.

| Method and path | Behavior |
| --- | --- |
| `GET /api/companies/{companyId}/governance` | Read the effective policy, revision, owner attribution and authorization time. Revision 0 denotes the implicit disabled policy. |
| `PATCH /api/companies/{companyId}/governance` | Append a policy revision, using the current revision as a concurrency precondition. |
| `GET /api/companies/{companyId}/governance/revisions` | Read up to 50 recent revisions in descending order. |
| `GET /api/companies/{companyId}/governance/recovery` | Inspect native provider-limit holds in Observe mode. Results respect native task visibility. |
| `POST /api/companies/{companyId}/governance/recovery/{actionId}/cancel` | Cancel a pending visible automatic retry in Observe mode. Repeating the cancellation returns 204. A committed retry receipt returns 409. |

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

The current implementation accepts `disabled` and `observe`. An unsupported mode returns 422. A stale revision returns 409. A successful update returns the new revision. See the [operator runbook](../../doc/governance/README.md) for the stop and retry semantics.

## Agent policy read

`GET /api/companies/{companyId}/governance/agent-policy` requires an agent run JWT bound to a running agent in the same company. It returns `revision`, `mode`, and `emergencyStop` in Observe mode. It omits owner identity and recovery incident details. Disabled governance, mismatched runs, and credentials outside this scope return 403.
