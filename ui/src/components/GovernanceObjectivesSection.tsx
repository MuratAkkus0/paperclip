import { useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  GOVERNANCE_OBJECTIVE_CRITERIA_MAX, GOVERNANCE_OBJECTIVE_MAX_BUDGET_CENTS, GOVERNANCE_OBJECTIVE_PRIORITIES,
  type Agent, type GovernanceObjective, type GovernanceObjectiveInput,
} from "@paperclipai/shared";
import { agentsApi } from "@/api/agents";
import { goalsApi } from "@/api/goals";
import { governanceApi } from "@/api/governance";
import { describeError } from "@/api/errors";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { NativeSelect } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { queryKeys } from "@/lib/queryKeys";

const decisions: Record<string, string> = {
  policy_disabled: "Policy autonomy is paused or disabled.",
  company_inactive: "The company is inactive.",
  objective_inactive: "The goal is inactive or its target is met.",
  objective_deadline: "The objective deadline passed.",
  external_dependency: "Waiting for an external dependency.",
  awaiting_approval: "Waiting for approval.",
  budget: "Waiting for budget.",
  provider: "Waiting for provider capacity.",
  owner_paused: "Planning is paused by the owner.",
  planning_limit: "The objective reached its planning task limit for the last 24 hours.",
  owner_unavailable: "The recorded owner is unavailable.",
  planner_unavailable: "The selected planner is unavailable.",
  planning_pending: "The planning task is pending.",
  planning_running: "The planner is running.",
  work_blocked: "Existing work is blocked.",
  work_remaining: "Existing work remains.",
  no_new_progress: "Waiting for new objective evidence.",
  planning_cooldown: "Waiting for the planning cooldown.",
  native_budget_block: "Native budget controls are holding planning.",
  objective_budget_reached: "Known spend on this goal's tasks reached the objective budget.",
};

const priorityLabels: Record<(typeof GOVERNANCE_OBJECTIVE_PRIORITIES)[number], string> = {
  low: "Low", medium: "Medium", high: "High", critical: "Critical",
};

/** Blank form text clears an optional objective field (null). */
function optionalText(value: FormDataEntryValue | null) {
  const text = String(value ?? "").trim();
  return text ? text : null;
}

function localDeadline(iso?: string) {
  if (!iso) return "";
  const time = new Date(iso);
  return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

function ObjectiveForm({ objective, planners, pending, save }: {
  objective?: GovernanceObjective;
  planners: Agent[];
  pending: boolean;
  save: (input: GovernanceObjectiveInput) => void;
}) {
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const holdReason = String(data.get("holdReason"));
    save({
      expectedRevision: objective?.revision ?? 0,
      plannerAgentId: String(data.get("plannerAgentId")),
      metric: String(data.get("metric")),
      target: Number(data.get("target")),
      progress: Number(data.get("progress")),
      deadline: new Date(String(data.get("deadline"))).toISOString(),
      holdReason: (holdReason || null) as GovernanceObjectiveInput["holdReason"],
      cooldownMinutes: Number(data.get("cooldownMinutes")),
      maxPlanningTasks: Number(data.get("maxPlanningTasks")),
      priority: optionalText(data.get("priority")) as GovernanceObjectiveInput["priority"],
      successCriteria: optionalText(data.get("successCriteria")),
      stopCriteria: optionalText(data.get("stopCriteria")),
      budgetCents: optionalText(data.get("budgetCents")) === null ? null : Number(data.get("budgetCents")),
    });
  }

  return (
    <form className="flex flex-col gap-3" onSubmit={submit}>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="flex flex-col gap-1 text-sm">
          Planner
          <NativeSelect name="plannerAgentId" required defaultValue={objective?.plannerAgentId ?? ""}>
            <option value="">Select an agent</option>
            {planners.map(agent => <option key={agent.id} value={agent.id}>{agent.name}</option>)}
          </NativeSelect>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Metric
          <Input name="metric" required maxLength={120} defaultValue={objective?.metric} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Target
          <Input name="target" required type="number" step="any" min={0.000001} defaultValue={objective?.target} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Current progress
          <Input name="progress" required type="number" step="any" min={0} defaultValue={objective?.progress ?? 0} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Deadline
          <Input name="deadline" required type="datetime-local" defaultValue={localDeadline(objective?.deadline)} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Hold reason
          <NativeSelect name="holdReason" defaultValue={objective?.holdReason ?? ""}>
            <option value="">Ready for evaluation</option>
            <option value="external_dependency">External dependency</option>
            <option value="awaiting_approval">Awaiting approval</option>
            <option value="budget">Budget</option>
            <option value="provider">Provider</option>
            <option value="owner_paused">Paused by owner</option>
          </NativeSelect>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Cooldown in minutes
          <Input name="cooldownMinutes" required type="number" min={15} max={1440} defaultValue={objective?.cooldownMinutes ?? 60} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Planning tasks per 24 hours
          <Input name="maxPlanningTasks" required type="number" min={1} max={10} defaultValue={objective?.maxPlanningTasks ?? 1} />
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Priority
          <NativeSelect name="priority" defaultValue={objective?.priority ?? ""}>
            <option value="">Not set</option>
            {GOVERNANCE_OBJECTIVE_PRIORITIES.map(priority => <option key={priority} value={priority}>{priorityLabels[priority]}</option>)}
          </NativeSelect>
        </label>
        <label className="flex flex-col gap-1 text-sm">
          Budget in cents (optional)
          <Input name="budgetCents" type="number" step={1} min={1} max={GOVERNANCE_OBJECTIVE_MAX_BUDGET_CENTS}
            defaultValue={objective?.budgetCents ?? ""} />
        </label>
      </div>
      <label className="flex flex-col gap-1 text-sm">
        Success criteria (optional)
        <Textarea name="successCriteria" rows={2} maxLength={GOVERNANCE_OBJECTIVE_CRITERIA_MAX} defaultValue={objective?.successCriteria ?? ""} />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        Stop criteria (optional)
        <Textarea name="stopCriteria" rows={2} maxLength={GOVERNANCE_OBJECTIVE_CRITERIA_MAX} defaultValue={objective?.stopCriteria ?? ""} />
      </label>
      <p className="text-xs text-muted-foreground">
        Higher priority objectives are planned first when several are due. Planning waits when known spend on this goal&apos;s tasks
        reaches the budget; unpriced cost is not counted. The criteria are shown to the planner as quoted text in its planning task.
      </p>
      <div className="flex justify-end">
        <Button type="submit" size="sm" disabled={pending}>Save objective</Button>
      </div>
    </form>
  );
}

export function GovernanceObjectivesSection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const [goalId, setGoalId] = useState("");
  const client = useQueryClient();
  const key = ["governance", companyId, "objectives"];
  const objectives = useQuery({ queryKey: key, queryFn: () => governanceApi.objectives(companyId) });
  const goals = useQuery({ queryKey: queryKeys.goals.list(companyId), queryFn: () => goalsApi.list(companyId) });
  const planners = useQuery({
    queryKey: queryKeys.agents.list(companyId), queryFn: () => agentsApi.list(companyId), enabled: !!goalId,
  });
  const save = useMutation({
    mutationFn: ({ id, input }: { id: string; input: GovernanceObjectiveInput }) => governanceApi.saveObjective(companyId, id, input),
    onSuccess: () => client.invalidateQueries({ queryKey: key }),
  });
  const objective = objectives.data?.find(row => row.goalId === goalId);
  const error = objectives.error ?? goals.error ?? planners.error ?? save.error;
  return (
    <section className="flex flex-col gap-3" aria-label="Objective planning">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Objective planning</h3>
        <Button size="sm" variant="outline" type="button" onClick={() => void objectives.refetch()}>Refresh objectives</Button>
      </div>
      <p className="text-sm text-muted-foreground">In Policy autonomy, when an active objective has no remaining work, Paperclip assigns one planning task to the selected planner and wakes it.</p>
      {error && <p role="alert" className="text-sm text-destructive">{describeError(error).body}</p>}
      <label className="flex flex-col gap-1 text-sm">
        Goal
        <NativeSelect aria-label="Planning goal" value={goalId} onChange={event => setGoalId(event.target.value)}>
          <option value="">Select a goal</option>
          {goals.data?.map(goal => <option key={goal.id} value={goal.id}>{goal.title}</option>)}
        </NativeSelect>
      </label>
      {objective && (
        <div className="flex flex-wrap gap-2 text-sm text-muted-foreground">
          <span>{objective.planningCount} planning tasks created, at most {objective.maxPlanningTasks} per 24 hours</span>
          {objective.lastDecision && <span>{decisions[objective.lastDecision] ?? objective.lastDecision}</span>}
          {objective.budgetCents !== null && <span>Known spend {objective.spentCents ?? 0} of {objective.budgetCents} cents</span>}
          {objective.lastPlanningIssueId && <Link className="underline" to={`/${companyPrefix}/issues/${objective.lastPlanningIssueId}`}>View planning task</Link>}
        </div>
      )}
      {goalId && objectives.data && planners.data && (
        <ObjectiveForm key={`${goalId}:${objective?.revision ?? 0}`} objective={objective} planners={planners.data}
          pending={save.isPending} save={input => save.mutate({ id: goalId, input })} />
      )}
    </section>
  );
}
