// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  hasLocalDialog,
  LocalDialogHost,
} from "@/components/nav/local-dialogs";

// Stand-ins that render only while open: this file is about the real host and
// registry, not about what each dialog shows.
vi.mock("@/components/ThemeDialog", async () => {
  const { createElement } = await import("react");
  return {
    ThemeDialog: (p: { open: boolean; onOpenChange: (o: boolean) => void }) =>
      p.open
        ? createElement(
            "button",
            { type: "button", onClick: () => p.onOpenChange(false) },
            "close theme"
          )
        : null,
  };
});
vi.mock("@/components/Worktrees/WorktreesButton", async () => {
  const { createElement } = await import("react");
  return {
    WorktreesDialog: (p: {
      open: boolean;
      onOpenChange: (o: boolean) => void;
    }) =>
      p.open
        ? createElement(
            "button",
            { type: "button", onClick: () => p.onOpenChange(false) },
            "close worktrees"
          )
        : null,
  };
});

afterEach(cleanup);

const shown = () => screen.queryAllByRole("button").map((b) => b.textContent);

describe("local dialogs", () => {
  it("Theme and Worktrees are registered; Agents comes with its own PR", () => {
    expect(hasLocalDialog("theme")).toBe(true);
    expect(hasLocalDialog("worktrees")).toBe(true);
    expect(hasLocalDialog("agents")).toBe(false);
  });

  it("the host opens only the dialog named, and its close calls onClose", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <LocalDialogHost id="theme" onClose={onClose} />
    );
    expect(shown()).toEqual(["close theme"]);
    fireEvent.click(screen.getByRole("button", { name: "close theme" }));
    expect(onClose).toHaveBeenCalledTimes(1);

    rerender(<LocalDialogHost id="worktrees" onClose={onClose} />);
    expect(shown()).toEqual(["close worktrees"]);

    rerender(<LocalDialogHost id={null} onClose={onClose} />);
    expect(shown()).toEqual([]);
  });
});
