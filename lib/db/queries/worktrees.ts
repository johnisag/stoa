import type Database from "better-sqlite3";
import { getStmt } from "./_shared";

/**
 * Worktree record queries against retained `worktrees`.
 * Deleting a DB row NEVER removes the directory on disk.
 */
export const worktreeQueries = {
  // Params: id, project_id, repository_path, path, branch_name, base_branch, owned
  createWorktree: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO worktrees
        (id, project_id, repository_path, path, branch_name, base_branch, owned, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))`
    ),

  // Params: id, project_id, repository_path, path, branch_name, base_branch, owned
  upsertWorktree: (db: Database.Database) =>
    getStmt(
      db,
      `INSERT INTO worktrees
        (id, project_id, repository_path, path, branch_name, base_branch, owned, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
       ON CONFLICT(id) DO UPDATE SET
         project_id = excluded.project_id,
         repository_path = excluded.repository_path,
         path = excluded.path,
         branch_name = excluded.branch_name,
         base_branch = excluded.base_branch,
         owned = excluded.owned,
         updated_at = datetime('now')`
    ),

  getWorktree: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM worktrees WHERE id = ?`),

  getWorktreeByPath: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM worktrees WHERE path = ?`),

  getAllWorktrees: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM worktrees ORDER BY path ASC`),

  // Params: branch_name, base_branch, id
  updateWorktreeBranch: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE worktrees
       SET branch_name = ?, base_branch = ?, updated_at = datetime('now')
       WHERE id = ?`
    ),

  // Params: project_id, id
  updateWorktreeProject: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE worktrees
       SET project_id = ?, updated_at = datetime('now')
       WHERE id = ?`
    ),

  deleteWorktree: (db: Database.Database) =>
    getStmt(db, `DELETE FROM worktrees WHERE id = ?`),
};
