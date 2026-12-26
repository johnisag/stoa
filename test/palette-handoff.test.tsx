// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QuickSwitcher } from "@/components/QuickSwitcher";

// My Stoa is gone: the palette's old "Ask My Stoa: <text>" handoff row must
// not exist — typed text never offers an assistant row, and Enter with no
// match runs nothing and opens nothing.
vi.mock("@/data/code-search", () => ({
  useRipgrepAvailable: () => ({ data: false }),
}));
// The palette hosts the local dialogs; none is under test here, and the real
// ones need ConfirmProvider/next-themes.
vi.mock("@/components/nav/local-dialogs", () => ({
  LocalDialogHost: () => null,
}));

const onOpenChange = vi.fn();

function renderPalette(overrides: Record<string, unknown> = {}) {
  return render(
    <QuickSwitcher
      sessions={[]}
      open
      onOpenChange={onOpenChange}
      onSelectSession={vi.fn()}
      onNewSession={vi.fn()}
      {...overrides}
    />
  );
}

const input = () => screen.getByRole("textbox") as HTMLInputElement;

afterEach(() => {
  cleanup();
  onOpenChange.mockClear();
  vi.restoreAllMocks();
});

describe("palette (no My Stoa handoff or excluded fleet commands)", () => {
  it("typed text offers no Ask My Stoa row, after commands or otherwise", () => {
    const onNewSession = vi.fn();
    renderPalette({ onNewSession });
    expect(screen.queryByRole("button", { name: /^Ask My Stoa/ })).toBeNull();

    fireEvent.change(input(), { target: { value: "new session" } });
    expect(screen.queryByRole("button", { name: /^Ask My Stoa/ })).toBeNull();
    // The matched retained command still shows and works.
    fireEvent.click(screen.getByRole("button", { name: "New Session" }));
    expect(onNewSession).toHaveBeenCalledTimes(1);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("excluded fleet commands are never offered", () => {
    renderPalette({ onShowDispatch: vi.fn(), onShowNotes: vi.fn() });
    for (const label of [
      "Open Dispatch",
      "Open Workflows",
      "Open Runs",
      "Open Notes",
      "Open Commands",
      "Open Live Wall",
      "Open Sharing",
    ]) {
      expect(screen.queryByRole("button", { name: label })).toBeNull();
    }
    fireEvent.change(input(), { target: { value: "dispatch" } });
    expect(screen.queryByRole("button", { name: "Open Dispatch" })).toBeNull();
  });

  it("a no-match query shows the dead-air message again (no handoff row)", () => {
    renderPalette();
    fireEvent.change(input(), { target: { value: "zzz nothing matches" } });
    expect(screen.queryByRole("button", { name: /^Ask My Stoa/ })).toBeNull();
    expect(screen.getByText("No matches found")).toBeTruthy();
  });

  it("Enter with no match runs nothing and fetches nothing", () => {
    const fetchSpy = vi.spyOn(window, "fetch");
    renderPalette();
    fireEvent.change(input(), { target: { value: "ship the release" } });
    fireEvent.keyDown(input(), { key: "Enter" });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
