"use client";

import type { Terminal as XTerm } from "@xterm/xterm";
import { WS_RECONNECT_BASE_DELAY, WS_RECONNECT_MAX_DELAY } from "../constants";

export interface WebSocketCallbacks {
  onConnected?: () => void;
  onDisconnected?: () => void;
  onConnectionStateChange: (
    state: "connecting" | "connected" | "disconnected" | "reconnecting"
  ) => void;
  onSetConnected: (connected: boolean) => void;
  /** Fired after each "output" message is written (incl. the attach snapshot). */
  onOutput?: () => void;
  /** Fired when the agent process exits (server "exit" message). */
  onExit?: (code?: number) => void;
  /** Fired on a server "error" frame (attach/spawn failed). The message is the
   *  server's reason; in the native pty path the socket stays OPEN after it, so
   *  the hook must surface it (and stop any "Switching…" overlay hanging). */
  onError?: (message?: string) => void;
  /** Server "reset" frame — clear the screen+scrollback right before the
   *  snapshot replay that follows (prevents duplicated scrollback on reconnect). */
  onReset?: () => void;
}

export interface WebSocketManager {
  ws: WebSocket;
  sendInput: (data: string) => void;
  sendCommand: (command: string) => void;
  sendResize: (cols: number, rows: number) => void;
  reconnect: () => void;
  /** Invalidate deferred callbacks (e.g. exit write completion) and cancel any
   *  pending coalesced scroll-guard rAF — called on session switch / relaunch. */
  invalidatePending?: () => void;
  cleanup: () => void;
}

export function createWebSocketConnection(
  term: XTerm,
  callbacks: WebSocketCallbacks,
  wsRef: React.MutableRefObject<WebSocket | null>,
  reconnectTimeoutRef: React.MutableRefObject<NodeJS.Timeout | null>,
  reconnectDelayRef: React.MutableRefObject<number>,
  intentionalCloseRef: React.MutableRefObject<boolean>,
  // When the agent has exited, suppress auto-reconnect so a dropped/refocused
  // socket never silently respawns a fresh agent. Cleared on explicit relaunch.
  endedRef: React.MutableRefObject<boolean>
): WebSocketManager {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(`${protocol}//${window.location.host}/ws/terminal`);
  wsRef.current = ws;

  const sendResize = (cols: number, rows: number) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "resize", cols, rows }));
    }
  };

  const sendInput = (data: string) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "input", data }));
    }
  };

  const sendCommand = (command: string) => {
    if (wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify({ type: "command", data: command }));
    }
  };

  // Monotonic lifecycle generation: bumped on socket reconnect/open, server
  // reset, session-switch invalidation and cleanup so deferred callbacks (the
  // async term.write completion for "exit") can never fire into a newer session
  // or socket. `disposed` additionally hard-stops callbacks after cleanup.
  let generation = 0;
  let disposed = false;

  // Coalesce the scroll-position guard into ONE pending rAF per animation frame:
  // a busy Claude Code burst can deliver hundreds of WS frames between frames,
  // and queueing a rAF (and potential smooth-scroll + full refresh) per message
  // stalls mobile main threads. Keep the scroll position from BEFORE the burst.
  let scrollGuardRaf = 0;
  let scrollGuardGen = 0;
  let scrollBeforeBurst = 0;
  let scrollWasAtTop = false;
  let scrollWasAtBottom = false;

  const cancelScrollGuard = () => {
    scrollGuardGen++;
    const pending = scrollGuardRaf;
    scrollGuardRaf = 0;
    if (pending) {
      cancelAnimationFrame(pending);
    }
    scrollBeforeBurst = 0;
    scrollWasAtTop = false;
    scrollWasAtBottom = false;
  };

  const invalidatePending = () => {
    generation++;
    cancelScrollGuard();
  };

  // Force reconnect - kills any existing connection and creates fresh one
  // Note: savedHandlers is populated after handlers are defined below.
  // resetBackoff=true for intentional manual/visibility retries; timer-driven
  // retries pass false so exponential backoff actually backs off.
  const forceReconnect = (resetBackoff = true) => {
    if (intentionalCloseRef.current || endedRef.current) return;

    // Clear any pending reconnect
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }

    // Invalidate deferred exit callbacks + pending scroll-guard rAF from the
    // socket being torn down.
    invalidatePending();

    // Force close existing socket regardless of state (handles hung sockets)
    const oldWs = wsRef.current;
    if (oldWs) {
      // Remove handlers to prevent callbacks
      oldWs.onopen = null;
      oldWs.onmessage = null;
      oldWs.onclose = null;
      oldWs.onerror = null;
      try {
        oldWs.close();
      } catch {
        /* ignore */
      }
      wsRef.current = null;
    }

    callbacks.onConnectionStateChange("reconnecting");
    if (resetBackoff) {
      reconnectDelayRef.current = WS_RECONNECT_BASE_DELAY;
    }

    // Create fresh connection with saved handlers
    const newWs = new WebSocket(
      `${protocol}//${window.location.host}/ws/terminal`
    );
    wsRef.current = newWs;
    newWs.onopen = savedHandlers.onopen;
    newWs.onmessage = savedHandlers.onmessage;
    newWs.onclose = savedHandlers.onclose;
    newWs.onerror = savedHandlers.onerror;
  };

  // A failed term.write on stream output drops a span of PTY bytes. Staying
  // attached would interleave later live deltas onto a VT stream with a hole in
  // it. NEVER write raw JSON into the grid — close/reconnect (with cleanup of the
  // old socket handlers, pending rAF and timers) so a fresh reset+snapshot
  // restores a known-good screen.
  const recoverFromWriteFailure = (
    err: unknown,
    context = "stream output; reconnecting to resync"
  ) => {
    console.error(`[terminal] term.write failed on ${context}`, err);
    if (intentionalCloseRef.current || endedRef.current) {
      // Close-only recovery — NO new socket or session is being started.
      if (intentionalCloseRef.current) {
        invalidatePending();
        const currentWs = wsRef.current;
        if (currentWs) {
          currentWs.onopen = null;
          currentWs.onmessage = null;
          currentWs.onclose = null;
          currentWs.onerror = null;
          try {
            currentWs.close();
          } catch {
            /* ignore */
          }
        }
        return;
      }
      // Unintentional close-only recovery when the session merely ended
      // (endedRef): cancel the scroll-guard rAF but do NOT bump `generation` —
      // bumping it would drop a still-queued exit banner callback's onExit while
      // auto-reconnect is suppressed. External invalidation (switch/relaunch/
      // reset) and `disposed` still gate that deferred callback normally.
      //
      // Because we detach `onclose` before closing, `ws.onclose` will never run:
      // mirror its ended branch synchronously (onSetConnected(false) +
      // onDisconnected + onConnectionStateChange("disconnected")) and clear wsRef
      // ONLY if it still points at the socket we just closed. Otherwise hook
      // state stays connected/"connected" on a dead socket and a subsequent
      // switch to a new session shows a blank grid with neither Relaunch nor
      // Tap-to-reconnect.
      cancelScrollGuard();
      const currentWs = wsRef.current;
      if (currentWs) {
        currentWs.onopen = null;
        currentWs.onmessage = null;
        currentWs.onclose = null;
        currentWs.onerror = null;
        try {
          currentWs.close();
        } catch {
          /* ignore */
        }
        if (wsRef.current === currentWs) wsRef.current = null;
      }
      callbacks.onSetConnected(false);
      callbacks.onDisconnected?.();
      callbacks.onConnectionStateChange("disconnected");
      return;
    }
    invalidatePending();
    forceReconnect(false);
  };

  // Soft reconnect - only if not already connected. Timer-driven retry must NOT
  // reset reconnectDelayRef back to base or every retry fires after 1s forever.
  const attemptReconnect = () => {
    if (intentionalCloseRef.current || endedRef.current) return;
    if (wsRef.current?.readyState === WebSocket.OPEN) return;
    forceReconnect(false);
  };

  ws.onopen = () => {
    if (disposed) return;
    // New live socket generation: drop any callbacks queued against prior sockets.
    invalidatePending();
    callbacks.onSetConnected(true);
    callbacks.onConnectionStateChange("connected");
    reconnectDelayRef.current = WS_RECONNECT_BASE_DELAY;
    // Send our viewport size BEFORE onConnected (which immediately re-attaches)
    // so the server binds the session to this client's real cols/rows.
    sendResize(term.cols, term.rows);
    callbacks.onConnected?.();
    term.focus();
  };

  // Fight against Claude Code's forced top-scrolling bug
  // See: https://github.com/anthropics/claude-code/issues/826
  ws.onmessage = (event) => {
    if (disposed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(event.data);
    } catch {
      // Non-JSON raw passthrough only — never reached by handler errors.
      if (typeof event.data === "string") {
        try {
          term.write(event.data);
        } catch (err) {
          recoverFromWriteFailure(err);
        }
      }
      return;
    }
    try {
      if (msg.type === "reset") {
        // Server is about to replay the snapshot — cancel any pre-reset scroll
        // guard rAF and invalidate pre-reset deferred exit callbacks, then clear
        // the screen first so the snapshot replaces it.
        invalidatePending();
        callbacks.onReset?.();
      } else if (msg.type === "output") {
        if (!scrollGuardRaf) {
          const buffer = term.buffer.active;
          scrollBeforeBurst = buffer.viewportY;
          scrollWasAtTop = scrollBeforeBurst <= 0;
          scrollWasAtBottom = scrollBeforeBurst >= buffer.baseY;
        }
        try {
          term.write(msg.data as string);
        } catch (err) {
          recoverFromWriteFailure(err);
          return;
        }
        // Signal the first real output arrived (clears any "attaching" overlay).
        callbacks.onOutput?.();

        // If a burst jumps us to the top unexpectedly (Claude Code #826), restore
        // position once per frame after writes flush — not once per WS message.
        if (!scrollGuardRaf) {
          const gen = scrollGuardGen;
          scrollGuardRaf = requestAnimationFrame(() => {
            // Stale rAF (cancelled via a no-op mock, or superseded by a newer
            // burst/reset/switch) must never touch the current screen.
            if (gen !== scrollGuardGen || disposed) return;
            scrollGuardRaf = 0;
            const scrollYAfter = term.buffer.active.viewportY;
            const isNowAtTop = scrollYAfter <= 0;
            if (
              isNowAtTop &&
              !scrollWasAtTop &&
              !scrollWasAtBottom &&
              scrollBeforeBurst > 5
            ) {
              term.scrollToLine(scrollBeforeBurst);
            }
          });
        }
      } else if (msg.type === "exit") {
        // Mark ended SYNCHRONOUSLY so an immediate close/visibility reconnect
        // can't slip in before xterm's async FIFO write queue drains and respawn
        // the dead agent. The visible marker + onExit still fire from the write
        // callback so final output flushes before the auto-retry classifier reads
        // the screen — gated on this socket/session generation.
        endedRef.current = true;
        if (reconnectTimeoutRef.current) {
          clearTimeout(reconnectTimeoutRef.current);
          reconnectTimeoutRef.current = null;
        }
        const code = msg.code as number | undefined;
        // `fired` + generation guard together prevent double onExit even if a
        // pathological writer both enqueues the callback AND throws (or flushes
        // callbacks after a write-failure recovery). `exitGen` is re-anchored
        // after our own recovery's internal invalidatePending so the fallback
        // survives that bump, while any LATER external invalidation (session
        // switch, relaunch, reset, reconnect, cleanup) still suppresses it.
        let fired = false;
        let exitGen = generation;
        const fireExit = () => {
          if (fired || disposed || exitGen !== generation) return;
          fired = true;
          callbacks.onExit?.(code);
        };
        try {
          term.write("\r\n\x1b[33m[Session ended]\x1b[0m\r\n", fireExit);
        } catch (err) {
          // Synchronous banner write failure (e.g. WriteBuffer watermark from
          // queued output): without this fallback the throw is swallowed by the
          // outer catch after endedRef was set, onExit never runs, and the UI
          // is stranded with no Relaunch. endedRef is already true, so
          // recoverFromWriteFailure closes the broken socket WITHOUT
          // reconnecting/respawning. Never write raw JSON into the grid.
          recoverFromWriteFailure(
            err,
            "exit banner; closing without reconnect"
          );
          exitGen = generation;
          fireExit();
        }
      } else if (msg.type === "error") {
        // Attach/spawn failed. Print the reason inline (mirrors MiniTerminal),
        // then let the hook mark the session ended so the Relaunch affordance
        // shows and auto-reconnect won't silently respawn. Critically, in the
        // native pty path the server does NOT close the socket after this frame,
        // so without handling it the screen just hangs (a session-switch leaves
        // the "Switching…" overlay stuck forever).
        //
        // Set endedRef synchronously BEFORE writing the banner: if term.write
        // throws on a backed-up xterm buffer, a dropped socket (or the write
        // failure recovery itself) must never auto-reconnect-respawn the failed
        // session, and recovery takes its close-without-reconnect branch.
        endedRef.current = true;
        try {
          term.write(
            `\r\n\x1b[31m[${msg.message || "Failed to start the session"}]\x1b[0m\r\n`
          );
        } catch (err) {
          recoverFromWriteFailure(
            err,
            "error banner; closing without reconnect"
          );
        }
        // Surface the error to the hook exactly once whether or not the inline
        // banner write succeeded (clears attaching overlay + auto-retry, sets
        // sessionEnded + attachError -> Relaunch bar). Synchronous, so there is
        // no deferred generation race; raw event.data is never written.
        callbacks.onError?.(msg.message as string | undefined);
      }
    } catch (err) {
      // NEVER write raw `event.data` (JSON) into the grid on a handler error —
      // dumping raw protocol frames corrupts the VT state and cursor position.
      console.error("[terminal] error handling socket message:", err);
    }
  };

  ws.onclose = () => {
    if (disposed) return;
    callbacks.onSetConnected(false);
    callbacks.onDisconnected?.();

    if (intentionalCloseRef.current || endedRef.current) {
      callbacks.onConnectionStateChange("disconnected");
      return;
    }

    callbacks.onConnectionStateChange("disconnected");

    const currentDelay = reconnectDelayRef.current;
    reconnectDelayRef.current = Math.min(
      currentDelay * 2,
      WS_RECONNECT_MAX_DELAY
    );
    reconnectTimeoutRef.current = setTimeout(attemptReconnect, currentDelay);
  };

  ws.onerror = () => {
    // Errors are handled by onclose
  };

  // Save handlers now that they're defined (for reconnection)
  const savedHandlers = {
    onopen: ws.onopen,
    onmessage: ws.onmessage,
    onclose: ws.onclose,
    onerror: ws.onerror,
  };

  // Handle terminal input
  term.onData((data) => {
    sendInput(data);
  });

  // Handle Shift+Enter for multi-line input
  term.attachCustomKeyEventHandler((event) => {
    // Plain Ctrl+V (Windows/Linux paste chord; Cmd+V on macOS is metaKey and
    // already native): let xterm skip emitting "\x16" (SYN quoted-insert) and
    // leave defaultPrevented false so the browser's native `paste` event fires.
    // xterm's own handlePasteEvent then delivers it ONCE through bracketed
    // paste. We deliberately do NOT also bridge navigator.clipboard here —
    // native xterm paste is the single delivery path.
    if (
      event.type === "keydown" &&
      event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !event.shiftKey &&
      (event.key === "v" || event.key === "V" || event.keyCode === 86)
    ) {
      return false;
    }
    if (event.type === "keydown" && event.key === "Enter" && event.shiftKey) {
      // Never overtake an active IME composition (isComposing, or keyCode 229
      // used by Android/IME keyboards): let xterm's CompositionHelper finalize
      // and commit the composed text first instead of cancelling it.
      if (event.isComposing || event.keyCode === 229) {
        return true;
      }
      // xterm returns early without preventDefault when custom handler returns
      // false. Without preventDefault the browser still inserts a newline into
      // the helper textarea, firing beforeinput insertLineBreak — which mobile's
      // Enter normalizer would turn into a SECOND send ("\r", accidental submit).
      event.preventDefault();
      sendInput("\n");
      return false;
    }
    // Mod+Shift+ArrowUp/Down are the block-jump chords — the ONLY mod+shift+Arrow
    // chords marked allowInInput, so their bubble-phase window keybinding fires
    // while the terminal is focused. On Windows/Linux `mod` is Ctrl and xterm
    // WOULD emit a modified-arrow escape (ESC[1;6A/B) to the pty (only Cmd is
    // bailed out), so swallow them here (return false → xterm ignores the key;
    // the jump still runs via the window keybinding). Left/Right are the pane-tab
    // chords — NOT allowInInput (they intentionally reach a focused terminal), so
    // they are left alone: swallowing them would make Left/Right a dead key here
    // AND rob a pty TUI of ESC[1;6C/D.
    if (
      event.type === "keydown" &&
      event.shiftKey &&
      (event.ctrlKey || event.metaKey) &&
      (event.key === "ArrowUp" || event.key === "ArrowDown")
    ) {
      return false;
    }
    return true;
  });

  // Track when page was last hidden (for detecting long sleeps)
  let hiddenAt: number | null = null;

  // Handle visibility change for reconnection
  const handleVisibilityChange = () => {
    if (intentionalCloseRef.current) return;

    if (document.visibilityState === "hidden") {
      hiddenAt = Date.now();
      return;
    }

    // Page became visible
    if (document.visibilityState !== "visible") return;

    const wasHiddenFor = hiddenAt ? Date.now() - hiddenAt : 0;
    hiddenAt = null;

    // If hidden for more than 5 seconds, force reconnect (iOS Safari kills sockets)
    // This handles the "hung socket" problem where readyState says OPEN but it's dead
    if (wasHiddenFor > 5000) {
      forceReconnect();
      return;
    }

    // Otherwise only reconnect if actually disconnected
    const currentWs = wsRef.current;
    const isDisconnected =
      !currentWs ||
      currentWs.readyState === WebSocket.CLOSED ||
      currentWs.readyState === WebSocket.CLOSING;
    const isStaleConnection = currentWs?.readyState === WebSocket.CONNECTING;

    if (isDisconnected || isStaleConnection) {
      forceReconnect();
    }
  };
  document.addEventListener("visibilitychange", handleVisibilityChange);

  const cleanup = () => {
    disposed = true;
    invalidatePending();
    document.removeEventListener("visibilitychange", handleVisibilityChange);
    if (reconnectTimeoutRef.current) {
      clearTimeout(reconnectTimeoutRef.current);
      reconnectTimeoutRef.current = null;
    }
    const currentWs = wsRef.current;
    if (
      currentWs &&
      (currentWs.readyState === WebSocket.OPEN ||
        currentWs.readyState === WebSocket.CONNECTING)
    ) {
      currentWs.close(1000, "Component unmounting");
    }
  };

  return {
    ws,
    sendInput,
    sendCommand,
    sendResize,
    reconnect: () => forceReconnect(true),
    invalidatePending,
    cleanup,
  };
}
