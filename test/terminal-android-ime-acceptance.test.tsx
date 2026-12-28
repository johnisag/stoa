// @vitest-environment jsdom
/**
 * Android IME acceptance suite for the mobile terminal input pipeline.
 *
 * Exercises cross-cutting sequences across `mobile-enter.ts`, real xterm's
 * `CompositionHelper`/`Clipboard` pipeline (`createTerminal` / `term.input` /
 * `term.paste` / `term.onData`), and the mounted `<Terminal />` component
 * (real `useTerminalConnection`, real `useViewport`, real `websocket-connection`
 * wired to a `FakeWebSocket`). Only the GPU renderer (`loadRenderer`), resize /
 * touch / gesture plumbing, and presentational overlays are stubbed — no agent
 * binaries, tmux, node-pty, or network are involved.
 *
 * Coverage by acceptance area:
 *   1. Composition spanning paste (native paste over active preedit, paste in
 *      the same task as compositionend, toolbar `term.paste` spanning
 *      composition, and clean follow-on composition + Enter).
 *   2. Composition not committing prematurely (multi-step compositionupdate /
 *      insertCompositionText never leak preedit to the PTY; soft Enter while
 *      composing defers CR and never commits preedit early).
 *   3. Enter behavior during vs after composition (during -> text then single
 *      CR, never LF; after -> immediate CR, rapid repeats never deduped;
 *      non-cancelable newline paths leave clean follow-up input).
 *   4. Mobile clipboard/paste not duplicating input (native plain-text paste
 *      plus Chromium default insertFromPaste, bracketed multi-line paste as a
 *      single paste block, image+text paste suppression, mobile toolbar Paste
 *      button and imperative paste routing via bracketed paste once).
 *   5. Input listener rotation not duplicating sockets/handlers (repeated
 *      crossings of the 768px breakpoint on `<Terminal />` keep ONE socket and
 *      ONE xterm textarea; updateTerminalForMobile toggles never stack
 *      listeners; rotation mid-composition keeps composition/CR ordering).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act } from "@testing-library/react";
import type { Ref } from "react";
import {
  createTerminal,
  updateTerminalForMobile,
  type TerminalInstance,
} from "@/components/Terminal/hooks/terminal-init";
import { setupMobileEnterKey } from "@/components/Terminal/hooks/mobile-enter";

vi.mock("@/components/Terminal/hooks/terminal-renderer", () => ({
  loadRenderer: vi.fn(() => "canvas"),
}));

// Isolate the terminal DOM/WS pipeline from ResizeObserver/media-query loops and
// touch gesture recognizers; rotation is driven explicitly via window.innerWidth
// + resize events or updateTerminalForMobile calls.
vi.mock("@/components/Terminal/hooks/resize-handlers", () => ({
  setupResizeHandlers: vi.fn(() => vi.fn()),
}));
vi.mock("@/components/Terminal/hooks/touch-scroll", () => ({
  setupTouchScroll: vi.fn(() => vi.fn()),
}));
vi.mock("@/components/Terminal/hooks/useTerminalGestures", () => ({
  useTerminalGestures: vi.fn(),
}));
vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));
vi.mock("@/components/Terminal/SearchBar", () => ({ SearchBar: () => null }));
vi.mock("@/components/Terminal/ScrollToBottomButton", () => ({
  ScrollToBottomButton: () => null,
}));
vi.mock("@/components/Terminal/CommandBlockHeader", () => ({
  CommandBlockHeader: () => null,
}));
vi.mock("@/components/FilePicker", () => ({ FilePicker: () => null }));

import { Terminal, type TerminalHandle } from "@/components/Terminal";

// ---------------------------------------------------------------------------
// Shared fakes & helpers (modeled on terminal-mobile-enter / -input-rotation /
// websocket-mobile-stream tests; those helpers are intentionally file-local).
// ---------------------------------------------------------------------------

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

function installMatchMedia() {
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
}

/**
 * Flush 0ms timers (xterm's deferred composition flush, post-flush CR, 229 diff,
 * composition element position updates) without spinning blink/resize intervals.
 */
function flushImeTimers(ms = 25) {
  vi.advanceTimersByTime(ms);
}

async function flushMicrotasks(rounds = 10) {
  for (let i = 0; i < rounds; i++) await Promise.resolve();
}

function fireBeforeInput(
  el: HTMLTextAreaElement,
  inputType: string,
  data: string | null = null,
  opts: { cancelable?: boolean; isComposing?: boolean } = {}
): InputEvent {
  const ev = new InputEvent("beforeinput", {
    inputType,
    data,
    bubbles: true,
    composed: true,
    cancelable: opts.cancelable ?? true,
    isComposing: opts.isComposing ?? false,
  });
  el.dispatchEvent(ev);
  return ev;
}

function fireComposition(
  el: HTMLTextAreaElement,
  type: "compositionstart" | "compositionupdate" | "compositionend",
  data: string
) {
  el.dispatchEvent(
    new CompositionEvent(type, { data, bubbles: true, cancelable: false })
  );
}

/** Soft-keyboard text insertion via beforeinput + paired input event. */
function fireTextInsert(
  ta: HTMLTextAreaElement,
  text: string,
  opts: { cancelable?: boolean; isComposing?: boolean } = {}
) {
  const bi = fireBeforeInput(ta, "insertText", text, {
    cancelable: opts.cancelable ?? true,
    isComposing: opts.isComposing ?? false,
  });
  if (bi.defaultPrevented) return;
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
  ta.setSelectionRange(start + text.length, start + text.length);
  ta.dispatchEvent(
    new InputEvent("input", {
      inputType: "insertText",
      data: text,
      bubbles: true,
      cancelable: false,
      composed: false,
    })
  );
}

/** Soft Enter delivered as a cancelable IME beforeinput line break. */
function fireSoftEnter(ta: HTMLTextAreaElement, isComposing = false) {
  return fireBeforeInput(ta, "insertLineBreak", null, {
    cancelable: true,
    isComposing,
  });
}

/**
 * Simulate a native Chromium plain-text paste gesture:
 *  - `paste` DOM event with clipboardData;
 *  - if not preventDefault-ed, Chromium's default insertion via
 *    `beforeinput` (`insertFromPaste`) + `input` (`insertFromPaste`) mutating
 *    textarea.value (xterm's handlePasteEvent stopPropagation()s but does NOT
 *    preventDefault() the paste event).
 */
function fireNativeTextPaste(ta: HTMLTextAreaElement, text: string) {
  const pasteEv = new Event("paste", {
    bubbles: true,
    cancelable: true,
  }) as ClipboardEvent;
  Object.defineProperty(pasteEv, "clipboardData", {
    value: {
      items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
      getData: (type: string) => (type === "text/plain" ? text : ""),
      types: ["text/plain"],
    },
  });
  ta.dispatchEvent(pasteEv);

  if (!pasteEv.defaultPrevented) {
    fireBeforeInput(ta, "insertFromPaste", text, {
      cancelable: false,
      isComposing: false,
    });
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
    ta.setSelectionRange(start + text.length, start + text.length);
    ta.dispatchEvent(
      new InputEvent("input", {
        inputType: "insertFromPaste",
        data: text,
        bubbles: true,
        cancelable: false,
        composed: true,
      })
    );
  }
  return pasteEv;
}

function nativeClipboardEvent(
  text: string,
  items: Array<{ kind: string; type: string; getAsFile: () => File | null }>
): ClipboardEvent {
  const ev = new Event("paste", {
    bubbles: true,
    cancelable: true,
  }) as ClipboardEvent;
  Object.defineProperty(ev, "clipboardData", {
    value: {
      items,
      getData: (type: string) => (type === "text/plain" ? text : ""),
      types: items.map((i) => i.type),
    },
  });
  return ev;
}

function makeContainer(): HTMLDivElement {
  const el = document.createElement("div");
  el.style.width = "800px";
  el.style.height = "600px";
  document.body.appendChild(el);
  return el;
}

function helperTextarea(root: HTMLElement): HTMLTextAreaElement {
  const ta = root.querySelector(".xterm-helper-textarea");
  if (!ta) throw new Error("xterm helper textarea not found");
  return ta as HTMLTextAreaElement;
}

function inputFrames(ws: FakeWebSocket): string[] {
  return ws.sent
    .map((raw) => JSON.parse(raw) as { type: string; data?: string })
    .filter((m) => m.type === "input")
    .map((m) => m.data ?? "");
}

// ---------------------------------------------------------------------------
// Suites 1–3: real xterm CompositionHelper + mobile-enter integration
// ---------------------------------------------------------------------------

describe("Android IME acceptance — real xterm composition, paste, and Enter", () => {
  let cleanups: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    installMatchMedia();
    cleanups = [];
  });

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) fn();
    vi.useRealTimers();
  });

  function setupMobileTerm() {
    const el = makeContainer();
    const instance: TerminalInstance = createTerminal(el, true, "dark");
    cleanups.push(() => {
      instance.cleanup();
      try {
        instance.term.dispose();
      } catch {
        /* already disposed */
      }
      el.remove();
    });
    const ta = helperTextarea(el);
    const received: string[] = [];
    instance.term.onData((d) => received.push(d));
    const startComposition = (text: string) => {
      const selStart = ta.selectionStart;
      const selEnd = ta.selectionEnd;
      fireComposition(ta, "compositionstart", "");
      if (text) {
        // IME inserts composition text into textarea at the selection range.
        ta.value = ta.value.slice(0, selStart) + text + ta.value.slice(selEnd);
        ta.setSelectionRange(selStart + text.length, selStart + text.length);
        fireComposition(ta, "compositionupdate", text);
      }
      flushImeTimers(5);
    };
    return { instance, ta, received, startComposition };
  }

  describe("1) composition spanning paste", () => {
    it("native paste directly over an open preedit ends that preedit cleanly: paste arrives once, discarded preedit never leaks, and next composition + Enter are exact", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("konnichiwa");

      // Long-press Paste while composition is still open: IME/browser cancels the
      // preedit and dispatches a paste event (no prior compositionend commit).
      act(() => {
        const pe = nativeClipboardEvent("ls -la", [
          { kind: "string", type: "text/plain", getAsFile: () => null },
        ]);
        ta.dispatchEvent(pe);
        flushImeTimers();
      });

      expect(received.join("")).toBe("ls -la");
      expect(received.join("")).not.toContain("\x1b[200~");

      // Late compositionend for the discarded session (or IME teardown event)
      // must not re-send stale preedit or corrupt the pasted text.
      ta.value = "";
      ta.setSelectionRange(0, 0);
      fireComposition(ta, "compositionend", "konnichiwa");
      flushImeTimers();
      expect(received.join("")).toBe("ls -la");

      // A fresh composition after the paste commits once and soft Enter submits.
      startComposition("pwd");
      expect(received.join("")).toBe("ls -la");
      fireComposition(ta, "compositionend", "pwd");
      flushImeTimers();
      expect(received.join("")).toBe("ls -lapwd");

      const enter = fireSoftEnter(ta);
      expect(enter.defaultPrevented).toBe(true);
      flushImeTimers();
      expect(received.join("")).toBe("ls -lapwd\r");
      expect(received.join("")).not.toContain("\n");
    });

    it("Chromium long-press Paste over an active composition (compositionend commit -> paste -> default insertFromPaste) neither drops the committed preedit nor duplicates the paste [REGRESSION]", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("konnichiwa");

      // Standard Chromium Input Events sequence when pasting over a composition:
      // composition is ended with its committed data, then paste event, then the
      // non-canceled default insertFromPaste insertion.
      act(() => {
        fireComposition(ta, "compositionend", "konnichiwa");
        fireNativeTextPaste(ta, "ls -la");
        flushImeTimers(25);
      });

      // Expected: committed composition text once, pasted text once, in order.
      // Actual root cause: xterm's handlePasteEvent does NOT preventDefault the
      // paste event, so Clipboard.paste sends 'ls -la' AND clears textarea.value
      // (losing 'konnichiwa' for xterm's deferred composition flush), then the
      // browser's default insertFromPaste leaves 'ls -la' in textarea.value and
      // xterm's pending composition flush timer reads and sends it a SECOND time.
      expect(received.join("")).toBe("konnichiwals -la");
    });

    it("toolbar / ref term.paste in the same task right after compositionend does not drop the just-committed composition text [REGRESSION]", () => {
      const { instance, ta, received, startComposition } = setupMobileTerm();
      startComposition("konnichiwa");

      // IME commits composition and the user taps a toolbar snippet/Paste button
      // (which calls term.paste directly) in the same event-loop turn, before
      // xterm's deferred composition flush timer has run.
      fireComposition(ta, "compositionend", "konnichiwa");
      instance.term.paste("ls -la");
      flushImeTimers(25);

      // Clipboard.paste synchronously clears textarea.value before xterm's
      // compositionend setTimeout(..., 0) reads it, so 'konnichiwa' is lost.
      expect(received.join("")).toBe("konnichiwals -la");
    });

    it("external term.paste mid-composition (toolbar paste) followed by late IME compositionend after typing does not duplicate the typed characters [REGRESSION]", () => {
      const { instance, ta, received, startComposition } = setupMobileTerm();
      startComposition("konnichiwa");

      // Toolbar paste wipes textarea.value via JS (no compositionend event):
      // mobile-enter's value hook reconciles its OWN tracked isComposing flag,
      // but xterm's CompositionHelper still believes composition is open.
      instance.term.paste("ls -la");
      flushImeTimers(10);
      expect(received.join("")).toBe("ls -la");

      // User types 'x' after the paste; it is delivered once via insertText input.
      fireTextInsert(ta, "x", { isComposing: false });
      flushImeTimers(10);
      expect(received.join("")).toBe("ls -lax");

      // IME later delivers compositionend for the interrupted composition (or
      // session teardown): xterm's CompositionHelper must not flush 'x' AGAIN.
      fireComposition(ta, "compositionend", "konnichiwa");
      flushImeTimers(10);

      expect(received).toEqual(["ls -la", "x"]);
      expect(received.join("")).toBe("ls -lax");
    });

    it("paste completed before a later composition does not strand text that replays on subsequent commit or soft Enter", () => {
      const { ta, received, startComposition } = setupMobileTerm();

      act(() => {
        fireNativeTextPaste(ta, "whoami");
        flushImeTimers();
      });
      expect(received.join("")).toBe("whoami");

      // Fresh composition from the post-paste state.
      startComposition("ls");
      expect(received.join("")).toBe("whoami"); // preedit not committed yet
      fireComposition(ta, "compositionend", "ls");
      flushImeTimers();
      expect(received.join("")).toBe("whoamils");

      fireSoftEnter(ta);
      flushImeTimers();
      expect(received.join("")).toBe("whoamils\r");
      expect(received.join("")).not.toContain("\n");
      expect(received.join("")).not.toContain("\x7f");
    });
  });

  describe("2) composition not committing prematurely", () => {
    it("multi-step compositionupdate and insertCompositionText cycles emit nothing until compositionend", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("k");
      expect(received).toEqual([]);

      for (const step of ["ko", "kon", "konn", "konnichiwa"]) {
        ta.value = step;
        ta.setSelectionRange(step.length, step.length);
        fireComposition(ta, "compositionupdate", step);

        // Chromium also fires non-cancelable insertCompositionText beforeinput + input.
        const bi = fireBeforeInput(ta, "insertCompositionText", step, {
          cancelable: false,
          isComposing: true,
        });
        expect(bi.defaultPrevented).toBe(false);
        ta.dispatchEvent(
          new InputEvent("input", {
            inputType: "insertCompositionText",
            data: step,
            bubbles: true,
            cancelable: false,
            composed: true,
            isComposing: true,
          })
        );
        flushImeTimers(5);

        // Nothing may reach the PTY while the composition is still open.
        expect(received).toEqual([]);
      }

      fireComposition(ta, "compositionend", "konnichiwa");
      // xterm flushes composition asynchronously, never inside the event task.
      expect(received).toEqual([]);
      flushImeTimers();
      expect(received.join("")).toBe("konnichiwa");
      expect(received.join("")).not.toContain("\n");
    });

    it("soft Enter pressed mid-composition does not prematurely commit preedit or fire CR immediately", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("konnichiwa");

      const bi = fireSoftEnter(ta, true);
      expect(bi.defaultPrevented).toBe(true);
      expect(received).toEqual([]);

      // Even as wall-clock timers advance, CR/preedit must wait for the real IME commit.
      flushImeTimers(20);
      expect(received).toEqual([]);

      fireComposition(ta, "compositionend", "konnichiwa");
      flushImeTimers();
      expect(received).toEqual(["konnichiwa", "\r"]);
    });

    it("preedit text plus soft Enter insertText('text\\n') during composition commits once with CR after text (no duplicate text, no LF)", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("konnichiwa");
      ta.setSelectionRange(0, ta.value.length);

      const bi = fireBeforeInput(ta, "insertText", "konnichiwa\n", {
        cancelable: true,
        isComposing: true,
      });
      if (!bi.defaultPrevented) {
        ta.value = "konnichiwa\n";
        ta.setSelectionRange(11, 11);
      }
      flushImeTimers(5);
      expect(received).toEqual([]); // still composing

      fireComposition(ta, "compositionend", "konnichiwa\n");
      flushImeTimers();

      expect(received.join("")).toBe("konnichiwa\r");
      expect(received.join("")).not.toContain("\n");
    });
  });

  describe("3) Enter behavior during vs after composition", () => {
    it("during composition Enter emits text-then-CR once; after composition the next soft Enter emits CR immediately and rapid repeat Enters are never cooldown-deduped", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("konnichiwa");

      fireSoftEnter(ta, true);
      expect(received).toEqual([]);
      fireComposition(ta, "compositionend", "konnichiwa");
      flushImeTimers();
      expect(received.join("")).toBe("konnichiwa\r");

      const e1 = fireSoftEnter(ta, false);
      expect(e1.defaultPrevented).toBe(true);
      expect(received.join("")).toBe("konnichiwa\r\r");

      fireSoftEnter(ta, false);
      fireSoftEnter(ta, false);
      flushImeTimers();
      expect(received.join("")).toBe("konnichiwa\r\r\r\r");
      expect(received.join("")).not.toContain("\n");
    });

    it("non-cancelable IME insertText('\\n') during composition commits text then CR without LF and leaves clean Enter afterwards", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("konnichiwa");

      const bi = fireBeforeInput(ta, "insertText", "\n", {
        cancelable: false,
        isComposing: true,
      });
      if (!bi.defaultPrevented) {
        ta.value = ta.value + "\n";
        ta.setSelectionRange(ta.value.length, ta.value.length);
        ta.dispatchEvent(
          new InputEvent("input", {
            inputType: "insertText",
            data: "\n",
            bubbles: true,
            cancelable: false,
            composed: false,
          })
        );
      }
      flushImeTimers(5);
      expect(received).toEqual([]); // composition still open

      fireComposition(ta, "compositionend", "konnichiwa");
      flushImeTimers();

      const joined = received.join("");
      expect(joined).toBe("konnichiwa\r");
      expect(joined).not.toContain("\n");
      expect(joined).not.toContain("\x7f");

      fireSoftEnter(ta, false);
      flushImeTimers();
      expect(received.join("")).toBe("konnichiwa\r\r");
    });

    it("hardware keydown Enter mid-composition commits preedit once and leaves soft Enter immediately usable afterwards", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("hello");

      ta.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          keyCode: 13,
          isComposing: true,
          bubbles: true,
          cancelable: true,
        })
      );
      ta.dispatchEvent(
        new KeyboardEvent("keyup", { key: "Enter", keyCode: 13, bubbles: true })
      );
      flushImeTimers();
      expect(received.join("")).toBe("hello\r");

      fireSoftEnter(ta, false);
      expect(received.join("")).toBe("hello\r\r");
    });
  });
});

// ---------------------------------------------------------------------------
// mobile-enter unit boundaries around composition + paste
// ---------------------------------------------------------------------------

describe("Android IME acceptance — setupMobileEnterKey composition/paste boundaries", () => {
  let ta: HTMLTextAreaElement;
  let cleanups: Array<() => void>;

  beforeEach(() => {
    vi.useFakeTimers();
    ta = document.createElement("textarea");
    document.body.appendChild(ta);
    cleanups = [];
  });

  afterEach(() => {
    for (const fn of cleanups.splice(0)) fn();
    ta.remove();
    vi.useRealTimers();
  });

  it("external value clear mid-composition reconciles tracked composition so next soft Enter is not deferred forever and paste emits no extra CR", () => {
    const events: string[] = [];
    cleanups.push(setupMobileEnterKey(ta, (d) => events.push(d)));

    fireComposition(ta, "compositionstart", "");
    ta.value = "konnichiwa";
    ta.setSelectionRange(10, 10);
    fireComposition(ta, "compositionupdate", "konnichiwa");
    flushImeTimers(5);

    // Model xterm Clipboard.paste's side effects (triggerDataEvent then clear).
    events.push("ls -la");
    ta.value = "";
    flushImeTimers(10);
    expect(events).toEqual(["ls -la"]);

    const e1 = fireSoftEnter(ta, false);
    expect(e1.defaultPrevented).toBe(true);
    expect(events).toEqual(["ls -la", "\r"]);
  });

  it("insertFromPaste beforeinput/input is never converted to Enter or emitted twice by the normalizer", () => {
    const onData = vi.fn();
    const onPaste = vi.fn();
    cleanups.push(setupMobileEnterKey(ta, onData, onPaste));

    for (const text of ["\n", "a\nb", "trailing\n"]) {
      const ev = fireBeforeInput(ta, "insertFromPaste", text, {
        cancelable: true,
        isComposing: false,
      });
      expect(ev.defaultPrevented).toBe(false);
      ta.dispatchEvent(
        new InputEvent("input", {
          inputType: "insertFromPaste",
          data: text,
          bubbles: true,
          cancelable: false,
        })
      );
    }
    flushImeTimers();
    expect(onData).not.toHaveBeenCalled();
    expect(onPaste).not.toHaveBeenCalled();
  });

  it("cleanup during a deferred composition Enter cancels pending CR and timers", () => {
    const onData = vi.fn();
    const cleanupFn = setupMobileEnterKey(ta, onData);

    fireComposition(ta, "compositionstart", "");
    ta.value = "hi";
    ta.setSelectionRange(2, 2);
    fireComposition(ta, "compositionupdate", "hi");
    flushImeTimers(5);

    fireSoftEnter(ta, true); // arms pendingComposingEnter, deferred
    cleanupFn();
    cleanupFn(); // idempotent
    ta.value = "hi";
    fireComposition(ta, "compositionend", "hi\n");
    flushImeTimers();

    expect(onData).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Full <Terminal /> mount: mobile clipboard/paste + rotation across 768px
// ---------------------------------------------------------------------------

describe("Terminal component Android IME acceptance — clipboard and rotation", () => {
  let origWS: typeof WebSocket;
  let origInnerWidth: number;
  let origClipboard: PropertyDescriptor | undefined;

  beforeEach(() => {
    vi.useFakeTimers();
    installMatchMedia();
    FakeWebSocket.instances = [];
    origWS = globalThis.WebSocket;
    (globalThis as { WebSocket?: unknown }).WebSocket = FakeWebSocket;
    origInnerWidth = window.innerWidth;
    origClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
      () => window.innerWidth
    );
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(800);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    globalThis.WebSocket = origWS;
    window.innerWidth = origInnerWidth;
    if (origClipboard) {
      Object.defineProperty(navigator, "clipboard", origClipboard);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  function mountMobileTerminal(width = 390, ref?: Ref<TerminalHandle>) {
    window.innerWidth = width;
    const utils = render(<Terminal ref={ref} />);
    // init() runs in requestAnimationFrame once container reports non-zero size.
    act(() => {
      flushImeTimers(50);
    });
    expect(FakeWebSocket.instances.length).toBe(1);
    const ws = FakeWebSocket.instances[0];
    act(() => {
      ws.readyState = FakeWebSocket.OPEN;
      ws.onopen?.();
    });
    ws.sent = [];
    return { ...utils, ws };
  }

  function rotateTo(width: number) {
    act(() => {
      window.innerWidth = width;
      window.dispatchEvent(new Event("resize"));
      flushImeTimers(50);
    });
  }

  describe("4) mobile clipboard/paste does not duplicate input", () => {
    it("native plain-text paste reaches the socket exactly once (no second send from default insertFromPaste), preserves separators, and later soft Enter emits only CR", () => {
      const { container, ws } = mountMobileTerminal(390);
      const ta = helperTextarea(container);

      act(() => {
        fireNativeTextPaste(ta, "line1\nline2");
        flushImeTimers();
      });

      const frames = inputFrames(ws);
      expect(frames.filter((f) => f.includes("line1"))).toHaveLength(1);
      const pasted = frames.find((f) => f.includes("line1")) ?? "";
      expect(pasted.replace(/\x1b\[200~/g, "").replace(/\x1b\[201~/g, "")).toBe(
        "line1\rline2"
      );

      // Soft Enter after paste submits once and never replays pasted residue.
      act(() => {
        fireSoftEnter(ta, false);
        flushImeTimers();
      });
      const afterEnter = inputFrames(ws);
      expect(afterEnter.filter((f) => f.includes("line1"))).toHaveLength(1);
      expect(afterEnter[afterEnter.length - 1]).toBe("\r");
    });

    it("native multi-line paste with bracketed-paste mode enabled arrives as ONE bracketed paste block, never line-by-line execution", () => {
      const { container, ws } = mountMobileTerminal(390);
      const ta = helperTextarea(container);

      // Simulate an agent output frame enabling DEC bracketed-paste mode (2004)
      // on the real xterm instance, then flush xterm's write parser.
      act(() => {
        ws.onmessage?.({
          data: JSON.stringify({ type: "output", data: "\x1b[?2004h" }),
        });
        flushImeTimers(25);
      });
      ws.sent = [];

      act(() => {
        fireNativeTextPaste(ta, "line1\nline2");
        flushImeTimers();
      });

      const frames = inputFrames(ws);
      const joined = frames.join("");
      const stripped = joined
        .replace(/\x1b\[200~/g, "")
        .replace(/\x1b\[201~/g, "");
      expect(stripped).toBe("line1\rline2");
      expect(joined).toContain("\x1b[200~line1\rline2\x1b[201~");
      expect(frames.filter((f) => f.includes("line1"))).toHaveLength(1);
    });

    it("image+text native paste focused in terminal cancels the DOM event and injects ONLY the uploaded path once (text is never pasted too)", async () => {
      const png = new File([new Uint8Array([1, 2, 3])], "shot.png", {
        type: "image/png",
      });
      const imageItem = {
        kind: "file",
        type: "image/png",
        getAsFile: () => png,
      };
      const textItem = {
        kind: "string",
        type: "text/plain",
        getAsFile: () => null,
      };
      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ path: "/tmp/shot.png" }),
      }));
      vi.stubGlobal("fetch", fetchMock);

      const { container, ws } = mountMobileTerminal(390);
      const ta = helperTextarea(container);
      ta.focus();

      let ev!: ClipboardEvent;
      await act(async () => {
        ev = nativeClipboardEvent("MUST NOT BE PASTED", [imageItem, textItem]);
        ta.dispatchEvent(ev);
        await flushMicrotasks(20);
      });

      expect(ev.defaultPrevented).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const joined = inputFrames(ws).join("");
      expect(joined).toContain("/tmp/shot.png");
      expect(joined).not.toContain("MUST NOT BE PASTED");
      expect(joined).not.toContain("\x1b[200~");
      expect(joined.split("/tmp/shot.png").length - 1).toBe(1);
    });

    it("mobile toolbar Paste button and imperative paste handle send text once via xterm paste, with no duplicate sendInput or auto-Enter", async () => {
      const ref = { current: null as TerminalHandle | null };
      const { getByLabelText, ws } = mountMobileTerminal(390, ref);

      const clip = {
        readText: vi.fn(async () => "echo hello"),
      };
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: clip,
      });

      ws.sent = [];
      const btn = getByLabelText("Paste from clipboard");
      await act(async () => {
        btn.dispatchEvent(
          new MouseEvent("click", { bubbles: true, cancelable: true })
        );
        await flushMicrotasks(20);
      });

      expect(clip.readText).toHaveBeenCalledTimes(1);
      const pastedFrames = inputFrames(ws).filter((f) =>
        f.includes("echo hello")
      );
      expect(pastedFrames).toHaveLength(1);
      expect(inputFrames(ws).join("")).toBe("echo hello");
      // Paste must NOT submit the line on its own.
      expect(
        inputFrames(ws).some((f) => f.includes("\r") || f.includes("\n"))
      ).toBe(false);

      // Imperative handle shares the exact same single-paste path.
      ws.sent = [];
      act(() => {
        ref.current?.paste("multi\nline");
      });
      const frames = inputFrames(ws);
      expect(frames.filter((f) => f.includes("multi"))).toHaveLength(1);
      expect(frames.join("")).toContain("multi\rline");
      expect(frames.some((f) => f === "\r")).toBe(false);
    });
  });

  describe("5) input listener rotation does not duplicate sockets or handlers", () => {
    it("crossing the 768px breakpoint repeatedly on <Terminal /> keeps ONE WebSocket and ONE textarea, and mobile soft Enter emits exactly one CR per press", () => {
      const { container, ws, unmount } = mountMobileTerminal(390);
      const firstTa = helperTextarea(container);

      for (let round = 0; round < 4; round++) {
        rotateTo(900); // landscape desktop breakpoint
        expect(helperTextarea(container)).toBe(firstTa);
        expect(FakeWebSocket.instances).toHaveLength(1);
        expect(firstTa.getAttribute("enterkeyhint")).toBeNull();

        ws.sent = [];
        let desktopEv!: InputEvent;
        act(() => {
          desktopEv = fireSoftEnter(firstTa, false);
        });
        expect(desktopEv.defaultPrevented).toBe(false);
        expect(inputFrames(ws)).toEqual([]);

        rotateTo(390); // back to portrait mobile
        expect(helperTextarea(container)).toBe(firstTa);
        expect(FakeWebSocket.instances).toHaveLength(1);
        expect(firstTa.getAttribute("enterkeyhint")).toBe("send");

        ws.sent = [];
        act(() => {
          fireSoftEnter(firstTa, false);
          fireSoftEnter(firstTa, false);
          flushImeTimers();
        });
        expect(inputFrames(ws)).toEqual(["\r", "\r"]);
      }

      // Unmount detaches mobile normalizer cleanly (no post-unmount CR on timers).
      ws.sent = [];
      act(() => {
        unmount();
        flushImeTimers(50);
      });
      expect(inputFrames(ws)).toEqual([]);
    });

    it("repeated updateTerminalForMobile toggles never stack listeners or multiply CR emissions on real xterm", () => {
      const el = makeContainer();
      const instance = createTerminal(el, true, "dark");
      try {
        const ta = helperTextarea(el);

        // Count normalizer-owned listeners on the helper textarea after baseline attach.
        const trackedTypes = new Set([
          "beforeinput",
          "compositionstart",
          "compositionend",
          "blur",
        ]);
        const activeCounts: Record<string, number> = {};
        const origAdd = ta.addEventListener.bind(ta);
        const origRemove = ta.removeEventListener.bind(ta);
        ta.addEventListener = function (
          type: string,
          listener: EventListenerOrEventListenerObject,
          options?: boolean | AddEventListenerOptions
        ) {
          if (trackedTypes.has(type)) {
            activeCounts[type] = (activeCounts[type] ?? 0) + 1;
          }
          return origAdd(type, listener, options);
        } as typeof ta.addEventListener;
        ta.removeEventListener = function (
          type: string,
          listener: EventListenerOrEventListenerObject,
          options?: boolean | EventListenerOptions
        ) {
          if (trackedTypes.has(type)) {
            activeCounts[type] = (activeCounts[type] ?? 0) - 1;
          }
          return origRemove(type, listener, options);
        } as typeof ta.removeEventListener;

        // Detach initial mobile normalizer so counts start from clean zero, then re-attach once.
        const sendResize = vi.fn();
        updateTerminalForMobile(
          instance.term,
          instance.fitAddon,
          false,
          sendResize
        );
        const desktopBaseline = { ...activeCounts };
        updateTerminalForMobile(
          instance.term,
          instance.fitAddon,
          true,
          sendResize
        );
        const mobileBaseline = { ...activeCounts };

        for (let i = 0; i < 8; i++) {
          updateTerminalForMobile(
            instance.term,
            instance.fitAddon,
            false,
            sendResize
          );
          expect(activeCounts).toEqual(desktopBaseline);
          updateTerminalForMobile(
            instance.term,
            instance.fitAddon,
            true,
            sendResize
          );
          expect(activeCounts).toEqual(mobileBaseline);
          updateTerminalForMobile(
            instance.term,
            instance.fitAddon,
            true,
            sendResize
          );
          expect(activeCounts).toEqual(mobileBaseline);
        }

        const received: string[] = [];
        instance.term.onData((d) => received.push(d));
        fireSoftEnter(ta, false);
        expect(received).toEqual(["\r"]);

        fireComposition(ta, "compositionstart", "");
        ta.value = "one";
        ta.setSelectionRange(3, 3);
        fireComposition(ta, "compositionupdate", "one");
        flushImeTimers(5);
        fireComposition(ta, "compositionend", "one");
        flushImeTimers();
        expect(received).toEqual(["\r", "one"]);
      } finally {
        instance.cleanup();
        instance.term.dispose();
        el.remove();
      }
    });

    it("rotation across the desktop breakpoint while an IME composition is still open does not emit soft Enter CR before the preedit commits [REGRESSION]", () => {
      const { container, ws } = mountMobileTerminal(390);
      const ta = helperTextarea(container);

      act(() => {
        fireComposition(ta, "compositionstart", "");
        ta.value = "konnichiwa";
        ta.setSelectionRange(10, 10);
        fireComposition(ta, "compositionupdate", "konnichiwa");
        flushImeTimers(5);
      });
      expect(inputFrames(ws)).toEqual([]);

      // Foldable / split-screen rotation across 768px mid-composition: the IME
      // composition itself is still open, but syncMobileInput tears down and
      // re-creates setupMobileEnterKey, whose tracked isComposing resets to false.
      rotateTo(900);
      rotateTo(390);

      // User presses soft Enter to commit and submit: CR is sent immediately
      // over the WebSocket BEFORE the preedit is committed.
      act(() => {
        fireSoftEnter(ta, true);
      });
      act(() => {
        fireComposition(ta, "compositionend", "konnichiwa");
        flushImeTimers(25);
      });

      // Expected: composed text then CR ("konnichiwa\r"). Actual: "\rkonnichiwa"
      // (empty command submitted first, composed word stranded unexecuted after).
      expect(inputFrames(ws).join("")).toBe("konnichiwa\r");
    });

    it("blur-canceling composition while the normalizer is detached clears deferred Enter state", () => {
      const { container, ws } = mountMobileTerminal(390);
      const ta = helperTextarea(container);
      ta.focus();

      act(() => {
        fireComposition(ta, "compositionstart", "");
        ta.value = "cancelled";
        ta.setSelectionRange(9, 9);
        fireComposition(ta, "compositionupdate", "cancelled");
        flushImeTimers(5);
        expect(fireSoftEnter(ta, true).defaultPrevented).toBe(true);
      });
      expect(inputFrames(ws)).toEqual([]);

      rotateTo(900);
      act(() => {
        ta.blur();
        flushImeTimers();
      });
      expect(document.activeElement).not.toBe(ta);
      rotateTo(390);
      expect(helperTextarea(container)).toBe(ta);
      expect(FakeWebSocket.instances).toHaveLength(1);

      ws.sent = [];
      act(() => {
        ta.focus();
        expect(fireSoftEnter(ta, false).defaultPrevented).toBe(true);
        fireTextInsert(ta, "next");
        flushImeTimers();
      });
      expect(inputFrames(ws)).toEqual(["\r", "next"]);
    });
  });
});
