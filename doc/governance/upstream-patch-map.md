# Upstream patch map

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/native-runtime/native-provider-limit-cooldown.integration.test.ts` | Characterize real native recovery intent creation for the fork's five-hour limit wording, tenant scope, concurrent delivery and settled redelivery. | See [progress](progress.md). |
| `server/src/__tests__/plugin-sdk-testing.test.ts` | Exercise read-only worker wiring for SDK event, shutdown, job and tool context. | See [progress](progress.md). |
| `doc/governance/` | Record fork-specific decisions, verification and remaining delivery. | Review against current native contracts before rebasing. |

On rebase, recheck native `requestTaskRetry` and provider-limit hold generation before reapplying these changes. Re-run the listed test suites. Preserve the fork changes recorded in [progress](progress.md). In Phase 0 there is no production authorization, schema or runtime patch.

## Phase 1 increment

| Path | Rationale | Verification |
| --- | --- | --- |
| `packages/db/src/schema/governance_policy_revisions.ts`, migration 0515, and `packages/shared/src/governance.ts` | Add scoped, append-only owner policy revisions and Board API contracts. New companies and upgrades share the implicit disabled policy. | Migration generation, database build, embedded PostgreSQL route tests. |
| `server/src/routes/governance.ts`, `server/src/services/governance/`, app and OpenAPI registration | Authorize Board owners, read scoped native recovery evidence, serialize stops and cancel pending automatic retries. | Owner, agent, Board key, visibility, stale revision, cancellation and contract coverage. |
| `server/src/services/task-retry.ts`, `server/src/services/native-runtime/provider-limit-resume.ts` | Check the owner stop and pending hold at the native Retry commit boundary. Keep native idempotency, admission, attribution, runtime state and deadlines. | Provider integration and native task Retry tests. |
| `ui/src/components/GovernanceSettingsSection.tsx`, company settings and API client | Show owner policy controls and native recovery links in existing settings. | UI typecheck. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Refresh committed source identity for the shared contracts using the repo sync command. | Source pin verification. |

On rebase, generate the additive migration again only if the migration sequence changed. Keep the latest five Drizzle snapshots. Check the ordering of the company policy lock and issue Retry lock. Preserve the existing request key, and keep recovery cancellation synchronized with the native Retry receipt.

## Phase 1 request and recovery acceptance

| Path | Rationale | Verification |
| --- | --- | --- |
| `governance_requests`, migration 0516, shared request contracts | Bind one scoped agent proposal to a native approval, effective policy and source run. | Migration generation, database build and embedded PostgreSQL tests. |
| Governance routes, request service, and OpenAPI | Add run-bound API discovery, deduplication, and owner application through the real approval contract. | Native Board route and governance application integration. |
| Native Retry admission and governance policy | Serialize per-company recovery limits with Retry intent insertion. Reuse existing deadlines for grace and spacing. | Concurrent provider-limit fixtures and real heartbeat completion through a mock adapter. |
| Company settings | Select company mode, opt into bounded recovery, and navigate to or apply a native approval. | UI typecheck and isolated settings smoke. |

## Phase 2 objective planning

| Path | Rationale | Verification |
| --- | --- | --- |
| `governance_objectives`, migration 0517, shared objective contracts | Owner-configured planning bounds keyed to native Goals. | Migration checks, embedded PostgreSQL tests. |
| `server/src/services/governance/objectives.ts`, `objective-notifications.ts`, governance routes, OpenAPI | Event-driven evaluator and durable deadline owner. Creates and wakes planning work through native issue and assignment services. | `governance-objectives.integration.test.ts`. |
| `server/src/services/issues.ts`, `goals.ts`, `governance/policy.ts` | One-line transactional notifications when issue status or goal membership, goal status, or policy mode changes. No behavior change otherwise. | Issue and goal service suites. |
| `server/src/index.ts`, `delivery-work-notifications.ts` | Register the `governance-objectives` delivery queue with the same run gates as provider recovery. | Server typecheck, integration test with a real coordinator. |
| `ui/src/components/GovernanceObjectivesSection.tsx` | Owner objective form in governance settings. | UI typecheck. |

On rebase, keep the issue update notification inside the issue update transaction, and recheck that `queueIssueAssignmentWakeup` still skips `backlog` and records the issue ID in the wake payload.

## Phase 2 capabilities, summary and starter routines

| Path | Rationale | Verification |
| --- | --- | --- |
| `packages/shared/src/governance.ts`, `index.ts` | Capability, summary and starter routine contracts. | Shared typecheck, OpenAPI route test. |
| `server/src/services/governance/capabilities.ts`, `summary.ts`, `starter-routines.ts`, governance routes, OpenAPI | Read-only composition of native reads, and starter install through native routine service. No new table or migration. | `governance-phase2.integration.test.ts`, `openapi-routes.test.ts`. |
| `server/src/services/company-skills.ts` | Export `resolveAgentConfiguredModel` (adapter config model, then runtime config model) and use it in the private `snapshotAgentConfig`. Same behavior. | Server typecheck. |
| `ui/src/components/GovernancePhase2Sections.tsx`, `GovernanceSettingsSection.tsx`, `ui/src/api/governance.ts` | Capabilities table, owner summary and starter routine list in governance settings. | UI typecheck. No browser smoke yet. |
| `tests/runner-e2e/source-sdk-public-inputs.json` | Pins for the two changed shared files, set to their blob IDs. | Run the sync with `--check` after commit. |

On rebase, recheck that `parseHeartbeatPolicy`, `agentWakesOnItsOwn`, `costService.byAgent`/`summary`, `issueService.list` blocked attention, and `routineService.create`/`createTrigger` origin handling keep their contracts. Recheck whether upstream now recomputes `nextRunAt` when a routine is resumed; if so, the activation-order caveat in the README can be dropped.
