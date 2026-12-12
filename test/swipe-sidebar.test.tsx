// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { SwipeSidebar } from "@/components/mobile/SwipeSidebar";

// Stands in for a menu or dialog opened from the drawer: those are portaled to
// <body>, outside the drawer's own DOM.
let outside: HTMLDivElement;

beforeEach(() => {
  outside = document.createElement("div");
  document.body.appendChild(outside);
});

afterEach(() => {
  cleanup();
  outside.remove();
  vi.restoreAllMocks();
});

function renderSidebar(isOpen: boolean) {
  const onClose = vi.fn();
  const onOpen = vi.fn();
  const ui = (open: boolean) => (
    <SwipeSidebar isOpen={open} onClose={onClose} onOpen={onOpen}>
      <button type="button">Inside</button>
    </SwipeSidebar>
  );
  const view = render(ui(isOpen));
  return {
    ...view,
    setOpen: (open: boolean) => view.rerender(ui(open)),
    aside: view.container.querySelector("aside")!,
    inside: view.getByText("Inside"),
    onClose,
    onOpen,
  };
}

// jsdom takes plain objects as touches; the drawer's document listeners read
// clientX/clientY and the real event target.
const touch = (clientX: number, clientY: number) => ({
  touches: [{ clientX, clientY }],
});

describe("SwipeSidebar", () => {
  it("a left swipe that starts on the drawer drags it and closes it", () => {
    const { aside, inside, onClose, onOpen } = renderSidebar(true);
    fireEvent.touchStart(inside, touch(200, 100));
    fireEvent.touchMove(inside, touch(150, 100));
    expect(aside.style.transform).toBe("translateX(-50px)");
    fireEvent.touchMove(inside, touch(120, 104));
    fireEvent.touchEnd(inside);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onOpen).not.toHaveBeenCalled();
    expect(aside.style.transform).toBe("");
  });

  it("a short swipe snaps back", () => {
    const { aside, inside, onClose } = renderSidebar(true);
    fireEvent.touchStart(inside, touch(200, 100));
    fireEvent.touchMove(inside, touch(170, 100));
    fireEvent.touchEnd(inside);
    expect(onClose).not.toHaveBeenCalled();
    expect(aside.style.transform).toBe("");
  });

  it("a swipe that starts on a portaled menu never moves or closes the drawer", () => {
    const { aside, onClose } = renderSidebar(true);
    // Give the drawer its real width (jsdom reports 0): x=100 is then inside the
    // 280px band that used to start a close swipe wherever the touch landed.
    Object.defineProperty(aside, "offsetWidth", { value: 280 });
    fireEvent.touchStart(outside, touch(100, 100));
    fireEvent.touchMove(outside, touch(10, 100));
    expect(aside.style.transform).toBe("");
    fireEvent.touchEnd(outside);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("a mostly vertical drag is a scroll, not a swipe", () => {
    const open = renderSidebar(true);
    fireEvent.touchStart(open.inside, touch(200, 100));
    fireEvent.touchMove(open.inside, touch(195, 140));
    fireEvent.touchMove(open.inside, touch(120, 200));
    expect(open.aside.style.transform).toBe("");
    fireEvent.touchEnd(open.inside);
    expect(open.onClose).not.toHaveBeenCalled();

    cleanup();
    const closed = renderSidebar(false);
    fireEvent.touchStart(outside, touch(5, 100));
    fireEvent.touchMove(outside, touch(8, 160));
    fireEvent.touchMove(outside, touch(100, 220));
    fireEvent.touchEnd(outside);
    expect(closed.onOpen).not.toHaveBeenCalled();
  });

  it("an edge swipe opens the closed drawer", () => {
    const { aside, onClose, onOpen } = renderSidebar(false);
    fireEvent.touchStart(outside, touch(5, 300));
    fireEvent.touchMove(outside, touch(80, 302));
    // jsdom's offsetWidth is 0, so the 280px fallback applies: 75 - 280.
    expect(aside.style.transform).toBe("translateX(-205px)");
    fireEvent.touchEnd(outside);
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(aside.style.transform).toBe("");
  });

  it("a swipe that starts away from the edge does not open it", () => {
    const { onOpen } = renderSidebar(false);
    fireEvent.touchStart(outside, touch(40, 300));
    fireEvent.touchMove(outside, touch(200, 300));
    fireEvent.touchEnd(outside);
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("a tap does nothing", () => {
    const { inside, onClose } = renderSidebar(true);
    fireEvent.touchStart(inside, touch(200, 100));
    fireEvent.touchEnd(inside);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("touchcancel resets without committing", () => {
    const { aside, inside, onClose } = renderSidebar(true);
    fireEvent.touchStart(inside, touch(200, 100));
    fireEvent.touchMove(inside, touch(100, 100));
    expect(aside.style.transform).toBe("translateX(-100px)");
    fireEvent.touchCancel(inside);
    expect(aside.style.transform).toBe("");
    fireEvent.touchEnd(inside);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("a gesture whose touchend was lost cannot drive the next touch", () => {
    const { aside, inside, onClose } = renderSidebar(true);
    // A row icon a status poll swaps out mid-swipe: the touchend then fires at
    // a detached node and never reaches the document.
    const icon = document.createElement("span");
    inside.appendChild(icon);
    fireEvent.touchStart(icon, touch(200, 100));
    fireEvent.touchMove(icon, touch(100, 100));
    expect(aside.style.transform).toBe("translateX(-100px)");
    icon.remove();
    fireEvent.touchEnd(icon);

    // The next touch lands on a portaled menu: it drops the stale gesture.
    fireEvent.touchStart(outside, touch(100, 100));
    expect(aside.style.transform).toBe("");
    fireEvent.touchEnd(outside);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("the closed drawer is inert", () => {
    const { aside, setOpen } = renderSidebar(false);
    expect(aside.hasAttribute("inert")).toBe(true);
    setOpen(true);
    expect(aside.hasAttribute("inert")).toBe(false);
  });

  it("the drawer body never scrolls sideways", () => {
    const { aside } = renderSidebar(true);
    expect(aside.firstElementChild?.classList).toContain("overflow-x-hidden");
    expect(aside.firstElementChild?.classList).toContain("overflow-y-auto");
  });

  it("a calm surface", () => {
    const { aside } = renderSidebar(true);
    expect(aside.classList).toContain("bg-background");
    expect(aside.classList).toContain("border-r");
    expect([...aside.classList].some((c) => c.startsWith("shadow"))).toBe(
      false
    );
  });

  it("locks the page scroll only while open", () => {
    const { setOpen } = renderSidebar(true);
    expect(document.body.style.overflow).toBe("hidden");
    setOpen(false);
    expect(document.body.style.overflow).toBe("");
  });

  it("stops listening when unmounted", () => {
    // After unmount the ref is null, so a leaked listener could not move or
    // open the drawer anyway: check that each listener added is removed.
    const add = vi.spyOn(document, "addEventListener");
    const remove = vi.spyOn(document, "removeEventListener");
    const { unmount } = renderSidebar(false);
    unmount();
    for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
      const added = add.mock.calls.find(([t]) => t === type);
      expect(added, type).toBeDefined();
      expect(remove).toHaveBeenCalledWith(type, added?.[1]);
    }
  });
});
