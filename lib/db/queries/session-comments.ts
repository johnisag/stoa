import type Database from "better-sqlite3";
import { getStmt } from "./_shared";

export const sessionCommentsQueries = {
  /** Delete ALL comments for a session (used on session deletion cleanup). */
  deleteSessionCommentsForSession: (db: Database.Database) =>
    getStmt(db, `DELETE FROM session_comments WHERE session_id = ?`),
};
