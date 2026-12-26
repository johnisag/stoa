"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { CalendarClock, HelpCircle, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useViewport } from "@/hooks/useViewport";
import { useSessionsQuery } from "@/data/sessions/queries";
import { useProjectsQuery } from "@/data/projects/queries";
import { AGENT_OPTIONS } from "@/components/NewSessionDialog/NewSessionDialog.types";
import {
  subscribePendingTasksTarget,
  takePendingTasksTarget,
} from "@/lib/tasks-intake";
import type { TaskDefinition } from "@/lib/schedule-contract";
import {
  SERVER_REQUIRED_NOTE,
  type TargetNameLookups,
} from "@/lib/schedule-form";
import { flattenTaskPages, useTasksQuery } from "@/data/tasks/queries";
import { TaskList } from "./TaskList";
import { TaskDetail } from "./TaskDetail";
import { TaskFormDialog } from "./TaskFormDialog";
import { TasksHelp } from "./TasksHelp";

/**
 * Tasks — simple durable tasks: list, new/edit form (two targets, four rule
 * kinds), detail with pause/resume/run now/delete and immutable occurrence
 * history, plus help. Talks only to /api/tasks via data/tasks.
 */
export function TasksView({
  onOpenSession,
  onClose,
}: {
  onOpenSession?: (sessionId: string) => void;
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
    task: TaskDefinition | null;
  } | null>(null);
  const [announcement, setAnnouncement] = useState("");

  const listQuery = useTasksQuery();
  const tasks = useMemo(
    () => flattenTaskPages(listQuery.data),
    [listQuery.data]
  );
  const sessionsQuery = useSessionsQuery();
  const projectsQuery = useProjectsQuery();

  const lookups = useMemo<TargetNameLookups>(
    () => ({
      sessionName: (id) =>
        sessionsQuery.data?.sessions.find((s) => s.id === id)?.name,
      projectName: (id) => projectsQuery.data?.find((p) => p.id === id)?.name,
      agentLabel: (id) => AGENT_OPTIONS.find((a) => a.value === id)?.label,
    }),
    [sessionsQuery.data, projectsQuery.data]
  );

  useEffect(() => {
    function consume() {
      const target = takePendingTasksTarget();
      if (!target?.scheduleId) return;
      setSelectedId(target.scheduleId);
      setHighlightOccurrenceId(target.occurrenceId);
      setAnnouncement("Opening the linked task");
    }
    consume();
    return subscribePendingTasksTarget(consume);
  }, []);

  const handleRemoved = useCallback(() => {
    setSelectedId(null);
    setHighlightOccurrenceId(null);
  }, []);

  const detailProps = selectedId
    ? {
        taskId: selectedId,
        highlightOccurrenceId,
        onHighlight: setHighlightOccurrenceId,
        lookups,
        onOpenSession,
        onBack: () => {
          setSelectedId(null);
          setHighlightOccurrenceId(null);
        },
        onEdit: (task: TaskDefinition) => setForm({ mode: "edit", task }),
        onAnnounce: setAnnouncement,
        onRemoved: handleRemoved,
      }
    : null;

  return (
    <div className="bg-background flex h-full min-h-0 w-full flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
        <span className="flex min-w-0 items-center gap-2">
          <CalendarClock className="h-4 w-4 flex-shrink-0" />
          <span className="text-sm font-medium">Tasks</span>
        </span>
        <div className="flex items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setForm({ mode: "create", task: null })}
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
          {onClose ? (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close Tasks"
              title="Close Tasks"
              onClick={onClose}
            >
              <X className="h-4 w-4" />
            </Button>
          ) : null}
        </div>
      </div>
      <p className="text-muted-foreground px-4 pb-2 text-xs">
        {SERVER_REQUIRED_NOTE}
      </p>

      {isMobile && detailProps ? (
        <div className="min-h-0 flex-1 overflow-y-auto">
          <TaskDetail {...detailProps} />
        </div>
      ) : (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-h-0 w-full flex-col overflow-y-auto md:w-80 md:shrink-0 md:border-r">
            {showHelp ? (
              <div className="px-2 py-2">
                <TasksHelp onClose={() => setShowHelp(false)} />
              </div>
            ) : (
              <TaskList
                tasks={tasks}
                selectedId={selectedId}
                onSelect={(id) => {
                  setSelectedId(id);
                  setHighlightOccurrenceId(null);
                }}
                lookups={lookups}
                isLoading={listQuery.isLoading}
                isError={listQuery.isError}
                hasNextPage={!!listQuery.hasNextPage}
                isFetchingNextPage={listQuery.isFetchingNextPage}
                onLoadMore={() => listQuery.fetchNextPage()}
                onRetry={() => listQuery.refetch()}
                onNewTask={() => setForm({ mode: "create", task: null })}
              />
            )}
          </div>
          {!isMobile && detailProps ? (
            <div className="min-w-0 flex-1 overflow-y-auto">
              <TaskDetail {...detailProps} />
            </div>
          ) : null}
        </div>
      )}

      <TaskFormDialog
        open={form !== null}
        mode={form?.mode ?? "create"}
        task={form?.task ?? null}
        sessions={(sessionsQuery.data?.sessions ?? []).map((s) => ({
          id: s.id,
          name: s.name,
          status: s.status,
        }))}
        projects={(projectsQuery.data ?? []).map((p) => ({
          id: p.id,
          name: p.name,
        }))}
        onClose={() => setForm(null)}
        onSaved={(saved) => {
          setForm(null);
          setAnnouncement(modeAnnounce(form?.mode));
          setSelectedId(saved.id);
        }}
      />

      <div role="status" aria-live="polite" className="sr-only">
        {announcement}
      </div>
    </div>
  );
}

function modeAnnounce(mode: "create" | "edit" | undefined): string {
  return mode === "edit" ? "Task saved" : "Task created";
}
