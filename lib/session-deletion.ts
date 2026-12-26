import type Database from "better-sqlite3";
import { backendKeyForSession } from "./providers/registry";
import { SESSION_DELETION_TOMBSTONES_TABLE } from "./db/session-deletion-claim-schema";

/** A session deletion is refused before any process is touched. */
export class SessionDeletionRejectedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SessionDeletionRejectedError";
  }
}

export interface SessionDeletionPlan {
  sessionId: string;
  /** Primary backend key for the backend kill. */
  backendKey: string;
  /** Every process key tombstoned for this session (current + canonical). */
  backendKeys: string[];
}

/** True once a deletion tombstone exists for this durable session id. Survives
 * after the sessions row is deleted so a stale client can never recreate it. */
export function isSessionDeletionFenced(
  db: Database.Database,
  sessionId: string
): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM ${SESSION_DELETION_TOMBSTONES_TABLE}
         WHERE session_id = ? LIMIT 1`
      )
      .get(sessionId)
  );
}

/** Backend-key tombstone check for the PTY/tmux websocket attach path, which
 * addresses a process by its key rather than the durable session id. */
export function isSessionDeletionBackendKeyFenced(
  db: Database.Database,
  backendKey: string
): boolean {
  return Boolean(
    db
      .prepare(
        `SELECT 1 FROM ${SESSION_DELETION_TOMBSTONES_TABLE}
         WHERE backend_key = ? LIMIT 1`
      )
      .get(backendKey)
  );
}

/** Shared process-side boundary check for a durable session id and every
 * backend key an in-flight create or rename could make live. */
export function isSessionDeletionBoundaryFenced(
  db: Database.Database,
  sessionId: string,
  backendKeys: readonly string[]
): boolean {
  return (
    isSessionDeletionFenced(db, sessionId) ||
    backendKeys.some((backendKey) =>
      isSessionDeletionBackendKeyFenced(db, backendKey)
    )
  );
}

function quoteSqlIdentifier(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

/** Refuse deletion before any process stop when an outside table holds a
 * NO ACTION / RESTRICT foreign key into sessions.id. Clean retained tables use
 * soft links or ON DELETE SET NULL and therefore never block session delete. */
function assertNoRestrictingForeignKeyBlockers(
  db: Database.Database,
  sessionId: string
): void {
  const tables = db
    .prepare(
      `SELECT name FROM sqlite_master
       WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`
    )
    .all() as Array<{ name: string }>;
  for (const { name } of tables) {
    if (name === "sessions" || name === SESSION_DELETION_TOMBSTONES_TABLE) {
      continue;
    }
    const foreignKeys = db
      .prepare(`PRAGMA foreign_key_list(${quoteSqlIdentifier(name)})`)
      .all() as Array<{
      table: string;
      from: string;
      to: string | null;
      on_delete: string;
    }>;
    for (const fk of foreignKeys) {
      if (
        fk.table !== "sessions" ||
        (fk.to !== null && fk.to !== "id") ||
        !["NO ACTION", "RESTRICT"].includes(fk.on_delete.toUpperCase())
      ) {
        continue;
      }
      const blocker = db
        .prepare(
          `SELECT 1 FROM ${quoteSqlIdentifier(name)}
           WHERE ${quoteSqlIdentifier(fk.from)} = ? LIMIT 1`
        )
        .get(sessionId);
      if (blocker) {
        throw new SessionDeletionRejectedError(
          "Cannot delete this session while another database record still references it."
        );
      }
    }
  }
}

/** Publish durable tombstones BEFORE stopping any process and in their own
 * IMMEDIATE transaction. SQLite triggers immediately fence re-inserting the
 * session id or either backend key and freeze tmux_name/agent_type changes.
 * Idempotent on retry: a previous attempt that failed to kill the backend left
 * its tombstones committed and is safely resumed. */
export function claimSessionDeletion(
  db: Database.Database,
  sessionId: string
): SessionDeletionPlan {
  const run = () => {
    const row = db
      .prepare("SELECT id, tmux_name, agent_type FROM sessions WHERE id = ?")
      .get(sessionId) as
      | { id: string; tmux_name: string | null; agent_type: string | null }
      | undefined;
    if (!row) {
      throw new SessionDeletionRejectedError("Session not found.");
    }

    assertNoRestrictingForeignKeyBlockers(db, sessionId);

    const primaryKey = backendKeyForSession(row);
    const canonicalKey = backendKeyForSession({
      id: row.id,
      tmux_name: null,
      agent_type: row.agent_type,
    });
    const backendKeys = Array.from(
      new Set([primaryKey, canonicalKey].filter(Boolean))
    );

    const insert = db.prepare(
      `INSERT OR IGNORE INTO ${SESSION_DELETION_TOMBSTONES_TABLE}
         (session_id, backend_key)
       VALUES (?, ?)`
    );
    for (const key of backendKeys) {
      insert.run(sessionId, key);
    }

    return { sessionId, backendKey: primaryKey, backendKeys };
  };

  return db.transaction(run).immediate();
}

/** Delete ONLY the target session row (never a worktree, project, folder, or
 * sibling/child session — child fork links and project links are ON DELETE SET
 * NULL). The tombstone rows are retained permanently as identity fences. */
export function commitSessionDeletion(
  db: Database.Database,
  expected: SessionDeletionPlan
): void {
  const run = () => {
    if (!isSessionDeletionFenced(db, expected.sessionId)) {
      throw new SessionDeletionRejectedError(
        "Session deletion was not claimed; retry the operation."
      );
    }
    db.prepare("DELETE FROM sessions WHERE id = ?").run(expected.sessionId);
  };

  db.transaction(run).immediate();
}
