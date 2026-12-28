"use client";

import {
  useMemo,
  useCallback,
  useState,
  useEffect,
  useId,
  useRef,
} from "react";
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
const HIDDEN_ANCESTOR = "[inert], [hidden], [aria-hidden='true']";
const RECOVERY_RETRY_MS = 50;
const RECOVERY_MAX_ATTEMPTS = 20; // 20 * 50ms = 1s window, well past 200ms exit.

// Radix dialogs keep their DOM (and focus) mounted during their 200ms exit
// animation, and hidden view panes use CSS `hidden` (display: none), not the
// hidden attribute. Check computed display up the tree so focus never lands in
// a hidden pane.
function isHiddenFocusTarget(el: HTMLElement): boolean {
  if (el.closest(HIDDEN_ANCESTOR)) return true;
  if (typeof window.getComputedStyle !== "function") return false;
  for (let node: HTMLElement | null = el; node; node = node.parentElement) {
    if (window.getComputedStyle(node).display === "none") return true;
  }
  return false;
}

/**
 * Moves focus to the next neighbor's Actions trigger (or the previous one when
 * the tail was deleted, or the list container when none remain) after a focused
 * project's row was removed. Retries while a closing dialog's exit animation
 * still holds focus; stops immediately once focus lands or another owner takes
 * it. Returns a cancel function.
 */
function startProjectFocusRecovery(
  sectionRef: React.RefObject<HTMLDivElement | null>,
  rowRefs: React.RefObject<Map<string, HTMLDivElement>>,
  currentIdsRef: React.RefObject<string[]>,
  removedId: string,
  prevIds: string[]
): () => void {
  let cancelled = false;
  let attempts = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const cancel = () => {
    cancelled = true;
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const scheduleNextCheck = () => {
    if (attempts++ >= RECOVERY_MAX_ATTEMPTS) {
      cancel();
      return;
    }
    timer = setTimeout(run, RECOVERY_RETRY_MS);
  };

  const run = () => {
    if (cancelled) return;
    const active = document.activeElement;
    const activeDialogContent = active?.closest('[data-slot="dialog-content"]');
    if (activeDialogContent) {
      if (activeDialogContent.getAttribute("data-state") === "open") {
        // An open dialog owns focus — never pull focus out of it.
        cancel();
        return;
      }
      // A closing dialog keeps focus until its exit animation unmounts it.
      scheduleNextCheck();
      return;
    }
    const focusIsUnsettled =
      !active ||
      active === document.body ||
      active === document.documentElement;
    if (!focusIsUnsettled && active !== sectionRef.current) {
      // Another control took focus meanwhile — leave it alone.
      cancel();
      return;
    }
    if (
      document.querySelector('[data-slot="dialog-content"][data-state="open"]')
    ) {
      scheduleNextCheck();
      return;
    }

    const section = sectionRef.current;
    if (!section || isHiddenFocusTarget(section)) {
      cancel();
      return;
    }

    // Nearest surviving neighbors in original order (next first, then previous
    // walking backwards), falling back to the list container. Read currentIdsRef
    // at each attempt so neighbors removed during the dialog exit don't mislead.
    const removedIndex = prevIds.indexOf(removedId);
    const neighborIds = [
      ...prevIds.slice(removedIndex + 1),
      ...prevIds.slice(0, removedIndex).reverse(),
    ];
    const currentIds = new Set(currentIdsRef.current);
    const candidates: (HTMLElement | null | undefined)[] = neighborIds.map(
      (id) =>
        currentIds.has(id)
          ? rowRefs.current
              .get(id)
              ?.querySelector<HTMLElement>("button[data-project-actions]")
          : null
    );
    candidates.push(section);
    for (const target of candidates) {
      if (!target || isHiddenFocusTarget(target)) continue;
      target.focus({ preventScroll: true });
      if (document.activeElement === target) {
        cancel();
        return;
      }
    }
    scheduleNextCheck();
  };

  run();
  return cancel;
}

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

  // Focus fallback when a project row that owned focus is deleted (its confirm
  // opener and Actions trigger both unmount). Unrelated confirms or focus another
  // control already took are never touched.
  const panelIdPrefix = `project-sessions-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const sectionRef = useRef<HTMLDivElement>(null);
  const rowRefs = useRef(new Map<string, HTMLDivElement>());
  const lastFocusedProjectId = useRef<string | null>(null);
  const prevProjectIdsRef = useRef<string[]>(projects.map((p) => p.id));
  const currentIdsRef = useRef<string[]>(prevProjectIdsRef.current);
  const recoveryCancelRef = useRef<(() => void) | null>(null);
  useEffect(
    () => () => {
      recoveryCancelRef.current?.();
      recoveryCancelRef.current = null;
    },
    []
  );
  useEffect(() => {
    const prevIds = prevProjectIdsRef.current;
    const nextIds = projects.map((p) => p.id);
    prevProjectIdsRef.current = nextIds;
    currentIdsRef.current = nextIds;
    const nextSet = new Set(nextIds);
    const removedIds = new Set(prevIds.filter((id) => !nextSet.has(id)));
    const focusedId = lastFocusedProjectId.current;
    if (removedIds.size === 0 || !focusedId || !removedIds.has(focusedId)) {
      return;
    }

    recoveryCancelRef.current?.();
    recoveryCancelRef.current = startProjectFocusRecovery(
      sectionRef,
      rowRefs,
      currentIdsRef,
      focusedId,
      prevIds
    );
  });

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
            className="text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-ring/60 flex h-11 w-full items-center gap-1.5 rounded-md px-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset md:h-8"
          >
            {expandedAll ? "Show less" : `Show ${capped.hiddenCount} more`}
          </button>
        )}
      </>
    );
  };

  return (
    <div
      ref={sectionRef}
      role="group"
      aria-label="Projects"
      tabIndex={-1}
      className="focus-visible:ring-ring/60 outline-none focus-visible:ring-2"
    >
      {projects.map((project) => {
        const projectSessions = sessionsByProject[project.id] || [];
        const expanded = !collapsedIds.has(project.id);
        // Instance-unique prefix: SessionList and ProjectsView can both mount
        // ProjectsSection with the same projects at once.
        const contentId = `${panelIdPrefix}-project-${project.id}`;

        return (
          <div
            key={project.id}
            ref={(el) => {
              if (el) rowRefs.current.set(project.id, el);
              else rowRefs.current.delete(project.id);
            }}
            className="mt-2 first:mt-0"
            onFocus={() => {
              lastFocusedProjectId.current = project.id;
            }}
            onPointerDownCapture={() => {
              lastFocusedProjectId.current = project.id;
            }}
            onBlur={(event) => {
              const next = event.relatedTarget;
              if (!next || event.currentTarget.contains(next)) return;
              // Focus crossing into a portal menu or dialog from this row still
              // belongs to it; an unrelated control elsewhere releases it.
              if (
                next instanceof Element &&
                next.closest('[role="menu"], [role="dialog"]')
              ) {
                return;
              }
              lastFocusedProjectId.current = null;
            }}
          >
            <ProjectCard
              project={project}
              expanded={expanded}
              contentId={contentId}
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
              id={contentId}
              className={cn(
                "grid transition-[grid-template-rows] duration-200 ease-out",
                expanded ? "grid-rows-[1fr]" : "grid-rows-[0fr]"
              )}
            >
              <div className="overflow-hidden" inert={!expanded}>
                <div className="border-border/60 ml-3.5 min-h-0 space-y-px border-l pl-1.5">
                  {projectSessions.length === 0 ? (
                    onNewSession ? (
                      <button
                        type="button"
                        className="text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground focus-visible:ring-ring/60 flex h-11 w-full items-center gap-1.5 rounded-md px-2 text-left text-sm transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset md:h-8"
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
          <div className="flex h-11 items-center px-2 text-sm font-medium md:h-7">
            <span className="text-foreground min-w-0 flex-1 truncate">
              Unfiled sessions
            </span>
          </div>
          <div className="border-border/60 ml-3.5 min-h-0 space-y-px border-l pl-1.5">
            {renderSessionRows(unfiledSessions, UNFILED_CAP_KEY)}
          </div>
        </div>
      )}
    </div>
  );
}
