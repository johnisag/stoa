// @vitest-environment jsdom
import { createElement, type ReactNode } from "react";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRespondToSession } from "@/data/sessions/queries";

function wrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client }, children);
  };
}

function answer(status: number) {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        ({
          ok: status >= 200 && status < 300,
          status,
          json: async () => ({ ok: true }),
        }) as Response
    )
  );
  return renderHook(() => useRespondToSession(), { wrapper: wrapper() }).result;
}

describe("useRespondToSession: a stop that finds the session gone is not an error", () => {
  afterEach(() => vi.unstubAllGlobals());

  // 409 is what the route answers when the backend already exited ("Session not
  // running") and what a double-tap's second request gets.
  it.each([404, 409, 410])("HTTP %i resolves as stale", async (status) => {
    const result = answer(status);
    await expect(
      result.current.mutateAsync({ sessionId: "s1", action: "stop" })
    ).resolves.toEqual({ stale: true });
  });

  it("a real server error still rejects with its message", async () => {
    const result = answer(500);
    await expect(
      result.current.mutateAsync({ sessionId: "s1", action: "stop" })
    ).rejects.toThrow("request failed (500)");
  });

  it("success returns the body", async () => {
    const result = answer(200);
    await expect(
      result.current.mutateAsync({ sessionId: "s1", action: "stop" })
    ).resolves.toEqual({ ok: true });
  });
});
