// @vitest-environment jsdom
/**
 * A project saved with an agent Stoa no longer has (Cline, removed in #440)
 * must open the New Session form on Claude instead of crashing it: the dialog
 * looks the agent up with getProviderDefinition, which throws on an unknown id.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { ProjectWithDevServers } from "@/lib/projects";

vi.mock("@/data/sessions", () => ({
  useCreateSession: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
    error: null,
  }),
}));

import { useNewSessionForm } from "@/components/NewSessionDialog/hooks/useNewSessionForm";

const project = (id: string, agentType: string) =>
  ({
    id,
    name: id,
    working_directory: "/work/" + id,
    agent_type: agentType,
    default_model: "",
    is_uncategorized: false,
    devServers: [],
  }) as unknown as ProjectWithDevServers;

const base = { onCreated: () => {}, onClose: () => {} };

beforeEach(() => {
  localStorage.clear();
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(JSON.stringify({ isGitRepo: false }), { status: 200 })
    )
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("New Session form with a project whose agent was removed", () => {
  it("opens on Claude when that project is selected", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [project("p1", "cline")],
        selectedProjectId: "p1",
      })
    );
    expect(result.current.agentType).toBe("claude");
  });

  it("opens on Claude when it is the first project", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [project("p1", "cline")],
      })
    );
    expect(result.current.agentType).toBe("claude");
  });

  it("switches to Claude when the user picks it, and keeps a real agent", () => {
    const projects = [project("p1", "codex"), project("p2", "cline")];
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects,
        selectedProjectId: "p1",
      })
    );
    expect(result.current.agentType).toBe("codex");
    act(() => result.current.handleProjectChange("p2"));
    expect(result.current.agentType).toBe("claude");
  });
});
