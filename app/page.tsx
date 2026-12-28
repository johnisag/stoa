"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { toast } from "sonner";

// Debug log buffer - persists even if console is closed
const debugLogs: string[] = [];
const MAX_DEBUG_LOGS = 100;

function debugLog(message: string) {
  const timestamp = new Date().toISOString().split("T")[1].slice(0, 12);
  const entry = `[${timestamp}] ${message}`;
  debugLogs.push(entry);
  if (debugLogs.length > MAX_DEBUG_LOGS) debugLogs.shift();
  console.log(`[Stoa] ${message}`);
}

if (typeof window !== "undefined") {
  (window as unknown as { stoaLogs: () => void }).stoaLogs = () => {
    console.log("=== Stoa Debug Logs ===");
    debugLogs.forEach((log) => console.log(log));
    console.log("=== End Logs ===");
  };
}
import { PaneProvider, usePanes } from "@/contexts/PaneContext";
import { Pane } from "@/components/Pane";
import { useViewport } from "@/hooks/useViewport";
import { useViewportHeight } from "@/hooks/useViewportHeight";
import { useSessionsQuery } from "@/data/sessions";
import { useProjectsQuery } from "@/data/projects";
import { useSessionStatuses } from "@/hooks/useSessionStatuses";
import { useStatusEventStream } from "@/data/statuses";
import type { Session } from "@/lib/db";
import type { TerminalHandle } from "@/components/Terminal";
import { getProvider, shellQuoteArg } from "@/lib/providers";
import { sessionKey } from "@/lib/providers/registry";
import { AppShell } from "@/components/views/AppShell";
import { getPendingPrompt, clearPendingPrompt } from "@/stores/initialPrompt";
import { paneCommandActions } from "@/stores/paneCommands";
import { getSwitchableSessionOrder } from "@/lib/session-navigation";
import {
  attachTarget,
  finishAttach,
  type AttachTarget,
  startAttach,
  viewOpenTarget,
  type ViewKind,
} from "@/lib/panes";
import { nextAttentionSession } from "@/lib/session-attention";
import { toDisplayStatuses } from "@/lib/session-display-status";
import { parseDeepLink } from "@/lib/session-deep-link";
import { setPendingTasksTarget } from "@/lib/tasks-intake";
import {
  buildSpawnForSession,
  getActiveBackend,
  launchTmuxSession,
} from "@/lib/client/backend";
import { useGlobalKeybindings } from "@/hooks/useGlobalKeybindings";
import { ShortcutsHelp } from "@/components/ShortcutsHelp";
import { StoaGuide } from "@/components/StoaGuide";
import type { Keybinding } from "@/lib/keybindings";

// Module-level so the pre-load fallback identity stays stable across renders.
const EMPTY_SESSIONS: Session[] = [];

const SIDEBAR_COLLAPSED_STORAGE_KEY = "stoa:sidebar-collapsed";

// Notification state-change side effects are not mounted; status polling only
// needs a stable callback identity so its effects never churn.
const noopCheckStateChanges = () => {};

// Global navigation shortcuts (mod = ⌘ on macOS, Ctrl elsewhere). Module-level
// so the bindings array identity stays stable across renders.
const NAV_KEYBINDINGS: Keybinding[] = [
  {
    chord: "mod+k",
    action: "open-switcher",
    allowInInput: true,
    description: "Open the session / code switcher",
  },
  {
    chord: "alt+arrowdown",
    action: "next-session",
    description: "Next session",
  },
  {
    chord: "alt+arrowup",
    action: "prev-session",
    description: "Previous session",
  },
  {
    chord: "mod+shift+a",
    action: "next-attention",
    description: "Jump to next session needing attention",
  },
  {
    // No allowInInput: app-chrome action, and on tmux `mod` is Ctrl — so ⌘/Ctrl+B
    // must not collide with the tmux prefix while typing in the terminal.
    // The .xterm / editable guard suppresses it there; it fires elsewhere.
    chord: "mod+b",
    action: "toggle-sidebar",
    description: "Toggle the sidebar",
  },
  {
    chord: "mod+\\",
    action: "split-pane",
    description: "Split the focused pane",
  },
  {
    chord: "mod+shift+g",
    action: "pane-toggle-git",
    description: "Toggle the Git panel (focused pane)",
  },
  {
    chord: "mod+shift+e",
    action: "pane-toggle-files",
    description: "Toggle the file explorer (focused pane)",
  },
  {
    chord: "mod+shift+s",
    action: "pane-toggle-shell",
    description: "Toggle the shell drawer (focused pane)",
  },
  {
    chord: "mod+shift+arrowright",
    action: "pane-next-tab",
    description: "Next tab (focused pane)",
  },
  {
    chord: "mod+shift+arrowleft",
    action: "pane-prev-tab",
    description: "Previous tab (focused pane)",
  },
  {
    chord: "mod+shift+arrowup",
    action: "jump-prev-block",
    allowInInput: true,
    description: "Jump to the previous command block (focused pane)",
  },
  {
    chord: "mod+shift+arrowdown",
    action: "jump-next-block",
    allowInInput: true,
    description: "Jump to the next command block (focused pane)",
  },
  {
    chord: "shift+?",
    action: "show-help",
    description: "Show keyboard shortcuts",
  },
];

function readStoredDesktopSidebarOpen(): boolean {
  try {
    return (
      window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) !== "true"
    );
  } catch {
    return true;
  }
}

function HomeContent() {
  // UI State: desktop expanded vs collapsed rail; mobile drawer open vs closed.
  const [sidebarOpen, setSidebarOpen] = useState(() => {
    if (typeof window === "undefined" || window.innerWidth < 768) return false;
    return readStoredDesktopSidebarOpen();
  });
  const [sidebarViewportMode, setSidebarViewportMode] = useState<
    "mobile" | "desktop"
  >(() =>
    typeof window !== "undefined" && window.innerWidth < 768
      ? "mobile"
      : "desktop"
  );
  const [showNewSessionDialog, setShowNewSessionDialog] = useState(false);
  const [newSessionProjectId, setNewSessionProjectId] = useState<string | null>(
    null
  );
  useEffect(() => {
    if (!showNewSessionDialog) {
      setNewSessionProjectId(null);
    }
  }, [showNewSessionDialog]);
  const [showQuickSwitcher, setShowQuickSwitcher] = useState(false);

  const [showHelp, setShowHelp] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const terminalRefs = useRef<Map<string, TerminalHandle>>(new Map());

  // Pane context
  const {
    state: paneState,
    focusedPaneId,
    focusPane,
    attachSession,
    getActiveTab,
    getPaneData,
    switchTab,
    addTab,
    addViewTab,
    splitHorizontal,
    canSplit,
    reconcileSessions,
  } = usePanes();
  const focusedActiveTab = getActiveTab(focusedPaneId);
  const { isMobile, isHydrated } = useViewport();

  // Data hooks
  const { data: sessionsData, refetch: refetchSessions } = useSessionsQuery();
  const sessions = sessionsData?.sessions ?? EMPTY_SESSIONS;
  const sessionsLoaded = sessionsData !== undefined;
  const { data: projects = [] } = useProjectsQuery();
  const fetchSessions = useCallback(async () => {
    await refetchSessions();
  }, [refetchSessions]);

  // Detach any pane tab whose session no longer exists once the session list
  // has loaded (guarded on sessionsLoaded so restored tabs aren't wiped).
  useEffect(() => {
    if (!sessionsLoaded) return;
    reconcileSessions(new Set(sessions.map((s) => s.id)));
  }, [sessionsLoaded, sessions, reconcileSessions]);

  useViewportHeight();

  const registerTerminalRef = useCallback(
    (paneId: string, tabId: string, ref: TerminalHandle | null) => {
      const key = `${paneId}:${tabId}`;
      if (ref) {
        terminalRefs.current.set(key, ref);
        debugLog(
          `Terminal registered: ${key}, total refs: ${terminalRefs.current.size}`
        );
      } else {
        terminalRefs.current.delete(key);
        debugLog(
          `Terminal unregistered: ${key}, total refs: ${terminalRefs.current.size}`
        );
      }
    },
    []
  );

  // Build the native spawn request and carry the first-launch prompt to the
  // server-owned tmux creation endpoint. The browser only attaches afterward.
  const buildSessionLaunch = useCallback(
    async (
      session: Session
    ): Promise<{
      sessionName: string;
      initialPrompt?: string;
      spawn: {
        binary: string;
        args: string[];
        cwd: string;
      };
    }> => {
      const provider = getProvider(session.agent_type || "claude");
      const sessionName =
        session.tmux_name ||
        sessionKey({ kind: "agent", provider: provider.id, id: session.id });

      const initialPrompt =
        provider.id === "shell" ? undefined : getPendingPrompt(session.id);
      if (initialPrompt) {
        clearPendingPrompt(session.id);
      }

      const spawn = buildSpawnForSession(session, {
        initialPrompt: initialPrompt || undefined,
        allSessions: sessions,
      });

      return {
        sessionName,
        initialPrompt: initialPrompt || undefined,
        spawn,
      };
    },
    [sessions]
  );

  const runSessionInTerminal = useCallback(
    async (
      terminal: TerminalHandle,
      paneId: string,
      tabId: string,
      session: Session,
      sessionInfo: {
        sessionName: string;
        initialPrompt?: string;
        spawn: {
          binary: string;
          args: string[];
          cwd: string;
          env?: Record<string, string>;
        };
      },
      backend: "pty" | "tmux"
    ) => {
      const { sessionName, initialPrompt, spawn } = sessionInfo;
      try {
        if (backend === "pty") {
          terminal.attachSession({ key: sessionName, spawn });
        } else {
          const launchedSessionName = await launchTmuxSession(
            session.id,
            initialPrompt
          );
          terminal.sendCommand(
            `tmux attach -t ${shellQuoteArg(launchedSessionName)}`
          );
        }
      } catch (error) {
        const message =
          error instanceof Error ? error.message : "Failed to launch session";
        debugLog(`ERROR: ${message}`);
        toast.error("Could not launch session", { description: message });
        return;
      }
      attachSession(paneId, tabId, session.id, sessionName);
      focusPane(paneId);
      terminal.focus();
    },
    [attachSession, focusPane]
  );

  // Terminals with an attach or a new-tab open running, each with the pick
  // parked behind it (startAttach/finishAttach): one attach per terminal at a time.
  const attachingRef = useRef(new Map<string, { session: Session } | null>());

  const openSessionInNewTab = useCallback(
    async (session: Session, paneId: string = focusedPaneId) => {
      const tabId = addTab(paneId);
      const key = `${paneId}:${tabId}`;
      const pick = { session };
      startAttach(attachingRef.current, key, pick);
      try {
        for (let i = 0; i < 100 && !terminalRefs.current.has(key); i++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const terminal = terminalRefs.current.get(key);
        if (!terminal) {
          debugLog(`No terminal registered for new tab ${key} after 5s`);
          toast.error("Could not open a terminal", {
            id: `terminal-open-failed:${session.id}`,
            description: `${session.name} wasn't attached — try again.`,
          });
          return;
        }
        const sessionInfo = await buildSessionLaunch(session);
        const backend = await getActiveBackend();
        await runSessionInTerminal(
          terminal,
          paneId,
          tabId,
          session,
          sessionInfo,
          backend
        );
      } finally {
        const next = finishAttach(attachingRef.current, key, pick);
        if (next) {
          void attachToSessionRef.current(next.session, paneId, { tabId });
        }
      }
    },
    [addTab, focusedPaneId, buildSessionLaunch, runSessionInTerminal]
  );

  const attachToSession = useCallback(
    async (
      session: Session,
      requestedPaneId: string = focusedPaneId,
      { fromView = false, tabId }: { fromView?: boolean; tabId?: string } = {}
    ) => {
      const paneId = paneState.panes[requestedPaneId]
        ? requestedPaneId
        : focusedPaneId;
      const pane = getPaneData(paneId);
      const parkedTab = tabId && pane.tabs.find((t) => t.id === tabId);
      if (tabId && !parkedTab) return;
      const target: AttachTarget = parkedTab
        ? { kind: "attach", tab: parkedTab }
        : fromView
          ? viewOpenTarget(pane, session.id, isMobile)
          : attachTarget(pane, session.id, isMobile);
      if (target.kind === "new") {
        await openSessionInNewTab(session, paneId);
        return;
      }
      const { tab } = target;
      const key = `${paneId}:${tab.id}`;
      if (target.kind === "show") {
        switchTab(paneId, tab.id);
        requestAnimationFrame(() => terminalRefs.current.get(key)?.focus());
        return;
      }
      const pick = { session };
      if (!startAttach(attachingRef.current, key, pick)) return;
      try {
        const terminal = terminalRefs.current.get(key);
        if (!terminal) {
          toast("Terminal still connecting", {
            id: "terminal-connecting",
            description: `Try ${session.name} again in a moment.`,
          });
          return;
        }
        if (tab.id !== pane.activeTabId) switchTab(paneId, tab.id);
        const backend = await getActiveBackend();
        if (backend === "tmux") {
          terminal.sendInput("\x02d");
          await new Promise((resolve) => setTimeout(resolve, 100));
          terminal.sendInput("\x03");
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        const sessionInfo = await buildSessionLaunch(session);
        await runSessionInTerminal(
          terminal,
          paneId,
          tab.id,
          session,
          sessionInfo,
          backend
        );
      } finally {
        const next = finishAttach(attachingRef.current, key, pick);
        if (next) {
          void attachToSessionRef.current(next.session, paneId, {
            tabId: tab.id,
          });
        }
      }
    },
    [
      focusedPaneId,
      paneState.panes,
      getPaneData,
      isMobile,
      switchTab,
      openSessionInNewTab,
      buildSessionLaunch,
      runSessionInTerminal,
    ]
  );
  const attachToSessionRef = useRef(attachToSession);
  attachToSessionRef.current = attachToSession;

  // Session statuses (poll + live /ws/events merge) drive the status indicators.
  const { sessionStatuses: rawSessionStatuses } = useSessionStatuses({
    sessions,
    activeSessionId: focusedActiveTab?.sessionId,
    checkStateChanges: noopCheckStateChanges,
  });
  const sessionStatuses = useMemo(
    () => toDisplayStatuses(rawSessionStatuses),
    [rawSessionStatuses]
  );
  useStatusEventStream();

  // Keep desktop collapse/expand and mobile drawer open state in sync with
  // viewport crossings BEFORE children commit (adjust state during render).
  // Doing this in a post-commit effect would mount phone SwipeSidebar once with
  // desktop's sidebarOpen=true, whose focus trap steals focus from the terminal
  // and ends open IME composition via xterm's textarea blur handler.
  const nextSidebarMode = isMobile ? "mobile" : "desktop";
  if (isHydrated && sidebarViewportMode !== nextSidebarMode) {
    setSidebarViewportMode(nextSidebarMode);
    setSidebarOpen(
      nextSidebarMode === "mobile" ? false : readStoredDesktopSidebarOpen()
    );
  }

  useEffect(() => {
    if (!isHydrated || isMobile) return;
    try {
      window.localStorage.setItem(
        SIDEBAR_COLLAPSED_STORAGE_KEY,
        String(!sidebarOpen)
      );
    } catch {
      // Ignore storage failures in private or restricted contexts.
    }
  }, [sidebarOpen, isHydrated, isMobile]);

  const handleSelectSession = useCallback(
    (sessionId: string, paneId?: string) => {
      debugLog(`handleSelectSession called for: ${sessionId}`);
      const session = sessions.find((s) => s.id === sessionId);
      if (session) {
        attachToSession(session, paneId);
      }
    },
    [sessions, attachToSession]
  );

  const handleOpenSessionFromView = useCallback(
    (sessionId: string, paneId: string) => {
      const session = sessions.find((s) => s.id === sessionId);
      if (!session) {
        toast.error("Session not found — it may have been deleted.");
        return;
      }
      void attachToSessionRef.current(session, paneId, { fromView: true });
    },
    [sessions]
  );

  const selectRelativeSession = useCallback(
    (delta: number) => {
      const order = getSwitchableSessionOrder(sessions, projects);
      if (order.length === 0) return;
      const currentId = focusedActiveTab?.sessionId;
      const idx = currentId ? order.indexOf(currentId) : -1;
      const base = idx === -1 ? (delta > 0 ? -1 : 0) : idx;
      const next = (base + delta + order.length) % order.length;
      const targetId = order[next];
      if (targetId === currentId) return;
      handleSelectSession(targetId);
    },
    [sessions, projects, focusedActiveTab?.sessionId, handleSelectSession]
  );

  const jumpToNextAttention = useCallback(() => {
    const order = getSwitchableSessionOrder(sessions, projects);
    const targetId = nextAttentionSession(
      order,
      focusedActiveTab?.sessionId,
      sessionStatuses
    );
    if (!targetId) {
      toast("Nothing needs you", {
        description: "No session is waiting for input or errored.",
      });
      return;
    }
    handleSelectSession(targetId);
  }, [
    sessions,
    projects,
    focusedActiveTab?.sessionId,
    sessionStatuses,
    handleSelectSession,
  ]);

  const handleOpenQuickSwitcher = useCallback(
    () => setShowQuickSwitcher(true),
    []
  );
  const handleOpenMobileSidebar = useCallback(() => setSidebarOpen(true), []);

  useGlobalKeybindings(NAV_KEYBINDINGS, (action) => {
    if (action === "open-switcher") {
      setShowQuickSwitcher(true);
      if (isMobile) setSidebarOpen(false);
    } else if (action === "next-session") selectRelativeSession(1);
    else if (action === "prev-session") selectRelativeSession(-1);
    else if (action === "next-attention") jumpToNextAttention();
    else if (action === "toggle-sidebar") setSidebarOpen((v) => !v);
    else if (action === "split-pane" && canSplit)
      splitHorizontal(focusedPaneId);
    else if (action === "pane-toggle-git")
      paneCommandActions.send("toggle-git");
    else if (action === "pane-toggle-files")
      paneCommandActions.send("toggle-files");
    else if (action === "pane-toggle-shell")
      paneCommandActions.send("toggle-shell");
    else if (action === "pane-next-tab") paneCommandActions.send("next-tab");
    else if (action === "pane-prev-tab") paneCommandActions.send("prev-tab");
    else if (action === "jump-prev-block")
      paneCommandActions.send("jump-prev-block");
    else if (action === "jump-next-block")
      paneCommandActions.send("jump-next-block");
    else if (action === "show-help") setShowHelp(true);
  });

  // Retained launch deep links (?session=, ?action=new-session, ?action=tasks):
  // read once when the first session list is in, dispatch, then strip the query.
  const appActionHandledRef = useRef(false);
  useEffect(() => {
    if (!sessionsLoaded || appActionHandledRef.current) return;
    appActionHandledRef.current = true;
    const parsed = parseDeepLink(window.location.search);
    if (!parsed) return;
    if (parsed.action === "new-session") {
      setShowNewSessionDialog(true);
    } else if (parsed.action === "tasks") {
      setPendingTasksTarget({
        scheduleId: parsed.scheduleId ?? null,
        occurrenceId: parsed.occurrenceId ?? null,
      });
      addViewTab(focusedPaneId, "tasks");
    } else if (parsed.action === "open-session") {
      const session = sessions.find((s) => s.id === parsed.sessionId);
      if (!session) {
        toast.error("Session not found");
      } else {
        const target = viewOpenTarget(
          getPaneData(focusedPaneId),
          session.id,
          false
        );
        if (target.kind === "show") switchTab(focusedPaneId, target.tab.id);
        else void openSessionInNewTab(session);
      }
    }
    window.history.replaceState(null, "", window.location.pathname);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionsLoaded]);

  const handleNewSessionInProject = useCallback((projectId: string) => {
    setNewSessionProjectId(projectId || null);
    setShowNewSessionDialog(true);
  }, []);

  const handleSessionCreated = useCallback(
    async (sessionId: string) => {
      setShowNewSessionDialog(false);
      await fetchSessions();

      const res = await fetch(`/api/sessions/${sessionId}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.session) return;

      setTimeout(() => attachToSessionRef.current(data.session), 100);
    },
    [fetchSessions]
  );

  const handleOpenTerminal = useCallback(
    async (projectId: string) => {
      const project = projects.find((p) => p.id === projectId);
      if (!project) return;

      const res = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: `${project.name} Terminal`,
          workingDirectory: project.directory || "~",
          agentType: "shell",
          projectId,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.session) return;

      await fetchSessions();

      setTimeout(() => {
        attachToSessionRef.current(data.session);
      }, 100);
    },
    [projects, fetchSessions]
  );

  const renderPane = useCallback(
    (paneId: string) => (
      <Pane
        key={paneId}
        paneId={paneId}
        sessions={sessions}
        projects={projects}
        onRegisterTerminal={registerTerminalRef}
        sessionStatuses={sessionStatuses}
        onNewSessionInProject={handleNewSessionInProject}
        onOpenTerminal={handleOpenTerminal}
        onMenuClick={handleOpenMobileSidebar}
        onQuickSwitchClick={handleOpenQuickSwitcher}
        onSelectSession={(id) => handleSelectSession(id, paneId)}
        onOpenSessionInNewTab={(id) => handleOpenSessionFromView(id, paneId)}
      />
    ),
    [
      sessions,
      projects,
      sessionStatuses,
      registerTerminalRef,
      handleOpenMobileSidebar,
      handleOpenQuickSwitcher,
      handleSelectSession,
      handleOpenSessionFromView,
      handleNewSessionInProject,
      handleOpenTerminal,
    ]
  );

  const handleOpenView = useCallback(
    (view: ViewKind) => {
      addViewTab(focusedPaneId, view);
    },
    [addViewTab, focusedPaneId]
  );
  const handleOpenTasks = useCallback(
    () => handleOpenView("tasks"),
    [handleOpenView]
  );
  const handleOpenProjects = useCallback(
    () => handleOpenView("projects"),
    [handleOpenView]
  );
  const handleOpenSessions = useCallback(
    () => handleOpenView("terminal"),
    [handleOpenView]
  );
  const handleOpenSearchView = useCallback(
    () => handleOpenView("search"),
    [handleOpenView]
  );
  const handleOpenFilesView = useCallback(
    () => handleOpenView("files"),
    [handleOpenView]
  );
  const handleOpenGitView = useCallback(
    () => handleOpenView("git"),
    [handleOpenView]
  );
  const handleShowShortcuts = useCallback(() => setShowHelp(true), []);
  const handleShowGuide = useCallback(() => setShowGuide(true), []);

  const activeSession = sessions.find(
    (s) => s.id === focusedActiveTab?.sessionId
  );

  const viewProps = {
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
    onOpenTasks: handleOpenTasks,
    onOpenProjects: handleOpenProjects,
    onOpenSessions: handleOpenSessions,
    onOpenSearch: handleOpenSearchView,
    onOpenFiles: handleOpenFilesView,
    onOpenGit: handleOpenGitView,
    onOpenView: handleOpenView,
    onShowShortcuts: handleShowShortcuts,
    onShowGuide: handleShowGuide,
    attachToSession,
    openSessionInNewTab,
    handleNewSessionInProject,
    handleOpenTerminal,
    handleSessionCreated,
    renderPane,
  };

  return (
    <>
      {/* Gate on isHydrated so phones never flash desktop chrome. After that a
          single AppShell + PaneLayout stays mounted across 768px crossings so
          the same Pane/Terminal/xterm/WebSocket subtree survives resizing. */}
      {!isHydrated ? (
        <div className="bg-background flex h-screen w-screen items-center justify-center">
          <div className="border-muted-foreground/30 border-t-foreground h-6 w-6 animate-spin rounded-full border-2" />
        </div>
      ) : (
        <AppShell {...viewProps} />
      )}
      <ShortcutsHelp
        bindings={NAV_KEYBINDINGS}
        open={showHelp}
        onOpenChange={setShowHelp}
      />
      <StoaGuide open={showGuide} onOpenChange={setShowGuide} />
    </>
  );
}

export default function Home() {
  return (
    <PaneProvider>
      <HomeContent />
    </PaneProvider>
  );
}
