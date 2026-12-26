// @vitest-environment jsdom
/**
 * Regression tests for terminal WebSocket behaviour under mobile reconnect and
 * heavy Claude Code output bursts:
 *
 *  - ws.onopen must send `resize` BEFORE `onConnected` (which triggers `attach`)
 *    so the server has the phone's real cols/rows rather than a default 80×24.
 *  - A failure inside message handling (e.g. xterm write buffer full throwing
 *    from term.write on a slow phone) must NOT fall into `term.write(event.data)`
 *    and dump raw `{"type":"output","data":...}` JSON into the terminal grid.
 *  - Rapid output messages must coalesce the scroll-position guard into at most
 *    one pending requestAnimationFrame instead of queueing one rAF per frame.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createWebSocketConnection } from "@/components/Terminal/hooks/websocket-connection";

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

function fakeTerm(cols = 50, rows = 30) {
  return {
    cols,
    rows,
    write: vi.fn((_s: string, cb?: () => void) => cb?.()),
    focus: vi.fn(),
    onData: vi.fn(),
    attachCustomKeyEventHandler: vi.fn(),
    scrollToLine: vi.fn(),
    buffer: { active: { viewportY: 10, baseY: 100 } },
  };
}

function makeRefs() {
  return {
    wsRef: { current: null as unknown },
    reconnectTimeoutRef: { current: null as unknown },
    reconnectDelayRef: { current: 1000 },
    intentionalCloseRef: { current: false },
    endedRef: { current: false },
  };
}

describe("createWebSocketConnection — mobile sizing and stream safety", () => {
  let OrigWS: unknown;
  beforeEach(() => {
    FakeWebSocket.instances = [];
    OrigWS = (globalThis as { WebSocket?: unknown }).WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
  });
  afterEach(() => {
    (globalThis as { WebSocket?: unknown }).WebSocket = OrigWS;
    vi.restoreAllMocks();
  });

  it("sends resize before onConnected (which attaches) on socket open", () => {
    const refs = makeRefs();
    const order: string[] = [];
    createWebSocketConnection(
      fakeTerm(50, 30) as never,
      {
        onConnectionStateChange: () => {},
        onSetConnected: () => {},
        onConnected: () => {
          order.push("onConnected");
        },
      },
      refs.wsRef as never,
      refs.reconnectTimeoutRef as never,
      refs.reconnectDelayRef as never,
      refs.intentionalCloseRef as never,
      refs.endedRef as never
    );
    const ws = FakeWebSocket.instances[0];
    ws.readyState = FakeWebSocket.OPEN;
    const origSend = ws.send.bind(ws);
    ws.send = (d: string) => {
      order.push(d);
      origSend(d);
    };
    ws.onopen?.();

    expect(order[0]).toBe(
      JSON.stringify({ type: "resize", cols: 50, rows: 30 })
    );
    expect(order[1]).toBe("onConnected");
  });

  it("never dumps raw JSON into the terminal when message handling throws; write failure closes + reconnects", () => {
    const refs = makeRefs();
    const term = fakeTerm();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Simulate xterm's WriteBuffer watermark throw during term.write.
    term.write.mockImplementation(() => {
      throw new Error(
        "write data discarded, use flow control to avoid losing data"
      );
    });
    const onOutput = vi.fn();
    createWebSocketConnection(
      term as never,
      {
        onConnectionStateChange: () => {},
        onSetConnected: () => {},
        onOutput,
      },
      refs.wsRef as never,
      refs.reconnectTimeoutRef as never,
      refs.reconnectDelayRef as never,
      refs.intentionalCloseRef as never,
      refs.endedRef as never
    );
    const ws = FakeWebSocket.instances[0];
    const raw = JSON.stringify({ type: "output", data: "hello" });
    expect(() => ws.onmessage?.({ data: raw })).not.toThrow();
    expect(term.write).not.toHaveBeenCalledWith(raw);
    expect(onOutput).not.toHaveBeenCalled();

    // Fail-closed recovery: old socket handlers detached + closed, fresh socket
    // opened to re-attach and repaint from reset+snapshot.
    expect(FakeWebSocket.instances.length).toBe(2);
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);
    expect(ws.onmessage).toBeNull();
    expect(refs.wsRef.current).toBe(FakeWebSocket.instances[1]);

    // Non-JSON raw frames on the fresh socket still fall back to raw passthrough.
    term.write.mockImplementation((_s: string, cb?: () => void) => cb?.());
    const ws2 = FakeWebSocket.instances[1];
    ws2.onmessage?.({ data: "plain text" });
    expect(term.write).toHaveBeenCalledWith("plain text");
    expect(term.write).not.toHaveBeenCalledWith(raw);
    expect(errSpy).toHaveBeenCalledTimes(1);
  });

  it("error frame banner write failure uses fallback banner text, calls onError once, and never reconnects", () => {
    const refs = makeRefs();
    const term = fakeTerm();
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    term.write.mockImplementation((_s: string) => {
      throw new Error("write data discarded");
    });
    const onError = vi.fn();
    createWebSocketConnection(
      term as never,
      {
        onConnectionStateChange: () => {},
        onSetConnected: () => {},
        onError,
      },
      refs.wsRef as never,
      refs.reconnectTimeoutRef as never,
      refs.reconnectDelayRef as never,
      refs.intentionalCloseRef as never,
      refs.endedRef as never
    );
    const ws = FakeWebSocket.instances[0];
    const frame = JSON.stringify({ type: "error" }); // message omitted -> default
    expect(() => ws.onmessage?.({ data: frame })).not.toThrow();

    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(undefined);
    expect(term.write).toHaveBeenCalledTimes(1);
    expect(term.write.mock.calls[0][0]).toContain(
      "[Failed to start the session]"
    );
    expect(term.write.mock.calls[0][0]).not.toBe(frame);
    expect(refs.endedRef.current).toBe(true);
    expect(FakeWebSocket.instances.length).toBe(1); // closed only, never reopened
    expect(errSpy).toHaveBeenCalledTimes(1);
  });

  it("coalesces scroll-restore rAF to one callback per burst, restores scroll, and cancels on cleanup", () => {
    const refs = makeRefs();
    const callbacks: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        callbacks.push(cb);
        return callbacks.length;
      });
    const cancelSpy = vi
      .spyOn(window, "cancelAnimationFrame")
      .mockImplementation(() => {});
    const term = fakeTerm(); // viewportY = 10, baseY = 100 (mid-scroll)
    const mgr = createWebSocketConnection(
      term as never,
      { onConnectionStateChange: () => {}, onSetConnected: () => {} },
      refs.wsRef as never,
      refs.reconnectTimeoutRef as never,
      refs.reconnectDelayRef as never,
      refs.intentionalCloseRef as never,
      refs.endedRef as never
    );
    const ws = FakeWebSocket.instances[0];
    rafSpy.mockClear();
    for (let i = 0; i < 100; i++) {
      ws.onmessage?.({
        data: JSON.stringify({ type: "output", data: `chunk-${i}` }),
      });
    }
    expect(rafSpy).toHaveBeenCalledTimes(1);
    expect(callbacks).toHaveLength(1);

    // Before the rAF fires, a burst frame forces viewport to top -> guard restores it.
    term.buffer.active.viewportY = 0;
    callbacks[0](0);
    expect(term.scrollToLine).toHaveBeenCalledTimes(1);
    expect(term.scrollToLine).toHaveBeenCalledWith(10);

    // Guard re-arms cleanly after firing (next burst schedules another rAF).
    term.buffer.active.viewportY = 20;
    ws.onmessage?.({ data: JSON.stringify({ type: "output", data: "next" }) });
    expect(rafSpy).toHaveBeenCalledTimes(2);

    // Pending rAF is cancelled on cleanup so it can't touch a disposed terminal.
    mgr.cleanup();
    expect(cancelSpy).toHaveBeenCalledWith(2);
  });

  it("Shift+Enter sends only \\n (not a second \\r from mobile beforeinput) — integrated with setupMobileEnterKey", async () => {
    const { setupMobileEnterKey } =
      await import("@/components/Terminal/hooks/mobile-enter");
    const refs = makeRefs();
    const term = fakeTerm();
    let dataHandler: ((data: string) => void) | undefined;
    term.onData = vi.fn((cb: (data: string) => void) => {
      dataHandler = cb;
    });
    let customKeyHandler:
      ((ev: KeyboardEvent) => boolean | undefined) | undefined;
    term.attachCustomKeyEventHandler = vi.fn(
      (h: (ev: KeyboardEvent) => boolean) => {
        customKeyHandler = h;
      }
    );
    createWebSocketConnection(
      term as never,
      { onConnectionStateChange: () => {}, onSetConnected: () => {} },
      refs.wsRef as never,
      refs.reconnectTimeoutRef as never,
      refs.reconnectDelayRef as never,
      refs.intentionalCloseRef as never,
      refs.endedRef as never
    );

    const textarea = document.createElement("textarea");
    document.body.appendChild(textarea);
    const ws = FakeWebSocket.instances[0];
    ws.readyState = FakeWebSocket.OPEN;
    textarea.addEventListener("keydown", (ev) => {
      // xterm calls the custom key handler and does NOT preventDefault itself
      // when it returns false — only the handler's own preventDefault stops
      // the browser default (beforeinput insertLineBreak + newline in textarea).
      customKeyHandler?.(ev);
    });
    // Exactly as terminal-init wires it: sendInput via term.input -> term.onData.
    const cleanupEnter = setupMobileEnterKey(textarea, (data) => {
      dataHandler?.(data);
    });

    const kd = new KeyboardEvent("keydown", {
      key: "Enter",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    textarea.dispatchEvent(kd);
    if (!kd.defaultPrevented) {
      // Simulate browser default action for un-prevented Shift+Enter.
      const bi = new InputEvent("beforeinput", {
        inputType: "insertLineBreak",
        bubbles: true,
        cancelable: true,
      });
      textarea.dispatchEvent(bi);
      if (!bi.defaultPrevented) textarea.value += "\n";
    }

    const inputs = ws.sent
      .map((s) => JSON.parse(s))
      .filter((m) => m.type === "input")
      .map((m) => m.data);

    expect(inputs).toEqual(["\n"]); // exactly ONE newline, never an extra "\r"
    expect(textarea.value).toBe("");

    cleanupEnter();
    textarea.remove();
  });

  it("cancels/invalidates pending scroll-guard rAF on server reset, reconnect, and invalidatePending", () => {
    const refs = makeRefs();
    const callbacks: FrameRequestCallback[] = [];
    const rafSpy = vi
      .spyOn(window, "requestAnimationFrame")
      .mockImplementation((cb) => {
        callbacks.push(cb);
        return callbacks.length;
      });
    // Simulate a no-op cancelAnimationFrame (e.g. rAF already dequeued): the
    // generation guard alone must still prevent stale offsets applying.
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
    const onReset = vi.fn(() => {
      term.buffer.active.viewportY = 0;
    });
    const term = fakeTerm(); // viewportY = 10, baseY = 100 (mid-scroll)
    const mgr = createWebSocketConnection(
      term as never,
      { onConnectionStateChange: () => {}, onSetConnected: () => {}, onReset },
      refs.wsRef as never,
      refs.reconnectTimeoutRef as never,
      refs.reconnectDelayRef as never,
      refs.intentionalCloseRef as never,
      refs.endedRef as never
    );
    const ws = FakeWebSocket.instances[0];

    // 1. Server reset before rAF fires -> stale line 10 never restored.
    ws.onmessage?.({ data: JSON.stringify({ type: "output", data: "a" }) });
    expect(rafSpy).toHaveBeenCalledTimes(1);
    ws.onmessage?.({ data: JSON.stringify({ type: "reset" }) });
    expect(onReset).toHaveBeenCalledTimes(1);
    term.buffer.active.viewportY = 0;
    callbacks[0](0);
    expect(term.scrollToLine).not.toHaveBeenCalled();

    // 2. Session-switch / explicit invalidation before rAF fires.
    term.buffer.active.viewportY = 42;
    ws.onmessage?.({ data: JSON.stringify({ type: "output", data: "b" }) });
    expect(rafSpy).toHaveBeenCalledTimes(2);
    mgr.invalidatePending?.();
    term.buffer.active.viewportY = 0;
    callbacks[1](0);
    expect(term.scrollToLine).not.toHaveBeenCalled();

    // 3. Reconnect before rAF fires.
    term.buffer.active.viewportY = 55;
    ws.onmessage?.({ data: JSON.stringify({ type: "output", data: "c" }) });
    expect(rafSpy).toHaveBeenCalledTimes(3);
    mgr.reconnect();
    const ws2 = FakeWebSocket.instances[1];
    term.buffer.active.viewportY = 0;
    callbacks[2](0);
    expect(term.scrollToLine).not.toHaveBeenCalled();

    // Sanity: a post-reconnect burst on the NEW socket still guards normally.
    term.buffer.active.viewportY = 30;
    ws2.onmessage?.({ data: JSON.stringify({ type: "output", data: "d" }) });
    expect(rafSpy).toHaveBeenCalledTimes(4);
    term.buffer.active.viewportY = 0;
    callbacks[3](0);
    expect(term.scrollToLine).toHaveBeenCalledTimes(1);
    expect(term.scrollToLine).toHaveBeenCalledWith(30);
  });

  it("Shift+Enter never overtakes active IME composition (isComposing or keyCode 229)", () => {
    const refs = makeRefs();
    const term = fakeTerm();
    let customKeyHandler: ((ev: KeyboardEvent) => boolean) | undefined;
    term.attachCustomKeyEventHandler = vi.fn(
      (h: (ev: KeyboardEvent) => boolean) => {
        customKeyHandler = h;
      }
    );
    createWebSocketConnection(
      term as never,
      { onConnectionStateChange: () => {}, onSetConnected: () => {} },
      refs.wsRef as never,
      refs.reconnectTimeoutRef as never,
      refs.reconnectDelayRef as never,
      refs.intentionalCloseRef as never,
      refs.endedRef as never
    );
    const ws = FakeWebSocket.instances[0];
    ws.readyState = FakeWebSocket.OPEN;

    const isComposingEv = {
      type: "keydown",
      key: "Enter",
      shiftKey: true,
      isComposing: true,
      keyCode: 13,
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent;
    expect(customKeyHandler?.(isComposingEv)).toBe(true);
    expect(isComposingEv.preventDefault).not.toHaveBeenCalled();

    const key229Ev = {
      type: "keydown",
      key: "Enter",
      shiftKey: true,
      isComposing: false,
      keyCode: 229,
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent;
    expect(customKeyHandler?.(key229Ev)).toBe(true);
    expect(key229Ev.preventDefault).not.toHaveBeenCalled();
    expect(ws.sent).toEqual([]); // nothing sent ahead of IME commit

    // Composition finished: hardware Shift+Enter still sends \n once.
    const normalEv = {
      type: "keydown",
      key: "Enter",
      shiftKey: true,
      isComposing: false,
      keyCode: 13,
      preventDefault: vi.fn(),
    } as unknown as KeyboardEvent;
    expect(customKeyHandler?.(normalEv)).toBe(false);
    expect(normalEv.preventDefault).toHaveBeenCalledTimes(1);
    expect(ws.sent.map((s) => JSON.parse(s))).toEqual([
      { type: "input", data: "\n" },
    ]);
  });
});
