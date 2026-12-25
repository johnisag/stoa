// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConfirmProvider } from "@/components/ConfirmProvider";
import { GitPanel } from "@/components/GitPanel";
import type { ProjectRepository } from "@/lib/db";

const repositories: ProjectRepository[] = [
  {
    id: "repo-a",
    project_id: "p1",
    name: "repo-a",
    path: "/workspace/repo-a",
    is_primary: true,
    sort_order: 0,
  },
  {
    id: "repo-b",
    project_id: "p1",
    name: "repo-b",
    path: "/workspace/repo-b",
    is_primary: false,
    sort_order: 1,
  },
];

vi.mock("@/data/git/queries", () => ({
  gitKeys: { all: ["git"] },
  useGitStatus: () => ({
    data: null,
    isPending: false,
    isError: false,
    isRefetching: false,
    error: null,
    refetch: vi.fn(),
  }),
  useMultiRepoGitStatus: () => ({
    data: {
      repositories: [
        {
          id: "repo-a",
          name: "repo-a",
          path: "/workspace/repo-a",
          branch: "main",
          ahead: 0,
          behind: 0,
        },
        {
          id: "repo-b",
          name: "repo-b",
          path: "/workspace/repo-b",
          branch: "main",
          ahead: 0,
          behind: 0,
        },
      ],
      staged: [],
      unstaged: [
        {
          path: "package.json",
          status: "modified",
          staged: false,
          repoId: "repo-a",
          repoName: "repo-a",
          repoPath: "/workspace/repo-a",
        },
        {
          path: "package.json",
          status: "modified",
          staged: false,
          repoId: "repo-b",
          repoName: "repo-b",
          repoPath: "/workspace/repo-b",
        },
      ],
      untracked: [],
    },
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

vi.mock("@/components/GitPanel/CommitHistory", () => ({
  CommitHistory: ({ workingDirectory }: { workingDirectory: string }) => (
    <div data-testid="commit-history">{workingDirectory}</div>
  ),
}));

function renderPanel(workingDirectory: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ConfirmProvider>
        <GitPanel
          workingDirectory={workingDirectory}
          projectId="p1"
          repositories={repositories}
          repoPaths={repositories.map((r) => r.path)}
          onOpenFile={() => {}}
        />
      </ConfirmProvider>
    </QueryClientProvider>
  );
}

beforeEach(() => {
  window.innerWidth = 400;
});

afterEach(() => {
  cleanup();
  window.innerWidth = 1024;
});

describe("GitPanel mobile multi-repo", () => {
  it("groups rows by repo name and shows the primary repo's history", () => {
    renderPanel("/workspace");

    expect(screen.getAllByText("repo-a").length).toBeGreaterThan(0);
    expect(screen.getAllByText("repo-b").length).toBeGreaterThan(0);

    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(screen.getByTestId("commit-history").textContent).toBe(
      "/workspace/repo-a"
    );
  });

  it("keeps showing that repo's history when the session cwd is inside a repo", () => {
    renderPanel("/workspace/repo-b");

    fireEvent.click(screen.getByRole("button", { name: "History" }));
    expect(screen.getByTestId("commit-history").textContent).toBe(
      "/workspace/repo-b"
    );
  });
});
