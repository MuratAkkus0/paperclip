# AI governance

This fork adds opt-in, company-owner governance to Paperclip: bounded provider recovery, objective planning without timer heartbeats, approval-gated organizational changes (routines, task transfer, soft retirement, model and skill changes, bounded hires), a read-only performance registry with controlled experiments, verified shared lessons, and read-only organizational history and recommendations. Every effect goes through a native Paperclip service; governance never approves anything itself and never acts as the Board.

Related documents: [architecture](architecture.md), [operations runbook](runbook.md), [capability matrix](capability-matrix.md), [ADRs](adr.md), [upstream patch map](upstream-patch-map.md), [example policy](policy-example.json), [API reference](../../docs/api/governance.md), [progress ledger](progress.md) and the [final report](final-report.md) ([Turkish version](final-report.tr.md)).

## Modes (feature flags)

Governance has one switch per company, the policy `mode`, plus independent opt-ins inside the policy. Nothing is global and nothing is on by default.

| Mode | What it allows |
| --- | --- |
| `disabled` (default) | Native behaviour only. Agent proposals are refused, and so are the owner's evidence views (recovery, capabilities, summary, performance, retirements, experiments, lessons, history, recommendations). The policy and its revisions, the request list, objectives and starter routines stay readable so you can review and re-enable. Open retirements are dormant; no run attribution is written. |
| `observe` | Owner views (recovery, capabilities, summary, performance, history, recommendations, experiments, lessons). Agents may record lessons. No new governed change can be proposed or applied. |
| `approval` | Agents propose exact changes; each needs the owner's native approval and the same owner's Apply. |
| `policy_autonomy` | As `approval`, plus the opt-ins: bounded provider recovery (`recovery`), objective planning, and automatic apply of `routine_pause` and pre-authorized `experiment_rollback` (`autoApply`). |

Opt-in policy sections, each deny-by-default when missing: `recovery`, `routines.minScheduleIntervalMinutes`, `protectedAgentIds`, `autoApply`, `experiments` (the owner catalog of models and skills used by experiments, model/skill changes and hires), `hire` (hire caps), `evolution` (measurement settings). A complete example is [policy-example.json](policy-example.json); a test keeps it valid against the shared schema. It is a template: replace `<companyId>` in the skill key (skill keys are the full keys from the skills library, not bare slugs) and use models, adapters and roles your company has. The emergency stop (`emergencyStop`) works in every mode.

**Enable:** an active owner opens **Company settings → AI governance**, picks a mode and saves (or `PATCH /api/companies/{companyId}/governance` with the current revision). **Disable:** pick **Disabled** and save. Both are policy revisions with owner attribution; history is kept.

**Preview a change first.** The **Policy editor** under AI governance shows the current policy as JSON. Edit it and choose **Preview changes**: the server validates it exactly as a save would and lists the changed fields, what the mode or emergency stop change does, which kinds would apply without approval, catalog and protected-agent changes, and which open governance requests (every save closes all of them, withdrawing their approval cards), experiments and governed hires still waiting for native approval the save would affect. A pending experiment rollback is marked when Policy autonomy pre-authorizes `experiment_rollback`: the save may then apply it automatically (if the candidate is still the agent's latest configuration and the daily limit allows) instead of leaving it for the owner. Nothing is written. **Save policy** saves exactly the previewed policy and only while the revision is unchanged (`POST /api/companies/{companyId}/governance/policy/preview`, owner session only).

## Upgrade and setup

Run the normal Paperclip upgrade. Governance adds migrations `0515` to `0521` (`0514` in that range is an upstream migration):

| Migration | Change |
| --- | --- |
| `0515_glorious_psynapse` | New `governance_policy_revisions` table. |
| `0516_living_master_chief` | New `governance_requests` table. |
| `0517_premium_enchantress` | New `governance_objectives` table. |
| `0518_curious_invisible_woman` | `governance_requests`: new nullable or defaulted columns, three NOT NULL constraints relaxed, partial unique index. No backfill. |
| `0519_brainy_shen` | New `governance_agent_retirements` table. |
| `0520_bitter_sugar_man` | New `governance_experiments` table; `governance_requests.requester_run_id` nullable, new `origin` column (default `agent`). |
| `0521_gorgeous_lord_hawal` | New `governance_lessons` table. |

All of them only touch governance tables, write no rows for existing companies and enable nothing. The empty policy history resolves to revision 0 with this effective configuration.

```json
{
  "schemaVersion": 1,
  "mode": "disabled",
  "emergencyStop": false
}
```

Sign in as an active company owner and open **Company settings → AI governance**. Choose **Observe** to see native provider-limit incidents for tasks you can access. The controls use the authenticated Board session or Paperclip's local-trusted Board authority. Board API keys and agent credentials cannot change the policy. Every refused governance write (403/409/422, for example an agent trying to change the policy or a non-owner trying to apply) is recorded in the activity log as `governance.request_denied`, with the actor, attempt, target, reason code and policy revision ([details](../../docs/api/governance.md#denied-attempts)).

- **Approval** lets agents propose cancellation of a specific pending automatic Retry for a task assigned to them. Open the linked native Board approval and approve it, then return to Company settings and apply the approved cancellation. Approving is native Board behaviour: any Board member or Board API key with company access can approve the card. Governance enforces the owner rule at Apply: the applier must be an active company owner in a Board session or local-trusted Board, and must be the same user who decided the card (a card approved by someone else cannot be applied). The approval binds to the task, run, action, policy revision and 24-hour expiry. Changes to the target, approval payload, or policy require a current request.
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

## Objective planning

In **Policy autonomy**, an owner can attach an objective to a native Goal (**Company settings → AI governance → Objectives**, or `PATCH /api/companies/{companyId}/governance/objectives/{goalId}`): planner agent, metric, target, current progress, deadline, optional hold reason (`external_dependency`, `awaiting_approval`, `budget`, `provider`, `owner_paused`), cooldown (15 to 1440 minutes) and the most planning tasks per rolling 24 hours (1 to 10).

The server then creates **one** planning task for the planner when, and only when, native state changes make it useful: the goal is active and unmet, the deadline has not passed, no hold is set, the configuring owner is still an active owner, the planner is available and not retiring, no work under the goal is open, no planning run is active, the rolling limit allows it, native budget does not block the planner, and something new happened since the last planning task (a completed non-planning task or recorded progress) after the cooldown. The task is created through the native issue service with you as the accountable user and woken through the native assignment wake. No timer heartbeat or idle agent run is involved, a finished planning task alone never triggers the next one, and a crash between creating and waking the task is reconciled once. Evaluations run on native events (task status, goal membership, goal status, objective or policy changes) through a durable queue that survives restarts.

## Capabilities and owner summary

With governance enabled (any mode except Disabled), **Company settings → AI governance** shows:

- **Owner summary**: recorded cost for the selected period (default the last 7 days; shown as "At least X" with the unpriced, unknown-billing and pending parts listed when pricing is incomplete, and as unknown when no cost events exist), plus the current blocked tasks, open governance requests, active provider recovery incidents, objectives and a deterministic list of decisions that need you. The decision list says so when blocked work beyond the 25 displayed rows may hold more decisions. The API accepts `?from=&to=` (ISO timestamps, at most 31 days).
- **Owner notifications** (in the owner summary): what currently keeps work from progressing because of a limit: provider recovery that gave up and needs a manual Retry, an objective that has waited on its planning limit or an unavailable planner for 2 hours, an experiment keep/rollback decision older than 24 hours, a governed hire withdrawn by a policy change (last 7 days, shown once), a governed worker that drifted from its governed hire, and the daily automatic apply limit holding back a request that would otherwise have been applied automatically (that request then waits for your decision). Each is sent once per company, condition and subject and repeated at most every 24 hours while it lasts; it disappears when the condition clears, and all open entries are cleared when governance is set to Disabled. An empty list means no notification was sent for a current limit: conditions still inside their wait period, tasks you cannot read and limits that began since the last check (every 15 minutes) are not shown. Every send is also an activity row `governance.owner_notified`, so it shows in **History**. Nothing is sent while governance is Disabled. They are not delivered through the native **Needs you** feed or chat channels (see [API](../../docs/api/governance.md#owner-notifications)).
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

## Model and skills changes

An agent (or its direct manager) can propose to change the agent's model or its skill set. Nothing changes until you approve and apply.

1. **Use the catalog.** The same `experiments` catalog in the policy lists the models (per adapter type) and skills that may be chosen. Without it every proposal is refused.
2. **Approve and apply.** In **Approval** or **Policy autonomy**, approve the native Board approval, then choose **Apply approved request**. The change goes through the native agent update and records a configuration revision named after the request. The requests list shows the old and new value and the reason.
3. **Undo.** Each applied change shows the revision to roll back to; use the agent's configuration history (native rollback). Check that no newer revision exists and that nothing changed after the apply (for example the agent's budget, which records no revision), because rollback restores the whole saved configuration of that revision, budget included. Governance refuses a proposal unless that revision equals the live configuration in every field, so at apply time rollback changes only the governed key.

Refused on purpose: switching harness or provider, models the adapter does not offer, agents with a custom AI connection, agents that are retiring, protected, built-in, not ready or in an experiment, skills outside the library or with pinned versions, and agents with no restorable configuration revision (save them once natively). Governance does not sync skills into the adapter; the agent picks them up at its next run, or use the native skills page to sync now. Governance also refuses a change when rolling back to the revision would not restore the live configuration exactly, for example when that revision stores part of a prompt or command redacted because it looked like a credential (change such an agent natively).

## Hiring a bounded worker

An agent can propose one new worker that reports to itself or to a manager above it. Nothing is created until you approve and apply, and the new worker stays inactive until you also approve its native hire request.

1. **Set the caps.** Add `hire` to the policy: `maxActiveGovernedWorkers` (0 or missing turns governed hiring off), `maxMonthlyBudgetCents` (positive), `allowedAdapterTypes` (`claude_local`, `gemini_local`), `allowedRoles` (any role except `ceo`) and optionally `maxHiresPerDay` (default 1). The model and skills must be in the `experiments` catalog.
2. **Approve and apply.** Approve the governance card, then **Apply approved request**. The worker is created **pending approval**, even if the company does not require approval for new agents, with hiring turned off, no timer heartbeat, the proposed positive budget and no extra permissions. A native hire request appears on the Board.
3. **Activate (or not).** Approve the native hire request to activate the worker; that also sets its monthly budget as a hard stop. Reject it to discard the worker. Agents can never approve it.

Refused on purpose: a budget of 0 (it would mean no limit), budgets above your cap, roles, adapters, models or skills outside your lists, managers outside the proposer's chain, and new proposals once active governed workers plus open hire requests reach your cap or the daily cap is used. Saving the policy again (any change, including the emergency stop or Disabled) rejects governed hires that are still waiting for their native approval, together with every open native hire request of that governed hire (an edited one included); the rejection is recorded in the name of the owner who saved. This runs right after the save; if it fails, the save still succeeds and the rejection is retried the next time you open the request list. Until then the native hire request is still open, so do not approve it. If you ask for a revision of the native hire request and resubmit it with edits, the edited version is what activates, and the governed limits no longer apply to it; the Coverage table then lists that worker (any change of hiring authority, role, budget, adapter, model, skills, manager or timer heartbeat, and any worker created from an edited request that dropped the worker id). Hiring shows as on only when the hire caps allow at least one worker, adapter and role and the experiments catalog exists, the same rule the server applies. Governed workers get no default role skills and no default instructions file; add those natively after activation if needed. The native activation gives the worker the same standard grants as any approved hire.

## History and recommendations

With governance enabled, **History** lists every governed change that was applied or closed in a period of up to 31 days, newest first, together with the related native activity (agent updates, config rollbacks, skill syncs, hires and approvals). Entries about a task you cannot read keep their kind and time but hide their details.

History is also the company's searchable audit log. Above the list you can search the kind, action, state or reason text, and filter by who acted (users, agents, the system or plugins, or one actor id), the exact kind or action, the entity (type and id), one agent, and the outcome: applied requests, closed requests, or **Denied attempts** (governance writes that were refused, with what was tried and why). Filters never match the hidden details of entries about tasks you cannot read, and those hidden details never change how many entries a page shows or whether **Load older entries** appears. Search matches the reason and summary text as shown in the entry (up to 300 characters). A filtered page is full unless it is the last one; **Load older entries** continues the search.

Each applied model, skills, routine, soft-retirement or hire change shows a before/after card: the same agent over two equal windows (7 days by default) on each side of the change, leaving out the 12 hours around it. The card shows run counts, success and verified rates with their uncertainty, cost and whether it is complete, and which models were actually billed (for a model change: whether the new model was really used and what share of billed runs it had, so mixed usage is visible). It says **Insufficient sample** below the minimum runs (10 by default) and also hides a single rate change when that rate rests on fewer results than the minimum (for example a success rate over 1 finished run). It never shows a cost change when either side's cost is incomplete, including while runs are still queued or running. It says **Confounded** when another configuration or governed change (task transfers onto or off the agent included) landed anywhere from the start of the before window to the end of the after window, the 12 hours around the change included, or when runs after the change were still recorded on another configuration (or runs before it already on the new one). A routine change is measured on the agent that was assigned to the routine when it changed. A confounded card still shows the changes, but they cannot be credited to this change alone. "Load older entries" keeps the period you chose when the first page loaded. A new worker has no before window. You can change the minimum and the window length with `evolution` in the policy (`minSample`, `measurementWindowDays`).

**Recommendations** are read-only suggestions from the last 30 days: agents that overlap and are both lightly used, an agent that keeps failing one kind of work, workers that did nothing (never suggested for an agent that holds open work, even work you cannot read), routines that fire more often than their work completes, and agents near their budget. Each shows its evidence, sample size and rule, and the existing way to act on it (an approval-gated request, or the native budget control for budgets). Nothing is applied automatically, merging agents is not supported, and governance never raises budgets.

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

1. The agent's proposal appears as a native Board approval. Open it from **Company settings → AI governance → Governance requests → Open approval** and approve it. Approval is native: any Board member or Board API key with company access can decide the card, but only an active owner who decided it themselves can apply it.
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

## Rollback procedures

Per-change undo (routine revision restore, native config rollback, reinstatement, hire rejection, lesson supersede) is listed in the [runbook](runbook.md#6-undo-and-rollback-procedures). To switch the whole feature off, set mode **Disabled**; that is the supported rollback and leaves native behaviour unchanged.

Turn off Observe to remove the view. Clear the company stop to restore native automatic recovery for future post-failure incidents. Existing incidents stopped or cancelled by the owner remain available for human Retry where native rules permit.

**Downgrading the application** leaves the additive governance tables and their audit history on disk. Migration `0518` adds columns and a partial index to `governance_requests` and also drops `NOT NULL` on `issue_id`, `source_run_id` and `incident_id`; an older release ignores the new columns, but it may assume those three are set, so close or let expire every non-recovery request (null `issue_id`) before a downgrade. Migration `0519` adds the `governance_agent_retirements` table; an older release ignores it, so open retirements stop being enforced after a downgrade. Migration `0520` adds the `governance_experiments` table, makes `governance_requests.requester_run_id` nullable and adds an `origin` column; an older release ignores the table and the column, but it does not know system requests (null run id, not tested against an older release) and no longer evaluates or rolls back running experiments, so close each experiment (keep or roll back) and let open recommendations expire before a downgrade. Migration `0521` adds the `governance_lessons` table; an older release ignores it, does not know `lesson_promote` requests (let open ones expire first) and keeps the `governance-lessons` company skill as an ordinary managed skill. Migration `0522` adds the `governance_notifications` table; an older release ignores it and sends no owner notifications. Phase 5 (model and skill changes, hires, history) adds no migration; a governed worker created before the downgrade stays an ordinary native agent with its approved budget. The performance registry adds no migration; runs prepared while governance was enabled keep the `paperclipRunAttribution` key in `contextSnapshot` after a downgrade, and older releases ignore it. A downgrade removes enforcement of this fork's owner stop.

## Evidence and remaining work

The [progress ledger](progress.md) records the test evidence per phase, the [final report](final-report.md) (Turkish: [final-report.tr.md](final-report.tr.md)) summarises supported and unsupported operations, security boundaries and limitations, and the demonstration suite `server/src/__tests__/governance-demonstration.integration.test.ts` runs the five end-to-end scenarios (objective continuity, provider recovery after reset, denied unauthorized operations, an approved reversible change, a verified optimization experiment). The [capability matrix](capability-matrix.md) and [ADRs](adr.md) describe native authority and the integration boundaries.
