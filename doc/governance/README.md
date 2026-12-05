# AI governance

This fork extends Paperclip's native provider recovery with company-owner controls. The current increment supports Disabled and Observe, a company-wide stop for new automatic post-failure Retry requests, and cancellation of an individual pending automatic Retry.

## Upgrade and setup

Run the normal Paperclip upgrade. Migration `0515_glorious_psynapse.sql` creates the policy revision table without inserting rows for existing companies. The empty policy history resolves to revision 0 with this effective configuration.

```json
{
  "schemaVersion": 1,
  "mode": "disabled",
  "emergencyStop": false
}
```

Sign in as an active company owner and open **Company settings → AI governance**. Choose **Enable Observe** to see native provider-limit incidents for tasks you can access. The controls use the authenticated Board session or Paperclip's local-trusted Board authority. Board API keys and agent credentials cannot change the policy.

Approval and Policy autonomy modes remain unavailable until the request and execution contracts are implemented. The runtime control does not require a plugin install or a model credential.

Optional agent instructions

> Use native Paperclip tools for ordinary work. An active run can read the company’s governance mode using the agent-policy endpoint and its existing run credential. Respect pending approvals and recovery holds. Continue authorized independent work while waiting, and create work only for an authorized objective.

See the [API reference](../../docs/api/governance.md#agent-policy-read).

## Runtime recovery

Native pre-dispatch provider waits and the native automatic retry workflow continue to use their existing deadlines and admission gates. The governance view shows the latest 100 post-failure provider-limit holds considered by the view, filtered through native task visibility. It reports the reset source and displays native retry state when a durable receipt exists.

Paperclip can request Retry for a native failure with a provider-reported reset and accountable-user authority. For example, a provider may refuse startup at its five-hour allowance and report the next reset as a clock time and timezone. Native recovery waits until the reset, then records one durable Retry receipt for the failed run. Native admission remains responsible for task ownership, current authority, stop boundaries, and recoverability. Settlements with ambiguous provider work or no safe continuation may still require owner action.

- **Cancel automatic retry** cancels a visible incident that still awaits Retry admission. Once a durable request exists, use the task's native execution controls.
- **Stop automatic provider retries** blocks new automatic post-failure Retry requests for the company, independently of Observe mode. It leaves native pre-dispatch scheduling, active runs, already persisted Retry intents, and human Retry on their existing paths.
- **Allow future automatic retries** clears the stop for new failures. The revision history invalidates automatic recovery for failures observed before an intervening stop.
- **Disable governance** hides the incident view, preserves history, and leaves the independent stop setting as configured.

When a reset is unknown or a retry is refused, open the affected task to inspect its native recovery message. Restore provider capacity or credentials first, reconcile any uncertain side effects, and use the native Retry control when appropriate. Governance never changes provider accounts, credentials, or models.

## Rollback

Turn off Observe to remove the view. Clear the company stop to restore native automatic recovery for future post-failure incidents. Existing incidents stopped or cancelled by the owner remain available for human Retry where native rules permit. Downgrading the application leaves the additive policy table and its audit history on disk. A downgrade removes enforcement of this fork's owner stop.

## Evidence and remaining work

The [progress ledger](progress.md) records the current test evidence and acceptance gaps. The [capability matrix](capability-matrix.md) and [ADR](adr.md) describe native authority and the integration boundaries.
