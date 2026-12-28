// @vitest-environment jsdom
/**
 * Exact terminal paste acceptance tests for remaining sub-claims in
 * docs/acceptance.md lines 55-57 that existing suites do not pin:
 *  - Paired native `paste` PLUS the non-prevented browser default
 *    `beforeinput` (`insertFromPaste`, cancelable and not default-prevented)
 *    and its paired `input` event(s) afterwards -> payload still emitted
 *    exactly once (never twice), including under mode 2004 ON and when `paste`
 *    is targeted at a `.xterm-screen` descendant.
 *  - >500 KB, 20,000-line mixed-Unicode payload (λ, 🚀, ✓, tabs, alternating
 *    CRLF/LF) with bracketed-paste mode 2004 ON delivered as ONE exact WS
 *    `input` frame with single markers, CR-normalized body, and no trailing CR
 *    or LF, with matching UTF-8 byte lengths.
 *
 * Uses real xterm via real createTerminal (wrapped only to capture instances),
 * real useTerminalConnection + websocket-connection, and a fake WebSocket
 * transport. Only GPU renderer, resize/touch plumbing, and layout chrome are
 * stubbed (same pattern as terminal-copy-paste-acceptance.test.tsx).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, act, waitFor } from "@testing-library/react";
import type { Terminal as XTerm } from "@xterm/xterm";

const termRegistry = vi.hoisted(() => ({
  terms: [] as XTerm[],
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() },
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

vi.mock("@/components/Terminal/hooks/touch-scroll", () => ({
  setupTouchScroll: vi.fn(() => vi.fn()),
}));
vi.mock("@/components/Terminal/hooks/resize-handlers", () => ({
  setupResizeHandlers: vi.fn(() => vi.fn()),
}));
vi.mock("@/components/Terminal/hooks/useTerminalGestures", () => ({
  useTerminalGestures: vi.fn(),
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

const ESC = String.fromCharCode(27);

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = FakeWebSocket.OPEN;
  sent: string[] = [];
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  readonly url: string;

  constructor(url: string) {
    this.url = url;
    FakeWebSocket.instances.push(this);
  }

  send(data: string): void {
    this.sent.push(String(data));
  }

  close(): void {
    this.readyState = FakeWebSocket.CLOSED;
  }
}

function parsedFrames(
  ws: FakeWebSocket
): Array<{ type: string; data?: string }> {
  return ws.sent.map((raw) => {
    expect(typeof raw).toBe("string");
    return JSON.parse(raw) as { type: string; data?: string };
  });
}

function inputFrames(ws: FakeWebSocket): string[] {
  return parsedFrames(ws)
    .filter((m) => m.type === "input")
    .map((m) => m.data ?? "");
}

function inputWsRawFrames(ws: FakeWebSocket): string[] {
  return ws.sent.filter(
    (raw) => (JSON.parse(raw) as { type: string }).type === "input"
  );
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function helperTextarea(root: ParentNode): HTMLTextAreaElement {
  const ta = root.querySelector(
    ".xterm-helper-textarea"
  ) as HTMLTextAreaElement | null;
  if (!ta) throw new Error("xterm helper textarea not found");
  return ta;
}

function dispatchPaste(target: EventTarget, text: string): ClipboardEvent {
  const event = new Event("paste", {
    bubbles: true,
    cancelable: true,
  }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", {
    value: {
      items: [{ kind: "string", type: "text/plain", getAsFile: () => null }],
      types: ["text/plain"],
      getData: (type: string) =>
        type === "text/plain" || type === "text" ? text : "",
    },
  });
  target.dispatchEvent(event);
  return event;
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
  data: string | null
): void {
  el.dispatchEvent(
    new InputEvent("input", {
      inputType,
      data,
      bubbles: true,
      cancelable: false,
      composed: true,
    })
  );
}

/**
 * Simulate Chromium's non-prevented default `insertFromPaste` insertion after
 * `paste`: beforeinput (cancelable, verified NOT default-prevented), textarea
 * DOM insertion, and paired `input` event(s). `pairedStyle` selects either a
 * single full-data `input` event or segment + newline-notification `input`s.
 */
function simulateNonPreventedPasteInsertion(
  ta: HTMLTextAreaElement,
  text: string,
  pairedStyle: "single-data" | "segments"
): InputEvent {
  const bi = fireBeforeInput(ta, "insertFromPaste", text, {
    cancelable: true,
    isComposing: false,
  });
  expect(bi.cancelable).toBe(true);
  expect(bi.defaultPrevented).toBe(false);

  if (!bi.defaultPrevented) {
    const start = ta.selectionStart;
    const end = ta.selectionEnd;
    ta.value = ta.value.slice(0, start) + text + ta.value.slice(end);
    ta.setSelectionRange(start + text.length, start + text.length);

    if (pairedStyle === "single-data") {
      fireInput(ta, "insertFromPaste", text);
    } else {
      const normalized = text.replace(/\r\n?/g, "\n");
      const segments = normalized.split("\n");
      for (let i = 0; i < segments.length; i++) {
        if (segments[i].length > 0) {
          fireInput(ta, "insertFromPaste", segments[i]);
        }
        if (i < segments.length - 1) {
          fireInput(ta, "insertLineBreak", null);
        }
      }
    }
  }
  return bi;
}

async function writeTerm(term: XTerm, data: string): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => term.write(data, resolve));
    await new Promise((r) => setTimeout(r, 5));
  });
}

async function flushRealTimers(ms = 50): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

interface MountedOne {
  term: XTerm;
  container: HTMLElement;
  ws: FakeWebSocket;
  ta: HTMLTextAreaElement;
  unmount: () => void;
}

async function mountDesktopTerm(): Promise<MountedOne> {
  window.innerWidth = 1000;
  const view = render(<Terminal />);
  await flushRealTimers(30);
  expect(termRegistry.terms).toHaveLength(1);
  expect(FakeWebSocket.instances).toHaveLength(1);
  const term = termRegistry.terms[0];
  const ws = FakeWebSocket.instances[0];
  const ta = helperTextarea(view.container);
  ta.focus();
  ws.sent = [];
  return {
    term,
    container: view.container,
    ws,
    ta,
    unmount: view.unmount,
  };
}

describe("terminal paste exact-once acceptance — remaining claims (real xterm + fake WS)", () => {
  let origMatchMedia: typeof window.matchMedia;
  let origInnerWidth: number;
  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    termRegistry.terms.length = 0;
    FakeWebSocket.instances.length = 0;
    origMatchMedia = window.matchMedia;
    origInnerWidth = window.innerWidth;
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
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("terminal-container")
          ? window.innerWidth
          : 0;
      }
    );
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("terminal-container") ? 600 : 0;
      }
    );
    vi.stubGlobal(
      "requestAnimationFrame",
      (cb: FrameRequestCallback) =>
        setTimeout(() => cb(performance.now()), 0) as unknown as number
    );
    vi.stubGlobal("cancelAnimationFrame", (id: number) =>
      clearTimeout(id as unknown as NodeJS.Timeout)
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    vi.stubGlobal("WebSocket", FakeWebSocket);
    fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.matchMedia = origMatchMedia;
    window.innerWidth = origInnerWidth;
    document.body.innerHTML = "";
  });

  it("paired native paste + non-prevented beforeinput('insertFromPaste') + single paired input emits exact CRLF/LF payload ONCE (twice in a row)", async () => {
    const { ws, ta } = await mountDesktopTerm();
    const raw = "echo one\necho two\r\necho three";

    dispatchPaste(ta, raw);
    simulateNonPreventedPasteInsertion(ta, raw, "single-data");
    await flushRealTimers(60);

    expect(inputFrames(ws)).toEqual(["echo one\recho two\recho three"]);
    // Textarea residue from the simulated default insertion must never leak a
    // second copy of the payload on later flush timers.
    await flushRealTimers(60);
    expect(inputFrames(ws)).toEqual(["echo one\recho two\recho three"]);

    ws.sent = [];
    ta.setSelectionRange(0, ta.value.length);
    dispatchPaste(ta, raw);
    simulateNonPreventedPasteInsertion(ta, raw, "single-data");
    await flushRealTimers(60);

    expect(inputFrames(ws)).toEqual(["echo one\recho two\recho three"]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("paired native paste on .xterm-screen + non-prevented beforeinput/input with segment+newline paired input events emits payload exactly once", async () => {
    const { term, ws, ta } = await mountDesktopTerm();
    const termEl = term.element;
    if (!termEl) throw new Error("xterm element missing");
    const screenEl =
      (termEl.querySelector(".xterm-screen") as HTMLElement | null) ?? termEl;

    const raw = "alpha\nbeta\ngamma";
    // Focus helper textarea as a real browser does for a terminal paste.
    ta.focus();
    dispatchPaste(screenEl, raw);
    simulateNonPreventedPasteInsertion(ta, raw, "segments");
    await flushRealTimers(60);

    expect(inputFrames(ws)).toEqual(["alpha\rbeta\rgamma"]);
    expect(inputFrames(ws).join("")).not.toContain("\n");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("mode 2004 ON: paired native paste + non-prevented beforeinput/input emits ONE bracketed WS frame with markers once and no trailing CR", async () => {
    const { term, ws, ta } = await mountDesktopTerm();
    await writeTerm(term, `${ESC}[?2004h`);
    ws.sent = [];

    const raw = "one\r\ntwo\nthree";
    dispatchPaste(ta, raw);
    simulateNonPreventedPasteInsertion(ta, raw, "single-data");
    await flushRealTimers(60);

    expect(inputFrames(ws)).toEqual([`${ESC}[200~one\rtwo\rthree${ESC}[201~`]);
    expect(countOccurrences(inputFrames(ws)[0], `${ESC}[200~`)).toBe(1);
    expect(countOccurrences(inputFrames(ws)[0], `${ESC}[201~`)).toBe(1);
    expect(inputFrames(ws)[0].endsWith(`${ESC}[201~`)).toBe(true);
    expect(inputFrames(ws)[0].endsWith("\r")).toBe(false);
    expect(inputFrames(ws)[0]).not.toContain("\n");

    ws.sent = [];
    ta.setSelectionRange(0, 0);
    const second = "second\npaste";
    dispatchPaste(ta, second);
    simulateNonPreventedPasteInsertion(ta, second, "segments");
    await flushRealTimers(60);

    expect(inputFrames(ws)).toEqual([`${ESC}[200~second\rpaste${ESC}[201~`]);
    expect(countOccurrences(inputFrames(ws)[0], `${ESC}[200~`)).toBe(1);
    expect(countOccurrences(inputFrames(ws)[0], `${ESC}[201~`)).toBe(1);
  });

  it("mode 2004 ON: 20,000-line >500 KB mixed Unicode payload (λ, 🚀, ✓, tabs, alternating CRLF/LF) is ONE exact WS input frame with markers and no trailing CR", async () => {
    const { term, ws, ta } = await mountDesktopTerm();
    await writeTerm(term, `${ESC}[?2004h`);
    ws.sent = [];

    const lines = Array.from({ length: 20_000 }, (_, i) => {
      const tab = i % 2 === 0 ? "\t" : "\t\t";
      return `L${i}${tab}λ-${i % 17}🚀✓${"ユニコード✓".repeat((i % 3) + 1)}${tab}🚀end`;
    });
    // Join 20,000 lines with strictly alternating CRLF / LF separators (no
    // separator after the final line so expected body itself has no trailing CR).
    let raw = "";
    for (let i = 0; i < lines.length; i++) {
      raw += lines[i];
      if (i < lines.length - 1) raw += i % 2 === 0 ? "\r\n" : "\n";
    }

    expect(lines).toHaveLength(20_000);
    expect(raw.length).toBeGreaterThan(500_000);
    expect(raw).toContain("λ");
    expect(raw).toContain("🚀");
    expect(raw).toContain("✓");
    expect(raw).toContain("\t");
    expect(raw).toContain("\r\n");
    expect(raw.replace(/\r\n/g, "").length).toBeLessThan(raw.length); // bare LF present too
    expect(raw.replace(/\r\n/g, "").includes("\n")).toBe(true);

    const expectedBody = raw.replace(/\r?\n/g, "\r");
    const expectedFrame = `${ESC}[200~${expectedBody}${ESC}[201~`;
    expect(expectedBody.endsWith("\r")).toBe(false);

    dispatchPaste(ta, raw);
    await flushRealTimers(80);

    // Exactly ONE WS `input` frame, exact deep equality of payload bytes.
    const rawInputFrames = inputWsRawFrames(ws);
    expect(rawInputFrames).toHaveLength(1);
    const decoded = JSON.parse(rawInputFrames[0]) as {
      type: string;
      data: string;
    };
    expect(decoded).toEqual({ type: "input", data: expectedFrame });

    const frames = inputFrames(ws);
    expect(frames).toEqual([expectedFrame]);
    expect(frames[0]).toBe(expectedFrame);
    expect(frames[0].length).toBe(expectedFrame.length);
    expect(Buffer.byteLength(frames[0], "utf8")).toBe(
      Buffer.byteLength(expectedFrame, "utf8")
    );
    expect(Buffer.byteLength(expectedBody, "utf8")).toBe(
      Buffer.byteLength(expectedFrame, "utf8") -
        Buffer.byteLength(`${ESC}[200~${ESC}[201~`, "utf8")
    );

    const joined = frames.join("");
    expect(countOccurrences(joined, `${ESC}[200~`)).toBe(1);
    expect(countOccurrences(joined, `${ESC}[201~`)).toBe(1);
    expect(joined.endsWith(`${ESC}[201~`)).toBe(true);
    expect(joined.endsWith("\r")).toBe(false);
    expect(joined).not.toContain("\n");
    expect(joined).not.toContain("\r\r");
    expect(joined.slice(`${ESC}[200~`.length, -`${ESC}[201~`.length)).toBe(
      expectedBody
    );
    expect(ta.value).toBe("");
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("mode 2004 OFF: 20,000-line >500 KB mixed Unicode payload matches exact CR-normalized bytes and UTF-8 byte length in one frame", async () => {
    const { ws, ta } = await mountDesktopTerm();

    const lines = Array.from(
      { length: 20_000 },
      (_, i) => `row-${i}\tλ🚀✓ ${"x".repeat(20 + (i % 9))}`
    );
    const raw = lines
      .map((line, i) => line + (i % 2 === 0 ? "\r\n" : "\n"))
      .join("");
    expect(raw.length).toBeGreaterThan(500_000);
    const expected = raw.replace(/\r?\n/g, "\r");

    dispatchPaste(ta, raw);
    await waitFor(() => expect(inputFrames(ws)).toHaveLength(1));
    await flushRealTimers(50);

    const frames = inputFrames(ws);
    expect(frames).toEqual([expected]);
    expect(Buffer.byteLength(frames[0], "utf8")).toBe(
      Buffer.byteLength(expected, "utf8")
    );
    expect(frames[0]).not.toContain("\n");
  });
});
