"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { SessionList } from "@/components/SessionList";
import { NewSessionDialog } from "@/components/NewSessionDialog";
import { NotificationSettings } from "@/components/NotificationSettings";
import { StartServerDialog } from "@/components/DevServers/StartServerDialog";
import { SidebarFooter } from "@/components/SidebarFooter";
import { SidebarRail } from "@/components/SidebarRail";
import { PaneLayout } from "@/components/PaneLayout";
import { FleetBar } from "@/components/FleetBar/FleetBar";
import { OnboardingChecklist } from "@/components/OnboardingChecklist";
import { QuickSwitcher } from "@/components/QuickSwitcher";
import { cn } from "@/lib/utils";
import type { ViewProps } from "./types";
import { buildNavHandlers } from "./nav-handlers";
import { fileOpenActions } from "@/stores/fileOpen";
import { joinPath } from "@/lib/path-display";
import {
  SIDEBAR_COLLAPSED_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  resolveSidebarWidth,
} from "@/lib/desktop-sidebar-width";

const SIDEBAR_WIDTH_STORAGE_KEY = "stoa:desktop-sidebar-width";
const SIDEBAR_KEYBOARD_STEP = 16;
const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

function persistSidebarWidth(width: number) {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width));
  } catch {
    // Ignore storage failures in private or restricted contexts.
  }
}

export function DesktopView({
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
  showNotificationSettings,
  setShowNotificationSettings,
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
  onShowShortcuts,
  onShowGuide,
  onShowNotes,
  onShowCommands,
  onShowSharing,
  notificationSettings,
  permissionGranted,
  updateSettings,
  requestPermission,
  attachToSession,
  openSessionInNewTab,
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
  // Stable id→session handlers: the session list re-renders on every status
  // poll (~5s); minting these inline would give SessionCard fresh props each
  // poll and defeat its React.memo. `sessions` is a separate query key the
  // status poll doesn't touch, so these refs stay stable between polls.
  const rootRef = useRef<HTMLDivElement>(null);
  const preferredSidebarWidthRef = useRef(SIDEBAR_DEFAULT_WIDTH);
  const renderedSidebarWidthRef = useRef(SIDEBAR_DEFAULT_WIDTH);
  const resizeCleanupRef = useRef<(() => void) | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState(SIDEBAR_DEFAULT_WIDTH);
  const [sidebarWidthReady, setSidebarWidthReady] = useState(false);
  const [sidebarMaxWidth, setSidebarMaxWidth] = useState(SIDEBAR_MAX_WIDTH);
  const [isResizingSidebar, setIsResizingSidebar] = useState(false);

  const getRootWidth = useCallback(
    () => rootRef.current?.getBoundingClientRect().width,
    []
  );

  const applySidebarWidth = useCallback(
    (
      width: number,
      options: {
        persist?: boolean;
        preserveWiderPreference?: boolean;
        remember?: boolean;
      } = {}
    ) => {
      const next = resolveSidebarWidth(width, {
        containerWidth: getRootWidth(),
        currentPreference: preferredSidebarWidthRef.current,
        preserveWiderPreference: options.preserveWiderPreference,
      });

      if (options.remember !== false) {
        preferredSidebarWidthRef.current = next.preference;
      }
      renderedSidebarWidthRef.current = next.width;
      setSidebarMaxWidth(next.maxWidth);
      setSidebarWidth(next.width);
      if (options.persist) persistSidebarWidth(next.preference);
    },
    [getRootWidth]
  );

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
    };
  }, []);

  useIsomorphicLayoutEffect(() => {
    let readyFrame: number | null = null;

    try {
      const storedWidth = window.localStorage.getItem(
        SIDEBAR_WIDTH_STORAGE_KEY
      );
      const parsedWidth = storedWidth
        ? Number.parseInt(storedWidth, 10)
        : SIDEBAR_DEFAULT_WIDTH;

      applySidebarWidth(
        Number.isFinite(parsedWidth) ? parsedWidth : SIDEBAR_DEFAULT_WIDTH
      );
    } catch {
      // Ignore storage failures in private or restricted contexts.
      applySidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    } finally {
      readyFrame = window.requestAnimationFrame(() =>
        setSidebarWidthReady(true)
      );
    }

    return () => {
      if (readyFrame !== null) window.cancelAnimationFrame(readyFrame);
    };
  }, [applySidebarWidth]);

  useEffect(() => {
    const handleWindowResize = () => {
      applySidebarWidth(preferredSidebarWidthRef.current, {
        remember: false,
      });
    };

    window.addEventListener("resize", handleWindowResize);
    return () => window.removeEventListener("resize", handleWindowResize);
  }, [applySidebarWidth]);

  useEffect(() => {
    if (!sidebarOpen) resizeCleanupRef.current?.();
  }, [sidebarOpen]);

  const handleSelect = useCallback(
    (id: string) => {
      const session = sessions.find((s) => s.id === id);
      if (session) attachToSession(session);
    },
    [sessions, attachToSession]
  );
  const handleOpenInTab = useCallback(
    (id: string) => {
      const session = sessions.find((s) => s.id === id);
      if (session) openSessionInNewTab(session);
    },
    [sessions, openSessionInNewTab]
  );

  // One nav object for the footer, the rail and the palette. Rebuilt each
  // render; none of it reaches SessionCard, so its identity does not matter.
  const nav = buildNavHandlers({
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
  });

  // Collapsing or expanding with the button unmounts that button. If focus was on it,
  // move focus to the other toggle once React has rendered. Ctrl/Cmd+B does not come here.
  const setSidebarOpenKeepFocus = (open: boolean) => {
    const el = document.activeElement; // keyboard only: a mouse click focuses the button too, and moving focus would open the other toggle's tooltip
    const fromToggle =
      el?.closest("[data-sidebar-toggle]") != null &&
      el.matches(":focus-visible");
    setSidebarOpen(open);
    if (fromToggle)
      setTimeout(
        () =>
          // preventScroll: mid-expand the aside is still narrow, and scrolling it
          // to the collapse button would slide the sidebar in from the right.
          document
            .querySelector<HTMLElement>("[data-sidebar-toggle]")
            ?.focus({ preventScroll: true }),
        0
      );
  };

  const handleSidebarResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!sidebarOpen || !event.isPrimary || event.button !== 0) return;

      const resizeHandle = event.currentTarget;
      event.preventDefault();
      resizeHandle.focus({ preventScroll: true });
      resizeCleanupRef.current?.();

      const activePointerId = event.pointerId;
      const startClientX = event.clientX;
      const startWidth = renderedSidebarWidthRef.current;
      const previousCursor = document.body.style.cursor;
      const previousUserSelect = document.body.style.userSelect;
      let cleanupComplete = false;

      setIsResizingSidebar(true);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";

      try {
        resizeHandle.setPointerCapture(activePointerId);
      } catch {
        // Pointer capture can fail if the browser has already canceled it.
      }

      function handlePointerMove(moveEvent: PointerEvent) {
        if (moveEvent.pointerId !== activePointerId) return;
        if ((moveEvent.buttons & 1) !== 1) {
          cleanupResize();
          return;
        }
        moveEvent.preventDefault();
        applySidebarWidth(startWidth + moveEvent.clientX - startClientX, {
          preserveWiderPreference: true,
        });
      }

      function cleanupResize() {
        if (cleanupComplete) return;
        cleanupComplete = true;

        document.body.style.cursor = previousCursor;
        document.body.style.userSelect = previousUserSelect;
        document.removeEventListener("pointermove", handlePointerMove);
        document.removeEventListener("pointerup", handlePointerUp);
        document.removeEventListener("pointercancel", handlePointerUp);
        document.removeEventListener("mouseup", handleMouseUp);
        window.removeEventListener("blur", cleanupResize);
        try {
          resizeHandle.releasePointerCapture(activePointerId);
        } catch {
          // Pointer capture may already be released after pointerup/cancel.
        }
        persistSidebarWidth(preferredSidebarWidthRef.current);
        setIsResizingSidebar(false);
        resizeCleanupRef.current = null;
      }

      function handlePointerUp(upEvent: PointerEvent) {
        if (upEvent.pointerId !== activePointerId) return;
        cleanupResize();
      }

      function handleMouseUp(mouseEvent: MouseEvent) {
        if (mouseEvent.button === 0) cleanupResize();
      }

      document.addEventListener("pointermove", handlePointerMove);
      document.addEventListener("pointerup", handlePointerUp);
      document.addEventListener("pointercancel", handlePointerUp);
      document.addEventListener("mouseup", handleMouseUp);
      window.addEventListener("blur", cleanupResize);
      resizeCleanupRef.current = cleanupResize;
    },
    [applySidebarWidth, sidebarOpen]
  );

  const handleSidebarResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (!sidebarOpen) return;
      if (event.altKey || event.ctrlKey || event.metaKey) return;

      const step = event.shiftKey
        ? SIDEBAR_KEYBOARD_STEP * 4
        : SIDEBAR_KEYBOARD_STEP;

      if (event.key === "ArrowLeft") {
        event.preventDefault();
        applySidebarWidth(renderedSidebarWidthRef.current - step, {
          persist: true,
          preserveWiderPreference: true,
        });
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        const widthBase =
          preferredSidebarWidthRef.current > sidebarMaxWidth
            ? preferredSidebarWidthRef.current
            : renderedSidebarWidthRef.current;
        applySidebarWidth(widthBase + step, {
          persist: true,
          preserveWiderPreference: true,
        });
      } else if (event.key === "Home") {
        event.preventDefault();
        applySidebarWidth(SIDEBAR_MIN_WIDTH, { persist: true });
      } else if (event.key === "End") {
        event.preventDefault();
        applySidebarWidth(sidebarMaxWidth, {
          persist: true,
          preserveWiderPreference: true,
        });
      }
    },
    [applySidebarWidth, sidebarMaxWidth, sidebarOpen]
  );

  return (
    <div ref={rootRef} className="bg-background flex h-screen overflow-hidden">
      {/* Desktop Sidebar — full list (w-60) or a thin icon rail (w-12). The
          container animates the width; the inner content is fixed-width so it
          slides cleanly instead of squishing during the transition. */}
      <aside
        aria-label="Sessions"
        className={cn(
          "bg-background flex-shrink-0 overflow-hidden",
          // Open, the resize handle draws the 1 px edge; collapsed, the container does.
          !sidebarOpen && "border-r",
          !isResizingSidebar &&
            sidebarWidthReady &&
            "transition-[width] duration-200"
        )}
        style={{
          width: sidebarOpen ? sidebarWidth : SIDEBAR_COLLAPSED_WIDTH,
        }}
      >
        {sidebarOpen ? (
          <div className="flex h-full flex-col" style={{ width: sidebarWidth }}>
            {/* Session list */}
            <div className="min-h-0 flex-1 overflow-hidden">
              <SessionList
                activeSessionId={focusedActiveTab?.sessionId || undefined}
                sessionStatuses={sessionStatuses}
                onSelect={handleSelect}
                onOpenInTab={handleOpenInTab}
                onNewSessionInProject={handleNewSessionInProject}
                onOpenTerminal={handleOpenTerminal}
                onStartDevServer={handleStartDevServer}
                onCreateDevServer={handleCreateDevServer}
                onCollapse={() => setSidebarOpenKeepFocus(false)}
                onNewSession={() => setShowNewSessionDialog(true)}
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
        ) : (
          <SidebarRail
            sessions={sessions}
            projects={projects}
            sessionStatuses={sessionStatuses}
            activeSessionId={focusedActiveTab?.sessionId || undefined}
            onSelect={handleSelect}
            onExpand={() => setSidebarOpenKeepFocus(true)}
            {...nav}
          />
        )}
      </aside>

      {sidebarOpen && (
        <div
          role="separator"
          aria-label="Resize sessions sidebar"
          aria-orientation="vertical"
          aria-valuemin={SIDEBAR_MIN_WIDTH}
          aria-valuemax={sidebarMaxWidth}
          aria-valuenow={sidebarWidth}
          tabIndex={0}
          className="focus-visible:ring-ring/60 group focus-visible:bg-primary/10 relative z-10 flex w-2 flex-shrink-0 cursor-col-resize touch-none items-stretch justify-center focus-visible:ring-2 focus-visible:outline-none focus-visible:ring-inset"
          onPointerDown={handleSidebarResizePointerDown}
          onKeyDown={handleSidebarResizeKeyDown}
        >
          <div className="bg-border group-hover:bg-primary/60 group-focus-visible:bg-primary group-active:bg-primary h-full w-px transition-colors" />
        </div>
      )}

      {/* Main content */}
      <main className="flex min-w-0 flex-1 flex-col">
        {/* Attention bar (#15): shows only while a session other than the one
            in view needs you; it hides itself otherwise. Reads the same display
            statuses as the sidebar. */}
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

        {/* Pane Layout - full height */}
        <div className="min-h-0 flex-1">
          <PaneLayout renderPane={renderPane} />
        </div>
      </main>

      {/* Dialogs */}
      {/* Notification settings, opened from Settings & tools and Ctrl/Cmd+K. Always
          mounted, even closed: its push hook re-checks the subscription on mount and
          whenever the app regains focus. */}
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
    </div>
  );
}
