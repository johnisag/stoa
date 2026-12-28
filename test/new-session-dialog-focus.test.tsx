// @vitest-environment jsdom
/**
 * NewSessionDialog is opened from state (buttons, menus, shortcuts), never a
 * Radix <DialogTrigger>. Radix's default close focus targets triggerRef.current
 * (null here), so closing dropped focus to <body>. It must return focus to the
 * control that opened it after Escape, Cancel, Close X, and Create (confirm).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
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
    isSuccess: false,
    error: null,
  }),
}));

vi.mock("@/stores/initialPrompt", () => ({
  setPendingPrompt: mocks.setPendingPrompt,
}));

import { NewSessionDialog } from "@/components/NewSessionDialog";

function Harness({ onCreated }: { onCreated?: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open new session dialog
      </button>
      <NewSessionDialog
        open={open}
        projects={[]}
        onClose={() => setOpen(false)}
        onCreated={(id) => {
          onCreated?.(id);
          setOpen(false);
        }}
      />
    </>
  );
}

function renderHarness(onCreated?: (id: string) => void) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <Harness onCreated={onCreated} />
    </QueryClientProvider>
  );
  return screen.getByRole("button", { name: "Open new session dialog" });
}

async function openFromOpener() {
  const opener = screen.getByRole("button", {
    name: "Open new session dialog",
  });
  opener.focus();
  expect(document.activeElement).toBe(opener);
  fireEvent.click(opener);
  const dialog = await screen.findByRole("dialog", { name: "New Session" });
  // Radix moves focus inside the dialog on mount.
  await waitFor(() =>
    expect(dialog.contains(document.activeElement)).toBe(true)
  );
  return { opener, dialog };
}

async function expectOpenerFocused(opener: HTMLElement) {
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  await waitFor(() => expect(document.activeElement).toBe(opener));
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
  mocks.mutate.mockReset();
  mocks.reset.mockReset();
  mocks.setPendingPrompt.mockReset();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const body = url.startsWith("/api/sessions")
        ? { homeDir: "/home/ada", sessions: [] }
        : url.startsWith("/api/claude-settings")
          ? { files: [] }
          : { isGitRepo: false };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    })
  );
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("NewSessionDialog opener focus restoration (real Radix dialog)", () => {
  it("returns focus to the opener after Escape", async () => {
    renderHarness();
    const { opener, dialog } = await openFromOpener();
    fireEvent.keyDown(dialog, { key: "Escape", code: "Escape" });
    await expectOpenerFocused(opener);
  });

  it("returns focus to the opener after Cancel", async () => {
    renderHarness();
    const { opener } = await openFromOpener();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await expectOpenerFocused(opener);
  });

  it("returns focus to the opener after Close X", async () => {
    renderHarness();
    const { opener } = await openFromOpener();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await expectOpenerFocused(opener);
  });

  it("returns focus to a surviving opener after Create confirms", async () => {
    mocks.mutate.mockImplementation(
      (_input: unknown, options?: { onSuccess?: (data: unknown) => void }) => {
        options?.onSuccess?.({ session: { id: "session-1" } });
      }
    );
    const onCreated = vi.fn();
    renderHarness(onCreated);
    const { opener } = await openFromOpener();

    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    // useNewSessionForm holds the "done" state for 300ms before onCreated.
    await waitFor(() => expect(onCreated).toHaveBeenCalledWith("session-1"), {
      timeout: 3000,
    });
    expect(opener.isConnected).toBe(true);
    await expectOpenerFocused(opener);
  });
});
