"use client";

import { useState, useMemo, useRef } from "react";
import { ServerLogsModal } from "@/components/DevServers";
import {
  ProjectsSection,
  NewProjectDialog,
  ProjectSettingsDialog,
} from "@/components/Projects";
import { FolderPicker } from "@/components/FolderPicker";
import { SelectionToolbar } from "./SelectionToolbar";
import { SidebarTop } from "./SidebarTop";
import { GroupSection } from "./GroupSection";
import { KillAllConfirm } from "./KillAllConfirm";
import { useSessionListMutations } from "./hooks/useSessionListMutations";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Button } from "@/components/ui/button";
import { ProjectSectionSkeleton } from "@/components/ui/skeleton";
import {
  Plus,
  FolderPlus,
  Loader2,
  AlertCircle,
  RefreshCw,
} from "lucide-react";
import { useViewport } from "@/hooks/useViewport";
import { usePullToRefresh } from "@/hooks/usePullToRefresh";
import { cn } from "@/lib/utils";
import type { Session } from "@/lib/db";
import type { ProjectWithRepositories } from "@/lib/projects";
import { baseName } from "@/lib/path-display";
import { detectSharedCheckouts } from "@/lib/worktree-conflict";

// Data hooks
import { useSessionsQuery } from "@/data/sessions";
import { useProjectsQuery, useCreateProject } from "@/data/projects";
import { useDevServersQuery } from "@/data/dev-servers";

import type { SessionListProps } from "./SessionList.types";

export type { SessionListProps } from "./SessionList.types";

/** The primary-destination rows (V3 §3.2) SidebarTop renders above the sessions
 * section. Declared beside the component (not in SessionList.types.ts) so the
 * shell change stays local to this packet. */
interface DestinationProps {
  onNewConversation?: () => void;
  onOpenTasks?: () => void;
  onOpenRuns?: () => void;
  onOpenProjects?: () => void;
}

export function SessionList({
  activeSessionId,
  sessionStatuses,
  onSelect,
  onOpenInTab,
  onNewSessionInProject,
  onOpenTerminal,
  onStartDevServer,
  onCreateDevServer,
  onCollapse,
  collapseLabel,
  onNewSession,
  onQuickSwitch,
  onOpenAsk,
  onOpenWorkflows,
  onNewConversation,
  onOpenTasks,
  onOpenRuns,
  onOpenProjects,
}: SessionListProps & DestinationProps) {
  // Fetch data directly with loading states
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
  const { data: devServers = [] } = useDevServersQuery();

  // Combined loading state for initial load
  const isInitialLoading = isSessionsPending || isProjectsPending;
  const hasError = isSessionsError || isProjectsError;

  const sessions = sessionsData?.sessions ?? [];
  const groups = sessionsData?.groups ?? [];

  // All mutations via custom hook
  const mutations = useSessionListMutations({
    onSelectSession: onSelect,
    activeSessionId,
  });

  // #41: pull-to-refresh (mobile only). Reuses the list's existing refresh
  // (invalidate of the sessions query) and reads scrollTop off the ScrollArea's
  // real scroll viewport so it only arms at the very top and never fights scroll.
  const { isMobile } = useViewport();
  const scrollViewportRef = useRef<HTMLDivElement | null>(null);
  const pull = usePullToRefresh({
    enabled: isMobile,
    onRefresh: mutations.handleRefresh,
    scrollRef: scrollViewportRef,
  });

  // Project creation mutation for folder picker
  const createProject = useCreateProject();

  // Local UI state
  const [showNewProjectDialog, setShowNewProjectDialog] = useState(false);
  const [newProjectMode, setNewProjectMode] = useState<"new" | "clone">("new");
  const [showFolderPicker, setShowFolderPicker] = useState(false);
  const [editingProject, setEditingProject] =
    useState<ProjectWithRepositories | null>(null);
  const [showKillAllConfirm, setShowKillAllConfirm] = useState(false);
  const [logsServerId, setLogsServerId] = useState<string | null>(null);

  // Use projects if available
  const useProjectsView = projects.length > 0;

  // Flatten all session IDs for bulk operations
  const allSessionIds = useMemo(() => sessions.map((s) => s.id), [sessions]);

  // Worktree-conflict map: session id → how many LIVE sessions share its working
  // directory (≥2 = clobber risk). Computed once over the full list so a card in
  // any project/group sees collisions across the whole fleet, not just its own.
  // Only sessions with a live pty (status known and not "dead") count — a dead
  // session can't clobber anything, so it must not false-flag a live co-occupant.
  const conflictCounts = useMemo(
    () =>
      detectSharedCheckouts(sessions, {
        isLive: (id) => {
          const st = sessionStatuses?.[id]?.status;
          return st != null && st !== "dead";
        },
        // The server knows the home dir + OS case-sensitivity; the browser
        // doesn't. These let path equality match the server's normalizePathForCompare.
        homeDir: sessionsData?.homeDir,
        caseInsensitive: sessionsData?.isWindows,
      }),
    [sessions, sessionStatuses, sessionsData?.homeDir, sessionsData?.isWindows]
  );

  // Separate workers from regular sessions
  const workersByConduct = useMemo(
    () =>
      sessions.reduce(
        (acc, session) => {
          if (session.conductor_session_id) {
            if (!acc[session.conductor_session_id])
              acc[session.conductor_session_id] = [];
            acc[session.conductor_session_id].push(session);
          }
          return acc;
        },
        {} as Record<string, Session[]>
      ),
    [sessions]
  );

  // Find server for logs modal
  const logsServer = logsServerId
    ? devServers.find((s) => s.id === logsServerId)
    : null;

  return (
    <div className="flex h-full flex-col overflow-hidden">
      {/* Sidebar top: wordmark, collapse, primary destinations, sessions menu */}
      <SidebarTop
        onCollapse={onCollapse}
        collapseLabel={collapseLabel}
        onNewSession={onNewSession}
        onQuickSwitch={onQuickSwitch}
        onOpenAsk={onOpenAsk}
        onNewConversation={onNewConversation}
        onOpenTasks={onOpenTasks}
        onOpenWorkflows={onOpenWorkflows}
        onOpenRuns={onOpenRuns}
        onOpenProjects={onOpenProjects}
        onNewProject={() => {
          setNewProjectMode("new");
          setShowNewProjectDialog(true);
        }}
        onOpenProject={() => setShowFolderPicker(true)}
        onCloneFromGithub={() => {
          setNewProjectMode("clone");
          setShowNewProjectDialog(true);
        }}
        onKillAll={() => setShowKillAllConfirm(true)}
      />

      {/* Kill All Confirmation */}
      {showKillAllConfirm && (
        <KillAllConfirm
          onCancel={() => setShowKillAllConfirm(false)}
          onComplete={() => setShowKillAllConfirm(false)}
        />
      )}

      {/* Selection Toolbar */}
      <SelectionToolbar
        allSessionIds={allSessionIds}
        onDeleteSessions={mutations.handleBulkDelete}
      />

      {/* Summarizing indicator */}
      {mutations.summarizingSessionId && (
        <div className="bg-muted mx-4 mb-2 flex items-center gap-2 rounded-lg p-2 text-sm">
          <Loader2 className="text-muted-foreground h-4 w-4 animate-spin" />
          <span className="text-muted-foreground">Generating summary...</span>
        </div>
      )}

      {/* Session list */}
      <ScrollArea
        className="relative w-full flex-1"
        viewportRef={scrollViewportRef}
        onTouchStart={pull.bind.onTouchStart}
        onTouchMove={pull.bind.onTouchMove}
        onTouchEnd={pull.bind.onTouchEnd}
        onTouchCancel={pull.bind.onTouchEnd}
      >
        {/* #41: pull-to-refresh indicator (mobile). Overlays the top of the
            list; height tracks the live pull distance so it feels attached to
            the finger, and the icon spins while the refresh is in flight. */}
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
          {/* Loading state */}
          {isInitialLoading && <ProjectSectionSkeleton count={2} />}

          {/* Error state */}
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

          {/* Empty state */}
          {!isInitialLoading &&
            !hasError &&
            sessions.length === 0 &&
            projects.length <= 1 && (
              <div className="flex flex-col items-center justify-center px-4 py-12">
                <FolderPlus className="text-muted-foreground/50 mb-3 h-10 w-10" />
                <p className="text-muted-foreground mb-4 text-center text-sm">
                  Create a project to organize your sessions
                </p>
                <Button
                  onClick={() => setShowNewProjectDialog(true)}
                  className="gap-2"
                >
                  <Plus className="h-4 w-4" />
                  New Project
                </Button>
              </div>
            )}

          {/* Content - Projects view */}
          {!isInitialLoading && !hasError && useProjectsView && (
            <ProjectsSection
              projects={projects}
              sessions={sessions}
              groups={groups}
              activeSessionId={activeSessionId}
              sessionStatuses={sessionStatuses}
              conflictCounts={conflictCounts}
              summarizingSessionId={mutations.summarizingSessionId}
              devServers={devServers}
              onToggleProject={mutations.handleToggleProject}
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
              onSummarize={mutations.handleSummarize}
              onDeleteSession={mutations.handleDeleteSession}
              onRenameSession={mutations.handleRenameSession}
              onStartDevServer={onStartDevServer}
              onStopDevServer={mutations.handleStopDevServer}
              onRestartDevServer={mutations.handleRestartDevServer}
              onRemoveDevServer={mutations.handleRemoveDevServer}
              onViewDevServerLogs={setLogsServerId}
            />
          )}

          {/* Content - Group view (fallback when no projects) */}
          {!isInitialLoading &&
            !hasError &&
            !useProjectsView &&
            sessions.length > 0 && (
              <GroupSection
                groups={groups}
                sessions={sessions}
                activeSessionId={activeSessionId}
                sessionStatuses={sessionStatuses}
                conflictCounts={conflictCounts}
                summarizingSessionId={mutations.summarizingSessionId}
                workersByConduct={workersByConduct}
                onToggleGroup={mutations.handleToggleGroup}
                onCreateGroup={mutations.handleCreateGroup}
                onDeleteGroup={mutations.handleDeleteGroup}
                onSelectSession={onSelect}
                onForkSession={mutations.handleForkSession}
                onSummarize={mutations.handleSummarize}
                onDeleteSession={mutations.handleDeleteSession}
                onRenameSession={mutations.handleRenameSession}
              />
            )}
        </div>
      </ScrollArea>

      {/* Server Logs Modal */}
      {logsServer && (
        <ServerLogsModal
          serverId={logsServer.id}
          serverName={logsServer.name}
          onClose={() => setLogsServerId(null)}
        />
      )}

      {/* New Project Dialog */}
      <NewProjectDialog
        open={showNewProjectDialog}
        mode={newProjectMode}
        onClose={() => setShowNewProjectDialog(false)}
        onCreated={() => setShowNewProjectDialog(false)}
      />

      {/* Folder Picker for Open Project */}
      {showFolderPicker && (
        <FolderPicker
          initialPath="~"
          onClose={() => setShowFolderPicker(false)}
          onSelect={(path) => {
            // Derive project name from folder path
            const name = baseName(path) || "project";

            createProject.mutate(
              {
                name,
                workingDirectory: path,
                agentType: "claude",
                defaultModel: "sonnet",
                devServers: [],
              },
              {
                onSuccess: () => setShowFolderPicker(false),
                onError: (err) => {
                  console.error("Failed to create project:", err);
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
