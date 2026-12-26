/**
 * buildSpawnForSession (lib/client/backend.ts) — the pty (re)attach spawn params.
 * Re-attach omits initial prompt by default and resumes native forks via the
 * single session-launch chokepoint.
 */
import { describe, it, expect } from "vitest";
import { buildSpawnForSession } from "@/lib/client/backend";
import type { Session } from "@/lib/db";

// Minimal Session for the spawn builder — only the fields buildSpawnForSession
// reads matter; the rest are filled to satisfy the type.
function session(over: Partial<Session> = {}): Session {
  return {
    id: "s1",
    name: "Conductor",
    tmux_name: "codex-s1",
    created_at: "",
    updated_at: "",
    status: "idle",
    working_directory: "/repo",
    parent_session_id: null,
    claude_session_id: null,
    model: "",
    system_prompt: null,
    group_path: "",
    project_id: null,
    agent_type: "codex",
    auto_approve: false,
    worktree_path: null,
    branch_name: null,
    base_branch: null,
    dev_server_port: null,
    pr_url: null,
    pr_number: null,
    pr_status: null,
    conductor_session_id: null,
    worker_task: null,
    worker_status: null,
    ...over,
  } as Session;
}

describe("buildSpawnForSession", () => {
  it("a shell session yields an empty spawn", () => {
    const spawn = buildSpawnForSession(session({ agent_type: "shell" }));
    expect(spawn).toEqual({ binary: "", args: [], cwd: "/repo" });
  }); // #8: a native fork that re-attaches BEFORE its first turn (no own
  // claude_session_id yet) must resume its parent (--resume <parent>
  // --fork-session) instead of respawning blank.
  it("resumes the parent for a not-yet-started native fork when given allSessions", () => {
    const parent = session({ id: "p", claude_session_id: "parent-cid" });
    const fork = session({
      id: "f",
      agent_type: "claude",
      parent_session_id: "p",
      claude_session_id: null,
    });
    const { args } = buildSpawnForSession(fork, {
      allSessions: [parent, fork],
    });
    const i = args.indexOf("--resume");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(args.slice(i, i + 2)).toEqual(["--resume", "parent-cid"]);
    expect(args).toContain("--fork-session");
  });

  it("does NOT resume the parent for a non-native (codex) fork", () => {
    const parent = session({ id: "p", claude_session_id: "parent-cid" });
    const fork = session({
      id: "f",
      agent_type: "codex",
      parent_session_id: "p",
      claude_session_id: null,
    });
    const { args } = buildSpawnForSession(fork, {
      allSessions: [parent, fork],
    });
    expect(args).not.toContain("--fork-session");
    expect(args).not.toContain("parent-cid");
  });

  it("an explicit parentSessionId overrides the allSessions self-resolution", () => {
    const fork = session({
      id: "f",
      agent_type: "claude",
      parent_session_id: "p",
      claude_session_id: null,
    });
    const { args } = buildSpawnForSession(fork, {
      parentSessionId: null,
      allSessions: [
        session({ id: "p", claude_session_id: "parent-cid" }),
        fork,
      ],
    });
    expect(args).not.toContain("--fork-session");
  });
});
