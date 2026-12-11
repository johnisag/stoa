// @vitest-environment jsdom
// useSpacePan — locks the hold-Space-to-pan contract (see the test names).
import { describe, it, expect, afterEach } from "vitest";
import { renderHook, act, cleanup } from "@testing-library/react";
import { useSpacePan } from "@/hooks/useSpacePan";

// jsdom has no hover or layout: stub both on a fake canvas.
function makeCanvas() {
  const state = { hovered: true, laidOut: true };
  const canvas = document.createElement("div");
  canvas.matches = (sel: string) => sel === ":hover" && state.hovered;
  canvas.getClientRects = () =>
    ({ length: state.laidOut ? 1 : 0 }) as unknown as DOMRectList;
  document.body.append(canvas);
  return { state, ref: { current: canvas } };
}

function spaceDown(target?: EventTarget, repeat = false) {
  const e = new KeyboardEvent("keydown", {
    key: " ",
    code: "Space",
    cancelable: true,
    repeat,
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
    const { ref } = makeCanvas();
    const { result } = renderHook(() => useSpacePan(true, ref));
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
    const { ref } = makeCanvas();
    renderHook(() => useSpacePan(true, ref));
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown();
    });
    expect(e.defaultPrevented).toBe(true);
  });

  it("leaves Space alone while the pointer is off the canvas", () => {
    const { ref, state } = makeCanvas();
    state.hovered = false;
    const { result } = renderHook(() => useSpacePan(true, ref));
    const button = document.createElement("button");
    document.body.append(button);
    for (const target of [undefined, button]) {
      let e!: KeyboardEvent;
      act(() => {
        e = spaceDown(target);
      });
      expect(e.defaultPrevented).toBe(false); // button activates / page scrolls
      expect(result.current).toBe(false);
    }
  });

  it("pans over the canvas even if a clicked button kept focus", () => {
    const { ref } = makeCanvas();
    const { result } = renderHook(() => useSpacePan(true, ref));
    const button = document.createElement("button"); // e.g. "Add step"
    document.body.append(button);
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown(button);
    });
    expect(e.defaultPrevented).toBe(true); // no second "Add step" on keyup
    expect(result.current).toBe(true);
  });

  it("a claimed Space never reaches the focused element's own handlers", () => {
    const { ref, state } = makeCanvas();
    renderHook(() => useSpacePan(true, ref));
    const node = document.createElement("div"); // e.g. a focused canvas node
    document.body.append(node);
    let reached = 0;
    node.addEventListener("keydown", () => reached++);
    const press = () =>
      node.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: " ",
          code: "Space",
          bubbles: true,
          cancelable: true,
        })
      );
    act(() => {
      press(); // over the canvas: the pan's alone
    });
    expect(reached).toBe(0);
    act(() => {
      spaceUp();
    });
    state.hovered = false;
    act(() => {
      press(); // elsewhere: the element handles its own Space
    });
    expect(reached).toBe(1);
  });

  it("never starts a pan on Alt/Ctrl/Cmd+Space", () => {
    const { ref } = makeCanvas();
    const { result } = renderHook(() => useSpacePan(true, ref));
    for (const mod of ["altKey", "ctrlKey", "metaKey"]) {
      const e = new KeyboardEvent("keydown", {
        key: " ",
        code: "Space",
        cancelable: true,
        [mod]: true,
      });
      act(() => {
        window.dispatchEvent(e);
      });
      expect(e.defaultPrevented).toBe(false);
      expect(result.current).toBe(false);
    }
  });

  it("never starts a pan on an auto-repeat given to a focused element", () => {
    const { ref } = makeCanvas();
    const { result } = renderHook(() => useSpacePan(true, ref));
    const button = document.createElement("button");
    document.body.append(button);
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown(button, true); // held off-canvas (armed it), pointer moved on
    });
    expect(e.defaultPrevented).toBe(false);
    expect(result.current).toBe(false);

    act(() => {
      e = spaceDown(document.body, true); // nothing focused: nothing armed
    });
    expect(e.defaultPrevented).toBe(true);
    expect(result.current).toBe(true);
  });

  it("pans on a repeat given to a focusable root around the canvas", () => {
    // The workflow builder's root takes focus on any click in it; Space on
    // it armed nothing, like on <body>.
    const { ref } = makeCanvas();
    const root = document.createElement("div");
    root.tabIndex = -1;
    document.body.append(root);
    root.append(ref.current);
    const { result } = renderHook(() => useSpacePan(true, ref));
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown(root, true);
    });
    expect(e.defaultPrevented).toBe(true);
    expect(result.current).toBe(true);
  });

  it("keeps a held pan's auto-repeat after the pointer leaves the canvas", () => {
    const { ref, state } = makeCanvas();
    const { result } = renderHook(() => useSpacePan(true, ref));
    const button = document.createElement("button");
    document.body.append(button);
    act(() => {
      spaceDown();
    });
    state.hovered = false;
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown(button, true);
    });
    expect(e.defaultPrevented).toBe(true);
    expect(result.current).toBe(true);
  });

  it("ignores Space while its canvas is hidden (a background builder tab)", () => {
    const { ref, state } = makeCanvas();
    state.laidOut = false; // hover state can lag a display:none tab switch
    const { result } = renderHook(() => useSpacePan(true, ref));
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown();
    });
    expect(e.defaultPrevented).toBe(false);
    expect(result.current).toBe(false);

    state.laidOut = true; // shown again
    act(() => {
      e = spaceDown();
    });
    expect(e.defaultPrevented).toBe(true);
    expect(result.current).toBe(true);
  });

  it("never hijacks Space typed in an input, even while a pan is held", () => {
    const { ref } = makeCanvas();
    const { result } = renderHook(() => useSpacePan(true, ref));
    const input = document.createElement("input");
    document.body.appendChild(input);
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown(input);
    });
    expect(e.defaultPrevented).toBe(false);
    expect(result.current).toBe(false);

    act(() => {
      spaceDown(); // held over the canvas
    });
    act(() => {
      e = spaceDown(input, true); // then a field takes focus mid-hold
    });
    expect(e.defaultPrevented).toBe(false);
  });

  it("does nothing when disabled", () => {
    const { ref } = makeCanvas();
    const { result } = renderHook(() => useSpacePan(false, ref));
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown();
    });
    expect(e.defaultPrevented).toBe(false);
    expect(result.current).toBe(false);
  });

  it("releases on a Space keyup even with Option held (NBSP key, mac)", () => {
    const { ref } = makeCanvas();
    const { result } = renderHook(() => useSpacePan(true, ref));
    act(() => {
      spaceDown();
    });
    expect(result.current).toBe(true);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keyup", {
          key: String.fromCharCode(0xa0),
          code: "Space",
          altKey: true,
        })
      );
    });
    expect(result.current).toBe(false);
  });

  it("a Cmd keyup releases; a Space still held re-pans on its repeat", () => {
    const { ref } = makeCanvas();
    const { result } = renderHook(() => useSpacePan(true, ref));
    act(() => {
      spaceDown();
    });
    expect(result.current).toBe(true);
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keyup", { key: "Meta", code: "MetaLeft" })
      );
    });
    expect(result.current).toBe(false);

    // Cmd only tapped: Space is still down, and its repeats stay the pan's —
    // never handed to the focused button (which would click on keyup).
    const button = document.createElement("button");
    document.body.append(button);
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown(button, true);
    });
    expect(e.defaultPrevented).toBe(true);
    expect(result.current).toBe(true);
  });

  it("a new press decides afresh after a Cmd-dropped Space keyup", () => {
    const { ref, state } = makeCanvas();
    const { result } = renderHook(() => useSpacePan(true, ref));
    act(() => {
      spaceDown();
    });
    act(() => {
      // Space released under Cmd: its keyup never came, only Cmd's.
      window.dispatchEvent(
        new KeyboardEvent("keyup", { key: "Meta", code: "MetaLeft" })
      );
    });
    state.hovered = false;
    const button = document.createElement("button");
    document.body.append(button);
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown(button); // fresh press, off the canvas
    });
    expect(e.defaultPrevented).toBe(false); // the button gets its Space
    expect(result.current).toBe(false);
  });

  it("releases the held flag on window blur (alt-tab safety)", () => {
    const { ref } = makeCanvas();
    const { result } = renderHook(() => useSpacePan(true, ref));
    act(() => {
      spaceDown();
    });
    expect(result.current).toBe(true);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(result.current).toBe(false);
    const button = document.createElement("button");
    document.body.append(button);
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown(button, true); // a repeat after blur isn't the pan's
    });
    expect(e.defaultPrevented).toBe(false);
  });

  it("drops a stuck held flag when it becomes disabled", () => {
    const { ref } = makeCanvas();
    const { result, rerender } = renderHook(
      ({ on }: { on: boolean }) => useSpacePan(on, ref),
      { initialProps: { on: true } }
    );
    act(() => {
      spaceDown();
    });
    expect(result.current).toBe(true);
    rerender({ on: false });
    expect(result.current).toBe(false);
    let e!: KeyboardEvent;
    act(() => {
      e = spaceDown(); // listeners really gone
    });
    expect(e.defaultPrevented).toBe(false);
  });
});
