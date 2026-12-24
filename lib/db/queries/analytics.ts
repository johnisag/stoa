import type Database from "better-sqlite3";
import { getStmt } from "./_shared";

export const analyticsQueries = {
  // Audit / event ledger (append-only)
  appendSessionEvent: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO session_events (session_key, event_type, payload, created_at)
       VALUES (?, ?, ?, ?)`
    ),

  getSessionEvents: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM session_events WHERE session_key = ? ORDER BY id ASC`
    ),

  // Window-bounded event read for analytics — projects only the columns the
  // engine reads (NOT payload, which can hold large input/paste bodies) and
  // orders by created_at so the idx_session_events_created range scan is used
  // directly. Keeps a busy 90-day window from materializing MBs of payload text.
  getSessionEventsSince: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT session_key, event_type, created_at FROM session_events
       WHERE created_at >= ? ORDER BY created_at ASC, id ASC`
    ),

  getSessionEventsByType: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM session_events WHERE session_key = ? AND event_type = ? ORDER BY id ASC`
    ),

  countSessionEvents: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT COUNT(*) AS n FROM session_events WHERE session_key = ?`
    ),

  // Persisted token/cost samples (#15). Upsert is idempotent per (session_key,
  // day): re-sampling the same session the same UTC day overwrites that day's row
  // with the latest cumulative numbers (never appends a duplicate).
  upsertCostSample: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO session_costs
         (session_key, day, session_id, agent_type, model,
          input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
          cost_usd, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(session_key, day) DO UPDATE SET
         session_id = excluded.session_id,
         agent_type = excluded.agent_type,
         model = excluded.model,
         input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens,
         cache_read_tokens = excluded.cache_read_tokens,
         cache_write_tokens = excluded.cache_write_tokens,
         cost_usd = excluded.cost_usd,
         updated_at = datetime('now')`
    ),

  // Cost samples on/after a UTC day (the idx_session_costs_day range scan), for
  // the spend-history endpoint. Ordered by day so the caller folds in order.
  getCostSamplesSince: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM session_costs WHERE day >= ? ORDER BY day ASC, session_key ASC`
    ),

  // Bounded retention: drop samples older than the cutoff day so the table can't
  // grow without limit on a long-lived install (the read side is windowed anyway).
  deleteCostSamplesBefore: (db: Database.Database) =>
    getStmt(db, `DELETE FROM session_costs WHERE day < ?`),
};
