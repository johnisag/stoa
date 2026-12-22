"use client";

import {
  AlertCircle,
  CalendarClock,
  Loader2,
  PauseCircle,
  PlayCircle,
  WifiOff,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ShimmeringLoader } from "@/components/ui/skeleton";
import type { ScheduleDefinition } from "@/lib/schedule-contract";
import {
  describeCadence,
  occurrenceStatusLabel,
  describeNextRun,
  describeTarget,
  type TargetNameLookups,
} from "@/lib/schedule-form";
import type { ScheduleOccurrence } from "@/lib/schedule-contract";

export interface TaskListProps {
  schedules: ScheduleDefinition[];
  /** Newest cached occurrence per task, when the client has seen one (the
   * detail's history or a Run now) — improves the last-outcome column. */
  latestRunByTask: Record<string, ScheduleOccurrence>;
  /** Still-active occurrence per task — the overlap state on the row. */
  activeByTask: Record<string, ScheduleOccurrence>;
  selectedId: string | null;
  onSelect: (id: string) => void;
  lookups: TargetNameLookups;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  offline: boolean;
  onRetry: () => void;
  hasNextPage: boolean;
  isFetchingNextPage: boolean;
  onLoadMore: () => void;
  onNewTask: () => void;
}

function LastOutcome({
  schedule,
  latestRun,
}: {
  schedule: ScheduleDefinition;
  latestRun: ScheduleOccurrence | undefined;
}) {
  const status = latestRun?.status ?? schedule.lastOccurrenceStatus;
  if (status) {
    return (
      <span>
        Last: {occurrenceStatusLabel(status)}
        {status === "failed" && schedule.lastError
          ? ` — ${schedule.lastError}`
          : ""}
      </span>
    );
  }
  if (schedule.lastError) {
    return <span>Last error: {schedule.lastError}</span>;
  }
  return <span>No runs yet</span>;
}

/**
 * The task list (SCH-UI-001): one row per task with name, enabled state, next
 * local occurrence, plain-words target, last outcome and the overlap state —
 * readable without opening the detail.
 */
export function TaskList({
  schedules,
  latestRunByTask,
  activeByTask,
  selectedId,
  onSelect,
  lookups,
  isLoading,
  isError,
  isFetching,
  offline,
  onRetry,
  hasNextPage,
  isFetchingNextPage,
  onLoadMore,
  onNewTask,
}: TaskListProps) {
  if (isLoading) {
    return (
      <div
        className="flex flex-col gap-2 px-1 py-1"
        aria-label="Loading tasks"
        aria-busy="true"
      >
        {[0, 1, 2].map((i) => (
          <ShimmeringLoader key={i} className="h-8 w-full" delayIndex={i} />
        ))}
      </div>
    );
  }
  if (offline) {
    return (
      <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
        <WifiOff className="text-muted-foreground/50 mb-3 h-10 w-10" />
        <p className="text-sm">You are offline</p>
        <p className="text-muted-foreground mt-1 text-xs">
          Tasks reconnect automatically when you are back online.
        </p>
      </div>
    );
  }
  if (isError) {
    return (
      <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
        <AlertCircle className="text-destructive/50 mb-3 h-10 w-10" />
        <p className="text-destructive mb-2 text-sm">Failed to load tasks</p>
        <Button variant="outline" onClick={onRetry} disabled={isFetching}>
          {isFetching && <Loader2 className="h-4 w-4 animate-spin" />}
          Retry
        </Button>
      </div>
    );
  }
  if (schedules.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center px-4 py-10 text-center">
        <CalendarClock className="text-muted-foreground/50 mb-3 h-10 w-10" />
        <p className="text-sm">No scheduled tasks</p>
        <p className="text-muted-foreground mt-1 max-w-xs text-xs">
          A task fires a prompt, an assistant turn, a new agent session or a
          workflow on a schedule you set.
        </p>
        <Button
          variant="outline"
          size="sm"
          className="mt-4"
          onClick={onNewTask}
        >
          New task
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-col">
      {/* UI-002: 32px rows on desktop; the phone target stays 44px tall. */}
      <ul className="flex flex-col" aria-label="Scheduled tasks">
        {schedules.map((s) => {
          const active = activeByTask[s.id];
          const proposed =
            s.actor === "assistant_proposal" || s.actor === "mcp";
          return (
            <li key={s.id}>
              <button
                type="button"
                onClick={() => onSelect(s.id)}
                aria-current={selectedId === s.id || undefined}
                className={`hover:bg-accent/50 focus-visible:bg-accent/50 flex min-h-[44px] w-full flex-col gap-0.5 rounded-md px-3 py-1 text-left md:min-h-8 md:flex-row md:items-center md:gap-2 md:py-0.5 ${
                  selectedId === s.id ? "bg-accent" : ""
                }`}
              >
                <span className="flex min-w-0 flex-1 items-center gap-2">
                  {s.enabled ? (
                    <PlayCircle
                      aria-hidden="true"
                      className="h-4 w-4 flex-shrink-0"
                    />
                  ) : (
                    <PauseCircle
                      aria-hidden="true"
                      className="text-muted-foreground h-4 w-4 flex-shrink-0"
                    />
                  )}
                  <span className="truncate text-sm font-medium">{s.name}</span>
                  {proposed ? (
                    <span className="border-border text-muted-foreground flex-shrink-0 rounded border px-1 text-[11px]">
                      Proposed
                    </span>
                  ) : null}
                  {!s.enabled && !proposed ? (
                    <span className="text-muted-foreground flex-shrink-0 text-[11px]">
                      Paused
                    </span>
                  ) : null}
                </span>
                <span className="text-muted-foreground flex min-w-0 items-center gap-2 text-xs md:justify-end">
                  <span className="truncate">{describeNextRun(s)}</span>
                </span>
              </button>
              {/* The plain-words details live under the row so a 320px screen
                  never scrolls horizontally (UI-007). */}
              <div className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 pb-1.5 text-xs md:pl-9">
                <span className="min-w-0 truncate">
                  {describeTarget(s.action, lookups)}
                </span>
                <span className="min-w-0 truncate">
                  {describeCadence(s, s.timezone)}
                </span>
                <LastOutcome schedule={s} latestRun={latestRunByTask[s.id]} />
                {active ? (
                  <span className="text-foreground flex-shrink-0">
                    Run active — {occurrenceStatusLabel(active.status)}
                  </span>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {hasNextPage ? (
        <div className="px-3 py-2">
          <Button
            variant="outline"
            size="sm"
            className="w-full"
            onClick={onLoadMore}
            disabled={isFetchingNextPage}
          >
            {isFetchingNextPage && <Loader2 className="h-4 w-4 animate-spin" />}
            Load more
          </Button>
        </div>
      ) : null}
    </div>
  );
}
