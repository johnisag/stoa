"use client";

import { useMemo, useCallback, useState, useEffect, useRef } from "react";
import { useSnapshot } from "valtio";
import { useTheme } from "next-themes";
import { ChevronRight, Plus, SquareTerminal } from "lucide-react";
import { cn } from "@/lib/utils";
import { ProjectCard } from "./ProjectCard";
import { SessionCard } from "@/components/SessionCard";
import { MiniTerminal } from "@/components/MiniTerminal";
import { useBackendType } from "@/hooks/useBackendType";
import { DevServerCard } from "@/components/DevServers/DevServerCard";
import { ProjectServersRow } from "@/components/DevServers/ProjectServersRow";
import { selectionStore, selectionActions } from "@/stores/sessionSelection";
import { capIdleSessions } from "@/lib/session-list-cap";
import type { Session, Group, DevServer } from "@/lib/db";
import type { ProjectWithDevServers } from "@/lib/projects";
import type { RateLimitState } from "@/lib/rate-limit";

interface SessionStatus {
  sessionName: string;
  status: "idle" | "running" | "waiting" | "error" | "dead";
  lastLine?: string;
  rateLimit?: RateLimitState | null;
  hasPrompt?: boolean;
  /** #19 verify badge: last turn-boundary verdict + short failing-output head. */
  verifyStatus?: string | null;
  verifyOutput?: string | null;
  verifyRanAt?: string | null;
  /** #21 budget badge: stage vs budget cap + parked flag. */
  budgetStage?: string;
  budgetParked?: boolean;
}

interface ProjectsSectionProps {
  projects: ProjectWithDevServers[];
  sessions: Session[];
  groups: Group[]; // For backward compatibility with SessionCard move feature
  activeSessionId?: string;
  sessionStatuses?: Record<string, SessionStatus>;
  /** session id → # of sessions sharing its working dir (≥2 = clobber warning). */
  conflictCounts?: Record<string, number>;
  summarizingSessionId?: string | null;
  devServers?: DevServer[];
  onToggleProject?: (projectId: string, expanded: boolean) => void;
  onEditProject?: (projectId: string) => void;
  onDeleteProject?: (projectId: string) => void;
  onRenameProject?: (projectId: string, newName: string) => void;
  onNewSession?: (projectId: string) => void;
  onOpenTerminal?: (projectId: string) => void;
  onSelectSession: (sessionId: string) => void;
  onOpenSessionInTab?: (sessionId: string) => void;
  onMoveSession?: (sessionId: string, projectId: string) => void;
  onForkSession?: (sessionId: string) => void;
  onSummarize?: (sessionId: string) => void;
  onDeleteSession?: (sessionId: string) => void;
  onRenameSession?: (sessionId: string, newName: string) => void;
  onCreatePR?: (sessionId: string) => void;
  onStartDevServer?: (projectId: string) => void;
  onStopDevServer?: (serverId: string) => Promise<void>;
  onRestartDevServer?: (serverId: string) => Promise<void>;
  onRemoveDevServer?: (serverId: string) => Promise<void>;
  onViewDevServerLogs?: (serverId: string) => void;
}

export function ProjectsSection({
  projects,
  sessions,
  groups,
  activeSessionId,
  sessionStatuses,
  conflictCounts,
  summarizingSessionId,
  devServers = [],
  onToggleProject,
  onEditProject,
  onDeleteProject,
  onRenameProject,
  onNewSession,
  onOpenTerminal,
  onSelectSession,
  onOpenSessionInTab,
  onMoveSession,
  onForkSession,
  onSummarize,
  onDeleteSession,
  onRenameSession,
  onCreatePR,
  onStartDevServer,
  onStopDevServer,
  onRestartDevServer,
  onRemoveDevServer,
  onViewDevServerLogs,
}: ProjectsSectionProps) {
  const { selectedIds } = useSnapshot(selectionStore);
  const isInSelectMode = selectedIds.size > 0;

  // Live worker mini-terminal: which worker rows are expanded. Only offered on
  // the pty backend (the observer attach is a pty-path primitive).
  const backend = useBackendType();
  // Match the full terminal's theme resolution so the preview isn't stuck dark.
  const { theme: currentTheme, resolvedTheme } = useTheme();
  const terminalTheme =
    (currentTheme === "system" ? resolvedTheme : currentTheme) || "dark";
  const [expandedWorkers, setExpandedWorkers] = useState<Set<string>>(
    new Set()
  );
  const toggleWorkerTerminal = useCallback((id: string) => {
    setExpandedWorkers((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);
  // Drop expanded ids for sessions that no longer exist (workers come and go),
  // so the Set can't grow unbounded. Returns the same ref when nothing changed.
  useEffect(() => {
    setExpandedWorkers((prev) => {
      if (prev.size === 0) return prev;
      const live = new Set(sessions.map((s) => s.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (live.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [sessions]);

  // Project ids the user expanded past the cap. Not persisted: a reload starts capped again.
  const [showAll, setShowAll] = useState<Set<string>>(new Set());
  const toggleShowAll = useCallback((projectId: string) => {
    setShowAll((prev) => {
      const next = new Set(prev);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }, []);

  // Flatten all session IDs for range selection (respecting render order)
  const allSessionIds = useMemo(() => {
    const ids: string[] = [];
    for (const project of projects) {
      const projectSessions = sessions.filter(
        (s) =>
          !s.conductor_session_id &&
          (s.project_id || "uncategorized") === project.id
      );
      for (const session of projectSessions) {
        ids.push(session.id);
        // Include workers under this session
        const workers = sessions.filter(
          (s) => s.conductor_session_id === session.id
        );
        for (const worker of workers) {
          ids.push(worker.id);
        }
      }
    }
    return ids;
  }, [projects, sessions]);

  // Handler for toggling session selection
  const handleToggleSelect = useCallback(
    (sessionId: string, shiftKey: boolean) => {
      selectionActions.toggle(sessionId, shiftKey, allSessionIds);
    },
    [allSessionIds]
  );

  // Group sessions by project (excluding workers) and workers by conductor —
  // recomputed only when `sessions` changes, not on every status-delta render.
  const sessionsByProject = useMemo(() => {
    const acc: Record<string, Session[]> = {};
    for (const session of sessions) {
      if (session.conductor_session_id) continue; // workers grouped below
      const projectId = session.project_id || "uncategorized";
      if (!acc[projectId]) acc[projectId] = [];
      acc[projectId].push(session);
    }
    return acc;
  }, [sessions]);

  const workersByConduct = useMemo(() => {
    const acc: Record<string, Session[]> = {};
    for (const session of sessions) {
      if (!session.conductor_session_id) continue;
      if (!acc[session.conductor_session_id])
        acc[session.conductor_session_id] = [];
      acc[session.conductor_session_id].push(session);
    }
    return acc;
  }, [sessions]);

  // Dev servers grouped by project (all + the running subset), precomputed in a
  // single O(devServers) pass so the per-project lookups in the render loop are
  // O(1) instead of the old O(projects × devServers) filter-per-project.
  const { devServersByProject, runningDevServersByProject } = useMemo(() => {
    const all: Record<string, DevServer[]> = {};
    const running: Record<string, DevServer[]> = {};
    for (const ds of devServers) {
      if (!all[ds.project_id]) all[ds.project_id] = [];
      all[ds.project_id].push(ds);
      if (ds.status === "running") {
        if (!running[ds.project_id]) running[ds.project_id] = [];
        running[ds.project_id].push(ds);
      }
    }
    return { devServersByProject: all, runningDevServersByProject: running };
  }, [devServers]);

  // The session block that holds focus. A new list must not unmount it mid-rename or with its
  // menu open, so it stays pinned until focus moves to something outside the block.
  const [focusedBlock, setFocusedBlock] = useState<string | null>(null);

  // The pins of the last render. A pin holds until the list changes (React Query keeps
  // `sessions` between polls; the next poll moves a session whose turn just ended to the top)
  // or the session in view changes, so a status tick never hides a row, nor a view open in it.
  // Until then a sixth idle row can show.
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
  // The focus pin is not held, or every row focus passed through would stay. Only while no
  // block holds focus does the last render's block stay, for one render: moving between a row
  // and its menu (a portal) clears and sets it in two renders.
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

  const busy = (id: string) => {
    const s = sessionStatuses?.[id]?.status;
    return s === "running" || s === "waiting" || s === "error";
  };
  // Always shown: running, needs you, failed, the session in view, a held pin (above), and a
  // conductor with such a worker or with a worker whose live output is open (hiding the block
  // would close that view).
  const pinnedByState = (session: Session) =>
    session.id === activeSessionId ||
    busy(session.id) ||
    !!heldPins?.has(session.id) ||
    (workersByConduct[session.id] ?? []).some(
      (w) => w.id === activeSessionId || busy(w.id) || expandedWorkers.has(w.id)
    );
  // The block that holds focus shows too.
  const isPinned = (session: Session) =>
    session.id === focusPin || pinnedByState(session);

  return (
    <div>
      {projects.map((project) => {
        const projectSessions = sessionsByProject[project.id] || [];
        const runningServers = runningDevServersByProject[project.id] || [];
        const projectDevServers = devServersByProject[project.id] || [];
        const capped = capIdleSessions(projectSessions, isPinned);
        for (const s of capped.visible)
          if (pinnedByState(s)) pinnedIds.add(s.id);
        const expandedAll = showAll.has(project.id);
        // Multi-select needs every row on screen: a selected row must never be hidden.
        const visibleSessions =
          isInSelectMode || expandedAll ? projectSessions : capped.visible;
        // Expanded, Show less stays while collapsing would hide a row. The focus pin is left
        // out: it frees a slot, so one row past the cap plus a focused row would remove it.
        const showToggle = expandedAll
          ? capIdleSessions(projectSessions, pinnedByState).hiddenCount > 0
          : capped.hiddenCount > 0;

        return (
          <div key={project.id} className="mt-2 first:mt-0">
            {/* Project header */}
            <ProjectCard
              project={project}
              sessionCount={projectSessions.length}
              runningDevServers={runningServers}
              onToggleExpanded={(expanded) =>
                onToggleProject?.(project.id, expanded)
              }
              onEdit={
                !project.is_uncategorized && onEditProject
                  ? () => onEditProject(project.id)
                  : undefined
              }
              onNewSession={
                onNewSession ? () => onNewSession(project.id) : undefined
              }
              onOpenTerminal={
                onOpenTerminal ? () => onOpenTerminal(project.id) : undefined
              }
              onStartDevServer={
                !project.is_uncategorized && onStartDevServer
                  ? () => onStartDevServer(project.id)
                  : undefined
              }
              onDelete={
                !project.is_uncategorized && onDeleteProject
                  ? () => onDeleteProject(project.id)
                  : undefined
              }
              onRename={
                onRenameProject
                  ? (newName) => onRenameProject(project.id, newName)
                  : undefined
              }
            />

            {/* Project contents when expanded — animated via CSS grid-rows */}
            <div
              className={cn(
                "grid transition-[grid-template-rows] duration-200 ease-out",
                project.expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
              )}
            >
              {/* A collapsed project stays mounted for the animation; inert keeps its
                  rows out of the Tab order and the accessibility tree. */}
              <div className="overflow-hidden" inert={!project.expanded}>
                <div className="min-h-0 space-y-px">
                  {/* Project sessions */}
                  {projectSessions.length === 0 &&
                  projectDevServers.length === 0 ? (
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
                  ) : projectSessions.length === 0 ? null : (
                    visibleSessions.map((session) => {
                      const workers = workersByConduct[session.id] || [];
                      const hasWorkers = workers.length > 0;

                      return (
                        <div
                          key={session.id}
                          className="space-y-px"
                          // React focus events also bubble out of the row's menus (portals).
                          // A move between the row and its menu clears and sets in turn; the
                          // one-render hold (above) covers the gap. Focus that goes nowhere
                          // (a click on the text of a view open in the row, another window)
                          // keeps the pin.
                          onFocus={() => setFocusedBlock(session.id)}
                          onBlur={(e) => {
                            if (
                              e.relatedTarget &&
                              !e.currentTarget.contains(e.relatedTarget)
                            )
                              setFocusedBlock(null);
                          }}
                        >
                          <div className="flex items-center gap-1">
                            <div className="min-w-0 flex-1">
                              <SessionCard
                                session={session}
                                isActive={session.id === activeSessionId}
                                isSummarizing={
                                  summarizingSessionId === session.id
                                }
                                tmuxStatus={
                                  sessionStatuses?.[session.id]?.status
                                }
                                hasPrompt={
                                  sessionStatuses?.[session.id]?.hasPrompt
                                }
                                lastLine={
                                  sessionStatuses?.[session.id]?.lastLine
                                }
                                conflictCount={conflictCounts?.[session.id]}
                                rateLimited={
                                  !!sessionStatuses?.[session.id]?.rateLimit
                                }
                                rateLimitResetAt={
                                  sessionStatuses?.[session.id]?.rateLimit
                                    ?.resetAt ?? null
                                }
                                verifyStatus={
                                  sessionStatuses?.[session.id]?.verifyStatus
                                }
                                verifyOutput={
                                  sessionStatuses?.[session.id]?.verifyOutput
                                }
                                verifyRanAt={
                                  sessionStatuses?.[session.id]?.verifyRanAt
                                }
                                budgetStage={
                                  sessionStatuses?.[session.id]?.budgetStage
                                }
                                budgetParked={
                                  sessionStatuses?.[session.id]?.budgetParked
                                }
                                groups={groups}
                                projects={projects}
                                isSelected={selectedIds.has(session.id)}
                                isInSelectMode={isInSelectMode}
                                onToggleSelect={handleToggleSelect}
                                onSelect={onSelectSession}
                                onOpenInTab={onOpenSessionInTab}
                                onMoveToProject={onMoveSession}
                                onFork={onForkSession}
                                onSummarize={onSummarize}
                                onDelete={onDeleteSession}
                                onRename={onRenameSession}
                                onCreatePR={onCreatePR}
                              />
                            </div>
                            {/* Workers badge */}
                            {hasWorkers && (
                              <span
                                title={`${workers.length} ${workers.length === 1 ? "worker" : "workers"}`}
                                className="bg-muted text-muted-foreground shrink-0 rounded px-1 text-[10px]"
                              >
                                {workers.length}
                              </span>
                            )}
                          </div>

                          {/* Nested workers */}
                          {hasWorkers && (
                            <div className="space-y-px pl-4">
                              {workers.map((worker) => {
                                const canPeek =
                                  backend === "pty" && !!worker.tmux_name;
                                const expanded = expandedWorkers.has(worker.id);
                                return (
                                  <div key={worker.id}>
                                    <div className="flex items-stretch gap-1">
                                      {canPeek && (
                                        <button
                                          type="button"
                                          onClick={() =>
                                            toggleWorkerTerminal(worker.id)
                                          }
                                          title={
                                            expanded
                                              ? "Hide live output"
                                              : "Watch live output"
                                          }
                                          aria-label="Toggle live worker output"
                                          aria-expanded={expanded}
                                          className="text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-ring/60 flex w-11 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset md:w-5"
                                        >
                                          {expanded ? (
                                            <SquareTerminal className="h-3.5 w-3.5" />
                                          ) : (
                                            <ChevronRight className="h-3.5 w-3.5" />
                                          )}
                                        </button>
                                      )}
                                      <div className="min-w-0 flex-1">
                                        <SessionCard
                                          session={worker}
                                          isActive={
                                            worker.id === activeSessionId
                                          }
                                          tmuxStatus={
                                            sessionStatuses?.[worker.id]?.status
                                          }
                                          hasPrompt={
                                            sessionStatuses?.[worker.id]
                                              ?.hasPrompt
                                          }
                                          lastLine={
                                            sessionStatuses?.[worker.id]
                                              ?.lastLine
                                          }
                                          rateLimited={
                                            !!sessionStatuses?.[worker.id]
                                              ?.rateLimit
                                          }
                                          rateLimitResetAt={
                                            sessionStatuses?.[worker.id]
                                              ?.rateLimit?.resetAt ?? null
                                          }
                                          verifyStatus={
                                            sessionStatuses?.[worker.id]
                                              ?.verifyStatus
                                          }
                                          verifyOutput={
                                            sessionStatuses?.[worker.id]
                                              ?.verifyOutput
                                          }
                                          verifyRanAt={
                                            sessionStatuses?.[worker.id]
                                              ?.verifyRanAt
                                          }
                                          budgetStage={
                                            sessionStatuses?.[worker.id]
                                              ?.budgetStage
                                          }
                                          budgetParked={
                                            sessionStatuses?.[worker.id]
                                              ?.budgetParked
                                          }
                                          groups={groups}
                                          projects={projects}
                                          isSelected={selectedIds.has(
                                            worker.id
                                          )}
                                          isInSelectMode={isInSelectMode}
                                          onToggleSelect={handleToggleSelect}
                                          onSelect={onSelectSession}
                                          onOpenInTab={onOpenSessionInTab}
                                          onDelete={onDeleteSession}
                                          onRename={onRenameSession}
                                        />
                                      </div>
                                    </div>
                                    {canPeek &&
                                      expanded &&
                                      worker.tmux_name && (
                                        <MiniTerminal
                                          key={worker.tmux_name}
                                          attachKey={worker.tmux_name}
                                          theme={terminalTheme}
                                        />
                                      )}
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </div>
                      );
                    })
                  )}

                  {!isInSelectMode && showToggle && (
                    <button
                      type="button"
                      aria-expanded={expandedAll}
                      onClick={() => toggleShowAll(project.id)}
                      className="text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-ring/60 flex h-11 w-full items-center gap-1.5 rounded-md px-2 text-left text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset md:h-8"
                    >
                      {expandedAll
                        ? "Show less"
                        : `Show ${capped.hiddenCount} more`}
                    </button>
                  )}

                  {/* Dev servers for this project, folded into one row */}
                  <ProjectServersRow servers={projectDevServers}>
                    {projectDevServers.map((server) => (
                      <DevServerCard
                        key={server.id}
                        server={server}
                        onStart={
                          onRestartDevServer
                            ? (id) => onRestartDevServer(id)
                            : async () => {}
                        }
                        onStop={onStopDevServer || (async () => {})}
                        onRestart={onRestartDevServer || (async () => {})}
                        onRemove={onRemoveDevServer || (async () => {})}
                        onViewLogs={
                          onViewDevServerLogs
                            ? (id) => onViewDevServerLogs(id)
                            : () => {}
                        }
                      />
                    ))}
                  </ProjectServersRow>
                </div>
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
