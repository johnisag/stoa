import { describe, it, expect } from "vitest";
import { getSwitchableSessionOrder } from "@/lib/session-navigation";
import type { Session } from "@/lib/db";

function mk(id: string, over: Partial<Session> = {}): Session {
  return {
    id,
    name: id,
    tmux_name: `claude-${id}`,
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    status: "idle",
    working_directory: "/w",
    current_directory: null,
    project_id: null,
    worktree_id: null,
    worktree_path: null,
    branch_name: null,
    agent_type: "claude",
    model: "opus",
    auto_approve: false,
    approval_mode: "prompt",
    settings_file: null,
    launch_options_json: null,
    parent_session_id: null,
    claude_session_id: null,
    task_occurrence_id: null,
    ...over,
  };
}

describe("getSwitchableSessionOrder", () => {
  it("keeps fork children and unfiled sessions switchable (no internal roles)", () => {
    const sessions = [mk("a"), mk("w1", { parent_session_id: "a" }), mk("b")];
    expect(getSwitchableSessionOrder(sessions, [])).toEqual(["a", "w1", "b"]);
  });

  it("orders by project, then session list order (projects view)", () => {
    const sessions = [
      mk("a", { project_id: "p2" }),
      mk("b", { project_id: "p1" }),
      mk("c", { project_id: "p1" }),
    ];
    const projects = [{ id: "p1" }, { id: "p2" }];
    // p1 first (b, c in list order), then p2 (a)
    expect(getSwitchableSessionOrder(sessions, projects)).toEqual([
      "b",
      "c",
      "a",
    ]);
  });

  it("appends unfiled sessions after the project rows", () => {
    const sessions = [
      mk("a", { project_id: null }),
      mk("b", { project_id: "p1" }),
    ];
    const projects = [{ id: "p1" }];
    expect(getSwitchableSessionOrder(sessions, projects)).toEqual(["b", "a"]);
  });

  it("keeps list order when there are no projects", () => {
    const sessions = [mk("a"), mk("b"), mk("c")];
    expect(getSwitchableSessionOrder(sessions, [])).toEqual(["a", "b", "c"]);
  });

  it("appends sessions whose project_id matches no project (orphans stay reachable)", () => {
    const sessions = [
      mk("a", { project_id: "p1" }),
      mk("orphan", { project_id: "ghost" }),
    ];
    const projects = [{ id: "p1" }];
    expect(getSwitchableSessionOrder(sessions, projects)).toEqual([
      "a",
      "orphan",
    ]);
  });

  it("handles empty and unfiled inputs without duplicates", () => {
    expect(getSwitchableSessionOrder([], [])).toEqual([]);
    const onlyUnfiled = [mk("w", { project_id: null })];
    expect(getSwitchableSessionOrder(onlyUnfiled, [{ id: "p1" }])).toEqual([
      "w",
    ]);
  });
});
