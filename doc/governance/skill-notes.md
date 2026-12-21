# Shared governance skill (G5) — notes for the docs merge

Deliverable 3 ("scoped agent tools, shared governance skill"). Decision record: [ADR 009](adr.md#adr-009--shared-governance-skill-delivered-through-the-native-bundled-skill-mechanism).

## What was added

| File | Purpose |
| --- | --- |
| `skills/paperclip-governance/SKILL.md` (new) | Concise agent guide: discovery (`search_api` / `call_api`, run credentials), the six agent routes, what each mode allows, proposal rules (idempotency, `expected…` fields, 5 per 24 h, one open request per parameters, 24 h expiry, response states, refusal codes with 403/409/422 audited as `governance.request_denied`, a `rejected`/`expired`/`canceled` request is a decision not to be re-proposed without new evidence, no proposals/lessons/experiments/tasks merely to stay active (spec section 9)), every request kind with its parameters and proposer scope, provider recovery behaviour, experiment and lesson bodies, lesson text as untrusted data, and the "never" list (no approve/apply/simulated approval, no policy, permission, secret, budget, adapter, termination changes, no owner-only views). |
| `server/src/__tests__/governance-skill.test.ts` (new) | Drift guard, generated from the shared schemas: the kinds table equals `GOVERNANCE_REQUEST_ACTIONS`, and each row lists exactly the strict member's fields (`?` = optional, `action` and `idempotencyKey` excluded); experiment metrics, guardrail keys, candidate fields, lesson kinds, evidence types, lesson body and applicability fields, modes, request states and auto-apply kinds appear; the route table equals the `agent-*` paths and methods of the OpenAPI catalog (`buildOpenApiDocument()`, the source `search_api` reads), and every `governance/agent-*` name in `server/src/routes/governance.ts` is in that catalog; the decision-honoring, no-busywork and audit-status sentences are present; the runtime skill list contains `paperclipai/paperclip/paperclip-governance` but the default selection (no preference, or an explicit empty set) never includes it, and `PAPERCLIP_CORE_SKILL_KEYS` (onboarding seed, company-level default) does not contain it. |
| `server/src/__tests__/governance-phase4b.integration.test.ts` (one test added) | Pins the real `experiment_rollback` auto-apply rule: an agent's own rollback proposal applies at submit (origin `agent`, no native card) in Policy autonomy when `experiment_rollback` is pre-authorized and the candidate is still the latest revision. |
| `docs/api/governance.md` (two sentences) | Corrected: `experiment_rollback` auto-apply has no origin restriction (agent proposal or system decision), previously documented as "system decision only". |
| `doc/governance/adr.md` | ADR 009 appended. |

## Distribution and availability

- Mechanism: the repo-root `skills/` bundle. `ensureBundledSkills` (`server/src/services/company-skills.ts`) imports every folder there into each company library as `paperclip_bundled`, key `paperclipai/paperclip/<slug>`, read-only, folder "Paperclip Core". `scripts/release.sh` copies `skills/` into the server package. The same directory feeds the adapter runtime skill list (`readPaperclipRuntimeSkillEntries`).
- Conditional skills: the native mechanism has none (no per-skill condition or feature-flag field). Not patched. Availability is instead per-agent opt-in: the skill is not in `PAPERCLIP_CORE_SKILL_KEYS` (seeded for lead agents) or `PAPERCLIP_FEEDBACK_SKILL_KEYS` (always mounted for legacy adapters), so it reaches an agent only when that agent's `desiredSkills` names it. The owner enables it on the agent's native Skills tab, or through a governed `agent_set_skills` / `worker_hire` when `paperclipai/paperclip/paperclip-governance` is in `policy.experiments.allowedSkillKeys`.
- Disabled governance: the library lists one more read-only skill; no agent receives it unless selected; its first step (`GET …/agent-policy`) returns 403 and the skill says to stop. Native behaviour is otherwise unchanged.

## Upstream patch map entry (for the docs pass)

No upstream (native) file changed. Added files only: `skills/paperclip-governance/SKILL.md` lives in the upstream-managed `skills/` directory as a new folder; on rebase, recheck that `ensureBundledSkills` still imports every folder under `skills/`, that bundled keys stay `paperclipai/paperclip/<slug>`, and that the default selection (`resolveLegacyPaperclipDesiredSkillNames`, `PAPERCLIP_CORE_SKILL_KEYS`) does not start including every bundled skill.

## Check table (for progress.md)

| Check | Command | Result |
| --- | --- | --- |
| Skill drift guard | `cd server && npx vitest run src/__tests__/governance-skill.test.ts` | 5/5 passed. Mutation check: removing `expectedRevision` from the `lesson_promote` row fails the test. |
| Agent rollback auto-apply | `cd server && npx vitest run src/__tests__/governance-phase4b.integration.test.ts` | see the G5 report |
| Governance and related suites | see the G5 report | see the G5 report |

## Remaining work / limitations

- Not conditional on the governance mode (no native support); documented above.
- The skill's prose (proposer scope, refusal codes, recovery behaviour) is checked by review, not by the test; only kinds, parameters, enum values, routes and a few key sentences (decision honoring, no busywork, audited statuses) are checked.
- Open question for the owner: `experiment_rollback` auto-apply is not limited to system decisions. The skill and API docs now describe the code; if the owner wants it system-only, `autoApplyAllowed` needs an origin check (and the new phase4b test flips).
- Since H1, `GET …/agent-policy` shows each agent the owner catalog entries relevant to it: the models for its own adapter type, the catalog skill keys, and, when governed hiring is enabled, the hire caps with the catalog models of the allowed hire adapter types ([ADR 010](adr.md#adr-010--agent-tool-surface-spec-section-6-tool-names-and-section-51-outcomes-mapped-to-http-routes)). Models for other adapter types are not shown. The skill tells agents to propose only listed values (SKILL.md, Proposal rules).
