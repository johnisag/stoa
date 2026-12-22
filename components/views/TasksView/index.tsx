"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { CalendarClock, HelpCircle, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useViewport } from "@/hooks/useViewport";
import { useSessionsQuery } from "@/data/sessions/queries";
import { useProjectsQuery } from "@/data/projects/queries";
import { useAssistantConversations } from "@/data/assistant/queries";
import { useSavedWorkflows } from "@/data/saved-workflows/queries";
import { AGENT_OPTIONS } from "@/components/NewSessionDialog/NewSessionDialog.types";
import {
  subscribePendingTasksTarget,
  takePendingTasksTarget,
} from "@/lib/tasks-intake";
import type {
  ScheduleDefinition,
  ScheduleOccurrence,
} from "@/lib/schedule-contract";
import {
  SERVER_REQUIRED_NOTE,
  type TargetNameLookups,
} from "@/lib/schedule-form";
import {
  flattenSchedulePages,
  isOccurrenceActive,
  useSchedulesQuery,
} from "@/data/schedules/queries";
import { TaskList } from "./TaskList";
import { TaskDetail } from "./TaskDetail";
import { TaskFormDialog } from "./TaskFormDialog";
import { TasksHelp } from "./TasksHelp";

/**
 * Tasks (packet V3-10) — scheduled tasks and attention requiring action: the
 * list (SCH-UI-001), the new/edit form, the detail with the occurrence history
 * (SCH-UI-002/003), and the schedule deep link intake (`?action=tasks&…`).
 * Polls over the existing HTTP routes — it never opens a WebSocket.
 */
export function TasksView({
  onOpenSession,
  onOpenConversation,
  onClose,
}: {
  /** Open a linked session in the pane. Wired by Pane like the other views. */
  onOpenSession?: (sessionId: string) => void;
  /** Open the exact assistant conversation behind an occurrence. */
  onOpenConversation?: (conversationId: string) => void;
  /** Optional close affordance, used on mobile where the tab strip is hidden. */
  onClose?: () => void;
}) {
  const { isMobile } = useViewport();
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [highlightOccurrenceId, setHighlightOccurrenceId] = useState<
    string | null
  >(null);
  const [showHelp, setShowHelp] = useState(false);
  const [form, setForm] = useState<{
    mode: "create" | "edit";
    schedule: ScheduleDefinition | null;
  } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  // What this client has SEEN: newest occurrence per task (last outcome) and
  // its still-active occurrence (overlap state + the faster poll tick).
  const [latestRunByTask, setLatestRunByTask] = useState<
    Record<string, ScheduleOccurrence>
  >({});
  const [activeByTask, setActiveByTask] = useState<
    Record<string, ScheduleOccurrence>
  >({});

  const anyActive = Object.keys(activeByTask).length > 0;
  const listQuery = useSchedulesQuery(true, anyActive);
  const schedules = useMemo(
    () => flattenSchedulePages(listQuery.data),
    [listQuery.data]
  );

  // Plain-words targets need the catalogs. All best-effort: a failed catalog
  // only degrades a row to its id, never blocks the list.
  const sessionsQuery = useSessionsQuery();
  const projectsQuery = useProjectsQuery();
  const conversationsQuery = useAssistantConversations(undefined);
  const workflowsQuery = useSavedWorkflows();

  const lookups = useMemo<TargetNameLookups>(
    () => ({
      sessionName: (id) =>
        sessionsQuery.data?.sessions.find((s) => s.id === id)?.name,
      conversationTitle: (id) =>
        conversationsQuery.data?.find((c) => c.id === id)?.title,
      projectName: (id) => projectsQuery.data?.find((p) => p.id === id)?.name,
      workflowName: (id) => workflowsQuery.data?.find((w) => w.id === id)?.name,
      agentLabel: (id) => AGENT_OPTIONS.find((a) => a.value === id)?.label,
    }),
    [
      sessionsQuery.data,
      conversationsQuery.data,
      projectsQuery.data,
      workflowsQuery.data,
    ]
  );

  // The push-notification / assistant deep link (`?action=tasks&schedule=…`):
  // open that task's detail and highlight the occurrence. Consumed once.
  useEffect(() => {
    function consume() {
      const target = takePendingTasksTarget();
      if (!target?.scheduleId) return;
      setSelectedId(target.scheduleId);
      setHighlightOccurrenceId(target.occurrenceId);
      setAnnouncement("Opening the linked scheduled task");
    }
    consume();
    return subscribePendingTasksTarget(consume);
  }, []);

  const handleRunsSeen = useCallback(
    (taskId: string, runs: ScheduleOccurrence[]) => {
      // Referential guards keep the seen-feed effect from looping on polls.
      const latest = runs[0];
      setLatestRunByTask((prev) =>
        prev[taskId] === latest ? prev : { ...prev, [taskId]: latest }
      );
      const active = runs.find(isOccurrenceActive) ?? null;
      setActiveByTask((prev) => {
        if ((prev[taskId] ?? null) === active) return prev;
        const next = { ...prev };
        if (active) next[taskId] = active;
        else delete next[taskId];
        return next;
      });
    },
    []
  );

  const handleRemoved = useCallback((taskId: string) => {
    setSelectedId(null);
    setHighlightOccurrenceId(null);
    setLatestRunByTask((prev) => {
      if (!(taskId in prev)) return prev;
      const next = { ...prev };
      delete next[taskId];
      return next;
    });
    setActiveByTask((prev) => {
      if (!(taskId in prev)) return prev;
      const next = { ...prev };
      delete next[taskId];
      return next;
    });
  }, []);

  const offline =
    typeof navigator !== "undefined" &&
    navigator.onLine === false &&
    !listQuery.isLoading;

  return (
    <div className="bg-background flex h-full min-h-0 w-full flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
        <span className="flex min-w-0 items-center gap-2">
          <CalendarClock className="h-4 w-4 flex-shrink-0" />
          <span className="text-sm font-medium">Tasks</span>
        </span>
        <div className="flex items-center gap-0.5">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setForm({ mode: "create", schedule: null })}
          >
            <Plus className="h-4 w-4" />
            New task
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="How Tasks works"
            title="How Tasks works"
            aria-pressed={showHelp}
            onClick={() => setShowHelp((v) => !v)}
          >
            <HelpCircle className="h-4 w-4" />
          </Button>
          {onClose && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close Tasks"
              title="Close Tasks"
              onClick={onClose}
            >
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>
      <p className="text-muted-foreground px-4 pb-2 text-xs">
        {SERVER_REQUIRED_NOTE}
      </p>

      {isMobile && selectedId ? (
        <div className="min-h-0 flex-1">
          <TaskDetail
            scheduleId={selectedId}
            highlightOccurrenceId={highlightOccurrenceId}
            onHighlight={setHighlightOccurrenceId}
            lookups={lookups}
            onOpenSession={onOpenSession}
            onOpenConversation={onOpenConversation}
            onBack={() => {
              setSelectedId(null);
              setHighlightOccurrenceId(null);
            }}
            onEdit={(schedule) => setForm({ mode: "edit", schedule })}
            onAnnounce={setAnnouncement}
            onRunsSeen={handleRunsSeen}
            onRemoved={handleRemoved}
          />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div
            className={`flex min-h-0 flex-col overflow-y-auto ${
              isMobile ? "w-full" : "w-80 shrink-0 border-r px-2"
            }`}
          >
            {showHelp ? (
              <div className="px-2 py-2">
                <TasksHelp onClose={() => setShowHelp(false)} />
              </div>
            ) : (
              <TaskList
                schedules={schedules}
                latestRunByTask={latestRunByTask}
                activeByTask={activeByTask}
                selectedId={selectedId}
                onSelect={(id) => {
                  setSelectedId(id);
                  setHighlightOccurrenceId(null);
                }}
                lookups={lookups}
                isLoading={listQuery.isLoading}
                isError={listQuery.isError}
                isFetching={listQuery.isFetching}
                offline={offline}
                onRetry={() => listQuery.refetch()}
                hasNextPage={listQuery.hasNextPage}
                isFetchingNextPage={listQuery.isFetchingNextPage}
                onLoadMore={() => listQuery.fetchNextPage()}
                onNewTask={() => setForm({ mode: "create", schedule: null })}
              />
            )}
            {/* UI-008: while fresh data is on screen, polling shows as a quiet
                stale-data state, never as loading. */}
            {listQuery.isFetching &&
            !listQuery.isLoading &&
            !listQuery.isError ? (
              <p className="text-muted-foreground px-3 pb-2 text-xs">
                Refreshing…
              </p>
            ) : null}
          </div>
          {!isMobile && selectedId ? (
            <div className="min-w-0 flex-1 overflow-y-auto">
              <TaskDetail
                scheduleId={selectedId}
                highlightOccurrenceId={highlightOccurrenceId}
                onHighlight={setHighlightOccurrenceId}
                lookups={lookups}
                onOpenSession={onOpenSession}
                onOpenConversation={onOpenConversation}
                onBack={() => {
                  setSelectedId(null);
                  setHighlightOccurrenceId(null);
                }}
                onEdit={(schedule) => setForm({ mode: "edit", schedule })}
                onAnnounce={setAnnouncement}
                onRunsSeen={handleRunsSeen}
                onRemoved={handleRemoved}
              />
            </div>
          ) : null}
        </div>
      )}

      <TaskFormDialog
        open={form !== null}
        mode={form?.mode ?? "create"}
        schedule={form?.schedule ?? null}
        sessions={sessionsQuery.data?.sessions ?? []}
        projects={projectsQuery.data ?? []}
        conversations={conversationsQuery.data ?? []}
        workflows={workflowsQuery.data ?? []}
        onClose={() => setForm(null)}
        onSaved={(saved) => {
          setForm(null);
          setAnnouncement(
            form?.mode === "edit"
              ? "Task saved — a new version was created"
              : "Task created"
          );
          setSelectedId(saved.id);
        }}
      />

      {/* UI-010: one restrained live region for action outcomes. */}
      <div role="status" aria-live="polite" className="sr-only">
        {announcement}
      </div>
    </div>
  );
}
