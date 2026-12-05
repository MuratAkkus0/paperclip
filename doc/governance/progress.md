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

## Remaining work

- Phase 1. Owner-only governance settings and emergency stop, policy revisions, request lifecycle, agent tool and owner UI, and end-to-end recovery acceptance.
- Phase 2. Objective/mission mapping, bounded planning and capability registry.
- Phase 3. Reversible organization controls and approval integration.
- Phase 4. Performance, learning and a verified experiment with rollback.
- Phase 5. Bounded organizational evolution and full demonstration.
