// @vitest-environment jsdom
// useGlobalKeybindings `scope` + inVisibleRoot — a kept-mounted view (the
// workflow builder) handles its shortcuts only while visible and focused.
import { readFileSync } from "fs";
import { join } from "path";
import { describe, it, expect, afterEach, vi } from "vitest";
import { renderHook, cleanup } from "@testing-library/react";
import { useGlobalKeybindings } from "@/hooks/useGlobalKeybindings";
import { inVisibleRoot, type Keybinding } from "@/lib/keybindings";

const BINDINGS: Keybinding[] = [
  { chord: "Escape", action: "clear", description: "Clear selection" },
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

// jsdom has no layout: stub whether an element is laid out.
function laidOut(el: Element, visible: boolean) {
  el.getClientRects = () =>
    ({ length: visible ? 1 : 0 }) as unknown as DOMRectList;
}

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("useGlobalKeybindings scope", () => {
  it("matches a chord written like a key name (Escape)", () => {
    const onAction = vi.fn();
    renderHook(() => useGlobalKeybindings(BINDINGS, onAction));
    const e = press(document.body);
    expect(onAction).toHaveBeenCalledWith("clear", e);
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
});

describe("inVisibleRoot", () => {
  it("accepts focus inside a laid-out root, or on the page itself", () => {
    const root = document.createElement("div");
    const button = document.createElement("button");
    root.append(button);
    document.body.append(root);
    laidOut(root, true);
    expect(inVisibleRoot(root, button)).toBe(true);
    expect(inVisibleRoot(root, document.body)).toBe(true);
  });

  it("rejects a hidden root (display:none background tab)", () => {
    const root = document.createElement("div");
    const button = document.createElement("button");
    root.append(button);
    document.body.append(root);
    laidOut(root, false);
    expect(inVisibleRoot(root, button)).toBe(false);
    expect(inVisibleRoot(root, document.body)).toBe(false);
  });

  it("rejects focus in another pane or a portaled dialog", () => {
    const root = document.createElement("div");
    const portal = document.createElement("div");
    const field = document.createElement("button");
    portal.append(field);
    document.body.append(root, portal);
    laidOut(root, true);
    expect(inVisibleRoot(root, field)).toBe(false);
    expect(inVisibleRoot(null, document.body)).toBe(false);
  });
});

describe("workflow builder wiring", () => {
  it("scopes its shortcuts to its own visible root; Delete/Backspace delete", () => {
    const src = readFileSync(
      join(
        process.cwd(),
        "components",
        "views",
        "WorkflowsView",
        "WorkflowBuilder.tsx"
      ),
      "utf8"
    ).replace(/\s+/g, "");
    expect(src).toContain("scope:(e)=>inVisibleRoot(rootRef.current,e.target)");
    expect(src).toContain('<divref={rootRef}className="flexh-fullmin-h-0');
    // The Mac "delete" key sends Backspace: both keys delete the selection.
    for (const key of ["Delete", "Backspace"]) {
      expect(src).toContain(`chord:"${key}",action:"deleteSelected"`);
    }
  });
});
