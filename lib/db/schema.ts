import type Database from "better-sqlite3";
import { createSessionDeletionTombstoneSchema } from "./session-deletion-claim-schema";

export const SCHEMA_USER_VERSION = 1;

const EXPECTED_TABLES = [
  "projects",
  "worktrees",
  "sessions",
  "tasks",
  "task_occurrences",
  "auth_tokens",
  "session_deletion_tombstones",
] as const;

/**
 * Clean-slate retained-only SQLite DDL (user_version = 1).
 * No migration chain, ALTER repair, importers, or IF NOT EXISTS replay on old
 * files. Executed once inside a single immediate transaction on an empty DB.
 */
const CLEAN_SCHEMA_DDL = `
  CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    directory TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE worktrees (
    id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    repository_path TEXT NOT NULL,
    path TEXT NOT NULL UNIQUE,
    branch_name TEXT,
    base_branch TEXT,
    owned INTEGER NOT NULL DEFAULT 0 CHECK (owned IN (0, 1)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX idx_worktrees_project ON worktrees(project_id);

  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    tmux_name TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    status TEXT NOT NULL DEFAULT 'idle',
    working_directory TEXT NOT NULL DEFAULT '~',
    current_directory TEXT,
    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
    worktree_id TEXT REFERENCES worktrees(id) ON DELETE SET NULL,
    worktree_path TEXT,
    branch_name TEXT,
    agent_type TEXT NOT NULL DEFAULT 'claude',
    model TEXT,
    auto_approve INTEGER NOT NULL DEFAULT 0,
    approval_mode TEXT NOT NULL DEFAULT 'prompt',
    settings_file TEXT,
    launch_options_json TEXT,
    parent_session_id TEXT REFERENCES sessions(id) ON DELETE SET NULL,
    claude_session_id TEXT,
    task_occurrence_id TEXT
  );
  CREATE UNIQUE INDEX idx_sessions_tmux_name
    ON sessions(tmux_name) WHERE tmux_name IS NOT NULL AND tmux_name <> '';
  CREATE INDEX idx_sessions_project ON sessions(project_id);
  CREATE INDEX idx_sessions_worktree ON sessions(worktree_id);
  CREATE INDEX idx_sessions_task_occurrence ON sessions(task_occurrence_id);

  -- Occurrence-created sessions always run with auto_approve=0, prompt mode.
  CREATE TRIGGER trg_sessions_task_approval_insert
  BEFORE INSERT ON sessions
  WHEN NEW.task_occurrence_id IS NOT NULL
    AND (NEW.auto_approve <> 0 OR NEW.approval_mode <> 'prompt')
  BEGIN
    SELECT RAISE(ABORT, 'task-created sessions require auto_approve=0 and approval_mode=prompt');
  END;

  CREATE TRIGGER trg_sessions_task_approval_update
  BEFORE UPDATE OF auto_approve, approval_mode, task_occurrence_id ON sessions
  WHEN NEW.task_occurrence_id IS NOT NULL
    AND (NEW.auto_approve <> 0 OR NEW.approval_mode <> 'prompt')
  BEGIN
    SELECT RAISE(ABORT, 'task-created sessions require auto_approve=0 and approval_mode=prompt');
  END;

  -- Exactly queue_prompt / create_session targets and once/interval/daily/weekly
  -- rule kinds (rule JSON 'kind'). No workflow/assistant/send_prompt columns.
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    version INTEGER NOT NULL DEFAULT 1,
    target_kind TEXT NOT NULL CHECK (target_kind IN ('queue_prompt', 'create_session')),
    target_json TEXT NOT NULL,
    action_hash TEXT NOT NULL,
    schedule_json TEXT NOT NULL
      CHECK (json_extract(schedule_json, '$.kind') IN ('once', 'interval', 'daily', 'weekly')),
    timezone TEXT,
    missed_policy TEXT NOT NULL DEFAULT 'skip',
    next_run_at TEXT,
    last_run_at TEXT,
    last_occurrence_id TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX idx_tasks_due ON tasks(enabled, next_run_at);

  -- Immutable occurrence history; at most one active ('dispatching') per task.
  CREATE TABLE task_occurrences (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
    version INTEGER NOT NULL DEFAULT 1,
    scheduled_for TEXT NOT NULL,
    idempotency_key TEXT NOT NULL,
    status TEXT NOT NULL,
    session_id TEXT,
    failure_code TEXT,
    error_summary TEXT,
    actor TEXT NOT NULL DEFAULT 'scheduler',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    started_at TEXT,
    ended_at TEXT
  );
  CREATE UNIQUE INDEX idx_task_occurrences_idempotency
    ON task_occurrences(task_id, idempotency_key);
  CREATE INDEX idx_task_occurrences_history
    ON task_occurrences(task_id, scheduled_for DESC, created_at DESC);
  CREATE UNIQUE INDEX idx_task_occurrences_one_active
    ON task_occurrences(task_id) WHERE status = 'dispatching';

  -- Admin-only device tokens; only SHA-256 hash is stored, never plaintext.
  CREATE TABLE auth_tokens (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_used_at TEXT,
    revoked_at TEXT
  );
`;

function refuse(detail: string): Error {
  return new Error(
    `Refusing to open SQLite database at non-clean schema: ${detail}. ` +
      `Point DB_PATH or STOA_HOME at a fresh stoa-clean.db (Stoa never migrates ` +
      `or opens historical stoa.db files).`
  );
}

/**
 * Bootstrap the clean schema on a completely empty DB (user_version=0, no user
 * tables) and stamp user_version=1, or verify the expected retained tables on a
 * user_version=1 DB. Everything else fails clearly without altering the file.
 * Connection pragmas (foreign_keys/WAL/busy_timeout) are enabled on every clean
 * connection; refused legacy files are never switched to WAL.
 */
export function createSchema(db: Database.Database): void {
  // Outside any transaction so SQLite applies it immediately.
  db.pragma("foreign_keys = ON");
  db.pragma("busy_timeout = 10000");

  const version = Number(db.pragma("user_version", { simple: true }) ?? 0);
  const tableNames = (
    db
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`
      )
      .all() as Array<{ name: string }>
  ).map((row) => row.name);

  if (version === 0) {
    if (tableNames.length > 0) {
      throw refuse(
        `user_version=0 but ${tableNames.length} user table(s) already exist (${tableNames
          .slice(0, 5)
          .join(", ")})`
      );
    }
    db.transaction(() => {
      db.exec(CLEAN_SCHEMA_DDL);
      createSessionDeletionTombstoneSchema(db);
      db.pragma(`user_version = ${SCHEMA_USER_VERSION}`);
    }).immediate();
  } else if (version === SCHEMA_USER_VERSION) {
    const actual = new Set(tableNames);
    const missing = EXPECTED_TABLES.filter((name) => !actual.has(name));
    const extra = tableNames.filter(
      (name) => !(EXPECTED_TABLES as readonly string[]).includes(name)
    );
    if (missing.length > 0 || extra.length > 0) {
      throw refuse(
        `user_version=1 table mismatch (missing: [${missing.join(
          ", "
        )}], unexpected: [${extra.join(", ")}])`
      );
    }
  } else {
    throw refuse(`unsupported user_version=${version}`);
  }

  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = NORMAL");
  db.pragma("foreign_keys = ON");
}
