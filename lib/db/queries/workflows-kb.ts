import type Database from "better-sqlite3";
import type { NoteRow } from "../types";
import { getStmt } from "./_shared";

// The seven workflow-run statuses; the five terminal ones settle exactly once
// (see mirrorWorkflowRunSnapshot).
const WORKFLOW_RUN_TERMINAL_SQL = `('succeeded','failed','partial','canceled','interrupted')`;

export const workflowsKbQueries = {
  // Saved workflows (visual builder)
  createSavedWorkflow: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO saved_workflows (id, name, builder_doc, history, revision, execution_defaults_json, source_manifest_json)
       VALUES (?, ?, ?, ?, 1, ?, ?)`
    ),

  getSavedWorkflow: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM saved_workflows WHERE id = ?`),

  getAllSavedWorkflows: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM saved_workflows ORDER BY updated_at DESC, name ASC`
    ),

  updateSavedWorkflow: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE saved_workflows SET name = ?, builder_doc = ?, history = ?, updated_at = datetime('now') WHERE id = ?`
    ),

  deleteSavedWorkflow: (db: Database.Database) =>
    getStmt(db, `DELETE FROM saved_workflows WHERE id = ?`),

  // Saved-workflow revision + execution defaults (migration 88). Optimistic
  // write: the WHERE revision match is the compare-and-set; zero changed rows
  // means a concurrent tab won and nothing is written.
  updateSavedWorkflowWithRevision: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE saved_workflows
       SET name = ?, builder_doc = ?, history = ?, revision = ?,
           execution_defaults_json = ?, source_manifest_json = ?,
           updated_at = datetime('now')
       WHERE id = ? AND revision = ?`
    ),

  // Durable workflow runs (migration 88)
  insertWorkflowRun: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO workflow_runs
       (id, definition_id, definition_revision, name, spec_json, state_json,
        status, idempotency_key, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),

  // One-statement snapshot mirror: state_json + updated_at always; status is
  // frozen once the row reached a terminal status (a settled terminal row can
  // never be overwritten by a different terminal status); ended_at is written
  // only with the FIRST terminal status.
  mirrorWorkflowRunSnapshot: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE workflow_runs
       SET state_json = ?,
           status = CASE
             WHEN status IN ${WORKFLOW_RUN_TERMINAL_SQL} THEN status
             ELSE ? END,
           updated_at = ?,
           ended_at = COALESCE(ended_at, ?)
       WHERE id = ?`
    ),

  getWorkflowRun: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM workflow_runs WHERE id = ?`),

  // List page: everything the summary shape needs, no spec_json (snapshots stay
  // out of list responses). Newest first; id breaks created_at ties so paging
  // is stable.
  listWorkflowRunsPage: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT id, definition_id, definition_revision, name, state_json, status,
              idempotency_key, created_at, updated_at, ended_at
       FROM workflow_runs
       ORDER BY created_at DESC, id DESC
       LIMIT ? OFFSET ?`
    ),

  getWorkflowRunByIdempotencyKey: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM workflow_runs WHERE idempotency_key = ?`),

  listUnfinishedWorkflowWorkers: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT id, json_extract(launch_profile_json, '$.workflowRunId') AS run_id FROM sessions WHERE session_role = 'workflow_worker' AND worker_status IN ('pending', 'running')`
    ),

  // Startup reconciliation (WF-055): every non-terminal persisted row becomes
  // `interrupted` before Start is enabled. Terminal rows are never touched.
  reconcileInterruptedWorkflowRuns: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE workflow_runs
       SET status = 'interrupted', updated_at = ?,
           ended_at = COALESCE(ended_at, ?)
       WHERE status NOT IN ${WORKFLOW_RUN_TERMINAL_SQL}`
    ),

  // Agent-accessible shared memory (fleet-wide key→value scratchpad)
  upsertAgentMemory: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO agent_memory (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = datetime('now')`
    ),

  getAgentMemory: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM agent_memory WHERE key = ?`),

  listAgentMemory: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM agent_memory ORDER BY updated_at DESC, key ASC LIMIT ?`
    ),

  deleteAgentMemory: (db: Database.Database) =>
    getStmt(db, `DELETE FROM agent_memory WHERE key = ?`),

  // Notes / shared knowledge base
  createNoteWithProject: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO notes (id, title, content, pinned, project_id) VALUES (?, ?, ?, ?, ?)`
    ),

  getNote: (db: Database.Database) =>
    getStmt<unknown[], NoteRow>(db, `SELECT * FROM notes WHERE id = ?`),

  listNotes: (db: Database.Database) =>
    getStmt<unknown[], NoteRow>(
      db,
      `SELECT * FROM notes ORDER BY pinned DESC, updated_at DESC, created_at DESC LIMIT ?`
    ),

  listNotesForProject: (db: Database.Database) =>
    getStmt<unknown[], NoteRow>(
      db,
      `SELECT * FROM notes WHERE project_id = ? OR (project_id IS NULL AND pinned = 1) ORDER BY pinned DESC, updated_at DESC, created_at DESC LIMIT ?`
    ),

  updateNote: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE notes SET title = ?, content = ?, pinned = ?, updated_at = datetime('now') WHERE id = ?`
    ),

  deleteNote: (db: Database.Database) =>
    getStmt(db, `DELETE FROM notes WHERE id = ?`),
};
