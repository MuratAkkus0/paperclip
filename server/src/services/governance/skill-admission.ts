/**
 * One answer to "may governance give these skills to an agent?", shared by agent_set_skills, experiment_start and
 * worker_hire. It applies after the owner catalog check (governanceCatalogAllowsSkill) and holds even when the
 * catalog allows every company skill, in a fixed order so the reason is deterministic:
 *
 * 1. reserved: connector skills, and for Paperclip Runner agents the runtime-managed operational skill.
 * 2. missing: not a skill of the company library.
 * 3. restricted: a skill from a restricted source, which needs native authorization.
 *
 * Only skills the agent does not hold yet are judged: a desired set replaces the whole set, so a skill the agent
 * already has natively must be allowed to stay, or a change would silently take it away.
 */
import { and, eq, inArray } from "drizzle-orm";
import { companySkills, type Db } from "@paperclipai/db";
import { PAPERCLIP_OPERATIONAL_SKILL_KEY } from "@paperclipai/adapter-utils/server-utils";
import { isConnectorSkill } from "../connector-runtime.js";

export type SkillRefusal = { reason: "reserved" | "missing" | "restricted"; keys: string[] };

export async function skillRefusal(tx: Pick<Db, "select">, companyId: string, adapterType: string, desired: string[],
  alreadyHeld: readonly string[] = []): Promise<SkillRefusal | null> {
  const keys = desired.filter(key => !alreadyHeld.includes(key));
  const reserved = keys.filter(key => isConnectorSkill(key)
    || (adapterType === "paperclip_runner" && key.trim().toLowerCase() === PAPERCLIP_OPERATIONAL_SKILL_KEY));
  if (reserved.length) return { reason: "reserved", keys: reserved };
  // Read the library directly: the native list call can write (bundled skill seeding).
  const found = keys.length ? await tx.select({ key: companySkills.key, accessSourceId: companySkills.accessSourceId }).from(companySkills)
    .where(and(eq(companySkills.companyId, companyId), inArray(companySkills.key, keys))) : [];
  const missing = keys.filter(key => !found.some(row => row.key === key));
  if (missing.length) return { reason: "missing", keys: missing };
  const restricted = found.filter(row => row.accessSourceId !== null).map(row => row.key);
  return restricted.length ? { reason: "restricted", keys: restricted } : null;
}
