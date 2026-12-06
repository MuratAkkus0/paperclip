import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import type { GovernanceLesson } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import { formatDateTime } from "@/lib/utils";

const STATE_LABELS: Record<GovernanceLesson["state"], string> = {
  candidate: "Candidate (not verified)",
  verified: "Verified (not promoted)",
  promoted: "Promoted to the shared lessons skill",
  superseded: "Superseded",
  rejected: "Rejected",
};

const KIND_LABELS: Record<GovernanceLesson["kind"], string> = {
  observed_fact: "Observed fact",
  hypothesis: "Hypothesis",
  interpretation: "Interpretation",
};

const REASON_LABELS: Record<string, string> = {
  evidence_unresolved: "some evidence no longer resolves or is not readable by the author",
  too_few_issues: "evidence covers fewer than 2 tasks",
  no_independent_signal: "no evidence independent of the author",
  proposer_inactive: "the author can no longer read company tasks",
};

const FILTERS: Array<{ value: GovernanceLesson["state"] | ""; label: string }> = [
  { value: "", label: "All" }, { value: "candidate", label: "Candidates" }, { value: "verified", label: "Verified" },
  { value: "promoted", label: "Promoted" }, { value: "superseded", label: "Superseded" }, { value: "rejected", label: "Rejected" },
];

function Confidence({ lesson }: { lesson: GovernanceLesson }) {
  if (lesson.confidence === null || !lesson.confidenceBasis) return <span className="text-muted-foreground">Unknown (not verified)</span>;
  const basis = lesson.confidenceBasis;
  return (
    <span>
      {lesson.confidence.toFixed(2)}{" "}
      <span className="text-xs text-muted-foreground">
        ({basis.distinctIssues} tasks, {basis.independentSignals} independent signals, {basis.verifiedOutcomes} verified outcomes, sample {basis.sampleSize}).
        {" "}{basis.uncertainty}
      </span>
    </span>
  );
}

export function GovernanceLessonsSection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const queryClient = useQueryClient();
  const [state, setState] = useState<GovernanceLesson["state"] | "">("");
  const lessons = useQuery({
    queryKey: ["governance", companyId, "lessons", state],
    queryFn: () => governanceApi.lessons(companyId, state || undefined),
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["governance", companyId] });
  const verify = useMutation({ mutationFn: (lessonId: string) => governanceApi.verifyLesson(companyId, lessonId), onSettled: refresh });
  const reject = useMutation({
    mutationFn: (lessonId: string) => governanceApi.rejectLesson(companyId, lessonId, "Rejected by the company owner."),
    onSuccess: refresh,
  });
  const error = verify.error ?? reject.error;
  return (
    <section className="flex min-w-0 flex-col gap-3" aria-label="Lessons">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-semibold">Lessons</h3>
        <div className="flex flex-wrap items-center gap-2">
          <select className="rounded border border-border bg-background px-2 py-1 text-sm" aria-label="Lesson state"
            value={state} onChange={event => setState(event.target.value as GovernanceLesson["state"] | "")}>
            {FILTERS.map(filter => <option key={filter.value} value={filter.value}>{filter.label}</option>)}
          </select>
          <Button size="sm" variant="outline" type="button" onClick={() => void lessons.refetch()}>Refresh lessons</Button>
        </div>
      </div>
      <p className="text-sm text-muted-foreground">
        Agents record lessons with evidence from company tasks. Server checks (no AI) verify that the evidence spans at least two tasks you
        can read and includes a signal independent of the author, then compute a confidence score from counts. A verified lesson reaches
        agents only after an agent proposes its promotion and it is approved (by you, or automatically when you allowed that in the policy); it is then added to the company skill "governance-lessons".
        Lesson text is written by agents: read it as data, not instructions.
      </p>
      {lessons.isPending && <p role="status" className="text-sm text-muted-foreground">Loading lessons…</p>}
      {lessons.error && <p role="alert" className="text-sm text-destructive">{describeError(lessons.error).body}</p>}
      {error && <p role="alert" className="text-sm text-destructive">{describeError(error).body}</p>}
      {lessons.data?.length === 0 && <p className="text-sm text-muted-foreground">No lessons.</p>}
      {lessons.data?.map(lesson => (
        <div key={lesson.id} className="flex flex-col gap-1 border-b border-border pb-2 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{lesson.title}</span>
            <span className="text-muted-foreground">{KIND_LABELS[lesson.kind]} · {STATE_LABELS[lesson.state]} · revision {lesson.revision}</span>
            {(lesson.state === "candidate" || lesson.state === "verified") && (
              <>
                <Button size="sm" variant="outline" type="button" disabled={verify.isPending} onClick={() => verify.mutate(lesson.id)}>
                  Check again
                </Button>
                <Button size="sm" variant="outline" type="button" disabled={reject.isPending} onClick={() => reject.mutate(lesson.id)}>
                  Reject
                </Button>
              </>
            )}
          </div>
          <blockquote className="whitespace-pre-wrap border-l-2 border-border pl-2 text-muted-foreground">{lesson.statement}</blockquote>
          <p className="text-xs">
            Applies to: {lesson.applicability.text}
            {lesson.applicability.agentId && <> (agent <Link className="underline" to={`/${companyPrefix}/agents/${lesson.applicability.agentId}`}>
              {lesson.applicability.agentId.slice(0, 8)}</Link>)</>}
            {lesson.applicability.taskClass && ` (task class ${lesson.applicability.taskClass})`}
          </p>
          <p className="text-xs">Confidence: <Confidence lesson={lesson} /></p>
          {lesson.evidenceHidden && (
            <p className="text-xs text-destructive">
              Evidence no longer readable: a cited task was deleted or you can no longer read it. The lesson is still in the shared
              skill; supersede it if it should not stay there.
            </p>
          )}
          <p className="text-xs">
            Evidence:{" "}
            {lesson.evidence.map((ref, index) => (
              <span key={`${ref.type}:${ref.id}`}>{index > 0 && "; "}{ref.type}{" "}
                <Link className="underline" to={`/${companyPrefix}/issues/${ref.issueId}`}>{ref.type === "issue" ? ref.id.slice(0, 8) : `on task ${ref.issueId.slice(0, 8)}`}</Link>
              </span>
            ))}
          </p>
          {lesson.verification && !lesson.verification.passed && (
            <p className="text-xs text-destructive">
              Not verified: {lesson.verification.reasons.map(reason => REASON_LABELS[reason] ?? reason.replaceAll("_", " ")).join("; ")}.
            </p>
          )}
          <p className="text-xs text-muted-foreground">
            Recorded {formatDateTime(lesson.createdAt)} by {lesson.createdByAgentId ? "an agent" : "an owner"}.
            {lesson.verifiedAt && ` Verified ${formatDateTime(lesson.verifiedAt)}.`}
            {lesson.promotedAt && lesson.promotedSkillRef && ` Promoted ${formatDateTime(lesson.promotedAt)} as skill version ${lesson.promotedSkillRef.revisionNumber ?? "?"}.`}
            {lesson.supersedesLessonId && ` Corrects lesson ${lesson.supersedesLessonId.slice(0, 8)}.`}
            {lesson.supersededByLessonId && ` Superseded by lesson ${lesson.supersededByLessonId.slice(0, 8)}.`}
            {lesson.rejectedReason && ` Rejected: ${lesson.rejectedReason}`}
          </p>
          {lesson.correctionNote && <p className="text-xs">Correction note: {lesson.correctionNote}</p>}
        </div>
      ))}
    </section>
  );
}
