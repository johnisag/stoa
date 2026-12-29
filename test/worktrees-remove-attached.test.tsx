// @vitest-environment jsdom
/**
 * WorktreesDialog removal of in-use owned worktrees:
 * - Attached owned rows expose Remove (unowned rows still do not).
 * - Confirmation clearly states which sessions will be permanently deleted and
 *   that their terminals will be stopped, plus that safety checks run first.
 * - Exact-path gate still applies; attached submits send deleteSessions: true,
 *   unattached submits send deleteSessions: false.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

const ATTACHED_ROW: StoaWorktree = {
  path: "C:/home/.stoa/worktrees/repo-attached",
  branch: "feature/attached",
  projectId: "p1",
  projectName: "repo",
  attached: true,
  sessionId: "s1",
  sessionName: "Agent One",
  sessions: [
    { id: "s1", name: "Agent One" },
    { id: "s2", name: "Shell Two" },
  ],
  dirty: false,
  ahead: 0,
  behind: 0,
  owned: true,
};

const UNATTACHED_ROW: StoaWorktree = {
  ...ATTACHED_ROW,
  path: "C:/home/.stoa/worktrees/repo-orphan",
  branch: "feature/orphan",
  attached: false,
  sessionId: null,
  sessionName: null,
  sessions: [],
};

const UNOWNED_ATTACHED_ROW: StoaWorktree = {
  ...ATTACHED_ROW,
  path: "C:/home/.stoa/worktrees/repo-external",
  branch: "feature/external",
  owned: false,
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderDialog(rows: StoaWorktree[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        return jsonResponse({ success: true, branchDeleted: true });
      }
      return jsonResponse({ worktrees: rows });
    })
  );
  render(
    <QueryClientProvider client={client}>
      <WorktreesDialog open onOpenChange={vi.fn()} />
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
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("WorktreesDialog attached-session removal", () => {
  it("shows Remove on attached owned rows only, warns that referencing sessions are permanently deleted, and sends deleteSessions: true", async () => {
    renderDialog([ATTACHED_ROW, UNATTACHED_ROW, UNOWNED_ATTACHED_ROW]);

    const removeToggles = await screen.findAllByRole("button", {
      name: "Remove",
    });
    // Attached owned + unattached owned, never unowned.
    expect(removeToggles).toHaveLength(2);

    fireEvent.click(removeToggles[0]);
    const group = screen.getByRole("group", {
      name: `Confirm removal of ${ATTACHED_ROW.path}`,
    });
    expect(group.textContent).toContain(
      "This worktree is in use by 2 sessions."
    );
    expect(group.textContent).toContain("Agent One");
    expect(group.textContent).toContain("Shell Two");
    expect(group.textContent).toContain(
      "permanently deleted and their terminals stopped"
    );
    expect(group.textContent).toContain("safety checks run first");
    // Warning is not role=alert so refusal alerts stay unambiguous.
    expect(screen.queryByRole("alert")).toBeNull();

    const submit = screen.getByRole("button", { name: "Remove worktree" });
    expect(submit.hasAttribute("disabled")).toBe(true);
    fireEvent.change(
      screen.getByLabelText("Type the exact worktree path to confirm"),
      { target: { value: ATTACHED_ROW.path } }
    );
    expect(submit.hasAttribute("disabled")).toBe(false);
    fireEvent.click(submit);

    await waitFor(() => {
      const fetchMock = vi.mocked(fetch);
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/worktrees",
        expect.objectContaining({ method: "DELETE" })
      );
    });
    const deleteCall = vi
      .mocked(fetch)
      .mock.calls.find(([, init]) => init?.method === "DELETE");
    expect(deleteCall).toBeTruthy();
    expect(JSON.parse(String(deleteCall![1]?.body))).toMatchObject({
      path: ATTACHED_ROW.path,
      confirm: true,
      confirmation: ATTACHED_ROW.path,
      deleteSessions: true,
      deleteBranch: true,
    });
  });

  it("unattached owned rows show no session-deletion warning and send deleteSessions: false", async () => {
    renderDialog([UNATTACHED_ROW]);

    const toggle = await screen.findByRole("button", { name: "Remove" });
    fireEvent.click(toggle);

    const group = screen.getByRole("group", {
      name: `Confirm removal of ${UNATTACHED_ROW.path}`,
    });
    expect(group.textContent).not.toContain(
      "permanently deleted and their terminals"
    );

    fireEvent.change(
      screen.getByLabelText("Type the exact worktree path to confirm"),
      { target: { value: UNATTACHED_ROW.path } }
    );
    fireEvent.click(screen.getByRole("button", { name: "Remove worktree" }));

    await waitFor(() => {
      const called = vi
        .mocked(fetch)
        .mock.calls.some(([, init]) => init?.method === "DELETE");
      expect(called).toBe(true);
    });
    const deleteCall = vi
      .mocked(fetch)
      .mock.calls.find(([, init]) => init?.method === "DELETE");
    expect(JSON.parse(String(deleteCall![1]?.body))).toMatchObject({
      deleteSessions: false,
    });
  });
});
