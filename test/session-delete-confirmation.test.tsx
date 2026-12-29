// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConfirmProvider } from "@/components/ConfirmProvider";
import { useSessionListMutations } from "@/components/SessionList/hooks/useSessionListMutations";
import { sessionKeys } from "@/data/sessions/keys";
import type { Session } from "@/lib/db";

const mutations = vi.hoisted(() => ({
  deleteSession: vi.fn(),
  renameSession: vi.fn(),
  forkSession: vi.fn(),
  moveSession: vi.fn(),
  deleteProject: vi.fn(),
  renameProject: vi.fn(),
}));

vi.mock("@/data/sessions", () => ({
  useDeleteSession: () => ({ mutateAsync: mutations.deleteSession }),
  useRenameSession: () => ({ mutateAsync: mutations.renameSession }),
  useForkSession: () => ({ mutateAsync: mutations.forkSession }),
  useMoveSessionToProject: () => ({ mutateAsync: mutations.moveSession }),
}));
vi.mock("@/data/projects", () => ({
  useDeleteProject: () => ({ mutateAsync: mutations.deleteProject }),
  useRenameProject: () => ({ mutateAsync: mutations.renameProject }),
}));
vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { error: vi.fn() }),
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    name: "agent-run",
    tmux_name: "stoa-agent-run",
    created_at: "2026-01-01 00:00:00",
    updated_at: "2026-01-01 00:00:00",
    status: "idle",
    working_directory: "C:\\repo",
    current_directory: null,
    project_id: null,
    worktree_id: null,
    worktree_path: null,
    branch_name: null,
    parent_session_id: null,
    claude_session_id: null,
    model: null,
    agent_type: "claude",
    auto_approve: false,
    approval_mode: "prompt",
    settings_file: null,
    launch_options_json: null,
    task_occurrence_id: null,
    ...overrides,
  };
}

function DeleteRow() {
  const { handleDeleteSession } = useSessionListMutations({
    onSelectSession: vi.fn(),
  });
  return (
    <button onClick={() => void handleDeleteSession("s1")}>Delete row</button>
  );
}

function renderDeleteDialog(session: Session) {
  const queryClient = new QueryClient();
  queryClient.setQueryData(sessionKeys.list(), { sessions: [session] });
  render(
    <QueryClientProvider client={queryClient}>
      <ConfirmProvider>
        <DeleteRow />
      </ConfirmProvider>
    </QueryClientProvider>
  );
  fireEvent.click(screen.getByRole("button", { name: "Delete row" }));
  return screen.findByRole("dialog");
}

describe("session delete confirmation", () => {
  it("names the worktree and branch that stay behind", async () => {
    const dialog = await renderDeleteDialog(
      makeSession({
        worktree_id: "w1",
        worktree_path: "C:\\repo\\.stoa\\worktrees\\feature-x",
        branch_name: "feature/x",
      })
    );

    expect(dialog.textContent).toContain(
      'Session "agent-run": permanently deleted; its terminal is stopped.'
    );
    expect(dialog.textContent).toContain(
      "Worktree C:\\repo\\.stoa\\worktrees\\feature-x: kept."
    );
    expect(dialog.textContent).toContain("Branch feature/x: kept.");
    expect(dialog.textContent).toContain("Source folders and files: kept.");
    expect(dialog.textContent).toContain("You get a few seconds to undo.");

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(mutations.deleteSession).not.toHaveBeenCalled();
  });

  it("does not imply a worktree or branch is deleted for a normal session", async () => {
    const dialog = await renderDeleteDialog(makeSession());

    expect(dialog.textContent).toContain("Source folders and files: kept.");
    expect(dialog.textContent).not.toContain("Worktree");
    expect(dialog.textContent).not.toContain("Branch");

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(mutations.deleteSession).not.toHaveBeenCalled();
  });
});
