// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mocks = vi.hoisted(() => ({
  mutate: vi.fn(),
  reset: vi.fn(),
  setPendingPrompt: vi.fn(),
}));

vi.mock("@/data/sessions", () => ({
  useCreateSession: () => ({
    mutate: mocks.mutate,
    reset: mocks.reset,
    isPending: false,
    error: null,
  }),
}));

vi.mock("@/stores/initialPrompt", () => ({
  setPendingPrompt: mocks.setPendingPrompt,
}));

import { NewSessionDialog } from "@/components/NewSessionDialog";

function ok(body: unknown) {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

describe("New Session folder picker on a phone", () => {
  beforeEach(() => {
    window.innerWidth = 390;
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = new URL(String(input), "http://stoa.test");
        if (url.pathname === "/api/files/roots") {
          return ok({ roots: ["/"], separator: "/" });
        }
        if (url.pathname === "/api/files") {
          const path = url.searchParams.get("path");
          return ok({
            path: path === "~" ? "/home/ada" : path,
            files:
              path === "~"
                ? [
                    {
                      name: "project",
                      path: "/home/ada/project",
                      type: "directory",
                    },
                  ]
                : [],
          });
        }
        if (url.pathname === "/api/git/check") return ok({ isGitRepo: false });
        if (url.pathname === "/api/secret-scan") return ok({ findings: [] });
        if (url.pathname === "/api/sessions") {
          return ok({ sessions: [], groups: [], homeDir: "/home/ada" });
        }
        return ok({});
      })
    );
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("keeps New Session open and writes back the folder after a touch selection", async () => {
    const onClose = vi.fn();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <NewSessionDialog
          open
          projects={[]}
          onClose={onClose}
          onCreated={vi.fn()}
        />
      </QueryClientProvider>
    );

    fireEvent.click(screen.getByTitle("Browse directories"));
    expect(
      await screen.findByRole("dialog", { name: "Select Folder" })
    ).toBeTruthy();
    // Only one modal may own touch dismissal. The parent form stays mounted in
    // React state, but its Radix dialog must be closed until selection finishes.
    expect(
      screen.queryByText("New Session", {
        selector: '[data-slot="dialog-title"]',
      })
    ).toBeNull();
    fireEvent.click(await screen.findByRole("button", { name: "project" }));
    await screen.findByText("/home/ada/project");

    const select = screen.getByRole("button", { name: "Select" });
    fireEvent.pointerDown(select, { pointerType: "touch", button: 0 });
    fireEvent.pointerUp(select, { pointerType: "touch", button: 0 });
    fireEvent.click(select);

    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Select Folder" })).toBeNull()
    );
    expect(screen.getByRole("dialog", { name: "New Session" })).toBeTruthy();
    expect(
      (screen.getByPlaceholderText("~/projects/my-app") as HTMLInputElement)
        .value
    ).toBe("~/project");
    expect(onClose).not.toHaveBeenCalled();
  });
});
