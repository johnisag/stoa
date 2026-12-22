"use client";

import { useState, useEffect, useCallback, useMemo, useRef } from "react";
import { Eye } from "lucide-react";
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

// Expose to window for debugging
if (typeof window !== "undefined") {
  (window as unknown as { stoaLogs: () => void }).stoaLogs = () => {
    console.log("=== Stoa Debug Logs ===");
    debugLogs.forEach((log) => console.log(log));
    console.log("=== End Logs ===");
  };
}
import { PaneProvider, usePanes } from "@/contexts/PaneContext";
import { Pane } from "@/components/Pane";
import { useNotifications } from "@/hooks/useNotifications";
import { useViewport } from "@/hooks/useViewport";
import { useViewportHeight } from "@/hooks/useViewportHeight";
import { useOfflineQueueDrain } from "@/hooks/useOfflineQueue";
import { useSessions } from "@/hooks/useSessions";
import { useProjects } from "@/hooks/useProjects";
import { useDevServersManager } from "@/hooks/useDevServersManager";
import { useSessionStatuses } from "@/hooks/useSessionStatuses";
import { useStatusEventStream } from "@/data/statuses";
import type { Session } from "@/lib/db";
import type { TerminalHandle } from "@/components/Terminal";
import { getProvider, shellQuoteArg } from "@/lib/providers";
import { sessionKey } from "@/lib/providers/registry";
import {
  buildAgentArgsForSession,
  sessionLaunchEnv,
} from "@/lib/session-launch";
import { DesktopView } from "@/components/views/DesktopView";
import { MobileView } from "@/components/views/MobileView";
import { getPendingPrompt, clearPendingPrompt } from "@/stores/initialPrompt";
import { paneCommandActions } from "@/stores/paneCommands";
import { getSwitchableSessionOrder } from "@/lib/session-navigation";
import {
  attachTarget,
  finishAttach,
  type AttachTarget,
  startAttach,
  viewOpenTarget,
} from "@/lib/panes";
import { nextAttentionSession } from "@/lib/session-attention";
import { toDisplayStatuses } from "@/lib/session-display-status";
import { parseDeepLink } from "@/lib/session-deep-link";
import { setPendingTasksTarget } from "@/lib/tasks-intake";
import { getActiveBackend, launchTmuxSession } from "@/lib/client/backend";
import { useGlobalKeybindings } from "@/hooks/useGlobalKeybindings";
import { ShortcutsHelp } from "@/components/ShortcutsHelp";
import { StoaGuide } from "@/components/StoaGuide";
import { NotesDialog } from "@/components/Notes/NotesDialog";
import { CommandsDialog } from "@/components/Commands/CommandsDialog";
import { SharingDialog } from "@/components/Sharing/SharingDialog";
import { SessionDiffModal } from "@/components/SessionDiffModal";
import type { Keybinding } from "@/lib/keybindings";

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
    // mod+shift+letter (not alt+letter) to dodge the macOS Alt-glyph
    // normalization the pane toggles below also avoid. Jumps to the next
    // session that needs you (waiting / error), wrapping.
    chord: "mod+shift+a",
    action: "next-attention",
    description: "Jump to next session needing attention",
  },
  {
    // No allowInInput: these are app-chrome actions, and on the tmux backend
    // `mod` is Ctrl — so ⌘/Ctrl+B would otherwise collide with the tmux prefix
    // (and ⌘/Ctrl+\ with SIGQUIT) while typing. The .xterm guard suppresses them
    // when the terminal is focused; they still fire from the rest of the UI.
    chord: "mod+b",
    action: "toggle-sidebar",
    description: "Toggle the sidebar",
  },
  {
    chord: "mod+\\",
    action: "split-pane",
    description: "Split the focused pane",
  },
  // Focused-pane view/drawer toggles + tab nav. Like mod+b above, these are not
  // allowInInput, so the .xterm guard lets the keystrokes reach a focused
  // terminal; they fire from the rest of the UI. mod+shift+letter / +arrow are
  // chosen to dodge browser-reserved chords (⌘T reopen-tab, ⌘1..9 browser tabs)
  // and shifted-punctuation normalization. Routed to the focused pane via
  // paneCommandStore (a global handler can't reach a pane's local state).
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
  // #53 Jump between command blocks (prompt-boundary navigation) in the focused
  // pane's terminal. UNLIKE the pane toggles above these ARE allowInInput: the
  // user drives them WHILE focused in the terminal (that's the whole point), so
  // the .xterm guard must NOT suppress them. mod+shift+arrow up/down are free
  // (left/right are the tab-nav chords, NOT allowInInput). On Windows/Linux xterm
  // WOULD emit a modified-arrow escape for Ctrl+Shift+ArrowUp/Down, so the
  // Terminal's custom key handler (websocket-connection.ts) swallows JUST those
  // two before xterm sees it — the escape never reaches the pty, and this
  // bubble-phase keybinding still fires.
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
  // Top-level fleet views (Settings & tools and Ctrl/Cmd+K). Same convention as
  // the pane toggles above: mod+shift+letter (not alt+letter) to dodge the macOS
  // Alt-glyph normalization, and no allowInInput so the .xterm guard lets the
  // keystrokes reach a focused terminal while they still fire from the rest of
  // the UI. Letters are vetted against browser-reserved chords — the obvious
  // mnemonics ⌘⇧D (bookmark all tabs), ⌘⇧W (close window), ⌘⇧V (paste plain),
  // ⌘⇧B (bookmarks bar) and ⌘⇧I (devtools) are all taken — and ⌘⇧F is the app's
  // OWN terminal-search chord (useTerminalSearch) — so we use the nearest free
  // letter for each view. (⌘⇧U also triggers IBus Unicode entry on some Linux
  // desktops; it's the last free letter for Insight and degrades gracefully —
  // don't "fix" it to a reserved one without re-vetting.)
  {
    chord: "mod+shift+x",
    action: "open-dispatch",
    description: "Open Dispatch",
  },
  {
    chord: "mod+shift+z",
    action: "open-workflows",
    description: "Open Workflows",
  },
  {
    chord: "mod+shift+y",
    action: "open-verdict-inbox",
    description: "Open the Verdict Inbox",
  },
  {
    chord: "mod+shift+l",
    action: "open-fleet-board",
    description: "Open Runs",
  },
  {
    chord: "mod+shift+u",
    action: "open-insight",
    description: "Open Insight",
  },
  {
    // mod+shift+m — mnemonic "Monitor" (the live wall). NOT mod+shift+w: on
    // Windows/Linux Ctrl+Shift+W closes the browser tab and is not reliably
    // cancelable via preventDefault. Vetted free of the bindings above.
    chord: "mod+shift+m",
    action: "open-live-wall",
    description: "Open the Live Wall",
  },
  {
    // mod+shift+c — mnemonic "Chat". mod+shift+a is taken (next-attention).
    // Vetted: not browser-reserved and not claimed by any other binding above.
    chord: "mod+shift+c",
    action: "open-ask-stoa",
    description: "Open My Stoa",
  },
];

function HomeContent() {
  // UI State
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [showNewSessionDialog, setShowNewSessionDialog] = useState(false);
  const [newSessionProjectId, setNewSessionProjectId] = useState<string | null>(
    null
  );
  // #17: a shared-text prompt (from the /share redirect) seeded into the New
  // Session dialog the next time it opens; cleared when the dialog closes so a
  // later manual "New Session" starts blank.
  const [newSessionPromptSeed, setNewSessionPromptSeed] = useState<
    string | null
  >(null);
  useEffect(() => {
    // Fires on open/close transitions only; the closure's seed value is from
    // the same render, so clearing on close is always acting on fresh state.
    if (!showNewSessionDialog) {
      setNewSessionPromptSeed(null);
      // The project a "New session" menu item asked for is for that open only.
      setNewSessionProjectId(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showNewSessionDialog]);
  const [showNotificationSettings, setShowNotificationSettings] =
    useState(false);
  const [showQuickSwitcher, setShowQuickSwitcher] = useState(false);

  const [showHelp, setShowHelp] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  const [showCommands, setShowCommands] = useState(false);
  const [showSharing, setShowSharing] = useState(false);
  // #46/#49 the caller's auth scope. The server enforces every boundary; this only
  // lets the UI tell a read-only spectator WHY a control would refuse (a banner).
  const [scope, setScope] = useState<"admin" | "observer">("admin");
  useEffect(() => {
    let alive = true;
    fetch("/api/whoami")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (alive && d?.scope === "observer") setScope("observer");
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);
  // Session whose diff to show via the "See changes" jump (fired when a turn
  // completes). null = the diff modal is closed.
  const [seeChangesSessionId, setSeeChangesSessionId] = useState<string | null>(
    null
  );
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
    addWorkflowsTab,
    addViewTab,
    splitHorizontal,
    canSplit,
    reconcileSessions,
  } = usePanes();
  const focusedActiveTab = getActiveTab(focusedPaneId);
  const { isMobile, isHydrated } = useViewport();

  // Data hooks
  const { sessions, fetchSessions, loaded: sessionsLoaded } = useSessions();
  const { projects, fetchProjects } = useProjects();
  const {
    startDevServerProjectId,
    setStartDevServerProjectId,
    startDevServer,
    createDevServer,
  } = useDevServersManager();

  // Once the session list has loaded, detach any pane tab whose session no
  // longer exists (e.g. all sessions deleted) so it can't linger as a live
  // orphan pane. Guarded on `sessionsLoaded` so we never wipe restored tabs
  // before the first fetch resolves.
  useEffect(() => {
    if (!sessionsLoaded) return;
    reconcileSessions(new Set(sessions.map((s) => s.id)));
  }, [sessionsLoaded, sessions, reconcileSessions]);

  // Set CSS variable for viewport height (handles mobile keyboard)
  useViewportHeight();

  // Replay any actions queued while offline (e.g. a prompt sent in a dead spot)
  // when connectivity returns — #12, mounted once here at the app root.
  useOfflineQueueDrain();

  // Terminal ref management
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
        env: Record<string, string>;
      };
    }> => {
      const provider = getProvider(session.agent_type || "claude");
      const sessionName =
        session.tmux_name ||
        sessionKey({ kind: "agent", provider: provider.id, id: session.id });
      // Raw cwd for the pty backend (the registry expands a leading "~").
      const ptyCwd = session.working_directory || "~";
      const env = sessionLaunchEnv(session);

      // Shell sessions just open a terminal - no agent command
      if (provider.id === "shell") {
        return {
          sessionName,
          spawn: { binary: "", args: [], cwd: ptyCwd, env },
        };
      }

      // Orchestration is configured explicitly at session creation (or repaired
      // through /api/sessions/[id]/mcp-config) using each provider's native MCP
      // convention. Generated project files are locally git-excluded.

      // Check for pending initial prompt
      const initialPrompt = getPendingPrompt(session.id);
      if (initialPrompt) {
        clearPendingPrompt(session.id);
      }

      // SINGLE chokepoint (lib/session-launch): native argv uses the same model
      // clamp, conductor args, and native-fork resolution as the server tmux path.
      const { binary, args } = buildAgentArgsForSession(session, {
        initialPrompt: initialPrompt || undefined,
        allSessions: sessions,
      });

      return {
        sessionName,
        initialPrompt: initialPrompt || undefined,
        spawn: { binary, args, cwd: ptyCwd, env },
      };
    },
    [sessions]
  );

  // Attach a session to a terminal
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
          env: Record<string, string>;
        };
      },
      backend: "pty" | "tmux"
    ) => {
      const { sessionName, initialPrompt, spawn } = sessionInfo;
      try {
        if (backend === "pty") {
          // Native: subscribe to (or spawn) the registry session directly.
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
      // Keyboard focus moves into this terminal, so pane focus follows: a
      // late open into another pane (Best-of-N's Pick winner) must not
      // leave keys in one pane and shortcuts aimed at the other.
      focusPane(paneId);
      terminal.focus();
    },
    [attachSession, focusPane]
  );

  // Terminals with an attach or a new-tab open running, each with the pick
  // parked behind it (startAttach/finishAttach). The parked pick re-runs
  // into the same tab, through the LATEST attachToSession.
  const attachingRef = useRef(new Map<string, { session: Session } | null>());

  // Open a session in a NEW tab of a pane (default: the focused one). A tab's
  // terminal registers only once its socket connects, so wait for exactly THIS
  // tab's terminal — never "any new terminal": after a reload that can be a
  // restored tab running another agent. A pick of the new tab meanwhile (a
  // double-click) parks behind the open.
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

  // Show a session in a pane: by default the focused one, which also takes a
  // pane closed meanwhile (a late Best-of-N "Pick winner"). attachTarget
  // decides which tab; for a session opened from a view, viewOpenTarget does.
  // A pick parked behind an attach (`tabId`) goes into the tab it waited
  // for, without re-deciding from state React may not have re-rendered yet.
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
      if (tabId && !parkedTab) return; // its tab closed meanwhile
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
          // A terminal registers when its socket connects; until then there
          // is nothing safe to attach through. Stay put; the user can retry.
          toast("Terminal still connecting", {
            id: "terminal-connecting",
            description: `Try ${session.name} again in a moment.`,
          });
          return;
        }
        if (tab.id !== pane.activeTabId) switchTab(paneId, tab.id);
        const backend = await getActiveBackend();
        // Native (pty) just re-subscribes the socket: the server detaches the
        // previous session and repaints the new one. tmux needs the dance:
        // detach (Ctrl-B d), then Ctrl-C to clear the line. Detach even when
        // the tab looks unattached: a pick parked behind an attach runs
        // before React has recorded that attach, and a legacy tab can be in
        // tmux without knowing. In a plain shell Ctrl-B d is harmless (the
        // Ctrl-C clears it).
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
  // Callers that attach after an await (Best-of-N's "Pick winner", a newly
  // created session or terminal) use the LATEST attachToSession — one reading
  // the current tabs, not those captured before the await.
  const attachToSessionRef = useRef(attachToSession);
  attachToSessionRef.current = attachToSession;

  // Notification click handler
  const handleNotificationClick = useCallback(
    (sessionId: string) => {
      const session = sessions.find((s) => s.id === sessionId);
      if (session) {
        attachToSession(session);
      }
    },
    [sessions, attachToSession]
  );

  // Notifications
  const {
    settings: notificationSettings,
    checkStateChanges,
    updateSettings,
    requestPermission,
    permissionGranted,
  } = useNotifications({
    onSessionClick: handleNotificationClick,
    onSeeChanges: setSeeChangesSessionId,
  });

  // Session statuses. The poll and the notifications (checkStateChanges, inside
  // the hook) keep the raw statuses. The shell gets display statuses: a finished
  // turn reads idle, and only a prompt on screen reads waiting.
  const { sessionStatuses: rawSessionStatuses } = useSessionStatuses({
    sessions,
    activeSessionId: focusedActiveTab?.sessionId,
    checkStateChanges,
  });
  const sessionStatuses = useMemo(
    () => toDisplayStatuses(rawSessionStatuses),
    [rawSessionStatuses]
  );
  // Live status push (/ws/events) merges transitions into the same cache the
  // poll above fills — instant board updates; the poll stays as the backstop.
  useStatusEventStream();

  // Set initial sidebar state based on viewport (only after hydration)
  useEffect(() => {
    if (isHydrated && !isMobile) setSidebarOpen(true);
  }, [isMobile, isHydrated]);

  // Global keyboard shortcuts are wired below (after handleSelectSession is
  // defined), via useGlobalKeybindings + NAV_KEYBINDINGS.

  // Session selection handler
  const handleSelectSession = useCallback(
    (sessionId: string, paneId?: string) => {
      debugLog(`handleSelectSession called for: ${sessionId}`);
      const session = sessions.find((s) => s.id === sessionId);
      if (session) {
        debugLog(`Found session: ${session.name}, calling attachToSession`);
        attachToSession(session, paneId);
      } else {
        debugLog(
          `Session not found in sessions array (length: ${sessions.length})`
        );
      }
    },
    [sessions, attachToSession]
  );

  // Open a session from a view (Workflows, Live Wall, Fleet Board, …) in the
  // view's own pane, beside the view (viewOpenTarget). Through the LATEST
  // attachToSession: some views open a session long after the click
  // (Best-of-N's "Pick winner" waits for the server first).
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

  // Cycle to the next/previous individually-navigable session (wraps around),
  // over the shared sidebar order (getSwitchableSessionOrder) so Alt+arrows,
  // the phone More menu's Previous/Next, and the pane swipe all agree. Workers
  // are excluded — they aren't standalone rows. No-op if it would land on the
  // already-focused session: a re-attach is destructive on tmux (sends Ctrl-C,
  // restarts attach).
  const selectRelativeSession = useCallback(
    (delta: number) => {
      const order = getSwitchableSessionOrder(sessions, projects);
      if (order.length === 0) return;
      const currentId = focusedActiveTab?.sessionId;
      const idx = currentId ? order.indexOf(currentId) : -1;
      // From no/unknown selection, "next" starts at the first and "prev" at the last.
      const base = idx === -1 ? (delta > 0 ? -1 : 0) : idx;
      const next = (base + delta + order.length) % order.length;
      const targetId = order[next];
      if (targetId === currentId) return;
      handleSelectSession(targetId);
    },
    [sessions, projects, focusedActiveTab?.sessionId, handleSelectSession]
  );

  // Jump to the next session that needs you (waiting / error), wrapping — over
  // the same sidebar order as Alt+arrows. No-op with a toast when nothing does.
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

  // Global keyboard shortcuts: ⌘/Ctrl-K switcher, Alt+↓/↑ next/prev session.
  useGlobalKeybindings(NAV_KEYBINDINGS, (action) => {
    if (action === "open-switcher") setShowQuickSwitcher(true);
    else if (action === "next-session") selectRelativeSession(1);
    else if (action === "prev-session") selectRelativeSession(-1);
    else if (action === "next-attention") jumpToNextAttention();
    else if (action === "toggle-sidebar") setSidebarOpen((v) => !v);
    // canSplit is false on mobile (single pane): no hidden split from the chord.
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
    else if (action === "open-dispatch") addViewTab(focusedPaneId, "dispatch");
    else if (action === "open-workflows") addWorkflowsTab(focusedPaneId);
    else if (action === "open-verdict-inbox")
      addViewTab(focusedPaneId, "verdict-inbox");
    else if (action === "open-fleet-board")
      addViewTab(focusedPaneId, "fleet-board");
    else if (action === "open-fleet-management")
      addViewTab(focusedPaneId, "fleet-management");
    else if (action === "open-insight") addViewTab(focusedPaneId, "analytics");
    else if (action === "open-live-wall")
      addViewTab(focusedPaneId, "live-wall");
    else if (action === "open-ask-stoa") addViewTab(focusedPaneId, "ask");
  });

  // #17: app-shortcut / share-target / session deep links. Read `?action=…` or
  // `?session=…` ONCE on launch (mount-only, no deps; the ref also guards
  // StrictMode's dev double-invoke), dispatch to the same handlers the keybindings
  // use, then strip the query from the URL so a reload (or the PWA restoring the
  // location) can't re-fire the action.
  const appActionHandledRef = useRef(false);
  useEffect(() => {
    if (appActionHandledRef.current) return;
    appActionHandledRef.current = true;
    const parsed = parseDeepLink(window.location.search);
    if (!parsed) return;
    if (parsed.action === "new-session") {
      if (parsed.prompt) setNewSessionPromptSeed(parsed.prompt);
      setShowNewSessionDialog(true);
    } else if (parsed.action === "board") {
      addViewTab(focusedPaneId, "fleet-board");
    } else if (parsed.action === "ask") {
      addViewTab(focusedPaneId, "ask");
    } else if (parsed.action === "tasks") {
      // The ids ride to the Tasks view through the one-shot intake (the view,
      // from its own packet, takes and clears them).
      setPendingTasksTarget({
        scheduleId: parsed.scheduleId ?? null,
        occurrenceId: parsed.occurrenceId ?? null,
      });
      addViewTab(focusedPaneId, "tasks");
    } else if (parsed.action === "live-wall") {
      addViewTab(focusedPaneId, "live-wall");
    } else if (parsed.action === "open-session") {
      const session = sessions.find((s) => s.id === parsed.sessionId);
      if (session) {
        handleSelectSession(parsed.sessionId);
      } else {
        toast.error("Session not found");
      }
    }
    window.history.replaceState(null, "", window.location.pathname);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // New session in project handler
  const handleNewSessionInProject = useCallback((projectId: string) => {
    setNewSessionProjectId(projectId);
    setShowNewSessionDialog(true);
  }, []);

  // Session created handler (shared between desktop/mobile)
  const handleSessionCreated = useCallback(
    async (sessionId: string) => {
      // Closing also forgets the requested project (the effect above).
      setShowNewSessionDialog(false);
      await fetchSessions();

      const res = await fetch(`/api/sessions/${sessionId}`);
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.session) return;

      // Via the ref: read the tabs as of now, not before the awaits.
      setTimeout(() => attachToSessionRef.current(data.session), 100);
    },
    [fetchSessions]
  );

  // Project created handler (shared between desktop/mobile)
  const handleCreateProject = useCallback(
    async (
      name: string,
      workingDirectory: string,
      agentType?: string
    ): Promise<string | null> => {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name, workingDirectory, agentType }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        console.error("Failed to create project:", data.error || res.status);
        return null;
      }
      if (data.project) {
        await fetchProjects();
        return data.project.id;
      }
      return null;
    },
    [fetchProjects]
  );

  // Open terminal in project handler (shell session, not AI agent)
  const handleOpenTerminal = useCallback(
    async (projectId: string) => {
      const project = projects.find((p) => p.id === projectId);
      if (!project) return;

      // Create a shell session with the project's working directory
      const res = await fetch("/api/sessions", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: `${project.name} Terminal`,
          workingDirectory: project.working_directory || "~",
          agentType: "shell",
          projectId,
        }),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data.session) return;

      await fetchSessions();

      // Via the ref: read the tabs as of now, not before the awaits.
      setTimeout(() => {
        attachToSessionRef.current(data.session);
      }, 100);
    },
    [projects, fetchSessions]
  );

  // Pane renderer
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
        onStartDevServer={startDevServer}
        onMenuClick={isMobile ? () => setSidebarOpen(true) : undefined}
        onDispatchClick={() => addViewTab(paneId, "dispatch")}
        onWorkflowsClick={() => addWorkflowsTab(paneId)}
        onVerdictInboxClick={() => addViewTab(paneId, "verdict-inbox")}
        onFleetBoardClick={() => addViewTab(paneId, "fleet-board")}
        onAskStoaClick={() => addViewTab(paneId, "ask")}
        onTasksClick={() => addViewTab(paneId, "tasks")}
        onProjectsClick={() => addViewTab(paneId, "projects")}
        onFleetManagementClick={() => addViewTab(paneId, "fleet-management")}
        onLiveWallClick={() => addViewTab(paneId, "live-wall")}
        onAgentMonitorClick={() => addViewTab(paneId, "agent-monitor")}
        onInsightClick={() => addViewTab(paneId, "analytics")}
        onActivityClick={() => addViewTab(paneId, "activity")}
        onQuickSwitchClick={() => setShowQuickSwitcher(true)}
        onSelectSession={(id) => handleSelectSession(id, paneId)}
        onOpenSessionInNewTab={(id) => handleOpenSessionFromView(id, paneId)}
      />
    ),
    [
      sessions,
      projects,
      sessionStatuses,
      registerTerminalRef,
      isMobile,
      handleSelectSession,
      handleOpenSessionFromView,
      handleNewSessionInProject,
      handleOpenTerminal,
      startDevServer,
      addViewTab,
      addWorkflowsTab,
    ]
  );

  // Active session and dev server project
  const activeSession = sessions.find(
    (s) => s.id === focusedActiveTab?.sessionId
  );
  // The session whose "See changes" diff is showing (null when closed).
  const seeChangesSession = seeChangesSessionId
    ? sessions.find((s) => s.id === seeChangesSessionId)
    : undefined;
  const startDevServerProject = startDevServerProjectId
    ? (projects.find((p) => p.id === startDevServerProjectId) ?? null)
    : null;

  // View props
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
    newSessionPromptSeed,
    showNotificationSettings,
    setShowNotificationSettings,
    showQuickSwitcher,
    setShowQuickSwitcher,
    onOpenDispatch: () => addViewTab(focusedPaneId, "dispatch"),
    onOpenAnalytics: () => addViewTab(focusedPaneId, "analytics"),
    onOpenWorkflows: () => addWorkflowsTab(focusedPaneId),
    onOpenVerdictInbox: () => addViewTab(focusedPaneId, "verdict-inbox"),
    onOpenFleetBoard: () => addViewTab(focusedPaneId, "fleet-board"),
    onOpenFleetManagement: () => addViewTab(focusedPaneId, "fleet-management"),
    onOpenLiveWall: () => addViewTab(focusedPaneId, "live-wall"),
    onOpenAgentMonitor: () => addViewTab(focusedPaneId, "agent-monitor"),
    onOpenActivity: () => addViewTab(focusedPaneId, "activity"),
    onOpenAsk: () => addViewTab(focusedPaneId, "ask"),
    onOpenTasks: () => addViewTab(focusedPaneId, "tasks"),
    onOpenProjects: () => addViewTab(focusedPaneId, "projects"),
    onShowShortcuts: () => setShowHelp(true),
    onShowGuide: () => setShowGuide(true),
    onShowNotes: () => setShowNotes(true),
    onShowCommands: () => setShowCommands(true),
    onShowSharing: () => setShowSharing(true),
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
    handleStartDevServer: startDevServer,
    handleCreateDevServer: createDevServer,
    startDevServerProject,
    setStartDevServerProjectId,
    renderPane,
  };

  return (
    <>
      {/* Gate the view on isHydrated so phones never flash DesktopView for a
          frame before snapping to mobile. SSR and the first client render both
          show this neutral shell (so they match — no hydration mismatch); once
          hydrated, isMobile is already correct and the right view renders. */}
      {!isHydrated ? (
        <div className="bg-background flex h-screen w-screen items-center justify-center">
          <div className="border-muted-foreground/30 border-t-foreground h-6 w-6 animate-spin rounded-full border-2" />
        </div>
      ) : isMobile ? (
        <MobileView {...viewProps} />
      ) : (
        <DesktopView {...viewProps} />
      )}
      {/* Global keyboard-shortcuts cheatsheet (opened via the `?` shortcut). */}
      <ShortcutsHelp
        bindings={NAV_KEYBINDINGS}
        open={showHelp}
        onOpenChange={setShowHelp}
      />
      {/* Plain-English feature tour (opened from Settings & tools and Ctrl/Cmd+K). */}
      <StoaGuide open={showGuide} onOpenChange={setShowGuide} />
      <NotesDialog open={showNotes} onOpenChange={setShowNotes} />
      <CommandsDialog open={showCommands} onOpenChange={setShowCommands} />
      <SharingDialog open={showSharing} onOpenChange={setShowSharing} />
      {/* #46/#49 read-only spectator banner: an observer link can watch the Live
          Wall but every mutating action is refused server-side, so tell them why. */}
      {scope === "observer" && (
        <div className="pointer-events-none fixed inset-x-0 bottom-0 z-[60] flex items-center justify-center gap-2 bg-amber-500/90 px-3 py-1 text-center text-xs font-medium text-amber-950 shadow-sm">
          <Eye className="h-3.5 w-3.5" />
          Read-only spectator — you can watch this fleet, but controls are
          disabled.
        </div>
      )}
      {/* Dispatch + Verdict Inbox are now first-class pane TABs (see addViewTab),
          not dialogs — opened from the nav / cross-links via onOpenDispatch /
          onOpenVerdictInbox. */}
      {/* Fleet Board + Insight + My Stoa are now first-class pane TABs (see
          addViewTab), not dialogs — opened from the nav / cross-links. Every fleet
          view is a window now; no fleet dialogs remain. */}
      {/* "See changes" jump-to-diff: opened by the transient toast action when a
          session's turn completes (useNotifications -> onSeeChanges). */}
      {seeChangesSessionId && (
        <SessionDiffModal
          sessionId={seeChangesSessionId}
          name={seeChangesSession?.name ?? "Session"}
          onClose={() => setSeeChangesSessionId(null)}
        />
      )}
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
