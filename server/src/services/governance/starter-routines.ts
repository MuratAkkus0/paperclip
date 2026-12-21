import { and, eq, inArray, ne } from "drizzle-orm";
import { routines, userWorkspacePreferences, type Db } from "@paperclipai/db";
import {
  createRoutineSchema,
  GOVERNANCE_STARTER_ROUTINE_KEYS,
  type GovernanceStarterRoutine,
  type GovernanceStarterRoutineInstall,
  type GovernanceStarterRoutineInstalled,
  type GovernanceStarterRoutineKey,
} from "@paperclipai/shared";
import { logActivity } from "../activity-log.js";
import { routineService } from "../routines.js";

export const GOVERNANCE_STARTER_ORIGIN = "governance_starter";
export const GOVERNANCE_STARTER_DEFAULT_TIMEZONE = "Europe/Berlin";

type Template = Pick<GovernanceStarterRoutine, "key" | "title" | "description" | "cronExpression" |
  "concurrencyPolicy" | "catchUpPolicy" | "activityGatePolicy">;

/**
 * Static catalog. Prompts contain no template variables, so schedule triggers
 * accept them. Cron times avoid local 01:00-03:59, where DST transitions skip
 * or repeat wall-clock minutes. `skip_missed` prevents a backfill burst.
 */
export const GOVERNANCE_STARTER_TEMPLATES: readonly Template[] = [
  {
    key: "daily_strategy", title: "Daily strategy check",
    description: "Review the company's active goals, open work and blockers. Choose at most three priorities for today, " +
      "state why each matters and what evidence will show progress. Do not create duplicate work; update existing tasks where possible.",
    cronExpression: "30 8 * * 1-5", concurrencyPolicy: "skip_if_active", catchUpPolicy: "skip_missed", activityGatePolicy: "always",
  },
  {
    key: "opportunity_discovery", title: "Opportunity discovery",
    description: "Look for one concrete opportunity that advances an active goal: a quick win, a removable blocker or an unmet need. " +
      "Describe it with expected value, effort and risk. Propose it as a task only if no similar open task exists.",
    cronExpression: "0 10 * * 1,3,5", concurrencyPolicy: "skip_if_active", catchUpPolicy: "skip_missed", activityGatePolicy: "always",
  },
  {
    key: "daily_summary", title: "Daily summary",
    description: "Summarize what changed today: completed work, new blockers, decisions waiting for the owner and notable costs. " +
      "Report unknown values as unknown. Keep it short and link the relevant tasks.",
    cronExpression: "0 18 * * 1-5", concurrencyPolicy: "skip_if_active", catchUpPolicy: "skip_missed",
    activityGatePolicy: "require_external_activity",
  },
  {
    key: "learning_reflection", title: "Learning reflection",
    description: "Review today's finished and failed work. Record at most one lesson that should change how work is done next time " +
      "through the governance agent-lessons endpoint, citing at least two tasks (issues, runs, documents or work products) and marking it " +
      "as an observed fact, hypothesis or interpretation. Never include secrets. If nothing new was learned, say so and stop.",
    cronExpression: "30 18 * * 1-5", concurrencyPolicy: "skip_if_active", catchUpPolicy: "skip_missed",
    activityGatePolicy: "require_external_activity",
  },
  {
    key: "weekly_optimization", title: "Weekly optimization review",
    description: "Review the last week's throughput, failures, cost and recurring blockers. Propose at most two reversible process " +
      "improvements with a measurable expected effect. Do not change agent configuration yourself.",
    cronExpression: "0 9 * * 1", concurrencyPolicy: "skip_if_active", catchUpPolicy: "skip_missed", activityGatePolicy: "always",
  },
  {
    key: "mission_continuity", title: "Mission continuity check",
    description: "Check that every active goal has open, assigned and unblocked work. For a goal without a next step, " +
      "create one bounded task with acceptance criteria or explain why none is needed.",
    cronExpression: "0 12 * * *", concurrencyPolicy: "coalesce_if_active", catchUpPolicy: "skip_missed", activityGatePolicy: "always",
  },
];

function validTimeZone(zone: string | null | undefined): zone is string {
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/** The owner's workspace time zone when valid, else Europe/Berlin. */
export async function resolveStarterTimeZone(db: Db, userId: string) {
  const [preference] = await db.select({ timeZone: userWorkspacePreferences.timeZone }).from(userWorkspacePreferences)
    .where(eq(userWorkspacePreferences.userId, userId)).limit(1);
  return validTimeZone(preference?.timeZone)
    ? { timezone: preference!.timeZone!, timezoneSource: "owner_preference" as const }
    : { timezone: GOVERNANCE_STARTER_DEFAULT_TIMEZONE, timezoneSource: "default" as const };
}

export async function listGovernanceStarterRoutines(db: Db, companyId: string, userId: string): Promise<GovernanceStarterRoutine[]> {
  const zone = await resolveStarterTimeZone(db, userId);
  // Same rule as routineService.liveOriginIds (non-archived routine per origin), plus the routine id for links.
  const live = await db.select({ id: routines.id, originId: routines.originId, status: routines.status }).from(routines).where(and(
    eq(routines.companyId, companyId), eq(routines.originKind, GOVERNANCE_STARTER_ORIGIN),
    inArray(routines.originId, [...GOVERNANCE_STARTER_ROUTINE_KEYS]), ne(routines.status, "archived"),
  ));
  const byKey = new Map(live.map(row => [row.originId, row]));
  return GOVERNANCE_STARTER_TEMPLATES.map(template => {
    const routine = byKey.get(template.key);
    return { ...template, ...zone, installed: Boolean(routine), routineId: routine?.id ?? null, routineStatus: routine?.status ?? null };
  });
}

/**
 * Installs one template through the native routine service as a paused routine
 * with a disabled schedule trigger. Nothing is enabled. A second install of the
 * same template fails with the native 409 `routine_origin_exists`.
 */
export async function installGovernanceStarterRoutine(db: Db, input: GovernanceStarterRoutineInstall & {
  companyId: string; userId: string; key: GovernanceStarterRoutineKey;
}): Promise<GovernanceStarterRoutineInstalled> {
  const template = GOVERNANCE_STARTER_TEMPLATES.find(entry => entry.key === input.key)!;
  const { timezone } = await resolveStarterTimeZone(db, input.userId);
  const svc = routineService(db);
  const actor = { userId: input.userId, agentId: null, requester: null };
  const routine = await svc.create(input.companyId, createRoutineSchema.parse({
    title: template.title, description: template.description, status: "paused",
    assigneeAgentId: input.assigneeAgentId ?? null, goalId: input.goalId ?? null,
    concurrencyPolicy: template.concurrencyPolicy, catchUpPolicy: template.catchUpPolicy,
    activityGatePolicy: template.activityGatePolicy, activityGateScope: "company", variables: [],
  }), actor, { origin: { kind: GOVERNANCE_STARTER_ORIGIN, id: template.key } });
  let trigger;
  try {
    ({ trigger } = await svc.createTrigger(routine.id, {
      kind: "schedule", cronExpression: template.cronExpression, timezone, label: template.title, enabled: false,
    }, actor));
  } catch (error) {
    // Do not leave a half-installed template that blocks a retry through origin uniqueness.
    await svc.update(routine.id, { status: "archived" }, actor).catch(() => undefined);
    throw error;
  }
  await logActivity(db, {
    companyId: input.companyId, actorType: "user", actorId: input.userId,
    action: "governance.starter_routine_installed", entityType: "routine", entityId: routine.id,
    details: { templateKey: template.key, triggerId: trigger.id, timezone, status: "paused", triggerEnabled: false },
  });
  return { key: template.key, routineId: routine.id, triggerId: trigger.id, routineStatus: "paused", triggerEnabled: false, timezone };
}
