"use client";

import { useState, useMemo, useRef } from "react";
import { ProjectsSection, ProjectSettingsDialog } from "@/components/Projects";
import { FolderPicker } from "@/components/FolderPicker";
import { SelectionToolbar } from "./SelectionToolbar";
import { SidebarTop } from "./SidebarTop";
import { useSessionListMutations } from "./hooks/useSessionListMutations";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import { ProjectSectionSkeleton } from "@/components/ui/skeleton";
import { Plus, FolderPlus, AlertCircle, RefreshCw } from "lucide-react";
import { useViewport } from "@/hooks/useViewport";
import { usePullToRefresh } from "@/hooks/usePullToRefresh";
import { cn } from "@/lib/utils";
import type { Project } from "@/lib/projects";
import { baseName } from "@/lib/path-display";
import { detectSharedCheckouts } from "@/lib/worktree-conflict";
import { toast } from "sonner";

// Data hooks
import { useSessionsQuery } from "@/data/sessions";
import { useProjectsQuery, useCreateProject } from "@/data/projects";

import type { SessionListProps } from "./SessionList.types";

export type { SessionListProps } from "./SessionList.types";

export function SessionList({
  activeSessionId,
  sessionStatuses,
  onSelect,
  onOpenInTab,
  onNewSessionInProject,
  onOpenTerminal,
  onCollapse,
  collapseLabel,
  collapseAriaExpanded,
  collapseAriaControls,
  onNewSession,
  onQuickSwitch,
  onOpenSessions,
  onOpenProjects,
  onOpenTasks,
  onOpenSearch,
  onOpenFiles,
  onOpenGit,
}: SessionListProps) {
  const {
    data: sessionsData,
    isPending: isSessionsPending,
    isError: isSessionsError,
    error: sessionsError,
  } = useSessionsQuery();
  const {
    data: projects = [],
    isPending: isProjectsPending,
    isError: isProjectsError,
  } = useProjectsQuery();

  const isInitialLoading = isSessionsPending || isProjectsPending;
  const hasError = isSessionsError || isProjectsError;

  const sessions = useMemo(
    () => sessionsData?.sessions ?? [],
    [sessionsData?.sessions]
  );

  const mutations = useSessionListMutations({
    onSelectSession: onSelect,
    activeSessionId,
  });

  // #41: pull-to-refresh (mobile only). Reads scrollTop off the ScrollArea's
  // real scroll viewport so it only arms at the very top and never fights scroll.
  const { isMobile } = useViewport();
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const pull = usePullToRefresh({
    enabled: isMobile,
    onRefresh: mutations.handleRefresh,
    scrollRef: scrollViewportRef,
  });

  const createProject = useCreateProject();

  // Local UI state
  const [showFolderPicker, setShowFolderPicker] = useState(false);
  const [editingProject, setEditingProject] = useState<Project | null>(null);

  // Flatten all session IDs for bulk operations
  const allSessionIds = useMemo(() => sessions.map((s) => s.id), [sessions]);

  // Worktree-conflict map: session id → how many LIVE sessions share its working
  // directory (≥2 = clobber risk). Only sessions with a live pty count.
  const conflictCounts = useMemo(
    () =>
      detectSharedCheckouts(sessions, {
        isLive: (id) => {
          const st = sessionStatuses?.[id]?.status;
          return st != null && st !== "dead";
        },
        homeDir: sessionsData?.homeDir,
        caseInsensitive: sessionsData?.isWindows,
      }),
    [sessions, sessionStatuses, sessionsData?.homeDir, sessionsData?.isWindows]
  );

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Sidebar top: wordmark, collapse, primary destinations, sessions menu */}
      <SidebarTop
        onCollapse={onCollapse}
        collapseLabel={collapseLabel}
        collapseAriaExpanded={collapseAriaExpanded}
        collapseAriaControls={collapseAriaControls}
        onNewSession={onNewSession}
        onQuickSwitch={onQuickSwitch}
        onOpenSessions={onOpenSessions}
        onOpenProjects={onOpenProjects}
        onOpenTasks={onOpenTasks}
        onOpenSearch={onOpenSearch}
        onOpenFiles={onOpenFiles}
        onOpenGit={onOpenGit}
        onOpenProject={() => setShowFolderPicker(true)}
      />

      {/* Selection Toolbar */}
      <SelectionToolbar
        allSessionIds={allSessionIds}
        onDeleteSessions={mutations.handleBulkDelete}
      />

      {/* Session list */}
      <ScrollArea
        className="relative w-full flex-1"
        viewportRef={scrollViewportRef}
        onTouchStart={pull.bind.onTouchStart}
        onTouchMove={pull.bind.onTouchMove}
        onTouchEnd={pull.bind.onTouchEnd}
        onTouchCancel={pull.bind.onTouchEnd}
      >
        {isMobile && pull.distance > 0 && (
          <div
            className="text-muted-foreground pointer-events-none absolute inset-x-0 top-0 z-10 flex items-center justify-center overflow-hidden"
            style={{ height: pull.distance }}
            aria-hidden="true"
          >
            <RefreshCw
              className={cn(
                "h-4 w-4 transition-opacity",
                pull.isRefreshing && "animate-spin",
                pull.isArmed ? "opacity-100" : "opacity-60"
              )}
              style={
                pull.isRefreshing
                  ? undefined
                  : { transform: `rotate(${pull.distance * 3}deg)` }
              }
            />
          </div>
        )}
        <div className="max-w-full space-y-0.5 px-1.5 py-1">
          {isInitialLoading && <ProjectSectionSkeleton count={2} />}

          {hasError && !isInitialLoading && (
            <div className="flex flex-col items-center justify-center px-4 py-12">
              <AlertCircle className="text-destructive/50 mb-3 h-10 w-10" />
              <p className="text-destructive mb-2 text-sm">
                Failed to load sessions
              </p>
              <p className="text-muted-foreground mb-4 text-xs">
                {sessionsError?.message || "Unknown error"}
              </p>
              <Button
                variant="outline"
                onClick={mutations.handleRefresh}
                className="gap-2"
              >
                Retry
              </Button>
            </div>
          )}

          {!isInitialLoading &&
            !hasError &&
            sessions.length === 0 &&
            projects.length === 0 && (
              <div className="flex flex-col items-center justify-center px-4 py-12">
                <FolderPlus className="text-muted-foreground/50 mb-3 h-10 w-10" />
                <p className="text-muted-foreground mb-4 text-center text-sm">
                  Start a session in a folder — Stoa registers its project
                  automatically
                </p>
                <Button onClick={() => onNewSession?.()} className="gap-2">
                  <Plus className="h-4 w-4" />
                  New session
                </Button>
              </div>
            )}

          {/* Content - Projects + Unfiled sessions */}
          {!isInitialLoading &&
            !hasError &&
            (projects.length > 0 || sessions.length > 0) && (
              <ProjectsSection
                projects={projects}
                sessions={sessions}
                activeSessionId={activeSessionId}
                sessionStatuses={sessionStatuses}
                conflictCounts={conflictCounts}
                onEditProject={(projectId) => {
                  const project = projects.find((p) => p.id === projectId);
                  if (project) setEditingProject(project);
                }}
                onDeleteProject={mutations.handleDeleteProject}
                onRenameProject={mutations.handleRenameProject}
                onNewSession={onNewSessionInProject}
                onOpenTerminal={onOpenTerminal}
                onSelectSession={onSelect}
                onOpenSessionInTab={onOpenInTab}
                onMoveSession={mutations.handleMoveSessionToProject}
                onForkSession={mutations.handleForkSession}
                onDeleteSession={mutations.handleDeleteSession}
                onRenameSession={mutations.handleRenameSession}
              />
            )}
        </div>
      </ScrollArea>

      {/* Folder Picker for Open Project */}
      {showFolderPicker && (
        <FolderPicker
          initialPath="~"
          onClose={() => setShowFolderPicker(false)}
          onSelect={(path) => {
            const name = baseName(path) || "project";

            createProject.mutate(
              {
                name,
                directory: path,
              },
              {
                onSuccess: () => setShowFolderPicker(false),
                onError: (err) => {
                  toast.error(
                    err instanceof Error
                      ? err.message
                      : "Failed to open project folder"
                  );
                  setShowFolderPicker(false);
                },
              }
            );
          }}
        />
      )}

      {/* Project Settings Dialog */}
      <ProjectSettingsDialog
        project={editingProject}
        open={editingProject !== null}
        onClose={() => setEditingProject(null)}
        onSave={() => setEditingProject(null)}
      />
    </div>
  );
}
