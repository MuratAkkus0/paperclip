import { Link } from "react-router-dom";
import type { GovernanceRequest } from "@paperclipai/shared";

/** Impact plan of an applied soft retirement or reinstatement, rendered from the request result. */
export function GovernanceRetirementResult({ item, companyPrefix }: { item: GovernanceRequest; companyPrefix: string }) {
  const result = item.result as Record<string, unknown> | null;
  if (!result) return null;
  if (item.action === "agent_soft_retire") {
    const open = result.openIssues as { total: number; byStatus: Record<string, { count: number; issueIds: string[]; truncated: boolean }> } | undefined;
    const paused = (result.routinesPaused as Array<{ routineId: string }> | undefined) ?? [];
    return (
      <div className="w-full text-xs text-muted-foreground">
        <div>{open?.total ?? 0} open {(open?.total ?? 0) === 1 ? "task stays" : "tasks stay"} with the agent to finish. Nothing was reassigned.</div>
        {open && Object.entries(open.byStatus).filter(([, entry]) => entry.count > 0).map(([status, entry]) => (
          <div key={status}>
            {status.replaceAll("_", " ")}: {entry.count}{" "}
            {entry.issueIds.map((id, index) => (
              <span key={id}>{index > 0 && ", "}<Link className="underline" to={`/${companyPrefix}/issues/${id}`}>{id.slice(0, 8)}</Link></span>
            ))}
            {entry.truncated && " and more"}
          </div>
        ))}
        <div>
          {paused.length ? "Routines paused: " : "No active routines to pause."}
          {paused.map((routine, index) => (
            <span key={routine.routineId}>{index > 0 && ", "}
              <Link className="underline" to={`/${companyPrefix}/routines/${routine.routineId}`}>{routine.routineId.slice(0, 8)}</Link>
            </span>
          ))}
        </div>
      </div>
    );
  }
  if (item.action === "agent_reinstate") {
    const restored = (result.routinesRestored as Array<{ routineId: string }> | undefined) ?? [];
    const skipped = (result.routinesSkipped as Array<{ routineId: string; reason: string }> | undefined) ?? [];
    return (
      <div className="w-full text-xs text-muted-foreground">
        <div>New assignments are open again. {restored.length} routines resumed with schedules recomputed from now.</div>
        {skipped.length > 0 && (
          <div>
            Not resumed (changed since retirement or not assignable):{" "}
            {skipped.map((routine, index) => (
              <span key={routine.routineId}>{index > 0 && ", "}
                <Link className="underline" to={`/${companyPrefix}/routines/${routine.routineId}`}>{routine.routineId.slice(0, 8)}</Link>
                {` (${routine.reason.replaceAll("_", " ")})`}
              </span>
            ))}
          </div>
        )}
      </div>
    );
  }
  return null;
}

/** Before and after values of an agent model or skills change, with the native revisions once applied. */
export function GovernanceAgentChange({ item, companyPrefix }: { item: GovernanceRequest; companyPrefix: string }) {
  const params = item.params as Record<string, unknown>;
  const result = item.result as Record<string, unknown> | null;
  const skills = (value: unknown) => Array.isArray(value) ? (value.length ? value.join(", ") : "none") : "native default selection";
  const before = item.action === "agent_set_model"
    ? String(params.expectedModel ?? "adapter default") : skills(params.previousSkills);
  const after = item.action === "agent_set_model" ? String(params.model ?? "") : skills(params.desiredSkills);
  const sync = result?.adapterSync as { status?: string } | undefined;
  return (
    <div className="w-full text-xs text-muted-foreground">
      <div>
        {item.action === "agent_set_model" ? "Model" : "Skills"}: <span className="font-mono">{before}</span> {"->"}{" "}
        <span className="font-mono">{after}</span>
      </div>
      {typeof params.reason === "string" && <div>Reason: {params.reason}</div>}
      {item.state === "succeeded" && item.preRevisionId && (
        <div>
          To undo, roll back to revision <span className="font-mono">{item.preRevisionId.slice(0, 8)}</span> in the{" "}
          <Link className="underline" to={`/${companyPrefix}/agents/${item.target.id}`}>agent's configuration history</Link>.
          Rollback restores that revision's whole saved configuration (budget, manager and runtime settings included), so check that
          no newer revision exists and nothing changed since the change was applied.
        </div>
      )}
      {sync?.status === "deferred" && <div>Skills are prepared at the agent's next run; sync now from the agent's skills page if needed.</div>}
    </div>
  );
}

/** A governed hire: the bound request, then the created pending agent and its native hire approval once applied. */
export function GovernanceWorkerHire({ item, companyPrefix }: { item: GovernanceRequest; companyPrefix: string }) {
  const params = item.params as Record<string, unknown>;
  const result = item.result as Record<string, unknown> | null;
  const skills = Array.isArray(params.desiredSkills) && params.desiredSkills.length ? params.desiredSkills.join(", ") : "none";
  const withdrawn = result?.withdrawn as { reason?: string } | undefined;
  return (
    <div className="w-full text-xs text-muted-foreground">
      <div>
        Worker: <span className="font-mono">{String(params.name ?? "")}</span> ({String(params.role ?? "")}, {String(params.adapterType ?? "")},{" "}
        <span className="font-mono">{String(params.model ?? "")}</span>), skills {skills}, budget {String(params.budgetMonthlyCents ?? "")} cents per month.
      </div>
      {typeof params.reason === "string" && <div>Reason: {params.reason}</div>}
      {item.state === "succeeded" && typeof result?.agentId === "string" && (
        <div>
          Created <Link className="underline" to={`/${companyPrefix}/agents/${result.agentId}`}>pending approval</Link> with hiring disabled and no timer
          heartbeat. It activates when its native hire request is approved (by you, or for you when you made hiring automatic in the policy), which also sets the budget hard stop.
        </div>
      )}
      {withdrawn && <div>The native hire was rejected because the governance policy changed before it was approved.</div>}
    </div>
  );
}

