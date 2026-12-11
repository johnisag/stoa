// @vitest-environment jsdom
/**
 * SelectionToolbar's window shortcuts — Delete/Backspace open the delete
 * confirm, Escape clears the session selection — must leave keys typed in an
 * editor alone: CodeMirror types into a contenteditable, the terminal into
 * .xterm's textarea, and a field into an input.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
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

function press(target: Element, key: string): KeyboardEvent {
  const e = new KeyboardEvent("keydown", {
    key,
    bubbles: true,
    cancelable: true,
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

  it("Escape in the terminal or a field keeps the selection", () => {
    renderToolbar();
    const terminal = document.createElement("div");
    terminal.className = "xterm";
    const terminalInput = document.createElement("textarea");
    terminal.appendChild(terminalInput);
    const field = document.createElement("input");
    document.body.append(terminal, field);

    press(terminalInput, "Escape");
    press(field, "Escape");
    expect(selectionStore.selectedIds.size).toBe(2);

    press(document.body, "Escape");
    expect(selectionStore.selectedIds.size).toBe(0);
  });
});
