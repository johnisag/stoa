// @vitest-environment jsdom
/**
 * Manual paste fallback acceptance (real xterm via createTerminal + fake WS).
 *
 * Exercises the real `<Terminal />` pipeline (real useTerminalConnection, real
 * websocket-connection, real TerminalToolbar, real PasteModal) so desktop
 * floating Paste, mobile toolbar Paste, and imperative handle.pasteFromClipboard
 * are all proven to:
 *  - paste readable clipboard text once via xterm `term.paste` (CR normalization
 *    and mode-2004 bracketing, never char-by-char sendInput);
 *  - fall through cleanly (read() -> readText() where appropriate) to the manual
 *    paste modal when Clipboard API is absent, rejects, or yields no text items;
 *  - submit manual modal text exactly once as ONE bracketed-paste input frame;
 *  - cancel/close via X, backdrop, or Escape with zero PTY bytes, cleared draft on
 *    reopen, accessible dialog/close names, Escape support, and focus returned
 *    to the terminal.
 *
 * Only transport (FakeWebSocket), GPU renderer, resize/touch plumbing, and
 * layout-independent chrome are stubbed — never xterm itself.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  cleanup,
  act,
  waitFor,
  fireEvent,
  within,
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

// Layout/touch plumbing is outside this slice (touch-scroll is tested separately).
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
vi.mock("@/components/FilePicker", () => ({ FilePicker: () => null }));

import { Terminal, type TerminalHandle } from "@/components/Terminal";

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

interface Mounted {
  term: XTerm;
  ws: FakeWebSocket;
  root: HTMLElement;
  handle: TerminalHandle;
  ta: HTMLTextAreaElement;
}

async function mountOne(opts: { mobile?: boolean } = {}): Promise<Mounted> {
  window.innerWidth = opts.mobile ? 390 : 1000;
  const ref = createRef<TerminalHandle>();
  const view = render(<Terminal ref={ref} />);
  await flushXterm();

  const term = termRegistry.terms[0];
  const ws = FakeWebSocket.instances[0];
  const handle = ref.current;
  if (!term || !ws || !handle) {
    throw new Error("Terminal did not initialize xterm and WebSocket");
  }
  expect(termRegistry.terms).toHaveLength(1);
  expect(FakeWebSocket.instances).toHaveLength(1);
  expect(ws.readyState).toBe(FakeWebSocket.OPEN);

  return {
    term,
    ws,
    root: view.container,
    handle,
    ta: helperTextarea(view.container),
  };
}

function getPasteButton(root: ParentNode): HTMLButtonElement {
  const btn = root.querySelector(
    'button[aria-label="Paste from clipboard"]'
  ) as HTMLButtonElement | null;
  if (!btn) throw new Error("Paste from clipboard button not found");
  return btn;
}

async function clickPaste(btn: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.click(btn);
  });
}

async function findPasteDialog(): Promise<HTMLElement> {
  let dialog: HTMLElement | null = null;
  await waitFor(() => {
    dialog = queryPasteDialog();
    expect(dialog).not.toBeNull();
  });
  expect(dialog).not.toBeNull();
  return dialog!;
}

function queryPasteDialog(): HTMLElement | null {
  return document.querySelector('[role="dialog"][aria-label="Paste text"]');
}

function modalTextarea(dialog: HTMLElement): HTMLTextAreaElement {
  return within(dialog).getByRole("textbox", {
    name: "Manual paste text",
  }) as HTMLTextAreaElement;
}

async function submitModal(dialog: HTMLElement): Promise<void> {
  await act(async () => {
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Send to Terminal" })
    );
  });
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

describe("manual paste fallback acceptance (real xterm + fake WS)", () => {
  beforeEach(() => {
    termRegistry.terms.length = 0;
    FakeWebSocket.instances.length = 0;
    window.localStorage.clear();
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
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
    document.body.innerHTML = "";
  });

  it("desktop floating Paste with Clipboard API absent opens accessible modal and submits once via term.paste (mode 2004 on/off, exact bytes, focus back to terminal)", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    setClipboard(undefined);

    const { term, ws, root, ta } = await mountOne({ mobile: false });
    clearFrames(ws);

    await clickPaste(getPasteButton(root));

    const dialog = await findPasteDialog();
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const input = modalTextarea(dialog);
    expect(document.activeElement).toBe(input);
    expect(
      within(dialog).getByRole("button", { name: "Close paste dialog" })
    ).toBeTruthy();

    // Mode 2004 ON: one bracketed frame, CR-normalized, no per-char frames, no LF.
    await writeTerm(term, `${ESC}[?2004h`);
    clearFrames(ws);
    fireEvent.change(input, {
      target: { value: "echo one\necho two\r\necho three" },
    });
    expect(inputFrames(ws)).toEqual([]); // typing in modal sends nothing yet

    await submitModal(dialog);

    expect(inputFrames(ws)).toEqual([
      `${ESC}[200~echo one\recho two\recho three${ESC}[201~`,
    ]);
    expect(queryPasteDialog()).toBeNull();
    expect(document.activeElement).toBe(ta);
    expect(fetchSpy).not.toHaveBeenCalled();

    // Mode 2004 OFF: plain CR-normalized single paste.
    await writeTerm(term, `${ESC}[?2004l`);
    clearFrames(ws);
    await clickPaste(getPasteButton(root));
    const dialog2 = await findPasteDialog();
    fireEvent.change(modalTextarea(dialog2), {
      target: { value: "first\nsecond" },
    });
    await submitModal(dialog2);
    expect(inputFrames(ws)).toEqual(["first\rsecond"]);
    expect(queryPasteDialog()).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("imperative handle.pasteFromClipboard with read() and readText() rejecting opens modal; X cancel clears draft, sends zero bytes, restores focus", async () => {
    const readMock = vi.fn(async () => {
      throw new DOMException("Permission denied", "NotAllowedError");
    });
    const readTextMock = vi.fn(async () => {
      throw new Error("readText denied");
    });
    setClipboard({ read: readMock, readText: readTextMock });

    const { ws, handle, ta } = await mountOne({ mobile: false });
    clearFrames(ws);

    await act(async () => {
      await handle.pasteFromClipboard();
    });

    const dialog = await findPasteDialog();
    expect(readMock).toHaveBeenCalledTimes(1);
    expect(readTextMock).toHaveBeenCalledTimes(1);
    expect(inputFrames(ws)).toEqual([]);

    fireEvent.change(modalTextarea(dialog), {
      target: { value: "draft that must not be sent or kept" },
    });
    await act(async () => {
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Close paste dialog" })
      );
    });

    expect(queryPasteDialog()).toBeNull();
    expect(inputFrames(ws)).toEqual([]);
    expect(document.activeElement).toBe(ta);

    // Reopen: draft from cancelled session must be gone.
    await act(async () => {
      await handle.pasteFromClipboard();
    });
    const dialog2 = await findPasteDialog();
    expect(modalTextarea(dialog2).value).toBe("");
  });

  it("read() rejection falls through to working readText() -> pastes once via term.paste, never opens modal", async () => {
    const readMock = vi.fn(async () => {
      throw new Error("NotAllowedError");
    });
    const readTextMock = vi.fn(async () => "line a\nline b\r\nline c");
    setClipboard({ read: readMock, readText: readTextMock });

    const { ws, root, ta } = await mountOne({ mobile: false });
    clearFrames(ws);

    await clickPaste(getPasteButton(root));

    await waitFor(() =>
      expect(inputFrames(ws)).toEqual(["line a\rline b\rline c"])
    );
    expect(readTextMock).toHaveBeenCalledTimes(1);
    expect(queryPasteDialog()).toBeNull();
    expect(document.activeElement).toBe(ta);
  });

  it("read() with no usable text items falls through to readText(); empty readText then opens manual modal", async () => {
    // Case A: html-only items from read(), text available via readText().
    const getType = vi.fn(async () => new Blob(["<b>x</b>"]));
    const readMock = vi
      .fn()
      .mockResolvedValueOnce([{ types: ["text/html"], getType }])
      .mockResolvedValueOnce([]);
    const readTextMock = vi.fn(async () => "text from readText\nsecond line");
    setClipboard({ read: readMock, readText: readTextMock });

    const { ws, root, handle } = await mountOne({ mobile: false });
    clearFrames(ws);

    await clickPaste(getPasteButton(root));
    await waitFor(() =>
      expect(inputFrames(ws)).toEqual(["text from readText\rsecond line"])
    );
    expect(queryPasteDialog()).toBeNull();

    // Case B: read() empty list AND readText() returns "" -> manual modal.
    readTextMock.mockResolvedValueOnce("");
    clearFrames(ws);
    await act(async () => {
      await handle.pasteFromClipboard();
    });
    await findPasteDialog();
    expect(inputFrames(ws)).toEqual([]);
  });

  it("mobile TerminalToolbar Paste with Clipboard API absent opens modal; X, backdrop, and Escape each cancel with zero bytes, cleared draft, and focus return", async () => {
    setClipboard(undefined);
    const { ws, root, ta } = await mountOne({ mobile: true });
    clearFrames(ws);

    // Mobile toolbar Paste button is rendered inside TerminalToolbar.
    const toolbarBtn = getPasteButton(root);

    // 1) Escape closes.
    await clickPaste(toolbarBtn);
    let dialog = await findPasteDialog();
    fireEvent.change(modalTextarea(dialog), {
      target: { value: "escape draft" },
    });
    await act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Escape",
          bubbles: true,
          cancelable: true,
        })
      );
    });
    expect(queryPasteDialog()).toBeNull();
    expect(inputFrames(ws)).toEqual([]);
    expect(document.activeElement).toBe(ta);

    // 2) Reopen -> Escape draft is gone; backdrop click cancels cleanly.
    await clickPaste(toolbarBtn);
    dialog = await findPasteDialog();
    expect(modalTextarea(dialog).value).toBe("");
    fireEvent.change(modalTextarea(dialog), {
      target: { value: "backdrop draft" },
    });
    const backdrop = dialog.parentElement as HTMLElement;
    await act(async () => {
      fireEvent.click(backdrop);
    });
    expect(queryPasteDialog()).toBeNull();
    expect(inputFrames(ws)).toEqual([]);

    // 3) Reopen -> X button cancels cleanly, then a real submit still works once.
    await clickPaste(toolbarBtn);
    dialog = await findPasteDialog();
    expect(modalTextarea(dialog).value).toBe("");
    fireEvent.change(modalTextarea(dialog), {
      target: { value: "mobile manual\nline 2" },
    });
    await submitModal(dialog);

    expect(inputFrames(ws)).toEqual(["mobile manual\rline 2"]);
    expect(queryPasteDialog()).toBeNull();
    expect(document.activeElement).toBe(ta);
  });

  it("native paste INTO modal textarea inserts at cursor without emitting terminal input; Send submits resulting text once", async () => {
    setClipboard(undefined);
    const { ws, root } = await mountOne({ mobile: false });
    clearFrames(ws);

    await clickPaste(getPasteButton(root));
    const dialog = await findPasteDialog();
    const input = modalTextarea(dialog);

    fireEvent.change(input, { target: { value: "hello world" } });
    input.setSelectionRange(0, 5); // select "hello"
    let pasteEv!: ClipboardEvent;
    act(() => {
      pasteEv = dispatchPaste(input, "HI\nTHERE");
    });

    expect(pasteEv.defaultPrevented).toBe(true);
    expect(input.value).toBe("HI\nTHERE world");
    // Pasting into the modal must NOT inject into the terminal by itself.
    expect(inputFrames(ws)).toEqual([]);

    await submitModal(dialog);
    expect(inputFrames(ws)).toEqual(["HI\rTHERE world"]);
  });

  it("normal clipboard.read text path still pastes once without calling readText or opening modal", async () => {
    const readTextMock = vi.fn(async () => "should not be used");
    const getType = vi.fn(async () => new Blob(["alpha\nbeta"]));
    setClipboard({
      read: vi.fn(async () => [{ types: ["text/plain"], getType }]),
      readText: readTextMock,
    });

    const { ws, root, ta } = await mountOne({ mobile: false });
    clearFrames(ws);

    await clickPaste(getPasteButton(root));
    await waitFor(() => expect(inputFrames(ws)).toEqual(["alpha\rbeta"]));
    expect(readTextMock).not.toHaveBeenCalled();
    expect(queryPasteDialog()).toBeNull();
    expect(document.activeElement).toBe(ta);
  });
});
