# AI governance

This fork extends Paperclip's native provider recovery with company-owner controls. The MVP supports Disabled, Observe, Approval and Policy autonomy, a company-wide stop for new automatic post-failure Retry requests, and cancellation of an individual pending automatic Retry.

## Upgrade and setup

Run the normal Paperclip upgrade. Migration `0515_glorious_psynapse.sql` creates the policy revision table without inserting rows for existing companies. The empty policy history resolves to revision 0 with this effective configuration.

```json
{
  "schemaVersion": 1,
  "mode": "disabled",
  "emergencyStop": false
}
```

Sign in as an active company owner and open **Company settings → AI governance**. Choose **Observe** to see native provider-limit incidents for tasks you can access. The controls use the authenticated Board session or Paperclip's local-trusted Board authority. Board API keys and agent credentials cannot change the policy.

- **Approval** lets agents propose cancellation of a specific pending automatic Retry for a task assigned to them. Open the linked native Board approval, approve it as a company owner, then return to Company settings and apply the approved cancellation. The applying owner must match the approval actor. The approval binds to the task, run, action, policy revision and 24-hour expiry. Changes to the target, approval payload, or policy require a current request.
- **Policy autonomy** supports the same approval workflow and an independent **Enable bounded recovery** switch. That switch sets a 120-second post-reset grace period, a five-request daily UTC company limit and a 30-second company-wide spacing interval. Owners can configure narrower or wider values within the API schema. Native run admission and attempt limits remain authoritative. The daily cap sends additional incidents to human review.
- **Disabled** blocks agent governance requests and hides the dashboard. The emergency stop remains independently configurable.

Agents on standard Runner profiles can discover the governance operations through the existing native `search_api` and `call_api` tools. No plugin install or second tool transport is needed. The HTTP routes enforce the current company, active run binding, task visibility and assignee. Ordinary task operations continue through native routes.

Optional agent instructions

> Use native Paperclip tools for ordinary work. Read your governance policy and assigned recovery incidents before proposing cancellation. Use a fresh UUID as the proposal idempotency key and reuse it for delivery retries. Continue authorized independent work while waiting for the owner's decision.

See the [API reference](../../docs/api/governance.md#agent-policy-read).

## Runtime recovery

Native pre-dispatch provider waits and the native automatic retry workflow continue to use their existing deadlines and admission gates. The governance view shows the latest 100 post-failure provider-limit holds considered by the view, filtered through native task visibility. It reports the reset source and displays native retry state when a durable receipt exists.

Paperclip can request Retry for a native failure with a provider-reported reset and accountable-user authority. For example, a provider may refuse startup at its five-hour allowance and report the next reset as a clock time and timezone. Native recovery waits until the reset, then records one durable Retry receipt for the failed run. Native admission remains responsible for task ownership, current authority, stop boundaries, and recoverability. Settlements with ambiguous provider work or no safe continuation may still require owner action.

- **Cancel automatic retry** cancels a visible incident that still awaits Retry admission. Once a durable request exists, use the task's native execution controls.
- **Stop automatic provider retries** blocks new automatic post-failure Retry requests for the company, independently of Observe mode. It leaves native pre-dispatch scheduling, active runs, already persisted Retry intents, and human Retry on their existing paths.
- **Allow future automatic retries** clears the stop for new failures. The revision history invalidates automatic recovery for failures observed before an intervening stop.
- **Disable governance** hides the incident view, preserves history, and leaves the independent stop setting as configured.

When a reset is unknown or a retry is refused, open the affected task to inspect its native recovery message. Restore provider capacity or credentials first, reconcile any uncertain side effects, and use the native Retry control when appropriate. Governance never changes provider accounts, credentials, or models.

## Capabilities and owner summary

With governance enabled (any mode except Disabled), **Company settings → AI governance** shows:

- **Owner summary**: recorded cost for the selected period (default the last 7 days; shown as "At least X" with the unpriced, unknown-billing and pending parts listed when pricing is incomplete, and as unknown when no cost events exist), plus the current blocked tasks, open governance requests, active provider recovery incidents, objectives and a deterministic list of decisions that need you. The decision list says so when blocked work beyond the 25 displayed rows may hold more decisions. The API accepts `?from=&to=` (ISO timestamps, at most 31 days).
- **Capabilities**: one row per agent with model (Unknown if not configured), skills (unresolved if not in the company library), open tasks, 30-day run outcomes with sample size, 30-day cost with completeness, and the timer heartbeat class. **Risk: wakes on a timer without work** means the native scheduler would wake that agent periodically even with no assigned task, which can cost model calls. To remove the risk, turn the agent's timer heartbeat off, or enable *skip timer when no actionable work* in the agent's native settings. Governance never changes agent configuration.

## Starter routines

Owners can install six starter templates in any mode: daily strategy, opportunity discovery, daily summary, learning reflection, weekly optimization and mission continuity. Installing creates a native routine in the **paused** state with a **disabled** schedule trigger, using your workspace time zone (Europe/Berlin if none is recorded). Nothing runs until you activate it. A template can be installed once; archive the routine to install it again.

To activate a template:

1. Open the routine from the **Open routine** link and choose a default agent if none is set.
2. **Resume the routine first** (status Active).
3. **Then enable its schedule trigger.** Enabling recomputes the next run from the current time.

Do not enable the trigger while the routine is still paused and resume it much later. Native routine resume does not recompute the trigger's next run, so a stale time would fire once immediately (catch-up is `skip_missed`, so at most once). To stop a template, pause the routine or disable its trigger natively.

## Rollback

Turn off Observe to remove the view. Clear the company stop to restore native automatic recovery for future post-failure incidents. Existing incidents stopped or cancelled by the owner remain available for human Retry where native rules permit. Downgrading the application leaves the additive policy table and its audit history on disk. A downgrade removes enforcement of this fork's owner stop.

## Evidence and remaining work

The [progress ledger](progress.md) records the current test evidence and acceptance gaps. The [capability matrix](capability-matrix.md) and [ADR](adr.md) describe native authority and the integration boundaries.
