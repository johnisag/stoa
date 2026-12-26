"use client";

import { useEffect, useState } from "react";
import { ArrowLeft, Play, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { TaskDefinition } from "@/lib/schedule-contract";
import {
  AUTO_APPROVE_OFF_NOTE,
  MISSED_POLICY_LABELS,
  MISSED_POLICY_NOTES,
  describeCadence,
  describeTarget,
  formatInstant,
  occurrenceStatusLabel,
  occurrenceStatusNote,
  type TargetNameLookups,
} from "@/lib/schedule-form";
import {
  TaskApiError,
  flattenOccurrencePages,
  newTaskIdempotencyKey,
  useDeleteTask,
  usePauseTask,
  useResumeTask,
  useRunTaskNow,
  useTaskOccurrencesQuery,
  useTaskQuery,
} from "@/data/tasks/queries";

export function TaskDetail({
  taskId,
  highlightOccurrenceId,
  onHighlight,
  lookups,
  onOpenSession,
  onBack,
  onEdit,
  onAnnounce,
  onRemoved,
}: {
  taskId: string;
  highlightOccurrenceId: string | null;
  onHighlight: (occurrenceId: string | null) => void;
  lookups: TargetNameLookups;
  onOpenSession?: (sessionId: string) => void;
  onBack: () => void;
  onEdit: (task: TaskDefinition) => void;
  onAnnounce: (message: string) => void;
  onRemoved: () => void;
}) {
  const taskQuery = useTaskQuery(taskId);
  const occQuery = useTaskOccurrencesQuery(taskId);
  const pause = usePauseTask();
  const resume = useResumeTask();
  const runNow = useRunTaskNow();
  const remove = useDeleteTask();

  const [error, setError] = useState<string | null>(null);
  const [overlapId, setOverlapId] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => {
    setConfirmDelete(false);
    setError(null);
    setOverlapId(null);
  }, [taskId]);

  const task = taskQuery.data;
  const occurrences = flattenOccurrencePages(occQuery.data);

  function messageOf(err: unknown, fallback: string): string {
    return err instanceof Error && err.message ? err.message : fallback;
  }

  async function handlePause() {
    if (!task) return;
    setError(null);
    try {
      await pause.mutateAsync({ id: task.id, version: task.version });
      onAnnounce("Task paused — future timer fires stopped");
    } catch (err) {
      setError(messageOf(err, "Failed to pause task"));
    }
  }

  async function handleResume() {
    if (!task) return;
    setError(null);
    try {
      await resume.mutateAsync({ id: task.id, version: task.version });
      onAnnounce("Task resumed from the next future time");
    } catch (err) {
      setError(messageOf(err, "Failed to resume task"));
    }
  }

  async function handleRunNow() {
    if (!task) return;
    setError(null);
    setOverlapId(null);
    try {
      const { occurrence } = await runNow.mutateAsync({
        id: task.id,
        idempotencyKey: newTaskIdempotencyKey(),
        version: task.version,
      });
      onHighlight(occurrence.id);
      onAnnounce(`Run now finished with status ${occurrence.status}`);
    } catch (err) {
      if (err instanceof TaskApiError && err.code === "OVERLAP_CONFLICT") {
        setOverlapId(err.activeOccurrenceId);
        setError("An occurrence of this task is already active.");
      } else {
        setError(messageOf(err, "Run now failed"));
      }
    }
  }

  async function handleDelete() {
    setError(null);
    try {
      await remove.mutateAsync(taskId);
      onAnnounce("Task and its occurrence history deleted");
      onRemoved();
    } catch (err) {
      setError(messageOf(err, "Failed to delete task"));
    }
  }

  if (taskQuery.isLoading) {
    return (
      <div className="text-muted-foreground p-4 text-sm">Loading task…</div>
    );
  }
  if (!task) {
    return (
      <div className="flex flex-col items-start gap-3 p-4">
        <p className="text-muted-foreground text-sm">Task not found.</p>
        <Button variant="outline" size="sm" onClick={onBack}>
          Back to tasks
        </Button>
      </div>
    );
  }

  const busy =
    pause.isPending || resume.isPending || runNow.isPending || remove.isPending;

  return (
    <div className="flex flex-col gap-4 p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="Back to tasks"
            onClick={onBack}
          >
            <ArrowLeft className="h-4 w-4" />
          </Button>
          <h2 className="truncate text-base font-semibold">
            {task.name || "Untitled task"}
          </h2>
          <span
            className={`rounded px-1.5 py-0.5 text-xs ${
              task.enabled
                ? "bg-primary/15 text-primary"
                : "bg-muted text-muted-foreground"
            }`}
          >
            {task.enabled ? "Active" : "Paused"}
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {task.enabled ? (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={handlePause}
            >
              Pause
            </Button>
          ) : (
            <Button
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={handleResume}
            >
              Resume
            </Button>
          )}
          <Button
            variant="default"
            size="sm"
            disabled={busy}
            onClick={handleRunNow}
          >
            <Play className="h-3.5 w-3.5" />
            Run now
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={busy}
            onClick={() => onEdit(task)}
          >
            Edit
          </Button>
          <Button
            variant="destructive"
            size="sm"
            disabled={busy}
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 className="h-3.5 w-3.5" />
            Delete
          </Button>
        </div>
      </div>

      {error ? (
        <div className="border-destructive/40 bg-destructive/10 rounded-md border p-2 text-xs">
          <p className="text-destructive">{error}</p>
          {overlapId ? (
            <Button
              variant="link"
              size="sm"
              className="mt-1 h-auto p-0"
              onClick={() => onHighlight(overlapId)}
            >
              Show active occurrence
            </Button>
          ) : null}
        </div>
      ) : null}

      {confirmDelete ? (
        <div
          role="alertdialog"
          aria-label="Confirm delete task"
          className="border-destructive/50 bg-destructive/5 flex flex-col gap-2 rounded-md border p-3 text-xs"
        >
          <p className="text-destructive font-medium">
            Permanently delete this task and all of its occurrence history?
          </p>
          <p className="text-muted-foreground">
            This cannot be undone. Sessions already created or prompted are
            never killed or modified.
          </p>
          <div className="flex gap-2">
            <Button
              variant="destructive"
              size="sm"
              disabled={remove.isPending}
              onClick={handleDelete}
            >
              {remove.isPending ? "Deleting…" : "Delete permanently"}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setConfirmDelete(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      <dl className="grid grid-cols-1 gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
        <dt className="text-muted-foreground">Target</dt>
        <dd>{describeTarget(task.action, lookups)}</dd>
        <dt className="text-muted-foreground">Schedule</dt>
        <dd>
          {describeCadence(task, task.timezone)}
          {task.timezone ? ` (${task.timezone})` : ""}
        </dd>
        <dt className="text-muted-foreground">Next run</dt>
        <dd>
          {task.enabled && task.nextRunAt
            ? `${formatInstant(task.nextRunAt, task.timezone)} · ${task.nextRunAt}`
            : task.enabled
              ? "No future run"
              : "Paused"}
        </dd>
        <dt className="text-muted-foreground">Missed policy</dt>
        <dd>{MISSED_POLICY_LABELS[task.missedPolicy]}</dd>
        <dt className="text-muted-foreground">Version</dt>
        <dd>v{task.version}</dd>
      </dl>
      <p className="text-muted-foreground text-xs">
        {MISSED_POLICY_NOTES[task.missedPolicy]}
      </p>

      <div className="rounded-md border p-3 text-xs">
        <p className="font-medium">Prompt</p>
        <p className="text-muted-foreground mt-1 break-words whitespace-pre-wrap">
          {task.action.prompt}
        </p>
        {task.action.kind === "create_session" ? (
          <p className="text-muted-foreground mt-2">{AUTO_APPROVE_OFF_NOTE}</p>
        ) : null}
      </div>

      {task.lastError ? (
        <p className="text-destructive text-xs">Last error: {task.lastError}</p>
      ) : null}

      <section aria-label="Occurrence history" className="flex flex-col gap-2">
        <h3 className="text-sm font-medium">Occurrence history</h3>
        <p className="text-muted-foreground text-xs">
          Immutable history. “Delivered” means Stoa&apos;s queue accepted the
          prompt or the session was created — not that the agent finished.
        </p>
        {occQuery.isLoading ? (
          <p className="text-muted-foreground text-xs">Loading history…</p>
        ) : occurrences.length === 0 ? (
          <p className="text-muted-foreground text-xs">No occurrences yet.</p>
        ) : (
          <ul className="flex flex-col gap-2">
            {occurrences.map((occ) => (
              <li
                key={occ.id}
                id={`occurrence-${occ.id}`}
                className={`rounded-md border p-2 text-xs ${
                  highlightOccurrenceId === occ.id
                    ? "border-primary bg-accent/50"
                    : ""
                }`}
              >
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-medium">
                    {occurrenceStatusLabel(occ.status)}
                  </span>
                  <span className="text-muted-foreground">
                    v{occ.version} · {occ.actor} ·{" "}
                    {formatInstant(occ.scheduledFor, task.timezone)}
                  </span>
                </div>
                <p className="text-muted-foreground mt-0.5">
                  {occurrenceStatusNote(occ.status)}
                </p>
                {occ.failureCode ? (
                  <p className="text-muted-foreground mt-0.5">
                    Code: {occ.failureCode}
                  </p>
                ) : null}
                {occ.errorSummary ? (
                  <p className="text-destructive mt-0.5">{occ.errorSummary}</p>
                ) : null}
                <div className="mt-1 flex flex-wrap items-center gap-3">
                  <span className="text-muted-foreground">{occ.startedAt}</span>
                  {occ.sessionId && onOpenSession ? (
                    <Button
                      variant="link"
                      size="sm"
                      className="h-auto p-0 text-xs"
                      onClick={() => onOpenSession(occ.sessionId!)}
                    >
                      Open session
                    </Button>
                  ) : null}
                </div>
              </li>
            ))}
          </ul>
        )}
        {occQuery.hasNextPage ? (
          <Button
            variant="outline"
            size="sm"
            disabled={occQuery.isFetchingNextPage}
            onClick={() => occQuery.fetchNextPage()}
          >
            {occQuery.isFetchingNextPage ? "Loading…" : "Load more"}
          </Button>
        ) : null}
      </section>
    </div>
  );
}
