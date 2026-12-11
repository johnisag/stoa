// @vitest-environment jsdom
import type { ComponentType } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { AgentsDialog } from "@/components/Agents/AgentsDialog";
import { ConfirmProvider } from "@/components/ConfirmProvider";
import { ThemeDialog } from "@/components/ThemeDialog";
import { WorktreesDialog } from "@/components/Worktrees/WorktreesButton";

vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: "dark", setTheme: vi.fn() }),
}));

beforeAll(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({ worktrees: [], agents: [], running: null })
        )
    )
  );
});

afterEach(cleanup);

type Dialog = ComponentType<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}>;

// Each local dialog hands Radix's onCloseAutoFocus through to its content, so
// the Settings & tools row can take focus back once nothing hides it any more.
describe.each([
  ["ThemeDialog", ThemeDialog as Dialog],
  ["WorktreesDialog", WorktreesDialog as Dialog],
  ["AgentsDialog", AgentsDialog as Dialog],
])("%s", (_name, Dialog) => {
  it("runs onCloseAutoFocus after it closes, when the page is no longer hidden", async () => {
    const hiddenAtCall: number[] = [];
    const onCloseAutoFocus = vi.fn((event: Event) => {
      // Radix marks everything outside an open modal dialog aria-hidden.
      hiddenAtCall.push(document.querySelectorAll("[data-aria-hidden]").length);
      event.preventDefault();
    });
    const ui = (open: boolean) => (
      <QueryClientProvider client={new QueryClient()}>
        <ConfirmProvider>
          <Dialog
            open={open}
            onOpenChange={vi.fn()}
            onCloseAutoFocus={onCloseAutoFocus}
          />
        </ConfirmProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(ui(true));
    await waitFor(() =>
      expect(
        document.querySelectorAll("[data-aria-hidden]").length
      ).toBeGreaterThan(0)
    );
    expect(onCloseAutoFocus).not.toHaveBeenCalled();

    rerender(ui(false));
    await waitFor(() => expect(onCloseAutoFocus).toHaveBeenCalledTimes(1));
    expect(hiddenAtCall).toEqual([0]);
  });
});
