// @vitest-environment jsdom
/**
 * Explicit touch no-selection acceptance assertion for docs/acceptance.md
 * line 68 ("Touch scroll simulation changes terminal viewport scroll without
 * sending input or selecting text unexpectedly").
 *
 * The existing real touch suite (terminal-touch-scroll-acceptance.test.tsx)
 * verifies viewport scroll changes, inline `user-select: none` styling, and
 * zero WS `input` frames, but never explicitly asserts `term.hasSelection()` /
 * `term.getSelection()` / DOM window selection after touch drags over text.
 *
 * Uses REAL xterm via real createTerminal inside real `useTerminalConnection`
 * with REAL `setupTouchScroll` (unmocked) and real `useTerminalGestures` against
 * a fake WebSocket.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup as rtlCleanup } from "@testing-library/react";
import type { RefObject } from "react";
import type { Terminal as XTerm } from "@xterm/xterm";
import { useTerminalConnection } from "@/components/Terminal/hooks/useTerminalConnection";
import { useTerminalGestures } from "@/components/Terminal/hooks/useTerminalGestures";

vi.mock("@/components/Terminal/hooks/terminal-renderer", () => ({
  loadRenderer: vi.fn(() => "canvas"),
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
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
  send(data: string): void {
    this.sent.push(String(data));
  }
  close(): void {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
  simulateOpen(): void {
    if (this.readyState !== FakeWebSocket.CONNECTING) return;
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
}

function inputFrames(ws: FakeWebSocket): string[] {
  return ws.sent
    .map((raw) => JSON.parse(raw) as { type?: string; data?: string })
    .filter((f) => f.type === "input")
    .map((f) => f.data ?? "");
}

interface TouchPoint {
  clientX: number;
  clientY: number;
  identifier?: number;
}

function fireTouch(
  target: HTMLElement,
  type: "touchstart" | "touchmove" | "touchend" | "touchcancel",
  points: TouchPoint[]
): TouchEvent {
  const ev = new Event(type, {
    bubbles: true,
    cancelable: type !== "touchend",
  }) as TouchEvent;
  const touches = points.map(
    (p, i) =>
      ({
        identifier: p.identifier ?? i + 1,
        target,
        clientX: p.clientX,
        clientY: p.clientY,
        pageX: p.clientX,
        pageY: p.clientY,
        screenX: p.clientX,
        screenY: p.clientY,
        radiusX: 1,
        radiusY: 1,
        rotationAngle: 0,
        force: 1,
      }) as Touch
  );
  Object.defineProperty(ev, "touches", { value: touches });
  Object.defineProperty(ev, "targetTouches", { value: touches });
  Object.defineProperty(ev, "changedTouches", { value: touches });
  target.dispatchEvent(ev);
  return ev;
}

describe("touch scroll never selects text unexpectedly (real xterm + touch-scroll + fake WS)", () => {
  let origWebSocket: typeof WebSocket;
  let origMatchMedia: typeof window.matchMedia;
  let origResizeObserver: typeof ResizeObserver | undefined;
  const containers: HTMLElement[] = [];

  beforeEach(() => {
    vi.useFakeTimers();
    FakeWebSocket.instances = [];
    origWebSocket = globalThis.WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    origMatchMedia = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    })) as unknown as typeof window.matchMedia;
    origResizeObserver = globalThis.ResizeObserver;
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("xterm-char-measure-element")
          ? 288
          : 800;
      }
    );
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("xterm-char-measure-element") ? 18 : 480;
      }
    );
  });

  afterEach(() => {
    act(() => {
      for (let i = 0; i < 30; i++) vi.advanceTimersByTime(50);
    });
    rtlCleanup();
    act(() => {
      for (let i = 0; i < 30; i++) vi.advanceTimersByTime(50);
    });
    vi.useRealTimers();
    vi.restoreAllMocks();
    globalThis.WebSocket = origWebSocket;
    window.matchMedia = origMatchMedia;
    if (origResizeObserver) globalThis.ResizeObserver = origResizeObserver;
    else delete (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    for (const c of containers.splice(0)) c.remove();
  });

  async function seedScrollback(term: XTerm): Promise<void> {
    const text = Array.from(
      { length: 200 },
      (_, i) => `line-${i + 1} alpha bravo charlie delta echo foxtrot`
    ).join("\r\n");
    await act(async () => {
      term.write(text + "\r\n");
      for (let i = 0; i < 20; i++) {
        vi.advanceTimersByTime(50);
        await Promise.resolve();
      }
      term.scrollToBottom();
      vi.advanceTimersByTime(100);
    });
    expect(term.buffer.active.baseY).toBeGreaterThan(50);
    expect(term.buffer.active.viewportY).toBe(term.buffer.active.baseY);
  }

  it("multi-step touch drags (with slight horizontal drift) over scrollback text scroll the viewport, send zero WS input frames, and leave BOTH xterm and DOM selections empty", async () => {
    const container = document.createElement("div");
    container.style.width = "800px";
    container.style.height = "480px";
    document.body.appendChild(container);
    containers.push(container);
    const terminalRef: RefObject<HTMLDivElement | null> = {
      current: container,
    };

    const hook = renderHook(() => {
      const conn = useTerminalConnection({
        terminalRef,
        isMobile: true,
        theme: "dark",
        selectMode: false,
      });
      useTerminalGestures({
        terminalRef,
        xtermRef: conn.xtermRef,
        enabled: true,
        sendInput: conn.sendInput,
        triggerResize: conn.triggerResize,
      });
      return conn;
    });

    act(() => {
      vi.advanceTimersByTime(100);
    });
    const ws = FakeWebSocket.instances[0];
    act(() => {
      ws.simulateOpen();
      vi.advanceTimersByTime(50);
    });
    const term = hook.result.current.xtermRef.current;
    if (!term) throw new Error("xterm was not created");

    await seedScrollback(term);
    term.clearSelection();
    window.getSelection()?.removeAllRanges();
    expect(term.hasSelection()).toBe(false);

    const selectSpy = vi.spyOn(term, "select");
    const selectAllSpy = vi.spyOn(term, "selectAll");
    const screen = container.querySelector(".xterm-screen") as HTMLElement;
    expect(screen).toBeTruthy();
    expect(screen.style.userSelect).toBe("none");

    // Target inner row content where possible so touch bubbles up from text nodes.
    const rowsEl = screen.querySelector(".xterm-rows") as HTMLElement | null;
    const touchTarget =
      (rowsEl?.firstElementChild as HTMLElement | null) ?? rowsEl ?? screen;

    const assertNoSelectionOrInput = () => {
      expect(term.hasSelection()).toBe(false);
      expect(term.getSelection()).toBe("");
      expect(selectSpy).not.toHaveBeenCalled();
      expect(selectAllSpy).not.toHaveBeenCalled();
      expect(window.getSelection()?.toString() ?? "").toBe("");
      expect(inputFrames(ws)).toEqual([]);
    };

    // 1) Finger DOWN drag (scroll up into scrollback): start over line text at
    //    x=40, y=120, move down 90px in small realistic steps with <=6px drift.
    const yStart = term.buffer.active.viewportY;
    act(() => {
      fireTouch(touchTarget, "touchstart", [
        { clientX: 40, clientY: 120, identifier: 1 },
      ]);
      const steps = [
        [41, 132],
        [44, 148],
        [42, 168],
        [39, 192],
        [40, 214],
      ];
      for (const [x, y] of steps) {
        fireTouch(touchTarget, "touchmove", [
          { clientX: x, clientY: y, identifier: 1 },
        ]);
        vi.advanceTimersByTime(16); // fast flick well under 400ms long-press
      }
      fireTouch(touchTarget, "touchend", []);
      vi.advanceTimersByTime(500);
    });

    expect(term.buffer.active.viewportY).toBeLessThan(yStart);
    assertNoSelectionOrInput();

    // 2) Finger UP drag (scroll back down toward bottom): from y=220 to y=120.
    const yAfterUp = term.buffer.active.viewportY;
    act(() => {
      fireTouch(touchTarget, "touchstart", [
        { clientX: 120, clientY: 220, identifier: 2 },
      ]);
      const steps = [
        [121, 204],
        [124, 186],
        [125, 164],
        [119, 142],
        [118, 120],
      ];
      for (const [x, y] of steps) {
        fireTouch(touchTarget, "touchmove", [
          { clientX: x, clientY: y, identifier: 2 },
        ]);
        vi.advanceTimersByTime(16);
      }
      fireTouch(touchTarget, "touchend", []);
      vi.advanceTimersByTime(500);
    });

    expect(term.buffer.active.viewportY).toBeGreaterThan(yAfterUp);
    assertNoSelectionOrInput();
  });
});
