import type Database from "better-sqlite3";
import { getStmt } from "./_shared";

// Scheduled tasks v2 (migration 90): the v2 definition read/write statements
// and the occurrence ledger. The legacy prompt-schedule statements stay in
// channels.ts; lib/scheduler.ts composes both. Cadence advances here are
// guarded on next_run_at (+ enabled) so a duplicate tick or a concurrent edit
// can never double-advance a row.

export const scheduleQueries = {
  listScheduleRuns: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM schedule_runs
       WHERE schedule_id = ?
       ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`
    ),

  // ── v2 definition writes ──

  createScheduleV2: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO schedules
        (id, name, session_id, prompt, recurrence, next_run_at, enabled,
         version, action_kind, target_json, action_hash, schedule_json,
         timezone, missed_policy, actor)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),

  // Full-definition update; callers compute every value (merge semantics live
  // in the service layer), so one fixed statement covers all edits.
  updateScheduleDefinition: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE schedules
       SET name = ?, session_id = ?, prompt = ?, target_json = ?, action_kind = ?,
           recurrence = ?, schedule_json = ?, timezone = ?, missed_policy = ?,
           next_run_at = ?, action_hash = ?, version = ?, enabled = ?,
           updated_at = datetime('now')
       WHERE id = ?`
    ),

  // Advance the cadence after an occurrence is inserted, only if the row is
  // still at the instant this dispatch planned (a duplicate tick or an edit
  // raced us → 0 changes → the caller aborts).
  advanceScheduleGuarded: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE schedules
       SET last_run_at = ?, next_run_at = ?, last_occurrence_id = ?,
           updated_at = datetime('now')
       WHERE id = ? AND next_run_at = ? AND enabled = 1`
    ),

  // Spend a one-shot (or an un-advanceable rule): stamp + disable, same guard.
  markScheduleFiredOnceGuarded: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE schedules
       SET last_run_at = ?, enabled = 0, last_occurrence_id = ?,
           updated_at = datetime('now')
       WHERE id = ? AND next_run_at = ? AND enabled = 1`
    ),

  disableScheduleWithError: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE schedules
       SET enabled = 0, last_error = ?, updated_at = datetime('now')
       WHERE id = ?`
    ),

  setScheduleLastError: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE schedules SET last_error = ?, updated_at = datetime('now')
       WHERE id = ?`
    ),

  // The paged task list (GET /api/schedules): archived tasks are the default
  // removal and never appear; the enabled-first / soonest-next-run order and
  // the legacy row shape stay.
  listSchedulesPage: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT s.*, latest.status AS last_occurrence_status
       FROM schedules s
       LEFT JOIN schedule_runs latest ON latest.id = s.last_occurrence_id
       WHERE s.archived_at IS NULL
       ORDER BY s.enabled DESC, s.next_run_at ASC
       LIMIT ? OFFSET ?`
    ),

  // Archive (the default removal): hide + pause, keep every occurrence. The
  // guard makes a second archive a no-op (idempotent).
  archiveSchedule: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE schedules
       SET archived_at = ?, enabled = 0, updated_at = datetime('now')
       WHERE id = ? AND archived_at IS NULL`
    ),

  // A manual Run now stamps its occurrence without touching the cadence (the
  // scheduled instants are consumed only by dispatchInstant's advance).
  setScheduleLastOccurrence: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE schedules
       SET last_run_at = ?, last_occurrence_id = ?, updated_at = datetime('now')
       WHERE id = ?`
    ),

  // ── occurrence ledger ──

  insertScheduleRun: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO schedule_runs
        (id, schedule_id, schedule_version, definition_snapshot, scheduled_for,
         idempotency_key, status, dispatch_lease_json, session_id, run_id,
         turn_id, action_hash, failure_code, error_summary, actor, created_at,
         started_at, ended_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),

  getScheduleRun: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM schedule_runs WHERE id = ?`),

  // The (schedule, idempotency key) pair is UNIQUE — this read is the
  // duplicate-tick guard before any insert.
  getScheduleRunByKey: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM schedule_runs WHERE schedule_id = ? AND idempotency_key = ?`
    ),

  // Every in-flight occurrence across all tasks — startup recovery reads this.
  listActiveScheduleRuns: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM schedule_runs
       WHERE status IN ('dispatching', 'waiting_approval', 'running')
       ORDER BY created_at ASC, id ASC`
    ),

  // The still-active previous occurrence of ONE task (the overlap check).
  listActiveScheduleRunsForSchedule: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM schedule_runs
       WHERE schedule_id = ?
         AND status IN ('dispatching', 'waiting_approval', 'running')
       ORDER BY created_at ASC, id ASC LIMIT 1`
    ),

  // Terminal transition of an in-flight occurrence (dispatch completion or
  // startup recovery). Guarded on the active statuses so an already-terminal
  // row (canceled by an operator) is never rewritten; COALESCE keeps any link
  // the executor did not supply.
  resolveActiveScheduleRun: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE schedule_runs
       SET status = ?, failure_code = ?, error_summary = ?,
           session_id = COALESCE(?, session_id),
           run_id = COALESCE(?, run_id),
           turn_id = COALESCE(?, turn_id),
           dispatch_lease_json = NULL, ended_at = ?
       WHERE id = ?
         AND status IN ('dispatching', 'waiting_approval', 'running')`
    ),

  // Operator cancel (SCH-014): transitions a RUNNING occurrence, or a
  // send_prompt one whose prompt is still sitting in the queue (`delivered`).
  // Other terminal rows are refused by the service before this runs.
  cancelScheduleRun: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE schedule_runs
       SET status = 'canceled', failure_code = ?, error_summary = ?,
           dispatch_lease_json = NULL, ended_at = ?
       WHERE id = ?
         AND status IN ('dispatching', 'waiting_approval', 'running', 'delivered')`
    ),
};
