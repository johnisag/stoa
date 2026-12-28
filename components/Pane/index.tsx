"use client";

import { useRef, useCallback, useEffect, memo, useState, useMemo } from "react";
import dynamic from "next/dynamic";
import { usePanes } from "@/contexts/PaneContext";
import {
  isViewTab,
  keepViewMountedWhenHidden,
  type TabData,
  type ViewKind,
} from "@/lib/panes";
import { useViewport } from "@/hooks/useViewport";
import type {
  TerminalHandle,
  TerminalScrollState,
} from "@/components/Terminal";
import type { Session } from "@/lib/db";
import type { Project } from "@/lib/projects";
import type { SessionStatus } from "@/components/views/types";
import { sessionKey } from "@/lib/providers/registry";
import { shellQuoteArg } from "@/lib/providers";
import { getSwitchableSessionOrder } from "@/lib/session-navigation";
import { getActiveBackend, buildSpawnForSession } from "@/lib/client/backend";
import { useFileEditor } from "@/hooks/useFileEditor";
import { useSessionLiveCwd } from "@/data/statuses";
import { useGitRepoRoot } from "@/data/git/queries";
import { resolveGitSurfacesRoot } from "@/lib/git-surfaces-root";
import {
  parseRightDrawer,
  RIGHT_DRAWER_KEY_PREFIX,
  type RightDrawer,
} from "@/lib/pane-drawer";
import { MobileTabBar } from "./MobileTabBar";
import { DesktopTabBar } from "./DesktopTabBar";
import { shouldFocusPaneOnClick } from "./focus-guard";
import {
  TerminalSkeleton,
  FileExplorerSkeleton,
  GitPanelSkeleton,
} from "./PaneSkeletons";
import {
  Panel as ResizablePanel,
  Group as ResizablePanelGroup,
  Separator as ResizablePanelHandle,
} from "react-resizable-panels";
import { GitDrawer } from "@/components/GitDrawer";
import { dirName } from "@/lib/path-display";
import { viewMeta } from "@/components/views/view-meta";
import {
  gitChangeEditorPath,
  type GitChangeEditorFile,
} from "@/lib/git-change-editor-path";
import { ShellDrawer } from "@/components/ShellDrawer";
import { PromptQueueModal } from "@/components/PromptQueueModal";
import { EDGE_ZONE } from "@/components/mobile/SwipeSidebar";
import { useSnapshot } from "valtio";
import { fileOpenStore, fileOpenActions } from "@/stores/fileOpen";
import { paneCommandStore, paneCommandActions } from "@/stores/paneCommands";

// Dynamic imports for client-only components with loading states
const Terminal = dynamic(
  () => import("@/components/Terminal").then((mod) => mod.Terminal),
  { ssr: false, loading: () => <TerminalSkeleton /> }
);

const FileExplorer = dynamic(
  () => import("@/components/FileExplorer").then((mod) => mod.FileExplorer),
  { ssr: false, loading: () => <FileExplorerSkeleton /> }
);

const FileExplorerDrawer = dynamic(
  () =>
    import("@/components/FileExplorer/FileExplorerDrawer").then(
      (mod) => mod.FileExplorerDrawer
    ),
  { ssr: false, loading: () => <FileExplorerSkeleton /> }
);

const GitPanel = dynamic(
  () => import("@/components/GitPanel").then((mod) => mod.GitPanel),
  { ssr: false, loading: () => <GitPanelSkeleton /> }
);

const TasksView = dynamic(
  () => import("@/components/views/TasksView").then((mod) => mod.TasksView),
  { ssr: false }
);
const ProjectsView = dynamic(
  () =>
    import("@/components/views/ProjectsView").then((mod) => mod.ProjectsView),
  { ssr: false }
);

// Connected Search surface under components/views/SearchView: it fills
// sessions and tasks from the shared React Query caches (React Query dedupes
// with the shell), while Pane supplies `projects` (mapped to SearchProject),
// the focused session/root, and file/session open handlers.
const SearchView = dynamic(
  () =>
    import("@/components/views/SearchView").then(
      (mod) => mod.SearchViewContainer
    ),
  { ssr: false }
);

// Terminal scroll positions, kept while a pane remounts. Key: paneId:tabId.
const savedScroll = new Map<string, TerminalScrollState>();
// Shell drawer open state is persisted PER PANE so reopening a window never
// spawns a shell drawer + PTY in every pane at once.
const SHELL_DRAWER_KEY_PREFIX = "shellDrawer.v1:";

interface PaneProps {
  paneId: string;
  sessions: Session[];
  projects: Project[];
  onRegisterTerminal: (
    paneId: string,
    tabId: string,
    ref: TerminalHandle | null
  ) => void;
  onMenuClick?: () => void;
  /** Primary-destination navigation overrides (default: open a view tab). */
  onTasksClick?: () => void;
  onProjectsClick?: () => void;
  onSearchClick?: () => void;
  onFilesClick?: () => void;
  onGitClick?: () => void;
  onOpenView?: (view: ViewKind) => void;
  /** Opens the Quick switcher dialog (mobile session menu). */
  onQuickSwitchClick?: () => void;
  onSelectSession?: (sessionId: string) => void;
  /** Display statuses, threaded to the Projects view's cards (optional; absent
   * where the caller has none). */
  sessionStatuses?: Record<string, SessionStatus>;
  /** Per-project actions the Projects view's cards offer (page-owned). */
  onNewSessionInProject?: (projectId: string) => void;
  onOpenTerminal?: (projectId: string) => void;
  /** Open a session from one of this pane's views, beside the view: switch to
   * a tab already showing it, else a new tab (the page's viewOpenTarget). */
  onOpenSessionInNewTab?: (sessionId: string) => void;
}

type ViewMode = "terminal" | "files" | "git";

function ViewEmptyState({ label }: { label: string }) {
  return (
    <div className="text-muted-foreground flex h-full w-full items-center justify-center px-4 text-center text-sm">
      {label}
    </div>
  );
}

export const Pane = memo(function Pane({
  paneId,
  sessions,
  projects,
  onRegisterTerminal,
  onMenuClick,
  onTasksClick,
  onProjectsClick,
  onSearchClick,
  onFilesClick,
  onGitClick,
  onOpenView,
  onQuickSwitchClick,
  onSelectSession,
  sessionStatuses,
  onNewSessionInProject,
  onOpenTerminal,
  onOpenSessionInNewTab,
}: PaneProps) {
  const { isMobile } = useViewport();
  const {
    focusedPaneId,
    canSplit,
    canClose,
    focusPane,
    splitHorizontal,
    splitVertical,
    close,
    getPaneData,
    getActiveTab,
    addTab,
    addViewTab,
    closeTab,
    switchTab,
    detachSession,
  } = usePanes();

  const [viewMode, setViewMode] = useState<ViewMode>("terminal");
  // The right-side drawer shows Git OR Files — never both. Persisted per-pane
  // (paneId is stable across reloads). Starts closed; the key is versioned so
  // panes saved while Git was the default start closed once (lib/pane-drawer.ts).
  const [rightDrawer, setRightDrawer] = useState<RightDrawer>(() => {
    if (typeof window === "undefined") return null;
    try {
      return parseRightDrawer(
        localStorage.getItem(`${RIGHT_DRAWER_KEY_PREFIX}${paneId}`)
      );
    } catch {
      return null;
    }
  });
  const [shellDrawerOpen, setShellDrawerOpen] = useState(() => {
    if (typeof window === "undefined") return false;
    try {
      return (
        localStorage.getItem(`${SHELL_DRAWER_KEY_PREFIX}${paneId}`) === "true"
      );
    } catch {
      return false;
    }
  });
  // Root for the transient Files overlay when opened from a file outside the
  // focused session's root (or with no session root in this pane at all).
  const [filesOverlayRoot, setFilesOverlayRoot] = useState<string | undefined>(
    undefined
  );
  // Full-screen prompt composer — sends straight to this pane's active terminal.
  const [showCompose, setShowCompose] = useState(false);
  const terminalRefs = useRef<Map<string, TerminalHandle | null>>(new Map());
  const [, bumpTerminals] = useState(0);
  const paneData = getPaneData(paneId);
  const activeTab = getActiveTab(paneId);

  // Get ref for active terminal
  const terminalRef = activeTab
    ? (terminalRefs.current.get(activeTab.id) ?? null)
    : null;
  const isFocused = focusedPaneId === paneId;
  const activeSession = activeTab
    ? sessions.find((s) => s.id === activeTab.sessionId)
    : undefined;

  // The pane's last focused session backs Files, Git and Search surfaces when a
  // view tab (which owns no session of its own) is active in this pane. On mount
  // with a view tab already active (restored layout), fall back to this pane's
  // own terminal tab session. It stays per pane, so every pane's Files/Git/
  // Search root is independent.
  const lastSessionRef = useRef<Session | undefined>(undefined);
  useEffect(() => {
    if (activeSession) lastSessionRef.current = activeSession;
  }, [activeSession]);
  const paneFallbackSession = useMemo(() => {
    for (const t of paneData.tabs) {
      if (!isViewTab(t.view) && t.sessionId) {
        const found = sessions.find((s) => s.id === t.sessionId);
        if (found) return found;
      }
    }
    return undefined;
  }, [paneData.tabs, sessions]);
  const focusedSession =
    activeSession ?? lastSessionRef.current ?? paneFallbackSession;

  // Files root: the focused session's LIVE pane cwd when the backend reports
  // one (the terminal may have cd'd — e.g. into a git worktree — since the
  // session was created), else the creation-time working_directory. Shares the
  // status poll's query cache, so this adds no extra network traffic.
  const liveCwd = useSessionLiveCwd(focusedSession?.id);
  const filesRoot = liveCwd ?? focusedSession?.working_directory;

  // GIT surfaces root: the REPO containing the Files root — git's porcelain
  // paths and per-file pathspecs are repo-ROOT relative even when run from a
  // subdirectory, so anchoring on a subdir cwd breaks every per-file action.
  // A non-repo cwd keeps git on the stored directory (the Files view still
  // follows the live cwd). For a worktree session this is its worktree checkout.
  const { data: resolvedRepoRoot } = useGitRepoRoot(filesRoot ?? "");
  const gitRoot = resolveGitSurfacesRoot(
    resolvedRepoRoot,
    filesRoot,
    focusedSession?.working_directory
  );

  // File editor state - lifted here so it persists across view switches
  const fileEditor = useFileEditor();

  const searchProjects = useMemo(
    () =>
      projects.map((p) => ({
        id: p.id,
        name: p.name,
        directory: p.directory,
      })),
    [projects]
  );

  // Watch for file open requests
  const { request: fileOpenRequest } = useSnapshot(fileOpenStore);
  // Watch for keyboard pane-commands (view/drawer/tab nav) aimed at the focused pane.
  const { request: paneCommand } = useSnapshot(paneCommandStore);

  // Reset view mode and file editor when the active tab or its session changes,
  // keeping unsaved edits. Keying on activeTabId (not only activeSession?.id)
  // also clears a Files overlay when switching between session-less view tabs
  // (e.g. Search result -> Files overlay -> Projects/Tasks/Search), while never
  // re-running on same-tab overlay state changes.
  useEffect(() => {
    setViewMode("terminal");
    if (!fileEditor.hasUnsavedChanges) fileEditor.reset();
    setFilesOverlayRoot(undefined);
  }, [paneData.activeTabId, activeSession?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  // Persist drawer states (per pane, storage-denial safe)
  useEffect(() => {
    try {
      localStorage.setItem(
        `${RIGHT_DRAWER_KEY_PREFIX}${paneId}`,
        rightDrawer ?? "none"
      );
    } catch {
      // Ignore storage failures in private or restricted contexts.
    }
  }, [rightDrawer, paneId]);

  useEffect(() => {
    try {
      localStorage.setItem(
        `${SHELL_DRAWER_KEY_PREFIX}${paneId}`,
        String(shellDrawerOpen)
      );
    } catch {
      // Ignore storage failures.
    }
  }, [shellDrawerOpen, paneId]);

  // Open a file in this pane's Files surface (editor overlay). Falls back to
  // the file's own directory when this pane has no session root yet, so the
  // overlay always mounts and never leaves a blank main area.
  const handleOpenFile = useCallback(
    (filePath: string, line?: number) => {
      setFilesOverlayRoot(filesRoot ?? dirName(filePath));
      setViewMode("files");
      void fileEditor.openFile(filePath, line);
    },
    [filesRoot, fileEditor]
  );

  // Handle file open requests (only if this pane is focused)
  useEffect(() => {
    if (fileOpenRequest && isFocused) {
      // Open the file at the requested line (#23 — terminal links, code search)
      handleOpenFile(fileOpenRequest.path, fileOpenRequest.line);
      // Clear the request
      fileOpenActions.clearRequest();
    }
  }, [fileOpenRequest, isFocused, handleOpenFile]);

  // Handle keyboard pane-commands — only the focused pane reacts, then clears
  // the request (mirrors the fileOpen handler above). Lets global chords drive
  // this pane's drawers / tab navigation without lifting its local state up.
  useEffect(() => {
    if (!paneCommand || !isFocused) return;
    switch (paneCommand.command) {
      case "toggle-git":
        if (isMobile) {
          setViewMode((m) => (m === "git" ? "terminal" : "git"));
        } else {
          setRightDrawer((d) => (d === "git" ? null : "git"));
        }
        break;
      case "toggle-files":
        if (isMobile) {
          setViewMode((m) => (m === "files" ? "terminal" : "files"));
        } else {
          setRightDrawer((d) => (d === "files" ? null : "files"));
        }
        break;
      case "toggle-shell":
        setShellDrawerOpen((prev) => !prev);
        break;
      case "next-tab":
      case "prev-tab": {
        const { tabs, activeTabId } = paneData;
        if (tabs.length > 1) {
          const idx = tabs.findIndex((t) => t.id === activeTabId);
          const delta = paneCommand.command === "next-tab" ? 1 : -1;
          const next = tabs[(idx + delta + tabs.length) % tabs.length];
          if (next) switchTab(paneId, next.id);
        }
        break;
      }
      // #53 Prompt-boundary navigation in the focused pane's active terminal.
      case "jump-prev-block":
        terminalRef?.jumpBlock(-1);
        break;
      case "jump-next-block":
        terminalRef?.jumpBlock(1);
        break;
    }
    paneCommandActions.clear();
  }, [
    paneCommand,
    isFocused,
    isMobile,
    paneData,
    paneId,
    switchTab,
    terminalRef,
  ]);

  const handleFocus = useCallback(
    (e: React.MouseEvent) => {
      // Close pane mustn't focus the pane it closes: focus would then pass to
      // an arbitrary remaining pane instead of staying where the user was.
      if ((e.target as Element).closest?.("[data-no-pane-focus]")) return;
      // Don't steal focus on the click that completes a drag-select in this pane's
      // terminal — focus() clears the xterm selection on mouse-up (so it can't be
      // copied). Mirrors the guard on the terminal host div in
      // components/Terminal/index.tsx. A plain click (no selection) still focuses.
      if (!shouldFocusPaneOnClick(terminalRef)) return;
      focusPane(paneId);
    },
    [focusPane, paneId, terminalRef]
  );

  const handleDetach = useCallback(() => {
    const tabId = activeTab?.id;
    const handle = tabId ? terminalRefs.current.get(tabId) : null;
    void getActiveBackend().then((backend) => {
      if (backend === "tmux") {
        // tmux: send Ctrl+B d to detach the live session. Native pty is
        // attach-driven, so injecting that keystroke would corrupt the session.
        handle?.sendInput("\x02d"); // Ctrl+B d to detach
      } else if (tabId) {
        handle?.attachSession({
          key: sessionKey({ kind: "shell", id: tabId }),
          spawn: { binary: "", args: [], cwd: "~" },
        });
      }
      detachSession(paneId);
    });
  }, [activeTab?.id, detachSession, paneId]);

  // Create ref callback for a specific tab
  const getTerminalRef = useCallback(
    (tabId: string) => (handle: TerminalHandle | null) => {
      if (handle) {
        terminalRefs.current.set(tabId, handle);
      } else {
        terminalRefs.current.delete(tabId);
      }
    },
    []
  );

  // Create onConnected callback for a specific tab
  const getTerminalConnectedHandler = useCallback(
    (tab: TabData) => () => {
      console.log(
        `[Stoa] Terminal connected for pane: ${paneId}, tab: ${tab.id}`
      );
      const handle = terminalRefs.current.get(tab.id);
      if (!handle) return;

      onRegisterTerminal(paneId, tab.id, handle);
      bumpTerminals((n) => n + 1);

      // Determine the session/key to attach
      const session = tab.sessionId
        ? sessions.find((s) => s.id === tab.sessionId)
        : undefined;
      const sessionName = session?.tmux_name || tab.attachedTmux;

      // Blank tab (the "+") → a scratch shell so the pane isn't an empty box.
      // pty: spawn a real shell keyed by the tab id (empty binary => the
      // transport's spawnShellSession). The tmux path already lands in a shell,
      // so leave it untouched.
      if (!sessionName) {
        void getActiveBackend().then((backend) => {
          if (backend === "pty") {
            handle.attachSession({
              key: sessionKey({ kind: "shell", id: tab.id }),
              spawn: { binary: "", args: [], cwd: "~" },
            });
          }
        });
        return;
      }

      void getActiveBackend().then((backend) => {
        if (backend === "pty") {
          // Native: (re)attach immediately — the WS is already open (this fires
          // from onConnected), so the old 100ms delay was dead time. spawn lets
          // the server respawn the session if it isn't running.
          // allSessions: so a native fork re-attaching before its first turn still
          // resumes its parent (--fork-session) instead of respawning blank.
          const spawn = session
            ? buildSpawnForSession(session, { allSessions: sessions })
            : undefined;
          handle.attachSession({ key: sessionName, spawn });
        } else {
          setTimeout(
            () =>
              handle.sendCommand(
                `tmux attach -t ${shellQuoteArg(sessionName)}`
              ),
            100
          );
        }
      });
    },
    [paneId, sessions, onRegisterTerminal]
  );

  // Inject a file/folder path from the tree into the active agent's prompt
  // (right-click → "Add to agent"). Reuses the terminal's sendInput — the same
  // seam the file picker uses — then surfaces the terminal so the user sees the
  // path land and can keep typing.
  const handleAddToAgent = useCallback(
    (text: string) => {
      if (!terminalRef) return;
      terminalRef.sendInput(text);
      setViewMode("terminal");
      // Defer focus: the terminal is display:none until the view switch renders,
      // and focus() on a hidden element is ignored.
      requestAnimationFrame(() => terminalRef.focus());
    },
    [terminalRef]
  );

  const handleGitFileOpen = useCallback(
    (file: GitChangeEditorFile) => {
      // Anchor on the repo root the panel ran git against — porcelain paths
      // are repo-root relative; a subdirectory cwd would join to nothing.
      if (!gitRoot) return;

      const filePath = gitChangeEditorPath(file, gitRoot);
      if (!filePath) return;

      handleOpenFile(filePath);
    },
    [gitRoot, handleOpenFile]
  );

  // Insert a saved snippet (from the shared store the mobile toolbar also uses)
  // into the active terminal. Content is already control-char-sanitized by
  // SnippetsModal. Use bracketed PASTE (not sendInput) so a multi-line snippet
  // goes in as ONE paste and does NOT auto-submit — a raw \n through sendInput is
  // an Enter keystroke. The user reviews and presses Enter.
  const handleSnippetInsert = useCallback(
    (content: string) => {
      if (!terminalRef || !content) return;
      terminalRef.paste(content);
      setViewMode("terminal");
      requestAnimationFrame(() => terminalRef.focus());
    },
    [terminalRef]
  );

  // Every tab's terminal dies with the Pane, so unregister them ALL on unmount
  // (not just the active tab's): a stale handle would read as connected until
  // the remounted tab reconnects, and an attach through it would be lost.
  const tabIdsRef = useRef<string[]>([]);
  tabIdsRef.current = paneData.tabs.map((tab) => tab.id);

  // Cleanup on unmount only
  useEffect(() => {
    console.log(
      `[Stoa] Pane ${paneId} mounted, activeTab: ${activeTab?.id || "null"}`
    );
    return () => {
      console.log(
        `[Stoa] Pane ${paneId} unmounting, clearing terminal refs for ${tabIdsRef.current.length} tab(s)`
      );
      for (const tabId of tabIdsRef.current) {
        onRegisterTerminal(paneId, tabId, null);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paneId, onRegisterTerminal]);

  // A closed tab's terminal dies too: drop it from the page's registry, where
  // its stale handle (and the xterm behind it) would otherwise linger.
  const tabIdsKey = tabIdsRef.current.join(" ");
  const prevTabIdsRef = useRef(tabIdsRef.current);
  useEffect(() => {
    for (const tabId of prevTabIdsRef.current) {
      if (!tabIdsRef.current.includes(tabId)) {
        onRegisterTerminal(paneId, tabId, null);
      }
    }
    prevTabIdsRef.current = tabIdsRef.current;
  }, [tabIdsKey, paneId, onRegisterTerminal]);

  // Swipe gesture handling for mobile session switching (terminal view only).
  // Cycle over the shared sidebar order so swipe agrees with More's Previous/Next
  // and Alt+arrows (worker sessions excluded).
  const touchStart = useRef<{ x: number; y: number } | null>(null);
  const switchOrder = useMemo(
    () => getSwitchableSessionOrder(sessions, projects),
    [sessions, projects]
  );
  const currentIndex = activeSession
    ? switchOrder.indexOf(activeSession.id)
    : -1;
  const SWIPE_THRESHOLD = 120;

  const handleTouchStart = useCallback(
    (e: React.TouchEvent) => {
      if (!isMobile || viewMode !== "terminal") return;
      const { clientX: x, clientY: y } = e.touches[0];
      touchStart.current = x < EDGE_ZONE ? null : { x, y };
    },
    [isMobile, viewMode]
  );

  const handleTouchEnd = useCallback(
    (e: React.TouchEvent) => {
      const start = touchStart.current;
      touchStart.current = null;
      if (!isMobile || viewMode !== "terminal" || !start) return;
      const dx = e.changedTouches[0].clientX - start.x;
      const dy = e.changedTouches[0].clientY - start.y;
      if (Math.abs(dx) <= SWIPE_THRESHOLD || Math.abs(dy) >= Math.abs(dx))
        return;

      if (currentIndex === -1) return;
      const nextIndex = dx > 0 ? currentIndex - 1 : currentIndex + 1;
      if (nextIndex >= 0 && nextIndex < switchOrder.length) {
        onSelectSession?.(switchOrder[nextIndex]);
      }
    },
    [isMobile, viewMode, currentIndex, switchOrder, onSelectSession]
  );

  const openDestination = useCallback(
    (view: ViewKind) => {
      if (onOpenView) onOpenView(view);
      else addViewTab(paneId, view);
    },
    [addViewTab, onOpenView, paneId]
  );

  // Mobile "Back to terminal" from a view tab: activate one of THIS pane's
  // terminal tabs (preferring the last terminal tab in the strip), never a
  // view tab, and focus its terminal once shown.
  const handleBackToTerminal = useCallback(() => {
    const terminals = paneData.tabs.filter((t) => !isViewTab(t.view));
    const target = terminals[terminals.length - 1];
    if (!target) return;
    setViewMode("terminal");
    if (target.id !== activeTab?.id) switchTab(paneId, target.id);
    requestAnimationFrame(() => {
      terminalRefs.current.get(target.id)?.focus();
    });
  }, [paneData.tabs, switchTab, paneId, activeTab?.id]);

  // Render the component for a non-terminal VIEW tab. One place wires every
  // surviving view to this pane's handlers, so the mobile + desktop tab-render
  // paths share it (no per-view if-blocks duplicated across both). An unknown
  // view kind returns null (renders an empty pane) rather than mis-rendering a
  // terminal.
  function renderPaneView(tab: TabData) {
    const isTabVisible = tab.id === activeTab?.id && viewMode === "terminal";
    switch (tab.view) {
      case "tasks":
        return (
          <TasksView
            onClose={() => closeTab(paneId, tab.id)}
            onOpenSession={onOpenSessionInNewTab ?? onSelectSession}
          />
        );
      case "projects":
        return (
          <ProjectsView
            sessions={sessions}
            sessionStatuses={sessionStatuses}
            activeSessionId={
              activeTab?.sessionId ?? focusedSession?.id ?? undefined
            }
            onSelectSession={(id) => {
              onSelectSession?.(id);
            }}
            onOpenSessionInTab={onOpenSessionInNewTab}
            onNewSessionInProject={onNewSessionInProject}
            onOpenTerminal={onOpenTerminal}
            onClose={() => closeTab(paneId, tab.id)}
          />
        );
      case "search":
        return (
          <SearchView
            initialRootPath={filesRoot}
            selectedSessionId={focusedSession?.id ?? null}
            sessions={sessions}
            projects={searchProjects}
            onOpenFile={handleOpenFile}
            onOpenSession={onOpenSessionInNewTab ?? onSelectSession}
            onOpenProject={() => openDestination("projects")}
            onClose={() => closeTab(paneId, tab.id)}
          />
        );
      case "files":
        // While the Files overlay covers this tab, only the overlay mounts a
        // FileExplorer — two FileExplorers must not share one `fileEditor`.
        if (viewMode !== "terminal") return null;
        return filesRoot ? (
          <FileExplorer
            workingDirectory={filesRoot}
            fileEditor={fileEditor}
            onAddToAgent={terminalRef ? handleAddToAgent : undefined}
            active={isTabVisible}
          />
        ) : (
          <ViewEmptyState label="Open a session to browse its files." />
        );
      case "git":
        return gitRoot ? (
          <GitPanel
            // Remount on a repo switch: a diff/selection opened against
            // the OLD repo must not stage or discard in the new one.
            key={gitRoot}
            workingDirectory={gitRoot}
            active={isTabVisible}
            onOpenFile={handleGitFileOpen}
          />
        ) : (
          <ViewEmptyState label="Open a session to view its Git changes." />
        );
      default:
        return null;
    }
  }

  // The pane's content, shared by both layouts; only the container differs.
  // Every terminal tab mounts ONE Terminal (keyed by tab id through the wrapper
  // div) and stays CSS-hidden when inactive — no duplicated sockets, one PTY
  // attachment per logical mounted tab.
  const content = (
    <>
      {/* Tabs - terminal or view */}
      {paneData.tabs.map((tab) => {
        const isActive = tab.id === activeTab?.id;
        if (isViewTab(tab.view)) {
          return (
            <div
              key={tab.id}
              className={
                isActive && viewMode === "terminal" ? "h-full w-full" : "hidden"
              }
            >
              {(isActive || keepViewMountedWhenHidden(tab.view)) &&
                renderPaneView(tab)}
            </div>
          );
        }
        return (
          <div
            key={tab.id}
            className={
              viewMode === "terminal" && isActive ? "h-full w-full" : "hidden"
            }
          >
            <Terminal
              ref={getTerminalRef(tab.id)}
              onConnected={getTerminalConnectedHandler(tab)}
              onBeforeUnmount={(state) => {
                savedScroll.set(`${paneId}:${tab.id}`, state);
              }}
              initialScrollState={savedScroll.get(`${paneId}:${tab.id}`)}
              // 📎 inserts a file path into the agent's prompt — only useful
              // when the tab is attached to a session (a scratch shell isn't).
              showImageButton={!!(tab.sessionId || tab.attachedTmux)}
              // Desktop pane surfaces copy/paste/attach in the tab bar, not
              // floating over the terminal.
              floatingActions={false}
              // Open the attach picker in the session's project, not HOME.
              filePickerInitialPath={
                sessions.find((s) => s.id === tab.sessionId)
                  ?.working_directory ?? undefined
              }
            />
          </div>
        );
      })}

      {/* Files overlay (view-mode switch / opened file) — one per pane, only
          mounted while active so view tabs never duplicate it. */}
      {(filesOverlayRoot ?? filesRoot) && viewMode === "files" && (
        <div className="h-full">
          <FileExplorer
            workingDirectory={(filesOverlayRoot ?? filesRoot)!}
            fileEditor={fileEditor}
            onAddToAgent={terminalRef ? handleAddToAgent : undefined}
          />
        </div>
      )}

      {/* Git overlay - mobile only (desktop uses the right Git drawer) */}
      {isMobile && gitRoot && viewMode === "git" && (
        <div className="h-full">
          <GitPanel
            // Remount on a repo switch: a diff/selection opened against
            // the OLD repo must not stage or discard in the new one.
            key={gitRoot}
            workingDirectory={gitRoot}
            onOpenFile={handleGitFileOpen}
          />
        </div>
      )}
    </>
  );

  return (
    <div
      className="flex h-full w-full flex-col overflow-hidden"
      data-pane-id={paneId}
      // Capture: a click anywhere in the pane focuses it, even one a child
      // stops (a tab in the tab bar).
      onClickCapture={handleFocus}
    >
      {/* Tab Bar - Mobile vs Desktop */}
      {isMobile ? (
        <MobileTabBar
          session={activeSession}
          sessions={sessions}
          projects={projects}
          viewMode={viewMode}
          activeViewLabel={
            isViewTab(activeTab?.view)
              ? viewMeta(activeTab?.view)?.label
              : undefined
          }
          isViewTabActive={isViewTab(activeTab?.view)}
          onBackToTerminal={handleBackToTerminal}
          onMenuClick={onMenuClick}
          onTasksClick={onTasksClick ?? (() => openDestination("tasks"))}
          onProjectsClick={
            onProjectsClick ?? (() => openDestination("projects"))
          }
          onSearchClick={onSearchClick ?? (() => openDestination("search"))}
          onFilesClick={onFilesClick ?? (() => openDestination("files"))}
          onGitClick={onGitClick ?? (() => openDestination("git"))}
          onQuickSwitchClick={onQuickSwitchClick}
          onComposeClick={
            activeSession ? () => setShowCompose(true) : undefined
          }
          onViewModeChange={setViewMode}
          onSelectSession={onSelectSession}
        />
      ) : (
        <DesktopTabBar
          tabs={paneData.tabs}
          activeTabId={paneData.activeTabId}
          session={activeSession}
          sessions={sessions}
          hasWorkspace={Boolean(filesRoot)}
          viewMode={viewMode}
          isFocused={isFocused}
          canSplit={canSplit}
          canClose={canClose}
          hasAttachedTmux={!!activeTab?.attachedTmux}
          rightDrawer={rightDrawer}
          shellDrawerOpen={shellDrawerOpen}
          onTabSwitch={(tabId) => switchTab(paneId, tabId)}
          onTabClose={(tabId) => closeTab(paneId, tabId)}
          onTabAdd={() => addTab(paneId)}
          // Back on the terminal, focus it: Back to terminal unmounts once
          // used, which would drop focus to <body>. Next frame, as in
          // handleSnippetInsert: the terminal is hidden until this renders.
          onViewModeChange={(mode) => {
            setViewMode(mode);
            if (mode === "terminal")
              requestAnimationFrame(() => terminalRef?.focus());
          }}
          onGitDrawerToggle={() =>
            setRightDrawer((d) => (d === "git" ? null : "git"))
          }
          onFilesDrawerToggle={() =>
            setRightDrawer((d) => (d === "files" ? null : "files"))
          }
          onShellDrawerToggle={() => setShellDrawerOpen((prev) => !prev)}
          onSplitHorizontal={() => splitHorizontal(paneId)}
          onSplitVertical={() => splitVertical(paneId)}
          onClose={() => close(paneId)}
          onDetach={handleDetach}
          // viewMode is per pane, so it stays "terminal" on a view tab
          // (Tasks/Projects/…) — which has no terminal ref to act on.
          showTerminalActions={
            viewMode === "terminal" && !!activeTab && !isViewTab(activeTab.view)
          }
          showTerminalAttach={
            !!(activeTab?.sessionId || activeTab?.attachedTmux)
          }
          onTerminalCopy={() => terminalRef?.enterSelectMode()}
          onTerminalPaste={() => terminalRef?.pasteFromClipboard()}
          onTerminalAttach={() => terminalRef?.openFilePicker()}
          onTerminalAttachSelection={() =>
            terminalRef?.attachSelectionToAgent()
          }
          onSnippetInsert={handleSnippetInsert}
          onCompose={activeSession ? () => setShowCompose(true) : undefined}
        />
      )}

      {/* Content Area — one stable ResizablePanelGroup/panel path on BOTH phone and
          desktop so {content} (and every mounted Terminal, xterm and WebSocket)
          never unmounts or changes DOM ancestors when crossing the 768px
          breakpoint. Drawer panels are conditional siblings around the keyed
          main content panel (desktop only). */}
      <ResizablePanelGroup orientation="horizontal" className="min-h-0 flex-1">
        {/* Left column: Main content + Shell drawer */}
        <ResizablePanel defaultSize={rightDrawer ? 70 : 100} minSize={20}>
          <ResizablePanelGroup orientation="vertical" className="h-full">
            {/* Main content */}
            <ResizablePanel
              defaultSize={shellDrawerOpen ? 70 : 100}
              minSize={10}
            >
              <div
                className="relative h-full"
                onTouchStart={handleTouchStart}
                onTouchEnd={handleTouchEnd}
              >
                {content}
              </div>
            </ResizablePanel>

            {/* Shell drawer - under main content (desktop drawer surface) */}
            {!isMobile && shellDrawerOpen && filesRoot && (
              <>
                <ResizablePanelHandle className="bg-border/30 hover:bg-primary/30 active:bg-primary/50 h-px cursor-row-resize transition-colors" />
                <ResizablePanel defaultSize={30} minSize={10}>
                  <ShellDrawer
                    key={`${paneId}:${filesRoot}`}
                    paneId={paneId}
                    onOpenChange={setShellDrawerOpen}
                    workingDirectory={filesRoot}
                  />
                </ResizablePanel>
              </>
            )}
          </ResizablePanelGroup>
        </ResizablePanel>

        {/* Right drawer - Git OR Files (mutually exclusive), full height */}
        {!isMobile && rightDrawer && filesRoot && (
          <>
            <ResizablePanelHandle className="bg-border/30 hover:bg-primary/30 active:bg-primary/50 w-px cursor-col-resize transition-colors" />
            <ResizablePanel defaultSize={30} minSize={10}>
              {rightDrawer === "git" && gitRoot ? (
                <GitDrawer
                  // Remount on a repo switch (see GitPanel above).
                  key={gitRoot}
                  onOpenChange={(o) => !o && setRightDrawer(null)}
                  workingDirectory={gitRoot}
                  onOpenFile={handleGitFileOpen}
                />
              ) : (
                <FileExplorerDrawer
                  key={filesRoot}
                  onOpenChange={(o) => !o && setRightDrawer(null)}
                  workingDirectory={filesRoot}
                />
              )}
            </ResizablePanel>
          </>
        )}
      </ResizablePanelGroup>

      {/* Full-screen composer — sends the prompt straight to the active
          terminal, then closes. Uses xterm BRACKETED paste (not sendCommand,
          which is a raw write that would submit a multi-line prompt line-by-line)
          then a single Enter, and surfaces the terminal so the send is visible. */}
      {showCompose && activeSession && (
        <PromptQueueModal
          sessionId={activeSession.id}
          name={activeSession.name}
          workingDirectory={activeSession.working_directory}
          mode="compose"
          onSend={(text) => {
            terminalRef?.paste(text);
            terminalRef?.sendInput("\r");
            setViewMode("terminal");
          }}
          onClose={() => setShowCompose(false)}
        />
      )}
    </div>
  );
});
