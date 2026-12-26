// @vitest-environment jsdom
/**
 * Clean-slate projects are folders (`{ id, name, directory }`) with no
 * `agent_type` of their own. New Session opens on its default agent (or the
 * user's saved default from localStorage), and a retired agent id persisted in
 * localStorage must fall back to Claude instead of crashing provider lookups.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, renderHook } from "@testing-library/react";
import type { Project } from "@/lib/projects";
import { AGENT_TYPE_KEY } from "@/components/NewSessionDialog/NewSessionDialog.types";

vi.mock("@/data/sessions", () => ({
  useCreateSession: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
    error: null,
  }),
}));

import { useNewSessionForm } from "@/components/NewSessionDialog/hooks/useNewSessionForm";

const project = (id: string): Project => ({
  id,
  name: id,
  directory: "/work/" + id,
  created_at: "",
  updated_at: "",
});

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
  localStorage.clear();
  vi.unstubAllGlobals();
});

describe("New Session form with clean folder projects", () => {
  it("opens a requested project in its folder on the default Claude agent", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [project("p1")],
        selectedProjectId: "p1",
      })
    );
    expect(result.current.agentType).toBe("claude");
    expect(result.current.projectId).toBe("p1");
    expect(result.current.workingDirectory).toBe("/work/p1");
  });

  it("opens on Automatic with the first project folder pre-filled on Claude", () => {
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [project("p1")],
      })
    );
    expect(result.current.agentType).toBe("claude");
    expect(result.current.projectId).toBeNull();
    expect(result.current.workingDirectory).toBe("/work/p1");
  });

  it("keeps the user's chosen agent when switching projects", () => {
    const projects = [project("p1"), project("p2")];
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects,
      })
    );
    act(() => result.current.handleAgentTypeChange("codex"));
    expect(result.current.agentType).toBe("codex");

    act(() => result.current.handleProjectChange("p2"));
    expect(result.current.projectId).toBe("p2");
    expect(result.current.workingDirectory).toBe("/work/p2");
    expect(result.current.agentType).toBe("codex");

    act(() => result.current.handleProjectChange("p1"));
    expect(result.current.projectId).toBe("p1");
    expect(result.current.workingDirectory).toBe("/work/p1");
    expect(result.current.agentType).toBe("codex");
  });

  it("falls back to Claude when a retired agent id is saved in localStorage", () => {
    localStorage.setItem(AGENT_TYPE_KEY, "cline");
    const { result } = renderHook(() =>
      useNewSessionForm({
        ...base,
        open: true,
        projects: [project("p1")],
        selectedProjectId: "p1",
      })
    );
    expect(result.current.agentType).toBe("claude");
    expect(result.current.projectId).toBe("p1");
    expect(result.current.workingDirectory).toBe("/work/p1");
  });
});
