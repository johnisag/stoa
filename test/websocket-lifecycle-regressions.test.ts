// @vitest-environment jsdom
/**
 * Focused regressions for browser WebSocket lifecycle defects:
 *
 *  1. "exit" must set endedRef synchronously (before xterm's async FIFO write
 *     completion callback runs) so close / timer / visibility / manual reconnect
 *     cannot respawn the dead agent. The deferred onExit callback must be
 *     invalidated on socket/session generation change (reconnect, reset,
 *     invalidatePending for session switch / relaunch, and cleanup).
 *  2. Timer-driven reconnect retries must use real exponential backoff
 *     [1000, 2000, 4000, 8000, ...] up to WS_RECONNECT_MAX_DELAY, not reset the
 *     delay to 1s on every attempt. Successful open and intentional manual retry
 *     reset the backoff.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createWebSocketConnection } from "@/components/Terminal/hooks/websocket-connection";
import type { WebSocketCallbacks } from "@/components/Terminal/hooks/websocket-connection";
import {
  WS_RECONNECT_BASE_DELAY,
  WS_RECONNECT_MAX_DELAY,
} from "@/components/Terminal/constants";

class FakeWebSocket {
  static OPEN = 1;
  static CLOSED = 3;
  static CLOSING = 2;
  static CONNECTING = 0;
  static instances: FakeWebSocket[] = [];
  readyState = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];
  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(d: string) {
    this.sent.push(d);
  }
  close() {
    this.readyState = FakeWebSocket.CLOSED;
  }
}

function fakeTerm() {
  // Keep write completion callbacks pending so we control FIFO drain timing.
  const writeCallbacks: Array<() => void> = [];
  const term = {
    cols: 80,
    rows: 24,
    write: vi.fn((_s: string, cb?: () => void) => {
      if (cb) writeCallbacks.push(cb);
    }),
    flushWrites: () => {
      const pending = writeCallbacks.splice(0);
      for (const cb of pending) cb();
    },
    focus: vi.fn(),
    onData: vi.fn(),
    attachCustomKeyEventHandler: vi.fn(),
    scrollToLine: vi.fn(),
    buffer: { active: { viewportY: 0, baseY: 0 } },
  };
  return term;
}

function makeRefs() {
  return {
    wsRef: { current: null as unknown },
    reconnectTimeoutRef: { current: null as unknown },
    reconnectDelayRef: { current: WS_RECONNECT_BASE_DELAY as number },
    intentionalCloseRef: { current: false },
    endedRef: { current: false },
  };
}

type Refs = ReturnType<typeof makeRefs>;

function connect(
  term: ReturnType<typeof fakeTerm>,
  refs: Refs,
  onExit = vi.fn(),
  extraCallbacks: Partial<WebSocketCallbacks> = {}
) {
  const states: string[] = [];
  const mgr = createWebSocketConnection(
    term as never,
    {
      onConnectionStateChange: (s) => states.push(s),
      onSetConnected: () => {},
      onExit,
      ...extraCallbacks,
    },
    refs.wsRef as never,
    refs.reconnectTimeoutRef as never,
    refs.reconnectDelayRef as never,
    refs.intentionalCloseRef as never,
    refs.endedRef as never
  );
  return { mgr, onExit, states };
}

describe("websocket lifecycle regressions (exit generation + exponential backoff)", () => {
  let OrigWS: unknown;
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    OrigWS = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
  });
  afterEach(() => {
    (globalThis as { WebSocket?: unknown }).WebSocket = OrigWS;
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("exit sets endedRef synchronously so close/timer/visibility/manual reconnect cannot respawn before write callback drains", () => {
    const refs = makeRefs();
    const term = fakeTerm();
    const onExit = vi.fn();
    const { mgr } = connect(term, refs, onExit);
    const ws1 = FakeWebSocket.instances[0];
    ws1.readyState = FakeWebSocket.OPEN;
    ws1.onopen?.();

    ws1.onmessage?.({ data: JSON.stringify({ type: "exit", code: 0 }) });
    // endedRef is true IMMEDIATELY — onExit (and [Session ended] flush) still queued.
    expect(refs.endedRef.current).toBe(true);
    expect(onExit).not.toHaveBeenCalled();

    // Socket drops before xterm write callback fires: no reconnect timer/socket.
    ws1.readyState = FakeWebSocket.CLOSED;
    ws1.onclose?.();
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances.length).toBe(1);

    // Even a manual reconnect call or >5s background sleep wake cannot respawn.
    mgr.reconnect();
    expect(FakeWebSocket.instances.length).toBe(1);

    // Once the FIFO write drains, onExit fires once with its exit code.
    term.flushWrites();
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith(0);
  });

  it("invalidates deferred exit callbacks on generation changes (invalidatePending, new socket open, cleanup)", () => {
    // A) Session switch / relaunch path via manager invalidation.
    const refsA = makeRefs();
    const termA = fakeTerm();
    const onExitA = vi.fn();
    const { mgr: mgrA } = connect(termA, refsA, onExitA);
    const wsA = FakeWebSocket.instances[0];
    wsA.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) });
    // Hook clears endedRef on relaunch / session switch; old write callback flushes.
    mgrA.invalidatePending?.();
    refsA.endedRef.current = false;
    termA.flushWrites();
    expect(onExitA).not.toHaveBeenCalled();
    mgrA.cleanup();

    // B) Reconnect opens a new socket generation -> prior socket's deferred exit drops.
    const refsB = makeRefs();
    const termB = fakeTerm();
    const onExitB = vi.fn();
    const { mgr: mgrB } = connect(termB, refsB, onExitB);
    const wsB1 = FakeWebSocket.instances[0];
    wsB1.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) });
    // Simulate an in-flight connect/open on a fresh socket (ended gate cleared).
    refsB.endedRef.current = false;
    mgrB.reconnect();
    const wsB2 = FakeWebSocket.instances[1];
    wsB2.readyState = FakeWebSocket.OPEN;
    wsB2.onopen?.();
    termB.flushWrites();
    expect(onExitB).not.toHaveBeenCalled();
    mgrB.cleanup();

    // C) Cleanup invalidates deferred exit and never fires after unmount.
    const refsC = makeRefs();
    const termC = fakeTerm();
    const onExitC = vi.fn();
    const { mgr: mgrC } = connect(termC, refsC, onExitC);
    FakeWebSocket.instances[0].onmessage?.({
      data: JSON.stringify({ type: "exit", code: 1 }),
    });
    mgrC.cleanup();
    termC.flushWrites();
    expect(onExitC).not.toHaveBeenCalled();
  });

  it("server reset invalidates deferred exit callbacks from the prior attach", () => {
    const refs = makeRefs();
    const term = fakeTerm();
    const onExit = vi.fn();
    const { mgr } = connect(term, refs, onExit);
    const ws = FakeWebSocket.instances[0];
    ws.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) });
    ws.onmessage?.({ data: JSON.stringify({ type: "reset" }) });
    term.flushWrites();
    expect(onExit).not.toHaveBeenCalled();
    mgr.cleanup();
  });

  it("timer-driven retries back off [1000,2000,4000,8000] (and cap), and successful open resets delay", () => {
    const refs = makeRefs();
    const term = fakeTerm();
    const { mgr } = connect(term, refs);
    const expectedBaseDelays = [1, 2, 4, 8].map(
      (m) => m * WS_RECONNECT_BASE_DELAY
    );
    expect(expectedBaseDelays).toEqual([1000, 2000, 4000, 8000]);

    const observedDelays: number[] = [];
    let lastAttemptAt = Date.now();
    let currentWs = FakeWebSocket.instances[0];

    for (let failure = 0; failure < 6; failure++) {
      // Server never opens these sockets — each attempt fails bare-close.
      const expectedDelay = Math.min(
        WS_RECONNECT_BASE_DELAY * 2 ** failure,
        WS_RECONNECT_MAX_DELAY
      );
      currentWs.readyState = FakeWebSocket.CLOSED;
      currentWs.onclose?.();

      const beforeCount = FakeWebSocket.instances.length;
      vi.advanceTimersByTime(expectedDelay - 1);
      expect(FakeWebSocket.instances.length).toBe(beforeCount);
      vi.advanceTimersByTime(1);
      expect(FakeWebSocket.instances.length).toBe(beforeCount + 1);
      observedDelays.push(Date.now() - lastAttemptAt);
      lastAttemptAt = Date.now();
      currentWs = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
    }

    // 4 required failures [1000,2000,4000,8000], then 16000 and capped at 30000.
    expect(observedDelays.slice(0, 4)).toEqual([1000, 2000, 4000, 8000]);
    expect(observedDelays).toEqual([
      1000,
      2000,
      4000,
      8000,
      16000,
      WS_RECONNECT_MAX_DELAY,
    ]);

    // Successful open resets backoff back to base.
    currentWs.readyState = FakeWebSocket.OPEN;
    currentWs.onopen?.();
    expect(refs.reconnectDelayRef.current).toBe(WS_RECONNECT_BASE_DELAY);
    const beforeCount = FakeWebSocket.instances.length;
    currentWs.readyState = FakeWebSocket.CLOSED;
    currentWs.onclose?.();
    vi.advanceTimersByTime(WS_RECONNECT_BASE_DELAY);
    expect(FakeWebSocket.instances.length).toBe(beforeCount + 1);

    // Build backoff once more (ref is now 2000 before close), then an intentional
    // manual reconnect resets it to base and connects immediately.
    const failedOnceWs = FakeWebSocket.instances[beforeCount];
    failedOnceWs.readyState = FakeWebSocket.CLOSED;
    failedOnceWs.onclose?.(); // schedules 1000ms timer, ref -> 2000
    vi.advanceTimersByTime(WS_RECONNECT_BASE_DELAY); // timer creates a new socket
    const afterRetry = FakeWebSocket.instances.length;
    const wsToClose = FakeWebSocket.instances[afterRetry - 1];
    wsToClose.readyState = FakeWebSocket.CLOSED;
    wsToClose.onclose?.(); // schedules 2000ms timer, ref -> 4000

    mgr.reconnect(); // manual / intentional retry: immediate socket + base reset
    expect(FakeWebSocket.instances.length).toBe(afterRetry + 1);
    expect(refs.reconnectDelayRef.current).toBe(WS_RECONNECT_BASE_DELAY);

    // New socket fails bare -> next timer retry is at base (1000ms), not 2000ms.
    const manualWs = FakeWebSocket.instances[afterRetry];
    manualWs.readyState = FakeWebSocket.CLOSED;
    manualWs.onclose?.();
    const beforeBaseRetry = FakeWebSocket.instances.length;
    vi.advanceTimersByTime(WS_RECONNECT_BASE_DELAY);
    expect(FakeWebSocket.instances.length).toBe(beforeBaseRetry + 1);
    mgr.cleanup();
  });

  it("exit banner write failure with queued output: runs guarded onExit once, cancels scroll-guard rAF, closes without reconnect, no stale callbacks later", () => {
    vi.useFakeTimers();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rafCbs: FrameRequestCallback[] = [];
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      rafCbs.push(cb);
      return rafCbs.length;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});

    const refs = makeRefs();
    const term = fakeTerm();
    term.buffer.active.viewportY = 10;
    term.buffer.active.baseY = 100;
    const onExit = vi.fn();
    const onError = vi.fn();
    const { mgr } = connect(term, refs, onExit, { onError });
    const ws1 = FakeWebSocket.instances[0];
    ws1.readyState = FakeWebSocket.OPEN;
    ws1.onopen?.();
    rafCbs.length = 0;

    const written: string[] = [];
    const strayCbs: Array<() => void> = [];
    term.write.mockImplementation((s: string, cb?: () => void) => {
      if (s.includes("[Session ended]")) {
        if (cb) strayCbs.push(cb); // enqueued, then threw synchronously
        throw new Error("write buffer full from queued output");
      }
      written.push(s);
    });

    ws1.onmessage?.({
      data: JSON.stringify({ type: "output", data: "OUT-1" }),
    });
    expect(rafCbs).toHaveLength(1);
    expect(() =>
      ws1.onmessage?.({ data: JSON.stringify({ type: "exit", code: 7 }) })
    ).not.toThrow();

    // Guarded fallback fired onExit once; endedRef set; socket closed WITHOUT reconnect.
    expect(onExit).toHaveBeenCalledTimes(1);
    expect(onExit).toHaveBeenCalledWith(7);
    expect(onError).not.toHaveBeenCalled();
    expect(refs.endedRef.current).toBe(true);
    expect(ws1.readyState).toBe(FakeWebSocket.CLOSED);
    expect(ws1.onmessage).toBeNull();
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(written).toEqual(["OUT-1"]);
    expect(
      term.write.mock.calls.some((c) => String(c[0]).includes('"type"'))
    ).toBe(false);
    expect(errSpy).toHaveBeenCalledTimes(1);

    // Stale scroll-guard rAF from pre-exit burst cannot touch scroll position.
    term.buffer.active.viewportY = 0;
    for (const cb of rafCbs) cb(0);
    expect(term.scrollToLine).not.toHaveBeenCalled();

    // External generation change (reconnect + new socket open) + stray FIFO flush
    // cannot re-fire onExit into a new generation.
    refs.endedRef.current = false;
    mgr.reconnect();
    const ws2 = FakeWebSocket.instances[1];
    ws2.readyState = FakeWebSocket.OPEN;
    ws2.onopen?.();
    for (const cb of strayCbs.splice(0)) cb();
    expect(onExit).toHaveBeenCalledTimes(1);
    mgr.cleanup();
  });

  it("trailing write failure after a queued exit banner closes socket without dropping the still-pending onExit (unless externally invalidated)", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});

    // A) No external invalidation: queued exit callback survives close-only write recovery.
    const refsA = makeRefs();
    const termA = fakeTerm();
    const onExitA = vi.fn();
    const { mgr: mgrA } = connect(termA, refsA, onExitA);
    const wsA = FakeWebSocket.instances[0];
    wsA.readyState = FakeWebSocket.OPEN;

    wsA.onmessage?.({ data: JSON.stringify({ type: "exit", code: 0 }) });
    expect(onExitA).not.toHaveBeenCalled();
    expect(refsA.endedRef.current).toBe(true);

    // Trailing output write throws before the exit banner callback flushes.
    termA.write.mockImplementationOnce(() => {
      throw new Error("write buffer full on trailing output");
    });
    wsA.onmessage?.({ data: JSON.stringify({ type: "output", data: "TAIL" }) });
    expect(FakeWebSocket.instances).toHaveLength(1); // no reconnect socket
    expect(wsA.readyState).toBe(FakeWebSocket.CLOSED);

    termA.flushWrites();
    expect(onExitA).toHaveBeenCalledTimes(1);
    expect(onExitA).toHaveBeenCalledWith(0);
    mgrA.cleanup();

    // B) External session-switch invalidation after that failure still suppresses it.
    const refsB = makeRefs();
    const termB = fakeTerm();
    const onExitB = vi.fn();
    const { mgr: mgrB } = connect(termB, refsB, onExitB);
    const wsB = FakeWebSocket.instances[1];
    wsB.readyState = FakeWebSocket.OPEN;
    wsB.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) });
    termB.write.mockImplementationOnce(() => {
      throw new Error("write buffer full on trailing output");
    });
    wsB.onmessage?.({ data: JSON.stringify({ type: "output", data: "TAIL" }) });

    mgrB.invalidatePending?.(); // session switch / relaunch before FIFO drain
    refsB.endedRef.current = false;
    termB.flushWrites();
    expect(onExitB).not.toHaveBeenCalled();
    mgrB.cleanup();
  });

  it("error banner write failure still fires onError once, sets endedRef synchronously (no reconnect on close/timer/manual), never writes raw JSON", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const refs = makeRefs();
    const term = fakeTerm();
    const onError = vi.fn();
    const { mgr } = connect(term, refs, vi.fn(), { onError });
    const ws1 = FakeWebSocket.instances[0];
    ws1.readyState = FakeWebSocket.OPEN;
    ws1.onopen?.();
    const savedOnClose = ws1.onclose!;

    const written: string[] = [];
    term.write.mockImplementation((s: string) => {
      written.push(s);
      throw new Error("write data discarded");
    });

    const frame = JSON.stringify({ type: "error", message: "attach failed" });
    expect(() => ws1.onmessage?.({ data: frame })).not.toThrow();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith("attach failed");
    expect(refs.endedRef.current).toBe(true);
    expect(written).toHaveLength(1);
    expect(written[0]).toContain("[attach failed]");
    expect(written[0]).not.toBe(frame);
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Socket closed by write recovery; late close / manual reconnect / timers
    // are all suppressed by endedRef — never auto-respawn a failed attach.
    savedOnClose();
    mgr.reconnect();
    vi.advanceTimersByTime(60_000);
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(errSpy).toHaveBeenCalledTimes(1);
    mgr.cleanup();
  });

  it("close-only unintentional write failure reports disconnected + clears wsRef only when still current; intentional close stays quiet", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1) Unintentional close-only (endedRef true): notifies disconnected + clears wsRef.
    const refsA = makeRefs();
    const termA = fakeTerm();
    const onSetConnectedA = vi.fn();
    const onDisconnectedA = vi.fn();
    const { states, mgr: mgrA } = (() => {
      const states: string[] = [];
      const mgr = createWebSocketConnection(
        termA as never,
        {
          onConnectionStateChange: (s) => states.push(s),
          onSetConnected: onSetConnectedA,
          onDisconnected: onDisconnectedA,
        },
        refsA.wsRef as never,
        refsA.reconnectTimeoutRef as never,
        refsA.reconnectDelayRef as never,
        refsA.intentionalCloseRef as never,
        refsA.endedRef as never
      );
      return { states, mgr };
    })();
    const wsA = FakeWebSocket.instances[0];
    wsA.readyState = FakeWebSocket.OPEN;
    wsA.onopen?.();
    onSetConnectedA.mockClear();
    onDisconnectedA.mockClear();
    states.length = 0;

    termA.write.mockImplementation(() => {
      throw new Error("write data discarded");
    });
    refsA.endedRef.current = true; // ended session -> close-only unintentional branch
    wsA.onmessage?.({ data: JSON.stringify({ type: "output", data: "x" }) });

    expect(refsA.wsRef.current).toBeNull();
    expect(wsA.readyState).toBe(FakeWebSocket.CLOSED);
    expect(onSetConnectedA).toHaveBeenCalledTimes(1);
    expect(onSetConnectedA).toHaveBeenCalledWith(false);
    expect(onDisconnectedA).toHaveBeenCalledTimes(1);
    expect(states).toEqual(["disconnected"]);
    mgrA.cleanup();
    expect(FakeWebSocket.instances).toHaveLength(1); // never reconnected

    // 2) Intentional close: does NOT emit extra disconnected state churn (unmount owns it).
    const refsB = makeRefs();
    const termB = fakeTerm();
    const onSetConnectedB = vi.fn();
    const onDisconnectedB = vi.fn();
    const mgrB = createWebSocketConnection(
      termB as never,
      {
        onConnectionStateChange: () => {},
        onSetConnected: onSetConnectedB,
        onDisconnected: onDisconnectedB,
      },
      refsB.wsRef as never,
      refsB.reconnectTimeoutRef as never,
      refsB.reconnectDelayRef as never,
      refsB.intentionalCloseRef as never,
      refsB.endedRef as never
    );
    const wsB = FakeWebSocket.instances[1];
    wsB.readyState = FakeWebSocket.OPEN;
    refsB.intentionalCloseRef.current = true;
    onSetConnectedB.mockClear();
    termB.write.mockImplementation(() => {
      throw new Error("write data discarded");
    });
    wsB.onmessage?.({ data: JSON.stringify({ type: "output", data: "x" }) });
    expect(wsB.readyState).toBe(FakeWebSocket.CLOSED);
    expect(onSetConnectedB).not.toHaveBeenCalled();
    expect(onDisconnectedB).not.toHaveBeenCalled();
    mgrB.cleanup();
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(errSpy).toHaveBeenCalledTimes(2);
  });
});
