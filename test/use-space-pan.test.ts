// @vitest-environment jsdom
/**
 * useSpacePan — hook tests.
 *
 * Locks the "hold Space to pan" contract: held state flips on Space keydown/keyup,
 * is suppressed while typing in an input/textarea/contenteditable and on a focused
 * native button (Space activates it) but not on a focused canvas node, prevents the
 * page-scroll default while held, releases on blur, binds nothing when disabled,
 * and ignores Space while its canvas is hidden.
 */
import { describe, it, expect, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";
import { useSpacePan } from "@/hooks/useSpacePan";

function spaceDown(target?: EventTarget) {
  const e = new KeyboardEvent("keydown", {
    key: " ",
    code: "Space",
    cancelable: true,
  });
  if (target) Object.defineProperty(e, "target", { value: target });
  window.dispatchEvent(e);
  return e;
}

function spaceUp() {
  window.dispatchEvent(new KeyboardEvent("keyup", { key: " ", code: "Space" }));
}

afterEach(() => {
  cleanup(); // unmount each test's hook so its window listeners don't leak
  document.body.innerHTML = "";
});

describe("useSpacePan", () => {
  it("flips held true on Space down and false on Space up", () => {
    const { result } = renderHook(() => useSpacePan(true));
    expect(result.current).toBe(false);
    act(() => {
      spaceDown();
    });
    expect(result.current).toBe(true);
    act(() => {
      spaceUp();
    });
    expect(result.current).toBe(false);
  });

  it("preventDefault on the held Space keydown (suppress page-scroll)", () => {
    renderHook(() => useSpacePan(true));
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown();
    });
    expect(e.defaultPrevented).toBe(true);
  });

  it("leaves Space to a focused native button (it activates it)", () => {
    const { result } = renderHook(() => useSpacePan(true));
    const button = document.createElement("button");
    const icon = document.createElement("span");
    button.appendChild(icon);
    document.body.append(button);
    for (const target of [button, icon]) {
      let e!: KeyboardEvent;
      act(() => {
        e = spaceDown(target);
      });
      expect(e.defaultPrevented).toBe(false);
      expect(result.current).toBe(false);
    }
  });

  it("keeps a held pan going when auto-repeat lands on a button", () => {
    const { result } = renderHook(() => useSpacePan(true));
    const button = document.createElement("button");
    document.body.append(button);
    act(() => {
      spaceDown();
    });
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown(button);
    });
    expect(e.defaultPrevented).toBe(true);
    expect(result.current).toBe(true);
  });

  it("ignores Space while its canvas is hidden (a background builder tab)", () => {
    const canvas = document.createElement("div");
    let rects = 0;
    canvas.getClientRects = () => ({ length: rects }) as unknown as DOMRectList;
    const { result } = renderHook(() => useSpacePan(true, { current: canvas }));
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown();
    });
    expect(e.defaultPrevented).toBe(false);
    expect(result.current).toBe(false);

    rects = 1; // shown again
    act(() => {
      e = spaceDown();
    });
    expect(e.defaultPrevented).toBe(true);
    expect(result.current).toBe(true);
  });

  it("still pans from a focused canvas node (custom role=button)", () => {
    const { result } = renderHook(() => useSpacePan(true));
    const node = document.createElement("div");
    node.setAttribute("role", "button");
    node.tabIndex = 0;
    document.body.append(node);
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown(node);
    });
    expect(e.defaultPrevented).toBe(true);
    expect(result.current).toBe(true);
  });

  it("ignores Space typed in an input/textarea (never hijacks the task field)", () => {
    const { result } = renderHook(() => useSpacePan(true));
    const input = document.createElement("input");
    document.body.appendChild(input);
    act(() => {
      spaceDown(input);
    });
    expect(result.current).toBe(false);
  });

  it("does nothing when disabled", () => {
    const { result } = renderHook(() => useSpacePan(false));
    act(() => {
      spaceDown();
    });
    expect(result.current).toBe(false);
  });

  it("releases the held flag on window blur (alt-tab safety)", () => {
    const { result } = renderHook(() => useSpacePan(true));
    act(() => {
      spaceDown();
    });
    expect(result.current).toBe(true);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(result.current).toBe(false);
  });

  it("drops a stuck held flag when it becomes disabled", () => {
    const { result, rerender } = renderHook(
      ({ on }: { on: boolean }) => useSpacePan(on),
      { initialProps: { on: true } }
    );
    act(() => {
      spaceDown();
    });
    expect(result.current).toBe(true);
    rerender({ on: false });
    expect(result.current).toBe(false);
  });
});
