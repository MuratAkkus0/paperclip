# ADR 001 — Extend native recovery

## Context

The fork already has two provider limit recovery workflows. Before dispatch, heartbeat uses the native retry schedule. After a provider-backed failure, the native executor records a run-scoped hold and signals the provider deadline owner. On restart the owner reconstructs deadlines from persisted recovery actions.

The task Retry service writes its intent under an issue row lock. It checks the observed run, coalesces with active intent, preserves native runtime and remote workspace evidence, and records the request and its attribution. Admission subsequently reevaluates the accountable user's authority and native execution readiness. The public route also enforces company and issue access. Automated recovery already has a distinct system audit actor.

## Decision

Use native recovery as the Runtime Recovery Manager's execution adapter. An opted-in governance policy may impose stricter controls on its own actions, while disabled governance leaves baseline recovery intact. Use native holds, retry receipts and live run state as the recovery dashboard's evidence. Keep recovery cases without a safe native path pending human review.

Use tenant-scoped plugin extension points for UI and tools where they can express the actual authority. Keep operator decisions at native authenticated boundaries. Ordinary plugin events can inform reconciliation and planning. Durable execution must be driven by native commit notifications and persisted obligations. Use the existing scheduler. Share provider deadlines and retry keys across instances.

```mermaid
flowchart LR
  Agent --> Gateway[Native tool gateway]
  Owner --> Board[Authenticated Board]
  Gateway --> Policy[Governance policy and requests]
  Board --> Policy
  Runner --> Hold[Native provider-limit hold]
  Hold --> Scheduler[Native deadline owner]
  Scheduler --> Retry[Native Task Retry]
  Retry --> Admission[Native execution admission]
  Hold --> Evidence[Governance evidence]
  Retry --> Evidence
  Evidence --> Board
```

## Upgrade and risk

Start with characterization tests and no schema changes. Future governance records should be additive, indexed by company and keyed to authoritative native entities. An absent policy row means Disabled, with no migration write to existing companies. Persist immutable revisions and use foreground owner identity. Re-check the current revision and emergency stop where write authority and the effect can share a transaction.

Read the effective authority and retry state again at execution. Avoid generic plugin mutation or approval powers. Native retry intentionally covers more than governance's eventual allowlist. Disabling governance alone cannot remove existing native behavior. An explicit recovery override, if added, belongs with the native deadline owner and needs tests for already queued work and stale authorization. A provider settlement proves the turn ended. Additional native recovery evidence is required before executing a continuation.

An ordinary plugin cron declaration is durable scheduling support for that plugin. It does not replace the scoped provider deadline queue, and it does not provide an API for creating individual transactional recovery obligations.
