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
import { GitPanel } from "@/components/GitPanel";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.innerWidth = 1024;
});

describe("GitPanel History refresh", () => {
  it("refetches commit history when the refresh button is clicked on History", async () => {
    window.innerWidth = 400;
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/git/history?")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ commits: [] }),
        } as Response;
      }
      if (url.startsWith("/api/git/status?")) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            branch: "main",
            ahead: 0,
            behind: 0,
            staged: [],
            unstaged: [],
            untracked: [],
          }),
        } as Response;
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({ existingPR: null }),
      } as Response;
    });
    vi.stubGlobal("fetch", fetchMock);

    const queryClient = new QueryClient({
      defaultOptions: {
        queries: { retry: false, refetchOnWindowFocus: false },
      },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <ConfirmProvider>
          <GitPanel workingDirectory="/workspace/repo" onOpenFile={() => {}} />
        </ConfirmProvider>
      </QueryClientProvider>
    );

    fireEvent.click(await screen.findByRole("button", { name: "History" }));

    const historyCalls = () =>
      fetchMock.mock.calls.filter((c) =>
        String(c[0]).startsWith("/api/git/history?")
      );

    await screen.findByText("No commits yet");
    await waitFor(() => expect(historyCalls()).toHaveLength(1));

    const refreshButton = document
      .querySelector("svg.lucide-refresh-cw")
      ?.closest("button");
    expect(refreshButton).not.toBeNull();
    fireEvent.click(refreshButton!);

    await waitFor(() => expect(historyCalls()).toHaveLength(2));
  });
});
