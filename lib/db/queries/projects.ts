import type Database from "better-sqlite3";
import { getStmt } from "./_shared";

/**
 * Project grouping queries against retained `projects`
 * (id, name, directory, created_at, updated_at).
 */
export const projectsQueries = {
  createProject: (db: Database.Database) =>
    getStmt(db, `INSERT INTO projects (id, name, directory) VALUES (?, ?, ?)`),

  getProject: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM projects WHERE id = ?`),

  getAllProjects: (db: Database.Database) =>
    getStmt(db, `SELECT * FROM projects ORDER BY name ASC`),

  // Params: name, directory, id — never rewrites session working_directory.
  updateProject: (db: Database.Database) =>
    getStmt(
      db,
      `UPDATE projects
       SET name = ?, directory = ?, updated_at = datetime('now')
       WHERE id = ?`
    ),

  // FK ON DELETE SET NULL sets sessions.project_id and worktrees.project_id to
  // NULL atomically. Never deletes sessions, worktree rows, or disk folders.
  deleteProject: (db: Database.Database) =>
    getStmt(db, `DELETE FROM projects WHERE id = ?`),
};
