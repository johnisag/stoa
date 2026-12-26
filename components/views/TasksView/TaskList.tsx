"use client";

import { Button } from "@/components/ui/button";
import type { TaskDefinition } from "@/lib/schedule-contract";
import {
  describeCadence,
  describeNextRun,
  describeTarget,
  occurrenceStatusLabel,
  type TargetNameLookups,
} from "@/lib/schedule-form";

export function TaskList({
  tasks,
  selectedId,
  onSelect,
  lookups,
  isLoading,
  isError,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
  onRetry,
  onNewTask,
}: {
  tasks: TaskDefinition[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  lookups: TargetNameLookups;
  isLoading: boolean;
  isError: boolean;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => void;
  onRetry: () => void;
  onNewTask: () => void;
}) {
  if (isLoading) {
    return (
      <p className="text-muted-foreground px-3 py-4 text-sm">Loading tasks…</p>
    );
  }
  if (isError) {
    return (
      <div className="flex flex-col items-start gap-2 px-3 py-4">
        <p className="text-destructive text-sm">Could not load tasks.</p>
        <Button variant="outline" size="sm" onClick={onRetry}>
          Retry
        </Button>
      </div>
    );
  }
  if (tasks.length === 0) {
    return (
      <div className="flex flex-col items-start gap-3 px-3 py-6">
        <p className="text-muted-foreground text-sm">
          No tasks yet. Create one to run a prompt in a session or start a new
          session on a schedule.
        </p>
        <Button variant="outline" size="sm" onClick={onNewTask}>
          New task
        </Button>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-1 p-2">
      {tasks.map((task) => (
        <button
          key={task.id}
          type="button"
          onClick={() => onSelect(task.id)}
          aria-pressed={selectedId === task.id}
          className={`rounded-md border px-3 py-2 text-left transition-colors ${
            selectedId === task.id
              ? "border-primary bg-accent"
              : "hover:bg-accent/60 border-transparent"
          }`}
        >
          <div className="flex items-center justify-between gap-2">
            <span className="truncate text-sm font-medium">
              {task.name || "Untitled task"}
            </span>
            <span
              className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
                task.enabled
                  ? "bg-primary/15 text-primary"
                  : "bg-muted text-muted-foreground"
              }`}
            >
              {task.enabled ? "Active" : "Paused"}
            </span>
          </div>
          <p className="text-muted-foreground mt-0.5 truncate text-xs">
            {describeTarget(task.action, lookups)}
          </p>
          <p className="text-muted-foreground mt-0.5 text-xs">
            {describeCadence(task, task.timezone)} · {describeNextRun(task)}
          </p>
          {task.lastOccurrenceStatus ? (
            <p className="text-muted-foreground mt-0.5 text-[11px]">
              Last: {occurrenceStatusLabel(task.lastOccurrenceStatus)}
            </p>
          ) : null}
        </button>
      ))}
      {hasNextPage ? (
        <Button
          variant="outline"
          size="sm"
          className="mt-2"
          disabled={isFetchingNextPage}
          onClick={onLoadMore}
        >
          {isFetchingNextPage ? "Loading…" : "Load more"}
        </Button>
      ) : null}
    </div>
  );
}
