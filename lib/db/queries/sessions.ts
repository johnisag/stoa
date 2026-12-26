import type Database from "better-sqlite3";
import { getStmt } from "./_shared";

/**
 * Interactive session queries against retained `sessions`.
 * Project grouping writes project_id only and never rewrites working_directory.
 */
export const sessionsQueries = {
  // Params (17, exact order used by lib/session-service.ts):
  //   id, name, tmux_name, working_directory, agent_type, model,
  //   auto_approve (0|1), approval_mode, project_id, worktree_id,
  //   worktree_path, branch_name, parent_session_id, claude_session_id,
  //   settings_file, launch_options_json, task_occurrence_id
  createSession: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO sessions (
         id, name, tmux_name, working_directory, agent_type, model,
         auto_approve, approval_mode, project_id, worktree_id,
         worktree_path, branch_name, parent_session_id, claude_session_id,
         settings_file, launch_options_json, task_occurrence_id
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ),

  getSession: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM sessions WHERE id = ?`),

  getSessionByTmuxName: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM sessions WHERE tmux_name = ?`),

  getAllSessions: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM sessions ORDER BY updated_at DESC`),

  getSessionsByProject: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM sessions WHERE project_id = ? ORDER BY updated_at DESC`
    ),

  getSessionsByWorktree: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM sessions WHERE worktree_id = ? ORDER BY updated_at DESC`
    ),

  getSessionsByTaskOccurrence: (db: Database.Database) =>
    getStmt(
      db,
      `SELECT * FROM sessions WHERE task_occurrence_id = ? ORDER BY created_at ASC`
    ),

  updateSessionStatus: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE sessions SET status = ?, updated_at = datetime('now') WHERE id = ?`
    ),

  updateSessionClaudeId: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE sessions SET claude_session_id = ?, updated_at = datetime('now') WHERE id = ?`
    ),

  updateSessionName: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE sessions SET name = ?, tmux_name = ?, updated_at = datetime('now') WHERE id = ?`
    ),

  // Explicit cwd move only (never used by project grouping).
  updateSessionWorkingDirectory: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE sessions SET working_directory = ?, updated_at = datetime('now') WHERE id = ?`
    ),

  // Grouping only — working_directory untouched.
  updateSessionProject: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE sessions SET project_id = ?, updated_at = datetime('now') WHERE id = ?`
    ),

  // Params: worktree_id, worktree_path, branch_name, id
  updateSessionWorktree: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE sessions
       SET worktree_id = ?, worktree_path = ?, branch_name = ?, updated_at = datetime('now')
       WHERE id = ?`
    ),

  setSessionSettingsFile: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE sessions SET settings_file = ?, updated_at = datetime('now') WHERE id = ?`
    ),

  // Stamp task occurrence provenance and force auto_approve=0 + prompt mode.
  // Params: task_occurrence_id, id
  setSessionTaskOccurrence: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE sessions
       SET task_occurrence_id = ?, auto_approve = 0, approval_mode = 'prompt', updated_at = datetime('now')
       WHERE id = ?`
    ),

  deleteSession: (db: Database.Database) =>
    getStmt(db, `DELETE FROM sessions WHERE id = ?`),
};
