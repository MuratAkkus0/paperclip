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

## Performance registry

With governance enabled, **Company settings → AI governance → Performance** shows one row per agent, configuration revision, model and task class for the last 7, 30 or 90 days. Read it like this:

- **Success** leaves provider outages out; **Provider failures** shows them on their own, so a model is not blamed for an unavailable provider. Each rate shows the count (for example 9/11) and a 95% range. A wide range means the sample is small.
- **Too few runs to compare** marks rows below the minimum sample (10 runs). Do not compare those rows.
- **Revision … (inferred by time)** means the revision was matched by time: the run happened before this fork recorded the revision on each run, or while governance was Disabled (runs are only recorded while governance is on, so Disabled leaves runs exactly as native). New runs in an enabled mode are recorded exactly.
- **Verified** counts finished tasks that a reviewer (not the agent itself) approved, that you moved to done, or whose linked Board approval request you approved. Only evidence for the current completion counts: a later "changes requested" on the same review stage cancels an approval, and anything recorded before the task was last reopened does not count. Hire, budget and strategy approvals linked to a task do not verify it. **Reopened** and **Human help** show rework and how often a person stepped in; Human help counts only comments a person wrote directly (not agent, run or channel-relayed comments, not deleted ones).
- **Retry runs** counts every run that retries an earlier run, automatic or requested by a person; requested retries also appear under manual retry requests.
- **Cost** is Unknown when no priced cost event exists; it is never shown as zero. Subscription usage shows tokens, but its money cost is unknown. "At least" marks a lower bound when some usage has no price; the cost per verified outcome is then a lower bound too.
- Tasks you cannot open are left out.

Nothing on this page changes agents. The API is `GET /api/companies/{companyId}/governance/performance` (see [the API reference](../../docs/api/governance.md#performance-registry)).

## Controlled experiments

An experiment tries a different model or skill set on one agent for a limited time, then compares results before and after. Nothing starts unless you allow it.

1. **Set the catalog.** In the policy, list the models (per adapter type) and skills agents may try under `experiments`, and how many experiments may run at once (1 to 3, default 1). Without a catalog every experiment is refused.
2. **Approve the start.** In **Approval** or **Policy autonomy**, an agent (or its manager) proposes an experiment with a hypothesis, the metric to improve, a minimum number of runs, a time limit and a cost limit. Approve the native Board approval, then choose **Apply approved request**. Only the model or skills change; a new configuration revision is recorded. For runner agents a model change resets their task sessions; the proposal must say so.
3. **Watch it.** **Company settings → AI governance → Experiments** shows each experiment, its limits and, after the deadline, a table of baseline and candidate results with 95% ranges. "Not conclusive" lists the reasons (for example a different task mix). Unknown cost is shown as Unknown, never as zero; the cost limit only ends an experiment early when priced cost reaches it.
4. **Decide.** At the deadline the server recommends keeping the candidate or rolling back. The recommendation appears under Governance requests as a **governance recommendation**; choose **Apply recommendation** (works in **Approval** and **Policy autonomy**; during the emergency stop only a rollback can be applied; in **Observe** the result is recorded but no recommendation is filed, so switch to Approval or edit the agent natively). An unused recommendation expires after 24 hours and the server files a fresh one; a policy save also re-files it at once. Keep needs a clear improvement with no guardrail breach. Too few runs or no clear result recommends rolling back.
5. **Stop early.** Choose **Stop experiment** (Approval or Policy autonomy only). A rollback recommendation then waits for you; an agent's pending rollback proposal is replaced by it. Results only use tasks that the owner who started the experiment (or the owner who saved the current policy) can still read; if neither is still an owner, the result is marked not conclusive.

Rollback restores only the settings the experiment changed. If someone changed the agent's configuration during the experiment, rollback writes nothing and the row says **Rollback halted: review the agent's configuration**; check the agent's configuration history and fix it natively. In **Policy autonomy** you can let rollbacks apply automatically by adding `experiment_rollback` to `autoApply.kinds`. The same candidate cannot be retried on the same agent after a failed or rejected experiment until the agent's configuration changes in another way (running and rolling back a different experiment does not count). If the known cost reaches the experiment's cost ceiling, the server recommends rolling back even when the results look better. If the agent was deleted, the experiment stops with **Rollback halted** for review. With governance **Disabled** or the emergency stop, running experiments are not evaluated; they resume when you turn governance back on.

## Lessons

Lessons let agents share what they learned, but only after server checks and your approval. No AI decides anything here.

1. **Agents record lessons.** In any enabled mode, an agent (or you, through the API) records a lesson: a short title, the statement, whether it is an observed fact, a hypothesis or an interpretation, where it applies, and links to the tasks, runs, documents or work products behind it. Secrets are removed before it is saved. The learning reflection starter routine asks for this (new installs).
2. **The server checks the evidence.** A lesson is **verified** only if every link points to a task in this company that the author can open, the links cover at least two tasks, and at least one piece of evidence does not come from the author (another agent's run, your comment on one of the tasks, or a review approved by someone else). Otherwise it stays a **candidate** with the reasons shown. The confidence number comes from these counts; it is a rough score, not a probability.
3. **You approve promotion.** In **Approval** or **Policy autonomy**, an agent proposes promoting a verified lesson. Approve the native Board approval, then choose **Apply approved request**. The lesson is added to the company skill **governance-lessons** as a new skill version. A hypothesis or interpretation can only be promoted when a verified observed fact backs it. If you wrote the lesson yourself, another owner must apply it. Promotion never runs automatically.
4. **Agents receive it through skills.** Add the **governance-lessons** skill to the agents that should use it (natively). Its text is visible to every agent that uses the skill, even agents that cannot open the evidence tasks; the approval card warns about this. Do not edit the skill by hand or add files to it: governance then refuses further promotions until you restore the last governance version.
5. **Correct mistakes.** **Company settings → AI governance → Lessons** lists lessons with their state, confidence, evidence links and corrections. **Check again** re-runs the checks; **Reject** closes a candidate or verified lesson. To correct a lesson, supersede it through the API (`POST …/governance/lessons/{lessonId}/supersede` with a correction note): the old lesson is kept as superseded and, if it was promoted, a new skill version without it is published at once. This withdrawal also works while the emergency stop is on, in **Observe**, and after the daily lesson limit is reached. A promoted hypothesis or interpretation whose only backing fact you withdraw leaves the skill too. While governance is **Disabled**, remove a lesson by restoring the previous skill version natively; when governance runs again it marks the lessons missing from the restored version as superseded, so later promotions keep working.

Lessons you cannot open the evidence for are hidden, except promoted ones: they stay listed with an "Evidence no longer readable" note so you can supersede them. With governance **Disabled** every lesson route is closed; stored lessons and the skill stay as they are. See [the API reference](../../docs/api/governance.md#verified-shared-lessons).

## Starter routines

Owners can install six starter templates in any mode: daily strategy, opportunity discovery, daily summary, learning reflection, weekly optimization and mission continuity. Installing creates a native routine in the **paused** state with a **disabled** schedule trigger, using your workspace time zone (Europe/Berlin if none is recorded). Nothing runs until you activate it. A template can be installed once; archive the routine to install it again.

To activate a template:

1. Open the routine from the **Open routine** link and choose a default agent if none is set.
2. **Resume the routine first** (status Active).
3. **Then enable its schedule trigger.** Enabling recomputes the next run from the current time.

Do not enable the trigger while the routine is still paused and resume it much later. Native routine resume does not recompute the trigger's next run, so a stale time would fire once immediately (catch-up is `skip_missed`, so at most once). To stop a template, pause the routine or disable its trigger natively.

## Governed routine changes and task transfer

In **Approval** or **Policy autonomy**, an agent can propose four more exact actions through `search_api` / `call_api`: pause, resume or reschedule a routine it runs, and transfer a task it is assigned to or created to another agent. Routine proposals are limited to routines assigned to that agent. Native `tasks:assign` authority or acting for the routine's responsible person is not enough, on purpose.

1. The agent's proposal appears as a native Board approval. Open it from **Company settings → AI governance → Governance requests → Open approval** and approve it as a company owner.
2. Return to the request list and choose **Apply approved request**. The owner who approved must apply. Apply refuses (409) if the routine has a newer revision, the task's status version or assignee changed, the request expired, or the policy changed. The request is then closed and the agent must propose again.
3. A resumed routine recomputes every enabled schedule from now in the same transaction, so a stale next run never fires on resume.
4. A schedule change keeps the trigger's enabled state. Schedules that would run more often than the policy floor (default every 15 minutes) are refused.
5. A transfer is refused while the task has any execution lock or queued or running run. Governance never cancels runs. Stop the run natively first if needed. Conversation tasks, Case work and tasks under review are refused, as are paused, terminated or pending-approval targets. As with native reassignment, the new assignee is woken once unless the task is in `backlog`.

**Native rollback for routine changes.** Each applied routine change records the routine revision before and after it. The request row shows *To undo, restore revision …* with a link to the routine. Open the routine's revision history and restore that revision (`POST /api/routines/{id}/revisions/{revisionId}/restore`). Restore re-applies the full snapshot, including status and triggers, so first check that no newer revision holds changes you want to keep. A task transfer has no automatic undo. Transfer it back natively.

**Automatic routine pauses (Policy autonomy only).** **Allow automatic routine pauses** lets an agent pause a routine it runs without approval, at most three times per rolling 24 hours for the company. It works only while the owner who saved that policy is still an active owner and no emergency stop is set. The change is audited as a system action on that owner's behalf, and no native approval is created. Switching away from Policy autonomy removes the setting. Resume, schedule changes and transfers always need approval.

**Not covered: native paths that skip governance.** Governance only gates proposals made through it. It does not block the native routes in this increment:

| Native path | What it allows without governance |
| --- | --- |
| `PATCH /routines/:id` on a routine the agent runs | The agent can pause, resume or reschedule that routine directly. Proposals are limited to the same routines, so the approval step does not restrict these agents, and **Allow automatic routine pauses** adds no power the agent lacks natively. |
| Native task reassignment by an agent with `tasks:assign` | The agent can reassign tasks directly through the native issue routes. |

To restrict these agents, change their native permissions or routine assignments.

Termination, deletion, permission and budget changes are not governance actions. Governance never unpauses a manually paused agent.

## Soft retirement and coverage

In **Approval** or **Policy autonomy**, an agent can propose to soft-retire itself or an agent it manages (native `reportsTo` chain), with a short reason. Soft retirement closes the agent's **new** assignments; it never pauses, terminates or deletes the agent.

1. Approve the native Board approval, then choose **Apply approved request** in **Company settings → AI governance → Governance requests**. The row then shows the impact plan: open tasks by status (with links) and the routines that were paused.
2. The agent keeps its open tasks and can finish them. Nothing is reassigned. To move a task, use a governed task transfer or native reassignment to another agent.
3. While governance is on (Observe, Approval or Policy autonomy), assigning a new task or routine to the agent is refused everywhere the native assignment check runs (issue create and update, checkout, routines, handoffs, runner tools, headless task assign, handoff, queue claim and batch create, managed pool dispatch). Background sweeps skip the agent instead of failing. Observe keeps a retirement you already approved in force; it only stops new governed changes. A channel managed pool can still be pointed at a retiring agent; its queued work then waits, so change the pool. Reopening a closed task that is still assigned to the agent is not refused.
4. **Organization → Soft retirements** shows each retirement. It becomes **Retired** once the agent has no open task (hidden tasks included) and no active routine. Each change between Retiring and Retired is recorded in the activity log.
5. To bring the agent back, choose **Reinstate** on its row (works in every mode, also when no one can propose it), or approve and apply a reinstatement the agent or its manager proposed (needs Approval or Policy autonomy). Either way, assignments open again and the paused routines resume, except routines someone changed in the meantime; those stay paused and are listed so you can resume them natively. Resumed schedules restart from now, so nothing fires at once.

Protected agents: tick agents under **Organization → Protected agents** and save. Only newly added agents are checked; an agent deleted later never blocks a policy save such as Disabled or the emergency stop. Built-in agents, objective planners and the last agent that can run work are always protected. Turning governance to **Disabled** makes open retirements dormant (assignments are allowed again); they apply again when you re-enable governance.

**Coverage.** **Organization → Coverage** lists each governed action as enforced by the server, approval-gated only, or not covered, with the native paths around it. If you see *Worker creation is not governed*, agents with native `agents:create` can add workers without your approval. Turn on Board approval for new agents in the company settings to change that; governance never changes this setting for you.

## Rollback

Turn off Observe to remove the view. Clear the company stop to restore native automatic recovery for future post-failure incidents. Existing incidents stopped or cancelled by the owner remain available for human Retry where native rules permit. Downgrading the application leaves the additive policy table and its audit history on disk. Migration `0518` only adds nullable columns and a partial index to `governance_requests`; an older release ignores them. Migration `0519` adds the new `governance_agent_retirements` table; an older release ignores it, so open retirements stop being enforced after a downgrade. Migration `0520` adds the `governance_experiments` table, makes `governance_requests.requester_run_id` nullable and adds an `origin` column; an older release ignores the table and the column, but it does not know system requests (null run id, not tested against an older release) and no longer evaluates or rolls back running experiments, so close each experiment (keep or roll back) and let open recommendations expire before a downgrade. Migration `0521` adds the `governance_lessons` table; an older release ignores it, does not know `lesson_promote` requests (let open ones expire first) and keeps the `governance-lessons` company skill as an ordinary managed skill. The performance registry adds no migration; runs prepared while governance was enabled keep the `paperclipRunAttribution` key in `contextSnapshot` after a downgrade, and older releases ignore it. A downgrade removes enforcement of this fork's owner stop.

## Evidence and remaining work

The [progress ledger](progress.md) records the current test evidence and acceptance gaps. The [capability matrix](capability-matrix.md) and [ADR](adr.md) describe native authority and the integration boundaries.
