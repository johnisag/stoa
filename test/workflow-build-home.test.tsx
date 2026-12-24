// @vitest-environment jsdom
/**
 * The Build tab's home (workflows.md 6.1 + WF-002 + UI-008):
 *  - default content = the saved-workflow list + "New workflow" with EXACTLY
 *    two choices (Blank canvas / From specifications);
 *  - loading, empty, error-with-retry and offline states — a failed load never
 *    reads as "no saved workflows";
 *  - the designer's top bar carries the exact control set and the overflow
 *    menu holds save/import/export/history — no template gallery anywhere;
 *  - Back asks before discarding a dirty canvas;
 *  - help covers every required topic (WF-034).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import { ConfirmProvider } from "@/components/ConfirmProvider";
import { WorkflowsView } from "@/components/views/WorkflowsView";
import { WorkflowsHelp } from "@/components/views/WorkflowsView/WorkflowsHelp";
import { WorktreesDialog } from "@/components/Worktrees/WorktreesButton";
import { savedRow, step, docWith } from "./workflow-fixtures";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}));

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(
      QueryClientProvider,
      { client },
      createElement(ConfirmProvider, null, children)
    );
  };
}

type HandlerResponse = { status: number; body: unknown };
type FetchHandler = (url: string, init?: RequestInit) => HandlerResponse;

function jsonResponse(handler: FetchHandler) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const out = handler(url, init);
    return {
      ok: out.status < 400,
      status: out.status,
      json: async () => out.body,
    };
  });
}

const saved = savedRow({
  id: "saved-1",
  name: "Ship the fleet",
  revision: 3,
  doc: docWith(step("a"), step("b", ["a"])),
});

function baseFetch(over: Partial<Record<string, HandlerResponse>> = {}) {
  return jsonResponse((url, init) => {
    if (over[url]) return over[url]!;
    if (url.startsWith("/api/saved-workflows"))
      return { status: 200, body: { workflows: [saved] } };
    if (url.startsWith("/api/pipelines"))
      return { status: 200, body: { runs: [], nextOffset: null } };
    if (url.startsWith("/api/projects"))
      return { status: 200, body: { projects: [] } };
    if (url.startsWith("/api/worktrees"))
      return { status: 200, body: { worktrees: [] } };
    return { status: 200, body: {} };
  });
}

function renderView() {
  return render(<WorkflowsView tabId="t1" sessions={[]} />, {
    wrapper: createWrapper(),
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", baseFetch());
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("Build home", () => {
  it("lists saved workflows with the two New workflow choices", async () => {
    renderView();
    expect(await screen.findByText("Ship the fleet")).toBeTruthy();
    expect(screen.getByText(/rev 3 · 2 steps/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Blank canvas" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "From specifications" })
    ).toBeTruthy();
    // No gallery, no template/example picker (WF-040).
    expect(screen.queryByText(/template/i)).toBeNull();
    expect(screen.queryByText(/example/i)).toBeNull();
  });

  it("shows a loading state, then empty and error-with-retry — never a fake list", async () => {
    // Loading: hold the list request open.
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (url: string) =>
          new Promise((resolve) =>
            setTimeout(
              () =>
                resolve({
                  ok: true,
                  status: 200,
                  json: async () => ({ workflows: [] }),
                }),
              50
            )
          )
      )
    );
    const { unmount } = renderView();
    expect(await screen.findByText("Loading saved workflows…")).toBeTruthy();
    unmount();
    cleanup();

    // Empty: a real empty list reads as empty.
    vi.stubGlobal(
      "fetch",
      baseFetch({
        "/api/saved-workflows": { status: 200, body: { workflows: [] } },
      })
    );
    renderView();
    expect(await screen.findByText("No saved workflows yet")).toBeTruthy();
    cleanup();

    // Error: an explicit retry — never the empty state (UI-008).
    vi.stubGlobal(
      "fetch",
      baseFetch({
        "/api/saved-workflows": { status: 500, body: { error: "boom" } },
      })
    );
    renderView();
    expect(
      await screen.findByText(/Couldn't load saved workflows/)
    ).toBeTruthy();
    expect(screen.queryByText("No saved workflows yet")).toBeNull();
    expect(screen.getByRole("button", { name: /Retry/ })).toBeTruthy();
  });

  it("opens a saved workflow into the designer with the exact top-bar set", async () => {
    renderView();
    fireEvent.click(await screen.findByText("Ship the fleet"));
    expect(
      await screen.findByRole("region", { name: "Workflow builder" })
    ).toBeTruthy();

    // Top bar (workflows.md 6.1): Back · name · save state · Undo · Redo ·
    // Generate from specs · Validate · Start · help — plus one overflow menu.
    expect(
      screen.getByRole("button", { name: "Back to saved workflows" })
    ).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Workflow name" })).toBeTruthy();
    expect(screen.getByText("Saved")).toBeTruthy(); // clean baseline after load
    expect(screen.getByRole("button", { name: "Undo" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Redo" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Generate from specs" })
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Validate" })).toBeTruthy();
    expect(screen.getByRole("button", { name: /^Start/ })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "How Workflows work" })
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "More actions" })).toBeTruthy();

    // Canvas controls: add node / fit / zoom / delete selection.
    expect(screen.getByRole("button", { name: /Add node/ })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Center all items" })
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /Zoom out/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Zoom in/ })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Zoom" })).toBeTruthy();

    // Everything else moved into the ONE overflow menu (Radix opens on
    // pointerdown).
    fireEvent.pointerDown(
      screen.getByRole("button", { name: "More actions" }),
      {
        button: 0,
        isPrimary: true,
        pointerId: 1,
      }
    );
    const menu = await screen.findByRole("menu");
    for (const item of [
      "Save",
      "Save a copy",
      "Delete current",
      "Tidy layout",
      "Add note",
      "Import workflow…",
      "Paste JSON",
      "Export workflow",
      "Copy JSON",
      "Keyboard shortcuts",
    ]) {
      expect(within(menu).getByText(item), item).toBeTruthy();
    }
    // The saved list lives on the Build home, not in a second dropdown copy.
    expect(within(menu).queryByText("Saved workflows")).toBeNull();
    expect(within(menu).queryByText("Ship the fleet")).toBeNull();

    // No legacy gallery surfaces anywhere in the designer.
    expect(screen.queryByText(/template/i)).toBeNull();
    expect(screen.queryByText(/example/i)).toBeNull();
  });

  it("Blank canvas opens the designer on one empty node", async () => {
    renderView();
    fireEvent.click(screen.getByRole("button", { name: "Blank canvas" }));
    const region = await screen.findByRole("region", {
      name: "Workflow builder",
    });
    expect(region).toBeTruthy();
    // The unsaved new draft reads "New" in the save state, not "Saved".
    expect(screen.getByText("New")).toBeTruthy();
  });

  it("Back asks first when the canvas is dirty, and staying keeps the draft", async () => {
    renderView();
    fireEvent.click(await screen.findByText("Ship the fleet"));
    await screen.findByRole("region", { name: "Workflow builder" });
    // Any committed edit makes the canvas dirty: rename the workflow.
    const name = screen.getByRole("textbox", { name: "Workflow name" });
    fireEvent.change(name, { target: { value: "Edited name" } });
    fireEvent.blur(name);

    fireEvent.click(
      screen.getByRole("button", { name: "Back to saved workflows" })
    );
    expect(await screen.findByText("Back to saved workflows?")).toBeTruthy();
    // Cancel keeps the designer open.
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("region", { name: "Workflow builder" })
    ).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Workflow name" })).toBeTruthy();

    // Back again → confirm (the default destructive label) leaves to the home.
    fireEvent.click(
      screen.getByRole("button", { name: "Back to saved workflows" })
    );
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(await screen.findByText("Ship the fleet")).toBeTruthy();
    expect(
      screen.queryByRole("region", { name: "Workflow builder" })
    ).toBeNull();
  });

  it("opens help in a Dialog and Close help keeps the dirty builder name and Unsaved state", async () => {
    renderView();
    fireEvent.click(await screen.findByText("Ship the fleet"));
    const builder = await screen.findByRole("region", {
      name: "Workflow builder",
    });
    const name = screen.getByRole("textbox", {
      name: "Workflow name",
    }) as HTMLInputElement;
    fireEvent.change(name, { target: { value: "Edited before help" } });
    fireEvent.blur(name);
    expect(screen.getByText("Unsaved")).toBeTruthy();

    const helpButton = screen.getByRole("button", {
      name: "How Workflows work",
    });
    fireEvent.click(helpButton);
    const dialog = await screen.findByRole("dialog", {
      name: "How Workflows work",
    });
    // The designer is still mounted underneath the overlay, never unmounted.
    expect(builder.isConnected).toBe(true);
    expect(
      screen.getByRole("region", { name: "Workflow builder", hidden: true })
    ).toBe(builder);

    fireEvent.click(within(dialog).getByRole("button", { name: "Close help" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(helpButton));
    expect(screen.getByRole("region", { name: "Workflow builder" })).toBe(
      builder
    );
    expect(
      (
        screen.getByRole("textbox", {
          name: "Workflow name",
        }) as HTMLInputElement
      ).value
    ).toBe("Edited before help");
    expect(screen.getByText("Unsaved")).toBeTruthy();
  });
});

describe("Worktrees dialog query cache sharing", () => {
  it("does not poison the worktrees cache shape for the open workflow builder", async () => {
    render(
      <>
        <WorktreesDialog open onOpenChange={() => {}} />
        <WorkflowsView tabId="t1" sessions={[]} />
      </>,
      { wrapper: createWrapper() }
    );

    // Wait for the dialog's own /api/worktrees fetch to resolve and cache.
    await screen.findByText(/No worktrees yet/);
    await waitFor(() => {
      const calls = vi.mocked(fetch).mock.calls;
      expect(
        calls.some(([url]) => String(url).startsWith("/api/worktrees"))
      ).toBe(true);
    });

    fireEvent.click(await screen.findByText("Ship the fleet"));
    expect(
      await screen.findByRole("region", {
        name: "Workflow builder",
        hidden: true,
      })
    ).toBeTruthy();
  });
});

describe("WorkflowsHelp topics (WF-034)", () => {
  it("explains agent count, generation vs Start, dependency direction, output references, worktrees, profiles, and approval behavior", () => {
    render(<WorkflowsHelp onClose={() => {}} />);
    const text = document.body.textContent ?? "";
    expect(text).toMatch(/Agents/);
    expect(text).toMatch(/maximum workers that ever run in parallel/);
    expect(text).toMatch(/Generate designs — nothing runs/);
    expect(text).toMatch(/separate, explicit step/);
    expect(text).toMatch(/Dependency direction/);
    expect(text).toMatch(/\{\{steps\.<id>\.output\}\}/);
    expect(text).toMatch(/worktree/i);
    expect(text).toMatch(/same harness and model for everyone/);
    expect(text).toMatch(/clears those overrides/);
    expect(text).toMatch(/Approval behavior|approval/i);
    expect(text).toMatch(/auto-approve/);
  });
});
