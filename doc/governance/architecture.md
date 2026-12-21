# Governance architecture

Governance is a thin, company-scoped layer inside the Paperclip server. It owns policy, requests, a few governance tables and deterministic evaluators. Every effect on agents, tasks, routines, approvals, budgets and skills goes through the native service that already owns that effect. There is no separate service, queue, plugin process or LLM in the decision path.

## Components

```mermaid
flowchart TB
  subgraph Actors
    Owner["Company owner<br/>(Board session or local-trusted)"]
    Agent["Agent run<br/>(run-bound JWT)"]
    System["System actors<br/>(deadline owners, evaluators)"]
  end

  subgraph Routes["server/src/routes/governance.ts"]
    OwnerRoutes["Owner routes<br/>policy, policy/preview, revisions,<br/>requests/apply, recovery, objectives,<br/>reads, health, lessons"]
    AgentRoutes["Agent routes<br/>agent-policy, agent-requests,<br/>agent-requests/check, agent-capabilities,<br/>agent-metrics, agent-recovery, agent-lessons"]
  end

  subgraph Governance["server/src/services/governance/"]
    Policy["policy.ts + policy-preview.ts<br/>immutable revisions, emergency stop,<br/>reference checks, dry-run preview"]
    Requests["requests.ts + request-kinds.ts<br/>per-kind registry, requestKinds rules,<br/>params hash, drift check, owner-only apply"]
    CallerViews["caller-views.ts<br/>agent-scoped policy, capabilities, metrics"]
    Kinds["Kind handlers<br/>routine, transfer, retirement,<br/>experiment, model/skills, hire, lesson"]
    Recovery["recovery.ts + recovery-policy.ts<br/>bounded provider recovery,<br/>exclusions, classes, attempts, age,<br/>backoff and jitter"]
    Objectives["objectives.ts<br/>event-driven planning"]
    Reads["capabilities, summary, performance,<br/>history, recommendations, coverage"]
    Experiments["experiments.ts<br/>deterministic evaluation"]
    Lessons["lessons.ts<br/>deterministic verification"]
    Notifications["notifications.ts<br/>deduplicated owner notifications"]
  end

  subgraph Native["Native Paperclip services (unchanged contracts)"]
    Approvals["Approvals<br/>request_board_approval, hire_agent"]
    AgentSvc["Agent lifecycle<br/>updateAgentConfigurationInTransaction,<br/>config revisions, rollback, hire"]
    Routines["Routine service<br/>revisions, triggers, restore"]
    Issues["Issue service<br/>create, update, assignment wake"]
    Retry["Task Retry + provider deadline owner"]
    Skills["Company skills"]
    Budgets["Budgets (hard stops)"]
    Activity["activity_log (audit)"]
    Assign["agent-assignability<br/>(retirement check patch)"]
  end

  DB[("PostgreSQL<br/>governance_policy_revisions, governance_requests,<br/>governance_objectives, governance_agent_retirements,<br/>governance_experiments, governance_lessons,<br/>governance_notifications")]

  Owner --> OwnerRoutes
  Agent --> AgentRoutes
  OwnerRoutes --> Policy
  OwnerRoutes --> Requests
  AgentRoutes --> Requests
  AgentRoutes --> CallerViews
  Requests --> Kinds
  Requests -->|"native card, never a decision"| Approvals
  Owner -->|"approves natively"| Approvals
  Kinds --> AgentSvc
  Kinds --> Routines
  Kinds --> Issues
  Kinds --> Skills
  AgentSvc --> Budgets
  System --> Recovery
  System --> Objectives
  System --> Experiments
  System --> Notifications
  Notifications -.->|"read only checks"| Budgets
  Recovery --> Retry
  Objectives --> Issues
  Experiments -->|"system request, owner applies"| Requests
  Lessons --> Skills
  Reads -.->|"read only"| Native
  Governance --> Activity
  Governance --> DB
  Assign -->|"reads open retirement + mode"| DB
```

## Request lifecycle

```mermaid
sequenceDiagram
  participant A as Agent (proposer)
  participant G as Governance requests
  participant N as Native approvals
  participant O as Owner
  participant S as Native service
  A->>G: POST agent-requests (strict kind body, idempotencyKey)
  G->>G: policy mode, stop, requestKinds rule, proposer scope, target resolve, revision bind, params hash
  G->>N: create request_board_approval (payload binds id, params hash, target, revision, policy revision, expiry)
  O->>N: approve (agents get 403 natively)
  O->>G: POST requests/{id}/apply (same owner who approved)
  G->>G: company lock, policy revision, payload match, requestKinds rule, re-resolve target, revision drift check
  alt drift, expiry, policy change or kind switched off
    G->>N: cancel card (never an approval)
    G-->>O: 409, request closed
  else current
    G->>S: native mutation inside the governance transaction
    G->>G: store applyResult (pre/post revision), audit governance.request_applied
    G-->>O: 200 succeeded (repeat apply returns the same result)
  end
```

`POST agent-requests/check` runs the same admission (`admitGovernanceRequest`) in a transaction that always rolls back and answers one of the spec 5.1 outcomes. A submission refused at admission writes no request row (only the `governance.request_denied` audit). A native mutation that throws during apply rolls the whole apply back, so the request stays applicable until it expires. The mapping from the spec 5.3 states to the implemented states is in the [API reference](../../docs/api/governance.md#request-states-spec-53-mapping).

Per-kind rules (`policy.requestKinds`, I1) apply to agent-origin requests only: at submit and check (after the proposal gate, again under the company lock) and at apply (a kind switched off closes the request, a role mismatch refuses without closing).

System decisions (experiment keep or rollback) skip the native card: they are filed with `origin: system`, state `awaiting_owner`, and only an owner session can apply them. `routine_pause` and pre-authorized `experiment_rollback` may apply at submit in Policy autonomy, under a daily cap, with a system actor on behalf of the owner who saved the policy.

## Durable work

| Work | Owner | Trigger | Restart behaviour |
| --- | --- | --- | --- |
| Provider-limit recovery | Native `registerProviderLimitResumeWork` deadline owner; governance check at the Retry intent transaction | Native hold with a reported reset | Persisted holds reconstructed; one Retry receipt per failed run |
| Objective planning | `registerGovernanceObjectiveWork` (`governance-objectives` queue) | Issue status, goal membership, goal status, objective or policy change | Pending deadlines reconstructed; still-todo planning task without a wake is woken once |
| Experiment evaluation | `registerGovernanceExperimentWork` (`governance-experiments` queue) | Experiment deadline, cost ceiling, policy save | Running experiments re-scheduled; decisions idempotent |
| Owner notifications | `registerGovernanceNotificationWork` (`governance-notifications` queue) | Every 15 minutes per company with a policy revision, and after each policy save | Persisted observation start, last send and cooldown in `governance_notifications`; no resend on restart. Ten conditions, including the four I2 limit conditions with live re-checks (known objective spend; read-only native `getInvocationBlock` for the planner) and the `governance.hire_cap_refused` refusal rows (hourly dedupe under a transaction advisory lock, 25-hour lookback) |

All four use the native delivery work coordinator and its `canRun` gates. None runs while governance is Disabled (recovery falls back to native behaviour).

## Where governance touches native code

See [upstream-patch-map.md](upstream-patch-map.md). The behavioural upstream patches are the retirement check in `agent-assignability.ts` and its callers (Phase 3B), the run attribution stamp in `heartbeat/session-preparation.ts` (Phase 4A), the owner stop at the Retry commit boundary (Phase 1) and its H2 extension (`provider-limit-resume.ts` passes the failure class and the existing "in a row" attempt count through `task-retry.ts` to `assertProviderRecoveryEnabled`, which applies the optional recovery configuration in the same admission transaction), and the one-line notifications for objectives (Phase 2). Each is a no-op when governance is Disabled, and the H2 path is unchanged when the optional recovery fields are absent. H1 (agent routes, `caller-views.ts`), H3 (objective columns, `requiredCoverage`), H4 (onboarding, metrics), I1 (`requestKinds`) and I2 (limit notifications) add no behavioural upstream patch; H1 and I1 only add registrations and exports (`openapi.ts`, `packages/shared/src/index.ts`).

## Module map (fork-owned, `server/src/services/governance/`)

| Module | Role |
| --- | --- |
| `policy.ts`, `policy-preview.ts` | Revisions, reference checks (protected, excluded and coverage agents, catalog skills, request kinds), dry-run preview |
| `requests.ts`, `request-kinds.ts`, `request-kind-helpers.ts`, `request-invalidation.ts` | Submit, check, apply, closure; per-kind handlers in `*-kinds.ts` (routine/transfer, retirement, experiment, agent change, hire, lesson) |
| `caller-views.ts` | Agent-scoped `agent-policy`, `agent-capabilities`, `agent-metrics` (H1; I1 kind annotation) |
| `recovery.ts`, `recovery-policy.ts` | Recovery view and owner cancel; pure refusal and delay rules of the H2 configuration |
| `objectives.ts`, `objective-notifications.ts` | Event-driven planning; native event hooks |
| `retirement-state.ts`, `coverage.ts` | Soft retirement state, required coverage, coverage report |
| `performance.ts`, `run-attribution.ts`, `worker-runs.ts`, `experiments.ts`, `lessons.ts` | Measurement, experiments, lessons |
| `summary.ts`, `health.ts`, `history.ts`, `recommendations.ts`, `denials.ts`, `notifications.ts`, `display-sanitize.ts`, `capabilities.ts`, `starter-routines.ts`, `prepared.ts` | Owner reads, audit, notifications and helpers |

Heavy governance modules that native services reach are loaded with a lazy `import()` so that no static import closes a cycle (guarded by `server/src/__tests__/governance-import-cycle.test.ts`).
