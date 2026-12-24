"use client";

import { useMemo, useState } from "react";
import {
  AlertCircle,
  FolderKanban,
  FolderOpen,
  FolderPlus,
  GitBranch,
  Plus,
  X,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { ScrollArea } from "@/components/ui/scroll-area";
import { ProjectSectionSkeleton } from "@/components/ui/skeleton";
import {
  NewProjectDialog,
  ProjectSettingsDialog,
  ProjectsSection,
} from "@/components/Projects";
import { FolderPicker } from "@/components/FolderPicker";
import { ServerLogsModal } from "@/components/DevServers";
import { useSessionListMutations } from "@/components/SessionList/hooks/useSessionListMutations";
import { useSessionsQuery } from "@/data/sessions";
import { useProjectsQuery, useCreateProject } from "@/data/projects";
import { useDevServersQuery } from "@/data/dev-servers";
import { detectSharedCheckouts } from "@/lib/worktree-conflict";
import { baseName } from "@/lib/path-display";
import type { Session } from "@/lib/db";
import type { ProjectWithRepositories } from "@/lib/projects";
import type { SessionStatus } from "@/components/views/types";

/**
 * The Projects destination (V3 §3.1): the existing project-management surface
 * (ProjectsSection — repository list, defaults, per-project actions) hosted in
 * a full pane, with its Open project and Clone from GitHub actions.
 * Composes the same query hooks and mutations the sidebar's session list uses
 * (React Query dedupes them) — no new project backend.
 */
export function ProjectsView({
  sessions: sidebarSessions,
  sessionStatuses,
  activeSessionId,
  onSelectSession,
  onOpenSessionInTab,
  onNewSessionInProject,
  onOpenTerminal,
  onStartDevServer,
  onClose,
}: {
  /** The sessions the page already holds — ProjectCard rows and conflict checks. */
  sessions: Session[];
  sessionStatuses?: Record<string, SessionStatus>;
  activeSessionId?: string;
  onSelectSession: (sessionId: string) => void;
  onOpenSessionInTab?: (sessionId: string) => void;
  onNewSessionInProject?: (projectId: string) => void;
  onOpenTerminal?: (projectId: string) => void;
  onStartDevServer?: (projectId: string) => void;
  onClose?: () => void;
}) {
  const {
    data: sessionsData,
    isPending: isSessionsPending,
    isError: isSessionsError,
    error: sessionsError,
    refetch: refetchSessions,
    isFetching: isFetchingSessions,
  } = useSessionsQuery();
  const {
    data: projects = [],
    isPending: isProjectsPending,
    isError: isProjectsError,
    refetch: refetchProjects,
    isFetching: isFetchingProjects,
  } = useProjectsQuery();
  const { data: devServers = [] } = useDevServersQuery();
  const createProject = useCreateProject();

  const isInitialLoading = isSessionsPending || isProjectsPending;
  const hasError = isSessionsError || isProjectsError;

  const sessions = sessionsData?.sessions ?? sidebarSessions;
  const groups = sessionsData?.groups ?? [];

  const mutations = useSessionListMutations({
    onSelectSession,
    activeSessionId,
  });

  // Same clobber map the sidebar list computes (≥2 live sessions on one
  // working directory), so a card flags identically in both surfaces.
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

  // Local-dialog state for Open project and Clone from GitHub.
  const [showCloneDialog, setShowCloneDialog] = useState(false);
  const [showFolderPicker, setShowFolderPicker] = useState(false);
  const [editingProject, setEditingProject] =
    useState<ProjectWithRepositories | null>(null);
  const [logsServerId, setLogsServerId] = useState<string | null>(null);
  const logsServer = logsServerId
    ? devServers.find((s) => s.id === logsServerId)
    : null;

  const retry = () => {
    void refetchSessions();
    void refetchProjects();
  };

  return (
    <div className="bg-background flex h-full min-h-0 w-full flex-col overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2">
        <span className="flex min-w-0 items-center gap-2">
          <FolderKanban className="h-4 w-4 flex-shrink-0" />
          <span className="text-sm font-medium">Projects</span>
          {!isInitialLoading && (
            <span className="text-muted-foreground text-xs">
              {projects.length}{" "}
              {projects.length === 1 ? "repository" : "repositories"}
            </span>
          )}
        </span>
        <div className="flex flex-wrap items-center gap-1">
          <Button
            variant="outline"
            size="sm"
            onClick={() => setShowFolderPicker(true)}
            className="h-11 md:h-8"
          >
            <FolderOpen className="h-4 w-4" />
            Open project
          </Button>
          <Button
            variant="outline"
            size="sm"
            onClick={() => setShowCloneDialog(true)}
            className="h-11 md:h-8"
          >
            <GitBranch className="h-4 w-4" />
            Clone from GitHub
          </Button>
          {onClose && (
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Close Projects"
              title="Close Projects"
              onClick={onClose}
              className="h-11 w-11 md:h-8 md:w-8"
            >
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      <ScrollArea className="min-h-0 w-full flex-1">
        <div className="max-w-full space-y-0.5 px-1.5 py-1">
          {isInitialLoading && <ProjectSectionSkeleton count={2} />}

          {hasError && !isInitialLoading && (
            <div className="flex flex-col items-center justify-center px-4 py-12">
              <AlertCircle className="text-destructive/50 mb-3 h-10 w-10" />
              <p className="text-destructive mb-2 text-sm">
                Failed to load projects
              </p>
              <p className="text-muted-foreground mb-4 text-xs">
                {sessionsError?.message || "Unknown error"}
              </p>
              <Button
                variant="outline"
                onClick={retry}
                disabled={isFetchingSessions || isFetchingProjects}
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
                <Button
                  onClick={() => onNewSessionInProject?.("")}
                  disabled={!onNewSessionInProject}
                  className="gap-2"
                >
                  <Plus className="h-4 w-4" />
                  New session
                </Button>
              </div>
            )}

          {!isInitialLoading &&
            !hasError &&
            (projects.length > 0 || sessions.length > 0) && (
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
                onSelectSession={onSelectSession}
                onOpenSessionInTab={onOpenSessionInTab}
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
        </div>
      </ScrollArea>

      {logsServer && (
        <ServerLogsModal
          serverId={logsServer.id}
          serverName={logsServer.name}
          onClose={() => setLogsServerId(null)}
        />
      )}

      <NewProjectDialog
        open={showCloneDialog}
        onClose={() => setShowCloneDialog(false)}
        onCreated={() => setShowCloneDialog(false)}
      />

      {showFolderPicker && (
        <FolderPicker
          initialPath="~"
          onClose={() => setShowFolderPicker(false)}
          onSelect={(path) => {
            const name = baseName(path) || "project";
            createProject.mutate(
              {
                name,
                workingDirectory: path,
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

      <ProjectSettingsDialog
        project={editingProject}
        open={editingProject !== null}
        onClose={() => setEditingProject(null)}
        onSave={() => setEditingProject(null)}
      />
    </div>
  );
}
