# Upstream patch map

| Path | Rationale | Verification |
| --- | --- | --- |
| `server/src/services/native-runtime/native-provider-limit-cooldown.integration.test.ts` | Characterize real native recovery intent creation for the fork's five-hour limit wording, tenant scope, concurrent delivery and settled redelivery. | See [progress](progress.md). |
| `server/src/__tests__/plugin-sdk-testing.test.ts` | Exercise read-only worker wiring for SDK event, shutdown, job and tool context. | See [progress](progress.md). |
| `doc/governance/` | Record fork-specific decisions, verification and remaining delivery. | Review against current native contracts before rebasing. |

On rebase, recheck native `requestTaskRetry` and provider-limit hold generation before reapplying these changes. Re-run the listed test suites. Preserve the fork changes recorded in [progress](progress.md). In Phase 0 there is no production authorization, schema or runtime patch.
