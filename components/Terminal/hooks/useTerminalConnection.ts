"use client";

import { useEffect, useRef, useState, useCallback } from "react";
import type { Terminal as XTerm } from "@xterm/xterm";
import type { FitAddon } from "@xterm/addon-fit";
import type { SearchAddon } from "@xterm/addon-search";
import { WS_RECONNECT_BASE_DELAY } from "../constants";
import type {
  AttachPayload,
  AutoRetryState,
  TerminalScrollState,
  UseTerminalConnectionProps,
  UseTerminalConnectionReturn,
} from "./useTerminalConnection.types";
import {
  isTransientFailure,
  nextRetryDelay,
  shouldKeepRetrying,
} from "@/lib/auto-retry";
import {
  createTerminal,
  updateTerminalForMobile,
  updateTerminalTheme,
} from "./terminal-init";
import { setupTouchScroll } from "./touch-scroll";
import { createWebSocketConnection } from "./websocket-connection";
import type { WebSocketManager } from "./websocket-connection";
import { setupResizeHandlers } from "./resize-handlers";
import { toast } from "sonner";

export type { TerminalScrollState } from "./useTerminalConnection.types";

export function useTerminalConnection({
  terminalRef,
  onConnected,
  onDisconnected,
  onBeforeUnmount,
  initialScrollState,
  isMobile = false,
  theme = "dark",
  selectMode = false,
  onFileLink,
}: UseTerminalConnectionProps): UseTerminalConnectionReturn {
  const [connected, setConnected] = useState(false);
  const [isAtBottom, setIsAtBottom] = useState(true);
  const [connectionState, setConnectionState] = useState<
    "connecting" | "connected" | "disconnected" | "reconnecting"
  >("connecting");
  // Brief overlay while switching to a DIFFERENT session in this same terminal,
  // covering the gap between reset() and the incoming snapshot's first paint.
  const [isAttaching, setIsAttaching] = useState(false);
  const attachTimerRef = useRef<NodeJS.Timeout | null>(null);
  // True once the agent process exits ("exit" message), or an attach/spawn fails
  // ("error" frame — see attachError below). Drives the Relaunch overlay and (via
  // sessionEndedRef) suppresses auto-reconnect respawn.
  const [sessionEnded, setSessionEnded] = useState(false);
  // The reason an attach/spawn FAILED (server "error" frame), or null. Reuses the
  // session-ended bar but with this message in place of "Session ended", since the
  // session never started. Cleared on relaunch / session switch.
  const [attachError, setAttachError] = useState<string | null>(null);
  // Pending auto-retry when the agent exited on a TRANSIENT failure (rate-limit /
  // network hiccup): which attempt and when it fires. null = nothing scheduled.
  // Drives the "retrying in Ns · cancel" affordance; capped + backed off below.
  const [autoRetry, setAutoRetry] = useState<AutoRetryState | null>(null);
  // The countdown timer + the running attempt count for the current ended state,
  // in refs so the WS callbacks (which capture stale state) and the unmount
  // cleanup can read/clear them synchronously.
  const autoRetryTimerRef = useRef<NodeJS.Timeout | null>(null);
  const autoRetryAttemptRef = useRef<number>(0);

  const wsRef = useRef<WebSocket | null>(null);
  // Last attach request, re-sent on every (re)connect so the native pty session
  // is re-subscribed and its scrollback repainted after a dropped socket.
  const attachPayloadRef = useRef<AttachPayload | null>(null);
  const xtermRef = useRef<XTerm | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const searchAddonRef = useRef<SearchAddon | null>(null);
  const reconnectFnRef = useRef<(() => void) | null>(null);
  // Live WS manager (once created) so session switch / relaunch / manual
  // reconnect can synchronously invalidate deferred exit callbacks and any
  // pending coalesced scroll-guard rAF before resetting the screen.
  const wsManagerRef = useRef<WebSocketManager | null>(null);
  // Active mobile touch-scroll attachment (null on desktop). Kept separate from
  // the main mount effect so crossing the 768px breakpoint never rebuilds the
  // xterm instance or WebSocket.
  const touchScrollRef = useRef<{
    term: XTerm;
    cleanup: () => void;
  } | null>(null);
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;

  // Reconnection tracking
  const reconnectTimeoutRef = useRef<NodeJS.Timeout | null>(null);
  const reconnectDelayRef = useRef<number>(WS_RECONNECT_BASE_DELAY);
  const intentionalCloseRef = useRef<boolean>(false);
  // Mirrors `sessionEnded` for synchronous reads in WS callbacks (which capture
  // stale state). Set on agent exit; cleared on explicit relaunch / new attach.
  const sessionEndedRef = useRef<boolean>(false);
  // One-shot: skip the pre-attach reset() on the next re-attach so an explicit
  // relaunch keeps the prior scrollback ([Session ended] + history) instead of
  // wiping it; the respawned agent's output then appends below.
  const preserveOnReattachRef = useRef<boolean>(false);

  // Store callbacks and state in refs
  const callbacksRef = useRef({ onConnected, onDisconnected, onBeforeUnmount });
  callbacksRef.current = { onConnected, onDisconnected, onBeforeUnmount };
  const initialScrollStateRef = useRef(initialScrollState);
  const selectModeRef = useRef(selectMode);
  selectModeRef.current = selectMode;
  // #23: the link provider is registered once at terminal creation; route its
  // activations through a ref so they always reach the LATEST handler.
  const onFileLinkRef = useRef(onFileLink);
  onFileLinkRef.current = onFileLink;

  // Simple callbacks
  const scrollToBottom = useCallback(
    () => xtermRef.current?.scrollToBottom(),
    []
  );

  const copySelection = useCallback(() => {
    const selection = xtermRef.current?.getSelection();
    if (selection) {
      navigator.clipboard.writeText(selection);
      return true;
    }
    return false;
  }, []);

  // Whether the terminal currently holds a text selection. The xterm selection
  // is its own model (not a DOM Selection — the canvas/WebGL renderer paints it),
  // so callers can't use window.getSelection() to detect it. Used to avoid
  // stealing focus on the click that completes a drag-select (focus() clears it).
  const hasSelection = useCallback(
    () => xtermRef.current?.hasSelection() ?? false,
    []
  );

  const sendInput = useCallback((data: string) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "input", data }));
    }
  }, []);

  const sendCommand = useCallback((command: string) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "command", data: command }));
    }
  }, []);

  // Tear down the transient "attaching" overlay (on first output or timeout).
  const clearAttaching = useCallback(() => {
    if (attachTimerRef.current) {
      clearTimeout(attachTimerRef.current);
      attachTimerRef.current = null;
    }
    setIsAttaching(false);
  }, []);

  const attachSession = useCallback(
    (payload: AttachPayload) => {
      const prev = attachPayloadRef.current;
      attachPayloadRef.current = payload;
      // Switching to a DIFFERENT session in this same terminal: clear the screen
      // and scrollback so the incoming session's snapshot repaints cleanly rather
      // than layering on top of the previous session's output.
      if (prev?.key !== payload.key) {
        // Invalidate pending deferred exit callbacks + scroll-guard rAF from the
        // outgoing session BEFORE resetting, so an old session's queued exit
        // write callback can't mark this new shell ended (or arm retry) and a
        // stale scroll offset can't be applied to the new screen.
        wsManagerRef.current?.invalidatePending?.();
        const term = xtermRef.current;
        term?.reset();
        // Switching sessions clears any prior "ended" gate + auto-retry: the new
        // session starts with a fresh attempt budget, no inherited countdown.
        sessionEndedRef.current = false;
        setSessionEnded(false);
        setAttachError(null);
        if (autoRetryTimerRef.current) {
          clearTimeout(autoRetryTimerRef.current);
          autoRetryTimerRef.current = null;
        }
        autoRetryAttemptRef.current = 0;
        setAutoRetry(null);
        // Cover the freshly-cleared (black) screen with a brief overlay until the
        // incoming session's first output paints — no blank flash on switch.
        // Cleared by the WS onOutput callback below (the snapshot arrives as an
        // "output" message), or this 2s safety timeout if the session is silent.
        clearAttaching();
        if (term) {
          setIsAttaching(true);
          attachTimerRef.current = setTimeout(() => clearAttaching(), 2000);
        }
      }
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(
          JSON.stringify({
            type: "attach",
            key: payload.key,
            spawn: payload.spawn,
            cols: xtermRef.current?.cols,
            rows: xtermRef.current?.rows,
          })
        );
      }
    },
    [clearAttaching]
  );

  const focus = useCallback(() => xtermRef.current?.focus(), []);

  // Attach/detach mobile touch-scroll for the current isMobile value. Idempotent
  // when already attached to this term in mobile mode, so mount + breakpoint
  // effect never stack duplicate touch listeners or overwrite saved styles.
  const syncTouchScroll = useCallback((mobile: boolean) => {
    const term = xtermRef.current;
    const current = touchScrollRef.current;
    if (current && (!term || current.term !== term || !mobile)) {
      current.cleanup();
      touchScrollRef.current = null;
    }
    if (term && mobile && !touchScrollRef.current) {
      touchScrollRef.current = {
        term,
        cleanup: setupTouchScroll({ term, selectModeRef, isMobile: true }),
      };
    }
  }, []);

  // Paste via xterm so bracketed-paste mode is honored: a multi-line paste goes
  // in as ONE paste (wrapped in ESC[200~/201~ when the app supports it) instead
  // of each newline executing as a separate command.
  const paste = useCallback(
    (text: string) => xtermRef.current?.paste(text),
    []
  );

  const getScrollState = useCallback((): TerminalScrollState | null => {
    if (!xtermRef.current || !terminalRef.current) return null;
    const buffer = xtermRef.current.buffer.active;
    const viewport = terminalRef.current.querySelector(
      ".xterm-viewport"
    ) as HTMLElement;
    return {
      scrollTop: viewport?.scrollTop ?? 0,
      cursorY: buffer.cursorY,
      baseY: buffer.baseY,
    };
  }, [terminalRef]);

  const restoreScrollState = useCallback(
    (state: TerminalScrollState) => {
      const viewport = terminalRef.current?.querySelector(
        ".xterm-viewport"
      ) as HTMLElement;
      if (viewport) {
        requestAnimationFrame(() => {
          viewport.scrollTop = state.scrollTop;
        });
      }
    },
    [terminalRef]
  );

  const triggerResize = useCallback(() => {
    const fitAddon = fitAddonRef.current;
    const term = xtermRef.current;
    if (!fitAddon || !term) return;
    fitAddon.fit();
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(
        JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows })
      );
    }
  }, []);

  const reconnect = useCallback(() => {
    // When the agent has already exited (sessionEndedRef doubles as the WS
    // layer's endedRef, set synchronously on the "exit" frame BEFORE xterm's
    // async FIFO flushes the [Session ended] write callback), forceReconnect
    // refuses anyway. Invalidating first would drop the queued onExit callback
    // with no reconnect — leaving React sessionEnded=false ("Tap to reconnect")
    // and no Relaunch bar forever. Leave the pending exit callback intact so
    // draining the FIFO still flips sessionEnded (and arms any auto-retry).
    if (sessionEndedRef.current) return;
    wsManagerRef.current?.invalidatePending?.();
    reconnectFnRef.current?.();
  }, []);

  // Cancel a pending auto-retry — the user's override (and the structural stop
  // when the cap is reached or the session is torn down). Clears the timer + the
  // surfaced countdown but LEAVES the session ended, so the plain Relaunch button
  // takes over. Safe to call when nothing is armed (no-op).
  const cancelAutoRetry = useCallback(() => {
    if (autoRetryTimerRef.current) {
      clearTimeout(autoRetryTimerRef.current);
      autoRetryTimerRef.current = null;
    }
    setAutoRetry(null);
  }, []);

  // Explicit relaunch after the agent exited: clear the "ended" gate and
  // re-attach WITH spawn (reusing the stored payload) so the server respawns a
  // fresh agent. This is the ONLY path that respawns an exited session — auto-
  // reconnect stays suppressed while ended. `fromAutoRetry` is set only by the
  // backoff timer; a MANUAL relaunch (the default) is the user taking over, so it
  // resets the auto-retry attempt budget — a later transient exit gets the full
  // allowance again rather than inheriting a near-exhausted count.
  const doRelaunch = useCallback(
    (fromAutoRetry: boolean) => {
      // A relaunch supersedes any pending auto-retry (don't double-fire) and any
      // still-queued exit write callback from the prior run (which would flip
      // sessionEnded back on / arm another retry on the respawned agent).
      wsManagerRef.current?.invalidatePending?.();
      cancelAutoRetry();
      if (!fromAutoRetry) autoRetryAttemptRef.current = 0;
      sessionEndedRef.current = false;
      setSessionEnded(false);
      setAttachError(null);
      const payload = attachPayloadRef.current;
      const ws = wsRef.current;
      if (ws?.readyState === WebSocket.OPEN && payload) {
        // Keep the existing scrollback: tell onReset to skip the server's reset
        // frame once so the respawned agent's output appends below the prior
        // history + [Session ended] marker (the else branch sets this too for the
        // reconnect path). onReset consumes the flag, so a later legitimate reset
        // still clears the buffer.
        preserveOnReattachRef.current = true;
        ws.send(
          JSON.stringify({
            type: "attach",
            key: payload.key,
            spawn: payload.spawn,
          })
        );
      } else {
        // Socket dropped — reconnect; tell onConnected to keep scrollback when it
        // re-attaches (so relaunch preserves history on the reconnect path too).
        preserveOnReattachRef.current = true;
        reconnectFnRef.current?.();
      }
    },
    [cancelAutoRetry]
  );

  // Public, arg-less relaunch (button onClick passes a MouseEvent, which must NOT
  // be read as fromAutoRetry — so the manual path is always the counter-resetting
  // one).
  const relaunch = useCallback(() => doRelaunch(false), [doRelaunch]);

  // Latest auto-retry relaunch in a ref so the backoff timer (armed once on exit)
  // always fires the current closure, not the one captured when it was scheduled.
  const relaunchRef = useRef(doRelaunch);
  relaunchRef.current = doRelaunch;

  // Read the tail of the rendered screen straight off the xterm buffer (the same
  // source the select-mode overlay reads). We inspect only the bottom rows — a
  // transient-failure notice is the agent's LAST output; old scrollback would
  // false-positive (and the pure detector also slices to recent lines).
  const readScreenTail = useCallback((): string => {
    const term = xtermRef.current;
    if (!term) return "";
    try {
      const buffer = term.buffer.active;
      // End at the cursor row, not the viewport bottom: an agent that died before
      // filling the screen leaves blank rows below the cursor, which would dilute
      // the last-8-lines window the detectors scan (and hide the error text).
      const endRow = Math.min(
        buffer.baseY + buffer.cursorY + 1,
        buffer.baseY + term.rows
      );
      const startRow = Math.max(0, endRow - 30);
      const lines: string[] = [];
      for (let i = startRow; i < endRow; i++) {
        const line = buffer.getLine(i);
        if (line) lines.push(line.translateToString(true));
      }
      return lines.join("\n");
    } catch {
      // A disposed/partially-initialized xterm — fail closed (no auto-retry).
      return "";
    }
  }, []);

  // Arm the NEXT auto-retry if the session ended on a TRANSIENT failure and we're
  // still under the cap. Conservative: fires only when isTransientRateLimit reads
  // a rate-limit / network signal off the final screen (a real failure falls
  // through to the manual Relaunch), waits an EXPONENTIAL backoff, and STOPS once
  // the attempt count exceeds the cap. The timer relaunches; if that relaunch
  // also ends transiently, onExit arms the next one (with a longer delay) until
  // the cap — never a tight loop, always user-cancelable.
  const armAutoRetry = useCallback(
    (exitCode?: number) => {
      // A CLEAN exit (the user typed /exit or the agent finished) is never auto-
      // retried, even if transient-looking text sits in the scrollback — fail closed
      // so we don't respawn a session the user was done with.
      if (exitCode === 0) return;
      const attempt = autoRetryAttemptRef.current + 1;
      if (!shouldKeepRetrying(attempt)) return; // cap reached → leave it for the user
      if (!isTransientFailure(readScreenTail())) return; // non-transient → don't retry
      // Structural no-double-arm: clear any timer already pending for this ended
      // state so Cancel can always stop the one armed timer (and we never fire twice).
      if (autoRetryTimerRef.current) clearTimeout(autoRetryTimerRef.current);
      autoRetryAttemptRef.current = attempt;
      const delay = nextRetryDelay(attempt);
      setAutoRetry({ attempt, retryAtMs: Date.now() + delay });
      autoRetryTimerRef.current = setTimeout(() => {
        autoRetryTimerRef.current = null;
        setAutoRetry(null);
        relaunchRef.current(true);
      }, delay);
    },
    [readScreenTail]
  );

  // Main setup effect
  useEffect(() => {
    if (!terminalRef.current) return;

    let cancelled = false;
    // Reset intentional close flag (may be true from previous cleanup)
    intentionalCloseRef.current = false;
    let cleanupResizeHandlers: (() => void) | null = null;
    let cleanupWebSocket: (() => void) | null = null;
    let cleanupTerminal: (() => void) | null = null;

    let rafId = 0;
    let sizeWaitFrames = 0;
    // Replaces the old fixed 150ms delay: create the terminal as soon as its
    // container is laid out (driven by rAF), not after a magic constant. Wait a
    // few frames for a non-zero size so fit() gets real cols/rows, then proceed
    // regardless (the ResizeObserver refit corrects any later size change).
    const init = () => {
      if (cancelled || !terminalRef.current) return;
      const el = terminalRef.current;
      if (el.offsetWidth === 0 && el.offsetHeight === 0 && sizeWaitFrames < 5) {
        sizeWaitFrames++;
        rafId = requestAnimationFrame(init);
        return;
      }

      // Initialize terminal
      const { term, fitAddon, searchAddon, cleanup } = createTerminal(
        terminalRef.current,
        isMobile,
        theme,
        onFileLink
          ? (path, line, matchedText) =>
              onFileLinkRef.current?.(path, line, matchedText)
          : undefined
      );
      xtermRef.current = term;
      fitAddonRef.current = fitAddon;
      searchAddonRef.current = searchAddon;
      cleanupTerminal = cleanup;

      // Scroll tracking — drive the jump-to-bottom button. xterm's buffer math is
      // synchronous + accurate at callback time and matches mobile's touch-scroll
      // (which sets the viewport overflow:hidden, so a DOM scrollHeight read is
      // unreliable there). The button only failed on macOS because scrolling
      // itself was dead (the scrollbar CSS); fixing that restores this path.
      term.onScroll(() => {
        const buffer = term.buffer.active;
        setIsAtBottom(buffer.viewportY >= buffer.baseY);
      });

      // Setup touch scroll (reads latest isMobile in case it flipped before rAF)
      syncTouchScroll(isMobileRef.current);

      // Setup WebSocket
      const wsManager = createWebSocketConnection(
        term,
        {
          onConnected: () => {
            // An exited session must not auto-re-attach (which would respawn).
            // Auto-reconnect is already suppressed at the WS layer; this guards
            // any in-flight connect. Relaunch clears `ended` before reconnecting.
            if (sessionEndedRef.current) return;
            callbacksRef.current.onConnected?.();
            // Re-attach to the native pty session after (re)connect so the
            // server re-subscribes this socket and repaints scrollback.
            const payload = attachPayloadRef.current;
            if (payload && wsRef.current?.readyState === WebSocket.OPEN) {
              // The clear is now driven by the server's "reset" frame, sent
              // atomically right before the snapshot replay (see onReset below) —
              // so it can't race with stale output the way a client-side reset
              // here did (which left duplicated scrollback on reconnect).
              wsRef.current.send(
                JSON.stringify({
                  type: "attach",
                  key: payload.key,
                  spawn: payload.spawn,
                  cols: term.cols,
                  rows: term.rows,
                })
              );
            }
            // Restore scroll state after connection
            if (initialScrollStateRef.current && terminalRef.current) {
              setTimeout(() => {
                const viewport = terminalRef.current?.querySelector(
                  ".xterm-viewport"
                ) as HTMLElement;
                if (viewport)
                  viewport.scrollTop = initialScrollStateRef.current!.scrollTop;
              }, 200);
            }
          },
          onDisconnected: () => callbacksRef.current.onDisconnected?.(),
          onConnectionStateChange: setConnectionState,
          onSetConnected: setConnected,
          // First output after a session switch (the snapshot) clears the
          // transient "attaching" overlay; only does work while one is pending.
          onOutput: () => {
            if (attachTimerRef.current) {
              clearTimeout(attachTimerRef.current);
              attachTimerRef.current = null;
              setIsAttaching(false);
            }
          },
          // Server is about to replay the snapshot — clear so it REPLACES the
          // buffer (no layered/duplicated scrollback). Skip once on an explicit
          // relaunch so prior on-screen history is preserved.
          onReset: () => {
            // Always consume the flag (so a relaunch that produced no snapshot
            // can't leave it set and skip a LATER legitimate reset); only the
            // immediate post-relaunch reset is skipped, to preserve history.
            const preserve = preserveOnReattachRef.current;
            preserveOnReattachRef.current = false;
            if (!preserve) xtermRef.current?.reset();
          },
          // Agent process exited: mark ended so auto-reconnect stops respawning
          // and the Terminal shows a Relaunch affordance. If the final screen
          // shows a TRANSIENT failure (rate-limit / network), arm a capped,
          // backed-off auto-retry instead of leaving it dead until noticed.
          onExit: (code?: number) => {
            if (cancelled) return;
            sessionEndedRef.current = true;
            setSessionEnded(true);
            armAutoRetry(code);
          },
          // Attach/spawn failed (server "error" frame). Tear down the transient
          // "Switching…" overlay so it can't hang, mark the session ended (shows
          // Relaunch + suppresses the silent reconnect-respawn), and surface the
          // reason. No auto-retry: an attach failure is a setup error, not a
          // mid-session blip — the user relaunches when they've addressed it. Any
          // countdown left armed by a prior transient exit is cancelled, so it
          // can't mask the error in the bar nor auto-relaunch a failed attach.
          onError: (message?: string) => {
            if (cancelled) return;
            clearAttaching();
            cancelAutoRetry();
            sessionEndedRef.current = true;
            setSessionEnded(true);
            const reason = message || "Failed to start the session";
            setAttachError(reason);
            toast.error(reason);
          },
        },
        wsRef,
        reconnectTimeoutRef,
        reconnectDelayRef,
        intentionalCloseRef,
        sessionEndedRef
      );
      cleanupWebSocket = wsManager.cleanup;
      wsManagerRef.current = wsManager;
      reconnectFnRef.current = wsManager.reconnect;

      // Setup resize handlers
      cleanupResizeHandlers = setupResizeHandlers({
        term,
        fitAddon,
        containerRef: terminalRef,
        isMobile,
        sendResize: wsManager.sendResize,
      });
    };
    const terminalElement = terminalRef.current;
    rafId = requestAnimationFrame(init);

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      intentionalCloseRef.current = true;

      // Save scroll state before unmount
      const term = xtermRef.current;
      if (term && callbacksRef.current.onBeforeUnmount && terminalElement) {
        const buffer = term.buffer.active;
        const viewport = terminalElement.querySelector(
          ".xterm-viewport"
        ) as HTMLElement;
        callbacksRef.current.onBeforeUnmount({
          scrollTop: viewport?.scrollTop ?? 0,
          cursorY: buffer.cursorY,
          baseY: buffer.baseY,
        });
      }

      // Cleanup in reverse order
      cleanupResizeHandlers?.();
      cleanupWebSocket?.();
      wsManagerRef.current = null;
      touchScrollRef.current?.cleanup();
      touchScrollRef.current = null;
      cleanupTerminal?.();

      // Dispose the transient attach-overlay timer.
      if (attachTimerRef.current) {
        clearTimeout(attachTimerRef.current);
        attachTimerRef.current = null;
      }

      // Dispose any pending auto-retry timer (so it can't fire after unmount).
      if (autoRetryTimerRef.current) {
        clearTimeout(autoRetryTimerRef.current);
        autoRetryTimerRef.current = null;
      }

      // Reset refs
      reconnectDelayRef.current = WS_RECONNECT_BASE_DELAY;

      if (wsRef.current) wsRef.current = null;
      if (xtermRef.current) {
        try {
          xtermRef.current.dispose();
        } catch {
          /* ignore */
        }
        xtermRef.current = null;
      }
      fitAddonRef.current = null;
      searchAddonRef.current = null;
    };
    // Build the terminal + WebSocket ONCE per mount. `isMobile` and `theme` are
    // deliberately excluded: re-running this effect tears down the socket and
    // disposes the xterm, which forces a pty re-attach — and if the backend
    // session isn't alive, a re-spawn that reprints the agent's startup banner
    // at the new width (the "stacked banners on resize / theme switch" bug).
    // Crossing the 768px breakpoint flips `isMobile` constantly while dragging,
    // so this would fire repeatedly. Live updates for both are handled without a
    // rebuild by the dedicated effects below (updateTerminalForMobile /
    // updateTerminalTheme). `terminalRef` is a stable ref object.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terminalRef]);

  // Handle isMobile changes dynamically
  useEffect(() => {
    syncTouchScroll(isMobile);

    const term = xtermRef.current;
    const fitAddon = fitAddonRef.current;
    if (!term || !fitAddon) return;

    updateTerminalForMobile(term, fitAddon, isMobile, (cols, rows) => {
      if (wsRef.current?.readyState === WebSocket.OPEN) {
        wsRef.current.send(JSON.stringify({ type: "resize", cols, rows }));
      }
    });
  }, [isMobile, syncTouchScroll]);

  // Handle theme changes dynamically
  useEffect(() => {
    if (xtermRef.current) {
      updateTerminalTheme(xtermRef.current, theme);
    }
  }, [theme]);

  return {
    connected,
    connectionState,
    isAttaching,
    isAtBottom,
    xtermRef,
    searchAddonRef,
    scrollToBottom,
    copySelection,
    hasSelection,
    sendInput,
    sendCommand,
    attachSession,
    focus,
    paste,
    getScrollState,
    restoreScrollState,
    triggerResize,
    reconnect,
    sessionEnded,
    attachError,
    relaunch,
    autoRetry,
    cancelAutoRetry,
  };
}
