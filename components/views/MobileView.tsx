"use client";

import { useCallback } from "react";
import { SessionList } from "@/components/SessionList";
import { NewSessionDialog } from "@/components/NewSessionDialog";
import { StartServerDialog } from "@/components/DevServers/StartServerDialog";
import { SidebarFooter } from "@/components/SidebarFooter";
import { NotificationSettings } from "@/components/NotificationSettings";
import { PaneLayout } from "@/components/PaneLayout";
import { FleetBar } from "@/components/FleetBar/FleetBar";
import { OnboardingChecklist } from "@/components/OnboardingChecklist";
import { SwipeSidebar } from "@/components/mobile/SwipeSidebar";
import { QuickSwitcher } from "@/components/QuickSwitcher";
import type { ViewProps } from "./types";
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
  newSessionPromptSeed,
  showQuickSwitcher,
  setShowQuickSwitcher,
  onOpenDispatch,
  onOpenAnalytics,
  onOpenWorkflows,
  onOpenVerdictInbox,
  onOpenFleetBoard,
  onOpenFleetManagement,
  onOpenLiveWall,
  onOpenAgentMonitor,
  onOpenActivity,
  onOpenAsk,
  onOpenTasks,
  onOpenProjects,
  showNotificationSettings,
  setShowNotificationSettings,
  notificationSettings,
  permissionGranted,
  updateSettings,
  requestPermission,
  onShowShortcuts,
  onShowGuide,
  onShowNotes,
  onShowCommands,
  onShowSharing,
  attachToSession,
  handleNewSessionInProject,
  handleOpenTerminal,
  handleSessionCreated,
  handleCreateProject,
  handleStartDevServer,
  handleCreateDevServer,
  startDevServerProject,
  setStartDevServerProjectId,
  renderPane,
}: ViewProps) {
  // Stable id→session handlers (see DesktopView): keep SessionCard's React.memo
  // effective across the ~5s status poll instead of minting fresh inline arrows.
  const handleSelect = useCallback(
    (id: string) => {
      const session = sessions.find((s) => s.id === id);
      if (session) attachToSession(session);
      setSidebarOpen(false);
    },
    [sessions, attachToSession, setSidebarOpen]
  );

  // Phones: every destination also closes the drawer, as the old footer did.
  const nav = buildNavHandlers(
    {
      onOpenAnalytics,
      onOpenDispatch,
      onOpenWorkflows,
      onOpenVerdictInbox,
      onOpenFleetBoard,
      onOpenFleetManagement,
      onOpenLiveWall,
      onOpenAgentMonitor,
      onOpenActivity,
      onOpenAsk,
      onOpenTasks,
      onOpenProjects,
      onShowNotes,
      onShowCommands,
      onShowSharing,
      onShowShortcuts,
      onShowGuide,
      setShowNotificationSettings,
      setShowQuickSwitcher,
    },
    () => setSidebarOpen(false)
  );

  return (
    <main className="bg-background h-app flex flex-col overflow-hidden">
      {/* h-app (not h-screen): tracks visualViewport via useViewportHeight so
          the terminal + toolbar shrink above the on-screen keyboard instead of
          sliding under it. Desktop stays h-screen (DesktopView). */}
      {/* Swipe sidebar */}
      <SwipeSidebar
        isOpen={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        onOpen={() => setSidebarOpen(true)}
      >
        <div className="flex h-full flex-col">
          {/* Session list */}
          <div className="min-h-0 flex-1 overflow-hidden">
            <SessionList
              activeSessionId={focusedActiveTab?.sessionId || undefined}
              sessionStatuses={sessionStatuses}
              onSelect={handleSelect}
              onNewSessionInProject={handleNewSessionInProject}
              onOpenTerminal={handleOpenTerminal}
              onStartDevServer={handleStartDevServer}
              onCreateDevServer={handleCreateDevServer}
              onCollapse={() => setSidebarOpen(false)}
              collapseLabel="Close sidebar"
              onNewSession={() => {
                setShowNewSessionDialog(true);
                setSidebarOpen(false);
              }}
              onQuickSwitch={nav.onQuickSwitch}
              onOpenAsk={nav.onShowChat}
              onNewConversation={nav.onShowChat}
              onOpenTasks={nav.onShowTasks}
              onOpenWorkflows={nav.onShowWorkflows}
              onOpenRuns={nav.onShowFleetBoard}
              onOpenProjects={nav.onShowProjects}
            />
          </div>

          <SidebarFooter {...nav} />
        </div>
      </SwipeSidebar>

      {/* Attention bar (#15): shows only while another session needs you. A
          single 44 px row, so it costs little terminal height. */}
      <FleetBar
        sessions={sessions}
        sessionStatuses={sessionStatuses}
        activeSessionId={focusedActiveTab?.sessionId || undefined}
        onSelect={handleSelect}
      />

      {/* First-run onboarding (#30) — only on the true empty state (no
          sessions yet); dismissible, so it never nags a returning user. */}
      {sessions.length === 0 && (
        <OnboardingChecklist
          sessionCount={sessions.length}
          hasProjects={projects.length > 0}
          onCreateSession={() => setShowNewSessionDialog(true)}
        />
      )}

      {/* Terminal fills the screen */}
      <div className="min-h-0 w-full flex-1">
        <PaneLayout renderPane={renderPane} />
      </div>

      {/* Dialogs */}
      {/* Notification settings: opened from Settings & tools and the Search
          palette. hideTrigger presents the controls as a bottom sheet; there is
          no bell. */}
      <NotificationSettings
        hideTrigger
        open={showNotificationSettings}
        onOpenChange={setShowNotificationSettings}
        settings={notificationSettings}
        permissionGranted={permissionGranted}
        waitingSessions={sessions
          .filter((s) => sessionStatuses[s.id]?.status === "waiting")
          .map((s) => ({ id: s.id, name: s.name }))}
        onUpdateSettings={updateSettings}
        onRequestPermission={requestPermission}
        onSelectSession={(id) => {
          const session = sessions.find((s) => s.id === id);
          if (session) attachToSession(session);
        }}
      />
      <NewSessionDialog
        open={showNewSessionDialog}
        projects={projects}
        selectedProjectId={newSessionProjectId ?? undefined}
        promptSeed={newSessionPromptSeed}
        onClose={() => setShowNewSessionDialog(false)}
        onCreated={handleSessionCreated}
        onCreateProject={handleCreateProject}
      />
      <QuickSwitcher
        sessions={sessions}
        open={showQuickSwitcher}
        onOpenChange={setShowQuickSwitcher}
        sessionStatuses={sessionStatuses}
        currentSessionId={focusedActiveTab?.sessionId ?? undefined}
        activeSessionWorkingDir={activeSession?.working_directory ?? undefined}
        onOpenDispatch={onOpenDispatch}
        onOpenWorkflows={onOpenWorkflows}
        onOpenVerdictInbox={onOpenVerdictInbox}
        onOpenFleetBoard={onOpenFleetBoard}
        onOpenFleetManagement={onOpenFleetManagement}
        onOpenInsight={onOpenAnalytics}
        onOpenAskStoa={onOpenAsk}
        onOpenNotes={onShowNotes}
        onOpenCommands={onShowCommands}
        onOpenLiveWall={onOpenLiveWall}
        onOpenAgentMonitor={onOpenAgentMonitor}
        onOpenActivity={onOpenActivity}
        onNewSession={() => setShowNewSessionDialog(true)}
        onSelectSession={(sessionId) => {
          const session = sessions.find((s) => s.id === sessionId);
          if (session) attachToSession(session);
        }}
        onSelectFile={(file, line) => {
          // Convert relative path to absolute by prepending working directory,
          // using the separator native to the base (backslash on Windows).
          const absolutePath = activeSession?.working_directory
            ? joinPath(activeSession.working_directory, file)
            : file;
          fileOpenActions.requestOpen(absolutePath, line);
        }}
        {...nav}
      />
      {startDevServerProject && (
        <StartServerDialog
          project={startDevServerProject}
          projectDevServers={startDevServerProject.devServers}
          onStart={handleCreateDevServer}
          onClose={() => setStartDevServerProjectId(null)}
        />
      )}
    </main>
  );
}
