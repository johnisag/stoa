// @vitest-environment jsdom
// useGlobalKeybindings `scope` + inVisibleRoot — a kept-mounted view (the
// workflow builder) handles its shortcuts only while visible, and only for
// focus inside it (or on the page while the pointer is over it).
import { readFileSync } from "fs";
import { join } from "path";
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

  it("not from a focused item outside the selection", () => {
    const node = document.createElement("div");
    node.setAttribute("aria-pressed", "false");
    const inner = document.createElement("span");
    node.append(inner);
    expect(deleteActsOnSelection(node, null)).toBe(false);
    expect(deleteActsOnSelection(inner, null)).toBe(false);
    node.setAttribute("aria-pressed", "true");
    expect(deleteActsOnSelection(node, null)).toBe(true);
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

describe("workflow builder wiring", () => {
  const builder = () =>
    readFileSync(
      join(
        process.cwd(),
        "components",
        "views",
        "WorkflowsView",
        "WorkflowBuilder.tsx"
      ),
      "utf8"
    )
      .split("")
      .filter((c) => c.trim() !== "")
      .join("");

  it("takes Delete in its root but acts only when it's about the selection", () => {
    expect(builder()).toContain(
      'elseif(action==="deleteSelected"){//Stilltaken(notlefttothesidebar),butaDeleteononeofthe//inspector\'scontrols,oronafocusednodeoutsidetheselection,//isn\'t"deletetheselection".if(deleteActsOnSelection(e.target,editPanelRef.current)){voidhandleDeleteSelected();}}'
    );
  });

  it("drops a delete confirmed across a doc load", () => {
    const src = builder();
    expect(src).toContain(
      "functionresetDoc(next:BuilderDoc){loadsRef.current+=1;reset(next);}"
    );
    expect(src).toContain("reset:resetDoc,");
    expect(src).toContain("resetDoc(snapshot.doc);");
    expect(src).not.toMatch(/[^a-zA-Z]reset\(snapshot/);
    // Both delete paths check the load count after their confirm.
    expect(src.split("if(loadsRef.current!==loads)return;").length - 1).toBe(2);
  });

  it("is focusable, so shortcuts follow focus and a confirm can return it", () => {
    expect(builder()).toContain("tabIndex={-1}");
  });
});

describe("workflow builder wiring (scope)", () => {
  it("scopes shortcuts to its visible root; bare keys need a selection", () => {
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
    expect(src).toContain(
      'scope:(e)=>inVisibleRoot(rootRef.current,e.target)&&(selectedIds.size>0||!["Delete","Backspace","Escape"].includes(e.key))'
    );
    expect(src).toContain("return(<divref={rootRef}");
    // The Mac "delete" key sends Backspace: both keys delete the selection.
    for (const key of ["Delete", "Backspace"]) {
      expect(src).toContain(`chord:"${key}",action:"deleteSelected"`);
    }
  });
});
