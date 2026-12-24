// @vitest-environment jsdom
/**
 * Regression tests for consolidated terminal upload + paste handling in
 * Terminal/index.tsx:
 * - native image paste (capture phase, focus inside terminal container) calls
 *   preventDefault + stopPropagation BEFORE upload settles, injects via the
 *   hook's sendInput, and never toggles the isUploading overlay;
 * - non-image pastes and pastes focused outside the terminal pass through;
 * - drop and Paste-button image paths DO toggle isUploading and keep their exact
 *   failure-toast wording, as does native paste's own wording;
 * - Paste-button keeps ClipboardItem.getType("text/plain").text() and
 *   clipboard.readText() fallbacks.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  fireEvent,
  cleanup,
  waitFor,
  act,
} from "@testing-library/react";

const mocks = vi.hoisted(() => ({
  fakeWsSend: vi.fn(),
  termPaste: vi.fn(),
  termFocus: vi.fn(),
}));

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock("@/components/Terminal/hooks/terminal-init", () => ({
  createTerminal: vi.fn(() => ({
    term: {
      onScroll: vi.fn(() => ({ dispose: vi.fn() })),
      dispose: vi.fn(),
      reset: vi.fn(),
      focus: mocks.termFocus,
      paste: mocks.termPaste,
      hasSelection: vi.fn(() => false),
      getSelection: vi.fn(() => ""),
      scrollToBottom: vi.fn(),
      buffer: { active: { viewportY: 0, baseY: 0, cursorY: 0 } },
      cols: 80,
      rows: 24,
    },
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
vi.mock("@/components/Terminal/hooks/websocket-connection", () => ({
  createWebSocketConnection: vi.fn(
    (_term: unknown, _callbacks: unknown, wsRef: { current: unknown }) => {
      wsRef.current = { readyState: 1, send: mocks.fakeWsSend };
      return {
        cleanup: vi.fn(),
        reconnect: vi.fn(),
        sendResize: vi.fn(),
        sendInput: vi.fn(),
      };
    }
  ),
}));

// Presentational children pull in portals / UI we don't exercise here.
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

import { toast } from "sonner";
import { Terminal } from "@/components/Terminal";

const originalClipboard = Object.getOwnPropertyDescriptor(
  navigator,
  "clipboard"
);

function setClipboard(value: unknown) {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value,
  });
}

function makeImage(name = "shot.png") {
  return new File([new Uint8Array([1, 2, 3])], name, { type: "image/png" });
}

function makeImageItem(file: File) {
  return { kind: "file", type: file.type, getAsFile: () => file };
}

function dispatchPaste(target: EventTarget, items: unknown[]): ClipboardEvent {
  const event = new Event("paste", {
    bubbles: true,
    cancelable: true,
  }) as ClipboardEvent;
  Object.defineProperty(event, "clipboardData", { value: { items } });
  target.dispatchEvent(event);
  return event;
}

function focusInsideTerminal(container: HTMLElement): HTMLTextAreaElement {
  const termEl = container.querySelector(".terminal-container");
  if (!termEl) throw new Error("terminal container missing");
  const textarea = document.createElement("textarea");
  termEl.appendChild(textarea);
  textarea.focus();
  return textarea;
}

function sentInputs(): string[] {
  return mocks.fakeWsSend.mock.calls
    .map(([raw]) => JSON.parse(String(raw)) as { type: string; data?: string })
    .filter((m) => m.type === "input")
    .map((m) => m.data ?? "");
}

function okUpload(path: string) {
  return { ok: true, status: 200, json: async () => ({ path }) };
}

function deferredFetch() {
  let resolve!: (value: unknown) => void;
  const promise = new Promise((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("Terminal upload + paste consolidation", () => {
  beforeEach(() => {
    mocks.fakeWsSend.mockClear();
    mocks.termPaste.mockClear();
    mocks.termFocus.mockClear();
    vi.mocked(toast.error).mockClear();
    // Let the connection hook's init() run synchronously on mount (jsdom's
    // offsetWidth/Height default to 0, which otherwise waits on rAF frames).
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(800);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(600);
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
      cb(0);
      return 0;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    if (originalClipboard) {
      Object.defineProperty(navigator, "clipboard", originalClipboard);
    } else {
      delete (navigator as { clipboard?: unknown }).clipboard;
    }
  });

  it("native image paste prevents default + stops propagation BEFORE upload, injects via sendInput, and skips isUploading overlay", async () => {
    const deferred = deferredFetch();
    const fetchMock = vi.fn(() => deferred.promise);
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(<Terminal />);
    const textarea = focusInsideTerminal(container);
    mocks.termFocus.mockClear();
    const outside = document.createElement("input");
    document.body.appendChild(outside);
    const bubbleSpy = vi.fn();
    document.addEventListener("paste", bubbleSpy);

    try {
      let event!: ClipboardEvent;
      act(() => {
        // Mixed image + text clipboard: image wins, text must not also paste.
        event = dispatchPaste(textarea, [
          makeImageItem(makeImage()),
          { kind: "string", type: "text/plain", getAsFile: () => null },
        ]);
      });

      // Synchronous — before upload has even started.
      expect(event.defaultPrevented).toBe(true);
      expect(bubbleSpy).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("Uploading file...");
      expect(sentInputs()).toEqual([]);

      // While the upload itself is in-flight, native paste still shows no overlay.
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      expect(container.textContent).not.toContain("Uploading file...");
      outside.focus();

      act(() => {
        deferred.resolve(okUpload("C:\\tmp\\my pic.png"));
      });
      await waitFor(() =>
        expect(sentInputs()).toEqual(['"C:/tmp/my pic.png" '])
      );
      expect(toast.error).not.toHaveBeenCalled();
      expect(container.textContent).not.toContain("Uploading file...");
      expect(mocks.termFocus).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(outside);
    } finally {
      document.removeEventListener("paste", bubbleSpy);
      outside.remove();
    }
  });

  it("non-image native paste passes through untouched (no preventDefault, no stopPropagation, no upload)", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(<Terminal />);
    const textarea = focusInsideTerminal(container);
    const bubbleSpy = vi.fn();
    document.addEventListener("paste", bubbleSpy);

    try {
      const pdf = new File([new Uint8Array([0])], "doc.pdf", {
        type: "application/pdf",
      });
      let textEvent!: ClipboardEvent;
      let pdfEvent!: ClipboardEvent;
      act(() => {
        textEvent = dispatchPaste(textarea, [
          { kind: "string", type: "text/plain", getAsFile: () => null },
        ]);
        pdfEvent = dispatchPaste(textarea, [makeImageItem(pdf)]);
      });

      expect(textEvent.defaultPrevented).toBe(false);
      expect(pdfEvent.defaultPrevented).toBe(false);
      expect(bubbleSpy).toHaveBeenCalledTimes(2);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("paste", bubbleSpy);
    }
  });

  it("ignores image paste when document.activeElement is outside the terminal, and cleans up on unmount", () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const { unmount } = render(<Terminal />);
    const outside = document.createElement("input");
    document.body.appendChild(outside);
    outside.focus();

    const bubbleSpy = vi.fn();
    document.addEventListener("paste", bubbleSpy);
    try {
      let event!: ClipboardEvent;
      act(() => {
        event = dispatchPaste(outside, [makeImageItem(makeImage())]);
      });
      expect(event.defaultPrevented).toBe(false);
      expect(bubbleSpy).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();

      // Once unmounted, the document capture listener must be gone too.
      unmount();
      outside.remove();
      let afterUnmount!: ClipboardEvent;
      act(() => {
        afterUnmount = dispatchPaste(document, [makeImageItem(makeImage())]);
      });
      expect(afterUnmount.defaultPrevented).toBe(false);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("paste", bubbleSpy);
      outside.remove();
    }
  });

  it("native paste keeps its exact partial and total failure toast wording without isUploading overlay", async () => {
    // Partial failure: 1 of 2 fails (null path counts as failure).
    const partialFetch = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({}),
      })
      .mockResolvedValueOnce(okUpload("/t/ok.png"));
    vi.stubGlobal("fetch", partialFetch);

    const { container } = render(<Terminal />);
    const textarea = focusInsideTerminal(container);
    act(() => {
      dispatchPaste(textarea, [
        makeImageItem(makeImage("a.png")),
        makeImageItem(makeImage("b.png")),
      ]);
    });
    expect(container.textContent).not.toContain("Uploading file...");
    await waitFor(() => expect(sentInputs()).toEqual(["/t/ok.png "]));
    expect(toast.error).toHaveBeenCalledWith(
      "1 of 2 pasted images failed to upload"
    );
    expect(container.textContent).not.toContain("Uploading file...");

    // Total failure: a rejected fetch still toasts the single-image wording.
    vi.mocked(toast.error).mockClear();
    partialFetch.mockReset();
    partialFetch.mockRejectedValue(new Error("offline"));
    act(() => {
      dispatchPaste(textarea, [makeImageItem(makeImage("c.png"))]);
    });
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Couldn't upload the pasted image"
      )
    );
    expect(sentInputs()).toEqual(["/t/ok.png "]);
    expect(container.textContent).not.toContain("Uploading file...");
  });

  it("file drop toggles isUploading overlay and preserves file failure wording", async () => {
    const first = deferredFetch();
    const fetchMock = vi
      .fn()
      .mockImplementationOnce(() => first.promise)
      .mockRejectedValue(new Error("down"));
    vi.stubGlobal("fetch", fetchMock);

    const { container } = render(<Terminal />);
    const root = container.firstElementChild as HTMLElement;

    act(() => {
      fireEvent.drop(root, { dataTransfer: { files: [makeImage()] } });
    });
    expect(container.textContent).toContain("Uploading file...");
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(container.textContent).toContain("Uploading file...");

    act(() => {
      first.resolve({
        ok: false,
        status: 500,
        statusText: "boom",
        json: async () => ({}),
      });
    });
    await waitFor(() =>
      expect(container.textContent).not.toContain("Uploading file...")
    );
    expect(toast.error).toHaveBeenCalledWith("1 file failed to upload");

    await act(async () => {
      fireEvent.drop(root, {
        dataTransfer: { files: [makeImage("1.png"), makeImage("2.png")] },
      });
    });
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("2 files failed to upload")
    );
    expect(container.textContent).not.toContain("Uploading file...");
  });

  it("Paste-button image path uses ClipboardItem.getType, toggles isUploading, and toasts image wording", async () => {
    const deferred = deferredFetch();
    const fetchMock = vi.fn(() => deferred.promise);
    vi.stubGlobal("fetch", fetchMock);
    const getType = vi.fn(
      async (type: string) => new Blob([new Uint8Array([1])], { type })
    );
    setClipboard({
      read: vi.fn(async () => [{ types: ["image/png"], getType }]),
    });

    const { container, getByLabelText } = render(<Terminal />);
    act(() => {
      fireEvent.click(getByLabelText("Paste from clipboard"));
    });

    await waitFor(() =>
      expect(container.textContent).toContain("Uploading file...")
    );
    expect(getType).toHaveBeenCalledWith("image/png");

    act(() => {
      deferred.resolve({
        ok: true,
        status: 200,
        json: async () => ({}),
      });
    });
    await waitFor(() =>
      expect(container.textContent).not.toContain("Uploading file...")
    );
    expect(toast.error).toHaveBeenCalledWith("1 image failed to upload");
    expect(sentInputs()).toEqual([]);
  });

  it("Paste-button keeps ClipboardItem.getType('text/plain').text() and readText() fallbacks", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const getType = vi.fn(async (_type: string) => ({
      text: async () => "plain text via getType",
    }));
    setClipboard({
      read: vi.fn(async () => [{ types: ["text/plain"], getType }]),
    });

    const { getByLabelText, unmount } = render(<Terminal />);
    await act(async () => {
      fireEvent.click(getByLabelText("Paste from clipboard"));
    });
    expect(getType).toHaveBeenCalledWith("text/plain");
    expect(mocks.termPaste).toHaveBeenCalledWith("plain text via getType");
    expect(fetchMock).not.toHaveBeenCalled();
    unmount();

    mocks.termPaste.mockClear();
    setClipboard({ readText: vi.fn(async () => "plain text via readText") });
    const second = render(<Terminal />);
    await act(async () => {
      fireEvent.click(second.getByLabelText("Paste from clipboard"));
    });
    expect(mocks.termPaste).toHaveBeenCalledWith("plain text via readText");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
