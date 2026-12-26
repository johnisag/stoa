// @vitest-environment jsdom
// useGlobalKeybindings `scope` + inVisibleRoot — scoped shortcuts handle keys
// only while their root is visible and focus/pointer belongs to it.
import { describe, it, expect, afterEach, vi } from "vitest";
import { renderHook, cleanup } from "@testing-library/react";
import { useGlobalKeybindings } from "@/hooks/useGlobalKeybindings";
import {
  deleteActsOnSelection,
  inVisibleRoot,
  type Keybinding,
} from "@/lib/keybindings";

const BINDINGS: Keybinding[] = [
  { chord: "escape", action: "clear", description: "Clear selection" },
];

function press(target: EventTarget, key = "Escape") {
  const e = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
  });
  target.dispatchEvent(e);
  return e;
}

// jsdom has no layout or hover: stub both on a fake view root.
function makeRoot(state = { visible: true, hovered: false }) {
  const root = document.createElement("div");
  root.getClientRects = () =>
    ({ length: state.visible ? 1 : 0 }) as unknown as DOMRectList;
  root.matches = (sel: string) => sel === ":hover" && state.hovered;
  document.body.append(root);
  return { root, state };
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("useGlobalKeybindings", () => {
  it("matches a chord written like a key name (Escape)", () => {
    const onAction = vi.fn();
    const named: Keybinding[] = [{ chord: "Escape", action: "clear" }];
    renderHook(() => useGlobalKeybindings(named, onAction));
    const e = press(document.body);
    expect(onAction).toHaveBeenCalledWith("clear", e);
    expect(e.defaultPrevented).toBe(true);
  });

  it("acts on an in-scope event", () => {
    const onAction = vi.fn();
    renderHook(() =>
      useGlobalKeybindings(BINDINGS, onAction, { scope: () => true })
    );
    const e = press(document.body);
    expect(onAction).toHaveBeenCalledTimes(1);
    expect(e.defaultPrevented).toBe(true);
  });

  it("leaves an out-of-scope event entirely alone", () => {
    const onAction = vi.fn();
    renderHook(() =>
      useGlobalKeybindings(BINDINGS, onAction, {
        capture: true,
        stopPropagation: true,
        scope: () => false,
      })
    );
    const dialog = document.createElement("div");
    document.body.append(dialog);
    let reached = 0;
    dialog.addEventListener("keydown", () => reached++);
    const e = press(dialog);
    expect(onAction).not.toHaveBeenCalled();
    expect(e.defaultPrevented).toBe(false);
    expect(reached).toBe(1); // a dialog's own Escape still runs
  });

  it("asks scope only for a matching chord (it may read layout)", () => {
    const scope = vi.fn(() => true);
    renderHook(() => useGlobalKeybindings(BINDINGS, vi.fn(), { scope }));
    press(document.body, "x"); // every terminal keystroke, say
    expect(scope).not.toHaveBeenCalled();
    press(document.body);
    expect(scope).toHaveBeenCalledTimes(1);
  });
});

describe("inVisibleRoot", () => {
  it("accepts focus inside a laid-out root", () => {
    const { root } = makeRoot();
    const button = document.createElement("button");
    root.append(button);
    expect(inVisibleRoot(root, button)).toBe(true);
  });

  it("accepts focus on the page itself only while the pointer is over it", () => {
    const { root, state } = makeRoot();
    expect(inVisibleRoot(root, document.body)).toBe(false); // e.g. sidebar
    state.hovered = true;
    expect(inVisibleRoot(root, document.body)).toBe(true); // blank canvas
  });

  it("rejects a hidden root (display:none background tab)", () => {
    const { root } = makeRoot({ visible: false, hovered: true });
    const button = document.createElement("button");
    root.append(button);
    expect(inVisibleRoot(root, button)).toBe(false);
    expect(inVisibleRoot(root, document.body)).toBe(false);
  });

  it("rejects focus in another pane or a portaled dialog", () => {
    const { root } = makeRoot({ visible: true, hovered: true });
    const portal = document.createElement("div");
    const field = document.createElement("button");
    portal.append(field);
    document.body.append(portal);
    expect(inVisibleRoot(root, field)).toBe(false);
    expect(inVisibleRoot(null, document.body)).toBe(false);
  });
});

describe("deleteActsOnSelection", () => {
  it("not from the panel editing the selected item", () => {
    const editor = document.createElement("div");
    const control = document.createElement("button");
    editor.append(control);
    document.body.append(editor);
    expect(deleteActsOnSelection(control, editor)).toBe(false);
    expect(deleteActsOnSelection(editor, editor)).toBe(false);
    editor.remove();
  });

  it("yes from a focused node the selection moved off (Duplicate, Shift-click)", () => {
    const editor = document.createElement("div");
    const node = document.createElement("div");
    node.setAttribute("aria-pressed", "false");
    expect(deleteActsOnSelection(node, editor)).toBe(true);
  });

  it("yes from the page, the canvas or a toolbar button", () => {
    const editor = document.createElement("div");
    expect(deleteActsOnSelection(document.body, editor)).toBe(true);
    expect(
      deleteActsOnSelection(document.createElement("button"), editor)
    ).toBe(true);
    expect(deleteActsOnSelection(null, editor)).toBe(true);
  });
});
