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

# ADR 002 — Per-kind request registry bound to native approvals

## Context

Phase 1 had one request kind. Phases 3 to 5 needed routine changes, task transfer, retirement, experiments, model and skill changes, hires and lesson promotion, each with its own native target and revision marker.

## Decision

One `governance_requests` table and one registry (`request-kinds.ts`) with a handler per kind: strict input member, `resolveTarget`, `currentRevision`, deterministic approval text, `apply`, `reversible`, `autoApplicable` and an optional `prepare` step that reads slow native data (model discovery) before any lock. `paramsHash` is sha256 of the canonical JSON of action, target and params. The native `request_board_approval` payload binds request id, params hash, target, expected revision, policy revision and expiry. Apply requires the same owner who approved, the current policy revision, an exact payload match and an unchanged native revision; drift closes the request and withdraws the card with the native cancel (never an approval). Every policy save closes open requests. Automatic apply exists only for `routine_pause` and pre-authorized `experiment_rollback`, in Policy autonomy, under a daily company cap, with a system actor on behalf of an owner who is still active.

## Consequences

Governance never writes a native decision and never uses a system identity for an approval. Approval cards show ids, not names, because their text is generated from bound parameters only. Each new kind adds one OpenAPI union member, so `search_api` ranking has to be rechecked.

# ADR 003 — Soft retirement enforced at the native assignment check

## Decision

Retirement is a governance-owned row (`governance_agent_retirements`), not an agent status. The native `assertAssignableAgent` gains one indexed check that refuses new assignments to an agent with an open row while the policy mode is not `disabled`. Work the agent already holds stays allowed, and native continuations (execution-policy stage handoffs, confirmation returns, monitor recovery) pass a server-internal option that skips only this check for that exact agent. Observe keeps an already applied retirement in force; Disabled makes it dormant. Background sweeps skip a retiring agent instead of failing.

## Consequences

The upstream patch touches every native assignment site (listed in the patch map). Direct database writes and plugins that bypass the native check are not covered. Reinstatement is always possible through the owner's direct route.

# ADR 004 — Read-only measurement before any optimization

## Decision

The performance registry, history and recommendations are read-only and deterministic. Runs are attributed to a configuration revision by a stamp written at session preparation only while governance is enabled, otherwise by time. Unknown cost is `null`, never zero. A verified outcome needs evidence from someone other than the agent itself. Every rate carries a Wilson interval and a minimum sample. Before/after windows are split by time around the native change point and flagged `confounded` when anything else changed.

## Consequences

No LLM judges anything. Results can say "not conclusive" or "insufficient sample" and that is the expected answer for small companies.

# ADR 005 — Configuration changes through the native lifecycle update

## Decision

Experiments (Phase 4B) and model or skill changes (Phase 5A) write through the native `updateAgentConfiguration`, exposed to a caller transaction by a small upstream export `updateAgentConfigurationInTransaction`, with `expectedConfigurationRevision` and `recordRevision` (`source: governance:…`). Only `adapterConfig.model` and the skill preference change; harness, adapter, environment, AI connection, permissions and budget never do. The owner catalog `policy.experiments` (`allowedModels`, `allowedSkillKeys`) bounds both features; without it they are refused. A model must also be offered by the native adapter model list. Because native rollback restores a revision's whole snapshot, a model or skill proposal is refused unless the latest native revision equals the live configuration in every field. Experiment rollback restores only the changed keys and halts for review when someone else changed the agent. Governance runs no adapter skill sync; skills are prepared natively at the next run.

## Consequences

Undo is the native config-revision rollback. Agents with AI connection bindings, pinned skills or unrecorded drift are refused until saved natively.

# ADR 006 — Bounded worker creation as a bridge to the native hire

## Decision

`worker_hire` creates the worker through the native lifecycle hire inside the governance transaction, forced to `pending_approval` regardless of the company's approval setting, with `canCreateAgents: false`, timer heartbeat off and a positive budget no larger than the owner cap (a zero budget means "no cap" natively and is refused). A native `hire_agent` approval remains the activation gate; approving it sets the budget hard stop. Only `claude_local` and `gemini_local` are allowed because other adapters need route-only create logic. A stale governed hire is withdrawn with the native `rejectHire`, never an approval cancel.

## Consequences

A Board user can still edit and resubmit the native hire card; the coverage report lists such drift instead of preventing it. Default role skills and instructions bundles are not applied to governed hires.

# ADR 007 — Lessons promoted into one managed company skill

## Decision

Lessons live in a fork-owned table, are verified deterministically (two tasks, one independent signal), and reach agents only through promotion, an approval-gated kind that publishes a new version of the managed company skill `governance-lessons` through the native skill service. Supersede withdraws a promoted lesson in a new version, also under the emergency stop.

## Consequences

Promoted text is visible to every agent that uses the skill, including agents that cannot read the evidence tasks; the approval card says so.

# ADR 008 — Refused governance writes are audited; native approval decisions stay native

## Context

The spec (sections 12.3 and 15) requires that permission, policy and audit modification attempts are denied and audited. Governance routes returned 403/409/422 without an activity row. The native approve route accepts any Board actor with company access (session, Board API key with the key owner's `userId`, non-owner members) and is not governance code.

## Decision

Every governance write route wraps its handler: when it refuses with 403, 409 or 422, one append-only `activity_log` row `governance.request_denied` is written after the refused call ended (actor, attempt, target, status, reason, `details.code`, actor source, current policy revision). For most refusals the call rolled back, so the row is the only write; an apply refused because the request is expired, rejected, stale or from an older policy revision also closes the request and cancels its native card, and that closure commits first. Only callers that already passed native company access are recorded; a caller without access (an agent of another company, an authenticated non-member) is refused natively and never writes into another company's log. A local-trusted Board passes native company access for every company, so its refused attempt is recorded in the company it targeted. The write is best effort and never replaces the refusal. 400 schema errors and 404s are not recorded. The native approve route is not patched: approving a governance card stays native Board behaviour, and governance enforces the owner rule only at Apply (active owner in a session or local-trusted Board who decided the card). A governed `hire_agent` card is activated by the native approval alone.

## Consequences

No upstream file changes. Denial volume is bounded by the existing proposal caps and route authentication; agents with a running run can still produce denial rows by repeated refused calls (each one is a single small insert). Owners who want owner-only decisions on governance cards must limit Board membership and Board API keys; a governance-aware check on the native approve route remains optional work.

# ADR 009 — Shared governance skill delivered through the native bundled skill mechanism

## Context

Deliverable 3 of the spec asks for scoped agent tools and a shared governance skill. The agent tools already exist as HTTP routes that native Runner agents discover with `search_api` / `call_api`. Agents had no concise, factual guide to those routes, the proposal kinds, what is refused and that approvals are owner-only.

## Decision

Add `skills/paperclip-governance/SKILL.md` to the repo-root `skills/` bundle. The native bundled skill import (`ensureBundledSkills` in `company-skills.ts`) adds it to every company library as the read-only skill `paperclipai/paperclip/paperclip-governance`, and the server package already ships `skills/`. No code changes. The native mechanism has no conditional skills, so the skill is not tied to the governance mode. It is not one of the core or feedback skills delivered by default (`PAPERCLIP_CORE_SKILL_KEYS`, `PAPERCLIP_FEEDBACK_SKILL_KEYS`), so an agent receives it only when its desired skills name it: the owner enables it natively per agent, or through a governed `agent_set_skills` / `worker_hire` when the key is in the owner catalog. The skill opens with `GET …/governance/agent-policy` and tells the agent to stop on 403 (Disabled). `server/src/__tests__/governance-skill.test.ts` checks the skill against the shared schemas (every request kind with exactly its strict parameters, experiment metrics, guardrails, lesson fields, modes, request states, auto-apply kinds) and the OpenAPI catalog that `search_api` reads (every `agent-*` path and method and no other), checks that the runtime list includes the skill but never selects it by default and that `PAPERCLIP_CORE_SKILL_KEYS` does not contain it, and checks the spec section 9 rules: a rejected, expired or cancelled request is not re-proposed without new evidence, and agents never generate work merely to stay active.

## Consequences

With governance Disabled, every company library lists one more read-only bundled skill that no agent receives unless someone selects it. If an agent keeps the skill after governance is turned off, the skill tells it to stop and the routes return 403. A fully conditional skill would need a native patch to the bundled import, which this ADR does not make. Changing a request kind or an agent route breaks the test until the skill is updated.
