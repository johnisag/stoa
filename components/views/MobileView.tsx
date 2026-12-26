"use client";

import { useCallback, useMemo } from "react";
import { SessionList } from "@/components/SessionList";
import { NewSessionDialog } from "@/components/NewSessionDialog";
import { SidebarFooter } from "@/components/SidebarFooter";
import { PaneLayout } from "@/components/PaneLayout";
import { FleetBar } from "@/components/FleetBar/FleetBar";
import { OnboardingChecklist } from "@/components/OnboardingChecklist";
import { SwipeSidebar } from "@/components/mobile/SwipeSidebar";
import { QuickSwitcher } from "@/components/QuickSwitcher";
import { PrimaryNavProvider } from "@/components/nav/primary-nav";
import type { ViewKind } from "@/lib/panes";
import type { ShellViewProps } from "./DesktopView";
import { buildNavHandlers } from "./nav-handlers";
import { fileOpenActions } from "@/stores/fileOpen";
import { joinPath } from "@/lib/path-display";

export function MobileView({
  sessions,
  projects,
  sessionStatuses,
  sidebarOpen,
  setSidebarOpen,
  activeSession,
  focusedActiveTab,
  showNewSessionDialog,
  setShowNewSessionDialog,
  newSessionProjectId,
  showQuickSwitcher,
  setShowQuickSwitcher,
  onOpenTasks,
  onOpenProjects,
  onOpenSessions,
  onOpenSearch,
  onOpenFiles,
  onOpenGit,
  onOpenView,
  onShowShortcuts,
  onShowGuide,
  attachToSession,
  handleNewSessionInProject,
  handleOpenTerminal,
  handleSessionCreated,
  renderPane,
}: ShellViewProps) {
  const closeDrawer = useCallback(
    () => setSidebarOpen(false),
    [setSidebarOpen]
  );
  const openDrawer = useCallback(() => setSidebarOpen(true), [setSidebarOpen]);

  const handleSelect = useCallback(
    (id: string) => {
      const session = sessions.find((s) => s.id === id);
      if (session) attachToSession(session);
      setSidebarOpen(false);
    },
    [sessions, attachToSession, setSidebarOpen]
  );

  const openView = useCallback(
    (view: ViewKind) => {
      if (onOpenView) {
        onOpenView(view);
        return;
      }
      if (view === "projects") onOpenProjects();
      else if (view === "tasks") onOpenTasks();
      else if (view === "terminal") onOpenSessions?.();
      else if (view === "files") onOpenFiles?.();
      else if (view === "git") onOpenGit?.();
      else if (view === "search") onOpenSearch?.();
    },
    [
      onOpenView,
      onOpenProjects,
      onOpenTasks,
      onOpenSessions,
      onOpenFiles,
      onOpenGit,
      onOpenSearch,
    ]
  );

  // Every destination from the phone drawer also closes the drawer.
  const nav = buildNavHandlers(
    {
      onOpenTasks,
      onOpenProjects,
      onShowShortcuts,
      onShowGuide,
      setShowQuickSwitcher,
    },
    closeDrawer
  );

  const handleNewSessionClick = useCallback(() => {
    setShowNewSessionDialog(true);
    closeDrawer();
  }, [setShowNewSessionDialog, closeDrawer]);

  const handleNewSessionInProjectAndClose = useCallback(
    (projectId: string) => {
      handleNewSessionInProject(projectId);
      closeDrawer();
    },
    [handleNewSessionInProject, closeDrawer]
  );

  const handleOpenTerminalAndClose = useCallback(
    (projectId: string) => {
      handleOpenTerminal(projectId);
      closeDrawer();
    },
    [handleOpenTerminal, closeDrawer]
  );

  const handleOpenSessionsView = useCallback(() => {
    openView("terminal");
    closeDrawer();
  }, [openView, closeDrawer]);
  const handleOpenProjectsFromNav = useCallback(() => {
    onOpenProjects();
    closeDrawer();
  }, [onOpenProjects, closeDrawer]);
  const handleOpenTasksFromNav = useCallback(() => {
    onOpenTasks();
    closeDrawer();
  }, [onOpenTasks, closeDrawer]);
  const handleOpenSearchPalette = useCallback(() => {
    setShowQuickSwitcher(true);
    closeDrawer();
  }, [setShowQuickSwitcher, closeDrawer]);
  const handleOpenFilesView = useCallback(() => {
    openView("files");
    closeDrawer();
  }, [openView, closeDrawer]);
  const handleOpenGitView = useCallback(() => {
    openView("git");
    closeDrawer();
  }, [openView, closeDrawer]);

  // Handlers for QuickSwitcher palette commands (drawer already closed; closeDrawer is idempotent).
  const handleOpenSearchPaletteView = useCallback(
    () => openView("search"),
    [openView]
  );

  const primaryNavValue = useMemo(
    () => ({
      handlers: {
        onOpenSessions: handleOpenSessionsView,
        onOpenProjects: handleOpenProjectsFromNav,
        onOpenTasks: handleOpenTasksFromNav,
        onOpenSearch: handleOpenSearchPalette,
        onOpenFiles: handleOpenFilesView,
        onOpenGit: handleOpenGitView,
      },
      activeView: focusedActiveTab?.view ?? "terminal",
    }),
    [
      handleOpenSessionsView,
      handleOpenProjectsFromNav,
      handleOpenTasksFromNav,
      handleOpenSearchPalette,
      handleOpenFilesView,
      handleOpenGitView,
      focusedActiveTab?.view,
    ]
  );

  return (
    <PrimaryNavProvider value={primaryNavValue}>
      <main className="bg-background h-app flex flex-col overflow-hidden">
        <SwipeSidebar
          isOpen={sidebarOpen}
          onClose={closeDrawer}
          onOpen={openDrawer}
        >
          <div className="flex h-full flex-col">
            <div className="min-h-0 flex-1 overflow-hidden">
              <SessionList
                activeSessionId={focusedActiveTab?.sessionId || undefined}
                sessionStatuses={sessionStatuses}
                onSelect={handleSelect}
                onNewSessionInProject={handleNewSessionInProjectAndClose}
                onOpenTerminal={handleOpenTerminalAndClose}
                onCollapse={closeDrawer}
                collapseLabel="Close sidebar"
                onNewSession={handleNewSessionClick}
                onQuickSwitch={nav.onQuickSwitch}
                onOpenSessions={primaryNavValue.handlers.onOpenSessions}
                onOpenProjects={primaryNavValue.handlers.onOpenProjects}
                onOpenTasks={primaryNavValue.handlers.onOpenTasks}
                onOpenSearch={primaryNavValue.handlers.onOpenSearch}
                onOpenFiles={primaryNavValue.handlers.onOpenFiles}
                onOpenGit={primaryNavValue.handlers.onOpenGit}
              />
            </div>

            <SidebarFooter {...nav} />
          </div>
        </SwipeSidebar>

        <FleetBar
          sessions={sessions}
          sessionStatuses={sessionStatuses}
          activeSessionId={focusedActiveTab?.sessionId || undefined}
          onSelect={handleSelect}
        />

        {sessions.length === 0 && (
          <OnboardingChecklist
            sessionCount={sessions.length}
            hasProjects={projects.length > 0}
            onCreateSession={() => setShowNewSessionDialog(true)}
          />
        )}

        <div className="min-h-0 w-full flex-1">
          <PaneLayout renderPane={renderPane} />
        </div>

        <NewSessionDialog
          open={showNewSessionDialog}
          projects={projects}
          selectedProjectId={newSessionProjectId ?? undefined}
          onClose={() => setShowNewSessionDialog(false)}
          onCreated={handleSessionCreated}
        />
        <QuickSwitcher
          sessions={sessions}
          open={showQuickSwitcher}
          onOpenChange={setShowQuickSwitcher}
          sessionStatuses={sessionStatuses}
          currentSessionId={focusedActiveTab?.sessionId ?? undefined}
          activeSessionWorkingDir={
            activeSession?.working_directory ?? undefined
          }
          onNewSession={() => setShowNewSessionDialog(true)}
          onSelectSession={(sessionId) => {
            const session = sessions.find((s) => s.id === sessionId);
            if (session) attachToSession(session);
          }}
          onSelectFile={(file, line) => {
            const absolutePath = activeSession?.working_directory
              ? joinPath(activeSession.working_directory, file)
              : file;
            fileOpenActions.requestOpen(absolutePath, line);
          }}
          onOpenSearch={handleOpenSearchPaletteView}
          onOpenFiles={() => openView("files")}
          onOpenGit={() => openView("git")}
          {...nav}
        />
      </main>
    </PrimaryNavProvider>
  );
}
