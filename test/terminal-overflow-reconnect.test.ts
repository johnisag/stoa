// @vitest-environment jsdom
/**
 * Client-path regression for attach-overflow recovery (round 2 review finding).
 *
 * On overflow during attach the server closes the WebSocket WITHOUT an `error`
 * or `exit` frame. Previously it sent `error` first, which set `sessionEnded` /
 * `sessionEndedRef` (`endedRef`) in the client hook and suppressed the automatic
 * reconnect on `close` — stranding the terminal on a "Session ended" bar.
 *
 * Here we run the REAL `useTerminalConnection` + REAL `createWebSocketConnection`
 * against a controllable FakeWebSocket: a bare server close must NOT mark the
 * session ended, and normal backoff reconnect MUST create a new socket and
 * re-attach the session on open.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";

const term = {
  cols: 48,
  rows: 30,
  onScroll: vi.fn(() => ({ dispose: vi.fn() })),
  dispose: vi.fn(),
  reset: vi.fn(),
  write: vi.fn((_d: string, cb?: () => void) => cb?.()),
  scrollToLine: vi.fn(),
  focus: vi.fn(),
  onData: vi.fn(() => ({ dispose: vi.fn() })),
  attachCustomKeyEventHandler: vi.fn(),
  buffer: {
    active: {
      viewportY: 0,
      baseY: 0,
      cursorY: 0,
      length: 0,
      getLine: (_i?: number): { translateToString: () => string } | null =>
        null,
    },
  },
};

vi.mock("@/components/Terminal/hooks/terminal-init", () => ({
  createTerminal: vi.fn(() => ({
    term,
    fitAddon: { fit: vi.fn() },
    searchAddon: {},
    cleanup: vi.fn(),
  })),
  updateTerminalForMobile: vi.fn(),
  updateTerminalTheme: vi.fn(),
}));
vi.mock("@/components/Terminal/hooks/touch-scroll", () => ({
  setupTouchScroll: vi.fn(() => vi.fn()),
}));
vi.mock("@/components/Terminal/hooks/resize-handlers", () => ({
  setupResizeHandlers: vi.fn(() => vi.fn()),
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

import { toast } from "sonner";

import { useTerminalConnection } from "@/components/Terminal/hooks/useTerminalConnection";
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

describe("client overflow close (no error/exit frame) — reconnects instead of session-ended", () => {
  let OrigWS: unknown;
  const cleanups: Array<() => void> = [];
  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    term.reset.mockReset();
    term.scrollToLine.mockReset();
    term.write.mockReset();
    term.write.mockImplementation((_d: string, cb?: () => void) => cb?.());
    term.buffer.active.viewportY = 0;
    term.buffer.active.baseY = 0;
    term.buffer.active.cursorY = 0;
    term.buffer.active.getLine = () => null;
    OrigWS = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
  });
  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
    (globalThis as { WebSocket?: unknown }).WebSocket = OrigWS;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function mountConnectedHook() {
    const terminalRef = { current: document.createElement("div") };
    const hook = renderHook(() =>
      useTerminalConnection({ terminalRef, isMobile: true, theme: "dark" })
    );
    cleanups.push(() => {
      try {
        hook.unmount();
      } catch {
        /* already unmounted */
      }
    });
    act(() => {
      vi.advanceTimersByTime(200); // rAF init + effects
    });
    const ws1 = FakeWebSocket.instances[0];
    act(() => {
      ws1.readyState = FakeWebSocket.OPEN;
      ws1.onopen?.();
    });
    return { ...hook, ws1 };
  }

  it("bare server close leaves sessionEnded=false, reconnects with backoff, and re-attaches on open", () => {
    const terminalRef = { current: document.createElement("div") };
    const { result, unmount } = renderHook(() =>
      useTerminalConnection({ terminalRef, isMobile: true, theme: "dark" })
    );
    cleanups.push(unmount);
    act(() => {
      vi.advanceTimersByTime(200); // rAF init + effects
    });
    expect(FakeWebSocket.instances).toHaveLength(1);

    const ws1 = FakeWebSocket.instances[0];
    act(() => {
      ws1.readyState = FakeWebSocket.OPEN;
      ws1.onopen?.();
    });
    expect(result.current.connectionState).toBe("connected");

    act(() => {
      result.current.attachSession({
        key: "claude-android-1",
        spawn: { binary: "claude", args: [], cwd: "." },
      });
    });

    // Overflow close arrives WITHOUT any prior "error" or "exit" frame.
    act(() => {
      ws1.readyState = FakeWebSocket.CLOSED;
      ws1.onclose?.();
    });
    expect(result.current.sessionEnded).toBe(false);
    expect(result.current.connectionState).toBe("disconnected");

    // Backoff timer fires → reconnect attempted (new WebSocket created).
    act(() => {
      vi.advanceTimersByTime(WS_RECONNECT_BASE_DELAY);
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(result.current.sessionEnded).toBe(false);

    const ws2 = FakeWebSocket.instances[1];
    act(() => {
      ws2.readyState = FakeWebSocket.OPEN;
      ws2.onopen?.();
    });
    expect(result.current.connectionState).toBe("connected");
    expect(result.current.sessionEnded).toBe(false);
    const attaches = ws2.sent
      .map((s) => JSON.parse(s))
      .filter((m) => m.type === "attach");
    expect(attaches.some((m) => m.key === "claude-android-1")).toBe(true);
  });

  it("hook-level backoff: four failed reconnects wait [1000,2000,4000,8000] and open resets", () => {
    const { ws1 } = mountConnectedHook();
    const delays: number[] = [];
    let lastAt = Date.now();
    let currentWs = ws1;

    for (let i = 0; i < 4; i++) {
      const expected = Math.min(
        WS_RECONNECT_BASE_DELAY * 2 ** i,
        WS_RECONNECT_MAX_DELAY
      );
      const countBefore = FakeWebSocket.instances.length;
      act(() => {
        currentWs.readyState = FakeWebSocket.CLOSED;
        currentWs.onclose?.();
        vi.advanceTimersByTime(expected - 1);
      });
      expect(FakeWebSocket.instances.length).toBe(countBefore);
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(FakeWebSocket.instances.length).toBe(countBefore + 1);
      delays.push(Date.now() - lastAt);
      lastAt = Date.now();
      currentWs = FakeWebSocket.instances[countBefore];
    }
    expect(delays).toEqual([1000, 2000, 4000, 8000]);

    // Successful open resets backoff so the next failure retries after 1s.
    act(() => {
      currentWs.readyState = FakeWebSocket.OPEN;
      currentWs.onopen?.();
      currentWs.readyState = FakeWebSocket.CLOSED;
      currentWs.onclose?.();
    });
    const countBefore = FakeWebSocket.instances.length;
    act(() => {
      vi.advanceTimersByTime(WS_RECONNECT_BASE_DELAY);
    });
    expect(FakeWebSocket.instances.length).toBe(countBefore + 1);
  });

  it("exit sets ended gate synchronously; key switch cancels stale exit callback and pending scroll-guard rAF", () => {
    const { result, ws1 } = mountConnectedHook();
    const spawn = { binary: "claude", args: [], cwd: "." };
    act(() => {
      result.current.attachSession({ key: "session-A", spawn });
    });

    // Exit write callbacks stay queued until we explicitly drain them.
    const exitCbs: Array<() => void> = [];
    term.write.mockImplementation((_d: string, cb?: () => void) => {
      if (cb) exitCbs.push(cb);
    });
    // Transient failure text on screen: an unguarded stale onExit would ALSO arm retry.
    term.buffer.active.getLine = () => ({
      translateToString: () => "Error: ECONNRESET socket hang up",
    });
    term.buffer.active.cursorY = 0;
    term.buffer.active.baseY = 0;
    term.buffer.active.viewportY = 100;
    term.buffer.active.baseY = 200;

    const rafCbs: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        rafCbs.push(cb);
        return rafCbs.length;
      });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    term.reset.mockImplementation(() => {
      term.buffer.active.viewportY = 0;
    });

    act(() => {
      ws1.onmessage?.({
        data: JSON.stringify({ type: "output", data: "burst" }),
      });
      ws1.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) });
    });
    expect(exitCbs).toHaveLength(1);
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(result.current.sessionEnded).toBe(false); // still deferred to write cb

    // Manual reconnect before write callback drains cannot respawn the dead agent.
    act(() => {
      result.current.reconnect();
    });
    expect(FakeWebSocket.instances.length).toBe(1);

    // Switch to session B on the still-open socket, then let old rAF + exit cb run.
    act(() => {
      result.current.attachSession({ key: "session-B", spawn });
    });
    expect(result.current.sessionEnded).toBe(false);
    act(() => {
      for (const cb of rafCbs.splice(0)) cb(0);
      for (const cb of exitCbs.splice(0)) cb();
    });

    expect(term.scrollToLine).not.toHaveBeenCalled();
    expect(result.current.sessionEnded).toBe(false);
    expect(result.current.autoRetry).toBeNull();
    expect(FakeWebSocket.instances.length).toBe(1); // nothing respawned

    // Positive control: session B's OWN exit still marks ended and arms retry,
    // proving the assertions above failed-safe rather than disabling onExit.
    act(() => {
      ws1.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) });
      for (const cb of exitCbs.splice(0)) cb();
    });
    expect(result.current.sessionEnded).toBe(true);
    expect(result.current.autoRetry).not.toBeNull();
  });

  it("relaunch invalidates a still-queued prior exit write callback so it cannot re-mark ended or arm retry", () => {
    const { result, ws1 } = mountConnectedHook();
    const spawn = { binary: "claude", args: [], cwd: "." };
    act(() => {
      result.current.attachSession({ key: "session-A", spawn });
    });

    const exitCbs: Array<() => void> = [];
    term.write.mockImplementation((_d: string, cb?: () => void) => {
      if (cb) exitCbs.push(cb);
    });
    term.buffer.active.getLine = () => ({
      translateToString: () => "Error: ECONNRESET socket hang up",
    });
    term.buffer.active.cursorY = 0;
    term.buffer.active.baseY = 0;

    act(() => {
      ws1.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) });
    });
    expect(exitCbs).toHaveLength(1);

    // Explicit relaunch before the queued [Session ended] write flushes.
    act(() => {
      result.current.relaunch();
    });
    expect(result.current.sessionEnded).toBe(false);

    act(() => {
      for (const cb of exitCbs.splice(0)) cb();
    });
    expect(result.current.sessionEnded).toBe(false);
    expect(result.current.autoRetry).toBeNull();

    const attaches = ws1.sent
      .map((s) => JSON.parse(s))
      .filter((m) => m.type === "attach");
    expect(attaches.some((m) => m.key === "session-A")).toBe(true);
  });

  it("output term.write failure closes broken socket and reconnects to fresh reset+snapshot, without raw JSON or leaks", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { result, ws1, unmount } = mountConnectedHook();
    const spawn = { binary: "claude", args: [], cwd: "." };
    act(() => {
      result.current.attachSession({ key: "session-A", spawn });
    });

    const written: string[] = [];
    term.write.mockImplementation((d: string, cb?: () => void) => {
      if (d === "BAD-CHUNK") {
        throw new Error(
          "write data discarded, use flow control to avoid losing data"
        );
      }
      written.push(d);
      cb?.();
    });
    term.reset.mockClear();

    const badFrame = JSON.stringify({ type: "output", data: "BAD-CHUNK" });
    act(() => {
      ws1.onmessage?.({
        data: JSON.stringify({ type: "output", data: "GOOD-1" }),
      });
      expect(() => ws1.onmessage?.({ data: badFrame })).not.toThrow();
    });

    // Broken socket detached & closed, fresh socket created immediately.
    expect(FakeWebSocket.instances.length).toBe(2);
    expect(ws1.readyState).toBe(FakeWebSocket.CLOSED);
    expect(ws1.onmessage).toBeNull();
    expect(result.current.sessionEnded).toBe(false);
    expect(written).toEqual(["GOOD-1"]);
    expect(term.write.mock.calls.every((c) => c[0] !== badFrame)).toBe(true);
    expect(
      term.write.mock.calls.some((c) => String(c[0]).includes('"type"'))
    ).toBe(false);

    // Fresh socket opens -> resize + attach re-sent; server reset+snapshot repaints.
    const ws2 = FakeWebSocket.instances[1];
    act(() => {
      ws2.readyState = FakeWebSocket.OPEN;
      ws2.onopen?.();
    });
    const sent2 = ws2.sent.map((s) => JSON.parse(s));
    expect(sent2[0]).toEqual({ type: "resize", cols: 48, rows: 30 });
    expect(
      sent2.some(
        (m) =>
          m.type === "attach" &&
          m.key === "session-A" &&
          m.cols === 48 &&
          m.rows === 30
      )
    ).toBe(true);

    act(() => {
      ws2.onmessage?.({ data: JSON.stringify({ type: "reset" }) });
      ws2.onmessage?.({
        data: JSON.stringify({ type: "output", data: "SNAPSHOT-OK" }),
      });
    });
    expect(term.reset).toHaveBeenCalledTimes(1);
    expect(written).toContain("SNAPSHOT-OK");
    expect(errSpy).toHaveBeenCalledTimes(1);

    // Unmount cleanup closes current socket and leaves no reconnect timers behind.
    unmount();
    expect(ws2.readyState).toBe(FakeWebSocket.CLOSED);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(FakeWebSocket.instances.length).toBe(2);
  });

  it("reconnect() tap after exit frame + socket close (before FIFO drains) preserves onExit so Relaunch recovers", () => {
    const { result, ws1 } = mountConnectedHook();
    const spawn = { binary: "claude", args: [], cwd: "." };
    act(() => {
      result.current.attachSession({ key: "session-A", spawn });
    });

    // Non-transient screen (default getLine -> null): exit arms no auto-retry,
    // only the Relaunch bar — the exact UI that must not be stranded.
    const fifo: Array<() => void> = [];
    term.write.mockImplementation((_d: string, cb?: () => void) => {
      if (cb) fifo.push(cb);
    });

    act(() => {
      ws1.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) });
    });
    expect(fifo).toHaveLength(1);
    expect(result.current.sessionEnded).toBe(false); // still deferred

    // Socket drops before FIFO drains: connectionState becomes disconnected and
    // sessionEnded is still false -> the UI shows "Tap to reconnect".
    act(() => {
      ws1.readyState = FakeWebSocket.CLOSED;
      ws1.onclose?.();
    });
    expect(result.current.connectionState).toBe("disconnected");
    expect(result.current.sessionEnded).toBe(false);

    // User taps reconnect: must NOT invalidate the queued exit callback (which
    // forceReconnect would refuse anyway because endedRef is already true).
    act(() => {
      result.current.reconnect();
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(result.current.connectionState).toBe("disconnected");

    // FIFO finally drains -> onExit runs -> Relaunch bar replaces dead state.
    act(() => {
      for (const cb of fifo.splice(0)) cb();
    });
    expect(result.current.sessionEnded).toBe(true);
    expect(result.current.autoRetry).toBeNull();

    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    expect(FakeWebSocket.instances).toHaveLength(1); // never auto-respawned

    // Explicit Relaunch now recovers: socket was closed, so relaunch forces a
    // fresh socket and re-attaches session-A with spawn on open.
    act(() => {
      result.current.relaunch();
    });
    expect(result.current.sessionEnded).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ws2 = FakeWebSocket.instances[1];
    act(() => {
      ws2.readyState = FakeWebSocket.OPEN;
      ws2.onopen?.();
    });
    expect(result.current.connectionState).toBe("connected");
    const attaches = ws2.sent
      .map((s) => JSON.parse(s))
      .filter((m) => m.type === "attach");
    expect(
      attaches.some(
        (m) => m.key === "session-A" && m.spawn?.binary === "claude"
      )
    ).toBe(true);
  });

  it("reconnect() tap after transient exit + socket close still arms autoRetry when the queued exit write drains", () => {
    const { result, ws1 } = mountConnectedHook();
    term.buffer.active.getLine = () => ({
      translateToString: () => "Error: ECONNRESET socket hang up",
    });
    term.buffer.active.cursorY = 0;
    term.buffer.active.baseY = 0;

    const fifo: Array<() => void> = [];
    term.write.mockImplementation((_d: string, cb?: () => void) => {
      if (cb) fifo.push(cb);
    });

    act(() => {
      ws1.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) });
      ws1.readyState = FakeWebSocket.CLOSED;
      ws1.onclose?.();
      result.current.reconnect();
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(result.current.sessionEnded).toBe(false);

    act(() => {
      for (const cb of fifo.splice(0)) cb();
    });
    expect(result.current.sessionEnded).toBe(true);
    expect(result.current.autoRetry).not.toBeNull();
    expect(result.current.autoRetry?.attempt).toBe(1);
  });

  it("exit banner term.write throw after queued output still marks sessionEnded once, closes broken socket without respawn, and allows manual Relaunch", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const { result, ws1 } = mountConnectedHook();
    const spawn = { binary: "claude", args: [], cwd: "." };
    act(() => {
      result.current.attachSession({ key: "session-A", spawn });
    });
    const savedOnClose = ws1.onclose!;

    const written: string[] = [];
    term.write.mockImplementation((d: string, cb?: () => void) => {
      if (d.includes("[Session ended]")) {
        throw new Error(
          "write data discarded, use flow control to avoid losing data"
        );
      }
      // Queued output frames land (or sit in xterm's queue) before exit banner.
      written.push(d);
      cb?.();
    });
    term.buffer.active.getLine = () => null; // non-transient -> manual Relaunch

    act(() => {
      ws1.onmessage?.({
        data: JSON.stringify({ type: "output", data: "EARLY-1" }),
      });
      ws1.onmessage?.({
        data: JSON.stringify({ type: "output", data: "EARLY-2" }),
      });
      const exitFrame = JSON.stringify({ type: "exit", code: 1 });
      expect(() => ws1.onmessage?.({ data: exitFrame })).not.toThrow();
    });

    // Fallback onExit ran despite the banner throw; Relaunch bar is up.
    expect(result.current.sessionEnded).toBe(true);
    expect(result.current.autoRetry).toBeNull();
    expect(written).toEqual(["EARLY-1", "EARLY-2"]);

    // Broken socket was closed & detached, with NO reconnect socket created.
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(ws1.readyState).toBe(FakeWebSocket.CLOSED);
    expect(ws1.onmessage).toBeNull();
    expect(ws1.onclose).toBeNull();

    // Never dumped the raw exit JSON frame into the terminal.
    expect(
      term.write.mock.calls.some((c) => String(c[0]).includes('"type"'))
    ).toBe(false);

    // Late close / manual reconnect tap / timers cannot respawn the dead agent.
    act(() => {
      savedOnClose();
      result.current.reconnect();
      vi.advanceTimersByTime(60_000);
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(result.current.sessionEnded).toBe(true);

    // Manual Relaunch still works.
    act(() => {
      result.current.relaunch();
    });
    expect(result.current.sessionEnded).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(errSpy).toHaveBeenCalledTimes(1);
  });

  it("exit banner write enqueue-then-throw never double-fires onExit (no re-armed retry or stale timer on later flush)", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { result, ws1 } = mountConnectedHook();
    term.buffer.active.getLine = () => ({
      translateToString: () => "Error: ECONNRESET socket hang up",
    });
    term.buffer.active.cursorY = 0;
    term.buffer.active.baseY = 0;

    const strayCbs: Array<() => void> = [];
    term.write.mockImplementation((d: string, cb?: () => void) => {
      if (d.includes("[Session ended]")) {
        // Pathological writer: queued the callback, THEN threw synchronously.
        if (cb) strayCbs.push(cb);
        throw new Error("write buffer overflow");
      }
    });

    act(() => {
      ws1.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) });
    });
    expect(result.current.sessionEnded).toBe(true);
    expect(result.current.autoRetry).not.toBeNull();
    expect(result.current.autoRetry?.attempt).toBe(1);
    const armedRetry = result.current.autoRetry;

    // Drain stray queued callbacks: onExit must NOT run a second time (a second
    // arm would bump attempt to 2 and replace the autoRetry state object).
    act(() => {
      for (const cb of strayCbs.splice(0)) cb();
    });
    expect(result.current.sessionEnded).toBe(true);
    expect(result.current.autoRetry).toBe(armedRetry);
    expect(result.current.autoRetry?.attempt).toBe(1);

    // Explicit manual Relaunch resets attempt budget and forces a fresh socket
    // (the broken one was closed by write-failure recovery).
    act(() => {
      result.current.relaunch();
    });
    expect(result.current.sessionEnded).toBe(false);
    expect(result.current.autoRetry).toBeNull();
    expect(FakeWebSocket.instances).toHaveLength(2);

    const ws2 = FakeWebSocket.instances[1];
    act(() => {
      ws2.readyState = FakeWebSocket.OPEN;
      ws2.onopen?.();
    });

    // Positive control: a fresh session's OWN exit on the new socket still marks
    // ended and arms a fresh attempt-1 retry (guards weren't globally stuck).
    term.write.mockImplementation((_d: string, cb?: () => void) => cb?.());
    act(() => {
      ws2.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) });
    });
    expect(result.current.sessionEnded).toBe(true);
    expect(result.current.autoRetry).not.toBeNull();
    expect(result.current.autoRetry?.attempt).toBe(1);
    expect(result.current.autoRetry).not.toBe(armedRetry);
  });

  it("error banner term.write throw still fires onError once: attachError + Relaunch, attaching overlay cleared, no reconnect", () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const toastError = vi.mocked(toast.error);
    toastError.mockClear();
    const { result, ws1 } = mountConnectedHook();
    const spawn = { binary: "claude", args: [], cwd: "." };
    act(() => {
      result.current.attachSession({ key: "session-A", spawn });
    });
    expect(result.current.isAttaching).toBe(true);
    const savedOnClose = ws1.onclose!;

    term.write.mockImplementation((d: string, cb?: () => void) => {
      if (d.includes("spawn failed: ENOENT")) {
        throw new Error(
          "write data discarded, use flow control to avoid losing data"
        );
      }
      cb?.();
    });

    const errFrame = JSON.stringify({
      type: "error",
      message: "spawn failed: ENOENT",
    });
    act(() => {
      expect(() => ws1.onmessage?.({ data: errFrame })).not.toThrow();
    });

    expect(result.current.sessionEnded).toBe(true);
    expect(result.current.attachError).toBe("spawn failed: ENOENT");
    expect(result.current.isAttaching).toBe(false); // clearAttaching ran via onError
    expect(result.current.autoRetry).toBeNull();
    expect(toastError).toHaveBeenCalledTimes(1);
    expect(toastError).toHaveBeenCalledWith("spawn failed: ENOENT");

    // Critical: must NOT reconnect/respawn after an attach error banner failure.
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(ws1.readyState).toBe(FakeWebSocket.CLOSED);
    expect(ws1.onmessage).toBeNull();
    expect(term.write.mock.calls.some((c) => c[0] === errFrame)).toBe(false);

    act(() => {
      savedOnClose();
      result.current.reconnect();
      vi.advanceTimersByTime(60_000);
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    expect(result.current.sessionEnded).toBe(true);
    expect(errSpy).toHaveBeenCalledTimes(1);
  });

  it("exit banner write failure surfaces disconnected state + clears stale wsRef, so switching to session B shows reconnect affordance and reconnects attaching B", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { result, ws1 } = mountConnectedHook();
    const spawnA = { binary: "claude", args: ["--model", "opus"], cwd: "." };
    const spawnB = { binary: "claude", args: [], cwd: "C:/work-b" };
    act(() => {
      result.current.attachSession({ key: "session-A", spawn: spawnA });
    });
    expect(result.current.connected).toBe(true);
    expect(result.current.connectionState).toBe("connected");

    term.write.mockImplementation((d: string, cb?: () => void) => {
      if (d.includes("[Session ended]")) {
        throw new Error("write data discarded");
      }
      cb?.();
    });
    act(() => {
      ws1.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) });
    });

    // Close-only write recovery must report disconnected synchronously (normal
    // onclose was detached) — not leave connected=true / "connected" on a closed
    // socket. Relaunch bar is up right now (sessionEnded=true).
    expect(result.current.sessionEnded).toBe(true);
    expect(result.current.connected).toBe(false);
    expect(result.current.connectionState).toBe("disconnected");
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Switch to a DIFFERENT session B: resets sessionEnded to false. With stale
    // connectionState==="connected" and no socket attach, neither Relaunch nor
    // Tap-to-reconnect would render. Now connectionState must be "disconnected"
    // and !sessionEnded so the Tap-to-reconnect overlay is shown.
    act(() => {
      result.current.attachSession({ key: "session-B", spawn: spawnB });
    });
    expect(result.current.sessionEnded).toBe(false);
    expect(result.current.connectionState).toBe("disconnected");
    expect(result.current.connected).toBe(false);
    // Switching alone on a null/CLOSED socket must not respawn anything.
    expect(FakeWebSocket.instances).toHaveLength(1);

    // Tapping reconnect opens a fresh socket; on open it re-attaches session B
    // (attachPayloadRef is B), NOT the old ended session A, and clears ended.
    act(() => {
      result.current.reconnect();
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    expect(result.current.connectionState).toBe("reconnecting");
    const ws2 = FakeWebSocket.instances[1];
    act(() => {
      ws2.readyState = FakeWebSocket.OPEN;
      ws2.onopen?.();
    });

    expect(result.current.connectionState).toBe("connected");
    expect(result.current.connected).toBe(true);
    expect(result.current.sessionEnded).toBe(false);
    const sent2 = ws2.sent.map((s) => JSON.parse(s));
    const attaches2 = sent2.filter((m) => m.type === "attach");
    expect(attaches2.length).toBeGreaterThan(0);
    expect(attaches2.every((m) => m.key === "session-B")).toBe(true);
    expect(attaches2.some((m) => m.spawn?.cwd === "C:/work-b")).toBe(true);
    expect(attaches2.some((m) => m.key === "session-A")).toBe(false);
  });

  it("error banner write failure surfaces disconnected state + clears stale wsRef, so switching to session B clears attachError and reconnects attaching B", () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { result, ws1 } = mountConnectedHook();
    const spawnA = { binary: "claude", args: [], cwd: "." };
    const spawnB = { binary: "claude", args: [], cwd: "C:/work-b" };
    act(() => {
      result.current.attachSession({ key: "session-A", spawn: spawnA });
    });

    term.write.mockImplementation((d: string, cb?: () => void) => {
      if (d.includes("spawn failed: EACCES")) {
        throw new Error("write data discarded");
      }
      cb?.();
    });
    act(() => {
      ws1.onmessage?.({
        data: JSON.stringify({
          type: "error",
          message: "spawn failed: EACCES",
        }),
      });
    });

    expect(result.current.sessionEnded).toBe(true);
    expect(result.current.attachError).toBe("spawn failed: EACCES");
    expect(result.current.connected).toBe(false);
    expect(result.current.connectionState).toBe("disconnected");
    expect(FakeWebSocket.instances).toHaveLength(1);

    act(() => {
      result.current.attachSession({ key: "session-B", spawn: spawnB });
    });
    expect(result.current.sessionEnded).toBe(false);
    expect(result.current.attachError).toBeNull();
    expect(result.current.connectionState).toBe("disconnected");
    expect(result.current.connected).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(1);

    act(() => {
      result.current.reconnect();
    });
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ws2 = FakeWebSocket.instances[1];
    act(() => {
      ws2.readyState = FakeWebSocket.OPEN;
      ws2.onopen?.();
    });

    expect(result.current.connectionState).toBe("connected");
    expect(result.current.connected).toBe(true);
    expect(result.current.sessionEnded).toBe(false);
    expect(result.current.attachError).toBeNull();
    const attaches2 = ws2.sent
      .map((s) => JSON.parse(s))
      .filter((m) => m.type === "attach");
    expect(attaches2.length).toBeGreaterThan(0);
    expect(attaches2.every((m) => m.key === "session-B")).toBe(true);
    expect(attaches2.some((m) => m.spawn?.cwd === "C:/work-b")).toBe(true);
  });
});

describe("post-exit socket reconnect sends no spawn; explicit relaunch sends one attach with spawn", () => {
  let OrigWS: unknown;
  let cleanupHook: (() => void) | null = null;

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    term.reset.mockReset();
    term.write.mockReset();
    term.write.mockImplementation((_d: string, cb?: () => void) => cb?.());
    term.buffer.active.getLine = () => null;
    OrigWS = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
  });

  afterEach(() => {
    cleanupHook?.();
    cleanupHook = null;
    (globalThis as { WebSocket?: unknown }).WebSocket = OrigWS;
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("after process exit, close/backoff/manual reconnect create zero sockets and send zero spawn; relaunch spawns once via one attach frame", () => {
    const terminalRef = { current: document.createElement("div") };
    const hook = renderHook(() =>
      useTerminalConnection({ terminalRef, isMobile: false, theme: "dark" })
    );
    cleanupHook = () => {
      try {
        hook.unmount();
      } catch {
        /* already unmounted */
      }
    };
    act(() => {
      vi.advanceTimersByTime(200); // rAF init + effects
    });
    const ws1 = FakeWebSocket.instances[0];
    act(() => {
      ws1.readyState = FakeWebSocket.OPEN;
      ws1.onopen?.();
    });

    const spawn = {
      binary: "claude",
      args: ["--dangerously-skip-permissions", "--model", "opus"],
      cwd: "work-dir",
    };
    act(() => {
      hook.result.current.attachSession({ key: "session-exit", spawn });
    });
    const framesOn = (ws: FakeWebSocket) => ws.sent.map((s) => JSON.parse(s));
    expect(framesOn(ws1).filter((m) => m.type === "attach")).toHaveLength(1);

    // Process exits and exit frame flushes: ended gate is set.
    act(() => {
      ws1.onmessage?.({ data: JSON.stringify({ type: "exit", code: 1 }) });
    });
    expect(hook.result.current.sessionEnded).toBe(true);

    // (a) Manual reconnect tap on the still-open socket: no new attach/spawn.
    act(() => {
      hook.result.current.reconnect();
      vi.advanceTimersByTime(60_000);
    });
    expect(FakeWebSocket.instances).toHaveLength(1);

    // (b) Socket drops AFTER exit: close handler + backoff timer + manual tap
    // all stay suppressed — no new WebSocket, no attach/spawn frames sent.
    act(() => {
      ws1.readyState = FakeWebSocket.CLOSED;
      ws1.onclose?.();
      vi.advanceTimersByTime(60_000);
      hook.result.current.reconnect();
      vi.advanceTimersByTime(60_000);
    });
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws1AttachesAfterExit = framesOn(ws1).filter(
      (m) => m.type === "attach"
    );
    expect(ws1AttachesAfterExit).toHaveLength(1); // still ONLY the pre-exit attach
    expect(hook.result.current.sessionEnded).toBe(true);

    // (c) Explicit relaunch with socket closed: opens ONE fresh socket and, once
    // open, sends EXACTLY ONE attach frame carrying the exact launch spawn.
    act(() => {
      hook.result.current.relaunch();
    });
    expect(hook.result.current.sessionEnded).toBe(false);
    expect(FakeWebSocket.instances).toHaveLength(2);
    const ws2 = FakeWebSocket.instances[1];
    act(() => {
      ws2.readyState = FakeWebSocket.OPEN;
      ws2.onopen?.();
    });
    const ws2Attaches = framesOn(ws2).filter((m) => m.type === "attach");
    expect(ws2Attaches).toHaveLength(1);
    expect(ws2Attaches[0]).toMatchObject({
      type: "attach",
      key: "session-exit",
    });
    expect(ws2Attaches[0].spawn).toEqual(spawn);
  });
});
