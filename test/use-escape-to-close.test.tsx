// @vitest-environment jsdom
/**
 * useEscapeToClose — a hand-rolled overlay's Escape. It listens on the
 * document, so it runs before bubble-phase window listeners (the sidebar's
 * selection toolbar) whatever order they registered in, and marks the key
 * handled.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook } from "@testing-library/react";
import { useEscapeToClose } from "@/hooks/useEscapeToClose";

function press(
  key: string,
  target: EventTarget = document.body,
  init: KeyboardEventInit = {}
) {
  const e = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  target.dispatchEvent(e);
  return e;
}

afterEach(() => cleanup());

describe("useEscapeToClose", () => {
  it("closes on Escape and marks it handled; other keys pass", () => {
    const onClose = vi.fn();
    renderHook(() => useEscapeToClose(true, onClose));
    expect(press("Enter").defaultPrevented).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
    expect(press("Escape").defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("runs before a window listener that registered first", () => {
    const sawHandled: boolean[] = [];
    const early = (e: KeyboardEvent) => sawHandled.push(e.defaultPrevented);
    window.addEventListener("keydown", early);
    try {
      const onClose = vi.fn();
      renderHook(() => useEscapeToClose(true, onClose));
      press("Escape");
      expect(onClose).toHaveBeenCalledTimes(1);
      expect(sawHandled).toEqual([true]);
    } finally {
      window.removeEventListener("keydown", early);
    }
  });

  it("skips an Escape something inside already handled", () => {
    const onClose = vi.fn();
    renderHook(() => useEscapeToClose(true, onClose));
    const field = document.createElement("textarea");
    document.body.append(field);
    // e.g. an @-mention dropdown closing on this Escape.
    field.addEventListener("keydown", (e) => e.preventDefault(), {
      once: true,
    });
    press("Escape", field);
    expect(onClose).not.toHaveBeenCalled();
    field.remove();
  });

  it("skips a held key's repeats and an Escape that cancels an IME composition", () => {
    const onClose = vi.fn();
    renderHook(() => useEscapeToClose(true, onClose));
    expect(
      press("Escape", document.body, { repeat: true }).defaultPrevented
    ).toBe(false);
    expect(
      press("Escape", document.body, { isComposing: true }).defaultPrevented
    ).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("calls the latest onClose (callers needn't memoize it)", () => {
    const first = vi.fn();
    const second = vi.fn();
    const { rerender } = renderHook(({ cb }) => useEscapeToClose(true, cb), {
      initialProps: { cb: first },
    });
    rerender({ cb: second });
    press("Escape");
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });

  it("does nothing while disabled or after unmount", () => {
    const onClose = vi.fn();
    const { rerender, unmount } = renderHook(
      ({ on }) => useEscapeToClose(on, onClose),
      { initialProps: { on: false } }
    );
    expect(press("Escape").defaultPrevented).toBe(false);
    rerender({ on: true });
    press("Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
    unmount();
    expect(press("Escape").defaultPrevented).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("hand-rolled overlays use it", () => {
  const read = (...parts: string[]) =>
    readFileSync(join(process.cwd(), ...parts), "utf8").replace(/\s+/g, "");

  it.each([
    [
      ["components", "Terminal", "SnippetsModal.tsx"],
      "useEscapeToClose(open&&!fillIn,onClose);",
    ],
    [
      ["components", "Terminal", "SnippetFillInDialog.tsx"],
      "useEscapeToClose(true,onClose);",
    ],
    [
      ["components", "GitDrawer", "FileEditDialog.tsx"],
      "useEscapeToClose(open,()=>voidhandleClose());",
    ],
    [
      ["components", "PromptQueueModal.tsx"],
      "useEscapeToClose(true,()=>showHistory?setShowHistory(false):onClose());",
    ],
  ])("%s", (parts, call) => {
    const src = read(...parts);
    expect(src).toContain(call);
    // No window Escape listener left behind to run after the toolbar's.
    expect(src).not.toContain('window.addEventListener("keydown"');
  });
});
