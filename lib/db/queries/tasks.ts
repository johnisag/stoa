/**
 * Durable Tasks statement builders over the clean `tasks` and `task_occurrences`
 * tables (lib/db/schema.ts).
 *
 * `createTaskQueries()` is a zero-argument factory returning statement builders
 * `(db) => Statement` (the exact shape `lib/db/queries/index.ts` spreads into
 * `queries`). Callers invoke `createTaskQueries().getTask(db).get(id)` — or
 * `queries.<key>(db)` — so statements are cached per database handle via the
 * shared WeakMap in `_shared.ts` and tests can inject their own SQLite handle.
 *
 * Column mapping lives ONLY here: queries return camelCase TaskRecord /
 * TaskOccurrenceRecord rows. All timestamps written here are explicit UTC ISO
 * strings (never SQLite's space-separated datetime('now')).
 */
import type Database from "better-sqlite3";
import { getStmt } from "./_shared";

const TASK_SELECT = `
  SELECT
    id,
    name,
    enabled,
    version,
    target_kind AS actionKind,
    target_json AS targetJson,
    action_hash AS actionHash,
    schedule_json AS scheduleJson,
    timezone,
    missed_policy AS missedPolicy,
    next_run_at AS nextRunAt,
    last_run_at AS lastRunAt,
    last_occurrence_id AS lastOccurrenceId,
    last_error AS lastError,
    created_at AS createdAt,
    updated_at AS updatedAt,
    (SELECT status FROM task_occurrences WHERE id = tasks.last_occurrence_id) AS lastOccurrenceStatus
  FROM tasks
`;

const OCCURRENCE_SELECT = `
  SELECT
    o.id,
    o.task_id AS taskId,
    o.version,
    o.scheduled_for AS scheduledFor,
    o.idempotency_key AS idempotencyKey,
    o.status,
    o.session_id AS sessionId,
    o.failure_code AS failureCode,
    o.error_summary AS errorSummary,
    o.actor,
    o.created_at AS createdAt,
    o.started_at AS startedAt,
    o.ended_at AS endedAt,
    t.target_kind AS taskTargetKind
  FROM task_occurrences o
  LEFT JOIN tasks t ON t.id = o.task_id
`;

export function createTaskQueries() {
  return {
    // Params: id, name, enabled, version, actionKind, targetJson, actionHash,
    // scheduleJson, timezone, missedPolicy, nextRunAt, createdAt, updatedAt
    insertTask: (db: Database.Database) =>
      getStmt(
        db,
        `INSERT INTO tasks (
           id, name, enabled, version, target_kind, target_json, action_hash,
           schedule_json, timezone, missed_policy, next_run_at, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),

    getTask: (db: Database.Database) =>
      getStmt(db, `${TASK_SELECT} WHERE id = ?`),

    // Params: limit, offset
    listTasksPage: (db: Database.Database) =>
      getStmt(
        db,
        `${TASK_SELECT}
         ORDER BY enabled DESC,
                  (next_run_at IS NULL) ASC,
                  next_run_at ASC,
                  created_at ASC
         LIMIT ? OFFSET ?`
      ),

    // Params: nowIso, limit
    listDueTasks: (db: Database.Database) =>
      getStmt(
        db,
        `${TASK_SELECT}
         WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ?
         ORDER BY next_run_at ASC, id ASC
         LIMIT ?`
      ),

    // Params: limit
    listAllTasksForRecovery: (db: Database.Database) =>
      getStmt(db, `${TASK_SELECT} ORDER BY next_run_at ASC, id ASC LIMIT ?`),

    // Params: sessionId
    countEnabledPromptTasksForSession: (db: Database.Database) =>
      getStmt(
        db,
        `SELECT COUNT(*) AS n FROM tasks
         WHERE enabled = 1 AND target_kind = 'queue_prompt'
           AND json_extract(target_json, '$.sessionId') = ?`
      ),

    // Params: name, enabled, actionKind, targetJson, actionHash, scheduleJson,
    // timezone, missedPolicy, nextRunAt, version, nowIso, id
    updateTaskDefinition: (db: Database.Database) =>
      getStmt(
        db,
        `UPDATE tasks SET
           name = ?, enabled = ?, target_kind = ?, target_json = ?,
           action_hash = ?, schedule_json = ?, timezone = ?, missed_policy = ?,
           next_run_at = ?, version = ?, last_error = NULL, updated_at = ?
         WHERE id = ?`
      ),

    // Params: nowIso, id
    pauseTask: (db: Database.Database) =>
      getStmt(db, `UPDATE tasks SET enabled = 0, updated_at = ? WHERE id = ?`),

    // Params: enabled, nextRunAt, nowIso, id
    resumeTask: (db: Database.Database) =>
      getStmt(
        db,
        `UPDATE tasks
         SET enabled = ?, next_run_at = ?, last_error = NULL, updated_at = ?
         WHERE id = ?`
      ),

    // Params: nextRunAt, enabled, lastOccurrenceId, lastRunAt, nowIso, id,
    // expectedNextRunAt
    advanceTaskCursor: (db: Database.Database) =>
      getStmt(
        db,
        `UPDATE tasks SET
           next_run_at = ?, enabled = ?,
           last_occurrence_id = COALESCE(?, last_occurrence_id),
           last_run_at = COALESCE(?, last_run_at),
           updated_at = ?
         WHERE id = ? AND next_run_at = ? AND enabled = 1`
      ),

    // Params: error, nowIso, id
    disableTaskWithError: (db: Database.Database) =>
      getStmt(
        db,
        `UPDATE tasks SET enabled = 0, last_error = ?, updated_at = ? WHERE id = ?`
      ),

    // Params: error, nowIso, id
    setTaskLastError: (db: Database.Database) =>
      getStmt(
        db,
        `UPDATE tasks SET last_error = ?, updated_at = ? WHERE id = ?`
      ),

    // Params: occurrenceId, lastRunAtIso, nowIso, id
    touchTaskLastRun: (db: Database.Database) =>
      getStmt(
        db,
        `UPDATE tasks SET last_occurrence_id = ?, last_run_at = ?, updated_at = ?
         WHERE id = ?`
      ),

    deleteTask: (db: Database.Database) =>
      getStmt(db, `DELETE FROM tasks WHERE id = ?`),

    deleteOccurrencesForTask: (db: Database.Database) =>
      getStmt(db, `DELETE FROM task_occurrences WHERE task_id = ?`),

    // Params: sessionId
    listPromptTaskIdsForSession: (db: Database.Database) =>
      getStmt(
        db,
        `SELECT id FROM tasks
         WHERE target_kind = 'queue_prompt'
           AND json_extract(target_json, '$.sessionId') = ?`
      ),

    // Params: sessionId
    deletePromptTasksForSession: (db: Database.Database) =>
      getStmt(
        db,
        `DELETE FROM tasks
         WHERE target_kind = 'queue_prompt'
           AND json_extract(target_json, '$.sessionId') = ?`
      ),

    // Params: id, taskId, version, scheduledFor, idempotencyKey, status,
    // sessionId, failureCode, errorSummary, actor, createdAt, startedAt, endedAt
    insertOccurrence: (db: Database.Database) =>
      getStmt(
        db,
        `INSERT INTO task_occurrences (
           id, task_id, version, scheduled_for, idempotency_key, status,
           session_id, failure_code, error_summary, actor,
           created_at, started_at, ended_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ),

    getOccurrence: (db: Database.Database) =>
      getStmt(db, `${OCCURRENCE_SELECT} WHERE o.id = ?`),

    // Params: taskId, idempotencyKey
    getOccurrenceByKey: (db: Database.Database) =>
      getStmt(
        db,
        `${OCCURRENCE_SELECT}
         WHERE o.task_id = ? AND o.idempotency_key = ?`
      ),

    getActiveOccurrenceForTask: (db: Database.Database) =>
      getStmt(
        db,
        `${OCCURRENCE_SELECT}
         WHERE o.task_id = ? AND o.status = 'dispatching'
         LIMIT 1`
      ),

    listActiveOccurrences: (db: Database.Database) =>
      getStmt(
        db,
        `${OCCURRENCE_SELECT}
         WHERE o.status = 'dispatching'
         ORDER BY o.created_at ASC, o.id ASC`
      ),

    // Params: taskId, limit, offset
    listOccurrencesPage: (db: Database.Database) =>
      getStmt(
        db,
        `${OCCURRENCE_SELECT}
         WHERE o.task_id = ?
         ORDER BY o.scheduled_for DESC, o.created_at DESC, o.id DESC
         LIMIT ? OFFSET ?`
      ),

    getMaxScheduledForForTask: (db: Database.Database) =>
      getStmt(
        db,
        `SELECT MAX(scheduled_for) AS maxScheduledFor
         FROM task_occurrences WHERE task_id = ?`
      ),

    // Params: status, sessionId, failureCode, errorSummary, endedAt, id
    completeOccurrenceCas: (db: Database.Database) =>
      getStmt(
        db,
        `UPDATE task_occurrences SET
           status = ?,
           session_id = COALESCE(?, session_id),
           failure_code = ?,
           error_summary = ?,
           ended_at = ?
         WHERE id = ? AND status = 'dispatching'`
      ),

    // Retained target lookups (clean sessions table has no role column: every
    // row is an interactive session).
    getSessionRow: (db: Database.Database) =>
      getStmt(db, `SELECT * FROM sessions WHERE id = ?`),

    // Params: occurrenceId — exact provenance for create_session recovery
    getSessionByOccurrenceId: (db: Database.Database) =>
      getStmt(
        db,
        `SELECT * FROM sessions WHERE task_occurrence_id = ?
         ORDER BY created_at DESC, id DESC LIMIT 1`
      ),

    getProjectRow: (db: Database.Database) =>
      getStmt(db, `SELECT id, name, directory FROM projects WHERE id = ?`),
  };
}
