// @vitest-environment jsdom
/**
 * Mobile terminal selection-copy fallback (real xterm via createTerminal, real
 * useTerminalConnection + websocket-connection with FakeWebSocket, real
 * TerminalToolbar and select-mode overlay).
 *
 * Locks the selection-copy contract:
 *  - Toolbar Copy in select mode copies the EXACT nonempty DOM selection once
 *    (never the whole buffer, never an empty string) with zero PTY input.
 *  - writeText success, writeText rejection -> execCommand("copy") fallback,
 *    and navigator.clipboard absent -> execCommand fallback all work.
 *  - Fallback cleans up its helper textarea even when execCommand throws,
 *    restores focus/selection, and never steals permanent focus/selection.
 *  - Failures surface an honest error and never show false success feedback or
 *    destroy the user's select-mode selection.
 *  - Empty-selection interrupt semantics for Ctrl+C (\x03) stay intact.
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
vi.mock("@/components/Terminal/SearchBar", () => ({ SearchBar: () => null }));
vi.mock("@/components/Terminal/ScrollToBottomButton", () => ({
  ScrollToBottomButton: () => null,
}));
vi.mock("@/components/Terminal/CommandBlockHeader", () => ({
  CommandBlockHeader: () => null,
}));
vi.mock("@/components/FilePicker", () => ({ FilePicker: () => null }));

import { Terminal, type TerminalHandle } from "@/components/Terminal";
import { toast } from "sonner";

const ETX = String.fromCharCode(3); // Ctrl+C interrupt byte (\x03)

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

function inputFrames(ws: FakeWebSocket): string[] {
  return ws.sent
    .map((raw) => JSON.parse(raw) as { type: string; data?: string })
    .filter((m) => m.type === "input")
    .map((m) => m.data ?? "");
}

function clearFrames(ws: FakeWebSocket): void {
  ws.sent.length = 0;
}

const originalClipboard = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard"
);
const originalMatchMedia = window.matchMedia;
const originalInnerWidth = window.innerWidth;
const originalExecCommand = document.execCommand;

function setClipboard(value: unknown): void {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value,
  });
}

function setExecCommand(value: unknown): void {
  Object.defineProperty(document, "execCommand", {
    configurable: true,
    writable: true,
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

interface Mounted {
  term: XTerm;
  ws: FakeWebSocket;
  root: HTMLElement;
  handle: TerminalHandle;
  ta: HTMLTextAreaElement;
}

async function mountOne(opts: { mobile?: boolean } = {}): Promise<Mounted> {
  window.innerWidth = opts.mobile === false ? 1000 : 390;
  const ref = createRef<TerminalHandle>();
  const view = render(<Terminal ref={ref} />);
  await flushXterm();

  const term = termRegistry.terms[0];
  const ws = FakeWebSocket.instances[0];
  const handle = ref.current;
  if (!term || !ws || !handle) {
    throw new Error("Terminal did not initialize xterm and WebSocket");
  }
  return {
    term,
    ws,
    root: view.container,
    handle,
    ta: helperTextarea(view.container),
  };
}

function getToolbarCopyButton(root: ParentNode): HTMLButtonElement {
  const btn = root.querySelector(
    'button[aria-label="Copy selection"]'
  ) as HTMLButtonElement | null;
  if (!btn) throw new Error("Toolbar Copy selection button not found");
  return btn;
}

function getSelectModeToggle(root: ParentNode): HTMLButtonElement {
  const btn = root.querySelector(
    'button[aria-label="Select text"]'
  ) as HTMLButtonElement | null;
  if (!btn) throw new Error("Select text toggle button not found");
  return btn;
}

function selectInPre(root: ParentNode, needle: string): HTMLElement {
  const pre = root.querySelector("pre") as HTMLElement | null;
  if (!pre) throw new Error("Select-mode <pre> not found");
  const textNode = pre.firstChild;
  if (!textNode) throw new Error("Select-mode <pre> has no text node");
  const full = textNode.textContent ?? "";
  const start = full.indexOf(needle);
  if (start < 0) {
    throw new Error(
      `Text ${JSON.stringify(needle)} not found in <pre>: ${JSON.stringify(full.slice(0, 200))}`
    );
  }
  const range = document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, start + needle.length);
  const selection = window.getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
  expect(window.getSelection()?.toString()).toBe(needle);
  return pre;
}

const originalVibrate = navigator.vibrate;

function setVibrateMock(value: unknown): void {
  Object.defineProperty(navigator, "vibrate", {
    configurable: true,
    value,
  });
}

async function clickAndFlush(el: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.click(el);
    await new Promise((r) => setTimeout(r, 0));
  });
}

function dispatchKey(
  target: EventTarget,
  init: { key: string; keyCode: number; ctrlKey?: boolean }
): KeyboardEvent {
  const event = new KeyboardEvent("keydown", {
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(event);
  return event;
}

/** Snapshot fallback textareas (everything except xterm's own helper). */
function snapshotFallbackTextarea() {
  const all = Array.from(document.querySelectorAll("textarea"));
  const fallback = all.filter(
    (ta) => !ta.classList.contains("xterm-helper-textarea")
  );
  return {
    count: fallback.length,
    value: fallback[0]?.value ?? null,
    activeTag: document.activeElement?.tagName ?? null,
  };
}

describe("mobile terminal selection-copy fallback (real xterm)", () => {
  let writeText: ReturnType<typeof vi.fn>;
  let execCommand: ReturnType<typeof vi.fn>;
  let vibrate: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    termRegistry.terms.length = 0;
    FakeWebSocket.instances.length = 0;
    window.localStorage.clear();
    vi.mocked(toast.error).mockClear();
    vi.mocked(toast.success).mockClear();

    writeText = vi.fn(async () => {});
    setClipboard({ writeText, readText: vi.fn(async () => "") });
    execCommand = vi.fn(() => true);
    setExecCommand(execCommand);
    vibrate = vi.fn(() => true);
    setVibrateMock(vibrate);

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
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    window.matchMedia = originalMatchMedia;
    window.innerWidth = originalInnerWidth;
    setExecCommand(originalExecCommand);
    if (originalVibrate) setVibrateMock(originalVibrate);
    else delete (navigator as { vibrate?: unknown }).vibrate;
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
    window.getSelection()?.removeAllRanges();
    document.body.innerHTML = "";
  });

  it("toolbar Copy in select mode writes exact selection once via Clipboard API, exits select mode, restores focus, sends zero PTY input", async () => {
    const { term, ws, root, ta } = await mountOne({ mobile: true });
    await writeTerm(term, "alpha beta\r\ngamma delta\r\n");
    ta.focus();
    clearFrames(ws);

    fireEvent.click(getSelectModeToggle(root));
    expect(root.querySelector("pre")).not.toBeNull();
    selectInPre(root, "beta\ngamma");
    clearFrames(ws);

    await clickAndFlush(getToolbarCopyButton(root));

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("beta\ngamma");
    expect(execCommand).not.toHaveBeenCalled();
    expect(inputFrames(ws)).toEqual([]);
    expect(root.querySelector("pre")).toBeNull();
    expect(
      root.querySelector('button[aria-label="Copy selection"]')
    ).toBeNull();
    expect(document.activeElement).toBe(ta);
  });

  it("writeText rejection falls back to execCommand('copy') once with exact text, cleans up textarea, restores focus/select-mode, and sends zero PTY input", async () => {
    writeText.mockRejectedValueOnce(
      new DOMException("Denied", "NotAllowedError")
    );
    const fallbackSnapshots: ReturnType<typeof snapshotFallbackTextarea>[] = [];
    execCommand.mockImplementation(() => {
      fallbackSnapshots.push(snapshotFallbackTextarea());
      return true;
    });

    const { ws, root, ta } = await mountOne({ mobile: true });
    const term = termRegistry.terms[0]!;
    await writeTerm(term, "first line\r\nsecond line\r\nthird line\r\n");
    ta.focus();
    clearFrames(ws);

    fireEvent.click(getSelectModeToggle(root));
    // Pick a strict subset of the buffer — proves Copy does NOT fall back to
    // dumping the whole terminalText.
    selectInPre(root, "second line");
    clearFrames(ws);

    await clickAndFlush(getToolbarCopyButton(root));

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("second line");
    expect(execCommand).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(fallbackSnapshots).toEqual([
      { count: 1, value: "second line", activeTag: "TEXTAREA" },
    ]);
    // Only xterm's own helper textarea remains — zero leaked fallback nodes.
    expect(document.querySelectorAll("textarea")).toHaveLength(1);
    expect(document.querySelector("textarea")).toBe(ta);
    expect(inputFrames(ws)).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
    expect(root.querySelector("pre")).toBeNull();
    expect(document.activeElement).toBe(ta);
  });

  it("navigator.clipboard absent (insecure HTTP) uses execCommand fallback once and restores focus", async () => {
    setClipboard(undefined);
    const fallbackSnapshots: ReturnType<typeof snapshotFallbackTextarea>[] = [];
    execCommand.mockImplementation(() => {
      fallbackSnapshots.push(snapshotFallbackTextarea());
      return true;
    });

    const { ws, root, ta } = await mountOne({ mobile: true });
    const term = termRegistry.terms[0]!;
    await writeTerm(term, "plain http copy test\r\n");
    ta.focus();
    clearFrames(ws);

    fireEvent.click(getSelectModeToggle(root));
    selectInPre(root, "plain http");
    clearFrames(ws);

    await clickAndFlush(getToolbarCopyButton(root));

    expect(execCommand).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledWith("copy");
    expect(fallbackSnapshots).toHaveLength(1);
    expect(fallbackSnapshots[0]?.value).toBe("plain http");
    expect(document.querySelectorAll("textarea")).toHaveLength(1);
    expect(root.querySelector("pre")).toBeNull();
    expect(document.activeElement).toBe(ta);
    expect(inputFrames(ws)).toEqual([]);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("fallback textarea is cleaned up on execCommand throw, with honest error, restored terminal focus and no false success", async () => {
    writeText.mockRejectedValue(new Error("writeText blocked"));
    execCommand.mockImplementation(() => {
      throw new Error("execCommand blocked");
    });

    const { ws, root, ta } = await mountOne({ mobile: true });
    await writeTerm(termRegistry.terms[0]!, "keep my selection alive\n");
    ta.focus();
    clearFrames(ws);

    fireEvent.click(getSelectModeToggle(root));
    selectInPre(root, "keep my selection");

    await clickAndFlush(getToolbarCopyButton(root));

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(execCommand).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith("Could not copy to clipboard");
    // No leaked textarea even on synchronous throw from execCommand.
    expect(document.querySelectorAll("textarea")).toHaveLength(1);
    // Terminal state restored: overlay closed, focus back on xterm textarea.
    expect(root.querySelector("pre")).toBeNull();
    expect(document.activeElement).toBe(ta);
    // No false success feedback: zero copy haptics, zero success toasts.
    expect(vibrate).not.toHaveBeenCalledWith(10);
    expect(toast.success).not.toHaveBeenCalled();
    expect(inputFrames(ws)).toEqual([]);
  });

  it("execCommand returning false or undefined reports honest error without false success", async () => {
    writeText.mockRejectedValue(new Error("denied"));
    execCommand.mockReturnValue(false);

    const { ws, root } = await mountOne({ mobile: true });
    await writeTerm(termRegistry.terms[0]!, "retry me please\n");
    clearFrames(ws);

    fireEvent.click(getSelectModeToggle(root));
    selectInPre(root, "retry me");
    await clickAndFlush(getToolbarCopyButton(root));

    expect(toast.error).toHaveBeenCalledWith("Could not copy to clipboard");
    expect(document.querySelectorAll("textarea")).toHaveLength(1);
    expect(vibrate).not.toHaveBeenCalledWith(10);
    expect(inputFrames(ws)).toEqual([]);

    // document.execCommand missing entirely must be guarded (no throw/leak).
    vi.mocked(toast.error).mockClear();
    writeText.mockClear();
    setExecCommand(undefined);
    fireEvent.click(getSelectModeToggle(root));
    selectInPre(root, "retry me");
    await clickAndFlush(getToolbarCopyButton(root));

    expect(writeText).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith("Could not copy to clipboard");
    expect(document.querySelectorAll("textarea")).toHaveLength(1);
    expect(vibrate).not.toHaveBeenCalledWith(10);
    expect(inputFrames(ws)).toEqual([]);
  });

  it("fallback failure while staying in select mode (Copy as Markdown) preserves prior DOM selection and focus with no textarea leak", async () => {
    setClipboard(undefined); // synchronous execCommand path
    execCommand.mockImplementation(() => {
      throw new Error("execCommand failed");
    });

    const { ws, root, ta } = await mountOne({ mobile: true });
    await writeTerm(termRegistry.terms[0]!, "markdown selection test\n");
    ta.focus();
    clearFrames(ws);

    fireEvent.click(getSelectModeToggle(root));
    selectInPre(root, "markdown selection");

    const mdBtn = root.querySelector(
      'button[aria-label="Copy selection as Markdown"]'
    ) as HTMLButtonElement;
    expect(mdBtn).toBeTruthy();
    await clickAndFlush(mdBtn);

    expect(execCommand).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith("Could not copy to clipboard");
    expect(document.querySelectorAll("textarea")).toHaveLength(1);
    // Overlay stays open, DOM selection and focus restored — nothing stolen.
    expect(root.querySelector("pre")).not.toBeNull();
    expect(window.getSelection()?.toString()).toBe("markdown selection");
    expect(document.activeElement).toBe(ta);
    expect(vibrate).not.toHaveBeenCalledWith(10);
    expect(inputFrames(ws)).toEqual([]);
  });

  it("empty DOM selection in select mode never writes clipboard, never dumps full buffer, and sends no PTY bytes", async () => {
    setClipboard(undefined);
    const { ws, root } = await mountOne({ mobile: true });
    await writeTerm(termRegistry.terms[0]!, "line one\r\nline two\r\n");
    clearFrames(ws);

    fireEvent.click(getSelectModeToggle(root));
    window.getSelection()?.removeAllRanges();

    await clickAndFlush(getToolbarCopyButton(root));

    expect(execCommand).not.toHaveBeenCalled();
    expect(writeText).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith("Select some terminal text first");
    expect(root.querySelector("pre")).not.toBeNull();
    expect(inputFrames(ws)).toEqual([]);
  });

  it("select-mode header Copy button uses the same guarded path (exact selection, closes overlay and restores focus; honest error on failure)", async () => {
    writeText
      .mockRejectedValueOnce(new Error("denied"))
      .mockResolvedValueOnce(undefined);
    execCommand.mockReturnValueOnce(false).mockReturnValueOnce(true);

    const { ws, root, handle, ta } = await mountOne({ mobile: false });
    await writeTerm(termRegistry.terms[0]!, "desktop select copy\n");
    ta.focus();
    clearFrames(ws);

    fireEvent.click(
      root.querySelector(
        'button[aria-label="Select text to copy"]'
      ) as HTMLElement
    );
    selectInPre(root, "select");

    // 1) All paths fail -> error shown, overlay closed with focus back on terminal.
    await clickAndFlush(
      Array.from(root.querySelectorAll("button")).find(
        (b) => b.textContent?.trim() === "Copy"
      ) as HTMLButtonElement
    );
    expect(toast.error).toHaveBeenCalledWith("Could not copy to clipboard");
    expect(root.querySelector("pre")).toBeNull();
    expect(document.querySelectorAll("textarea")).toHaveLength(1);
    expect(document.activeElement).toBe(ta);
    expect(vibrate).not.toHaveBeenCalledWith(10);
    expect(inputFrames(ws)).toEqual([]);

    // 2) Re-enter select mode and retry -> writeText succeeds (execCommand not
    //    called again), closes overlay.
    act(() => handle.enterSelectMode());
    selectInPre(root, "select");
    const headerCopy = Array.from(root.querySelectorAll("button")).find(
      (b) => b.textContent?.trim() === "Copy"
    ) as HTMLButtonElement;
    execCommand.mockClear();
    await clickAndFlush(headerCopy);
    expect(execCommand).not.toHaveBeenCalled();
    expect(writeText).toHaveBeenLastCalledWith("select");
    expect(root.querySelector("pre")).toBeNull();
    expect(document.activeElement).toBe(ta);
    expect(inputFrames(ws)).toEqual([]);
  });

  it("Ctrl+C interrupt semantics stay intact: empty selection sends ETX once, nonempty selection copies exact text via API or fallback with zero PTY input and focus restored", async () => {
    const { term, ws, ta } = await mountOne({ mobile: false });
    await writeTerm(term, "interrupt target\n");
    term.clearSelection();
    ta.focus();
    clearFrames(ws);

    // Empty selection -> ETX (\x03) once, zero clipboard writes.
    dispatchKey(ta, { key: "c", keyCode: 67, ctrlKey: true });
    expect(inputFrames(ws)).toEqual([ETX]);
    expect(writeText).not.toHaveBeenCalled();
    expect(execCommand).not.toHaveBeenCalled();

    // Nonempty selection -> writeText once, zero PTY input.
    term.select(0, 0, 9);
    expect(term.getSelection()).toBe("interrupt");
    clearFrames(ws);
    const selEv = dispatchKey(ta, { key: "c", keyCode: 67, ctrlKey: true });
    expect(selEv.defaultPrevented).toBe(true);
    await flushXterm();
    expect(writeText).toHaveBeenCalledTimes(1);
    expect(writeText).toHaveBeenCalledWith("interrupt");
    expect(inputFrames(ws)).toEqual([]);

    // writeText rejection -> execCommand fallback with exact text, textarea
    // cleaned up, focus stays on xterm helper textarea, zero PTY input.
    writeText.mockRejectedValueOnce(new Error("denied"));
    execCommand.mockImplementation(() => {
      expect(document.querySelectorAll("textarea")).toHaveLength(2);
      return true;
    });
    const fbEv = dispatchKey(ta, { key: "c", keyCode: 67, ctrlKey: true });
    expect(fbEv.defaultPrevented).toBe(true);
    await waitFor(() => expect(execCommand).toHaveBeenCalledTimes(1));
    expect(document.querySelectorAll("textarea")).toHaveLength(1);
    expect(document.activeElement).toBe(ta);
    expect(inputFrames(ws)).toEqual([]);
  });
});
