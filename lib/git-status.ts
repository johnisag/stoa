import {
  execFileSync,
  type ExecFileSyncOptionsWithStringEncoding,
} from "child_process";
import { realpathSync, statSync, unlinkSync } from "fs";
import { dirname, isAbsolute, relative, resolve, sep } from "path";
import { expandHome, isWindows } from "./platform";

const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_MAX_BUFFER = 20 * 1024 * 1024;

/**
 * Expand ~ to home directory in paths
 */
export function expandPath(path: string): string {
  return expandHome(path);
}

/**
 * Run a git command via execFileSync (no shell) with an argument array.
 * Non-zero exits throw (execFileSync contract) — callers never report success
 * for a failed git command.
 */
function git(
  args: string[],
  cwd: string,
  opts: { timeout?: number; maxBuffer?: number } = {}
): string {
  const options: ExecFileSyncOptionsWithStringEncoding = {
    cwd,
    encoding: "utf-8",
    // Windows: don't let each short-lived git child allocate a visible console
    // (a flashing conhost.exe). No-op on POSIX.
    windowsHide: isWindows,
    stdio: "pipe",
    timeout: opts.timeout ?? DEFAULT_TIMEOUT,
    maxBuffer: opts.maxBuffer ?? DEFAULT_MAX_BUFFER,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  };
  return execFileSync("git", args, options);
}

export type FileStatus =
  | "modified"
  | "added"
  | "deleted"
  | "renamed"
  | "copied"
  | "untracked"
  | "unmerged";

export interface GitFile {
  path: string;
  status: FileStatus;
  staged: boolean;
  oldPath?: string; // For renamed files
}

export interface GitStatus {
  branch: string;
  ahead: number;
  behind: number;
  staged: GitFile[];
  unstaged: GitFile[];
  untracked: GitFile[];
  /**
   * When this directory is a LINKED git worktree, uncommitted changes that live
   * in the base/main worktree instead (or null). Lets the UI warn when an agent
   * edited the base checkout rather than the worktree it was given.
   */
  baseWorktree?: { path: string; branch: string | null; count: number } | null;
}

export interface WorktreeInfo {
  path: string;
  branch: string | null;
  bare: boolean;
}

/**
 * Parse `git worktree list --porcelain`. Entries are blank-line separated; the
 * first entry is the main worktree. Pure (no I/O) so it's unit-testable.
 */
export function parseWorktreeList(output: string): WorktreeInfo[] {
  const entries: WorktreeInfo[] = [];
  let cur: WorktreeInfo | null = null;
  const flush = () => {
    if (cur) entries.push(cur);
    cur = null;
  };
  for (const raw of output.split("\n")) {
    const line = raw.replace(/\r$/, "");
    if (line === "") {
      flush();
    } else if (line.startsWith("worktree ")) {
      flush();
      cur = { path: line.slice("worktree ".length), branch: null, bare: false };
    } else if (!cur) {
      continue;
    } else if (line === "bare") {
      cur.bare = true;
    } else if (line === "detached") {
      cur.branch = null;
    } else if (line.startsWith("branch ")) {
      cur.branch = line.slice("branch ".length).replace(/^refs\/heads\//, "");
    }
  }
  flush();
  return entries;
}

/** Normalize a path for comparison (forward slashes, no trailing sep, folded on Windows). */
function normalizePathForCompare(p: string): string {
  const n = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return isWindows ? n.toLowerCase() : n;
}

/**
 * Given a parsed worktree list and the current directory, return the BASE/main
 * worktree iff `workingDir` is a *different*, linked worktree — else null (no
 * linked worktrees, or `workingDir` already IS the main). Pure (no I/O), so the
 * path-comparison + main-detection logic is unit-testable.
 */
export function findBaseWorktree(
  list: WorktreeInfo[],
  workingDir: string
): WorktreeInfo | null {
  if (list.length < 2) return null; // only the main worktree exists
  const main = list.find((w) => !w.bare); // `git worktree list` puts main first
  if (!main) return null;
  if (
    normalizePathForCompare(main.path) === normalizePathForCompare(workingDir)
  ) {
    return null; // the current dir IS the main worktree — nothing to flag
  }
  return main;
}

/**
 * If `workingDir` is a LINKED worktree, return the base/main worktree's path,
 * branch, and uncommitted-change count; null otherwise (incl. when it IS the
 * main worktree). Used to flag changes that landed in the base checkout.
 */
export function getWorktreeBaseChanges(
  workingDir: string
): { path: string; branch: string | null; count: number } | null {
  const cwd = expandHome(workingDir);
  let list: WorktreeInfo[];
  try {
    list = parseWorktreeList(git(["worktree", "list", "--porcelain"], cwd));
  } catch {
    return null;
  }
  const main = findBaseWorktree(list, cwd);
  if (!main) return null;
  try {
    const st = getGitStatus(main.path);
    const count = st.staged.length + st.unstaged.length + st.untracked.length;
    return { path: main.path, branch: main.branch, count };
  } catch {
    return null;
  }
}

function isUnmergedCode(indexStatus: string, workTreeStatus: string): boolean {
  return (
    indexStatus === "U" ||
    workTreeStatus === "U" ||
    (indexStatus === "A" && workTreeStatus === "A") ||
    (indexStatus === "D" && workTreeStatus === "D")
  );
}

/**
 * Parse `git status --porcelain=v1 -z` for ONE checkout (its own index, working
 * tree and HEAD — a linked worktree never mixes in another worktree's entries).
 * `-z` leaves paths unquoted and NUL-delimited, so spaces, non-ASCII, ` -> ` and
 * newlines in filenames are preserved exactly.
 */
export function getGitStatus(workingDir: string): GitStatus {
  const cwd = expandHome(workingDir);
  try {
    const branchOutput = git(["branch", "--show-current"], cwd).trim();

    // Get ahead/behind counts (upstream...HEAD: left = behind, right = ahead)
    let ahead = 0;
    let behind = 0;
    try {
      const trackingOutput = git(
        ["rev-list", "--left-right", "--count", "@{upstream}...HEAD"],
        cwd
      ).trim();
      const [b, a] = trackingOutput.split(/\s+/).map(Number);
      ahead = a || 0;
      behind = b || 0;
    } catch {
      // No upstream configured — leaves ahead/behind at 0.
    }

    const statusOutput = git(["status", "--porcelain=v1", "-z"], cwd);

    const staged: GitFile[] = [];
    const unstaged: GitFile[] = [];
    const untracked: GitFile[] = [];

    const records = statusOutput.split("\0");
    for (let i = 0; i < records.length; i++) {
      const entry = records[i];
      if (!entry || entry.length < 3) continue;

      const indexStatus = entry[0];
      const workTreeStatus = entry[1];
      const filePath = entry.slice(3);

      // In -z mode a rename/copy record is `XY <new>\0<old>\0`.
      let oldPath: string | undefined;
      if (
        indexStatus === "R" ||
        indexStatus === "C" ||
        workTreeStatus === "R" ||
        workTreeStatus === "C"
      ) {
        oldPath = records[++i];
      }

      // Untracked files
      if (indexStatus === "?" && workTreeStatus === "?") {
        untracked.push({ path: filePath, status: "untracked", staged: false });
        continue;
      }

      if (isUnmergedCode(indexStatus, workTreeStatus)) {
        unstaged.push({
          path: filePath,
          status: "unmerged",
          staged: false,
        });
        continue;
      }

      // Staged changes (index status)
      if (indexStatus !== " " && indexStatus !== "?") {
        staged.push({
          path: filePath,
          oldPath:
            indexStatus === "R" || indexStatus === "C" ? oldPath : undefined,
          status: parseStatus(indexStatus),
          staged: true,
        });
      }

      // Unstaged changes (work tree status)
      if (workTreeStatus !== " " && workTreeStatus !== "?") {
        unstaged.push({
          path: filePath,
          oldPath:
            workTreeStatus === "R" || workTreeStatus === "C"
              ? oldPath
              : undefined,
          status: parseStatus(workTreeStatus),
          staged: false,
        });
      }
    }

    return {
      branch: branchOutput || "HEAD",
      ahead,
      behind,
      staged,
      unstaged,
      untracked,
    };
  } catch (error) {
    throw new Error(
      `Failed to get git status: ${error instanceof Error ? error.message : "Unknown error"}`
    );
  }
}

function parseStatus(char: string): FileStatus {
  switch (char) {
    case "M":
      return "modified";
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "U":
      return "unmerged";
    default:
      return "modified";
  }
}

function assertPathArgument(filePath: string): void {
  if (
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    filePath.includes("\0")
  ) {
    throw new Error("Invalid file path");
  }
}

/**
 * Get diff for a specific file (staged vs unstaged) in this checkout.
 * Throws on a failing git command rather than fabricating an empty diff.
 */
export function getFileDiff(
  workingDir: string,
  filePath: string,
  staged: boolean
): string {
  assertPathArgument(filePath);
  const root = resolve(workingDir);
  const target = resolve(root, filePath);
  if (!isContainedPath(target, root)) {
    throw new Error("Refusing to diff a path outside the repository");
  }
  const args = ["diff", ...(staged ? ["--staged"] : []), "--", filePath];
  return git(args, workingDir);
}

function relativeInside(target: string, root: string): string | null {
  const norm = (p: string) => {
    const r = resolve(p);
    return isWindows ? r.toLowerCase() : r;
  };
  const rel = relative(norm(root), norm(target));
  if (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) {
    return rel;
  }
  return null;
}

function isContainedPath(target: string, root: string): boolean {
  const rel = relativeInside(target, root);
  return rel !== null && rel !== "";
}

/**
 * Stage a file (pathspec always follows `--`)
 */
export function stageFile(workingDir: string, filePath: string): void {
  assertPathArgument(filePath);
  git(["add", "--", filePath], expandHome(workingDir));
}

/**
 * Stage all files in this checkout
 */
export function stageAll(workingDir: string): void {
  git(["add", "-A"], expandHome(workingDir));
}

/**
 * Unstage a file
 */
export function unstageFile(workingDir: string, filePath: string): void {
  assertPathArgument(filePath);
  git(["reset", "HEAD", "--", filePath], expandHome(workingDir));
}

/**
 * Unstage all files in this checkout
 */
export function unstageAll(workingDir: string): void {
  git(["reset", "HEAD"], expandHome(workingDir));
}

/**
 * Discard changes to ONE explicit file (checkout for tracked, unlink for
 * untracked). Refuses paths outside the checkout, the checkout root itself,
 * directories, pathspec globs/magic, and symlinked-parent escapes.
 */
export function discardChanges(workingDir: string, filePath: string): void {
  if (
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    filePath.includes("\0") ||
    filePath.endsWith("/") ||
    filePath.endsWith("\\")
  ) {
    throw new Error("Refusing to discard a path outside the repository");
  }

  // Literal single file only: never let git expand globs or pathspec magic into
  // a multi-file checkout, and never treat "." (the checkout root) as a file.
  if (
    /[*?[]/.test(filePath) ||
    filePath.startsWith(":(") ||
    filePath.startsWith("!:")
  ) {
    throw new Error(
      "Refusing to discard a non-literal path; specify a single file"
    );
  }

  // Containment guard: `filePath` must resolve to a path strictly INSIDE the
  // checkout. `target !== root` refuses "." / root itself.
  const root = resolve(workingDir);
  const target = resolve(root, filePath);
  if (!isContainedPath(target, root)) {
    throw new Error("Refusing to discard a path outside the repository");
  }

  // Refuse directories when present on disk (a tracked directory pathspec would
  // otherwise discard every file beneath it).
  try {
    if (statSync(target).isDirectory()) {
      throw new Error(
        "Refusing to discard a directory; specify a single file path"
      );
    }
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Refusing to discard")) {
      throw err;
    }
    // Missing on disk (e.g. a deleted tracked file) — git probe below decides.
  }

  // Check if file is tracked by git (`--` so a leading-dash filename is a
  // literal pathspec, never a git option that would misroute it to unlink).
  let tracked = false;
  try {
    git(["ls-files", "--error-unmatch", "--", filePath], workingDir);
    tracked = true;
  } catch {
    tracked = false;
  }

  if (tracked) {
    // Tracked file - restore worktree from index. A non-zero checkout exit
    // throws here and is NEVER misreported as a successful discard.
    git(["checkout", "--", filePath], workingDir);
    return;
  }

  // Untracked file - delete it. Verify its real parent directory is still inside
  // the checkout's real root so a symlinked/junction parent cannot redirect
  // unlink() to an external file. (Checks the parent, not the leaf, so unlinking
  // a symlink itself is allowed.)
  try {
    const realRoot = realpathSync(root);
    const realParent = realpathSync(dirname(target));
    if (relativeInside(realParent, realRoot) === null) {
      throw new Error("Refusing to discard a path outside the repository");
    }
  } catch (err) {
    if (
      err instanceof Error &&
      err.message.includes("outside the repository")
    ) {
      throw err;
    }
    // Parent missing on disk — unlinkSync below fails honestly if target exists.
  }
  unlinkSync(target);
}

/**
 * Check if directory is a git repository
 */
export function isGitRepo(workingDir: string): boolean {
  try {
    git(["rev-parse", "--git-dir"], expandHome(workingDir));
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve one branch/ref to the exact commit Stoa will authorize. Returning null
 * keeps callers fail-closed when Git is unavailable or the ref is
 * malformed/missing. `--end-of-options` prevents an option-shaped ref from being
 * interpreted as Git argv even though the process itself is spawned without a
 * shell.
 */
export function resolveGitCommit(
  workingDir: string,
  ref: string
): string | null {
  if (!ref || ref.startsWith("-") || ref.includes("\0") || /[\r\n]/.test(ref)) {
    return null;
  }
  try {
    const sha = git(
      [
        "rev-parse",
        "--verify",
        "--quiet",
        "--end-of-options",
        `${ref}^{commit}`,
      ],
      expandHome(workingDir)
    )
      .trim()
      .toLowerCase();
    return /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

/**
 * Get the root of the git repository
 */
export function getGitRoot(workingDir: string): string {
  try {
    return git(["rev-parse", "--show-toplevel"], workingDir).trim();
  } catch {
    return workingDir;
  }
}

/**
 * Check if on main/master branch
 */
export function isMainBranch(workingDir: string): boolean {
  try {
    const branch = git(
      ["branch", "--show-current"],
      expandHome(workingDir)
    ).trim();
    return branch === "main" || branch === "master";
  } catch {
    return false;
  }
}

/**
 * Conservative git branch-name validation. Rejects an option-shaped name (leading
 * `-`), whitespace/control chars, `..`, leading/trailing dots or slashes,
 * `.lock` components, `@{`, and git's forbidden chars (`~^:?*[` + backslash).
 * Pure — unit-testable.
 */
export function isValidBranchName(name: string): boolean {
  if (!name || name.startsWith("-")) return false;
  if (
    name.startsWith(".") ||
    name.startsWith("/") ||
    name.endsWith(".") ||
    name.endsWith("/") ||
    name.includes("..") ||
    name.includes("//") ||
    name.includes("/.") ||
    name.includes("@{") ||
    name.split("/").some((part) => part.endsWith(".lock"))
  ) {
    return false;
  }

  return !/[\x00-\x20~^:?*[\\]/.test(name);
}

/**
 * Create a new branch and switch to it
 */
export function createBranch(workingDir: string, branchName: string): void {
  if (typeof branchName !== "string" || !isValidBranchName(branchName)) {
    throw new Error(`Invalid branch name: ${String(branchName)}`);
  }
  git(["checkout", "-b", branchName], expandHome(workingDir));
}

/**
 * Commit staged changes in this checkout
 */
export function commit(workingDir: string, message: string): string {
  if (
    typeof message !== "string" ||
    !message.trim() ||
    message.includes("\0")
  ) {
    throw new Error("Commit message is required");
  }
  return git(["commit", "-m", message], expandHome(workingDir));
}

/**
 * Push current branch to remote
 */
export function push(workingDir: string, setUpstream = false): string {
  const cwd = expandHome(workingDir);
  const branch = git(["branch", "--show-current"], cwd).trim();
  if (!branch || !isValidBranchName(branch)) {
    throw new Error(
      "Cannot push: detached HEAD or invalid current branch name"
    );
  }

  const args = setUpstream ? ["push", "-u", "origin", branch] : ["push"];
  return git(args, cwd, { timeout: 120_000 });
}

/**
 * Check if branch has upstream
 */
export function hasUpstream(workingDir: string): boolean {
  try {
    git(["rev-parse", "--abbrev-ref", "@{upstream}"], expandHome(workingDir));
    return true;
  } catch {
    return false;
  }
}

/**
 * Get remote URL
 */
export function getRemoteUrl(workingDir: string): string | null {
  try {
    return git(["remote", "get-url", "origin"], expandHome(workingDir)).trim();
  } catch {
    return null;
  }
}

/**
 * Get the default branch name (main or master)
 */
export function getDefaultBranch(workingDir: string): string {
  const resolvedWorkingDir = expandHome(workingDir);
  try {
    // Try to get from remote
    const output = git(
      ["symbolic-ref", "refs/remotes/origin/HEAD"],
      resolvedWorkingDir
    ).trim();
    return output
      .replace("refs/remotes/origin/", "")
      .replace("refs/heads/", "");
  } catch {
    for (const candidate of ["main", "master"]) {
      try {
        git(
          ["rev-parse", "--verify", "--quiet", "--end-of-options", candidate],
          resolvedWorkingDir
        );
        return candidate;
      } catch {
        // Try the next conventional default name.
      }
    }
    try {
      const current = git(
        ["branch", "--show-current"],
        resolvedWorkingDir
      ).trim();
      if (current) return current;
    } catch {
      // Fall through to the stable default below.
    }
    // No origin/HEAD configured — default label.
    return "main";
  }
}
