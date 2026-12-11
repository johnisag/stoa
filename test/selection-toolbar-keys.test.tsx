// @vitest-environment jsdom
/**
 * SelectionToolbar's window shortcuts — Delete/Backspace open the delete
 * confirm, Escape clears the session selection — must leave keys typed in an
 * editor alone (CodeMirror types into a contenteditable) and keys something
 * already handled (Radix prevents the Escape that closes a dialog or menu).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  render,
  renderHook,
  screen,
} from "@testing-library/react";
import { useEscapeToClose } from "@/hooks/useEscapeToClose";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SelectionToolbar } from "@/components/SessionList/SelectionToolbar";
import { selectionActions, selectionStore } from "@/stores/sessionSelection";

function renderToolbar() {
  render(
    <TooltipProvider>
      <SelectionToolbar
        allSessionIds={["a", "b"]}
        onDeleteSessions={vi.fn(async () => {})}
      />
    </TooltipProvider>
  );
}

function press(
  target: Element,
  key: string,
  init: KeyboardEventInit = {}
): KeyboardEvent {
  const e = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(e);
  });
  return e;
}

function codeEditor(): HTMLElement {
  const el = document.createElement("div");
  el.setAttribute("contenteditable", "true");
  // jsdom doesn't implement isContentEditable.
  Object.defineProperty(el, "isContentEditable", { value: true });
  document.body.appendChild(el);
  return el;
}

beforeEach(() => selectionActions.selectAll(["a", "b"]));
afterEach(() => {
  cleanup();
  selectionActions.clear();
  document.body.innerHTML = "";
});

describe("SelectionToolbar keys", () => {
  it("Backspace on the page opens the delete confirm", () => {
    renderToolbar();
    expect(press(document.body, "Backspace").defaultPrevented).toBe(true);
    expect(screen.getByText("Delete 2 sessions?")).toBeTruthy();
  });

  it("leaves Backspace and Delete typed in a code editor alone", () => {
    renderToolbar();
    const editor = codeEditor();
    expect(press(editor, "Backspace").defaultPrevented).toBe(false);
    expect(press(editor, "Delete").defaultPrevented).toBe(false);
    expect(screen.queryByText("Delete 2 sessions?")).toBeNull();
  });

  it("leaves keys typed in a field alone", () => {
    renderToolbar();
    const field = document.createElement("input");
    document.body.appendChild(field);
    expect(press(field, "Backspace").defaultPrevented).toBe(false);
    press(field, "Escape");
    expect(selectionStore.selectedIds.size).toBe(2);
    expect(screen.queryByText("Delete 2 sessions?")).toBeNull();
  });

  it("Delete on a focused button (e.g. a card's select toggle) opens the confirm", () => {
    renderToolbar();
    const button = document.createElement("button");
    document.body.appendChild(button);
    expect(press(button, "Delete").defaultPrevented).toBe(true);
    expect(screen.getByText("Delete 2 sessions?")).toBeTruthy();
  });

  it("Escape cancelling the delete confirm keeps the selection", () => {
    renderToolbar();
    press(document.body, "Backspace");
    expect(screen.getByText("Delete 2 sessions?")).toBeTruthy();
    press(document.activeElement ?? document.body, "Escape");
    expect(screen.queryByText("Delete 2 sessions?")).toBeNull();
    expect(selectionStore.selectedIds.size).toBe(2);
  });

  it("leaves chords and held keys alone", () => {
    renderToolbar();
    for (const init of [
      { ctrlKey: true },
      { metaKey: true },
      { altKey: true },
      { repeat: true },
    ]) {
      expect(press(document.body, "Backspace", init).defaultPrevented).toBe(
        false
      );
      expect(press(document.body, "Delete", init).defaultPrevented).toBe(false);
      press(document.body, "Escape", init);
    }
    expect(screen.queryByText("Delete 2 sessions?")).toBeNull();
    expect(selectionStore.selectedIds.size).toBe(2);
  });

  it("an Escape that closed a hand-rolled overlay keeps the selection", () => {
    // The toolbar's window listener registered first; the overlay's runs
    // on the document, so before it, and marks the key handled.
    renderToolbar();
    const onClose = vi.fn();
    renderHook(() => useEscapeToClose(true, onClose));
    press(document.body, "Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(selectionStore.selectedIds.size).toBe(2);
  });

  it("an Escape that closed a dialog or menu keeps the selection", () => {
    renderToolbar();
    // A Radix dialog or menu prevents the Escape that closes it.
    document.addEventListener("keydown", (e) => e.preventDefault(), {
      capture: true,
      once: true,
    });
    press(document.body, "Escape");
    expect(selectionStore.selectedIds.size).toBe(2);

    press(document.body, "Escape");
    expect(selectionStore.selectedIds.size).toBe(0);
  });
});
