// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QuickSwitcher } from "@/components/QuickSwitcher";
import {
  setPendingComposerText,
  takePendingComposerText,
} from "@/lib/composer-intake";

// MY-003: the palette stays deterministic; typed text offers ONE explicit
// handoff row — "Ask My Stoa: <text>" — that pre-fills My Stoa's composer and
// sends / executes NOTHING.
vi.mock("@/data/code-search", () => ({
  useRipgrepAvailable: () => ({ data: false }),
}));
// The palette hosts the local dialogs; none is under test here, and the real
// ones need ConfirmProvider/next-themes.
vi.mock("@/components/nav/local-dialogs", () => ({
  hasLocalDialog: () => false,
  LocalDialogHost: () => null,
}));

const onOpenAskStoa = vi.fn();
const onOpenChange = vi.fn();

function renderPalette(overrides: Record<string, unknown> = {}) {
  return render(
    <QuickSwitcher
      sessions={[]}
      open
      onOpenChange={onOpenChange}
      onSelectSession={vi.fn()}
      onOpenAskStoa={onOpenAskStoa}
      // One deterministic command, so "disp" has a match to trail.
      onOpenDispatch={vi.fn()}
      {...overrides}
    />
  );
}

const input = () => screen.getByRole("textbox") as HTMLInputElement;
const askRow = (text: string) =>
  screen.getByRole("button", { name: `Ask My Stoa: ${text}` });

beforeEach(() => {
  takePendingComposerText(); // clear any leftover handoff
  vi.spyOn(window, "fetch").mockImplementation(() => {
    throw new Error("the palette must not fetch while handing off");
  });
});

afterEach(() => {
  cleanup();
  onOpenAskStoa.mockClear();
  onOpenChange.mockClear();
  vi.restoreAllMocks();
});

describe("palette My Stoa handoff", () => {
  it("offers the row for non-empty text, after every command match", () => {
    renderPalette();
    expect(screen.queryByRole("button", { name: /^Ask My Stoa/ })).toBeNull();

    fireEvent.change(input(), { target: { value: "disp" } });
    const row = askRow("disp");
    // Trailing: after the matched "Open Dispatch" command row.
    const dispatch = screen.getByRole("button", { name: "Open Dispatch" });
    expect(
      dispatch.compareDocumentPosition(row) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("the row leads when no command matches (zero matches is no longer dead air)", () => {
    renderPalette();
    fireEvent.change(input(), { target: { value: "zzz nothing matches" } });
    const row = askRow("zzz nothing matches");
    expect(row.getAttribute("data-palette-index")).toBe("0");
    // The dead-air message is replaced by the handoff.
    expect(screen.queryByText("No matches found")).toBeNull();
  });

  it("Enter opens My Stoa, pre-fills the composer, and executes nothing", () => {
    renderPalette();
    fireEvent.change(input(), { target: { value: "ship the release" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(takePendingComposerText()).toBe("ship the release");
    expect(takePendingComposerText()).toBeNull(); // one-shot
    expect(onOpenAskStoa).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
    // No assistant/command route was touched on the way through.
    expect(window.fetch).not.toHaveBeenCalled();
  });

  it("a later handoff replaces the text still waiting in the intake", () => {
    setPendingComposerText("stale");
    renderPalette();
    fireEvent.change(input(), { target: { value: "fresh" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(takePendingComposerText()).toBe("fresh");
  });

  it("clicking the row hands off too", () => {
    renderPalette();
    fireEvent.change(input(), { target: { value: "why is CI red" } });
    fireEvent.click(askRow("why is CI red"));
    expect(takePendingComposerText()).toBe("why is CI red");
    expect(onOpenAskStoa).toHaveBeenCalledTimes(1);
  });

  it("without the My Stoa handler there is no row", () => {
    renderPalette({ onOpenAskStoa: undefined });
    fireEvent.change(input(), { target: { value: "disp" } });
    expect(screen.queryByRole("button", { name: /^Ask My Stoa/ })).toBeNull();
  });

  it("whitespace-only text offers no row", () => {
    renderPalette();
    fireEvent.change(input(), { target: { value: "   " } });
    expect(screen.queryByRole("button", { name: /^Ask My Stoa/ })).toBeNull();
  });
});
