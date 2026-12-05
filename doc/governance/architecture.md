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
    OwnerRoutes["Owner routes<br/>policy, requests/apply, recovery,<br/>objectives, reads, lessons"]
    AgentRoutes["Agent routes<br/>agent-policy, agent-requests,<br/>agent-recovery, agent-lessons"]
  end

  subgraph Governance["server/src/services/governance/"]
    Policy["policy.ts<br/>immutable revisions, emergency stop"]
    Requests["requests.ts + request-kinds.ts<br/>per-kind registry, params hash,<br/>drift check, owner-only apply"]
    Kinds["Kind handlers<br/>routine, transfer, retirement,<br/>experiment, model/skills, hire, lesson"]
    Recovery["recovery.ts<br/>bounded provider recovery"]
    Objectives["objectives.ts<br/>event-driven planning"]
    Reads["capabilities, summary, performance,<br/>history, recommendations, coverage"]
    Experiments["experiments.ts<br/>deterministic evaluation"]
    Lessons["lessons.ts<br/>deterministic verification"]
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

  DB[("PostgreSQL<br/>governance_policy_revisions, governance_requests,<br/>governance_objectives, governance_agent_retirements,<br/>governance_experiments, governance_lessons")]

  Owner --> OwnerRoutes
  Agent --> AgentRoutes
  OwnerRoutes --> Policy
  OwnerRoutes --> Requests
  AgentRoutes --> Requests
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
  G->>G: policy mode, stop, proposer scope, target resolve, revision bind, params hash
  G->>N: create request_board_approval (payload binds id, params hash, target, revision, policy revision, expiry)
  O->>N: approve (agents get 403 natively)
  O->>G: POST requests/{id}/apply (same owner who approved)
  G->>G: company lock, policy revision, payload match, re-resolve target, revision drift check
  alt drift, expiry or policy change
    G->>N: cancel card (never an approval)
    G-->>O: 409, request closed
  else current
    G->>S: native mutation inside the governance transaction
    G->>G: store applyResult (pre/post revision), audit governance.request_applied
    G-->>O: 200 succeeded (repeat apply returns the same result)
  end
```

System decisions (experiment keep or rollback) skip the native card: they are filed with `origin: system`, state `awaiting_owner`, and only an owner session can apply them. `routine_pause` and pre-authorized `experiment_rollback` may apply at submit in Policy autonomy, under a daily cap, with a system actor on behalf of the owner who saved the policy.

## Durable work

| Work | Owner | Trigger | Restart behaviour |
| --- | --- | --- | --- |
| Provider-limit recovery | Native `registerProviderLimitResumeWork` deadline owner; governance check at the Retry intent transaction | Native hold with a reported reset | Persisted holds reconstructed; one Retry receipt per failed run |
| Objective planning | `registerGovernanceObjectiveWork` (`governance-objectives` queue) | Issue status, goal membership, goal status, objective or policy change | Pending deadlines reconstructed; still-todo planning task without a wake is woken once |
| Experiment evaluation | `registerGovernanceExperimentWork` (`governance-experiments` queue) | Experiment deadline, cost ceiling, policy save | Running experiments re-scheduled; decisions idempotent |

All three use the native delivery work coordinator and its `canRun` gates. None runs while governance is Disabled (recovery falls back to native behaviour).

## Where governance touches native code

See [upstream-patch-map.md](upstream-patch-map.md). The behavioural upstream patches are the retirement check in `agent-assignability.ts` and its callers (Phase 3B), the run attribution stamp in `heartbeat/session-preparation.ts` (Phase 4A), the owner stop at the Retry commit boundary (Phase 1) and the one-line notifications for objectives (Phase 2). Each is a no-op when governance is Disabled.
