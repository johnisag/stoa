// @vitest-environment jsdom
/**
 * Terminal copy/paste acceptance & regression tests.
 *
 * Unlike terminal-upload-paste.test.tsx (which mocks xterm and terminal-init),
 * these tests run REAL xterm instances via real createTerminal + real
 * useTerminalConnection + real websocket-connection, with only the WebSocket
 * transport (a deterministic in-memory FakeWebSocket), GPU renderer, and
 * layout-dependent chrome stubbed. That locks the end-to-end contract from DOM
 * keydown/paste/copy events to the exact `{type:"input", data}` frames that
 * would be written to the pty:
 *
 *  1. Terminal selection copy (Ctrl+C / Cmd+C / Ctrl+Shift+C, native copy event,
 *     select-mode Copy, non-secure-context execCommand fallback).
 *  2. Terminal-aware Ctrl+C: interrupts (ETX \x03 to pty) when nothing is
 *     selected instead of blindly copying, and never interrupts when copying
 *     a live selection (or when focus is outside the terminal).
 *  3. Exact-once multiline and large paste (LF and CRLF normalization, no byte
 *     loss/duplication, no stray textarea residue).
 *  4. Bracketed paste preservation (mode 2004 on -> one ESC[200~/201~ pair with
 *     no trailing Enter; mode 2004 off -> plain CR-normalized text).
 *  5. No duplicate paste from overlapping handlers (ancestor/document bubble
 *     handlers that also paste, multi-Terminal mounts, image+text clipboards),
 *     and terminal-aware Ctrl+V (native paste must not be replaced by \x16).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  cleanup,
  act,
  waitFor,
  fireEvent,
} from "@testing-library/react";
import { createRef } from "react";
import type { Terminal as XTerm } from "@xterm/xterm";

const termRegistry = vi.hoisted(() => ({
  terms: [] as unknown[],
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

// Wrap (do not replace) createTerminal so we retain access to each real xterm
// instance for buffer seeding, selection, and DECSET 2004 writes.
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

// GPU renderer pulls WebGL/canvas contexts jsdom cannot provide. Keep the real
// terminal-init.ts (selection copy + keydown handler) and real @xterm/xterm.
vi.mock("@/components/Terminal/hooks/terminal-renderer", () => ({
  loadRenderer: vi.fn(() => "canvas"),
}));

// Layout-dependent chrome around the terminal is not under test here.
vi.mock("@/components/Terminal/hooks/touch-scroll", () => ({
  setupTouchScroll: vi.fn(() => vi.fn()),
}));
vi.mock("@/components/Terminal/hooks/resize-handlers", () => ({
  setupResizeHandlers: vi.fn(() => vi.fn()),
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

import { Terminal, type TerminalHandle } from "@/components/Terminal";
import { toast } from "sonner";

const ESC = String.fromCharCode(27);
const ETX = String.fromCharCode(3); // Ctrl+C (SIGINT byte)
const SYN = String.fromCharCode(22); // \x16 literal-next control byte

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances: FakeWebSocket[] = [];

  readyState = 1;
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

/** All `{type:"input"}` payloads sent over a given socket, in order. */
function inputFrames(ws: FakeWebSocket): string[] {
  return ws.sent
    .map((raw) => JSON.parse(raw) as { type: string; data?: string })
    .filter((m) => m.type === "input")
    .map((m) => m.data ?? "");
}

function clearFrames(...wsList: FakeWebSocket[]): void {
  for (const ws of wsList) ws.sent.length = 0;
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

function textItem() {
  return { kind: "string", type: "text/plain", getAsFile: () => null };
}

function dispatchPaste(
  target: EventTarget,
  text: string,
  items: unknown[] = [textItem()]
): ClipboardEvent {
  const event = new Event("paste", {
    bubbles: true,
    cancelable: true,
  }) as ClipboardEvent;
  const store: Record<string, string> = {
    "text/plain": text,
    text,
  };
  Object.defineProperty(event, "clipboardData", {
    value: {
      items,
      types: ["text/plain"],
      getData: (type: string) => store[type] ?? "",
      setData: (type: string, value: string) => {
        store[type] = value;
      },
    },
  });
  target.dispatchEvent(event);
  return event;
}

/**
 * Faithful browser keyboard-to-clipboard contract: a native `paste` event is
 * fired for Ctrl+V / Cmd+V / Ctrl+Shift+V ONLY when the keydown event was not
 * default-prevented by a page/terminal handler.
 */
function pressPasteChord(
  target: EventTarget,
  keyInit: Parameters<typeof dispatchKey>[1],
  clipboardText: string
): { keyEvent: KeyboardEvent; pasteEvent: ClipboardEvent | null } {
  const keyEvent = dispatchKey(target, keyInit);
  let pasteEvent: ClipboardEvent | null = null;
  if (!keyEvent.defaultPrevented) {
    pasteEvent = dispatchPaste(target, clipboardText);
  }
  return { keyEvent, pasteEvent };
}

function dispatchKey(
  target: EventTarget,
  init: {
    key: string;
    keyCode: number;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
  }
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    which: init.keyCode,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

const originalClipboard = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard"
);

function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value,
  });
}

function helperTextarea(root: ParentNode): HTMLTextAreaElement {
  const ta = root.querySelector(
    ".xterm-helper-textarea"
  ) as HTMLTextAreaElement | null;
  if (!ta) throw new Error("xterm helper textarea not found");
  return ta;
}

async function flushXterm(): Promise<void> {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });
}

async function writeTerm(term: XTerm, data: string): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => term.write(data, resolve));
    await new Promise((r) => setTimeout(r, 5));
  });
}

interface MountedTerminal {
  term: XTerm;
  container: HTMLElement;
  handle: TerminalHandle;
  ws: FakeWebSocket;
  ta: HTMLTextAreaElement;
}

async function mountTerminals(count = 1): Promise<{
  items: MountedTerminal[];
  root: HTMLElement;
}> {
  const refs = Array.from({ length: count }, () => createRef<TerminalHandle>());
  const view = render(
    <>
      {refs.map((ref, i) => (
        <Terminal key={i} ref={ref} />
      ))}
    </>
  );
  await flushXterm();
  const containers = Array.from(
    view.container.querySelectorAll(".terminal-container")
  ) as HTMLElement[];
  const terms = termRegistry.terms as XTerm[];
  const sockets = FakeWebSocket.instances;
  expect(containers).toHaveLength(count);
  expect(terms).toHaveLength(count);
  expect(sockets.length).toBeGreaterThanOrEqual(count);
  const wsOffset = sockets.length - count;
  const items = containers.map((container, i) => {
    const term = terms[i];
    if (!term) throw new Error("xterm instance not created");
    const termEl = term.element;
    if (!termEl) throw new Error("xterm element not opened");
    expect(container.contains(termEl)).toBe(true);
    const handle = refs[i].current;
    const ws = sockets[wsOffset + i];
    if (!handle) throw new Error("TerminalHandle not exposed");
    if (!ws) throw new Error("WebSocket instance missing");
    return {
      term,
      container,
      handle,
      ws,
      ta: helperTextarea(container),
    };
  });
  return { items, root: view.container };
}

describe("terminal copy/paste acceptance (real xterm + real input pipeline)", () => {
  let writeText: ReturnType<typeof vi.fn>;
  let execCommand: ReturnType<typeof vi.fn>;
  let originalMatchMedia: typeof window.matchMedia | undefined;
  let originalExecCommand: typeof document.execCommand | undefined;

  beforeEach(() => {
    termRegistry.terms.length = 0;
    FakeWebSocket.instances = [];
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.success).mockClear();
    writeText = vi.fn(async () => {});
    setClipboard({ writeText, readText: vi.fn(async () => "") });

    originalMatchMedia = window.matchMedia;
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

    originalExecCommand = document.execCommand;
    execCommand = vi.fn(() => true);
    (
      document as unknown as { execCommand: typeof document.execCommand }
    ).execCommand = execCommand as unknown as typeof document.execCommand;

    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.classList.contains("terminal-container") ? 800 : 0;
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
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (originalMatchMedia) window.matchMedia = originalMatchMedia;
    if (originalExecCommand) {
      document.execCommand = originalExecCommand;
    } else {
      delete (document as unknown as { execCommand?: unknown }).execCommand;
    }
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
    document.body.innerHTML = "";
  });

  describe("1. terminal selection copy", () => {
    it("Ctrl+C with a live xterm selection copies selection to clipboard.writeText once and never interrupts", async () => {
      const { items } = await mountTerminals();
      const { term, ws, ta } = items[0];
      await writeTerm(term, "hello world\r\n");
      term.select(0, 0, 5);
      expect(term.getSelection()).toBe("hello");
      ta.focus();
      clearFrames(ws);

      const ev = dispatchKey(ta, {
        key: "c",
        keyCode: 67,
        ctrlKey: true,
      });

      expect(ev.defaultPrevented).toBe(true);
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith("hello");
      expect(inputFrames(ws)).toEqual([]);
    });

    it("Cmd/Ctrl+Meta+C and Ctrl+Shift+C with a selection copy once without sending interrupt", async () => {
      const { items } = await mountTerminals();
      const { term, ws, ta } = items[0];
      await writeTerm(term, "selected output\r\n");
      term.select(0, 0, 8);
      expect(term.getSelection()).toBe("selected");
      ta.focus();

      dispatchKey(ta, { key: "c", keyCode: 67, metaKey: true });
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenLastCalledWith("selected");
      expect(inputFrames(ws)).toEqual([]);

      dispatchKey(ta, {
        key: "C",
        keyCode: 67,
        ctrlKey: true,
        shiftKey: true,
      });
      expect(writeText).toHaveBeenCalledTimes(2);
      expect(writeText).toHaveBeenLastCalledWith("selected");
      expect(inputFrames(ws)).toEqual([]);
    });

    it("native browser copy event (context menu) puts the xterm selection on clipboardData and prevents default", async () => {
      const { items } = await mountTerminals();
      const { term, ws, ta } = items[0];
      await writeTerm(term, "hello world\r\n");
      term.select(0, 0, 5);
      expect(term.hasSelection()).toBe(true);
      clearFrames(ws);

      const setData = vi.fn();
      const copyEvent = new Event("copy", {
        bubbles: true,
        cancelable: true,
      }) as ClipboardEvent;
      Object.defineProperty(copyEvent, "clipboardData", {
        value: { setData, getData: () => "" },
      });
      ta.dispatchEvent(copyEvent);

      expect(copyEvent.defaultPrevented).toBe(true);
      expect(setData).toHaveBeenCalledWith("text/plain", "hello");
      expect(inputFrames(ws)).toEqual([]);
    });

    it("selection copy falls back to execCommand('copy') when clipboard API is missing or writeText rejects, without DOM leaks", async () => {
      const { items } = await mountTerminals();
      const { term, ws, ta } = items[0];
      await writeTerm(term, "fallback text\r\n");
      term.select(0, 0, 8);
      ta.focus();
      clearFrames(ws);

      const textareaCount = () => document.querySelectorAll("textarea").length;
      const baseline = textareaCount();

      // Case A: non-secure context (navigator.clipboard undefined).
      setClipboard(undefined);
      dispatchKey(ta, { key: "c", keyCode: 67, ctrlKey: true });
      expect(execCommand).toHaveBeenCalledTimes(1);
      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(textareaCount()).toBe(baseline);

      // Case B: async Clipboard API present but permission denied -> async fallback.
      execCommand.mockClear();
      setClipboard({
        writeText: vi.fn(async () => {
          throw new Error("permission denied");
        }),
      });
      dispatchKey(ta, { key: "c", keyCode: 67, ctrlKey: true });
      await waitFor(() => expect(execCommand).toHaveBeenCalledTimes(1));
      expect(execCommand).toHaveBeenCalledWith("copy");
      expect(textareaCount()).toBe(baseline);
      expect(inputFrames(ws)).toEqual([]);
    });

    it("desktop select-mode Copy button copies DOM selection and closes overlay without touching pty input", async () => {
      const { items, root } = await mountTerminals();
      const { term, ws } = items[0];
      await writeTerm(term, "alpha beta\r\ngamma delta\r\n");
      clearFrames(ws);

      const openBtn = root.querySelector(
        'button[aria-label="Select text to copy"]'
      ) as HTMLButtonElement;
      expect(openBtn).toBeTruthy();
      fireEvent.click(openBtn);

      const pre = root.querySelector("pre");
      expect(pre?.textContent).toContain("alpha beta");
      expect(pre?.textContent).toContain("gamma delta");

      vi.spyOn(window, "getSelection").mockReturnValue({
        toString: () => "alpha beta",
      } as unknown as Selection);

      const copyBtn = Array.from(root.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Copy"
      ) as HTMLButtonElement;
      expect(copyBtn).toBeTruthy();
      fireEvent.click(copyBtn);

      expect(writeText).toHaveBeenCalledTimes(1);
      expect(writeText).toHaveBeenCalledWith("alpha beta");
      expect(root.querySelector("pre")).toBeNull();
      expect(inputFrames(ws)).toEqual([]);
    });
  });

  describe("2. terminal-aware Ctrl+C", () => {
    it("Ctrl+C with NO selection sends ETX (\\x03) to the PTY via WebSocket input and never writes clipboard", async () => {
      const { items } = await mountTerminals();
      const { term, ws, ta } = items[0];
      await writeTerm(term, "running process\r\n");
      term.clearSelection();
      ta.focus();
      clearFrames(ws);

      dispatchKey(ta, { key: "c", keyCode: 67, ctrlKey: true });

      expect(inputFrames(ws).join("")).toBe(ETX);
      expect(inputFrames(ws)).not.toContain("");
      expect(writeText).not.toHaveBeenCalled();
      expect(execCommand).not.toHaveBeenCalled();
    });

    it("Ctrl+C on an empty-string selection (hasSelection true, getSelection '') still interrupts rather than copying", async () => {
      const { items } = await mountTerminals();
      const { term, ws, ta } = items[0];
      ta.focus();
      // xterm can hold an active selection range over blank cells whose text
      // is "" — must never swallow Ctrl+C into a blank clipboard write.
      term.select(0, 0, 4);
      expect(term.getSelection()).toBe("");
      clearFrames(ws);

      dispatchKey(ta, { key: "c", keyCode: 67, ctrlKey: true });

      expect(inputFrames(ws).join("")).toBe(ETX);
      expect(writeText).not.toHaveBeenCalled();
      expect(execCommand).not.toHaveBeenCalled();
    });

    it("selection -> Ctrl+C copies without killing the command; clearing selection -> next Ctrl+C interrupts", async () => {
      const { items } = await mountTerminals();
      const { term, ws, ta } = items[0];
      await writeTerm(term, "sleep 100\r\n");
      term.select(0, 0, 5);
      ta.focus();
      clearFrames(ws);

      dispatchKey(ta, { key: "c", keyCode: 67, ctrlKey: true });
      expect(writeText).toHaveBeenCalledTimes(1);
      expect(inputFrames(ws)).toEqual([]);

      term.clearSelection();
      dispatchKey(ta, { key: "c", keyCode: 67, ctrlKey: true });
      expect(inputFrames(ws)).toEqual([ETX]);
      expect(writeText).toHaveBeenCalledTimes(1);
    });

    it("Ctrl+C when focus is OUTSIDE the terminal neither copies terminal selection nor prevents default", async () => {
      const { items } = await mountTerminals();
      const { term, ws } = items[0];
      await writeTerm(term, "terminal text\r\n");
      term.select(0, 0, 8);
      expect(term.getSelection()).toBe("terminal");

      const outside = document.createElement("input");
      document.body.appendChild(outside);
      outside.focus();
      expect(document.activeElement).toBe(outside);
      clearFrames(ws);

      const ev = dispatchKey(outside, {
        key: "c",
        keyCode: 67,
        ctrlKey: true,
      });
      expect(ev.defaultPrevented).toBe(false);
      expect(writeText).not.toHaveBeenCalled();
      expect(inputFrames(ws)).toEqual([]);
    });

    it("toolbar/interrupt path (handle.sendInput('\\x03')) delivers interrupt once without touching clipboard", async () => {
      const { items } = await mountTerminals();
      const { handle, ws } = items[0];
      clearFrames(ws);
      act(() => {
        handle.sendInput(ETX);
      });
      expect(inputFrames(ws)).toEqual([ETX]);
      expect(writeText).not.toHaveBeenCalled();
    });
  });

  describe("3. exact-once multiline and large paste", () => {
    it("native paste normalizes LF and CRLF to CR, delivers exactly one input payload, and adds no extra Enter or upload", async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal("fetch", fetchSpy);
      const { items } = await mountTerminals();
      const { ws, ta } = items[0];
      clearFrames(ws);

      dispatchPaste(ta, "echo one\necho two\r\necho three");

      const frames = inputFrames(ws);
      expect(frames).toEqual(["echo one\recho two\recho three"]);
      expect(frames.join("")).not.toContain("\n");
      expect(ta.value).toBe("");
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("paste targeted at a descendant inside .xterm (screen div) does NOT trigger both of xterm's paste listeners", async () => {
      const { items } = await mountTerminals();
      const { term, ws, ta } = items[0];
      ta.focus();
      clearFrames(ws);

      const termEl = term.element;
      if (!termEl) throw new Error("xterm element not opened");
      const screenEl =
        (termEl.querySelector(".xterm-screen") as HTMLElement | null) ?? termEl;
      dispatchPaste(screenEl, "screen target\nline2");

      expect(inputFrames(ws)).toEqual(["screen target\rline2"]);
    });

    it("consecutive pastes are each delivered exactly once (no cross-paste accumulation from textarea value)", async () => {
      const { items } = await mountTerminals();
      const { ws, ta } = items[0];
      clearFrames(ws);

      dispatchPaste(ta, "first line\nsecond line");
      dispatchPaste(ta, "third line");
      dispatchPaste(ta, "fourth\r\nfifth");

      expect(inputFrames(ws)).toEqual([
        "first line\rsecond line",
        "third line",
        "fourth\rfifth",
      ]);
      expect(ta.value).toBe("");
    });

    it("large paste (~600 KB multiline with unicode and mixed CRLF) arrives byte-for-byte intact and exactly once", async () => {
      const { items } = await mountTerminals();
      const { ws, ta } = items[0];
      clearFrames(ws);

      const lines = Array.from(
        { length: 20000 },
        (_, i) =>
          `line-${i}: λ🚀✓ ${"ab".repeat((i % 7) + 3)} ${i % 3 === 0 ? "\t" : ""}`
      );
      // Mix LF and CRLF endings deterministically.
      let raw = "";
      for (let i = 0; i < lines.length; i++) {
        raw += lines[i] + (i % 2 === 0 ? "\r\n" : "\n");
      }
      const expected = raw.replace(/\r?\n/g, "\r");
      expect(raw.length).toBeGreaterThan(500_000);

      dispatchPaste(ta, raw);

      const frames = inputFrames(ws);
      expect(frames.length).toBe(1);
      expect(frames.join("").length).toBe(expected.length);
      expect(frames.join("")).toBe(expected);
      expect(ta.value).toBe("");
    });

    it("Paste button via clipboard.read('text/plain') and readText() fallback each paste once through xterm", async () => {
      const { items, root } = await mountTerminals();
      const { term, ws } = items[0];
      const focusSpy = vi.spyOn(term, "focus");

      const getType = vi.fn(async () => ({
        text: async () => "button text\nsecond row",
      }));
      setClipboard({
        read: vi.fn(async () => [{ types: ["text/plain"], getType }]),
      });
      const pasteBtn = root.querySelector(
        'button[aria-label="Paste from clipboard"]'
      ) as HTMLButtonElement;
      fireEvent.click(pasteBtn);

      await waitFor(() =>
        expect(inputFrames(ws)).toEqual(["button text\rsecond row"])
      );
      expect(focusSpy).toHaveBeenCalled();
      expect(getType).toHaveBeenCalledWith("text/plain");

      // Fallback path: clipboard.read unavailable -> readText().
      clearFrames(ws);
      setClipboard({
        readText: vi.fn(async () => "fallback paste\nrow2"),
      });
      fireEvent.click(pasteBtn);
      await waitFor(() =>
        expect(inputFrames(ws)).toEqual(["fallback paste\rrow2"])
      );
      expect(root.querySelectorAll("textarea").length).toBeGreaterThan(0);
    });
  });

  describe("4. bracketed paste preservation", () => {
    it("mode 2004 ON: native paste wraps once in ESC[200~...201~, normalizes newlines to CR, and appends NO Enter", async () => {
      const { items } = await mountTerminals();
      const { term, ws, ta } = items[0];
      await writeTerm(term, `${ESC}[?2004h`);
      clearFrames(ws);

      dispatchPaste(ta, "echo one\necho two");

      const expected = `${ESC}[200~echo one\recho two${ESC}[201~`;
      const frames = inputFrames(ws);
      expect(frames).toEqual([expected]);
      const joined = frames.join("");
      expect(countOccurrences(joined, `${ESC}[200~`)).toBe(1);
      expect(countOccurrences(joined, `${ESC}[201~`)).toBe(1);
      expect(joined.endsWith(`${ESC}[201~`)).toBe(true);
      expect(joined).not.toContain("\n");
    });

    it("mode 2004 toggles: disabling bracketed paste (DECRST 2004) returns pastes to plain CR-normalized text", async () => {
      const { items } = await mountTerminals();
      const { term, ws, ta } = items[0];
      await writeTerm(term, `${ESC}[?2004h`);
      await writeTerm(term, `${ESC}[?2004l`);
      clearFrames(ws);

      dispatchPaste(ta, "plain\npaste");

      expect(inputFrames(ws)).toEqual(["plain\rpaste"]);
      expect(inputFrames(ws).join("")).not.toContain(`${ESC}[200~`);
    });

    it("mode 2004 ON: CRLF clipboard content collapses to single CR inside brackets (never CRCR)", async () => {
      const { items } = await mountTerminals();
      const { term, ws, ta } = items[0];
      await writeTerm(term, `${ESC}[?2004h`);
      clearFrames(ws);

      dispatchPaste(ta, "one\r\ntwo\r\nthree");

      const expected = `${ESC}[200~one\rtwo\rthree${ESC}[201~`;
      expect(inputFrames(ws)).toEqual([expected]);
      expect(inputFrames(ws)[0]).not.toContain("\r\r");
    });

    it("mode 2004 ON: imperative handle.paste (snippets / toolbar path) also wraps once and does not auto-submit", async () => {
      const { items } = await mountTerminals();
      const { term, handle, ws } = items[0];
      clearFrames(ws);

      // Bracketed off first.
      act(() => handle.paste("cmd A\ncmd B"));
      expect(inputFrames(ws)).toEqual(["cmd A\rcmd B"]);

      clearFrames(ws);
      await writeTerm(term, `${ESC}[?2004h`);
      act(() => handle.paste("cmd A\ncmd B"));
      expect(inputFrames(ws)).toEqual([`${ESC}[200~cmd A\rcmd B${ESC}[201~`]);
    });

    it("large multiline paste under mode 2004 is bracketed once around the ENTIRE payload (not per line)", async () => {
      const { items } = await mountTerminals();
      const { term, ws, ta } = items[0];
      await writeTerm(term, `${ESC}[?2004h`);
      clearFrames(ws);

      const raw = Array.from({ length: 5000 }, (_, i) => `row ${i}`).join("\n");
      const expected =
        `${ESC}[200~` + raw.replace(/\r?\n/g, "\r") + `${ESC}[201~`;

      dispatchPaste(ta, raw);

      const joined = inputFrames(ws).join("");
      expect(joined).toBe(expected);
      expect(countOccurrences(joined, `${ESC}[200~`)).toBe(1);
      expect(countOccurrences(joined, `${ESC}[201~`)).toBe(1);
    });
  });

  describe("5. prevention of duplicate paste from overlapping handlers", () => {
    it("overlapping ancestor/document/window paste handlers that also paste do NOT double-paste terminal input", async () => {
      const { items } = await mountTerminals();
      const { handle, ws, ta, container } = items[0];
      const overlapSpy = vi.fn();
      const overlappingHandler = (e: Event) => {
        const ce = e as ClipboardEvent;
        const text = ce.clipboardData?.getData("text/plain") ?? "";
        overlapSpy(text);
        if (text) handle.paste(text);
      };
      const outerWrapper = container.parentElement as HTMLElement;
      outerWrapper.addEventListener("paste", overlappingHandler);
      document.addEventListener("paste", overlappingHandler);
      window.addEventListener("paste", overlappingHandler);

      try {
        dispatchPaste(ta, "overlap\nsecond row");
      } finally {
        outerWrapper.removeEventListener("paste", overlappingHandler);
        document.removeEventListener("paste", overlappingHandler);
        window.removeEventListener("paste", overlappingHandler);
      }

      expect(overlapSpy).not.toHaveBeenCalled();
      expect(inputFrames(ws)).toEqual(["overlap\rsecond row"]);
      expect(inputFrames(ws).join("")).toBe("overlap\rsecond row");
    });

    it("two mounted Terminals: plain text paste into terminal B delivers ONLY to B's socket, exactly once", async () => {
      const { items } = await mountTerminals(2);
      const a = items[0];
      const b = items[1];
      expect(a.container).not.toBe(b.container);
      a.ta.focus();
      clearFrames(a.ws, b.ws);
      b.ta.focus();

      dispatchPaste(b.ta, "only B\nsecond line");

      expect(inputFrames(b.ws)).toEqual(["only B\rsecond line"]);
      expect(inputFrames(a.ws)).toEqual([]);
    });

    it("image+text clipboard paste injects uploaded image path once (no text or stray bracketed paste) and never leaks to a sibling terminal", async () => {
      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ path: "/tmp/paste-once.png" }),
      }));
      vi.stubGlobal("fetch", fetchMock);

      const { items } = await mountTerminals(2);
      const a = items[0];
      const b = items[1];
      clearFrames(a.ws, b.ws);
      b.ta.focus();

      const img = new File([new Uint8Array([1, 2, 3])], "shot.png", {
        type: "image/png",
      });
      const imgItem = {
        kind: "file",
        type: "image/png",
        getAsFile: () => img,
      };
      // Even though the same clipboard ALSO carries text/plain, image branch
      // wins at capture and prevents xterm + bubble handlers from pasting text.
      let ev!: ClipboardEvent;
      act(() => {
        ev = dispatchPaste(b.ta, "must NOT be pasted", [imgItem, textItem()]);
      });

      expect(ev.defaultPrevented).toBe(true);
      await waitFor(() =>
        expect(inputFrames(b.ws)).toEqual(["/tmp/paste-once.png "])
      );
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(inputFrames(a.ws)).toEqual([]);
      expect(toast.error).not.toHaveBeenCalled();
    });

    it("overlapping document paste handlers from TWO mounted terminals do not upload an image twice", async () => {
      const fetchMock = vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ path: "/tmp/once.png" }),
      }));
      vi.stubGlobal("fetch", fetchMock);

      const { items } = await mountTerminals(2);
      clearFrames(items[0].ws, items[1].ws);
      items[1].ta.focus();

      const img = new File([new Uint8Array([4])], "a.png", {
        type: "image/png",
      });
      act(() => {
        dispatchPaste(items[1].ta, "", [
          { kind: "file", type: "image/png", getAsFile: () => img },
        ]);
      });

      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      await waitFor(() =>
        expect(inputFrames(items[1].ws)).toEqual(["/tmp/once.png "])
      );
      expect(inputFrames(items[0].ws)).toEqual([]);
    });

    it("Ctrl+Shift+V and Cmd+V (metaKey) native paste chords reach terminal input once via browser keydown->paste flow", async () => {
      const { items } = await mountTerminals();
      const { ws, ta } = items[0];
      ta.focus();
      clearFrames(ws);

      pressPasteChord(
        ta,
        { key: "V", keyCode: 86, ctrlKey: true, shiftKey: true },
        "linux chord"
      );
      pressPasteChord(
        ta,
        { key: "v", keyCode: 86, metaKey: true },
        "mac chord"
      );

      expect(inputFrames(ws)).toEqual(["linux chord", "mac chord"]);
    });

    // Plain Ctrl+V must use the clipboard path rather than xterm's default
    // quoted-insert control byte, without also firing a duplicate native paste.
    it("terminal-aware Ctrl+V: plain Ctrl+V must paste clipboard text exactly once, not emit literal \\x16 or swallow native paste", async () => {
      const { items } = await mountTerminals();
      const { ws, ta } = items[0];
      ta.focus();
      clearFrames(ws);

      pressPasteChord(
        ta,
        { key: "v", keyCode: 86, ctrlKey: true },
        "pasted via Ctrl+V"
      );

      // Never send the literal quoted-insert byte to the pty for a paste chord,
      // and the clipboard content must land exactly once.
      expect(inputFrames(ws)).not.toContain(SYN);
      expect(inputFrames(ws)).toEqual(["pasted via Ctrl+V"]);
    });
  });
});
