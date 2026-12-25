// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConfirmProvider } from "@/components/ConfirmProvider";
import { GitDrawer } from "@/components/GitDrawer";

const toastMock = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toastMock }));

vi.mock("@/data/git/queries", () => ({
  gitKeys: {
    all: ["git"],
    status: (path: string) => ["git", "status", path],
  },
  useGitStatus: () => ({
    data: {
      branch: "feature",
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [],
      untracked: [
        { path: "newdir/file.ts", status: "untracked", staged: false },
      ],
    },
    isPending: false,
    isError: false,
    isRefetching: false,
    error: null,
    refetch: vi.fn(),
  }),
  useMultiRepoGitStatus: () => ({
    data: undefined,
    isPending: false,
    isError: false,
    isRefetching: false,
    error: null,
    refetch: vi.fn(),
  }),
  usePRStatus: () => ({ data: undefined }),
  useCreatePR: () => ({ mutate: vi.fn(), isPending: false }),
  useStageFiles: () => ({ mutate: vi.fn(), isPending: false }),
  useUnstageFiles: () => ({ mutate: vi.fn(), isPending: false }),
}));

function renderDrawer() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={queryClient}>
      <ConfirmProvider>
        <GitDrawer
          open={true}
          onOpenChange={() => {}}
          workingDirectory="/workspace/repo"
          onOpenFile={vi.fn()}
        />
      </ConfirmProvider>
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("GitDrawer action errors", () => {
  it("keeps the discard dialog open and toasts when discard fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500 }) as Response)
    );
    renderDrawer();

    // Open the untracked file row's actions menu.
    const rowButtons = screen
      .getByText("file.ts")
      .closest("div.relative.flex")!
      .querySelectorAll("button");
    const trigger = rowButtons[rowButtons.length - 1] as HTMLElement;
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Discard Changes" })
    );

    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard" }));

    await waitFor(() => {
      expect(toastMock.error).toHaveBeenCalledWith("Failed to discard file.ts");
      expect(screen.getByRole("dialog")).toBeTruthy();
    });
  });

  it("toasts when staging a file fails", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500 }) as Response)
    );
    renderDrawer();

    fireEvent.click(screen.getByTitle("Stage"));

    await waitFor(() => {
      expect(toastMock.error).toHaveBeenCalledWith("Failed to stage file.ts");
    });
  });
});
