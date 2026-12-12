// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import {
  hasLocalDialog,
  LocalDialogHost,
} from "@/components/nav/local-dialogs";

// The onCloseAutoFocus each stand-in dialog last received.
const received = vi.hoisted(() => new Map<string, unknown>());

// Stand-ins that render only while open: this file is about the real host and
// registry, not about what each dialog shows.
vi.mock("@/components/ThemeDialog", async () => {
  const { createElement } = await import("react");
  return {
    ThemeDialog: (p: {
      open: boolean;
      onOpenChange: (o: boolean) => void;
      onCloseAutoFocus?: (event: Event) => void;
    }) => {
      received.set("theme", p.onCloseAutoFocus);
      return p.open
        ? createElement(
            "button",
            { type: "button", onClick: () => p.onOpenChange(false) },
            "close theme"
          )
        : null;
    },
  };
});
vi.mock("@/components/Worktrees/WorktreesButton", async () => {
  const { createElement } = await import("react");
  return {
    WorktreesDialog: (p: {
      open: boolean;
      onOpenChange: (o: boolean) => void;
      onCloseAutoFocus?: (event: Event) => void;
    }) => {
      received.set("worktrees", p.onCloseAutoFocus);
      return p.open
        ? createElement(
            "button",
            { type: "button", onClick: () => p.onOpenChange(false) },
            "close worktrees"
          )
        : null;
    },
  };
});

vi.mock("@/components/Agents/AgentsDialog", async () => {
  const { createElement } = await import("react");
  return {
    AgentsDialog: (p: {
      open: boolean;
      onOpenChange: (o: boolean) => void;
      onCloseAutoFocus?: (event: Event) => void;
    }) => {
      received.set("agents", p.onCloseAutoFocus);
      return p.open
        ? createElement(
            "button",
            { type: "button", onClick: () => p.onOpenChange(false) },
            "close agents"
          )
        : null;
    },
  };
});

afterEach(() => {
  cleanup();
  received.clear();
});

const shown = () => screen.queryAllByRole("button").map((b) => b.textContent);

describe("local dialogs", () => {
  it("Theme, Worktrees and Agents are registered", () => {
    expect(hasLocalDialog("theme")).toBe(true);
    expect(hasLocalDialog("worktrees")).toBe(true);
    expect(hasLocalDialog("agents")).toBe(true);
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

    rerender(<LocalDialogHost id="agents" onClose={onClose} />);
    expect(shown()).toEqual(["close agents"]);
    fireEvent.click(screen.getByRole("button", { name: "close agents" }));
    expect(onClose).toHaveBeenCalledTimes(2);

    rerender(<LocalDialogHost id={null} onClose={onClose} />);
    expect(shown()).toEqual([]);
  });

  it("every dialog gets the caller's onCloseAutoFocus", () => {
    const onCloseAutoFocus = vi.fn();
    render(
      <LocalDialogHost
        id={null}
        onClose={vi.fn()}
        onCloseAutoFocus={onCloseAutoFocus}
      />
    );
    expect(received.get("theme")).toBe(onCloseAutoFocus);
    expect(received.get("worktrees")).toBe(onCloseAutoFocus);
    expect(received.get("agents")).toBe(onCloseAutoFocus);
  });
});
