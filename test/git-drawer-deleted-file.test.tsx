// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ConfirmProvider } from "@/components/ConfirmProvider";
import { GitDrawer } from "@/components/GitDrawer";

vi.mock("@/data/git/queries", () => ({
  gitKeys: {
    all: ["git"],
    status: (path: string) => ["git", "status", path],
  },
  useGitStatus: () => ({
    data: {
      branch: "main",
      ahead: 0,
      behind: 0,
      staged: [],
      unstaged: [{ path: "gone.ts", status: "deleted", staged: false }],
      untracked: [],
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

const diff = [
  "--- a/gone.ts",
  "+++ /dev/null",
  "@@ -1 +0,0 @@",
  "-const gone = 1;",
  "",
].join("\n");

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("GitDrawer deleted file", () => {
  it("loads and shows the deleted file diff without requesting file content from disk", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/git/status?")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ diff }),
        } as Response;
      }
      return {
        ok: false,
        status: 403,
        json: async () => ({ error: "Path is outside the allowed workspace" }),
      } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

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

    fireEvent.click(screen.getByRole("button", { name: /gone\.ts/ }));

    await waitFor(() => {
      const diffUrl = fetchMock.mock.calls
        .map((c) => String(c[0]))
        .find((u) => u.startsWith("/api/git/status"));
      expect(diffUrl).toBeDefined();
      expect(diffUrl).toContain("file=gone.ts");
      expect(screen.getByText("const gone = 1;")).toBeTruthy();
    });

    const urls = fetchMock.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.startsWith("/api/files/content"))).toBe(false);
  });
});
