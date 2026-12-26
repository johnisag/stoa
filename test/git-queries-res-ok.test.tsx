// @vitest-environment jsdom
/** Git mutations must reject non-2xx responses even when the body has no error. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import { useStageFiles, useUnstageFiles } from "@/data/git/queries";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const res = (init: {
  ok?: boolean;
  status?: number;
  json: unknown;
}): Response =>
  ({
    ok: init.ok ?? true,
    status: init.status ?? 200,
    json: async () => init.json,
  }) as Response;

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client }, children);
  };
}

describe("git stage/unstage mutations honor res.ok", () => {
  beforeEach(() => vi.unstubAllGlobals());

  it("stage rejects on a 5xx whose body has no error key", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res({ ok: false, status: 500, json: {} }))
    );
    const { result } = renderHook(() => useStageFiles("/repo"), {
      wrapper: createWrapper(),
    });
    await expect(result.current.mutateAsync(undefined)).rejects.toThrow(
      "Failed to stage files"
    );
  });

  it("unstage rejects on a 5xx whose body has no error key", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res({ ok: false, status: 500, json: {} }))
    );
    const { result } = renderHook(() => useUnstageFiles("/repo"), {
      wrapper: createWrapper(),
    });
    await expect(result.current.mutateAsync(undefined)).rejects.toThrow(
      "Failed to unstage files"
    );
  });

  it("surfaces the server's error message when the body carries one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        res({ ok: false, status: 409, json: { error: "merge in progress" } })
      )
    );
    const { result } = renderHook(() => useStageFiles("/repo"), {
      wrapper: createWrapper(),
    });
    await expect(result.current.mutateAsync(undefined)).rejects.toThrow(
      "merge in progress"
    );
  });

  it("resolves on a 2xx", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res({ ok: true, status: 200, json: { staged: true } }))
    );
    const { result } = renderHook(() => useStageFiles("/repo"), {
      wrapper: createWrapper(),
    });
    await expect(result.current.mutateAsync(undefined)).resolves.toEqual({
      staged: true,
    });
  });
});

describe("git mutations surface errors via toast", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
    vi.mocked(toast.error).mockClear();
  });

  it("useStageFiles toasts the fallback message on a 500 without error body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res({ ok: false, status: 500, json: {} }))
    );
    const { result } = renderHook(() => useStageFiles("/repo"), {
      wrapper: createWrapper(),
    });
    await expect(result.current.mutateAsync(undefined)).rejects.toThrow(
      "Failed to stage files"
    );
    expect(toast.error).toHaveBeenCalledWith("Failed to stage files");
  });

  it("useUnstageFiles toasts the fallback message on a 500 without error body", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => res({ ok: false, status: 500, json: {} }))
    );
    const { result } = renderHook(() => useUnstageFiles("/repo"), {
      wrapper: createWrapper(),
    });
    await expect(result.current.mutateAsync(undefined)).rejects.toThrow(
      "Failed to unstage files"
    );
    expect(toast.error).toHaveBeenCalledWith("Failed to unstage files");
  });
});
