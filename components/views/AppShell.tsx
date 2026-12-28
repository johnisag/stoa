"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { SessionList } from "@/components/SessionList";
import { NewSessionDialog } from "@/components/NewSessionDialog";
import { SidebarFooter } from "@/components/SidebarFooter";
import { SidebarRail } from "@/components/SidebarRail";
import { PaneLayout } from "@/components/PaneLayout";
import { FleetBar } from "@/components/FleetBar/FleetBar";
import { SwipeSidebar } from "@/components/mobile/SwipeSidebar";
import { QuickSwitcher } from "@/components/QuickSwitcher";
import { PrimaryNavProvider } from "@/components/nav/primary-nav";
import { useViewport } from "@/hooks/useViewport";
import type { ViewKind } from "@/lib/panes";
import { cn } from "@/lib/utils";
import type { ShellViewProps } from "./DesktopView";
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

export type AppShellProps = ShellViewProps & {
  /** Force chrome for standalone DesktopView/MobileView wrappers; default uses viewport. */
  modeOverride?: "desktop" | "mobile";
};

const SIDEBAR_WIDTH_STORAGE_KEY = "stoa:desktop-sidebar-width";
const SIDEBAR_KEYBOARD_STEP = 16;
const DESKTOP_SIDEBAR_CONTENT_ID = "stoa-sessions-sidebar";
const useIsomorphicLayoutEffect =
  typeof window === "undefined" ? useEffect : useLayoutEffect;

function persistSidebarWidth(width: number) {
  try {
    window.localStorage.setItem(SIDEBAR_WIDTH_STORAGE_KEY, String(width));
  } catch {
    // Ignore storage failures in private or restricted contexts.
  }
}

/**
 * One responsive shell: only the chrome (sidebar / drawer, FleetBar handler)
 * changes with isMobile. `<main>` and `<PaneLayout>` sit at a single fixed
 * React and DOM position for the lifetime of the shell so no crossing of the
 * 768px breakpoint ever unmounts or reparents a Pane, Terminal, xterm or socket.
 */
export function AppShell({
  modeOverride,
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
  openSessionInNewTab,
  handleNewSessionInProject,
  handleOpenTerminal,
  handleSessionCreated,
  renderPane,
}: AppShellProps) {
  const { isMobile: viewportIsMobile } = useViewport();
  const isMobile = modeOverride ? modeOverride === "mobile" : viewportIsMobile;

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
    if (isMobile) return;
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
      applySidebarWidth(SIDEBAR_DEFAULT_WIDTH);
    } finally {
      readyFrame = window.requestAnimationFrame(() =>
        setSidebarWidthReady(true)
      );
    }

    return () => {
      if (readyFrame !== null) window.cancelAnimationFrame(readyFrame);
    };
  }, [applySidebarWidth, isMobile]);

  useEffect(() => {
    if (isMobile) return;
    const handleWindowResize = () => {
      applySidebarWidth(preferredSidebarWidthRef.current, {
        remember: false,
      });
    };

    window.addEventListener("resize", handleWindowResize);
    return () => window.removeEventListener("resize", handleWindowResize);
  }, [applySidebarWidth, isMobile]);

  useEffect(() => {
    if (!sidebarOpen || isMobile) resizeCleanupRef.current?.();
  }, [sidebarOpen, isMobile]);

  const closeDrawer = useCallback(
    () => setSidebarOpen(false),
    [setSidebarOpen]
  );
  const openDrawer = useCallback(() => setSidebarOpen(true), [setSidebarOpen]);

  const handleSelect = useCallback(
    (id: string) => {
      const session = sessions.find((s) => s.id === id);
      if (session) attachToSession(session);
    },
    [sessions, attachToSession]
  );
  const handleMobileSelect = useCallback(
    (id: string) => {
      handleSelect(id);
      closeDrawer();
    },
    [handleSelect, closeDrawer]
  );
  const handleFleetSelect = isMobile ? handleMobileSelect : handleSelect;

  const handleOpenInTab = useCallback(
    (id: string) => {
      const session = sessions.find((s) => s.id === id);
      if (session) openSessionInNewTab(session);
    },
    [sessions, openSessionInNewTab]
  );

  // Open a pane view tab through the page handler (addViewTab in app/page.tsx).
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

  const handleOpenSearchView = useCallback(
    () => openView("search"),
    [openView]
  );
  const handleOpenFilesView = useCallback(() => openView("files"), [openView]);
  const handleOpenGitView = useCallback(() => openView("git"), [openView]);
  const handleOpenSessionsView = useCallback(
    () => openView("terminal"),
    [openView]
  );
  const handleNewSessionClick = useCallback(
    () => setShowNewSessionDialog(true),
    [setShowNewSessionDialog]
  );

  // Mobile drawer handlers: every destination also closes the drawer.
  const handleMobileNewSessionClick = useCallback(() => {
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
  const handleMobileOpenSessionsView = useCallback(() => {
    openView("terminal");
    closeDrawer();
  }, [openView, closeDrawer]);
  const handleMobileOpenProjectsFromNav = useCallback(() => {
    onOpenProjects();
    closeDrawer();
  }, [onOpenProjects, closeDrawer]);
  const handleMobileOpenTasksFromNav = useCallback(() => {
    onOpenTasks();
    closeDrawer();
  }, [onOpenTasks, closeDrawer]);
  const handleMobileOpenSearchView = useCallback(() => {
    openView("search");
    closeDrawer();
  }, [openView, closeDrawer]);
  const handleMobileOpenFilesView = useCallback(() => {
    openView("files");
    closeDrawer();
  }, [openView, closeDrawer]);
  const handleMobileOpenGitView = useCallback(() => {
    openView("git");
    closeDrawer();
  }, [openView, closeDrawer]);

  const mobileNavHandlers = useMemo(
    () => ({
      onOpenSessions: handleMobileOpenSessionsView,
      onOpenProjects: handleMobileOpenProjectsFromNav,
      onOpenTasks: handleMobileOpenTasksFromNav,
      onOpenSearch: handleMobileOpenSearchView,
      onOpenFiles: handleMobileOpenFilesView,
      onOpenGit: handleMobileOpenGitView,
    }),
    [
      handleMobileOpenSessionsView,
      handleMobileOpenProjectsFromNav,
      handleMobileOpenTasksFromNav,
      handleMobileOpenSearchView,
      handleMobileOpenFilesView,
      handleMobileOpenGitView,
    ]
  );

  const desktopNavHandlers = useMemo(
    () => ({
      onOpenSessions: onOpenSessions ?? handleOpenSessionsView,
      onOpenProjects,
      onOpenTasks,
      // Primary Search opens the Search view tab; Mod+K opens QuickSwitcher.
      onOpenSearch: onOpenSearch ?? handleOpenSearchView,
      onOpenFiles: onOpenFiles ?? handleOpenFilesView,
      onOpenGit: onOpenGit ?? handleOpenGitView,
    }),
    [
      onOpenSessions,
      handleOpenSessionsView,
      onOpenProjects,
      onOpenTasks,
      onOpenSearch,
      handleOpenSearchView,
      onOpenFiles,
      handleOpenFilesView,
      onOpenGit,
      handleOpenGitView,
    ]
  );

  const primaryNavValue = useMemo(
    () => ({
      handlers: isMobile ? mobileNavHandlers : desktopNavHandlers,
      activeView: focusedActiveTab?.view ?? "terminal",
    }),
    [isMobile, mobileNavHandlers, desktopNavHandlers, focusedActiveTab?.view]
  );

  const desktopNav = buildNavHandlers({
    onOpenTasks,
    onOpenProjects,
    onShowShortcuts,
    onShowGuide,
    setShowQuickSwitcher,
  });
  const mobileNav = buildNavHandlers(
    {
      onOpenTasks,
      onOpenProjects,
      onShowShortcuts,
      onShowGuide,
      setShowQuickSwitcher,
    },
    closeDrawer
  );
  const nav = isMobile ? mobileNav : desktopNav;

  // Explicit toggle activation (Collapse / Expand buttons) moves focus to the
  // surviving toggle once React commits, never dropping to <body>. Mod+B does
  // not call this helper, so global terminal non-hijack behavior is unchanged.
  const setSidebarOpenKeepFocus = (open: boolean) => {
    setSidebarOpen(open);
    setTimeout(() => {
      document
        .querySelector<HTMLElement>("[data-sidebar-toggle]")
        ?.focus({ preventScroll: true });
    }, 0);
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
    <PrimaryNavProvider value={primaryNavValue}>
      <div
        ref={rootRef}
        className={cn(
          "bg-background flex flex-row overflow-hidden",
          isMobile ? "h-app w-full" : "h-screen"
        )}
      >
        {/* Chrome only — fixed positioning on mobile keeps <main> layout identical. */}
        {isMobile ? (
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
                  onSelect={handleMobileSelect}
                  onNewSessionInProject={handleNewSessionInProjectAndClose}
                  onOpenTerminal={handleOpenTerminalAndClose}
                  onCollapse={closeDrawer}
                  collapseLabel="Close sidebar"
                  onNewSession={handleMobileNewSessionClick}
                  onQuickSwitch={mobileNav.onQuickSwitch}
                  onOpenSessions={mobileNavHandlers.onOpenSessions}
                  onOpenProjects={mobileNavHandlers.onOpenProjects}
                  onOpenTasks={mobileNavHandlers.onOpenTasks}
                  onOpenSearch={mobileNavHandlers.onOpenSearch}
                  onOpenFiles={mobileNavHandlers.onOpenFiles}
                  onOpenGit={mobileNavHandlers.onOpenGit}
                />
              </div>

              <SidebarFooter {...mobileNav} />
            </div>
          </SwipeSidebar>
        ) : (
          <>
            <aside
              id={DESKTOP_SIDEBAR_CONTENT_ID}
              aria-label="Sessions"
              className={cn(
                "bg-background flex-shrink-0 overflow-hidden",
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
                <div
                  className="flex h-full flex-col"
                  style={{ width: sidebarWidth }}
                >
                  <div className="min-h-0 flex-1 overflow-hidden">
                    <SessionList
                      activeSessionId={focusedActiveTab?.sessionId || undefined}
                      sessionStatuses={sessionStatuses}
                      onSelect={handleSelect}
                      onOpenInTab={handleOpenInTab}
                      onNewSessionInProject={handleNewSessionInProject}
                      onOpenTerminal={handleOpenTerminal}
                      onCollapse={() => setSidebarOpenKeepFocus(false)}
                      collapseAriaExpanded={true}
                      collapseAriaControls={DESKTOP_SIDEBAR_CONTENT_ID}
                      onNewSession={handleNewSessionClick}
                      onQuickSwitch={desktopNav.onQuickSwitch}
                      onOpenSessions={desktopNavHandlers.onOpenSessions}
                      onOpenProjects={desktopNavHandlers.onOpenProjects}
                      onOpenTasks={desktopNavHandlers.onOpenTasks}
                      onOpenSearch={desktopNavHandlers.onOpenSearch}
                      onOpenFiles={desktopNavHandlers.onOpenFiles}
                      onOpenGit={desktopNavHandlers.onOpenGit}
                    />
                  </div>

                  <SidebarFooter {...desktopNav} />
                </div>
              ) : (
                <SidebarRail
                  sessions={sessions}
                  projects={projects}
                  sessionStatuses={sessionStatuses}
                  activeSessionId={focusedActiveTab?.sessionId || undefined}
                  onSelect={handleSelect}
                  onExpand={() => setSidebarOpenKeepFocus(true)}
                  expandAriaControls={DESKTOP_SIDEBAR_CONTENT_ID}
                  onNewSession={handleNewSessionClick}
                  {...desktopNav}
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
          </>
        )}

        {/* Persistent workspace: never swapped across the 768px breakpoint. */}
        <main className="bg-background flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
          <FleetBar
            sessions={sessions}
            sessionStatuses={sessionStatuses}
            activeSessionId={focusedActiveTab?.sessionId || undefined}
            onSelect={handleFleetSelect}
          />

          <div className="min-h-0 w-full flex-1">
            <PaneLayout renderPane={renderPane} />
          </div>
        </main>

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
          onNewSession={handleNewSessionClick}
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
          onOpenSearch={handleOpenSearchView}
          onOpenFiles={handleOpenFilesView}
          onOpenGit={handleOpenGitView}
          {...nav}
        />
      </div>
    </PrimaryNavProvider>
  );
}
