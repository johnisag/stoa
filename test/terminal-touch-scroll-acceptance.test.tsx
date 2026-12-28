// @vitest-environment jsdom
/**
 * Touch-scroll lifecycle & acceptance suite for `touch-scroll.ts` wired into
 * `useTerminalConnection` (`isMobile` breakpoint crossings at 768px).
 *
 * Uses REAL xterm via `createTerminal` (DOM renderer; GPU `loadRenderer` stubbed
 * per AGENTS.md), the REAL `setupTouchScroll` (NOT mocked), REAL `createWebSocketConnection`
 * and `useTerminalGestures` against a `FakeWebSocket`. No agent binaries, tmux,
 * node-pty, or network are involved.
 *
 * Regression locked here:
 *  - Previously `setupTouchScroll` ran only once inside the mount effect's `init()`,
 *    so desktop -> mobile never attached touch-scroll, and mobile -> desktop left
 *    touch listeners + inline `user-select: none` / `touch-action: none` /
 *    `overflow-y: hidden` behind. Cleanup also never restored prior inline styles.
 *  - The fix must re-sync touch-scroll on `isMobile` changes WITHOUT re-creating
 *    the xterm instance or WebSocket, stacking duplicate listeners, or breaking
 *    normal-buffer scroll, mouse-protocol reporting, select mode, or multi-touch.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, cleanup as rtlCleanup } from "@testing-library/react";
import type { RefObject } from "react";
import type { Terminal as XTerm } from "@xterm/xterm";
import { useTerminalConnection } from "@/components/Terminal/hooks/useTerminalConnection";
import { useTerminalGestures } from "@/components/Terminal/hooks/useTerminalGestures";
import { setupTouchScroll } from "@/components/Terminal/hooks/touch-scroll";

vi.mock("@/components/Terminal/hooks/terminal-renderer", () => ({
  loadRenderer: vi.fn(() => "canvas"),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

// ---------------------------------------------------------------------------
// Fake WebSocket + environment shims
// ---------------------------------------------------------------------------

class FakeWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: ((ev?: unknown) => void) | null = null;
  onerror: (() => void) | null = null;
  sent: string[] = [];

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(data: string) {
    this.sent.push(data);
  }
  close(_code?: number, _reason?: string) {
    if (this.readyState === FakeWebSocket.CLOSED) return;
    this.readyState = FakeWebSocket.CLOSED;
    this.onclose?.();
  }
  simulateOpen() {
    if (this.readyState !== FakeWebSocket.CONNECTING) return;
    this.readyState = FakeWebSocket.OPEN;
    this.onopen?.();
  }
}

class StubResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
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

/**
 * One-finger vertical drag starting at (x, fromY) and ending at (x, toY).
 * `touchend` leaves 0 fingers on screen.
 */
function dragFinger(
  screen: HTMLElement,
  fromY: number,
  toY: number,
  x = 100
): void {
  act(() => {
    fireTouch(screen, "touchstart", [{ clientX: x, clientY: fromY }]);
    fireTouch(screen, "touchmove", [{ clientX: x, clientY: toY }]);
    fireTouch(screen, "touchend", []);
    // Flush smooth-scroll rAF animation frames (smoothScrollDuration = 100ms).
    vi.advanceTimersByTime(400);
  });
}

function wheelSpyOn(term: XTerm) {
  const deltas: number[] = [];
  const events: WheelEvent[] = [];
  const handler = (e: Event) => {
    const w = e as WheelEvent;
    deltas.push(w.deltaY);
    events.push(w);
  };
  // Capture on the xterm root so downstream stopPropagation in xterm's viewport
  // handler (or mouse protocol handler) never hides an emitted wheel from us.
  term.element!.addEventListener("wheel", handler, { capture: true });
  return {
    deltas,
    events,
    dispose: () => term.element?.removeEventListener("wheel", handler, true),
  };
}

interface HarnessProps {
  isMobile: boolean;
  selectMode?: boolean;
  withGestures?: boolean;
}

describe("terminal touch-scroll acceptance (real xterm + createTerminal + fake WS)", () => {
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
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver =
      StubResizeObserver;

    // jsdom performs no layout; give the char-measure element realistic metrics
    // so xterm computes non-zero cell/canvas dimensions and real viewport scroll
    // math (scrollHeight vs canvas height) works end to end.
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
    // Drain xterm render / smooth-scroll rAF callbacks before and after unmount
    // so vscode's module-level NEXT_QUEUE + animFrameRequested flag never stays
    // stuck when fake timers are torn down at the end of the test.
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

  function makeContainer(): HTMLDivElement {
    const el = document.createElement("div");
    el.style.width = "800px";
    el.style.height = "480px";
    document.body.appendChild(el);
    containers.push(el);
    return el;
  }

  function renderConnection(
    container: HTMLDivElement,
    initialProps: HarnessProps
  ) {
    const terminalRef: RefObject<HTMLDivElement | null> = {
      current: container,
    };
    const utils = renderHook(
      (props: HarnessProps) => {
        const conn = useTerminalConnection({
          terminalRef,
          isMobile: props.isMobile,
          theme: "dark",
          selectMode: props.selectMode ?? false,
        });
        useTerminalGestures({
          terminalRef,
          xtermRef: conn.xtermRef,
          enabled: Boolean(
            props.withGestures && props.isMobile && !props.selectMode
          ),
          sendInput: conn.sendInput,
          triggerResize: conn.triggerResize,
        });
        return conn;
      },
      { initialProps }
    );

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(FakeWebSocket.instances.length).toBe(1);
    const ws = FakeWebSocket.instances[0];
    act(() => {
      ws.simulateOpen();
      vi.advanceTimersByTime(50);
    });
    const term = utils.result.current.xtermRef.current;
    if (!term) throw new Error("xterm was not created");
    return { ...utils, term, ws };
  }

  async function seedScrollback(term: XTerm, lines = 200): Promise<void> {
    const text = Array.from(
      { length: lines },
      (_, i) => `scrollback line ${i + 1}\r\n`
    ).join("");
    await act(async () => {
      term.write(text);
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

  function screenEl(container: HTMLElement): HTMLElement {
    const el = container.querySelector(".xterm-screen");
    if (!el) throw new Error(".xterm-screen not found");
    return el as HTMLElement;
  }

  function viewportEl(container: HTMLElement): HTMLElement {
    const el = container.querySelector(".xterm-viewport");
    if (!el) throw new Error(".xterm-viewport not found");
    return el as HTMLElement;
  }

  function webkitUserSelect(el: HTMLElement): string {
    return (
      (el.style as CSSStyleDeclaration & { webkitUserSelect?: string })
        .webkitUserSelect ?? ""
    );
  }

  it("mobile touch drag in normal buffer drives real viewport wheel + scroll with zero input frames", async () => {
    const container = makeContainer();
    const { term, ws } = renderConnection(container, { isMobile: true });
    await seedScrollback(term);
    ws.sent = [];

    const screen = screenEl(container);
    const viewport = viewportEl(container);
    const wheel = wheelSpyOn(term);
    const scrollEvents: number[] = [];
    const sub = term.onScroll((y) => scrollEvents.push(y));

    // Pre-condition: mobile inline overrides active.
    expect(screen.style.touchAction).toBe("none");
    expect(screen.style.userSelect).toBe("none");
    expect(viewport.style.overflowY).toBe("hidden");
    expect(viewport.style.touchAction).toBe("none");

    // Finger DOWN (y: 200 -> 240): wheel deltaY negative -> scroll UP away from bottom.
    const startViewportY = term.buffer.active.viewportY;
    dragFinger(screen, 200, 240);
    const scrolledUpY = term.buffer.active.viewportY;

    expect(wheel.deltas.length).toBeGreaterThan(0);
    expect(wheel.deltas.every((d) => d < 0)).toBe(true);
    // Viewport wheel pipeline (SmoothScrollableElement) consumed the events.
    expect(wheel.events.every((e) => e.defaultPrevented)).toBe(true);
    expect(scrollEvents.length).toBeGreaterThan(0);
    expect(scrolledUpY).toBeLessThan(startViewportY);

    wheel.deltas.length = 0;
    wheel.events.length = 0;

    // Finger UP (y: 240 -> 200): wheel deltaY positive -> scroll DOWN toward bottom.
    dragFinger(screen, 240, 200);
    expect(wheel.deltas.length).toBeGreaterThan(0);
    expect(wheel.deltas.every((d) => d > 0)).toBe(true);
    expect(term.buffer.active.viewportY).toBeGreaterThan(scrolledUpY);

    // Normal-buffer touch scroll never sent terminal input over the socket.
    expect(inputFrames(ws)).toEqual([]);

    wheel.dispose();
    sub.dispose();
  });

  it("starts desktop with no touch-scroll; desktop -> mobile attaches on live xterm without touching terminal or WebSocket", async () => {
    const container = makeContainer();
    const { term, ws, rerender, result } = renderConnection(container, {
      isMobile: false,
    });
    await seedScrollback(term);
    ws.sent = [];

    const screen = screenEl(container);
    const viewport = viewportEl(container);
    const wheel = wheelSpyOn(term);

    // Desktop: no touch overrides, touch drag emits no synthetic wheel.
    expect(screen.style.touchAction).not.toBe("none");
    expect(viewport.style.overflowY).not.toBe("hidden");
    const desktopStartY = term.buffer.active.viewportY;
    dragFinger(screen, 200, 260);
    expect(wheel.deltas).toEqual([]);
    expect(term.buffer.active.viewportY).toBe(desktopStartY);

    // Cross 768px breakpoint to mobile.
    rerender({ isMobile: true });
    act(() => {
      vi.advanceTimersByTime(100);
    });

    expect(result.current.xtermRef.current).toBe(term);
    expect(ws.readyState).toBe(FakeWebSocket.OPEN);
    expect(FakeWebSocket.instances.length).toBe(1);
    expect(screen.style.touchAction).toBe("none");
    expect(screen.style.userSelect).toBe("none");
    expect(webkitUserSelect(screen)).toBe("none");
    expect(viewport.style.overflowY).toBe("hidden");

    dragFinger(screen, 200, 240);
    expect(wheel.deltas.length).toBeGreaterThan(0);
    expect(wheel.deltas.every((d) => d < 0)).toBe(true);
    expect(term.buffer.active.viewportY).toBeLessThan(desktopStartY);
    expect(inputFrames(ws)).toEqual([]);
    expect(FakeWebSocket.instances.length).toBe(1);
    wheel.dispose();
  });

  it("mobile -> desktop detaches listeners and restores prior custom inline styles across repeated cycles", async () => {
    const container = makeContainer();
    const { term, ws, rerender, result } = renderConnection(container, {
      isMobile: true,
    });
    await seedScrollback(term);
    ws.sent = [];

    const screen = screenEl(container);
    const viewport = viewportEl(container);
    const scrollable = container.querySelector(
      ".xterm-scrollable-element"
    ) as HTMLElement | null;
    expect(scrollable).toBeTruthy();

    // Seed custom inline values while mobile overrides are active? No — seed via
    // desktop state so the NEXT mobile attach snapshots these exact values.
    rerender({ isMobile: false });
    act(() => {
      vi.advanceTimersByTime(100);
    });

    // Verify initial mobile->desktop cleanup already removed overrides.
    expect(screen.style.touchAction).toBe("");
    expect(screen.style.userSelect).toBe("");
    expect(webkitUserSelect(screen)).toBe("");
    expect(viewport.style.overflowY).toBe("");
    expect(viewport.style.touchAction).toBe("");

    screen.style.touchAction = "pan-y";
    screen.style.userSelect = "text";
    (
      screen.style as CSSStyleDeclaration & { webkitUserSelect?: string }
    ).webkitUserSelect = "text";
    viewport.style.touchAction = "auto";
    viewport.style.overflowY = "scroll";
    if (scrollable) scrollable.style.touchAction = "manipulation";
    const canvas = document.createElement("canvas");
    canvas.style.touchAction = "pan-x";
    screen.appendChild(canvas);

    const wheel = wheelSpyOn(term);

    for (let cycle = 0; cycle < 3; cycle++) {
      rerender({ isMobile: true });
      act(() => {
        vi.advanceTimersByTime(50);
      });
      expect(screen.style.touchAction).toBe("none");
      expect(viewport.style.overflowY).toBe("hidden");
      expect(canvas.style.touchAction).toBe("none");

      // A single 40px upward finger move = 2 accumulator steps = EXACTLY 2 wheels.
      // Stacked duplicate listeners would multiply this count (4, 6, ...).
      wheel.deltas.length = 0;
      wheel.events.length = 0;
      act(() => {
        fireTouch(screen, "touchstart", [{ clientX: 100, clientY: 300 }]);
        fireTouch(screen, "touchmove", [{ clientX: 100, clientY: 260 }]);
        fireTouch(screen, "touchend", []);
        vi.advanceTimersByTime(200);
      });
      expect(wheel.deltas).toEqual([100, 100]);

      rerender({ isMobile: false });
      act(() => {
        vi.advanceTimersByTime(50);
      });

      // Exact prior inline styles restored (not clobbered to "" or left "none").
      expect(screen.style.touchAction).toBe("pan-y");
      expect(screen.style.userSelect).toBe("text");
      expect(webkitUserSelect(screen)).toBe("text");
      expect(viewport.style.touchAction).toBe("auto");
      expect(viewport.style.overflowY).toBe("scroll");
      if (scrollable) expect(scrollable.style.touchAction).toBe("manipulation");
      expect(canvas.style.touchAction).toBe("pan-x");

      // No touch listeners left on desktop.
      wheel.deltas.length = 0;
      const yBefore = term.buffer.active.viewportY;
      dragFinger(screen, 300, 200);
      expect(wheel.deltas).toEqual([]);
      expect(term.buffer.active.viewportY).toBe(yBefore);
    }

    // One xterm and one WebSocket across all 3 breakpoint round-trips.
    expect(result.current.xtermRef.current).toBe(term);
    expect(term.buffer.active.baseY).toBeGreaterThan(50);
    expect(FakeWebSocket.instances.length).toBe(1);
    expect(ws.readyState).toBe(FakeWebSocket.OPEN);
    expect(inputFrames(ws)).toEqual([]);
    wheel.dispose();
  });

  it("does not stack listeners on repeated renders with isMobile=true and unmounts cleanly restoring styles", async () => {
    const container = makeContainer();
    const { term, ws, rerender, unmount } = renderConnection(container, {
      isMobile: true,
      selectMode: false,
    });
    await seedScrollback(term);
    ws.sent = [];

    const screen = screenEl(container);
    const viewport = viewportEl(container);

    // Re-render repeatedly with same isMobile (e.g. selectMode toggles / parent renders).
    rerender({ isMobile: true, selectMode: false });
    rerender({ isMobile: true, selectMode: false });

    const wheel = wheelSpyOn(term);
    const yBefore = term.buffer.active.viewportY;
    // Finger DOWN from bottom (y: 200 -> 240) = deltaY 40px = 2 steps of 20px =
    // EXACTLY 2 wheel events with deltaY = -100 (scroll up, consumed by viewport).
    act(() => {
      fireTouch(screen, "touchstart", [{ clientX: 100, clientY: 200 }]);
      fireTouch(screen, "touchmove", [{ clientX: 100, clientY: 240 }]);
      fireTouch(screen, "touchend", []);
      vi.advanceTimersByTime(400);
    });
    expect(wheel.deltas).toEqual([-100, -100]);
    expect(wheel.events.every((e) => e.defaultPrevented)).toBe(true);
    expect(term.buffer.active.viewportY).toBeLessThan(yBefore);

    // Unmount while mobile: listeners removed + inline styles restored on elements.
    unmount();
    expect(screen.style.touchAction).toBe("");
    expect(screen.style.userSelect).toBe("");
    expect(webkitUserSelect(screen)).toBe("");
    expect(viewport.style.overflowY).toBe("");
    expect(viewport.style.touchAction).toBe("");
    expect(ws.readyState).toBe(FakeWebSocket.CLOSED);

    wheel.deltas.length = 0;
    fireTouch(screen, "touchstart", [{ clientX: 100, clientY: 300 }]);
    fireTouch(screen, "touchmove", [{ clientX: 100, clientY: 260 }]);
    expect(wheel.deltas).toEqual([]);
    wheel.dispose();
  });

  it("respects selectMode (no wheel scroll while selecting, resumes after) on live mobile", async () => {
    const container = makeContainer();
    const { term, ws, rerender } = renderConnection(container, {
      isMobile: true,
      selectMode: false,
    });
    await seedScrollback(term);
    ws.sent = [];

    const screen = screenEl(container);
    const wheel = wheelSpyOn(term);

    rerender({ isMobile: true, selectMode: true });
    const yBeforeSelect = term.buffer.active.viewportY;
    dragFinger(screen, 200, 260);
    expect(wheel.deltas).toEqual([]);
    expect(term.buffer.active.viewportY).toBe(yBeforeSelect);
    expect(inputFrames(ws)).toEqual([]);

    rerender({ isMobile: true, selectMode: false });
    dragFinger(screen, 200, 260);
    expect(wheel.deltas.length).toBeGreaterThan(0);
    expect(term.buffer.active.viewportY).toBeLessThan(yBeforeSelect);
    expect(inputFrames(ws)).toEqual([]);
    wheel.dispose();
  });

  it("ignores multi-touch moves (pinch safety) and recovers cleanly after fingers lift", async () => {
    const container = makeContainer();
    const { term, ws } = renderConnection(container, { isMobile: true });
    await seedScrollback(term);
    ws.sent = [];

    const screen = screenEl(container);
    const wheel = wheelSpyOn(term);
    const yBefore = term.buffer.active.viewportY;

    // Two fingers down together -> move far: zero wheel events.
    fireTouch(screen, "touchstart", [
      { clientX: 100, clientY: 200, identifier: 1 },
      { clientX: 200, clientY: 200, identifier: 2 },
    ]);
    fireTouch(screen, "touchmove", [
      { clientX: 100, clientY: 280, identifier: 1 },
      { clientX: 200, clientY: 120, identifier: 2 },
    ]);
    expect(wheel.deltas).toEqual([]);

    // One finger lands, second joins -> move with 2 touches -> still zero wheels.
    fireTouch(screen, "touchend", []); // lift previous
    fireTouch(screen, "touchstart", [
      { clientX: 100, clientY: 300, identifier: 1 },
    ]);
    fireTouch(screen, "touchstart", [
      { clientX: 100, clientY: 300, identifier: 1 },
      { clientX: 150, clientY: 300, identifier: 2 },
    ]);
    fireTouch(screen, "touchmove", [
      { clientX: 100, clientY: 360, identifier: 1 },
      { clientX: 150, clientY: 360, identifier: 2 },
    ]);
    expect(wheel.deltas).toEqual([]);

    // Lift all fingers, then a fresh single-finger drag scrolls normally.
    fireTouch(screen, "touchend", []);
    dragFinger(screen, 200, 260);
    expect(wheel.deltas.length).toBeGreaterThan(0);
    expect(term.buffer.active.viewportY).not.toBe(yBefore);
    expect(inputFrames(ws)).toEqual([]);
    wheel.dispose();
  });

  it("outside toolbar finger-2 start/end latch: finger-1 moves during 2-finger phase and after finger-2 lifts outside emit no wheels or mouse input", async () => {
    const outside = document.createElement("button");
    outside.textContent = "toolbar";
    document.body.appendChild(outside);
    containers.push(outside);

    const container = makeContainer();
    const { term, ws } = renderConnection(container, { isMobile: true });
    await seedScrollback(term);
    const screen = screenEl(container);
    const wheel = wheelSpyOn(term);

    // --- Phase A: normal buffer (zero wheel burst, viewport stays put). ---
    // Finger 1 touches down on screen, moves slightly leaving a sub-step remainder.
    fireTouch(screen, "touchstart", [
      { clientX: 100, clientY: 200, identifier: 1 },
    ]);
    fireTouch(screen, "touchmove", [
      { clientX: 100, clientY: 227, identifier: 1 },
    ]);
    expect(wheel.deltas.length).toBeGreaterThan(0);

    // Finger 2 touches OUTSIDE `.xterm-screen` (on toolbar button): `.xterm-screen`
    // touchstart listener never runs.
    fireTouch(outside, "touchstart", [
      { clientX: 100, clientY: 227, identifier: 1 },
      { clientX: 200, clientY: 50, identifier: 2 },
    ]);
    // Finger 1 moves ON `.xterm-screen` during the 2-finger phase — finger 1's
    // touch target delivers touchmove with global touches.length === 2.
    act(() => {
      fireTouch(screen, "touchmove", [
        { clientX: 100, clientY: 280, identifier: 1 },
        { clientX: 200, clientY: 50, identifier: 2 },
      ]);
    });
    const wheelCountAfterTwoFingerMove = wheel.deltas.length;
    expect(wheelCountAfterTwoFingerMove).toBe(
      // Only the pre-multi-touch 27px move emitted (1 step = 1 wheel).
      1
    );
    // Let the initial valid wheel's smooth scroll finish before measuring the
    // post-lift stationary check below (no new wheels -> no further movement).
    act(() => {
      vi.advanceTimersByTime(400);
    });

    // Finger 2 lifts OUTSIDE on toolbar: `.xterm-screen` touchend never runs.
    fireTouch(outside, "touchend", [
      { clientX: 100, clientY: 280, identifier: 1 },
    ]);
    // Finger 1 keeps moving with only 1 touch now: stale anchor/lastY would
    // otherwise fire a huge wheel burst here. Latch must keep it inactive.
    const yBeforeOutsideTail = term.buffer.active.viewportY;
    act(() => {
      fireTouch(screen, "touchmove", [
        { clientX: 100, clientY: 10, identifier: 1 },
      ]);
      fireTouch(screen, "touchmove", [
        { clientX: 100, clientY: 400, identifier: 1 },
      ]);
      vi.advanceTimersByTime(200);
    });
    expect(wheel.deltas.length).toBe(wheelCountAfterTwoFingerMove);
    expect(term.buffer.active.viewportY).toBe(yBeforeOutsideTail);

    // Fresh single-finger gesture works again immediately afterward.
    dragFinger(screen, 200, 240);
    expect(wheel.deltas.length).toBeGreaterThan(wheelCountAfterTwoFingerMove);

    // --- Phase B: mouse protocol active (zero mouse-mode input frames). ---
    await act(async () => {
      term.write("\x1b[?1000h\x1b[?1006h");
      for (let i = 0; i < 10; i++) {
        vi.advanceTimersByTime(50);
        await Promise.resolve();
      }
    });

    fireTouch(screen, "touchstart", [
      { clientX: 100, clientY: 200, identifier: 11 },
    ]);
    ws.sent = []; // discard any attach/focus noise before multi-touch sequence
    fireTouch(outside, "touchstart", [
      { clientX: 100, clientY: 200, identifier: 11 },
      { clientX: 200, clientY: 50, identifier: 12 },
    ]);
    fireTouch(screen, "touchmove", [
      { clientX: 100, clientY: 320, identifier: 11 },
      { clientX: 200, clientY: 50, identifier: 12 },
    ]);
    fireTouch(outside, "touchend", [
      { clientX: 100, clientY: 320, identifier: 11 },
    ]);
    fireTouch(screen, "touchmove", [
      { clientX: 100, clientY: 20, identifier: 11 },
    ]);
    fireTouch(screen, "touchmove", [
      { clientX: 100, clientY: 360, identifier: 11 },
    ]);
    expect(inputFrames(ws)).toEqual([]);

    // Fresh single-finger gesture resumes reporting wheel escapes to the PTY.
    dragFinger(screen, 200, 240);
    expect(inputFrames(ws).length).toBeGreaterThan(0);

    wheel.dispose();
  });

  it("touchend with one remaining finger and touchcancel latch off until a fresh single-finger touchstart", async () => {
    const container = makeContainer();
    const { term, ws } = renderConnection(container, { isMobile: true });
    await seedScrollback(term);
    ws.sent = [];
    const screen = screenEl(container);
    const wheel = wheelSpyOn(term);
    const yBottom = term.buffer.active.viewportY;

    // Finger 1 starts scrolling, finger 2 joins on screen, finger 2 lifts with
    // finger 1 STILL on screen -> touchend carries touches.length === 1.
    fireTouch(screen, "touchstart", [
      { clientX: 100, clientY: 200, identifier: 1 },
    ]);
    fireTouch(screen, "touchstart", [
      { clientX: 100, clientY: 200, identifier: 1 },
      { clientX: 160, clientY: 200, identifier: 2 },
    ]);
    fireTouch(screen, "touchend", [
      { clientX: 100, clientY: 210, identifier: 1 },
    ]);
    expect(wheel.deltas).toEqual([]);

    // Remaining finger 1 moves around by a lot with 1 touch — must not scroll.
    const yBeforeTail = term.buffer.active.viewportY;
    fireTouch(screen, "touchmove", [
      { clientX: 100, clientY: 380, identifier: 1 },
    ]);
    fireTouch(screen, "touchmove", [
      { clientX: 100, clientY: 120, identifier: 1 },
    ]);
    expect(wheel.deltas).toEqual([]);
    expect(term.buffer.active.viewportY).toBe(yBeforeTail);

    // touchcancel mid-single-finger gesture also invalidates until fresh start.
    fireTouch(screen, "touchstart", [
      { clientX: 100, clientY: 200, identifier: 21 },
    ]);
    fireTouch(screen, "touchcancel", []);
    fireTouch(screen, "touchmove", [
      { clientX: 100, clientY: 300, identifier: 21 },
    ]);
    expect(wheel.deltas).toEqual([]);
    expect(term.buffer.active.viewportY).toBe(yBeforeTail);

    // Fresh one-finger drag scrolls normally again, zero input frames.
    dragFinger(screen, 200, 240);
    expect(wheel.deltas.length).toBeGreaterThan(0);
    expect(term.buffer.active.viewportY).toBeLessThan(yBottom);
    expect(inputFrames(ws)).toEqual([]);
    wheel.dispose();
  });

  it("preserves mouse-protocol reporting: touch drag emits wheel escape sequences via input, not viewport scroll", async () => {
    const container = makeContainer();
    const { term, ws } = renderConnection(container, { isMobile: true });
    await seedScrollback(term);

    // Enable VT200 mouse tracking (1000) + SGR encoding (1006), as tmux/TUI apps do.
    await act(async () => {
      term.write("\x1b[?1000h\x1b[?1006h");
      for (let i = 0; i < 10; i++) {
        vi.advanceTimersByTime(50);
        await Promise.resolve();
      }
    });

    const screen = screenEl(container);
    ws.sent = [];
    const yBefore = term.buffer.active.viewportY;

    dragFinger(screen, 200, 240); // finger down -> wheel up -> button 64

    const inputs = inputFrames(ws);
    expect(inputs.length).toBeGreaterThan(0);
    const joined = inputs.join("");
    expect(joined).toMatch(/\x1b\[</);
    // Mouse protocol owns wheel: local viewport position must NOT change.
    expect(term.buffer.active.viewportY).toBe(yBefore);

    // Disable mouse protocol -> normal local viewport scrolling returns.
    await act(async () => {
      term.write("\x1b[?1000l\x1b[?1006l");
      for (let i = 0; i < 10; i++) {
        vi.advanceTimersByTime(50);
        await Promise.resolve();
      }
    });
    ws.sent = [];
    const wheel = wheelSpyOn(term);
    dragFinger(screen, 200, 240);
    expect(wheel.deltas.length).toBeGreaterThan(0);
    expect(wheel.deltas.every((d) => d < 0)).toBe(true);
    expect(term.buffer.active.viewportY).toBeLessThan(yBefore);
    expect(inputFrames(ws)).toEqual([]);
    wheel.dispose();
  });

  it("coexists with real useTerminalGestures: fast finger drag scrolls with zero input frames", async () => {
    const container = makeContainer();
    const { term, ws } = renderConnection(container, {
      isMobile: true,
      withGestures: true,
    });
    await seedScrollback(term);
    ws.sent = [];

    const screen = screenEl(container);
    const yBefore = term.buffer.active.viewportY;
    // Quick flick past 8px slop well before LONG_PRESS_MS (400ms): gesture layer
    // hands off to scroll phase without swallowing; touch-scroll emits wheel.
    dragFinger(screen, 200, 160); // finger up 40px -> scroll down (already at bottom)
    expect(term.buffer.active.viewportY).toBe(yBefore); // stays at bottom

    // Scroll up from bottom via finger-down drag.
    dragFinger(screen, 160, 240);
    expect(term.buffer.active.viewportY).toBeLessThan(yBefore);
    // Gesture layer emitted no cursor keys / taps during scroll.
    expect(inputFrames(ws)).toEqual([]);
  });

  it("setupTouchScroll is directly idempotent-safe on cleanup and cancels pending screen-retry timer", () => {
    const el = document.createElement("div");
    document.body.appendChild(el);
    containers.push(el);

    // Fake term with element lacking .xterm-screen initially -> retry scheduled.
    const fakeTerm = { element: el } as unknown as XTerm;
    const selectModeRef = { current: false };
    const cleanup = setupTouchScroll({
      term: fakeTerm,
      selectModeRef,
      isMobile: true,
    });

    // Clean up BEFORE the 50ms retry finds a screen; double cleanup also safe.
    cleanup();
    cleanup();

    const lateScreen = document.createElement("div");
    lateScreen.className = "xterm-screen";
    el.appendChild(lateScreen);
    act(() => {
      vi.advanceTimersByTime(300);
    });

    expect(lateScreen.style.touchAction).toBe("");
    expect(lateScreen.style.userSelect).toBe("");
    const wheel = vi.fn();
    lateScreen.addEventListener("wheel", wheel);
    fireTouch(lateScreen, "touchstart", [{ clientX: 10, clientY: 100 }]);
    fireTouch(lateScreen, "touchmove", [{ clientX: 10, clientY: 200 }]);
    fireTouch(lateScreen, "touchend", []);
    expect(wheel).not.toHaveBeenCalled();
  });
});
