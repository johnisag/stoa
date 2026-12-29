/**
 * Git worktree management for Stoa-owned isolated sessions.
 *
 * Creation and attach fail closed. Removal is an explicit, separately confirmed
 * action on a Stoa-owned (`owned=1`) linked worktree only: non-force
 * `git worktree remove` after revalidating canonical path, git registration,
 * ownership, cleanliness (dirty/untracked/ignored), nested repos, escaping
 * links, and merged state. Never `--force`, never recursive fs.rm.
 */

import * as path from "path";
import * as fs from "fs";
import { randomUUID } from "crypto";
import type Database from "better-sqlite3";
import {
  isGitRepo,
  branchExists,
  getRepoName,
  getDefaultBranch,
  slugify,
  generateBranchName,
  runGit,
} from "./git";
import { homeDir, expandHome, isWindows } from "./platform";
import { getDb } from "./db";
import type { Worktree } from "./db/types";
import { getStmt } from "./db/queries/_shared";

const WORKTREES_DIR = path.join(homeDir(), ".stoa", "worktrees");
const MAX_WALK_ENTRIES = 100_000;

export interface WorktreeInfo {
  worktreePath: string;
  branchName: string;
  baseBranch: string;
  projectPath: string;
  projectName: string;
  /** Id of the persisted owned=1 `worktrees` row (for sessions.worktree_id). */
  worktreeId?: string;
}

export interface CreateWorktreeOptions {
  projectPath: string;
  featureName: string;
  baseBranch?: string;
  /** Exact commit/ref to branch FROM instead of `baseBranch` (label kept). */
  baseRef?: string;
  /** Optional registered project id recorded on the worktrees row. */
  projectId?: string | null;
  /** Optional DB handle (defaults to getDb()). */
  db?: Database.Database;
}

export interface WorktreeRecordInput {
  path: string;
  repositoryPath: string;
  projectId?: string | null;
  branchName?: string | null;
  baseBranch?: string | null;
  /** true/1 only stored for paths under Stoa's worktrees root. */
  owned?: boolean | 0 | 1;
}

export interface WorktreeRemovalConfirmation {
  confirm: boolean;
  /** Must equal `worktreePath` exactly. */
  confirmation: string;
  db?: Database.Database;
}

export class WorktreeRemovalRefusedError extends Error {
  readonly status: 400 | 409;

  constructor(message: string, status: 400 | 409 = 409) {
    super(message);
    this.name = "WorktreeRemovalRefusedError";
    this.status = status;
  }
}

function resolvePath(p: string): string {
  return expandHome(p);
}

function hasNul(value: string): boolean {
  return value.includes("\0");
}

function isStrictlyInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${path.sep}`) &&
    !path.isAbsolute(rel)
  );
}

function isInsideOrEqual(child: string, parent: string): boolean {
  return path.relative(parent, child) === "" || isStrictlyInside(child, parent);
}

function generateWorktreeDirName(
  projectName: string,
  featureName: string
): string {
  return `${projectName}-${slugify(featureName)}`;
}

/** Deterministic path createWorktree will reserve for a project/feature pair. */
export function worktreePathForFeature(
  projectPath: string,
  featureName: string
): string {
  const resolvedProjectPath = resolvePath(projectPath);
  return path.join(
    WORKTREES_DIR,
    generateWorktreeDirName(getRepoName(resolvedProjectPath), featureName)
  );
}

// ---------------------------------------------------------------------------
// worktrees table record helpers (DB rows only — never touch disk)
// ---------------------------------------------------------------------------

function resolveHandle(db?: Database.Database): Database.Database {
  return db ?? getDb();
}

function cleanAbsPath(value: string, label: string): string {
  if (typeof value !== "string" || !value.trim() || hasNul(value)) {
    throw new Error(`${label} must be a non-empty path without NUL bytes`);
  }
  return path.resolve(expandHome(value));
}

/**
 * Insert or update a `worktrees` row keyed by `path` and return it.
 * - `owned=1` is only stored for Stoa worktrees-root paths.
 * - Existing `owned=1` is never downgraded to `0` (`MAX(worktrees.owned, ...)`).
 * - Omitted project/branch fields keep prior non-null values.
 */
export function upsertWorktreeRecord(
  input: WorktreeRecordInput,
  db?: Database.Database
): Worktree {
  const database = resolveHandle(db);
  const storedPath = cleanAbsPath(input.path, "path");
  const repositoryPath = cleanAbsPath(input.repositoryPath, "repositoryPath");
  const owned =
    (input.owned === true || input.owned === 1) && isStoaWorktree(storedPath)
      ? 1
      : 0;

  const pathValue =
    getWorktreeRecordByPath(storedPath, database)?.path ?? storedPath;
  getStmt(
    database,
    `INSERT INTO worktrees
      (id, project_id, repository_path, path, branch_name, base_branch, owned, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
     ON CONFLICT(path) DO UPDATE SET
       project_id = COALESCE(excluded.project_id, worktrees.project_id),
       repository_path = excluded.repository_path,
       branch_name = COALESCE(excluded.branch_name, worktrees.branch_name),
       base_branch = COALESCE(excluded.base_branch, worktrees.base_branch),
       owned = MAX(worktrees.owned, excluded.owned),
       updated_at = datetime('now')`
  ).run(
    randomUUID(),
    input.projectId ?? null,
    repositoryPath,
    pathValue,
    input.branchName ?? null,
    input.baseBranch ?? null,
    owned
  );

  return getStmt<unknown[], Worktree>(
    database,
    "SELECT * FROM worktrees WHERE path = ?"
  ).get(pathValue) as Worktree;
}

export function getWorktreeRecordByPath(
  targetPath: string,
  db?: Database.Database
): Worktree | null {
  if (
    typeof targetPath !== "string" ||
    !targetPath.trim() ||
    hasNul(targetPath)
  ) {
    return null;
  }
  const database = resolveHandle(db);
  const resolved = path.resolve(expandHome(targetPath));
  const exact = getStmt<unknown[], Worktree>(
    database,
    "SELECT * FROM worktrees WHERE path = ?"
  ).get(resolved) as Worktree | undefined;
  if (exact) return exact;
  // Case/separator-insensitive fallback on case-insensitive filesystems.
  const key = normalizeWorktreePath(resolved);
  const rows = getStmt<unknown[], Worktree>(
    database,
    "SELECT * FROM worktrees"
  ).all() as Worktree[];
  return rows.find((r) => normalizeWorktreePath(r.path) === key) ?? null;
}

export function getWorktreeRecordById(
  id: string,
  db?: Database.Database
): Worktree | null {
  if (typeof id !== "string" || !id.trim() || hasNul(id)) return null;
  const row = getStmt<unknown[], Worktree>(
    resolveHandle(db),
    "SELECT * FROM worktrees WHERE id = ?"
  ).get(id) as Worktree | undefined;
  return row ?? null;
}

export function listWorktreeRecords(db?: Database.Database): Worktree[] {
  return getStmt<unknown[], Worktree>(
    resolveHandle(db),
    "SELECT * FROM worktrees ORDER BY path ASC"
  ).all() as Worktree[];
}

/** Delete a `worktrees` row AFTER disk/git removal succeeded (FK sets session worktree_id NULL). */
export function deleteWorktreeRecord(id: string, db?: Database.Database): void {
  if (typeof id !== "string" || !id.trim() || hasNul(id)) return;
  getStmt(resolveHandle(db), "DELETE FROM worktrees WHERE id = ?").run(id);
}

// ---------------------------------------------------------------------------
// Create & attach primitives
// ---------------------------------------------------------------------------

export async function createWorktree(
  options: CreateWorktreeOptions
): Promise<WorktreeInfo> {
  const { projectPath, featureName, baseBranch = "main", baseRef } = options;

  if (
    typeof projectPath !== "string" ||
    !projectPath.trim() ||
    hasNul(projectPath) ||
    typeof featureName !== "string" ||
    hasNul(featureName)
  ) {
    throw new Error("Invalid worktree projectPath or featureName");
  }
  if (!slugify(featureName)) {
    throw new Error("Feature name must contain letters or numbers");
  }

  const resolvedProjectPath = resolvePath(projectPath);
  if (!(await isGitRepo(resolvedProjectPath))) {
    throw new Error(`Not a git repository: ${projectPath}`);
  }

  const branchName = generateBranchName(featureName);
  if (await branchExists(resolvedProjectPath, branchName)) {
    throw new Error(`Branch already exists: ${branchName}`);
  }

  const projectName = getRepoName(resolvedProjectPath);
  const worktreePath = path.resolve(
    worktreePathForFeature(resolvedProjectPath, featureName)
  );
  if (
    !isStrictlyInside(worktreePath, path.resolve(WORKTREES_DIR)) ||
    fs.existsSync(worktreePath)
  ) {
    throw new Error(
      `Worktree path already exists or is unsafe: ${worktreePath}`
    );
  }

  await fs.promises.mkdir(WORKTREES_DIR, { recursive: true });
  try {
    await addWorktreeWithBranch(
      resolvedProjectPath,
      worktreePath,
      branchName,
      baseRef ?? baseBranch
    );
  } catch (error) {
    await removePartialNewWorktree(resolvedProjectPath, worktreePath);
    throw error;
  }

  // Record Stoa ownership (owned=1). Fail closed if persistence fails: remove the
  // just-created clean worktree with non-force git removal, never fs.rm.
  try {
    const database = resolveHandle(options.db);
    const repositoryPath =
      (await getMainRepoPath(worktreePath)) ?? resolvedProjectPath;
    const record = upsertWorktreeRecord(
      {
        path: worktreePath,
        repositoryPath,
        projectId: options.projectId ?? null,
        branchName,
        baseBranch,
        owned: true,
      },
      database
    );
    return {
      worktreePath,
      branchName,
      baseBranch,
      projectPath: resolvedProjectPath,
      projectName,
      worktreeId: record.id,
    };
  } catch (error) {
    await removePartialNewWorktree(resolvedProjectPath, worktreePath);
    throw new Error(
      `Failed to persist worktree ownership record: ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
}

/** Best-effort non-force git removal of a just-created clean worktree only. */
async function removePartialNewWorktree(
  repoPath: string,
  worktreePath: string
): Promise<void> {
  try {
    const registered = await listWorktrees(repoPath);
    const targetKey = normalizeWorktreePath(worktreePath);
    const match = registered.find(
      (w) =>
        normalizeWorktreePath(w.path) === targetKey && isStoaWorktree(w.path)
    );
    if (match) {
      await runGit(repoPath, ["worktree", "remove", "--", match.path], 30000);
    }
  } catch {
    // Never force or fall back to rm.
  }
}

/**
 * `git worktree add -b <branch> -- <path> <ref>` trying origin/<base> →
 * refs/heads/<base> → bare ref. Rejects option-shaped branch/base names and NULs.
 */
export async function addWorktreeWithBranch(
  repoPath: string,
  worktreePath: string,
  branchName: string,
  baseBranch: string
): Promise<void> {
  if (
    typeof repoPath !== "string" ||
    !repoPath.trim() ||
    typeof worktreePath !== "string" ||
    !worktreePath.trim() ||
    typeof branchName !== "string" ||
    !branchName.trim() ||
    typeof baseBranch !== "string" ||
    !baseBranch.trim() ||
    [repoPath, worktreePath, branchName, baseBranch].some(hasNul) ||
    branchName.startsWith("-") ||
    baseBranch.startsWith("-") ||
    /\s/.test(branchName)
  ) {
    throw new Error("Invalid worktree path, branch, or base ref");
  }

  const resolvedRepoPath = path.resolve(resolvePath(repoPath));
  const resolvedWorktreePath = path.resolve(resolvePath(worktreePath));
  const refFormats = [
    `origin/${baseBranch}`,
    `refs/heads/${baseBranch}`,
    baseBranch,
  ];
  let lastError: Error | null = null;
  for (const ref of refFormats) {
    try {
      await runGit(
        resolvedRepoPath,
        ["worktree", "add", "-b", branchName, "--", resolvedWorktreePath, ref],
        30000
      );
      return;
    } catch (error: unknown) {
      lastError = error instanceof Error ? error : new Error(String(error));
    }
  }
  throw new Error(
    `Failed to create worktree: ${lastError?.message ?? "unknown error"}`
  );
}

export async function getMainRepoPath(
  worktreePath: string
): Promise<string | null> {
  try {
    const { stdout } = await runGit(
      resolvePath(worktreePath),
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      5000
    );
    const commonDir = stdout.trim();
    if (!commonDir) return null;
    return path.basename(commonDir) === ".git"
      ? path.dirname(commonDir)
      : commonDir;
  } catch {
    return null;
  }
}

/** Live non-prunable worktrees registered with git (empty list on error). */
export async function listWorktrees(projectPath: string): Promise<
  Array<{
    path: string;
    branch: string;
    head: string;
  }>
> {
  const resolvedProjectPath = resolvePath(projectPath);
  try {
    const { stdout } = await runGit(
      resolvedProjectPath,
      ["worktree", "list", "--porcelain"],
      10000
    );
    return parsePorcelain(stdout)
      .filter((w) => w.path && !w.prunable && !w.bare && fs.existsSync(w.path))
      .map(({ path: p, branch, head }) => ({ path: p, branch, head }));
  } catch {
    return [];
  }
}

interface PorcelainEntry {
  path: string;
  branch: string;
  head: string;
  prunable: boolean;
  bare: boolean;
  locked: boolean;
}

function parsePorcelain(stdout: string): PorcelainEntry[] {
  const out: PorcelainEntry[] = [];
  let cur: PorcelainEntry | null = null;
  const flush = () => {
    if (cur && cur.path) out.push(cur);
    cur = null;
  };
  for (const line of stdout.split(/\r?\n/)) {
    if (line === "") {
      flush();
    } else if (line.startsWith("worktree ")) {
      flush();
      cur = {
        path: line.slice(9),
        branch: "",
        head: "",
        prunable: false,
        bare: false,
        locked: false,
      };
    } else if (cur) {
      if (line.startsWith("branch ")) {
        cur.branch = line.slice(7).replace(/^refs\/heads\//, "");
      } else if (line.startsWith("HEAD ")) {
        cur.head = line.slice(5);
      } else if (line.startsWith("prunable")) {
        cur.prunable = true;
      } else if (line === "bare") {
        cur.bare = true;
      } else if (line.startsWith("locked")) {
        cur.locked = true;
      }
    }
  }
  flush();
  return out;
}

export function isStoaWorktree(worktreePath: string): boolean {
  if (typeof worktreePath !== "string" || !worktreePath.trim()) return false;
  if (hasNul(worktreePath)) return false;
  const base = normalizeWorktreePath(WORKTREES_DIR);
  const p = normalizeWorktreePath(worktreePath);
  return p !== base && p.startsWith(base + path.sep);
}

export interface AnnotatedWorktree {
  path: string;
  branch: string;
  head: string;
  isStoa: boolean;
  attached: boolean;
}

/** Normalize a path for comparison (expand ~, resolve, case-fold on Windows). */
export function normalizeWorktreePath(p: string): string {
  const resolved = path.resolve(resolvePath(p));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** Pure join annotating `isStoa` and `attached` from session directories. */
export function annotateWorktrees(
  worktrees: Array<{ path: string; branch: string; head: string }>,
  sessionWorkingDirs: Iterable<string>
): AnnotatedWorktree[] {
  const attachedDirs = new Set<string>();
  for (const dir of sessionWorkingDirs) {
    if (typeof dir === "string" && dir.trim() && !hasNul(dir)) {
      attachedDirs.add(normalizeWorktreePath(dir));
    }
  }
  return worktrees.map((w) => {
    const wKey = normalizeWorktreePath(w.path);
    let attached = false;
    for (const d of attachedDirs) {
      if (d === wKey || d.startsWith(wKey + path.sep)) {
        attached = true;
        break;
      }
    }
    return { ...w, isStoa: isStoaWorktree(w.path), attached };
  });
}

export function getWorktreesDir(): string {
  return WORKTREES_DIR;
}

// ---------------------------------------------------------------------------
// Hardened explicit removal
// ---------------------------------------------------------------------------

function refuse(status: 400 | 409, message: string): never {
  throw new WorktreeRemovalRefusedError(message, status);
}

async function gitCommonDirReal(cwd: string): Promise<string | null> {
  const { stdout } = await runGit(
    cwd,
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    5000
  );
  const raw = stdout.trim();
  if (!raw || hasNul(raw)) return null;
  const abs = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
  return fs.promises.realpath(abs).catch(() => null);
}

async function assertTreeHasNoNestedOrEscapingLinks(
  canonicalRoot: string
): Promise<void> {
  const stack: string[] = [canonicalRoot];
  const rootKey = normalizeWorktreePath(canonicalRoot);
  let visited = 0;

  while (stack.length > 0) {
    const current = stack.pop()!;
    const entries = await fs.promises.readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (++visited > MAX_WALK_ENTRIES) {
        refuse(409, "Worktree has too many entries to verify safely");
      }
      const fullPath = path.join(current, entry.name);
      const isRootGitFile = current === canonicalRoot && entry.name === ".git";
      const gitName = isWindows ? entry.name.toLowerCase() : entry.name;
      if (gitName === ".git" && !isRootGitFile) {
        refuse(409, "Worktree contains a nested repository or submodule");
      }

      const st = await fs.promises.lstat(fullPath);
      if (st.isSymbolicLink()) {
        const linkReal = await fs.promises.realpath(fullPath).catch(() => null);
        if (
          !linkReal ||
          normalizeWorktreePath(linkReal) === rootKey ||
          !isStrictlyInside(linkReal, canonicalRoot)
        ) {
          refuse(
            409,
            "Worktree contains a symlink or junction escaping its root"
          );
        }
      } else if (st.isDirectory()) {
        stack.push(fullPath);
      } else if (!st.isFile()) {
        refuse(409, "Worktree contains an unsupported filesystem entry");
      }
    }
  }
}

/**
 * Revalidate canonical path, ownership record (owned=1), repository ownership,
 * current git registration, cleanliness (dirty/untracked/ignored), tree links /
 * nested repos, and merged HEAD. Throws WorktreeRemovalRefusedError on any doubt.
 */
async function assertRemovableWorktree(input: {
  worktreePath: string;
  projectPath?: string;
  db: Database.Database;
}): Promise<{
  canonicalPath: string;
  branchName: string;
  repoCwd: string;
  recordId: string;
  canDeleteBranch: boolean;
}> {
  const { worktreePath, projectPath } = input;
  if (
    typeof worktreePath !== "string" ||
    !worktreePath.trim() ||
    hasNul(worktreePath)
  ) {
    refuse(400, "A valid worktree path is required");
  }
  if (!path.isAbsolute(expandHome(worktreePath))) {
    refuse(400, "Worktree path must be an absolute path");
  }
  const lexicalTarget = path.resolve(expandHome(worktreePath));
  if (!isStoaWorktree(lexicalTarget)) {
    refuse(400, "Refusing to remove a non-Stoa worktree");
  }

  const rootStat = await fs.promises.lstat(WORKTREES_DIR).catch(() => null);
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    refuse(400, "Stoa worktrees directory is missing or unsafe");
  }
  const realRoot = await fs.promises.realpath(WORKTREES_DIR);

  const targetStat = await fs.promises.lstat(lexicalTarget).catch(() => null);
  if (!targetStat || targetStat.isSymbolicLink() || !targetStat.isDirectory()) {
    refuse(
      400,
      "Worktree path is missing, a symlink/junction, or not a directory"
    );
  }
  const canonicalTarget = await fs.promises.realpath(lexicalTarget);
  const expectedCanonical = path.resolve(
    realRoot,
    path.relative(path.resolve(WORKTREES_DIR), lexicalTarget)
  );
  if (
    !isStrictlyInside(canonicalTarget, realRoot) ||
    normalizeWorktreePath(canonicalTarget) !==
      normalizeWorktreePath(expectedCanonical)
  ) {
    refuse(
      400,
      "Worktree path escapes or aliases outside the Stoa worktrees root"
    );
  }

  // Strict DB ownership: must have an owned=1 worktrees record for this path.
  const database = resolveHandle(input.db);
  const record =
    getWorktreeRecordByPath(canonicalTarget, database) ??
    getWorktreeRecordByPath(lexicalTarget, database);
  if (!record || record.owned !== 1) {
    refuse(409, "Worktree is not a Stoa-owned (owned=1) worktree");
  }

  // Linked worktree .git file + common repo identity.
  const dotGitStat = await fs.promises
    .lstat(path.join(canonicalTarget, ".git"))
    .catch(() => null);
  if (!dotGitStat || !dotGitStat.isFile() || dotGitStat.isSymbolicLink()) {
    refuse(400, "Worktree .git file is missing or not a gitfile");
  }

  // Start independent read-only git identity checks together; results are still
  // validated sequentially below in the exact original refusal order.
  const targetDirsPromise = runGit(
    canonicalTarget,
    ["rev-parse", "--path-format=absolute", "--git-common-dir", "--git-dir"],
    5000
  )
    .then(async ({ stdout }) => {
      const [commonLine = "", gitDirLine = ""] = stdout.split(/\r?\n/);
      const commonRaw = commonLine.trim();
      const gitDirRaw = gitDirLine.trim();
      const commonAbs =
        commonRaw && !hasNul(commonRaw)
          ? path.isAbsolute(commonRaw)
            ? commonRaw
            : path.resolve(canonicalTarget, commonRaw)
          : null;
      const gitDirAbs = gitDirRaw
        ? path.isAbsolute(gitDirRaw)
          ? gitDirRaw
          : path.resolve(canonicalTarget, gitDirRaw)
        : null;
      const [commonReal, gitDirReal] = await Promise.all([
        commonAbs
          ? fs.promises.realpath(commonAbs).catch(() => null)
          : Promise.resolve(null),
        gitDirAbs
          ? fs.promises.realpath(gitDirAbs).catch(() => null)
          : Promise.resolve(null),
      ]);
      return { realCommonDir: commonReal, realGitDir: gitDirReal };
    })
    .catch(() => ({ realCommonDir: null, realGitDir: null }));
  const recordCommonPromise = gitCommonDirReal(record.repository_path).catch(
    () => null
  );
  const hasExpectedProject =
    projectPath !== undefined &&
    projectPath !== null &&
    String(projectPath).trim() !== "";
  const expectedCommonPromise: Promise<string | null> =
    hasExpectedProject &&
    typeof projectPath === "string" &&
    !hasNul(projectPath)
      ? gitCommonDirReal(path.resolve(expandHome(projectPath))).catch(
          () => null
        )
      : Promise.resolve(null);

  const { realCommonDir, realGitDir } = await targetDirsPromise;
  if (!realCommonDir) refuse(400, "Could not resolve owning git repository");

  if (
    !realGitDir ||
    normalizeWorktreePath(realGitDir) ===
      normalizeWorktreePath(realCommonDir) ||
    path
      .relative(realCommonDir, realGitDir)
      .split(path.sep)[0]
      ?.toLowerCase() !== "worktrees"
  ) {
    refuse(400, "Target is not a linked worktree of this repository");
  }

  // Record's repository_path and optional caller projectPath must match common dir.
  const recordCommon = await recordCommonPromise;
  if (
    !recordCommon ||
    normalizeWorktreePath(recordCommon) !== normalizeWorktreePath(realCommonDir)
  ) {
    refuse(409, "Worktree ownership record names a different repository");
  }
  if (hasExpectedProject) {
    const expectedCommon = await expectedCommonPromise;
    if (
      !expectedCommon ||
      normalizeWorktreePath(expectedCommon) !==
        normalizeWorktreePath(realCommonDir)
    ) {
      refuse(400, "Worktree does not belong to the expected repository");
    }
  }

  // Current git worktree registration (fail closed on git error, never cached).
  const { stdout: listOut } = await runGit(
    realCommonDir,
    ["worktree", "list", "--porcelain"],
    10000
  ).catch(() =>
    refuse(409, "Could not read current git worktree registrations")
  );
  const entries = parsePorcelain(listOut);
  const canonicalKey = normalizeWorktreePath(canonicalTarget);
  const matching = entries.filter(
    (w) =>
      normalizeWorktreePath(w.path) === canonicalKey ||
      normalizeWorktreePath(
        (() => {
          try {
            return fs.realpathSync(w.path);
          } catch {
            return w.path;
          }
        })()
      ) === canonicalKey
  );
  if (matching.length !== 1) {
    refuse(409, "Path is not currently registered as a single git worktree");
  }
  const entry = matching[0];
  if (entry.bare || entry.prunable) {
    refuse(409, "Worktree registration is bare or stale (prunable)");
  }
  if (entry.locked) {
    refuse(409, "Worktree is locked with git worktree lock");
  }
  const mainEntry = entries.find((w) => !w.bare);
  if (!mainEntry) refuse(409, "Repository has no main worktree");
  const mainPath = fs.existsSync(mainEntry.path)
    ? mainEntry.path
    : realCommonDir;
  if (normalizeWorktreePath(mainPath) === canonicalKey) {
    refuse(400, "Refusing to remove the main repository checkout");
  }

  if (isInsideOrEqual(path.resolve(process.cwd()), canonicalTarget)) {
    refuse(409, "Server process working directory is inside this worktree");
  }

  // Run independent read-only prechecks concurrently, then assert each outcome
  // in the original order (TOCTOU guards and refusal precedence unchanged).
  const statusPromise = runGit(
    canonicalTarget,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored"],
    30000
  ).catch(() => null);
  const linksPromise = assertTreeHasNoNestedOrEscapingLinks(
    canonicalTarget
  ).then(
    () => ({ ok: true as const }),
    (error: unknown) => ({ ok: false as const, error })
  );
  const branchRefPromise = runGit(
    canonicalTarget,
    ["symbolic-ref", "-q", "HEAD"],
    5000
  ).catch(() => ({ stdout: "" }));
  const headOutPromise = runGit(
    canonicalTarget,
    ["rev-parse", "--verify", "HEAD"],
    5000
  ).catch(() => ({ stdout: "" }));
  const defaultBranchPromise = getDefaultBranch(mainPath).catch(() => "");

  // Dirty, untracked, or ignored content -> refuse (never --force, never rm).
  const statusOut = await statusPromise;
  if (!statusOut) refuse(409, "Could not verify worktree cleanliness with git");
  if (statusOut.stdout.length > 0) {
    refuse(409, "Worktree has modified, untracked, or ignored files");
  }

  const linksResult = await linksPromise;
  if (!linksResult.ok) throw linksResult.error;

  // Must be on a branch whose HEAD is merged into a base branch (not ahead/unmerged).
  const branchRef = (await branchRefPromise).stdout.trim();
  if (
    !branchRef.startsWith("refs/heads/") ||
    branchRef.length <= 11 ||
    hasNul(branchRef)
  ) {
    refuse(
      409,
      "Worktree HEAD is detached or unborn; merged state cannot be proven"
    );
  }
  const branchName = branchRef.slice(11);
  if (!branchName || branchName.startsWith("-")) {
    refuse(409, "Worktree branch name is unsafe");
  }

  const headOut = await headOutPromise;
  const headSha = headOut.stdout.trim().toLowerCase();
  if (!/^[0-9a-f]{40,64}$/.test(headSha)) {
    refuse(409, "Could not resolve worktree HEAD commit");
  }

  const defaultBranch = await defaultBranchPromise;
  const baseNames = [defaultBranch, "main", "master"].filter(
    (b) => b && !b.startsWith("-") && b !== branchName && !hasNul(b)
  );
  const baseRefs = new Set<string>();
  for (const b of baseNames) {
    baseRefs.add(`refs/heads/${b}`);
    baseRefs.add(`refs/remotes/origin/${b}`);
  }
  const baseShas = (
    await Promise.all(
      [...baseRefs].map(async (ref) => {
        const out = await runGit(
          mainPath,
          ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
          5000
        ).catch(() => ({ stdout: "" }));
        const sha = out.stdout.trim().toLowerCase();
        return /^[0-9a-f]{40,64}$/.test(sha) ? sha : null;
      })
    )
  ).filter((sha): sha is string => sha !== null);
  if (baseShas.length === 0) {
    refuse(409, "Could not resolve a base branch to prove commits are merged");
  }

  let merged = false;
  for (const baseSha of baseShas) {
    try {
      await runGit(
        mainPath,
        ["merge-base", "--is-ancestor", headSha, baseSha],
        10000
      );
      merged = true;
      break;
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 1) {
        refuse(
          409,
          "Could not prove worktree branch is merged into a base branch"
        );
      }
    }
  }
  if (!merged) {
    refuse(
      409,
      "Worktree branch has ahead/unmerged commits relative to the base branch"
    );
  }

  return {
    canonicalPath: canonicalTarget,
    branchName,
    repoCwd: mainPath,
    recordId: record.id,
    canDeleteBranch: branchName.startsWith("feature/"),
  };
}

/**
 * Read-only safety precheck for explicit worktree removal: runs the exact same
 * ownership, canonical-path, git registration, cleanliness, link, and merged-HEAD
 * checks as deleteWorktree, WITHOUT the session-occupancy refusal and without
 * mutating git, disk, or sessions. Callers removing an in-use worktree run this
 * BEFORE stopping/deleting referencing sessions so unsafe worktrees refuse while
 * every session is still intact; deleteWorktree revalidates everything again and
 * refuses if any session still references it right before `git worktree remove`.
 */
export async function precheckWorktreeRemoval(
  worktreePath: string,
  projectPath?: string,
  db?: Database.Database
): Promise<void> {
  await assertRemovableWorktree({
    worktreePath,
    projectPath,
    db: resolveHandle(db),
  });
}

/**
 * Explicitly remove ONE verified Stoa-owned (owned=1) worktree via non-force
 * `git worktree remove` after full safety revalidation. Never `--force`, never
 * recursive fs.rm, never implicit (requires options.confirm === true and
 * options.confirmation === worktreePath).
 */
export interface DeleteWorktreeResult {
  branchDeleted: boolean;
  /** Present when the worktree was removed but branch deletion failed. */
  warning?: string;
}

export async function deleteWorktree(
  worktreePath: string,
  projectPath?: string,
  deleteBranch = false,
  options?: WorktreeRemovalConfirmation
): Promise<DeleteWorktreeResult> {
  if (!options || options.confirm !== true) {
    refuse(400, "Explicit confirmation is required to remove a worktree");
  }
  if (
    typeof options.confirmation !== "string" ||
    options.confirmation.length === 0 ||
    options.confirmation !== worktreePath
  ) {
    refuse(400, "confirmation must exactly match worktreePath");
  }

  const database = resolveHandle(options.db);
  const target = await assertRemovableWorktree({
    worktreePath,
    projectPath,
    db: database,
  });

  // Final occupancy re-check right before removal (closes session attach race).
  const sessionRows = getStmt(
    database,
    "SELECT * FROM sessions"
  ).all() as Array<{
    worktree_id?: string | null;
    worktree_path?: string | null;
    working_directory?: string | null;
    current_directory?: string | null;
  }>;
  const targetKey = normalizeWorktreePath(target.canonicalPath);
  const stillUsed = sessionRows.some(
    (s) =>
      s.worktree_id === target.recordId ||
      [s.worktree_path, s.working_directory, s.current_directory].some((p) => {
        if (!p) return false;
        const k = normalizeWorktreePath(p);
        return k === targetKey || k.startsWith(targetKey + path.sep);
      })
  );
  if (stillUsed) {
    refuse(409, "Worktree is in use by a session");
  }

  try {
    await runGit(
      target.repoCwd,
      ["worktree", "remove", "--", target.canonicalPath],
      30000
    );
  } catch (error) {
    refuse(
      409,
      `git worktree remove refused or failed (worktree kept): ${
        error instanceof Error ? error.message : String(error)
      }`
    );
  }
  if (fs.existsSync(target.canonicalPath)) {
    refuse(409, "Worktree directory is still present after git removal");
  }

  try {
    await runGit(target.repoCwd, ["worktree", "prune"], 10000);
  } catch {
    // Best-effort stale metadata cleanup; never touches directories.
  }

  // Remove only the DB row (sessions.worktree_id FK ON DELETE SET NULL).
  deleteWorktreeRecord(target.recordId, database);

  // Branch deletion only for Stoa-created feature/* branches via non-force `-d`.
  // The worktree itself is already gone, so report branch outcome explicitly.
  if (deleteBranch && target.canDeleteBranch) {
    try {
      await runGit(
        target.repoCwd,
        ["branch", "-d", "--", target.branchName],
        10000
      );
      return { branchDeleted: true };
    } catch (error) {
      return {
        branchDeleted: false,
        warning: `Worktree removed, but branch ${target.branchName} was kept: ${
          error instanceof Error ? error.message : String(error)
        }`,
      };
    }
  }
  return { branchDeleted: false };
}
