import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  GOVERNANCE_AUTO_APPLY_KINDS, GOVERNANCE_EXPERIMENT_METRICS, GOVERNANCE_LESSON_EVIDENCE_TYPES, GOVERNANCE_LESSON_KINDS,
  GOVERNANCE_REQUEST_ACTIONS, governanceExperimentCandidateSchema, governanceExperimentGuardrailsSchema,
  governanceLessonApplicabilitySchema, governanceLessonInputSchema, governanceModeSchema, governanceRequestInputSchema,
  governanceRequestSchema,
} from "@paperclipai/shared";
import { readPaperclipRuntimeSkillEntries, resolveLegacyPaperclipDesiredSkillNames, resolvePaperclipDesiredSkillNames } from "@paperclipai/adapter-utils/server-utils";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import { buildOpenApiDocument } from "../routes/openapi.js";
import { PAPERCLIP_CORE_SKILL_KEYS } from "../services/company-skills.js";

/**
 * Keeps the bundled `paperclip-governance` skill (repo-root skills/) in step with the shared governance schemas and the
 * agent routes, so the skill never names a kind, parameter or route the server does not accept.
 */
const skillsRoot = fileURLToPath(new URL("../../../skills", import.meta.url));
const skill = readFileSync(`${skillsRoot}/paperclip-governance/SKILL.md`, "utf8");
const routes = readFileSync(fileURLToPath(new URL("../routes/governance.ts", import.meta.url)), "utf8");
const SKILL_KEY = "paperclipai/paperclip/paperclip-governance";

type Shape = Record<string, z.ZodType>;
const shapeOf = (schema: unknown) => (schema as { shape: Shape }).shape;
/** `name` for a required field, `name?` for one that accepts undefined. */
const fieldList = (shape: Shape, omit: string[] = []) => Object.keys(shape).filter(key => !omit.includes(key))
  .map(key => (shape[key]!.safeParse(undefined).success ? `${key}?` : key));
const backticked = (cell: string) => [...cell.matchAll(/`([^`]+)`/g)].map(match => match[1]!);

function kindRows() {
  const rows = new Map<string, string[]>();
  const section = skill.split("## Proposal kinds")[1]!.split("\n## ")[0]!;
  for (const line of section.split("\n")) {
    const cells = line.split("|").map(cell => cell.trim());
    const kind = /^`([a-z_]+)`$/.exec(cells[1] ?? "")?.[1];
    if (kind) rows.set(kind, backticked(cells[2]!));
  }
  return rows;
}

describe("paperclip-governance skill", () => {
  it("lists every request kind with exactly the parameters of its strict schema member", () => {
    const rows = kindRows();
    expect([...rows.keys()].sort()).toEqual([...GOVERNANCE_REQUEST_ACTIONS].sort());
    const members = governanceRequestInputSchema.options as unknown as Array<{ shape: Shape }>;
    expect(members).toHaveLength(GOVERNANCE_REQUEST_ACTIONS.length);
    for (const member of members) {
      const action = (member.shape.action as unknown as { value: string }).value;
      expect(member.shape.idempotencyKey, action).toBeDefined();
      expect(rows.get(action), action).toEqual(fieldList(member.shape, ["action", "idempotencyKey"]));
    }
  });

  it("names the nested experiment, lesson, mode and state values the schemas accept", () => {
    const text = (values: readonly string[]) => values.map(value => `\`${value}\``);
    for (const value of [
      ...text(GOVERNANCE_EXPERIMENT_METRICS), ...text(GOVERNANCE_LESSON_KINDS), ...text(GOVERNANCE_LESSON_EVIDENCE_TYPES),
      ...text(GOVERNANCE_AUTO_APPLY_KINDS), ...text(governanceModeSchema.options),
      ...text(governanceRequestSchema.shape.state.options),
      ...text(Object.keys(shapeOf(governanceExperimentGuardrailsSchema))),
    ]) expect(skill, value).toContain(value);
    expect(skill).toContain(`\`{ ${fieldList(shapeOf(governanceExperimentCandidateSchema)).join(", ")} }\``);
    expect(skill).toContain(`\`applicability { ${fieldList(shapeOf(governanceLessonApplicabilitySchema)).join(", ")} }\``);
    const lessonFields = fieldList(shapeOf(governanceLessonInputSchema));
    const lessonLine = skill.split("\n").find(line => line.startsWith("- A lesson body is"))!;
    for (const field of lessonFields) expect(lessonLine, field).toMatch(new RegExp(`\`${field.replace("?", "\\?")}[\` ]`));
  });

  it("names exactly the agent governance routes of the API catalog agents discover through search_api", () => {
    const tableRoutes = [...skill.matchAll(/^\| `([A-Z]+) …\/([a-z/-]+)(?:\?[^`]*)?` \|/gm)]
      .map(match => `${match[1]!.toLowerCase()} ${match[2]}`);
    const prefix = "/api/companies/{companyId}/governance/";
    const paths = buildOpenApiDocument().paths as Record<string, Record<string, unknown>>;
    const catalogRoutes = Object.entries(paths)
      .filter(([path]) => path.startsWith(`${prefix}agent-`))
      .flatMap(([path, methods]) => Object.keys(methods)
        .filter(method => ["get", "post", "put", "patch", "delete"].includes(method))
        .map(method => `${method} ${path.slice(prefix.length)}`));
    expect(catalogRoutes.length).toBeGreaterThan(0);
    // Every agent route mentioned in the governance router source (any method or form) is in the catalog.
    for (const name of new Set([...routes.matchAll(/governance\/(agent-[a-z-]+)/g)].map(match => match[1]!)))
      expect(catalogRoutes.some(route => route.endsWith(` ${name}`)), name).toBe(true);
    expect(tableRoutes.sort()).toEqual([...new Set(catalogRoutes)].sort());
  });

  it("tells agents to honor decisions and not to generate work to stay active (spec section 9)", () => {
    expect(skill).toMatch(/`rejected`, or that `expired` or was `canceled`, is a decision/);
    expect(skill).toMatch(/unless you have new evidence/);
    expect(skill).toMatch(/merely to stay active/);
    expect(skill).toMatch(/403, 409 and 422 refusals are audited as `governance\.request_denied`/);
    expect(skill).not.toMatch(/system `experiment_rollback`/);
  });

  it("is a bundled runtime skill that is never delivered by default", async () => {
    const entries = await readPaperclipRuntimeSkillEntries({}, import.meta.dirname, [skillsRoot]);
    expect(entries.map(entry => entry.key)).toContain(SKILL_KEY);
    expect(resolveLegacyPaperclipDesiredSkillNames({}, entries)).not.toContain(SKILL_KEY);
    expect(resolveLegacyPaperclipDesiredSkillNames({ paperclipSkillSync: { desiredSkills: [] } }, entries)).not.toContain(SKILL_KEY);
    expect(resolvePaperclipDesiredSkillNames({ paperclipSkillSync: { desiredSkills: [SKILL_KEY] } }, entries)).toEqual([SKILL_KEY]);
    // Not a core skill: onboarding seeds and the company-level default selection never include it.
    expect(PAPERCLIP_CORE_SKILL_KEYS as readonly string[]).not.toContain(SKILL_KEY);
  });
});
