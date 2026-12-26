import { describe, it, expect } from "vitest";
import {
  removeSessionFromCache,
  patchSessionInCache,
  type SessionsCache,
} from "@/data/sessions/optimistic";
import type { Session } from "@/lib/db";

function mkSession(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    name: id,
    tmux_name: `claude-${id}`,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    status: "idle",
    working_directory: "/w",
    parent_session_id: null,
    claude_session_id: null,
    model: "opus",
    approval_mode: "prompt",
    project_id: null,
    agent_type: "claude",
    auto_approve: false,
    worktree_id: null,
    worktree_path: null,
    branch_name: null,
    settings_file: null,
    launch_options_json: null,
    task_occurrence_id: null,
    current_directory: null,
    ...over,
  };
}

const cache = (sessions: Session[]): SessionsCache => ({
  sessions,
  homeDir: "/home/tester",
  isWindows: false,
});

describe("removeSessionFromCache", () => {
  it("drops only the matching session and keeps the rest", () => {
    const data = cache([mkSession("a"), mkSession("b"), mkSession("c")]);
    const next = removeSessionFromCache(data, "b");
    expect(next?.sessions.map((s) => s.id)).toEqual(["a", "c"]);
  });

  it("is a no-op when the id is absent", () => {
    const data = cache([mkSession("a")]);
    expect(removeSessionFromCache(data, "zzz")?.sessions).toHaveLength(1);
  });

  it("passes undefined through (query still loading)", () => {
    expect(removeSessionFromCache(undefined, "a")).toBeUndefined();
  });

  it("does not mutate the input array", () => {
    const data = cache([mkSession("a"), mkSession("b")]);
    removeSessionFromCache(data, "a");
    expect(data.sessions).toHaveLength(2);
  });

  it("preserves the cache home metadata reference fields unchanged", () => {
    const data = cache([mkSession("a")]);
    const next = removeSessionFromCache(data, "a");
    expect(next?.homeDir).toBe(data.homeDir);
    expect(next?.isWindows).toBe(data.isWindows);
  });
});

describe("patchSessionInCache", () => {
  it("patches only the target session's fields", () => {
    const data = cache([
      mkSession("a", { working_directory: "/w" }),
      mkSession("b", { working_directory: "/w" }),
    ]);
    const next = patchSessionInCache(data, "b", {
      working_directory: "/w/api",
    });
    expect(next?.sessions.find((s) => s.id === "a")?.working_directory).toBe(
      "/w"
    );
    expect(next?.sessions.find((s) => s.id === "b")?.working_directory).toBe(
      "/w/api"
    );
  });

  it("applies a project_id move", () => {
    const data = cache([mkSession("a", { project_id: null })]);
    const next = patchSessionInCache(data, "a", { project_id: "proj-1" });
    expect(next?.sessions[0].project_id).toBe("proj-1");
  });

  it("passes undefined through", () => {
    expect(patchSessionInCache(undefined, "a", { name: "x" })).toBeUndefined();
  });

  it("does not mutate the original session object", () => {
    const orig = mkSession("a", { name: "old" });
    const data = cache([orig]);
    patchSessionInCache(data, "a", { name: "new" });
    expect(orig.name).toBe("old");
  });
});
