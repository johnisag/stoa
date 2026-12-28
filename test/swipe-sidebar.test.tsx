// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { SwipeSidebar } from "@/components/mobile/SwipeSidebar";
import { SelectionToolbar } from "@/components/SessionList/SelectionToolbar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { selectionActions, selectionStore } from "@/stores/sessionSelection";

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
  selectionActions.clear();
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

// Drawer Escape closes on a microtask after the event finishes dispatching so
// window-bubble consumers (e.g. SelectionToolbar) get their turn first.
async function pressEscapeAsync(
  target: Element,
  init: KeyboardEventInit = {}
): Promise<KeyboardEvent> {
  const event = new KeyboardEvent("keydown", {
    key: "Escape",
    code: "Escape",
    bubbles: true,
    cancelable: true,
    ...init,
  });
  await act(async () => {
    target.dispatchEvent(event);
    await Promise.resolve();
  });
  return event;
}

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

describe("SwipeSidebar keyboard ownership and focus restore", () => {
  const mountDialogOutside = () => {
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    dialog.setAttribute("data-state", "open");
    const first = document.createElement("button");
    first.type = "button";
    first.textContent = "Dialog A";
    const last = document.createElement("button");
    last.type = "button";
    last.textContent = "Dialog B";
    dialog.append(first, last);
    outside.appendChild(dialog);
    return { dialog, first, last };
  };

  it("yields Tab from portaled dialog controls and never pulls focus into the drawer", () => {
    const { aside, inside } = renderSidebar(true);
    const { dialog, first } = mountDialogOutside();
    act(() => first.focus());

    const notPrevented = fireEvent.keyDown(first, {
      key: "Tab",
      code: "Tab",
    });

    expect(notPrevented, "drawer must not preventDefault dialog Tab").toBe(
      true
    );
    expect(document.activeElement).toBe(first);
    expect(aside.contains(document.activeElement)).toBe(false);
    expect(inside.isConnected).toBe(true);
    expect(dialog.contains(document.activeElement)).toBe(true);
  });

  it("yields Tab and Escape even to body targets while an outside modal dialog is open", () => {
    const { aside, onClose } = renderSidebar(true);
    mountDialogOutside();

    act(() => (document.activeElement as HTMLElement)?.blur());
    const tabNotPrevented = fireEvent.keyDown(document.body, {
      key: "Tab",
      code: "Tab",
    });
    expect(tabNotPrevented).toBe(true);

    const escapeNotPrevented = fireEvent.keyDown(document.body, {
      key: "Escape",
      code: "Escape",
    });
    expect(escapeNotPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(aside.hasAttribute("inert")).toBe(false);
  });

  it("one Escape that a capture-phase modal consumes (defaultPrevented) closes only that modal, not the drawer", async () => {
    const { aside, onClose } = renderSidebar(true);
    const { dialog, first } = mountDialogOutside();
    act(() => first.focus());

    // Like Radix DismissableLayer: Escape is handled on document in the capture
    // phase, closing the dialog and calling preventDefault before bubbling.
    const onCaptureEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      dialog.remove();
      first.remove();
    };
    document.addEventListener("keydown", onCaptureEscape, { capture: true });
    try {
      fireEvent.keyDown(first, { key: "Escape", code: "Escape" });
    } finally {
      document.removeEventListener("keydown", onCaptureEscape, {
        capture: true,
      });
    }

    expect(onClose).not.toHaveBeenCalled();
    expect(aside.hasAttribute("inert")).toBe(false);

    // With the dialog gone, Escape inside the drawer closes the drawer itself.
    const insideButton = screenButton("Inside");
    await pressEscapeAsync(insideButton);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("does not trap Tab or close on Escape for non-modal outside targets", () => {
    const { aside, onClose } = renderSidebar(true);
    const external = document.createElement("button");
    external.type = "button";
    external.textContent = "Outside control";
    outside.appendChild(external);
    act(() => external.focus());

    const tabNotPrevented = fireEvent.keyDown(external, {
      key: "Tab",
      code: "Tab",
    });
    expect(tabNotPrevented).toBe(true);
    expect(document.activeElement).toBe(external);

    const escapeNotPrevented = fireEvent.keyDown(external, {
      key: "Escape",
      code: "Escape",
    });
    expect(escapeNotPrevented).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    expect(aside.hasAttribute("inert")).toBe(false);
  });

  it("traps Tab and closes on Escape inside the drawer, honoring defaultPrevented Tab from inner controls", async () => {
    const { aside, inside, onClose } = renderSidebar(true);
    act(() => inside.focus());
    inside.addEventListener("keydown", (e) => {
      if (e.key === "Tab") e.preventDefault();
    });

    const notPrevented = fireEvent.keyDown(inside, { key: "Tab" });
    expect(notPrevented).toBe(false); // inner handler prevented it
    expect(aside.contains(document.activeElement)).toBe(true);
    expect(onClose).not.toHaveBeenCalled();

    await pressEscapeAsync(inside);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("a capture-phase tooltip-style preventDefault still lets ordinary drawer Escape close the drawer", async () => {
    const { inside, onClose } = renderSidebar(true);
    const onTooltipEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") e.preventDefault();
    };
    document.addEventListener("keydown", onTooltipEscape, { capture: true });
    try {
      await pressEscapeAsync(inside);
      expect(onClose).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("keydown", onTooltipEscape, {
        capture: true,
      });
    }
  });

  it("ignores IME composition Escape (isComposing or keyCode 229) inside the drawer", async () => {
    const { inside, onClose } = renderSidebar(true);
    const composing = await pressEscapeAsync(inside, { isComposing: true });
    const ime229 = await pressEscapeAsync(inside, { keyCode: 229 });
    expect(composing.defaultPrevented).toBe(false);
    expect(ime229.defaultPrevented).toBe(false);
    expect(onClose).not.toHaveBeenCalled();
  });

  it("does not fire a deferred Escape close after the drawer unmounted or closed first", async () => {
    const onClose = vi.fn();
    const view = render(
      <SwipeSidebar isOpen onClose={onClose} onOpen={vi.fn()}>
        <button type="button">Inside</button>
      </SwipeSidebar>
    );
    const inside = screen.getByText("Inside");
    const event = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    inside.dispatchEvent(event);
    view.unmount(); // closes/unmounts before the microtask runs
    await Promise.resolve();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("one Escape clears an active multi-selection via real SelectionToolbar without closing the drawer; second Escape closes it", async () => {
    selectionActions.selectAll(["s1", "s2"]);
    const onClose = vi.fn();
    render(
      <TooltipProvider>
        <SwipeSidebar isOpen onClose={onClose} onOpen={vi.fn()}>
          <SelectionToolbar
            allSessionIds={["s1", "s2"]}
            onDeleteSessions={vi.fn(async () => {})}
          />
          <button type="button">Row button</button>
        </SwipeSidebar>
      </TooltipProvider>
    );
    expect(screen.getByText("2 selected")).toBeTruthy();

    const rowButton = screen.getByText("Row button");
    act(() => rowButton.focus());

    const first = await pressEscapeAsync(rowButton);
    expect(selectionStore.selectedIds.size).toBe(0);
    expect(first.defaultPrevented).toBe(true); // SelectionToolbar claimed it
    expect(onClose).not.toHaveBeenCalled();

    const second = await pressEscapeAsync(rowButton);
    expect(second.defaultPrevented).toBe(false);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("on close, falls back from a now-inert saved opener to a visible drawer opener outside inert/hidden subtrees", () => {
    const hiddenHost = document.createElement("div");
    hiddenHost.setAttribute("inert", "");
    const hiddenOpener = document.createElement("button");
    hiddenOpener.type = "button";
    hiddenOpener.setAttribute("aria-label", "Open sessions sidebar");
    hiddenHost.appendChild(hiddenOpener);

    const displayNoneHost = document.createElement("div");
    displayNoneHost.style.display = "none";
    const displayNoneOpener = document.createElement("button");
    displayNoneOpener.type = "button";
    displayNoneOpener.setAttribute("aria-label", "Open sessions sidebar");
    displayNoneHost.appendChild(displayNoneOpener);

    const visibleOpener = document.createElement("button");
    visibleOpener.type = "button";
    visibleOpener.setAttribute("aria-label", "Open sessions sidebar");
    visibleOpener.textContent = "Visible opener";

    document.body.append(hiddenHost, displayNoneHost, visibleOpener);
    try {
      const openerHost = document.createElement("div");
      const savedOpener = document.createElement("button");
      savedOpener.type = "button";
      savedOpener.textContent = "Original opener";
      openerHost.appendChild(savedOpener);
      document.body.appendChild(openerHost);

      try {
        act(() => savedOpener.focus());
        const { setOpen, aside } = renderSidebar(false);
        act(() => setOpen(true));
        expect(aside.contains(document.activeElement)).toBe(true);

        // The opener's container became inert while the drawer was open.
        openerHost.setAttribute("inert", "");
        act(() => setOpen(false));

        expect(document.activeElement).toBe(visibleOpener);
        expect(document.activeElement).not.toBe(savedOpener);
      } finally {
        openerHost.remove();
      }
    } finally {
      hiddenHost.remove();
      displayNoneHost.remove();
      visibleOpener.remove();
    }
  });

  it("does not pull focus out of an open outside dialog when the drawer closes underneath it", () => {
    const { setOpen, onClose } = renderSidebar(true);
    const { first } = mountDialogOutside();
    act(() => first.focus());

    act(() => setOpen(false));
    expect(document.activeElement).toBe(first);
    expect(onClose).not.toHaveBeenCalled();
  });
});

function screenButton(text: string): HTMLButtonElement {
  const buttons = Array.from(document.querySelectorAll("button"));
  const match = buttons.find((b) => b.textContent === text);
  if (!match) throw new Error(`button "${text}" not found`);
  return match;
}
