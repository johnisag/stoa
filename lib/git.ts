/**
 * Git utilities for repository / worktree inspection and branch management.
 * All git invocations use structured argv via execFile (no shell).
 */

import { execFile } from "child_process";
import { promisify } from "util";
import * as path from "path";
import * as fs from "fs";
import { expandHome, isWindows } from "./platform";

const execFileAsync = promisify(execFile);

const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

/**
 * Run a git command via execFile (no shell) with an argument array.
 * Avoids shell quoting/redirection so it behaves identically across platforms.
 */
function git(
  cwd: string,
  args: string[],
  timeout: number,
  maxBuffer?: number,
  env?: Record<string, string>
): Promise<{ stdout: string; stderr: string }> {
  return execFileAsync("git", args, {
    cwd,
    timeout,
    shell: false,
    // Windows: suppress the per-call conhost.exe console flash. No-op on POSIX.
    windowsHide: isWindows,
    maxBuffer: maxBuffer ?? DEFAULT_MAX_BUFFER,
    // Merge onto process.env so extra vars (e.g. GIT_INDEX_FILE for a throwaway
    // index) don't drop PATH/HOME and break the git invocation.
    ...(env ? { env: { ...process.env, ...env } } : {}),
  });
}

// Shared shell-free git runner for other modules (e.g. lib/worktrees.ts) so all
// git invocation goes through one execFile seam — no shell quoting/redirects.
export { git as runGit };

function isUnsafeToken(value: string): boolean {
  return (
    !value ||
    value.startsWith("-") ||
    value.includes("\0") ||
    /[\r\n]/.test(value)
  );
}

/**
 * Check if a directory is a git repository
 */
export async function isGitRepo(dirPath: string): Promise<boolean> {
  try {
    const resolvedPath = expandHome(dirPath);
    await git(resolvedPath, ["rev-parse", "--git-dir"], 5000);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve the repository ROOT containing a path. Git's porcelain output (and
 * per-file pathspecs) are relative to this root regardless of the cwd git was
 * run from — so consumers anchoring file paths must use THIS, not the cwd.
 * Null when the path is not inside a work tree.
 *
 * Git prints the PHYSICAL (link-resolved) toplevel, e.g. `/private/var/...` on
 * macOS or a junction's target on Windows. The sandbox checks lexical paths
 * first, so the root is mapped back onto the caller's own spelling: the
 * ancestor of `dirPath` that IS the toplevel. A repo reached through a
 * symlink/junction alias keeps its alias.
 */
export async function getRepoRoot(dirPath: string): Promise<string | null> {
  try {
    const resolvedPath = path.resolve(expandHome(dirPath));
    const { stdout } = await git(
      resolvedPath,
      ["rev-parse", "--show-toplevel"],
      5000
    );
    const toplevel = stdout.trim();
    // Old git (< 2.25) prints nothing inside `.git`/bare repos — and
    // path.resolve("") would be the server's own cwd.
    if (!toplevel) return null;
    const realToplevel = await fs.promises.realpath(toplevel);
    for (let dir = resolvedPath; ; dir = path.dirname(dir)) {
      const realDir = await fs.promises.realpath(dir).catch(() => null);
      if (realDir === realToplevel) return dir;
      // No ancestor matches (the link sits inside the repo): fall back to
      // git's path, native separators.
      if (path.dirname(dir) === dir) return path.resolve(toplevel);
    }
  } catch {
    return null;
  }
}

/**
 * Get the current branch name ("HEAD" when detached)
 */
export async function getCurrentBranch(dirPath: string): Promise<string> {
  const resolvedPath = expandHome(dirPath);
  const { stdout } = await git(
    resolvedPath,
    ["rev-parse", "--abbrev-ref", "HEAD"],
    5000
  );
  return stdout.trim();
}

/**
 * Get the default branch (main or master)
 */
export async function getDefaultBranch(dirPath: string): Promise<string> {
  const resolvedPath = expandHome(dirPath);
  try {
    // Try to get the default branch from remote
    const { stdout } = await git(
      resolvedPath,
      ["symbolic-ref", "refs/remotes/origin/HEAD"],
      5000
    );
    const branch = stdout.trim().replace(/^refs\/remotes\/origin\//, "");
    if (branch) {
      return branch;
    }
  } catch {
    // Ignore
  }

  // Fallback: check if main or master exists
  try {
    await git(
      resolvedPath,
      ["rev-parse", "--verify", "--quiet", "--end-of-options", "main"],
      5000
    );
    return "main";
  } catch {
    try {
      await git(
        resolvedPath,
        ["rev-parse", "--verify", "--quiet", "--end-of-options", "master"],
        5000
      );
      return "master";
    } catch {
      // Return current branch as fallback
      return getCurrentBranch(resolvedPath);
    }
  }
}

/**
 * Parse an owner/name slug from a GitHub remote URL. Pure (testable without git).
 * Handles https (`https://github.com/owner/name(.git)`) and ssh
 * (`git@github.com:owner/name(.git)`, `ssh://git@github.com/owner/name`) forms;
 * returns null for non-GitHub or unparseable remotes so callers fall back to
 * manual entry.
 */
export function parseGitHubSlug(remoteUrl: string): string | null {
  const stripped = remoteUrl
    .trim()
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  if (!stripped) return null;
  // host can be reached as github.com/owner/name (https/ssh-url) or
  // github.com:owner/name (scp-like ssh). Anchor the host on a `//`, `@`, or
  // string-start boundary so look-alikes (e.g. evil-github.com) don't match.
  const m = stripped.match(/(?:^|\/\/|@)github\.com[/:]([^/]+)\/([^/]+)$/i);
  if (!m || !m[1] || !m[2]) return null;
  return `${m[1]}/${m[2]}`;
}

/**
 * Derive the GitHub owner/name slug for a local checkout from its origin remote.
 * Returns null when there's no origin or it isn't a GitHub remote (manual entry).
 */
export async function getRepoSlug(dirPath: string): Promise<string | null> {
  const resolvedPath = expandHome(dirPath);
  try {
    const { stdout } = await git(
      resolvedPath,
      ["remote", "get-url", "origin"],
      5000
    );
    return parseGitHubSlug(stdout);
  } catch {
    return null;
  }
}

/**
 * Get list of local branches
 */
export async function getBranches(dirPath: string): Promise<string[]> {
  const resolvedPath = expandHome(dirPath);
  const { stdout } = await git(
    resolvedPath,
    ["branch", "--format=%(refname:short)"],
    5000
  );
  return stdout
    .split("\n")
    .map((b) => b.trim())
    .filter((b) => b);
}

/**
 * Check if a branch/ref exists. Refuses option-shaped refs.
 */
export async function branchExists(
  dirPath: string,
  branchName: string
): Promise<boolean> {
  if (isUnsafeToken(branchName)) return false;
  const resolvedPath = expandHome(dirPath);
  try {
    await git(
      resolvedPath,
      ["rev-parse", "--verify", "--quiet", "--end-of-options", branchName],
      5000
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Get the repository name from path
 */
export function getRepoName(dirPath: string): string {
  const resolvedPath = expandHome(dirPath);
  return path.basename(resolvedPath);
}

/**
 * Slugify a string for use in branch names
 */
export function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 50);
}

/**
 * Generate a branch name from a feature description
 */
export function generateBranchName(feature: string): string {
  const slug = slugify(feature);
  return `feature/${slug}`;
}

/**
 * Check if a branch exists on remote
 */
export async function remoteBranchExists(
  dirPath: string,
  branchName: string
): Promise<boolean> {
  if (isUnsafeToken(branchName)) return false;
  const resolvedPath = expandHome(dirPath);
  try {
    const { stdout } = await git(
      resolvedPath,
      ["ls-remote", "--heads", "origin", branchName],
      10000
    );
    return stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/**
 * Rename a branch locally. Never touches the remote.
 */
export async function renameBranch(
  dirPath: string,
  oldBranchName: string,
  newBranchName: string
): Promise<void> {
  if (isUnsafeToken(oldBranchName) || isUnsafeToken(newBranchName)) {
    throw new Error("Invalid branch name");
  }
  const resolvedPath = expandHome(dirPath);

  try {
    await git(
      resolvedPath,
      ["branch", "-m", oldBranchName, newBranchName],
      10000
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to rename local branch: ${message}`);
  }
}

/**
 * Get git status summary (files changed, ahead/behind)
 */
export async function getGitStatus(dirPath: string): Promise<{
  staged: number;
  unstaged: number;
  untracked: number;
  ahead: number;
  behind: number;
}> {
  const resolvedPath = expandHome(dirPath);

  // Get file counts
  const { stdout: statusOutput } = await git(
    resolvedPath,
    ["status", "--porcelain=v1"],
    5000
  );

  const lines = statusOutput.trim().split("\n").filter(Boolean);
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;

  for (const line of lines) {
    const index = line[0];
    const worktree = line[1];
    if (index === "?" && worktree === "?") {
      untracked++;
    } else {
      if (index !== " " && index !== "?") staged++;
      if (worktree !== " " && worktree !== "?") unstaged++;
    }
  }

  // Get ahead/behind counts
  let ahead = 0;
  let behind = 0;
  try {
    const { stdout: aheadBehind } = await git(
      resolvedPath,
      ["rev-list", "--left-right", "--count", "HEAD...@{upstream}"],
      5000
    );
    const [a, b] = aheadBehind.trim().split(/\s+/);
    ahead = parseInt(a, 10) || 0;
    behind = parseInt(b, 10) || 0;
  } catch {
    // No upstream configured — leave ahead/behind at 0.
  }

  return { staged, unstaged, untracked, ahead, behind };
}
