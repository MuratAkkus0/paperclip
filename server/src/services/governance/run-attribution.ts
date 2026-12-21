import { desc, eq, sql } from "drizzle-orm";
import { governancePolicyRevisions, heartbeatRuns, type Db } from "@paperclipai/db";
import { logger } from "../../middleware/logger.js";

/** contextSnapshot key holding the configuration a run was prepared with. */
export const RUN_ATTRIBUTION_CONTEXT_KEY = "paperclipRunAttribution";

export type RunAttributionStamp = {
  v: 1;
  /** The run the stamp was written for; a retry that copied its parent's context carries another run's id. */
  runId: string;
  agentConfigRevisionId: string | null;
  configuredModel: string | null;
  instructionsContentHash: string | null;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

export function buildRunAttributionStamp(input: {
  runId: string; agentConfigRevisionId: string | null | undefined;
  configuredModel: string | null | undefined; instructionsContentHash: string | null | undefined;
}): RunAttributionStamp {
  return {
    v: 1, runId: input.runId, agentConfigRevisionId: input.agentConfigRevisionId ?? null,
    configuredModel: text(input.configuredModel), instructionsContentHash: text(input.instructionsContentHash),
  };
}

/**
 * Reads a stamp back from a run's contextSnapshot. Only a stamp written for this
 * same run counts; a copied parent stamp or a malformed value returns null.
 */
export function readRunAttributionStamp(contextSnapshot: unknown, runId: string): RunAttributionStamp | null {
  if (!contextSnapshot || typeof contextSnapshot !== "object" || Array.isArray(contextSnapshot)) return null;
  const raw = (contextSnapshot as Record<string, unknown>)[RUN_ATTRIBUTION_CONTEXT_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const stamp = raw as Record<string, unknown>;
  if (stamp.v !== 1 || stamp.runId !== runId) return null;
  const revision = stamp.agentConfigRevisionId;
  if (revision !== null && !(typeof revision === "string" && UUID_RE.test(revision))) return null;
  return {
    v: 1, runId, agentConfigRevisionId: revision as string | null,
    configuredModel: text(stamp.configuredModel), instructionsContentHash: text(stamp.instructionsContentHash),
  };
}

/**
 * Records which configuration revision, configured model and managed instructions
 * hash a run was prepared with. It sets the key on the in-memory context (later
 * native writes persist the whole context) and merges it into the stored snapshot.
 * Observability only: it never throws, and no native decision reads it.
 */
export async function stampRunAttribution(db: Db, context: Record<string, unknown>, stamp: RunAttributionStamp) {
  context[RUN_ATTRIBUTION_CONTEXT_KEY] = stamp;
  try {
    await db.update(heartbeatRuns).set({
      contextSnapshot: sql`coalesce(${heartbeatRuns.contextSnapshot}, '{}'::jsonb) || ${JSON.stringify({ [RUN_ATTRIBUTION_CONTEXT_KEY]: stamp })}::jsonb`,
    }).where(eq(heartbeatRuns.id, stamp.runId));
  } catch (err) {
    logger.warn({ err, runId: stamp.runId }, "failed to record run configuration attribution");
  }
}

/**
 * Governance mode of the company's latest policy revision; "disabled" when none exists.
 * Read directly (not through policy.ts) to keep the session-preparation import graph small.
 */
async function governanceMode(db: Pick<Db, "select">, companyId: string): Promise<string> {
  const [latest] = await db.select({ mode: sql<string | null>`${governancePolicyRevisions.policy} ->> 'mode'` })
    .from(governancePolicyRevisions).where(eq(governancePolicyRevisions.companyId, companyId))
    .orderBy(desc(governancePolicyRevisions.revision)).limit(1);
  return latest?.mode ?? "disabled";
}

/**
 * The session-preparation entry point: stamps the run only while the company's governance
 * mode is not disabled, so a disabled company keeps the native contextSnapshot and adapter
 * context unchanged (one indexed read per run, no write). Runs prepared while governance was
 * disabled are attributed by time (inferred). Never throws.
 */
export async function stampRunAttributionWhenGoverned(db: Db, companyId: string, context: Record<string, unknown>,
  stamp: RunAttributionStamp) {
  let mode: string;
  try {
    mode = await governanceMode(db, companyId);
  } catch (err) {
    logger.warn({ err, runId: stamp.runId }, "failed to read governance mode for run configuration attribution");
    return;
  }
  if (mode === "disabled") return;
  await stampRunAttribution(db, context, stamp);
}
