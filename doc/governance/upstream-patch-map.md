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
