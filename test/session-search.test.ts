import { describe, it, expect } from "vitest";
import {
  fuzzyScore,
  scoreSession,
  searchSessions,
  scoreProject,
  searchProjects,
  searchTasks,
} from "@/lib/session-search";
import type { Session } from "@/lib/db";

function mkSession(over: Partial<Session> = {}): Session {
  return {
    id: "s1",
    name: "Session One",
    tmux_name: "claude-s1",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    status: "idle",
    working_directory: "/work/proj",
    current_directory: null,
    project_id: null,
    worktree_id: null,
    worktree_path: null,
    branch_name: null,
    parent_session_id: null,
    claude_session_id: null,
    model: "opus",
    agent_type: "claude",
    auto_approve: false,
    approval_mode: "prompt",
    settings_file: null,
    launch_options_json: null,
    task_occurrence_id: null,
    ...over,
  };
}

describe("fuzzyScore", () => {
  it("returns 0 for an empty query and null for empty text", () => {
    expect(fuzzyScore("", "anything")).toBe(0);
    expect(fuzzyScore("abc", "")).toBeNull();
  });

  it("returns null when the query is not an in-order subsequence", () => {
    expect(fuzzyScore("xyz", "abc")).toBeNull();
    expect(fuzzyScore("cba", "abc")).toBeNull(); // order matters
    expect(fuzzyScore("abcd", "abc")).toBeNull(); // longer than text
  });

  it("matches a subsequence case-insensitively", () => {
    expect(fuzzyScore("AB", "axxxb")).toBeGreaterThan(0);
    expect(fuzzyScore("foo", "FooBar")).toBeGreaterThan(0);
  });

  it("ranks exact >= prefix > scattered", () => {
    const exact = fuzzyScore("abc", "abc")!;
    const prefix = fuzzyScore("abc", "abcdef")!;
    const scattered = fuzzyScore("abc", "axbxc")!;
    expect(exact).toBeGreaterThanOrEqual(prefix);
    expect(prefix).toBeGreaterThan(scattered);
  });

  it("rewards a word-boundary match over a mid-word one", () => {
    expect(fuzzyScore("fb", "foo-bar")!).toBeGreaterThan(
      fuzzyScore("fb", "foobar")!
    );
  });
});

describe("scoreSession", () => {
  it("returns 0 for an empty/whitespace query", () => {
    expect(scoreSession("", mkSession())).toBe(0);
    expect(scoreSession("   ", mkSession())).toBe(0);
  });

  it("matches across name, path, agent, and branch", () => {
    expect(scoreSession("one", mkSession())).not.toBeNull(); // name
    expect(scoreSession("proj", mkSession())).not.toBeNull(); // path/basename
    expect(scoreSession("claude", mkSession())).not.toBeNull(); // agent
    expect(
      scoreSession("feat", mkSession({ branch_name: "feature/x" }))
    ).not.toBeNull(); // branch
  });

  it("trims the query so a stray leading/trailing space doesn't drop matches", () => {
    expect(scoreSession("one ", mkSession())).not.toBeNull();
    expect(scoreSession("  proj  ", mkSession())).not.toBeNull();
  });

  it("does NOT search tmux_name, model, or settings fields outside name/dir/agent/branch", () => {
    const s = mkSession({
      id: "z",
      name: "zebra",
      working_directory: "/code/api",
      agent_type: "codex",
      model: "gpt-hidden",
      tmux_name: "claude-hidden",
      branch_name: null,
    });
    expect(scoreSession("hidden", s)).toBeNull();
    expect(searchSessions([s], "hidden")).toEqual([]);
  });

  it("returns null when nothing matches", () => {
    expect(scoreSession("zzzzz", mkSession())).toBeNull();
  });
});

describe("searchSessions", () => {
  const a = mkSession({ id: "a", name: "alpha api", updated_at: "2026-01-01" });
  const b = mkSession({
    id: "b",
    name: "beta build",
    updated_at: "2026-02-01",
  });
  const c = mkSession({ id: "c", name: "gamma", updated_at: "2026-03-01" });

  it("returns the input order unchanged for an empty query", () => {
    expect(searchSessions([a, b, c], "").map((s) => s.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
    expect(searchSessions([a, b, c], "   ").map((s) => s.id)).toEqual([
      "a",
      "b",
      "c",
    ]);
  });

  it("drops non-matches and ranks the best match first", () => {
    // "alp" is a tight prefix of alpha; gamma never matches.
    const ids = searchSessions([c, b, a], "alp").map((s) => s.id);
    expect(ids).toEqual(["a"]);
  });

  it("breaks score ties by most-recently-updated", () => {
    // "a" appears as a subsequence in all three names; equal-ish matches should
    // fall back to updated_at desc -> c, b, a.
    const x = mkSession({ id: "x", name: "aaa", updated_at: "2026-01-01" });
    const y = mkSession({ id: "y", name: "aaa", updated_at: "2026-05-01" });
    const ids = searchSessions([x, y], "aaa").map((s) => s.id);
    expect(ids).toEqual(["y", "x"]);
  });

  it("does not mutate the input array", () => {
    const input = [c, b, a];
    const snapshot = input.map((s) => s.id);
    searchSessions(input, "a");
    expect(input.map((s) => s.id)).toEqual(snapshot);
  });
});

describe("clean project and task search + limit", () => {
  it("searches projects by clean name and directory fields", () => {
    const p = { id: "p1", name: "Stoa App", directory: "/code/cockpit/stoa" };
    expect(scoreProject("stoa", p)).not.toBeNull();
    expect(scoreProject("cockpit", p)).not.toBeNull();
    expect(searchProjects([p], "stoa")).toEqual([p]);
    expect(searchProjects([p], "zzz")).toEqual([]);
  });

  it("searches tasks by name and respects the limit cap", () => {
    const tasks = [
      { id: "t1", name: "nightly backup" },
      { id: "t2", name: "daily backup" },
    ];
    const all = searchTasks(tasks, "backup");
    expect(all).toHaveLength(2);
    expect(searchTasks(tasks, "backup", 1)).toEqual([all[0]]);
  });

  it("searchSessions honors a finite limit cap without mutating input", () => {
    const input = [
      mkSession({ id: "a", name: "alpha" }),
      mkSession({ id: "b", name: "alpha two" }),
    ];
    expect(searchSessions(input, "alpha", 1).map((s) => s.id)).toEqual(["a"]);
    expect(input.map((s) => s.id)).toEqual(["a", "b"]);
  });
});
