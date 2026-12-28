// @vitest-environment jsdom
/**
 * Android IME exact-sequence acceptance tests for remaining sub-claims in
 * docs/acceptance.md lines 60-61 and 67 that existing suites do not pin on real
 * xterm:
 *  - Exact CANCELABLE beforeinput (`insertText` `"konnichiwa\n"`) during open
 *    composition where browser default insertion + paired `input` event(s)
 *    follow (because the normalizer deliberately does NOT preventDefault a
 *    text+newline commit body), plus `compositionend` with trailing newline
 *    (`"konnichiwa\n"`, and `"konnichiwa"` after newline beforeinput) ->
 *    `received` emits committed text once followed by exactly one `\r`, no LF.
 *  - Non-cancelable `beforeinput` (`cancelable: false`, `inputType: "insertText"`,
 *    data `"text\n"` or `"\n"`, `isComposing: true`) with paired `input` event(s)
 *    dispatched afterwards (both single `data` and segment+newline sequences)
 *    -> final committed text once then `\r`, no LF or double-send; plus the
 *    non-composition non-cancelable `"text\n"` + paired input path.
 *  - Standalone trailing-newline `compositionend` (NO Enter beforeinput before
 *    it) on real xterm -> text once + one `\r`, and bare `"\n"` commit -> `\r`.
 *  - Terminal unmount during a deferred composition Enter (both before
 *    `compositionend` and after `compositionend` before its deferred timers
 *    run) and normalizer listener/timer/value-hook cleanup.
 *
 * Uses real xterm via real `createTerminal` (and mounted `<Terminal />` for full
 * React unmount) with fake timers and a fake WebSocket. Only GPU renderer and
 * layout/gesture plumbing are stubbed, matching existing IME acceptance suites.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act } from "@testing-library/react";
import type { Terminal as XTerm } from "@xterm/xterm";
import {
  createTerminal,
  updateTerminalForMobile,
  type TerminalInstance,
} from "@/components/Terminal/hooks/terminal-init";

const termRegistry = vi.hoisted(() => ({
  terms: [] as unknown[],
}));

vi.mock("@/components/Terminal/hooks/terminal-init", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/components/Terminal/hooks/terminal-init")
    >();
  return {
    ...actual,
    createTerminal: (...args: Parameters<typeof actual.createTerminal>) => {
      const instance = actual.createTerminal(...args);
      termRegistry.terms.push(instance.term);
      return instance;
    },
  };
});

vi.mock("@/components/Terminal/hooks/terminal-renderer", () => ({
  loadRenderer: vi.fn(() => "canvas"),
}));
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
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));
vi.mock("@/components/Terminal/SearchBar", () => ({ SearchBar: () => null }));
vi.mock("@/components/Terminal/ScrollToBottomButton", () => ({
  ScrollToBottomButton: () => null,
}));
vi.mock("@/components/Terminal/CommandBlockHeader", () => ({
  CommandBlockHeader: () => null,
}));
vi.mock("@/components/Terminal/TerminalToolbar", () => ({
  TerminalToolbar: () => null,
}));
vi.mock("@/components/FilePicker", () => ({ FilePicker: () => null }));

import { Terminal } from "@/components/Terminal";

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.CONNECTING;
  sent: string[] = [];
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(public url: string) {
    FakeWebSocket.instances.push(this);
  }
  send(d: string): void {
    this.sent.push(String(d));
  }
  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }
}

function inputFrames(ws: FakeWebSocket): string[] {
  return ws.sent
    .map((raw) => JSON.parse(raw) as { type: string; data?: string })
    .filter((m) => m.type === "input")
    .map((m) => m.data ?? "");
}

function installMatchMedia(): void {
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

function flushImeTimers(ms = 25): void {
  vi.advanceTimersByTime(ms);
}

function fireBeforeInput(
  el: HTMLTextAreaElement,
  inputType: string,
  data: string | null,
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

function fireInput(
  el: HTMLTextAreaElement,
  inputType: string,
  data: string | null,
  isComposing = false
): void {
  el.dispatchEvent(
    new InputEvent("input", {
      inputType,
      data,
      bubbles: true,
      cancelable: false,
      composed: true,
      isComposing,
    })
  );
}

function fireComposition(
  el: HTMLTextAreaElement,
  type: "compositionstart" | "compositionupdate" | "compositionend",
  data: string
): void {
  el.dispatchEvent(
    new CompositionEvent(type, { data, bubbles: true, cancelable: false })
  );
}

type PairedStyle =
  "segments-null-newline" | "segments-data-newline" | "single-data";

/**
 * Simulate the browser's default DOM insertion for a non-prevented `beforeinput`
 * and its paired `input` notification(s) afterwards. Chromium dispatches one
 * `input` per non-empty segment plus newline notifications between segments
 * (`insertLineBreak` with `data: null`, or `insertText` with `data: "\n"`); some
 * traces report a single `input` carrying the whole `data`.
 */
function browserInsertAndFirePairedInputs(
  ta: HTMLTextAreaElement,
  inputType: string,
  data: string | null,
  pairedStyle: PairedStyle,
  isComposing: boolean
): void {
  const insertText = inputType === "insertLineBreak" ? "\n" : (data ?? "");
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  ta.value = ta.value.slice(0, start) + insertText + ta.value.slice(end);
  ta.setSelectionRange(start + insertText.length, start + insertText.length);

  if (pairedStyle === "single-data") {
    fireInput(ta, inputType, insertText, isComposing);
    return;
  }

  const newlineData = pairedStyle === "segments-null-newline" ? null : "\n";
  const newlineType =
    pairedStyle === "segments-null-newline" ? "insertLineBreak" : "insertText";
  const normalized = insertText.replace(/\r\n?/g, "\n");
  const segments = normalized.split("\n");
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].length > 0) {
      fireInput(ta, inputType, segments[i], isComposing);
    }
    if (i < segments.length - 1) {
      fireInput(ta, newlineType, newlineData, isComposing);
    }
  }
}

function helperTextarea(root: ParentNode): HTMLTextAreaElement {
  const ta = root.querySelector(".xterm-helper-textarea");
  if (!ta) throw new Error("xterm helper textarea not found");
  return ta as HTMLTextAreaElement;
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

// ---------------------------------------------------------------------------
// Suites 1–3: direct real createTerminal + term.onData on mobile normalizer
// ---------------------------------------------------------------------------

describe("Android IME exact sequence acceptance (real createTerminal + term.onData)", () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    vi.useFakeTimers();
    installMatchMedia();
    termRegistry.terms.length = 0;
  });

  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) {
      try {
        fn();
      } catch {
        /* best-effort teardown */
      }
    }
    vi.useRealTimers();
    vi.restoreAllMocks();
    document.body.innerHTML = "";
  });

  function setupMobileTerm() {
    const el = document.createElement("div");
    el.style.width = "390px";
    el.style.height = "600px";
    document.body.appendChild(el);
    const instance: TerminalInstance = createTerminal(el, true, "dark");
    let cleaned = false;
    cleanups.push(() => {
      if (cleaned) return;
      cleaned = true;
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
    const startComposition = (preedit: string) => {
      fireComposition(ta, "compositionstart", "");
      if (preedit) {
        const selStart = ta.selectionStart;
        const selEnd = ta.selectionEnd;
        ta.value =
          ta.value.slice(0, selStart) + preedit + ta.value.slice(selEnd);
        ta.setSelectionRange(
          selStart + preedit.length,
          selStart + preedit.length
        );
        fireComposition(ta, "compositionupdate", preedit);
      }
      flushImeTimers(5);
    };
    return { instance, ta, received, startComposition };
  }

  describe("1. exact cancelable beforeinput + trailing-newline compositionend + paired input", () => {
    for (const pairedStyle of [
      "segments-null-newline",
      "segments-data-newline",
      "single-data",
    ] as const) {
      it(`cancelable insertText('konnichiwa\\n') during open composition with ${pairedStyle} paired input then compositionend('konnichiwa\\n') -> exactly konnichiwa\\r`, () => {
        const { ta, received, startComposition } = setupMobileTerm();
        startComposition("konnichiwa");
        // Select the active preedit so the IME's commit replaces it.
        ta.setSelectionRange(0, ta.value.length);

        const bi = fireBeforeInput(ta, "insertText", "konnichiwa\n", {
          cancelable: true,
          isComposing: true,
        });
        expect(bi.cancelable).toBe(true);
        // Body-bearing newline commits stay non-prevented so browser inserts body.
        expect(bi.defaultPrevented).toBe(false);
        if (!bi.defaultPrevented) {
          browserInsertAndFirePairedInputs(
            ta,
            "insertText",
            "konnichiwa\n",
            pairedStyle,
            true
          );
        }

        // Still mid-composition: nothing may have leaked to the PTY yet.
        flushImeTimers(5);
        expect(received).toEqual([]);

        // Browser final commit state before compositionend carries trailing LF.
        ta.value = "konnichiwa\n";
        ta.setSelectionRange(11, 11);
        fireComposition(ta, "compositionend", "konnichiwa\n");

        // xterm composition flush is async; nothing inside the event task.
        expect(received).toEqual([]);
        flushImeTimers(25);

        expect(received.join("")).toBe("konnichiwa\r");
        expect(received).toEqual(["konnichiwa", "\r"]);
        expect(received.join("")).not.toContain("\n");
        expect(countOccurrences(received.join(""), "konnichiwa")).toBe(1);
        expect(ta.value).toBe("konnichiwa");

        // Later timers must not replay stranded residue.
        flushImeTimers(50);
        expect(received.join("")).toBe("konnichiwa\r");
      });
    }

    it("cancelable insertText('konnichiwa\\n') with paired input followed by compositionend data 'konnichiwa' (no LF in event data) still yields text then CR once", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("konnichiwa");
      ta.setSelectionRange(0, ta.value.length);

      const bi = fireBeforeInput(ta, "insertText", "konnichiwa\n", {
        cancelable: true,
        isComposing: true,
      });
      expect(bi.defaultPrevented).toBe(false);
      browserInsertAndFirePairedInputs(
        ta,
        "insertText",
        "konnichiwa\n",
        "segments-null-newline",
        true
      );
      flushImeTimers(5);
      expect(received).toEqual([]);

      fireComposition(ta, "compositionend", "konnichiwa");
      flushImeTimers(25);

      expect(received.join("")).toBe("konnichiwa\r");
      expect(received).toEqual(["konnichiwa", "\r"]);
      expect(received.join("")).not.toContain("\n");
    });

    it("cancelable insertText('\\n') (default-prevented, no browser insertion) + compositionend('konnichiwa\\n') -> exactly konnichiwa\\r once", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("konnichiwa");

      const bi = fireBeforeInput(ta, "insertText", "\n", {
        cancelable: true,
        isComposing: true,
      });
      expect(bi.defaultPrevented).toBe(true);
      // Because default was prevented, browser fires NO paired input events.
      expect(received).toEqual([]);

      fireComposition(ta, "compositionend", "konnichiwa\n");
      flushImeTimers(25);

      expect(received.join("")).toBe("konnichiwa\r");
      expect(received).toEqual(["konnichiwa", "\r"]);
      expect(received.join("")).not.toContain("\n");
    });
  });

  describe("2. non-cancelable text\\n beforeinput with paired input afterwards", () => {
    for (const pairedStyle of [
      "segments-null-newline",
      "segments-data-newline",
      "single-data",
    ] as const) {
      it(`non-cancelable insertText('text\\n') isComposing=true + ${pairedStyle} paired input + compositionend('text\\n') emits text once then CR once`, () => {
        const { ta, received, startComposition } = setupMobileTerm();
        startComposition("te");
        ta.setSelectionRange(0, ta.value.length);

        const bi = fireBeforeInput(ta, "insertText", "text\n", {
          cancelable: false,
          isComposing: true,
        });
        expect(bi.cancelable).toBe(false);
        expect(bi.defaultPrevented).toBe(false);

        // Browser always performs default insertion for non-cancelable beforeinput.
        browserInsertAndFirePairedInputs(
          ta,
          "insertText",
          "text\n",
          pairedStyle,
          true
        );
        flushImeTimers(5);
        // Paired input events of the non-cancelable beforeinput must be
        // suppressed (not forwarded by xterm's _inputEvent on top of commit).
        expect(received).toEqual([]);

        ta.value = "text\n";
        ta.setSelectionRange(5, 5);
        fireComposition(ta, "compositionend", "text\n");
        flushImeTimers(25);

        expect(received.join("")).toBe("text\r");
        expect(received).toEqual(["text", "\r"]);
        expect(received.join("")).not.toContain("\n");
        expect(countOccurrences(received.join(""), "text")).toBe(1);
      });
    }

    it("non-cancelable insertText('text\\n') isComposing=true with single paired input data 'text\\n' and compositionend('text') still emits once without LF", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("");
      ta.setSelectionRange(0, ta.value.length);

      const bi = fireBeforeInput(ta, "insertText", "text\n", {
        cancelable: false,
        isComposing: true,
      });
      expect(bi.defaultPrevented).toBe(false);
      browserInsertAndFirePairedInputs(
        ta,
        "insertText",
        "text\n",
        "single-data",
        true
      );
      flushImeTimers(5);
      expect(received).toEqual([]);

      fireComposition(ta, "compositionend", "text");
      flushImeTimers(25);

      expect(received.join("")).toBe("text\r");
      expect(received).toEqual(["text", "\r"]);
      expect(received.join("")).not.toContain("\n");
    });

    it("non-cancelable insertText('\\n') isComposing=true with paired newline input(data=null) then compositionend('konnichiwa') -> konnichiwa\\r once", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("konnichiwa");

      const bi = fireBeforeInput(ta, "insertText", "\n", {
        cancelable: false,
        isComposing: true,
      });
      expect(bi.cancelable).toBe(false);
      expect(bi.defaultPrevented).toBe(false);
      browserInsertAndFirePairedInputs(
        ta,
        "insertText",
        "\n",
        "segments-null-newline",
        true
      );
      flushImeTimers(5);
      expect(received).toEqual([]);

      fireComposition(ta, "compositionend", "konnichiwa");
      flushImeTimers(25);

      expect(received.join("")).toBe("konnichiwa\r");
      expect(received).toEqual(["konnichiwa", "\r"]);
      expect(received.join("")).not.toContain("\n");
    });

    it("non-cancelable insertText('text\\n') outside open composition + paired input emits 'text\\r' once and never double-sends or leaves LF residue", () => {
      const { ta, received } = setupMobileTerm();
      for (const pairedStyle of [
        "segments-null-newline",
        "segments-data-newline",
        "single-data",
      ] as const) {
        expect(received).toEqual([]);
        expect(ta.value).toBe("");

        const bi = fireBeforeInput(ta, "insertText", "text\n", {
          cancelable: false,
          isComposing: false,
        });
        expect(bi.cancelable).toBe(false);
        expect(bi.defaultPrevented).toBe(false);
        browserInsertAndFirePairedInputs(
          ta,
          "insertText",
          "text\n",
          pairedStyle,
          false
        );
        flushImeTimers(25);

        expect(received.join("")).toBe("text\r");
        expect(countOccurrences(received.join(""), "text")).toBe(1);
        expect(countOccurrences(received.join(""), "\r")).toBe(1);
        expect(received.join("")).not.toContain("\n");
        expect(ta.value).toBe("");
        received.length = 0;
      }
    });

    it("non-cancelable insertText('text\\n') with event isComposing=true flag but NO open composition + paired input emits immediately once and never defers forever", () => {
      for (const pairedStyle of [
        "segments-null-newline",
        "single-data",
      ] as const) {
        const { ta, received } = setupMobileTerm();
        expect(received).toEqual([]);

        const bi = fireBeforeInput(ta, "insertText", "text\n", {
          cancelable: false,
          isComposing: true, // IME event flag only; no compositionstart fired
        });
        expect(bi.defaultPrevented).toBe(false);
        browserInsertAndFirePairedInputs(
          ta,
          "insertText",
          "text\n",
          pairedStyle,
          true
        );

        // Must emit immediately (not wait on a compositionend that never comes).
        expect(received.join("")).toBe("text\r");
        flushImeTimers(50);
        expect(received.join("")).toBe("text\r");
        expect(countOccurrences(received.join(""), "text")).toBe(1);
        expect(received.join("")).not.toContain("\n");
        expect(ta.value).toBe("");
      }
    });

    it("non-cancelable insertText('\\n') outside composition with paired input emits exactly one '\\r' and no LF", () => {
      const { ta, received } = setupMobileTerm();
      const bi = fireBeforeInput(ta, "insertText", "\n", {
        cancelable: false,
        isComposing: false,
      });
      expect(bi.defaultPrevented).toBe(false);
      browserInsertAndFirePairedInputs(
        ta,
        "insertText",
        "\n",
        "single-data",
        false
      );
      flushImeTimers(25);

      expect(received).toEqual(["\r"]);
      expect(received.join("")).toBe("\r");
      expect(ta.value).toBe("");
    });
  });

  describe("3. standalone trailing-newline compositionend (no prior Enter beforeinput)", () => {
    it("standalone compositionend('konnichiwa\\n') with textarea value 'konnichiwa\\n' emits konnichiwa once then one CR (never LF)", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("konnichiwa");
      expect(received).toEqual([]);

      // No beforeinput / soft Enter beforehand — the IME commits text + Enter in
      // compositionend itself and leaves committed text + newline in textarea.
      ta.value = "konnichiwa\n";
      ta.setSelectionRange(11, 11);
      fireComposition(ta, "compositionend", "konnichiwa\n");
      expect(received).toEqual([]); // xterm flushes composition asynchronously

      flushImeTimers(25);
      expect(received).toEqual(["konnichiwa", "\r"]);
      expect(received.join("")).toBe("konnichiwa\r");
      expect(received.join("")).not.toContain("\n");

      flushImeTimers(100);
      expect(received.join("")).toBe("konnichiwa\r");
      expect(ta.value).toBe("konnichiwa");
    });

    it("standalone compositionend('\\n') bare newline commit emits exactly one CR and strips textarea LF", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("");
      ta.value = "\n";
      ta.setSelectionRange(1, 1);
      fireComposition(ta, "compositionend", "\n");
      flushImeTimers(25);

      expect(received).toEqual(["\r"]);
      expect(received.join("")).toBe("\r");
      expect(received.join("")).not.toContain("\n");
      expect(ta.value).toBe("");
    });

    it("standalone compositionend('hello\\r\\n') CRLF commit strips both CR and LF and emits hello + one CR", () => {
      const { ta, received, startComposition } = setupMobileTerm();
      startComposition("hello");
      ta.value = "hello\r\n";
      ta.setSelectionRange(7, 7);
      fireComposition(ta, "compositionend", "hello\r\n");
      flushImeTimers(25);

      expect(received.join("")).toBe("hello\r");
      expect(received).toEqual(["hello", "\r"]);
      expect(received.join("")).not.toContain("\n");
    });
  });
});

// ---------------------------------------------------------------------------
// Suite 4: terminal unmount during deferred Enter + listener/timer cleanup
// ---------------------------------------------------------------------------

describe("terminal unmount during deferred Enter and listener/timer cleanup", () => {
  const origInnerWidth = window.innerWidth;

  beforeEach(() => {
    vi.useFakeTimers();
    installMatchMedia();
    FakeWebSocket.instances.length = 0;
    termRegistry.terms.length = 0;
    window.innerWidth = 390;
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("terminal-container")
          ? window.innerWidth
          : 800;
      }
    );
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("terminal-container") ? 600 : 0;
      }
    );
    vi.stubGlobal("WebSocket", FakeWebSocket);
  });

  afterEach(() => {
    cleanup();
    act(() => {
      for (let i = 0; i < 10; i++) vi.advanceTimersByTime(50);
    });
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.innerWidth = origInnerWidth;
    document.body.innerHTML = "";
  });

  function mountMobileTerminal() {
    const view = render(<Terminal />);
    act(() => {
      flushImeTimers(100);
    });
    expect(termRegistry.terms).toHaveLength(1);
    expect(FakeWebSocket.instances).toHaveLength(1);
    const ws = FakeWebSocket.instances[0];
    act(() => {
      ws.readyState = FakeWebSocket.OPEN;
      ws.onopen?.();
      flushImeTimers(50);
    });
    ws.sent = [];
    const term = termRegistry.terms[0] as XTerm;
    const ta = helperTextarea(view.container);
    ta.focus();
    return { ...view, ws, term, ta };
  }

  it("<Terminal /> unmount BEFORE compositionend with deferred soft Enter pending emits zero further bytes and removes normalizer listeners/value hook", () => {
    const { ws, term, ta, unmount } = mountMobileTerminal();
    const received: string[] = [];
    term.onData((d) => received.push(d));

    act(() => {
      fireComposition(ta, "compositionstart", "");
      ta.value = "konnichiwa";
      ta.setSelectionRange(10, 10);
      fireComposition(ta, "compositionupdate", "konnichiwa");
      flushImeTimers(5);

      const enter = fireBeforeInput(ta, "insertLineBreak", null, {
        cancelable: true,
        isComposing: true,
      });
      expect(enter.defaultPrevented).toBe(true);
      expect(inputFrames(ws)).toEqual([]);
      expect(received).toEqual([]);
    });

    // Unmount synchronously while the composition Enter is still deferred.
    act(() => {
      unmount();
    });

    expect(Object.prototype.hasOwnProperty.call(ta, "value")).toBe(false);
    expect(ta.getAttribute("enterkeyhint")).toBeNull();
    expect(ta.getAttribute("inputmode")).toBeNull();
    const sentAtUnmount = ws.sent.length;
    const receivedAtUnmount = received.length;

    // Late IME events on the detached textarea + timer advance must emit zero.
    act(() => {
      const lateBi = fireBeforeInput(ta, "insertLineBreak", null, {
        cancelable: true,
        isComposing: false,
      });
      expect(lateBi.defaultPrevented).toBe(false);
      fireComposition(ta, "compositionend", "konnichiwa\n");
      fireInput(ta, "insertText", "konnichiwa\n", false);
      ta.dispatchEvent(new FocusEvent("blur", { bubbles: false }));
      flushImeTimers(1000);
    });

    expect(inputFrames(ws)).toEqual([]);
    expect(ws.sent.length).toBe(sentAtUnmount);
    expect(received.length).toBe(receivedAtUnmount);
  });

  it("<Terminal /> unmount AFTER compositionend but BEFORE deferred post-flush CR timer runs cancels pending text/CR timers so zero bytes follow", () => {
    const { ws, term, ta, unmount } = mountMobileTerminal();
    const received: string[] = [];
    term.onData((d) => received.push(d));

    act(() => {
      fireComposition(ta, "compositionstart", "");
      ta.value = "konnichiwa";
      ta.setSelectionRange(10, 10);
      fireComposition(ta, "compositionupdate", "konnichiwa");
      flushImeTimers(5);

      // Arms deferred Enter on the open composition.
      fireBeforeInput(ta, "insertLineBreak", null, {
        cancelable: true,
        isComposing: true,
      });
      expect(inputFrames(ws)).toEqual([]);

      // Commit queues BOTH xterm's composition setTimeout(0) AND the
      // normalizer's postFlushTimer for the pending CR.
      ta.value = "konnichiwa\n";
      fireComposition(ta, "compositionend", "konnichiwa\n");
      expect(inputFrames(ws)).toEqual([]);
      expect(received).toEqual([]);

      // Unmount in the SAME task before either timer can run.
      unmount();
      expect(inputFrames(ws)).toEqual([]);
      const sentAtUnmount = ws.sent.length;

      flushImeTimers(1000);
      expect(inputFrames(ws)).toEqual([]);
      expect(ws.sent.length).toBe(sentAtUnmount);
      expect(received).toEqual([]);
      expect(Object.prototype.hasOwnProperty.call(ta, "value")).toBe(false);
    });
  });

  it("createTerminal cleanup during pending post-flush CR + suppression timers removes EVERY normalizer listener with matching options and restores value accessor", () => {
    const el = document.createElement("div");
    el.style.width = "390px";
    el.style.height = "600px";
    document.body.appendChild(el);

    // Create desktop terminal first so mobile normalizer is NOT yet attached.
    const instance = createTerminal(el, false, "dark");
    const ta = helperTextarea(el);
    const parent = ta.parentElement as HTMLElement;
    expect(parent).toBeTruthy();
    expect(ta.getAttribute("enterkeyhint")).toBeNull();
    expect(Object.prototype.hasOwnProperty.call(ta, "value")).toBe(false);

    interface RegisteredListener {
      type: string;
      listener: EventListenerOrEventListenerObject;
      capture: boolean;
    }
    const track = (target: HTMLElement) => {
      const active: RegisteredListener[] = [];
      const origAdd = target.addEventListener.bind(target);
      const origRemove = target.removeEventListener.bind(target);
      const matches = (
        type: string,
        listener: EventListenerOrEventListenerObject,
        opts?: boolean | AddEventListenerOptions | EventListenerOptions
      ) =>
        active.filter(
          (l) =>
            l.type === type &&
            l.listener === listener &&
            l.capture === Boolean(opts)
        );
      target.addEventListener = function (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | AddEventListenerOptions
      ) {
        active.push({
          type,
          listener,
          capture: Boolean(options),
        });
        return origAdd(type, listener, options);
      } as typeof target.addEventListener;
      target.removeEventListener = function (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | EventListenerOptions
      ) {
        const found = matches(type, listener, options);
        for (const f of found) {
          const idx = active.indexOf(f);
          if (idx >= 0) active.splice(idx, 1);
        }
        return origRemove(type, listener, options);
      } as typeof target.removeEventListener;
      return active;
    };

    const activeTa = track(ta);
    const activeParent = track(parent);

    // Attach mobile normalizer via production mobile toggle.
    const sendResize = vi.fn();
    updateTerminalForMobile(instance.term, instance.fitAddon, true, sendResize);

    // Exactly one set of normalizer listeners attached (5 on textarea, 1 input on parent).
    expect(activeTa.map((l) => l.type).sort()).toEqual([
      "beforeinput",
      "blur",
      "compositionend",
      "compositionstart",
      "keydown",
    ]);
    expect(activeParent.map((l) => l.type)).toEqual(["input"]);
    expect(Object.prototype.hasOwnProperty.call(ta, "value")).toBe(true);
    expect(ta.getAttribute("enterkeyhint")).toBe("send");

    const received: string[] = [];
    instance.term.onData((d) => received.push(d));

    // Open composition, end with newline -> postFlushTimer pending, then a
    // non-cancelable insertText('next\n') -> suppressionTimer also pending and
    // postFlushActions appended. Neither timer has run yet.
    fireComposition(ta, "compositionstart", "");
    ta.value = "hi";
    ta.setSelectionRange(2, 2);
    fireComposition(ta, "compositionupdate", "hi");
    flushImeTimers(5);
    fireComposition(ta, "compositionend", "hi\n");
    const bi = fireBeforeInput(ta, "insertText", "next\n", {
      cancelable: false,
      isComposing: false,
    });
    expect(bi.defaultPrevented).toBe(false);
    expect(received).toEqual([]);

    // Production unmount path: instance.cleanup() then term.dispose().
    instance.cleanup();
    instance.term.dispose();
    el.remove();

    // EVERY listener added by the normalizer removed (0 left active).
    expect(activeTa).toEqual([]);
    expect(activeParent).toEqual([]);
    // Instance value accessor hook removed -> prototype accessor restored.
    expect(Object.prototype.hasOwnProperty.call(ta, "value")).toBe(false);
    expect(ta.getAttribute("enterkeyhint")).toBeNull();
    expect(ta.getAttribute("inputmode")).toBeNull();

    // Firing late events and advancing timers emits nothing and prevents nothing.
    const lateEnter = fireBeforeInput(ta, "insertLineBreak", null, {
      cancelable: true,
      isComposing: false,
    });
    expect(lateEnter.defaultPrevented).toBe(false);
    ta.value = "next\n";
    fireInput(ta, "insertText", "next", false);
    fireInput(ta, "insertLineBreak", null, false);
    fireComposition(ta, "compositionend", "hi\n");
    flushImeTimers(1000);
    expect(received).toEqual([]);
  });
});
