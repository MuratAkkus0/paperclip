/**
 * Small helpers shared by the governance request kinds. Kept apart from the
 * registry so kind modules can import them without a runtime import cycle.
 */
import type { Db } from "@paperclipai/db";
import { forbidden } from "../../errors.js";
import { accessService } from "../access.js";
import type { ApplyBy, Transaction } from "./request-kinds.js";

export function routineActor(by: ApplyBy) {
  // A system apply records no user and no agent on the native revision. The
  // accountable owner is recorded in the governance audit, never as the actor.
  return by.type === "user" ? { userId: by.userId, agentId: null, runId: null } : { userId: null, agentId: null, runId: null };
}

export function auditActor(by: ApplyBy) {
  return by.type === "user"
    ? { actorType: "user" as const, actorId: by.userId }
    : { actorType: "system" as const, actorId: "governance-requests" };
}

/** Native route check `assertBoardCanAssignTasks`, re-run because the service skips it. */
export async function assertOwnerCanAssignTasks(tx: Transaction, companyId: string, by: ApplyBy) {
  if (by.type !== "user") return;
  if (by.actor.source === "local_implicit" || by.actor.isInstanceAdmin) return;
  const allowed = await accessService(tx as unknown as Db).canUser(companyId, by.userId, "tasks:assign");
  if (!allowed) throw forbidden("Missing permission: tasks:assign");
}
