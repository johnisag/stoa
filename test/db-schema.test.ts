/**
 * Fresh DB retained-schema integrity — locks the tables, columns, indexes, and
 * triggers created by createSchema on a clean database (user_version = 1).
 */
import { describe, it, expect, beforeAll } from "vitest";
import Database from "better-sqlite3";
import { createSchema, SCHEMA_USER_VERSION } from "@/lib/db/schema";

const RETAINED_TABLES = [
  "projects",
  "worktrees",
  "sessions",
  "tasks",
  "task_occurrences",
  "auth_tokens",
  "session_deletion_tombstones",
] as const;

let db: InstanceType<typeof Database>;

beforeAll(() => {
  db = new Database(":memory:");
  createSchema(db);
});

function hasIndex(name: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?")
      .get(name)
  );
}

function hasTable(name: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
      .get(name)
  );
}

function hasTrigger(name: string): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?")
      .get(name)
  );
}

function columnsOf(table: string): string[] {
  return db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((c) => (c as { name: string }).name);
}

describe("retained tables only", () => {
  it("stamps user_version=1 and creates exactly the seven retained tables", () => {
    expect(Number(db.pragma("user_version", { simple: true }))).toBe(
      SCHEMA_USER_VERSION
    );
    const tables = (
      db
        .prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`
        )
        .all() as Array<{ name: string }>
    ).map((row) => row.name);
    expect(tables).toEqual([...RETAINED_TABLES].sort());
    expect(() => createSchema(db)).not.toThrow();
  });

  it("omits excluded orchestration, dev-server, checkpoint, and claim tables", () => {
    for (const table of [
      "dev_servers",
      "checkpoints",
      "session_deletion_claims",
      "session_deletion_claim_members",
      "fleet_runs",
      "fleet_tasks",
      "fleet_workers",
      "fleet_events",
      "fleet_artifacts",
    ]) {
      expect(hasTable(table)).toBe(false);
    }
  });

  it("refuses non-clean or unsupported databases without altering them", () => {
    const legacy = new Database(":memory:");
    legacy.exec("CREATE TABLE dev_servers (id TEXT PRIMARY KEY)");
    expect(() => createSchema(legacy)).toThrow(/non-clean schema/i);

    const future = new Database(":memory:");
    createSchema(future);
    future.pragma("user_version = 2");
    expect(() => createSchema(future)).toThrow(/user_version=2/);

    const extraTable = new Database(":memory:");
    createSchema(extraTable);
    extraTable.exec("CREATE TABLE checkpoints (id TEXT PRIMARY KEY)");
    expect(() => createSchema(extraTable)).toThrow(
      /unexpected: \[checkpoints\]/
    );
    expect(
      extraTable
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='checkpoints'"
        )
        .get()
    ).toBeTruthy();

    legacy.close();
    future.close();
    extraTable.close();
  });
});

describe("sessions and worktrees retained shape", () => {
  it("has retained sessions columns and none of the excluded orchestration columns", () => {
    const cols = columnsOf("sessions");
    for (const col of [
      "id",
      "name",
      "tmux_name",
      "status",
      "working_directory",
      "current_directory",
      "project_id",
      "worktree_id",
      "worktree_path",
      "branch_name",
      "agent_type",
      "model",
      "auto_approve",
      "approval_mode",
      "settings_file",
      "launch_options_json",
      "parent_session_id",
      "claude_session_id",
      "task_occurrence_id",
    ]) {
      expect(cols).toContain(col);
    }
    for (const col of [
      "conductor_session_id",
      "fleet_ownership_key",
      "fork_cost_baseline",
      "session_role",
      "dev_server_port",
      "base_branch",
    ]) {
      expect(cols).not.toContain(col);
    }
  });

  it("has retained sessions/worktrees indexes and omits excluded indexes", () => {
    for (const index of [
      "idx_sessions_tmux_name",
      "idx_sessions_project",
      "idx_sessions_worktree",
      "idx_sessions_task_occurrence",
      "idx_worktrees_project",
    ]) {
      expect(hasIndex(index)).toBe(true);
    }
    for (const index of [
      "idx_sessions_group",
      "idx_sessions_conductor",
      "idx_sessions_fleet_ownership",
      "idx_dev_servers_project",
      "idx_checkpoints_session",
    ]) {
      expect(hasIndex(index)).toBe(false);
    }
  });

  it("links sessions to worktrees with worktree_id and owned flag", () => {
    db.prepare(
      "INSERT INTO worktrees (id, path, repository_path, owned, created_at, updated_at) VALUES ('wt1', '/tmp/wt1', '/tmp/repo', 1, '2026-01-01', '2026-01-01')"
    ).run();
    db.prepare(
      "INSERT INTO sessions (id, name, tmux_name, worktree_id, worktree_path) VALUES ('s-wt', 'WT session', 'claude-s-wt', 'wt1', '/tmp/wt1')"
    ).run();
    expect(
      db.prepare("SELECT worktree_id FROM sessions WHERE id = 's-wt'").get()
    ).toEqual({ worktree_id: "wt1" });
    // ON DELETE SET NULL keeps the session row when the worktree record is removed.
    db.prepare("DELETE FROM worktrees WHERE id = 'wt1'").run();
    expect(
      db.prepare("SELECT worktree_id FROM sessions WHERE id = 's-wt'").get()
    ).toEqual({ worktree_id: null });
  });
});

describe("session deletion tombstones and task guards", () => {
  it("has session_deletion_tombstones columns, index, and guard triggers", () => {
    expect(columnsOf("session_deletion_tombstones").sort()).toEqual([
      "backend_key",
      "created_at",
      "session_id",
    ]);
    expect(hasIndex("idx_session_deletion_tombstones_backend")).toBe(true);
    expect(hasTrigger("trg_sessions_deletion_tombstone_insert_guard")).toBe(
      true
    );
    expect(hasTrigger("trg_sessions_deletion_tombstone_update_guard")).toBe(
      true
    );
  });

  it("blocks re-inserting or renaming a session into a tombstoned identity", () => {
    db.prepare(
      "INSERT INTO sessions (id, name, tmux_name) VALUES ('tombstone-victim', 'Victim', 'claude-tombstone-victim')"
    ).run();
    db.prepare(
      "INSERT INTO session_deletion_tombstones (session_id, backend_key) VALUES ('tombstone-victim', 'claude-tombstone-victim')"
    ).run();

    expect(() =>
      db
        .prepare(
          "INSERT INTO sessions (id, name, tmux_name) VALUES ('tombstone-victim', 'Respawn', 'claude-other-id')"
        )
        .run()
    ).toThrow(/session deletion is in progress/i);
    expect(() =>
      db
        .prepare(
          "INSERT INTO sessions (id, name, tmux_name) VALUES ('tombstone-other', 'Respawn', 'claude-tombstone-victim')"
        )
        .run()
    ).toThrow(/session deletion is in progress/i);
    db.prepare(
      "INSERT INTO sessions (id, name, tmux_name) VALUES ('tombstone-other', 'Other', 'claude-fresh-other')"
    ).run();
    expect(() =>
      db
        .prepare(
          "UPDATE sessions SET tmux_name = 'claude-tombstone-victim' WHERE id = 'tombstone-other'"
        )
        .run()
    ).toThrow(/session deletion is in progress/i);

    db.prepare("DELETE FROM session_deletion_tombstones").run();
    db.prepare(
      "DELETE FROM sessions WHERE id IN ('tombstone-victim', 'tombstone-other')"
    ).run();
  });

  it("has tasks/task_occurrences tables and enforces safe task-session approval", () => {
    for (const col of [
      "id",
      "target_kind",
      "target_json",
      "schedule_json",
      "action_hash",
    ]) {
      expect(columnsOf("tasks")).toContain(col);
    }
    for (const col of [
      "id",
      "task_id",
      "idempotency_key",
      "status",
      "session_id",
    ]) {
      expect(columnsOf("task_occurrences")).toContain(col);
    }
    expect(hasIndex("idx_tasks_due")).toBe(true);
    expect(hasIndex("idx_task_occurrences_idempotency")).toBe(true);
    expect(hasIndex("idx_task_occurrences_one_active")).toBe(true);

    expect(() =>
      db
        .prepare(
          "INSERT INTO sessions (id, name, task_occurrence_id, auto_approve, approval_mode) VALUES ('task-unsafe', 'Unsafe', 'occ-1', 1, 'full-bypass')"
        )
        .run()
    ).toThrow(/task-created sessions require auto_approve=0/i);
    expect(() =>
      db
        .prepare(
          "INSERT INTO sessions (id, name, task_occurrence_id) VALUES ('task-safe', 'Safe', 'occ-1')"
        )
        .run()
    ).not.toThrow();
    db.prepare("DELETE FROM sessions WHERE id = 'task-safe'").run();
  });

  it("stores only token hashes in auth_tokens", () => {
    const cols = columnsOf("auth_tokens");
    for (const col of [
      "id",
      "name",
      "token_hash",
      "created_at",
      "revoked_at",
    ]) {
      expect(cols).toContain(col);
    }
    expect(cols).not.toContain("token");
  });
});
