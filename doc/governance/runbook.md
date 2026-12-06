# Governance operations runbook

For owners and operators of a Paperclip instance running this fork. Feature descriptions are in the [README](README.md); the API is in [docs/api/governance.md](../../docs/api/governance.md).

## 1. Before you start

- Governance is **off for every company** after an upgrade. Nothing changes until an owner saves a policy.
- Only an active company owner, signed in through a Board session (or local-trusted Board), can change policy or apply requests. Board API keys and agent credentials cannot.
- **Approving a native card is native Board behaviour, not governance.** Any Board actor with access to the company can approve a governance card, including non-owner members and Board API keys (a key approves as its owning user). Governance enforces the owner rule only at **Apply**: the applier must be an active owner in a Board session or local-trusted Board, and must be the same user who decided the card. So if your own Board API key approves a card, your later session Apply passes; if another member approves it, nobody can apply it (ask the agent to propose again). Agents can never approve (native 403).
- **A governed hire is activated by its native `hire_agent` approval alone.** Governance only creates the pending worker and its card; approving that card (native lifecycle `approveHire` and budget) needs no governance Apply, so any Board member or Board API key with company access can activate it. Restrict Board membership and API keys accordingly.
- Refused governance writes (403/409/422 on policy changes, request submit and apply, and the other governance write routes) are recorded as `governance.request_denied` in the activity log for callers that have access to the company. Refusals on the native approval route stay native (no governance row), and so do attempts by callers without access to the company (agents of another company, authenticated non-members). A local-trusted Board passes native company access for every company, so its refused attempt on another company is recorded in that company's log.
- Keep at least two owners if you plan to promote lessons you wrote yourself (the author cannot apply their own promotion).
- **Limits come from native settings.** Governance adds no cap on concurrent runs. Each agent's native heartbeat setting `maxConcurrentRuns` limits concurrent runs when work is dispatched. Native budgets (company, agent, project, with a hard stop) limit spend through native run admission. Objective planning is limited by planning-task count per rolling 24 hours (1 to 10), the cooldown, "no open work under the goal", the optional objective budget and the native budget check on the planner; nothing caps how many tasks the planner creates in one run. The objective budget and the experiment cost ceiling compare known cost after runs report it and reserve nothing in advance, so spend can go past them; only native budgets stop a run before it starts. Set budgets and `maxConcurrentRuns` natively before you enable Policy autonomy.
- **Agent guidance.** The bundled skill `paperclipai/paperclip/paperclip-governance` tells an agent how to use the governance routes. It is opt-in per agent. Select it on the agent's native Skills tab, or add it to `experiments.allowedSkillKeys` so a governed skills change or hire can select it. While governance is Disabled, the skill's first call returns 403 and the skill tells the agent to stop.

## 2. Enable governance

1. **Company settings → AI governance.** Choose a mode:

   | Mode | Agents can propose | Server applies | Use it for |
   | --- | --- | --- | --- |
   | Disabled | Nothing | Nothing (native behaviour only) | Default; switch off |
   | Observe | Lessons only | Nothing new; owner-direct corrections and an existing retirement stay in force | Looking at evidence first |
   | Approval | Every kind | Only after your native approval and your Apply | Normal operation |
   | Policy autonomy | Every kind | As Approval, plus opt-in bounded recovery, objective planning and allowlisted automatic `routine_pause` / `experiment_rollback` | Unattended operation within limits |

2. Optional policy sections (see [policy-example.json](policy-example.json), validated by `server/src/__tests__/governance-policy-example.test.ts`): `recovery` (optionally `excludedAgentIds`, `allowedFailureClasses`, `maxAttemptsPerIncident`, `maxRecoveryAgeHours`, `backoffCeilingSeconds`, `jitterSeconds`), `routines`, `protectedAgentIds`, `requiredCoverage`, `autoApply`, `experiments` (the model and skill catalog), `hire`, `evolution`, `requestKinds` (per-kind `allowed` / `requesterRoles` rules for agent proposals; newly added unknown kind names are refused with 422, the preview reports `unknown_request_kinds`). Every section is deny-by-default: a missing catalog or hire cap refuses that feature. Catalog skill keys must exist as company skills, and newly added protected, recovery-excluded and required-coverage agent ids must be company agents, or the save is refused (422; the preview reports `unknown_recovery_excluded_agents` / `unknown_coverage_agents`). A skill key is the full key from the skills library (for example `company/<companyId>/review-checklist` for a skill created in the company, `<owner>/<repo>/<slug>` for an imported one), not the bare slug; replace the example's placeholders (`<companyId>`, the example agent ids, models, adapters, roles) with your company's values and drop the sections you do not want before saving.
   The **guided setup** above the policy editor shows which step comes next and whether its prerequisites hold (a saved revision before Approval; an objective or bounded recovery before Policy autonomy). Its button only fills the editor; save it yourself (the save asks for confirmation, because a mode change has effects).
3. Save. The policy history keeps every revision with the owner who saved it. Every save closes open requests (their native cards are withdrawn), so agents propose again under the new revision.

## 3. Daily operation

| Task | Where | Notes |
| --- | --- | --- |
| Approve a proposal | Native approval (link from **Governance requests → Open approval**) | Agents cannot approve (native 403). |
| Apply an approved proposal | **Governance requests → Apply approved request** | Must be the owner who approved. 409 means the target or policy changed; the request is closed and the agent must propose again. |
| Apply a system recommendation | **Governance requests → Apply recommendation** | Experiment keep or rollback. Expires after 24 hours and is re-filed. |
| Review the week | **Owner summary**, **History**, **Recommendations** | Read-only. Unknown cost is shown as unknown, never zero. |
| React to an owner notification | **Owner summary → Owner notifications** (links to the task, goal or agent) | Fix the cause natively or through governance (manual Retry, raise the objective's planning limit or choose another planner, apply the experiment decision, resubmit a withdrawn hire, correct a drifted worker, wait for or raise the automatic apply limit, raise the objective budget or clear the native budget block (raise the native budget, resolve the incident or resume the scope), wait for the 24-hour hire window, raise the hire caps or terminate a governed worker you no longer need). Objective budget notices clear as soon as the live check no longer finds the limit, but the objective plans again only at its next scheduled evaluation. Hire cap notices need real demand (an open hire request, or an agent's hire proposal refused by the cap in the last 24 hours, recorded as `governance.hire_cap_refused`). The entry disappears at the next evaluation (within 15 minutes) after the condition clears, and at once when governance is disabled. An empty list means no notification was sent for a current limit, not that nothing is blocked: conditions inside their wait period (2 hours for a stalled objective), tasks you cannot read and limits that began since the last check are not shown. A still-present condition is repeated at most every 24 hours; restarts do not resend. |
| Audit who did what | **History** search and filters (actor, kind or action, entity, agent, outcome **Denied attempts**) | Owner-only, read-only, company-scoped; hidden task details are never matched and never change how many entries a page shows or whether **Load older entries** appears. A filtered page is full unless it is the last; search matches the reason and summary text as displayed (up to 300 characters). |
| Keep a function covered | `requiredCoverage` in the policy; **Organization → Required coverage** | A retirement that would leave an entry uncovered is refused (409 `governance_required_coverage`). Status `single` means one agent carries the entry. Roles match the native agent role exactly. |
| Steer objective planning | **Objectives** form: priority, budget, success and stop criteria | *Objective budget reached* means known spend on the goal's tasks reached the budget; raise it (or clear it) and save to resume. Criteria are passed to the planner as quoted text. |
| Limit who may propose a kind | `requestKinds` in the policy (**Policy editor → Request kinds**) | `{ "allowed": false }` refuses agent proposals of the kind (403 `governance_kind_not_allowed`); `requesterRoles` admits only agents with a listed native role (403 `governance_requester_role_not_allowed`). Approved requests are re-checked at apply. System experiment decisions are not affected; do not list a kind in `autoApply.kinds` that you switched off for agents unless you want the system to apply it. A role rule is no stronger than native role changes (an agent with `agent_config:update` over a subordinate can change its role). |
| Check coverage | **Organization → Coverage** | Lists native paths that bypass governance (for example worker creation while Board approval for new agents is off). |
| Check a policy change before saving | **Policy editor → Save** runs the check itself (or `POST /api/companies/{companyId}/governance/policy/preview` with the candidate and the current revision) | A draft that is not valid is not saved; its problems show in the form. If the save would close open requests, withdraw pending governed hires, affect experiments or change the mode or emergency stop, a confirmation window lists those effects and saves only on **Save anyway**; otherwise the policy is saved at once. A rollback marked "applied automatically if …" may be applied by the save without the owner (Policy autonomy with `experiment_rollback` pre-authorized); remove that kind first to keep it for the owner. The API preview also returns changed fields and writes nothing. Requests filed after the check are also closed by the save. |

## 4. Emergency procedures

| Situation | Action | Effect |
| --- | --- | --- |
| Stop all automatic provider retries now | **Stop automatic provider retries** (emergency stop) | New automatic post-failure retries are refused; governed applies are refused except experiment rollback and lesson withdrawal; objective planning and experiment evaluation pause. Native pre-dispatch waits, active runs, persisted Retry intents and human Retry continue. |
| Stop one pending automatic retry | **Runtime recovery → Cancel automatic retry** | Only before a durable Retry receipt exists; afterwards use the task's native controls. |
| Switch governance off | Mode **Disabled** | Agent proposals and the owner's evidence reads (recovery, capabilities, summary, performance, retirements, history, recommendations, experiments, lessons) are refused; the policy and revisions, the request list, objectives and starter routines stay readable; open retirements become dormant, evaluators stop, run attribution stops. History stays. Native behaviour is unchanged. |
| An agent keeps proposing noise | Leave proposals unapproved (they expire after 24 h; 5 per agent per day) or reduce the agent's native permissions | Governance never grants anything by itself. |
| A governed hire should not happen | Reject the native hire card, or save the policy (stale governed hires and every open card bound to them are rejected through the native lifecycle) | The worker stays pending until approved natively. If the post-save rejection fails, the save still succeeds and the rejection is retried when an owner opens the request list; do not approve the card meanwhile. |

## 5. Recovery troubleshooting

| Symptom | Likely cause | What to do |
| --- | --- | --- |
| Incident shows **reset unknown** | Provider gave no reset time, or a billing refusal (`insufficient_quota`) | Restore capacity or credentials, then use the native Retry on the task. Billing refusals never retry automatically. |
| Reset passed but no retry | Still inside the opted-in grace period, emergency stop on (`governance_recovery_stopped`), failure observed before an intervening stop, bounded-recovery daily limit reached (`governance_recovery_daily_limit`), owner cancelled the incident, or the task changed (cancelled, reassigned, completed). Without governance, native recovery retries on its own after the reset. | Check the stop and the bounded-recovery settings; check the incident's native recovery message; retry manually if appropriate. |
| Retry requested but no new run | Native admission refused (agent paused, budget hard stop, run already active, authority missing) | Open the task's run history; fix the native cause. Governance does not override admission. |
| Many agents waiting on one provider | Expected coalescing; spacing (`minSpacingSeconds`) throttles resumption | No action; widen `dailyLimit` only if the provider has capacity. Optional `jitterSeconds` spreads resumption further. |
| Not requested: `governance_recovery_agent_excluded`, `governance_recovery_class_excluded`, `governance_recovery_attempts_exhausted` or `governance_recovery_expired` | The optional recovery configuration refused it (agent excluded, failure class not allowed, attempt cap reached, failure older than `maxRecoveryAgeHours`). The incident row shows the predicted decision and policy delay beforehand. | Use the native Retry on the task if appropriate, or change the `recovery` fields. |
| Uncertain side effects of the failed run | Native settlement marks ambiguous work | Reconcile manually, then use native Retry. Governance never replays blindly. |

## 6. Undo and rollback procedures

| Change | Undo |
| --- | --- |
| Routine pause, resume or schedule | Restore the routine revision shown on the request (`preRevisionId`) with `POST /api/routines/{id}/revisions/{revisionId}/restore`. Restore re-applies the full snapshot; check for newer revisions first. |
| Model or skills change | Native agent config rollback to the request's `preRevisionId` (`POST /api/agents/{id}/config-revisions/{revisionId}/rollback`). Governance guaranteed at apply time that this revision equals the previous live configuration; check that nothing changed since. |
| Experiment | Apply the rollback recommendation, or **Stop experiment** (a rollback recommendation follows). If it says **Rollback halted**, fix the agent natively from its configuration history. |
| Soft retirement | **Reinstate** on the retirement row (works in every mode). Routines changed in the meantime stay paused and are listed. |
| Task transfer | Transfer back natively (no automatic undo). |
| Governed hire | Before activation: reject the native hire card. After activation: native pause/terminate by the Board (governance never terminates). |
| Promoted lesson | Supersede it (API `POST …/lessons/{lessonId}/supersede`); while Disabled, restore the previous skill version natively. |
| Policy | Save a new revision with the old values (revisions are append-only). |

## 7. Upgrade, downgrade and disable

- **Upgrade:** run the normal Paperclip upgrade. Governance migrations are `0515` to `0523`. They create seven governance tables (`governance_policy_revisions` `0515`, `governance_requests` `0516`, `governance_objectives` `0517`, `governance_agent_retirements` `0519`, `governance_experiments` `0520`, `governance_lessons` `0521`, `governance_notifications` `0522`). `0518` and `0520` also add columns to `governance_requests` and relax four of its NOT NULL constraints (`issue_id`, `source_run_id`, `incident_id`, `requester_run_id`). `0523` adds four nullable columns to `governance_objectives` (`priority`, `success_criteria`, `stop_criteria`, `budget_cents`). No migration writes rows for existing companies. There is no backfill and no automatic enablement. The bundled `paperclip-governance` skill appears read-only in every company's skills library after the upgrade, but no agent receives it until someone selects it for that agent.
- **Disable without downgrade:** set mode **Disabled**. This is the supported way to switch governance off.
- **Migrations are forward-only.** There are no down migrations, and Paperclip has no command that reverses `0515`–`0523`. A downgrade leaves the governance tables, columns and audit rows on disk. Older releases ignore them. Do not drop the tables or columns by hand: native rows never reference them, but the activity log, native approval cards and agent config revisions created by governance keep their ids. Take a database backup before upgrading if you might need to go back. The only full rollback is restoring that backup, and it also discards native work done since the backup.
- **Downgrade:** first close running experiments (keep or roll back), let open requests expire or save the policy to close them, and reinstate retirements you want lifted. Close or let expire every request that is not a recovery cancellation (null `issue_id`), because an older release may assume `issue_id` is set. Older releases ignore the governance tables and columns. Open retirements and the owner stop are then no longer enforced, system requests are unknown to them, owner notifications stop, and the `governance-lessons` skill stays as an ordinary managed skill. The bundled-skill import only inserts and updates rows, so the stored `paperclip-governance` row also stays in each company library. This behaviour has not been tested against an older release. Before downgrading, remove `paperclipai/paperclip/paperclip-governance` from every agent that selected it, because the older release does not ship its `skills/` folder. Runs keep a `paperclipRunAttribution` key in `contextSnapshot`, which older releases ignore. An older release ignores the `0523` objective columns, so objective priority, criteria and budget stop applying. The stored policy revision is parsed with a strict schema, so before downgrading save a revision without the policy fields the older release does not know (for example `requestKinds`, the H2 `recovery` fields, `requiredCoverage`); otherwise the older release may refuse to read the policy (derived from the strict parse in `policy.ts`, not tested against an older release).
- **Retention.** Governance keeps lessons, owner notifications, requests, revisions and audit rows without a time limit; there is no purge job and no route deletes them. Resolved notifications stay as rows and are reused when the same condition recurs. If you need to remove old rows, do it with a database job you own, after a backup, and never delete rows that native approvals, config revisions or activity entries still reference by id.
- **Never** run `paperclipai update` against a customised live deployment; follow your deployment's own update procedure.

## 8. Verification commands (developers)

Run from the repository root unless noted. All server suites use a disposable embedded PostgreSQL; no provider is contacted.

```sh
cd server && npx vitest run src/__tests__/governance- src/__tests__/openapi-routes.test.ts \
  src/services/native-runtime/runner-api-reference.test.ts \
  src/services/native-runtime/native-provider-limit-cooldown.integration \
  src/__tests__/recovery-deadline-acceptance.test.ts   # skipped without its external _test database (L8)
cd server && npx vitest run src/services/task-retry.test.ts   # native suite of the patched Retry admission (H2)
cd ui && npx vitest run src/components/Governance   # jsdom component tests
pnpm --filter @paperclipai/shared typecheck
pnpm --filter @paperclipai/server typecheck
pnpm --filter @paperclipai/ui typecheck
pnpm --filter @paperclipai/db build        # after schema changes
node tests/runner-e2e/source-sdk-public-inputs.mjs $(git rev-parse HEAD) --check   # after commit
```

Committed browser end-to-end test of the owner controls (`tests/e2e/governance.spec.ts`, Playwright). The repo's e2e config boots its own throwaway local-trusted server on port 3199 (`PAPERCLIP_E2E_PORT`) with a temporary `PAPERCLIP_HOME` and a disposable embedded PostgreSQL, never reuses a running server, and removes both at exit; before inserting any row the spec checks (`tests/e2e/helpers/governance-disposable-db.ts`, unit-tested by `server/src/__tests__/governance-e2e-db-guard.test.ts`) that the server config is the temporary `<tmpdir>/paperclip-e2e-home-*/instances/playwright-e2e/config.json` written for this run, that it describes the local-trusted loopback server on the e2e port, that its database is the embedded loopback cluster, and that the database contains the company the spec just created through the API at that port; otherwise it refuses to seed. It never touches the live service on 3100.

```sh
# From the repository root. Builds the UI into server/ui-dist first (about 1 minute).
npx playwright test --config tests/e2e/playwright.config.ts tests/e2e/governance.spec.ts
# Reuse an existing server/ui-dist build, and use the installed Chrome instead of the bundled Chromium:
PAPERCLIP_E2E_SKIP_UI_BUILD=1 PAPERCLIP_PLAYWRIGHT_CHANNEL=chrome \
  npx playwright test --config tests/e2e/playwright.config.ts tests/e2e/governance.spec.ts
```

If Playwright reports a missing browser executable, run `npx playwright install chromium` once or set `PAPERCLIP_PLAYWRIGHT_CHANNEL=chrome`. The spec runs in the default e2e lane (`pnpm test:e2e`, CI `e2e.yml` shards) as a parallel-safe spec. Failure screenshots and the HTML report go to `tests/e2e/test-results/` and `tests/e2e/playwright-report/` (git-ignored). What it covers is listed in [progress.md](progress.md#committed-ui-end-to-end-test-g4-deliverable-4).

Browser smoke of the settings sections: never point it at a live service or a real data directory. Start a throwaway instance with the e2e bootstrap, for example `TMPDIR=<scratch>/tmp PORT=3197 PAPERCLIP_HOME=<scratch>/home PAPERCLIP_INSTANCE_ID=govsmoke PAPERCLIP_CONFIG=<scratch>/home/instances/govsmoke/config.json PAPERCLIP_DEPLOYMENT_MODE=local_trusted PAPERCLIP_BIND=loopback PAPERCLIP_UI_DEV_MIDDLEWARE=true PAPERCLIP_E2E_BUILD_UI=0 HEARTBEAT_SCHEDULER_ENABLED=false node cli/node_modules/tsx/dist/cli.mjs tests/e2e/start-e2e-server.ts` (any `PAPERCLIP_*_SECRET` you set must be at least 32 characters), seed a company through the public API, open `http://127.0.0.1:3197/<PREFIX>/company/settings`, and stop it with SIGTERM (the embedded database and its data directory are removed). The last run and its findings are in [progress.md](progress.md#browser-smoke-f4-phase-25-settings-sections).

Acceptance traceability (spec section 15, every criterion mapped to a test or a recorded limitation): [acceptance-traceability.md](acceptance-traceability.md). The shared agent skill's drift guard: `cd server && npx vitest run src/__tests__/governance-skill.test.ts`. It also runs in the `governance-` selection above. Edit `skills/paperclip-governance/SKILL.md` together with the shared schemas or the agent routes, otherwise this test fails.

The demonstration suite alone: `cd server && npx vitest run src/__tests__/governance-demonstration.integration.test.ts`. Log lines such as `CONNECTION_ENDED`, `queued heartbeat execution failed` or a failed `agent_instruction_working_copies` query after the suite finishes come from native wakes that run after the test database closed; they do not fail the suite.
