// @vitest-environment jsdom
import { createElement, type ReactNode } from "react";
import { renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  useCreateSession,
  useMoveSessionToProject,
  useRespondToSession,
} from "@/data/sessions/queries";
import { sessionKeys } from "@/data/sessions/keys";
import { projectKeys } from "@/data/projects/keys";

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

describe("session mutations refresh auto-registered projects", () => {
  afterEach(() => vi.unstubAllGlobals());

  function setup<T>(hook: () => T) {
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    client.setQueryData(sessionKeys.list(), { sessions: [], groups: [] });
    client.setQueryData(projectKeys.list(), []);
    const Wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(hook, { wrapper: Wrapper });
    return {
      result,
      invalidated: (key: readonly unknown[]) =>
        client.getQueryState(key)?.isInvalidated === true,
    };
  }

  it("useCreateSession invalidates both session and project lists", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          ({
            ok: true,
            json: async () => ({ session: { id: "s1" } }),
          }) as Response
      )
    );
    const { result, invalidated } = setup(() => useCreateSession());

    await result.current.mutateAsync({
      workingDirectory: "/work/brand-new-folder",
      projectId: null,
      model: "",
      agentType: "claude",
      useWorktree: false,
      featureName: null,
      baseBranch: null,
      autoApprove: false,
      useTmux: false,
    });

    expect(invalidated(sessionKeys.list())).toBe(true);
    expect(invalidated(projectKeys.list())).toBe(true);
  });

  it("useMoveSessionToProject with a directory change invalidates both lists", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () => ({ ok: true, json: async () => ({ ok: true }) }) as Response
      )
    );
    const { result, invalidated } = setup(() => useMoveSessionToProject());

    await result.current.mutateAsync({
      sessionId: "s1",
      projectId: null,
      workingDirectory: "/work/another-new-folder",
    });

    expect(invalidated(sessionKeys.list())).toBe(true);
    expect(invalidated(projectKeys.list())).toBe(true);
  });
});
