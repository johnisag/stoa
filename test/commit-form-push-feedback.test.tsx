// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { CommitForm } from "@/components/GitPanel/CommitForm";

const state = vi.hoisted(() => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));
vi.mock("sonner", () => ({ toast: state.toast }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe("CommitForm Commit & Push feedback", () => {
  it("shows a toast when push fails after the commit clears staged files", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/git/commit") {
          return {
            ok: true,
            status: 200,
            json: async () => ({}),
          } as Response;
        }
        if (url === "/api/git/push") {
          return {
            ok: false,
            status: 500,
            json: async () => ({ error: "rejected" }),
          } as Response;
        }
        throw new Error(`Unexpected fetch: ${url}`);
      })
    );

    function Harness() {
      const [stagedCount, setStagedCount] = useState(1);
      return (
        <CommitForm
          workingDirectory="/repo"
          stagedCount={stagedCount}
          branch="feature"
          onCommit={() => setStagedCount(0)}
        />
      );
    }

    render(<Harness />);
    fireEvent.change(screen.getByPlaceholderText("Describe your changes..."), {
      target: { value: "feat: add thing" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Commit & Push" }));

    await waitFor(() => {
      expect(state.toast.error).toHaveBeenCalledWith("rejected");
    });
  });
});
