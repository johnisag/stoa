"use client";

import { useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
  Loader2,
  Pause,
  Pencil,
  Play,
  Archive,
  Trash2,
  Ban,
  Zap,
  AlertTriangle,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ShimmeringLoader } from "@/components/ui/skeleton";
import { useConfirm } from "@/components/ConfirmProvider";
import type {
  ScheduleDefinition,
  ScheduleOccurrence,
} from "@/lib/schedule-contract";
import {
  ENABLE_APPROVAL_NOTE,
  MISSED_POLICY_LABELS,
  MISSED_POLICY_NOTES,
  occurrenceStatusLabel,
  RUN_STATUS_NOTES,
  describeCadence,
  describeNextRun,
  describeTarget,
  formatInstant,
  type TargetNameLookups,
} from "@/lib/schedule-form";
import {
  ScheduleApiError,
  isOccurrenceActive,
  newScheduleIdempotencyKey,
  useScheduleQuery,
  useScheduleRunsQuery,
  useSetScheduleEnabled,
  useRunScheduleNow,
  useCancelScheduleOccurrence,
  useArchiveSchedule,
  useDeleteSchedule,
} from "@/data/schedules/queries";

export interface TaskDetailProps {
  scheduleId: string;
  /** The deep-linked (or conflict-linked) occurrence to reveal. */
  highlightOccurrenceId: string | null;
  /** Set the highlighted occurrence (the conflict banner's link). */
  onHighlight: (occurrenceId: string) => void;
  lookups: TargetNameLookups;
  onOpenSession?: (sessionId: string) => void;
  onBack: () => void;
  onEdit: (schedule: ScheduleDefinition) => void;
  onAnnounce: (message: string) => void;
  /** Feed the seen runs up so the list can show outcomes and overlap. */
  onRunsSeen: (taskId: string, runs: ScheduleOccurrence[]) => void;
  /** Called after archive/delete removed the task from the list. */
  onRemoved: (taskId: string) => void;
}

function errorMessage(err: unknown): string {
  if (err instanceof ScheduleApiError) return err.message;
  return typeof navigator !== "undefined" && navigator.onLine === false
    ? "Offline — try again when you are back online."
    : "The request failed.";
}

/**
 * One task's detail (SCH-UI-002/003/004/005): the definition with its exact
 * controls, and the immutable occurrence history with precise status labels,
 * each occurrence's version and links.
 */
export function TaskDetail({
  scheduleId,
  highlightOccurrenceId,
  onHighlight,
  lookups,
  onOpenSession,
  onBack,
  onEdit,
  onAnnounce,
  onRunsSeen,
  onRemoved,
}: TaskDetailProps) {
  const confirm = useConfirm();
  const {
    data: schedule,
    isLoading,
    isError,
    refetch,
  } = useScheduleQuery(scheduleId);
  const runsQuery = useScheduleRunsQuery(scheduleId);
  const runs = runsQuery.data?.pages.flatMap((page) => page.runs) ?? [];

  useEffect(() => {
    if (runs.length > 0) onRunsSeen(scheduleId, runs);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [runs]);

  const enabled = useSetScheduleEnabled();
  const runNow = useRunScheduleNow();
  const cancelRun = useCancelScheduleOccurrence();
  const archive = useArchiveSchedule();
  const remove = useDeleteSchedule();

  const [actionError, setActionError] = useState<string | null>(null);
  const [conflictOccurrenceId, setConflictOccurrenceId] = useState<
    string | null
  >(null);
  const runNowKeyRef = useRef<string | null>(null);
  const runNowPendingRef = useRef(0);

  /** Show the failure — and on a stale version refresh the task at once, so
   * the next click carries the current version instead of failing until the
   * next poll. */
  function reportActionError(err: unknown) {
    if (err instanceof ScheduleApiError && err.code === "REVISION_CONFLICT") {
      void refetch();
    }
    setActionError(errorMessage(err));
  }

  // Deep link / conflict link: reveal the targeted occurrence once its row is
  // on screen. A row never re-scrolls on an unrelated poll.
  const lastScrolledRef = useRef<string | null>(null);
  useEffect(() => {
    if (!highlightOccurrenceId || runs.length === 0) return;
    if (lastScrolledRef.current === highlightOccurrenceId) return;
    const el = document.getElementById(`occ-${highlightOccurrenceId}`);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ block: "center" });
      lastScrolledRef.current = highlightOccurrenceId;
    }
  }, [highlightOccurrenceId, runs.length]);

  function handleToggleEnabled(next: boolean) {
    if (!schedule) return;
    setActionError(null);
    enabled.mutate(
      { id: schedule.id, version: schedule.version, enabled: next },
      {
        onSuccess: (updated) => {
          onAnnounce(updated.enabled ? "Task enabled" : "Task paused");
        },
        onError: reportActionError,
      }
    );
  }

  function handleRunNow() {
    if (!schedule) return;
    setActionError(null);
    setConflictOccurrenceId(null);
    const idempotencyKey = runNowKeyRef.current ?? newScheduleIdempotencyKey();
    runNowKeyRef.current = idempotencyKey;
    runNowPendingRef.current += 1;
    void runNow
      .mutateAsync({ id: schedule.id, idempotencyKey })
      .then(({ created }) => {
        onAnnounce(created ? "Run started" : "Run already started");
      })
      .catch((err) => {
        if (
          err instanceof ScheduleApiError &&
          err.code === "OVERLAP_CONFLICT" &&
          err.activeOccurrenceId
        ) {
          setConflictOccurrenceId(err.activeOccurrenceId);
          return;
        }
        reportActionError(err);
      })
      .finally(() => {
        runNowPendingRef.current -= 1;
        if (runNowPendingRef.current === 0) runNowKeyRef.current = null;
      });
  }

  async function handleArchive() {
    if (!schedule) return;
    const ok = await confirm({
      title: `Archive “${schedule.name}”?`,
      description:
        "The task is paused and hidden from the list. Its run history is kept.",
      confirmLabel: "Archive",
      destructive: false,
    });
    if (!ok) return;
    setActionError(null);
    archive.mutate(schedule.id, {
      onSuccess: () => {
        onAnnounce("Task archived — run history kept");
        onRemoved(schedule.id);
      },
      onError: reportActionError,
    });
  }

  async function handleDelete() {
    if (!schedule) return;
    const ok = await confirm({
      title: `Delete “${schedule.name}”?`,
      description:
        "This permanently deletes the task and its entire run history. This cannot be undone.",
      confirmLabel: "Delete task",
    });
    if (!ok) return;
    setActionError(null);
    remove.mutate(schedule.id, {
      onSuccess: () => {
        onAnnounce("Task deleted — run history removed");
        onRemoved(schedule.id);
      },
      onError: reportActionError,
    });
  }

  function handleCancelOccurrence(run: ScheduleOccurrence) {
    setActionError(null);
    cancelRun.mutate(
      { id: scheduleId, runId: run.id },
      {
        onSuccess: () => onAnnounce("Occurrence canceled"),
        onError: reportActionError,
      }
    );
  }

  if (isLoading) {
    return (
      <div className="flex flex-col gap-2 p-4" aria-busy="true">
        <ShimmeringLoader className="h-6 w-1/2" />
        <ShimmeringLoader className="h-4 w-2/3" delayIndex={1} />
        <ShimmeringLoader className="h-4 w-1/2" delayIndex={2} />
      </div>
    );
  }
  if (isError || !schedule) {
    return (
      <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
        <AlertTriangle className="text-destructive/50 mb-3 h-10 w-10" />
        <p className="text-destructive mb-2 text-sm">
          {typeof navigator !== "undefined" && navigator.onLine === false
            ? "You are offline"
            : "This task could not be loaded"}
        </p>
        <Button variant="outline" onClick={() => refetch()}>
          Retry
        </Button>
        <Button variant="ghost" className="mt-2" onClick={onBack}>
          Back to tasks
        </Button>
      </div>
    );
  }

  const proposed =
    schedule.actor === "assistant_proposal" || schedule.actor === "mcp";
  // The assistant_turn kind is retired with the My Stoa assistant backend:
  // the task and its occurrences stay readable as history but can never run
  // again — no editing, no run-now, no assistant links.
  const retired = schedule.action.kind === "assistant_turn";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-wrap items-center gap-2 px-4 py-2">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Back to tasks"
          onClick={onBack}
        >
          <ArrowLeft className="h-4 w-4" />
        </Button>
        <h2 className="min-w-0 flex-1 truncate text-sm font-medium">
          {schedule.name}
        </h2>
        {retired ? (
          <span className="border-border text-muted-foreground rounded border px-1 text-[11px]">
            Retired
          </span>
        ) : proposed ? (
          <span className="border-border text-muted-foreground rounded border px-1 text-[11px]">
            Proposed — enable to confirm
          </span>
        ) : schedule.enabled ? (
          <span className="text-muted-foreground text-[11px]">Enabled</span>
        ) : (
          <span className="text-muted-foreground text-[11px]">Paused</span>
        )}
        {!retired ? (
          <Button
            variant="outline"
            size="sm"
            onClick={() => onEdit(schedule)}
            aria-label={`Edit ${schedule.name}`}
          >
            <Pencil className="h-4 w-4" />
            Edit
          </Button>
        ) : null}
      </div>

      <div className="flex-1 overflow-y-auto px-4 pb-4">
        <dl className="text-muted-foreground grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
          <dt className="text-foreground">Target</dt>
          <dd className="min-w-0 break-words">
            {describeTarget(schedule.action, lookups)}
          </dd>
          <dt className="text-foreground">Schedule</dt>
          <dd className="min-w-0 break-words">
            {describeCadence(schedule, schedule.timezone)}
          </dd>
          <dt className="text-foreground">Next run</dt>
          <dd className="min-w-0 break-words">
            {describeNextRun(schedule)}
            {schedule.nextRunAt ? (
              <span>
                {" "}
                ({schedule.timezone ?? "UTC"}; UTC: {schedule.nextRunAt})
              </span>
            ) : null}
          </dd>
          <dt className="text-foreground">Missed runs</dt>
          <dd className="min-w-0 break-words">
            {MISSED_POLICY_LABELS[schedule.missedPolicy]} —{" "}
            {MISSED_POLICY_NOTES[schedule.missedPolicy]}
          </dd>
          <dt className="text-foreground">Version</dt>
          <dd>{schedule.version}</dd>
          {schedule.lastError ? (
            <>
              <dt className="text-foreground">Last error</dt>
              <dd className="min-w-0 break-words">{schedule.lastError}</dd>
            </>
          ) : null}
        </dl>

        {/* SCH-UI-004: enable, pause, run-now, cancel are distinct controls.
            A retired assistant task keeps only the management actions — it can
            never run again, but its history stays archivable/deletable. */}
        <div className="mt-3 flex flex-wrap items-center gap-2">
          {!retired ? (
            <>
              {schedule.enabled ? (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleToggleEnabled(false)}
                  disabled={enabled.isPending}
                >
                  <Pause className="h-4 w-4" />
                  Pause
                </Button>
              ) : (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => handleToggleEnabled(true)}
                  disabled={enabled.isPending}
                >
                  <Play className="h-4 w-4" />
                  {proposed ? "Enable (confirm proposal)" : "Enable"}
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                onClick={handleRunNow}
                aria-label={`Run ${schedule.name} now`}
              >
                {runNow.isPending ? (
                  <Loader2 className="h-4 w-4 animate-spin" />
                ) : (
                  <Zap className="h-4 w-4" />
                )}
                Run now
              </Button>
            </>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            onClick={handleArchive}
            disabled={archive.isPending}
          >
            <Archive className="h-4 w-4" />
            Archive
          </Button>
          <Button
            variant="outline"
            size="sm"
            className="text-destructive hover:text-destructive"
            onClick={handleDelete}
            disabled={remove.isPending}
          >
            <Trash2 className="h-4 w-4" />
            Delete
          </Button>
        </div>
        {retired ? (
          <p className="text-muted-foreground mt-1.5 text-xs" role="note">
            This assistant task is retired — the My Stoa assistant no longer
            runs, so it can never dispatch again. The history stays readable;
            archive it to hide it, or delete it to remove it.
          </p>
        ) : (
          <p className="text-muted-foreground mt-1.5 text-xs">
            {ENABLE_APPROVAL_NOTE}
          </p>
        )}

        {conflictOccurrenceId ? (
          <ConflictBanner
            conflictRun={
              runs.find((r) => r.id === conflictOccurrenceId) ?? null
            }
            timezone={schedule.timezone}
            onShow={() => {
              const id = conflictOccurrenceId;
              setConflictOccurrenceId(null);
              onHighlight(id);
              const el = document.getElementById(`occ-${id}`);
              if (el && typeof el.scrollIntoView === "function") {
                el.scrollIntoView({ block: "center" });
                lastScrolledRef.current = id;
              }
            }}
          />
        ) : null}

        {actionError ? (
          <p role="alert" className="text-destructive mt-2 text-xs">
            {actionError}
          </p>
        ) : null}

        <h3 className="text-foreground mt-4 mb-1 text-xs font-medium">
          Run history
        </h3>
        {runsQuery.isLoading ? (
          <div className="flex flex-col gap-2" aria-busy="true">
            <ShimmeringLoader className="h-5 w-full" />
            <ShimmeringLoader className="h-5 w-3/4" delayIndex={1} />
          </div>
        ) : runsQuery.isError ? (
          <p role="alert" className="text-destructive text-xs">
            Failed to load the run history.{" "}
            <button
              type="button"
              className="underline"
              onClick={() => runsQuery.refetch()}
            >
              Retry
            </button>
          </p>
        ) : runs.length === 0 ? (
          <p className="text-muted-foreground text-xs">
            No runs yet — the history appears here after the first occurrence.
          </p>
        ) : (
          <ul className="flex flex-col" aria-label="Run history">
            {runs.map((run) => {
              const active = isOccurrenceActive(run);
              const highlighted = run.id === highlightOccurrenceId;
              return (
                <li
                  key={run.id}
                  id={`occ-${run.id}`}
                  className={`rounded-md px-3 py-1.5 ${
                    highlighted ? "bg-accent ring-ring/50 ring-1" : ""
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                    <span className="font-medium">
                      {occurrenceStatusLabel(run.status)}
                    </span>
                    {active ? (
                      <span className="text-muted-foreground">
                        (blocks the next run)
                      </span>
                    ) : null}
                    <span className="text-muted-foreground">
                      {formatInstant(run.scheduledFor, schedule.timezone)}
                    </span>
                    <span className="text-muted-foreground">
                      v{run.scheduleVersion}
                    </span>
                    <span className="text-muted-foreground">
                      via {run.actor}
                    </span>
                    {run.status === "scheduled" || active ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        className="ml-auto h-6 px-2 text-xs"
                        onClick={() => handleCancelOccurrence(run)}
                        disabled={cancelRun.isPending}
                        aria-label={`Cancel the ${occurrenceStatusLabel(run.status).toLowerCase()} occurrence`}
                      >
                        <Ban className="h-3.5 w-3.5" />
                        Cancel
                      </Button>
                    ) : null}
                  </div>
                  <p className="text-muted-foreground mt-0.5 text-xs">
                    {RUN_STATUS_NOTES[run.status]}
                  </p>
                  {run.errorSummary ? (
                    <p className="text-destructive mt-0.5 text-xs">
                      {run.failureCode ? `${run.failureCode}: ` : ""}
                      {run.errorSummary}
                    </p>
                  ) : null}
                  {(run.sessionId || run.runId || run.turnId) && (
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs">
                      {run.sessionId ? (
                        onOpenSession ? (
                          <Button
                            variant="link"
                            size="sm"
                            className="h-6 px-0 text-xs"
                            onClick={() =>
                              onOpenSession(run.sessionId as string)
                            }
                          >
                            Open the session
                          </Button>
                        ) : (
                          <span className="text-muted-foreground">
                            Session {run.sessionId}
                          </span>
                        )
                      ) : null}
                      {run.runId ? (
                        <span className="text-muted-foreground">
                          Workflow run {run.runId}
                        </span>
                      ) : null}
                      {run.turnId ? (
                        <span className="text-muted-foreground">
                          Assistant turn {run.turnId}
                        </span>
                      ) : null}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
        )}
        {runsQuery.hasNextPage ? (
          <Button
            variant="outline"
            size="sm"
            className="mt-2"
            onClick={() => runsQuery.fetchNextPage()}
            disabled={runsQuery.isFetchingNextPage}
          >
            {runsQuery.isFetchingNextPage && (
              <Loader2 className="h-4 w-4 animate-spin" />
            )}
            Load more
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/** The Run-now 409: which occurrence is still active, with a link to it —
 * never a toast alone (SCH-021). */
function ConflictBanner({
  conflictRun,
  timezone,
  onShow,
}: {
  conflictRun: ScheduleOccurrence | null;
  timezone: string | null;
  onShow: () => void;
}) {
  return (
    <div
      role="alert"
      className="border-border bg-primary/5 mt-3 flex flex-wrap items-center justify-between gap-2 rounded-md border p-3 text-xs"
    >
      <span className="min-w-0">
        Run now was refused:{" "}
        {conflictRun
          ? `the ${occurrenceStatusLabel(conflictRun.status).toLowerCase()} occurrence from ${formatInstant(conflictRun.scheduledFor, timezone)} is still active`
          : "a previous occurrence is still active"}
        . Runs never queue behind an active one.
      </span>
      <Button variant="outline" size="sm" onClick={onShow}>
        Show the active run
      </Button>
    </div>
  );
}
