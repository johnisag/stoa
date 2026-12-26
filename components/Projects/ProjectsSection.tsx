"use client";

import { useMemo, useCallback, useState, useEffect, useRef } from "react";
import { useSnapshot } from "valtio";
import { Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { ProjectCard } from "./ProjectCard";
import { SessionCard } from "@/components/SessionCard";
import { selectionStore, selectionActions } from "@/stores/sessionSelection";
import { capIdleSessions } from "@/lib/session-list-cap";
import type { Session } from "@/lib/db";
import type { Project } from "@/lib/projects";
import type { RateLimitState } from "@/lib/rate-limit";

const UNFILED_CAP_KEY = "__unfiled__";

interface SessionStatus {
  sessionName: string;
  status: "idle" | "running" | "waiting" | "error" | "dead";
  lastLine?: string;
  rateLimit?: RateLimitState | null;
  hasPrompt?: boolean;
}

interface ProjectsSectionProps {
  projects: Project[];
  sessions: Session[];
  activeSessionId?: string;
  sessionStatuses?: Record<string, SessionStatus>;
  conflictCounts?: Record<string, number>;
  onEditProject?: (projectId: string) => void;
  onDeleteProject?: (projectId: string) => void;
  onRenameProject?: (projectId: string, newName: string) => void;
  onNewSession?: (projectId: string) => void;
  onOpenTerminal?: (projectId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onOpenSessionInTab?: (sessionId: string) => void;
  onMoveSession?: (
    sessionId: string,
    projectId: string | null,
    workingDirectory?: string
  ) => void;
  onForkSession?: (sessionId: string) => void;
  onDeleteSession?: (sessionId: string) => void;
  onRenameSession?: (sessionId: string, newName: string) => void;
}

export function ProjectsSection({
  projects,
  sessions,
  activeSessionId,
  sessionStatuses,
  conflictCounts,
  onEditProject,
  onDeleteProject,
  onRenameProject,
  onNewSession,
  onOpenTerminal,
  onSelectSession,
  onOpenSessionInTab,
  onMoveSession,
  onForkSession,
  onDeleteSession,
  onRenameSession,
}: ProjectsSectionProps) {
  const { selectedIds } = useSnapshot(selectionStore);
  const isInSelectMode = selectedIds.size > 0;

  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(new Set());
  const toggleProjectCollapsed = useCallback((projectId: string) => {
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }, []);

  const [showAll, setShowAll] = useState<Set<string>>(new Set());
  const toggleShowAll = useCallback((projectId: string) => {
    setShowAll((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }, []);

  const unfiledSessions = useMemo(
    () => sessions.filter((session) => !session.project_id),
    [sessions]
  );

  const allSessionIds = useMemo(() => {
    const ids: string[] = [];
    for (const project of projects) {
      for (const session of sessions) {
        if (session.project_id === project.id) ids.push(session.id);
      }
    }
    for (const session of unfiledSessions) ids.push(session.id);
    return ids;
  }, [projects, sessions, unfiledSessions]);

  const handleToggleSelect = useCallback(
    (sessionId: string, shiftKey: boolean) => {
      selectionActions.toggle(sessionId, shiftKey, allSessionIds);
    },
    [allSessionIds]
  );

  const sessionsByProject = useMemo(() => {
    const grouped: Record<string, Session[]> = {};
    for (const session of sessions) {
      if (!session.project_id) continue;
      (grouped[session.project_id] ??= []).push(session);
    }
    return grouped;
  }, [sessions]);

  // Keep a row mounted while its rename field or menu owns focus.
  const [focusedBlock, setFocusedBlock] = useState<string | null>(null);
  const lastPins = useRef<{
    sessions: Session[];
    activeSessionId?: string;
    ids: Set<string>;
    focused: string | null;
  } | null>(null);
  const last = lastPins.current;
  const same =
    last?.sessions === sessions && last.activeSessionId === activeSessionId;
  const heldPins = same ? last.ids : undefined;
  const focusPin = focusedBlock ?? (same ? last.focused : null);
  const pinnedIds = new Set<string>();
  useEffect(() => {
    lastPins.current = {
      sessions,
      activeSessionId,
      ids: pinnedIds,
      focused: focusedBlock,
    };
  });

  const pinnedByState = (session: Session) => {
    const status = sessionStatuses?.[session.id]?.status;
    return (
      session.id === activeSessionId ||
      status === "running" ||
      status === "waiting" ||
      status === "error" ||
      !!heldPins?.has(session.id)
    );
  };
  const isPinned = (session: Session) =>
    session.id === focusPin || pinnedByState(session);

  const renderSessionRows = (listSessions: Session[], sectionKey: string) => {
    const capped = capIdleSessions(listSessions, isPinned);
    for (const session of capped.visible) {
      if (pinnedByState(session)) pinnedIds.add(session.id);
    }
    const expandedAll = showAll.has(sectionKey);
    const visibleSessions =
      isInSelectMode || expandedAll ? listSessions : capped.visible;
    const showToggle = expandedAll
      ? capIdleSessions(listSessions, pinnedByState).hiddenCount > 0
      : capped.hiddenCount > 0;

    return (
      <>
        {visibleSessions.map((session) => (
          <div
            key={session.id}
            onFocus={() => setFocusedBlock(session.id)}
            onBlur={(event) => {
              if (
                event.relatedTarget &&
                !event.currentTarget.contains(event.relatedTarget)
              ) {
                setFocusedBlock(null);
              }
            }}
          >
            <SessionCard
              session={session}
              isActive={session.id === activeSessionId}
              tmuxStatus={sessionStatuses?.[session.id]?.status}
              hasPrompt={sessionStatuses?.[session.id]?.hasPrompt}
              lastLine={sessionStatuses?.[session.id]?.lastLine}
              conflictCount={conflictCounts?.[session.id]}
              rateLimited={!!sessionStatuses?.[session.id]?.rateLimit}
              rateLimitResetAt={
                sessionStatuses?.[session.id]?.rateLimit?.resetAt ?? null
              }
              projects={projects}
              isSelected={selectedIds.has(session.id)}
              isInSelectMode={isInSelectMode}
              onToggleSelect={handleToggleSelect}
              onSelect={onSelectSession}
              onOpenInTab={onOpenSessionInTab}
              onMoveToProject={onMoveSession}
              onFork={onForkSession}
              onDelete={onDeleteSession}
              onRename={onRenameSession}
            />
          </div>
        ))}

        {!isInSelectMode && showToggle && (
          <button
            type="button"
            aria-expanded={expandedAll}
            onClick={() => toggleShowAll(sectionKey)}
            className="text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-ring/60 flex h-11 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset md:h-8"
          >
            {expandedAll ? "Show less" : `Show ${capped.hiddenCount} more`}
          </button>
        )}
      </>
    );
  };

  return (
    <div>
      {projects.map((project) => {
        const projectSessions = sessionsByProject[project.id] || [];
        const expanded = !collapsedIds.has(project.id);

        return (
          <div key={project.id} className="mt-2 first:mt-0">
            <ProjectCard
              project={project}
              expanded={expanded}
              sessionCount={projectSessions.length}
              onToggleExpanded={() => toggleProjectCollapsed(project.id)}
              onEdit={
                onEditProject ? () => onEditProject(project.id) : undefined
              }
              onNewSession={
                onNewSession ? () => onNewSession(project.id) : undefined
              }
              onOpenTerminal={
                onOpenTerminal ? () => onOpenTerminal(project.id) : undefined
              }
              onDelete={
                onDeleteProject ? () => onDeleteProject(project.id) : undefined
              }
              onRename={
                onRenameProject
                  ? (newName) => onRenameProject(project.id, newName)
                  : undefined
              }
            />

            <div
              className={cn(
                "grid transition-[grid-template-rows] duration-200 ease-out",
                expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
              )}
            >
              <div className="overflow-hidden" inert={!expanded}>
                <div className="min-h-0 space-y-px">
                  {projectSessions.length === 0 ? (
                    onNewSession ? (
                      <button
                        type="button"
                        className="text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-ring/60 flex h-11 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset md:h-8"
                        onClick={() => onNewSession(project.id)}
                      >
                        <Plus className="h-3 w-3 shrink-0" />
                        New session
                      </button>
                    ) : null
                  ) : (
                    renderSessionRows(projectSessions, project.id)
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })}

      {unfiledSessions.length > 0 && (
        <div className="mt-2">
          <div className="flex h-11 items-center px-2 text-xs md:h-7">
            <span className="text-foreground min-w-0 flex-1 truncate">
              Unfiled sessions
            </span>
          </div>
          <div className="min-h-0 space-y-px">
            {renderSessionRows(unfiledSessions, UNFILED_CAP_KEY)}
          </div>
        </div>
      )}
    </div>
  );
}
