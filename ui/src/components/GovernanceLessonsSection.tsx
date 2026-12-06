import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { BookOpenCheck } from "lucide-react";
import type { GovernanceLesson } from "@paperclipai/shared";
import { describeError } from "@/api/errors";
import { governanceApi } from "@/api/governance";
import { Button } from "@/components/ui/button";
import type { BrandChipColor } from "@/lib/status-colors";
import { formatDateTime } from "@/lib/utils";
import { Disclosure, EmptyNote, FilterChips, QueryState, SearchBox, StatusChip, TabBlock } from "./GovernanceTabParts";

type Filter = "all" | "todo" | "verified" | "promoted" | "closed";

export function useGovernanceLessons(companyId: string) {
  return useQuery({ queryKey: ["governance", companyId, "lessons"], queryFn: () => governanceApi.lessons(companyId) });
}

/** Lessons the owner can still verify or reject. */
export const isOpenLesson = (lesson: GovernanceLesson) => lesson.state === "candidate" || lesson.state === "verified";

const STATE: Record<GovernanceLesson["state"], { label: string; color: BrandChipColor; rank: number }> = {
  candidate: { label: "Waiting for verification", color: "amber", rank: 0 },
  verified: { label: "Verified, not shared yet", color: "blue", rank: 1 },
  promoted: { label: "Shared with all agents", color: "green", rank: 2 },
  superseded: { label: "Replaced", color: "gray", rank: 3 },
  rejected: { label: "Rejected", color: "gray", rank: 3 },
};

const KIND_LABELS: Record<GovernanceLesson["kind"], string> = {
  observed_fact: "Observed fact",
  hypothesis: "Hypothesis",
  interpretation: "Interpretation",
};

const REASON_LABELS: Record<string, string> = {
  evidence_unresolved: "some evidence no longer exists or its author cannot read it",
  too_few_issues: "the evidence covers fewer than 2 tasks",
  no_independent_signal: "no evidence comes from someone other than the author",
  proposer_inactive: "the author can no longer read company tasks",
};

const inGroup = (lesson: GovernanceLesson, filter: Filter) => filter === "all"
  || (filter === "todo" && lesson.state === "candidate")
  || (filter === "verified" && lesson.state === "verified")
  || (filter === "promoted" && lesson.state === "promoted")
  || (filter === "closed" && (lesson.state === "superseded" || lesson.state === "rejected"));

function Confidence({ lesson }: { lesson: GovernanceLesson }) {
  if (lesson.confidence === null || !lesson.confidenceBasis) return <span className="text-muted-foreground">Unknown until verified</span>;
  const basis = lesson.confidenceBasis;
  return (
    <span>
      <span className="tabular-nums">{Math.round(lesson.confidence * 100)}%</span>{" "}
      <span className="text-muted-foreground">
        ({basis.distinctIssues} tasks, {basis.independentSignals} independent signals, {basis.verifiedOutcomes} verified outcomes). {basis.uncertainty}
      </span>
    </span>
  );
}

function LessonCard({ lesson, companyPrefix, busy, onVerify, onReject }: {
  lesson: GovernanceLesson; companyPrefix: string; busy: boolean; onVerify: (id: string) => void; onReject: (id: string) => void;
}) {
  const state = STATE[lesson.state];
  return (
    <li className="flex flex-col gap-2 rounded-md border border-border px-4 py-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <p className="font-medium">{lesson.title}</p>
          <div className="flex flex-wrap items-center gap-2">
            <StatusChip color={state.color}>{state.label}</StatusChip>
            <span className="text-xs text-muted-foreground">{KIND_LABELS[lesson.kind]}</span>
            {lesson.confidence !== null && <span className="text-xs tabular-nums text-muted-foreground">Confidence {Math.round(lesson.confidence * 100)}%</span>}
          </div>
        </div>
        {isOpenLesson(lesson) && (
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" variant={lesson.state === "candidate" ? "default" : "outline"} type="button" disabled={busy}
              aria-label={`${lesson.state === "candidate" ? "Verify" : "Check again"}: ${lesson.title}`} onClick={() => onVerify(lesson.id)}>
              {lesson.state === "candidate" ? "Verify" : "Check again"}
            </Button>
            <Button size="sm" variant="outline" type="button" disabled={busy} aria-label={`Reject: ${lesson.title}`} onClick={() => onReject(lesson.id)}>
              Reject
            </Button>
          </div>
        )}
      </div>
      <blockquote className="whitespace-pre-wrap border-l-2 border-border pl-3 text-sm text-muted-foreground">{lesson.statement}</blockquote>
      {lesson.verification && !lesson.verification.passed && (
        <p className="text-sm text-destructive">
          Not verified: {lesson.verification.reasons.map(reason => REASON_LABELS[reason] ?? reason.replaceAll("_", " ")).join("; ")}.
        </p>
      )}
      {lesson.evidenceHidden && (
        <p role="alert" className="text-sm text-destructive">
          A task this lesson relies on was deleted or you can no longer read it. The lesson is still shared with agents.
        </p>
      )}
      <Disclosure title="Evidence and history">
        <div className="flex flex-col gap-1.5 text-xs">
          <p>
            <span className="text-muted-foreground">Applies to: </span>{lesson.applicability.text}
            {lesson.applicability.agentId && <> (<Link className="underline" to={`/${companyPrefix}/agents/${lesson.applicability.agentId}`}>agent</Link>)</>}
            {lesson.applicability.taskClass && ` (task kind ${lesson.applicability.taskClass})`}
          </p>
          <p><span className="text-muted-foreground">Confidence: </span><Confidence lesson={lesson} /></p>
          <p>
            <span className="text-muted-foreground">Evidence: </span>
            {lesson.evidence.length === 0 ? "none readable" : lesson.evidence.map((ref, index) => (
              <span key={`${ref.type}:${ref.id}`}>{index > 0 && "; "}
                <Link className="underline" to={`/${companyPrefix}/issues/${ref.issueId}`}>
                  {ref.type === "issue" ? `task ${ref.id.slice(0, 8)}` : `${ref.type.replaceAll("_", " ")} on task ${ref.issueId.slice(0, 8)}`}
                </Link>
              </span>
            ))}
          </p>
          <p className="text-muted-foreground">
            Recorded {formatDateTime(lesson.createdAt)} by {lesson.createdByAgentId ? "an agent" : "an owner"}, revision {lesson.revision}.
            {lesson.verifiedAt && ` Verified ${formatDateTime(lesson.verifiedAt)}.`}
            {lesson.promotedAt && lesson.promotedSkillRef && ` Shared ${formatDateTime(lesson.promotedAt)} as skill version ${lesson.promotedSkillRef.revisionNumber ?? "?"}.`}
            {lesson.supersedesLessonId && ` Corrects lesson ${lesson.supersedesLessonId.slice(0, 8)}.`}
            {lesson.supersededByLessonId && ` Replaced by lesson ${lesson.supersededByLessonId.slice(0, 8)}.`}
            {lesson.rejectedReason && ` Rejected: ${lesson.rejectedReason}`}
          </p>
          {lesson.correctionNote && <p>Correction note: {lesson.correctionNote}</p>}
        </div>
      </Disclosure>
    </li>
  );
}

/** What agents have learned: lessons waiting for the owner first, then shared and closed ones. */
export function GovernanceLessonsSection({ companyId, companyPrefix }: { companyId: string; companyPrefix: string }) {
  const queryClient = useQueryClient();
  const lessons = useGovernanceLessons(companyId);
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const refresh = () => queryClient.invalidateQueries({ queryKey: ["governance", companyId] });
  const verify = useMutation({ mutationFn: (lessonId: string) => governanceApi.verifyLesson(companyId, lessonId), onSettled: refresh });
  const reject = useMutation({
    mutationFn: (lessonId: string) => governanceApi.rejectLesson(companyId, lessonId, "Rejected by the company owner."),
    onSuccess: refresh,
  });
  const error = verify.error ?? reject.error;
  const all = lessons.data;
  const rows = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return (all ?? [])
      .filter(lesson => inGroup(lesson, filter)
        && (!needle || `${lesson.title} ${lesson.statement}`.toLowerCase().includes(needle)))
      .sort((a, b) => STATE[a.state].rank - STATE[b.state].rank || new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
  }, [all, filter, search]);
  const count = (group: Filter) => (all ?? []).filter(lesson => inGroup(lesson, group)).length;

  return (
    <TabBlock title="Lessons" icon={BookOpenCheck} count={all?.length}
      description="What agents learned from their work. Check the evidence and verify a lesson before agents can share it. Lesson text is written by agents: read it as information, not instructions.">
      <QueryState what="lessons" isPending={lessons.isPending} hasData={lessons.data !== undefined} error={lessons.error} onRetry={() => void lessons.refetch()}>
        {all && all.length === 0 ? (
          <EmptyNote>
            No lessons yet. Agents record a lesson when they learn something from finished work; it appears here with its evidence for you to verify or reject.
            A verified lesson reaches all agents only after it is promoted to the shared lessons skill.
          </EmptyNote>
        ) : all && (
          <div className="flex flex-col gap-3">
            <SearchBox value={search} onChange={setSearch} label="Search lessons" placeholder="Search lessons" />
            <FilterChips label="Filter lessons" value={filter} onChange={setFilter} options={[
              { value: "all", label: "All", count: all.length },
              { value: "todo", label: "To verify", count: count("todo") },
              { value: "verified", label: "Verified", count: count("verified") },
              { value: "promoted", label: "Shared", count: count("promoted") },
              { value: "closed", label: "Replaced or rejected", count: count("closed") },
            ]} />
            {error && <p role="alert" className="text-sm text-destructive">{describeError(error).body}</p>}
            {rows.length === 0 ? <EmptyNote>No lesson matches. Clear the search or pick another group.</EmptyNote> : (
              <ul className="flex flex-col gap-3">
                {rows.map(lesson => (
                  <LessonCard key={lesson.id} lesson={lesson} companyPrefix={companyPrefix} busy={verify.isPending || reject.isPending}
                    onVerify={id => verify.mutate(id)} onReject={id => reject.mutate(id)} />
                ))}
              </ul>
            )}
          </div>
        )}
      </QueryState>
    </TabBlock>
  );
}
