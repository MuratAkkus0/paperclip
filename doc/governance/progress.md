# AI-native governance implementation progress

## Phase 0 — Discovery and proof

- The specification was read in full. This ledger follows its phase gates.
- Checkout is `main` at `7b5e5df1a72cd21460a4de0eeb54e70ee5b4b5ce` with local upstream merge base `e2e22650854904c45aab5bdac780c347d5a09eb0`. The two dirty files are preserved. They strengthen ACPX classification for a hyphenated allowance such as Claude's five-hour window.
- Committed fork changes cover the default organization view, configured Codex host-folder grants, Claude setup-token short links, the local deployment script, and Graphify configuration. The main worktree is the verification artifact. The live deployment and its PostgreSQL instance are outside this work.
- Recorded the [capability matrix](capability-matrix.md), [ADR](adr.md), and [patch map](upstream-patch-map.md). Graphify helps identify boundaries. Source and tests establish behavior.
- Verification platform is macOS with Node v24.22.0 and pnpm 9.15.4. Server tests use their disposable embedded PostgreSQL fixtures and mocked/stored provider results.

| Check | Result |
| --- | --- |
| Root Vitest selection for plugin lifecycle delivery, scheduled work, dispatcher UUID, tenant isolation, issue scheduled Retry routes, and native provider cooldown | 6 files, 147 tests passed. The root config does not include the Runner project. |
| `pnpm --filter @paperclipai/paperclip-runner exec vitest run src/drivers/provider-failure.test.ts` | 15 passed, including the owner's existing five-hour classifier test. |
| `pnpm exec vitest run server/src/services/native-runtime/native-provider-limit-cooldown.integration.test.ts` | 6 passed. Mocked startup refusal at a five-hour allowance with Europe/Berlin time. No intent before reset, cross-company lookup rejected, two concurrent workers produce one durable retry and one system audit event. Redelivery after settlement does not enqueue again. |
| `pnpm --filter @paperclipai/server typecheck` | Passed before production changes. |
| `pnpm exec vitest run server/src/__tests__/plugin-sdk-testing.test.ts server/src/__tests__/tool-gateway-oauth-and-plugins.test.ts` | 2 files, 22 tests passed. SDK lifecycle uses the in-memory harness. The gateway tests exercise database-backed host behavior with a simulated worker. |

The five-hour proof stops at creation of the durable native Retry intent. Completion through a replacement provider run, recovery after process restart, and explicit owner stop policy require Phase 1 acceptance.

## Phase 1 — Owner policy and native recovery controls

Implemented in the first Phase 1 increment.

- Added immutable, company-scoped policy revisions with optimistic concurrency, strict schema validation and authenticated owner attribution. Existing companies start with implicit revision 0. No automatic enablement or migration backfill.
- Added the owner settings section and API for Disabled and Observe, policy history and task-scoped recovery evidence. The agent-policy read uses the authenticated, active run binding. It exposes the effective mode, revision and stop flag.
- Added a company emergency stop for new automatic post-failure provider Retries, plus authenticated per-incident cancellation. The stop check shares a transaction boundary with native Retry intent insertion. Clearing a stop does not rearm older failures. Cancel and native Retry are serialized using the task row lock.
- Retained native provider classification, reset deadlines, task Retry, durable receipts, coalescing and delivery. Native pre-dispatch waits and human Retry continue through their existing paths. Already committed native Retry intents continue through native admission and controls.
- Added the [operator runbook](README.md) and [API reference](../../docs/api/governance.md).

| Check | Result |
| --- | --- |
| `pnpm db:generate` and `pnpm --filter @paperclipai/db build` | Passed. Generated migration 0515, pruned one old snapshot per repository rules, and checked migration compatibility. |
| `pnpm --filter @paperclipai/ui typecheck` | Passed with the company settings view and cancellation. |
| `pnpm exec vitest run server/src/services/native-runtime/native-provider-limit-cooldown.integration.test.ts server/src/services/task-retry.test.ts server/src/__tests__/openapi-routes.test.ts` | 3 files, 193 tests passed on the final implementation. The worker reconstructed the persisted hold and handed off a single Retry intent to a simulated continuation owner. The suite also covers the active agent-policy binding and failures observed before and during a stop. |
| Chrome smoke on an isolated source server | Passed. Company had no governance row at startup. Enabled Observe through the UI, persisted the stop through reload, cleared the stop and disabled Observe. The API corroborated four revisions and a 403 for recovery while disabled. No model or provider calls. |
| `pnpm --filter @paperclipai/server typecheck` | Passed on the Phase 1 server and test layers. |
| `pnpm verify` against upstream and the original fork revision | Exit 2 for global CI inputs. Upstream comparison includes the fork's Claude settings. Fork comparison includes the new governance runbook. Focused checks ran. Broad CI was not run. |
| SDK source pin synchronization | Passed. Lock and runtime pins unchanged. |

The initial OpenAPI route coverage check reported the new route file missing from its mount registry. Registered the mount and reran the suite successfully. The verification launch helper initially found the user's existing default service. A uniquely named disposable instance avoided that collision, then the onboarding doctor reported a missing managed-install manifest. The documented `dev:once` path migrated the disposable database, but the Runner build required Cargo, which was absent. The isolated server ran directly from TypeScript with Vite dev middleware for the browser checks. The disposable HTTP process was stopped afterward. The existing live service was untouched.

Browser evidence resides under `/var/folders/gy/02s2wbvs54d058d1n8rdm_6m0000gn/T/paperclip-governance-live-proof-mdzhsjxp`. The smoke ran on macOS, Node v24.22.0, local-trusted Board authority, fresh embedded PostgreSQL and Chrome, against source revision `d7cf491c5781d00bb1595971ffcb088eed477499` plus local changes. See `governance-smoke.json` and `governance-trace.zip`. The browser only exercised the owner settings. Server tests cover incidents and the agent-policy boundary.

## Remaining work

- Phase 1 is open. The typed governance request and decision state machine, human approval flow, policy autonomy, and native plugin tool registrations are pending. The current agent transport is a scoped, read-only REST endpoint. The recovery controls cover native post-failure provider limits. Configurable grace and retry budgets, provider-wide resumption controls and separate opt-in governance recovery dispatch are pending. Completing a replacement provider run under a mocked provider through the assembled server remains unverified. There is no new machine Retry authority for failures without a safe native accountable-user path.
- Phase 2. Objective/mission mapping, bounded planning and capability registry.
- Phase 3. Reversible organization controls and approval integration.
- Phase 4. Performance, learning and a verified experiment with rollback.
- Phase 5. Bounded organizational evolution and full demonstration.
