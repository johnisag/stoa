import type Database from "better-sqlite3";

/**
 * Session-only deletion tombstones and identity fence.
 *
 * A tombstone row fences BOTH the durable session id and one backend process key
 * (tmux name / `{provider}-{id}` key). It contains no conductor, role, member,
 * or disposition graph: interactive session deletion is a single-session act.
 * Tombstones are written BEFORE the backend is killed so an in-flight create or
 * rename cannot respawn a deleted identity. Surviving sessions are never
 * attached as children — tombstones never block `DELETE FROM sessions`.
 */
export const SESSION_DELETION_TOMBSTONES_TABLE =
  "session_deletion_tombstones" as const;

export const SESSION_DELETION_TOMBSTONE_TRIGGERS = [
  "trg_sessions_deletion_tombstone_insert_guard",
  "trg_sessions_deletion_tombstone_update_guard",
] as const;

const SESSION_DELETION_TOMBSTONE_DDL = `
  CREATE TABLE session_deletion_tombstones (
    session_id TEXT NOT NULL,
    backend_key TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (session_id, backend_key)
  );

  CREATE INDEX idx_session_deletion_tombstones_backend
    ON session_deletion_tombstones(backend_key);

  CREATE TRIGGER trg_sessions_deletion_tombstone_insert_guard
  BEFORE INSERT ON sessions
  WHEN EXISTS (
    SELECT 1 FROM session_deletion_tombstones
    WHERE session_id = NEW.id
       OR backend_key = CASE
            WHEN NEW.tmux_name IS NOT NULL AND NEW.tmux_name <> ''
              THEN NEW.tmux_name
            ELSE NEW.agent_type || '-' || NEW.id
          END
  )
  BEGIN
    SELECT RAISE(ABORT, 'session deletion is in progress');
  END;

  CREATE TRIGGER trg_sessions_deletion_tombstone_update_guard
  BEFORE UPDATE OF id, tmux_name, agent_type ON sessions
  WHEN (
    OLD.id IS NOT NEW.id
    OR (
      CASE
        WHEN OLD.tmux_name IS NOT NULL AND OLD.tmux_name <> ''
          THEN OLD.tmux_name
        ELSE OLD.agent_type || '-' || OLD.id
      END
      IS NOT
      CASE
        WHEN NEW.tmux_name IS NOT NULL AND NEW.tmux_name <> ''
          THEN NEW.tmux_name
        ELSE NEW.agent_type || '-' || NEW.id
      END
    )
  ) AND EXISTS (
    SELECT 1 FROM session_deletion_tombstones
    WHERE session_id = NEW.id
       OR backend_key = CASE
            WHEN NEW.tmux_name IS NOT NULL AND NEW.tmux_name <> ''
              THEN NEW.tmux_name
            ELSE NEW.agent_type || '-' || NEW.id
          END
  )
  BEGIN
    SELECT RAISE(ABORT, 'session deletion is in progress');
  END;
`;

export const SESSION_DELETION_TOMBSTONE_COLUMNS: Record<
  string,
  readonly string[]
> = {
  [SESSION_DELETION_TOMBSTONES_TABLE]: [
    "session_id",
    "backend_key",
    "created_at",
  ],
};

/**
 * Install the session-only tombstone table and fence triggers on a fresh DB.
 * Plain CREATE statements (no IF NOT EXISTS, no repair branches): only called
 * inside `createSchema`'s one-time bootstrap transaction.
 */
export function createSessionDeletionTombstoneSchema(
  db: Database.Database
): void {
  db.exec(SESSION_DELETION_TOMBSTONE_DDL);
}
