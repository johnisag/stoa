/**
 * Projects Module
 *
 * A project is a folder used for grouping sessions (`projects` row:
 * id, name, directory, created_at, updated_at). Sessions keep their own
 * `working_directory`; filing or removing a project never rewrites it.
 */

import fs from "fs";
import path from "path";
import type Database from "better-sqlite3";
import { getDb } from "./db";
import {
  baseName,
  expandHome,
  homeDir,
  isWindows,
  stoaHomeDir,
} from "./platform";
import { normalizeCheckout } from "./worktree-conflict";

/** A registered project folder (clean `projects` table columns only). */
export interface Project {
  id: string;
  name: string;
  directory: string;
  created_at: string;
  updated_at: string;
}

export interface CreateProjectOptions {
  name: string;
  directory: string;
}

const PROJECT_COLUMNS = "id, name, directory, created_at, updated_at";

// Generate project ID
function generateProjectId(): string {
  return `proj_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * The folder key that decides "this folder already has a project".
 *
 * Deliberately NOT a SQLite UNIQUE constraint: "same folder" is a cross-platform
 * notion — a leading `~`, `\` versus `/`, a trailing slash and (on Windows) the
 * drive-letter case all name one directory, and the session sandbox compares
 * REALPATHS, which SQL cannot express. A unique index would look like a guarantee
 * while missing every case that matters.
 */
export function projectFolderKey(dir: string): string {
  return normalizeCheckout(dir, {
    homeDir: homeDir(),
    caseInsensitive: isWindows,
  });
}

/**
 * The folder a path REALLY is: `~` expanded, symlinks/junctions followed. For a
 * path that does not exist yet, the nearest existing ancestor is resolved and the
 * remainder re-attached, so the result always carries the canonical spelling of the
 * part of the path that is real. Preserves native case and separators — this is
 * what gets stored and shown; comparisons use `canonicalFolderId` below.
 *
 * Exported because the session routes need the SAME canonicalization: a project
 * row's root and the session's stored cwd must be spelled identically, or the
 * project-bound sandbox check diverges from the folder that was registered.
 */
export function canonicalFolderPath(dir: string): string {
  const expanded = expandHome(dir);
  if (!expanded.trim()) return expanded;
  try {
    return fs.realpathSync(expanded);
  } catch {
    const missing: string[] = [];
    let parent = expanded;
    for (;;) {
      const next = path.dirname(parent);
      if (next === parent) return expanded;
      missing.unshift(path.basename(parent));
      parent = next;
      try {
        return path.join(fs.realpathSync(parent), ...missing);
      } catch {
        // keep walking up
      }
    }
  }
}

/**
 * A folder's comparison identity: canonical path, then lexical normalization
 * (separators, trailing slash, and case on Windows). Decided by realpath, never
 * raw string-prefix comparison, so aliases/junctions name one folder.
 */
function canonicalFolderId(dir: string): string {
  return projectFolderKey(canonicalFolderPath(dir));
}

/** The refusal rules, applied to one already-normalized folder id. */
function idIsRefused(id: string): boolean {
  if (!id) return true;
  // A volume root ("/", "C:") would make the project's workspace the entire
  // filesystem, so no folder beneath it could ever be refused. The drive form is
  // only a root on Windows — on POSIX a bare "C:" is an ordinary directory name.
  if (
    id === "/" ||
    (isWindows && (/^[a-z]:$/i.test(id) || /^\/\/[^/]+\/[^/]+$/.test(id)))
  )
    return true;
  if (id === canonicalFolderId(homeDir())) return true;
  // A custom STOA_HOME must not make the ordinary ~/.stoa tree registrable:
  // both locations are protected.
  for (const root of [path.join(homeDir(), ".stoa"), stoaHomeDir()]) {
    const stoa = canonicalFolderId(root);
    if (id === stoa || id.startsWith(stoa + "/")) return true;
  }
  return false;
}

/**
 * Folders that must never become projects: home directory, volume/drive/UNC
 * roots, and Stoa's own state/worktree tree (`STOA_HOME` / `~/.stoa`). Judged on
 * both lexical and canonical realpath spellings so links into `~/.stoa` refuse too.
 */
export function isRegistrableFolder(dir: string): boolean {
  return (
    !idIsRefused(projectFolderKey(dir)) && !idIsRefused(canonicalFolderId(dir))
  );
}

/** Validate a directory exists on disk and is a directory. */
export function validateWorkingDirectory(dir: string): boolean {
  if (typeof dir !== "string" || !dir.trim()) return false;
  const expandedDir = expandHome(dir.trim());
  try {
    return fs.existsSync(expandedDir) && fs.statSync(expandedDir).isDirectory();
  } catch {
    return false;
  }
}

function readProject(d: Database.Database, id: string): Project | undefined {
  return d
    .prepare(`SELECT ${PROJECT_COLUMNS} FROM projects WHERE id = ?`)
    .get(id) as Project | undefined;
}

/** Create a new project row for `directory` (stored as its canonical path). */
export function createProject(opts: CreateProjectOptions): Project {
  const directory = canonicalFolderPath(opts.directory);
  const id = generateProjectId();
  const name = opts.name.trim() || baseName(directory) || directory;
  const d = getDb();
  d.prepare(`INSERT INTO projects (id, name, directory) VALUES (?, ?, ?)`).run(
    id,
    name,
    directory
  );
  return readProject(d, id)!;
}

/** Get a project by ID. */
export function getProject(id: string): Project | undefined {
  return readProject(getDb(), id);
}

/** Get all projects, ordered by name. */
export function getAllProjects(): Project[] {
  return getDb()
    .prepare(`SELECT ${PROJECT_COLUMNS} FROM projects ORDER BY name ASC`)
    .all() as Project[];
}

export interface EnsureProjectOptions {
  /** The session's resolved folder; stored canonically when a row is created. */
  directory: string;
  /** Display label; defaults to the folder's own name. */
  name?: string;
}

export interface EnsureProjectResult {
  project: Project;
  /** True only for the row this call inserted. */
  created: boolean;
}

/**
 * The project for `directory`, created on first use. Existing rows keep their
 * name. The deepest canonical containing folder wins (by path segment boundary,
 * never string prefix — `site` does not contain `site-admin`), including when
 * another writer inserts a parent or child row between the first scan and the
 * IMMEDIATE transaction.
 *
 * Returns null without writing for a blank, refused, missing, or non-directory
 * path.
 */
export function ensureProjectForDirectory(
  opts: EnsureProjectOptions
): EnsureProjectResult | null {
  if (!isRegistrableFolder(opts.directory)) return null;
  const target = canonicalFolderPath(opts.directory);
  const id = projectFolderKey(target);
  if (idIsRefused(id)) return null;
  try {
    if (!fs.statSync(target).isDirectory()) return null;
  } catch {
    return null;
  }
  const d = getDb();
  const canonicalRoots = new Map<string, string>();

  const findDeepest = (rows: Project[]): Project | null => {
    let best: Project | null = null;
    let bestLen = -1;
    for (const project of rows) {
      const cacheKey = `${project.id}\0${project.directory}`;
      let root = canonicalRoots.get(cacheKey);
      if (root === undefined) {
        root = canonicalFolderId(project.directory);
        canonicalRoots.set(cacheKey, root);
      }
      if (
        root &&
        (id === root || id.startsWith(root + "/")) &&
        root.length > bestLen
      ) {
        best = project;
        bestLen = root.length;
      }
    }
    return best;
  };

  const listProjects = (): Project[] =>
    d.prepare(`SELECT ${PROJECT_COLUMNS} FROM projects`).all() as Project[];

  const existing = findDeepest(listProjects());
  if (existing) return { project: existing, created: false };

  const name = (opts.name ?? "").trim() || baseName(target) || target;
  const tx = d.transaction((): EnsureProjectResult => {
    const fresh = findDeepest(listProjects());
    if (fresh) return { project: fresh, created: false };
    return {
      project: createProject({ name, directory: target }),
      created: true,
    };
  });
  return tx.immediate();
}

/** Update a project's name and/or canonical folder. Never touches session cwd. */
export function updateProject(
  id: string,
  updates: Partial<Pick<Project, "name" | "directory">>
): Project | undefined {
  const d = getDb();
  const project = readProject(d, id);
  if (!project) return undefined;

  const name =
    updates.name !== undefined && updates.name.trim()
      ? updates.name.trim()
      : project.name;
  const directory = updates.directory?.trim()
    ? canonicalFolderPath(updates.directory.trim())
    : project.directory;

  d.prepare(
    `UPDATE projects SET name = ?, directory = ?, updated_at = datetime('now') WHERE id = ?`
  ).run(name, directory, id);

  return readProject(d, id);
}

/**
 * Delete a project (grouping only): atomically unfile its sessions and
 * worktrees (`project_id = NULL`, cwd untouched) and delete the project row in
 * one IMMEDIATE transaction. Sessions, worktrees, and source folders are NEVER
 * deleted. Returns false without writes when the project does not exist.
 */
export function deleteProject(id: string): boolean {
  const d = getDb();
  const tx = d.transaction((): boolean => {
    if (!readProject(d, id)) return false;
    d.prepare(`UPDATE sessions SET project_id = NULL WHERE project_id = ?`).run(
      id
    );
    d.prepare(
      `UPDATE worktrees SET project_id = NULL WHERE project_id = ?`
    ).run(id);
    d.prepare(`DELETE FROM projects WHERE id = ?`).run(id);
    return true;
  });
  return tx.immediate();
}
