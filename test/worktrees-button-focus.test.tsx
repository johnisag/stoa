// @vitest-environment jsdom
/**
 * WorktreesDialog inline removal disclosure focus:
 * - Remove toggle owns aria-expanded and aria-controls for its confirm panel.
 * - Cancel closes the panel and returns focus to that exact row's visible Remove
 *   toggle (never <body> or the dialog container left by unmounting Cancel).
 * - Server refusal keeps the panel open with its role="alert"; a following
 *   Cancel still returns focus to that row's Remove toggle.
 * - Closing the Worktrees dialog itself still runs onCloseAutoFocus so the
 *   Settings & tools opener gets focus back (never stolen by panel cleanup).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { WorktreesDialog } from "@/components/Worktrees/WorktreesButton";
import type { StoaWorktree } from "@/data/worktrees/queries";

const ROW_A: StoaWorktree = {
  path: "/srv/stoa/worktrees/orphan-a",
  branch: "feature/orphan-a",
  projectId: "p1",
  projectName: "Repo",
  attached: false,
  sessionId: null,
  sessionName: null,
  dirty: false,
  ahead: 0,
  behind: 0,
  owned: true,
};

const ROW_B: StoaWorktree = {
  ...ROW_A,
  path: "/srv/stoa/worktrees/orphan-b",
  branch: "feature/orphan-b",
};

const ATTACHED_ROW: StoaWorktree = {
  ...ROW_A,
  path: "/srv/stoa/worktrees/in-use",
  branch: "feature/in-use",
  attached: true,
  sessionId: "s1",
  sessionName: "live session",
};

const UNOWNED_ROW: StoaWorktree = {
  ...ROW_A,
  path: "/srv/stoa/worktrees/external",
  branch: "feature/external",
  owned: false,
};

const REFUSAL = "Worktree has modified, untracked, or ignored files";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderDialog(
  onOpenChange = vi.fn(),
  onCloseAutoFocus?: (e: Event) => void
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <WorktreesDialog
        open
        onOpenChange={onOpenChange}
        onCloseAutoFocus={onCloseAutoFocus}
      />
    </QueryClientProvider>
  );
}

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  Element.prototype.scrollIntoView = vi.fn();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const method =
        init?.method ?? (input instanceof Request ? input.method : "GET");
      if (method === "DELETE") {
        return jsonResponse({ error: REFUSAL }, 409);
      }
      return jsonResponse({
        worktrees: [ROW_A, ROW_B, ATTACHED_ROW, UNOWNED_ROW],
      });
    })
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function toggles(): HTMLButtonElement[] {
  return screen.getAllByRole("button", { name: "Remove" });
}

describe("WorktreesDialog inline confirm focus", () => {
  it("wires aria-expanded/aria-controls and returns focus to the exact Remove toggle on Cancel", async () => {
    renderDialog();
    await screen.findAllByRole("button", { name: "Remove" });

    // Owned rows (including attached) have a Remove toggle; unowned rows do not.
    const [toggleA, toggleB, toggleAttached] = toggles();
    expect(toggles()).toHaveLength(3);
    expect(toggleA.getAttribute("aria-expanded")).toBe("false");
    expect(toggleB.getAttribute("aria-expanded")).toBe("false");
    expect(toggleAttached.getAttribute("aria-expanded")).toBe("false");

    // Focus toggle A explicitly: fireEvent.click in jsdom does not focus.
    toggleA.focus();
    fireEvent.click(toggleA);

    expect(toggleA.getAttribute("aria-expanded")).toBe("true");
    expect(toggleB.getAttribute("aria-expanded")).toBe("false");
    const controls = toggleA.getAttribute("aria-controls");
    expect(controls).toBeTruthy();
    const panelEl = document.getElementById(controls!);
    expect(panelEl).not.toBeNull();
    const group = screen.getByRole("group", {
      name: `Confirm removal of ${ROW_A.path}`,
    });
    expect(panelEl!.contains(group)).toBe(true);

    // Exact-path confirmation gate stays intact.
    const submit = screen.getByRole("button", { name: "Remove worktree" });
    expect(submit.hasAttribute("disabled")).toBe(true);
    fireEvent.change(
      screen.getByLabelText("Type the exact worktree path to confirm"),
      {
        target: { value: ROW_A.path },
      }
    );
    expect(submit.hasAttribute("disabled")).toBe(false);

    // Cancel is focused when activated (click / keyboard) and then unmounted.
    const cancel = screen.getByRole("button", { name: "Cancel" });
    cancel.focus();
    expect(document.activeElement).toBe(cancel);
    fireEvent.click(cancel);

    await waitFor(() =>
      expect(
        screen.queryByRole("group", {
          name: `Confirm removal of ${ROW_A.path}`,
        })
      ).toBeNull()
    );
    expect(toggleA.getAttribute("aria-expanded")).toBe("false");
    expect(toggleA.getAttribute("aria-controls")).toBe(controls);
    expect(toggleA.isConnected).toBe(true);
    expect(document.activeElement).not.toBe(document.body);
    expect(document.activeElement).not.toBe(screen.getByRole("dialog"));
    expect(document.activeElement).toBe(toggleA);
    expect(document.activeElement).not.toBe(toggleB);
  });

  it("keeps server refusal alert and panel on error, then Cancel restores the exact Remove toggle", async () => {
    renderDialog();
    await screen.findAllByRole("button", { name: "Remove" });
    const [, toggleB] = toggles();

    fireEvent.click(toggleB);
    fireEvent.change(
      screen.getByLabelText("Type the exact worktree path to confirm"),
      {
        target: { value: ROW_B.path },
      }
    );
    const submit = screen.getByRole("button", { name: "Remove worktree" });
    submit.focus();
    fireEvent.click(submit);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(REFUSAL);
    // Panel stays open for inspection/retry; toggle reports expanded.
    expect(toggleB.getAttribute("aria-expanded")).toBe("true");
    expect(
      screen.getByRole("group", { name: `Confirm removal of ${ROW_B.path}` })
    ).toBeTruthy();

    const cancel = screen.getByRole("button", { name: "Cancel" });
    cancel.focus();
    fireEvent.click(cancel);

    await waitFor(() =>
      expect(
        screen.queryByRole("group", {
          name: `Confirm removal of ${ROW_B.path}`,
        })
      ).toBeNull()
    );
    expect(toggleB.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggleB);
  });

  it("successful removal closes the panel and returns focus to its Remove toggle when still listed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === "DELETE") {
          return jsonResponse({ branchDeleted: true });
        }
        return jsonResponse({ worktrees: [ROW_A, ROW_B] });
      })
    );
    renderDialog();
    await screen.findAllByRole("button", { name: "Remove" });
    const [toggleA] = toggles();

    fireEvent.click(toggleA);
    fireEvent.change(
      screen.getByLabelText("Type the exact worktree path to confirm"),
      { target: { value: ROW_A.path } }
    );
    const submit = screen.getByRole("button", { name: "Remove worktree" });
    submit.focus();
    fireEvent.click(submit);

    await waitFor(() =>
      expect(
        screen.queryByRole("group", {
          name: `Confirm removal of ${ROW_A.path}`,
        })
      ).toBeNull()
    );
    await waitFor(() => expect(document.activeElement).toBe(toggleA));
  });

  it("closing the Worktrees dialog runs onCloseAutoFocus so the Settings opener keeps focus return", async () => {
    const settingsTrigger = document.createElement("button");
    settingsTrigger.type = "button";
    settingsTrigger.textContent = "Settings & tools";
    document.body.appendChild(settingsTrigger);

    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    function Host() {
      const [open, setOpen] = useState(true);
      return (
        <QueryClientProvider client={client}>
          <WorktreesDialog
            open={open}
            onOpenChange={setOpen}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              settingsTrigger.focus();
            }}
          />
        </QueryClientProvider>
      );
    }

    try {
      render(<Host />);
      await screen.findAllByRole("button", { name: "Remove" });
      fireEvent.click(toggles()[0]);
      expect(
        screen.getByRole("group", { name: `Confirm removal of ${ROW_A.path}` })
      ).toBeTruthy();

      // Escape closes the dialog itself (not an inline Cancel).
      fireEvent.keyDown(screen.getByRole("dialog"), {
        key: "Escape",
        code: "Escape",
      });
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      await waitFor(() => {
        expect(document.activeElement).toBe(settingsTrigger);
        expect(document.querySelectorAll("[data-aria-hidden]")).toHaveLength(0);
      });
    } finally {
      settingsTrigger.remove();
    }
  });
});
