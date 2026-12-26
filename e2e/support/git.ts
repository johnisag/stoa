import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export interface GitRunnerOptions {
  hooksDir: string;
  globalConfigPath: string;
}

export interface TempGitRepo {
  dir: string;
  git: (args: string[]) => string;
  currentBranch: () => string;
}

/**
 * Canonical realpath for cross-platform path comparisons (Windows 8.3 short
 * names, junctions/symlinks, drive-letter casing).
 */
export function canonicalPath(target: string): string {
  return fs.realpathSync.native(target);
}

export function samePath(a: string, b: string): boolean {
  const ca = canonicalPath(a).replace(/[\\/]+$/, "");
  const cb = canonicalPath(b).replace(/[\\/]+$/, "");
  return process.platform === "win32"
    ? ca.toLowerCase() === cb.toLowerCase()
    : ca === cb;
}

export function isInsideOrEqual(child: string, root: string): boolean {
  const rel = path.relative(canonicalPath(root), canonicalPath(child));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

export function isLexicallyInside(child: string, root: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(child));
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))
  );
}

/**
 * Run git with an argv array and NO shell. Hooks are disabled via both isolated
 * global config and an explicit empty core.hooksPath so host/repo hooks never
 * execute during fixture setup or assertions.
 */
export function runGitRaw(
  cwd: string,
  args: string[],
  opts: GitRunnerOptions
): string {
  const gitArgs = [
    "-c",
    `core.hooksPath=${opts.hooksDir}`,
    "-c",
    "commit.gpgsign=false",
    "-c",
    "core.autocrlf=false",
    ...args,
  ];
  return execFileSync("git", gitArgs, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    timeout: 30_000,
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: opts.globalConfigPath,
    },
  });
}

/**
 * Create a real Git repository on branch `main` in an isolated temp directory
 * with a committed baseline and a `.gitignore` ignoring `.env` and
 * `node_modules/` (used by worktree ignored-file safety canaries).
 */
export function createTempGitRepo(
  rootDir: string,
  name: string,
  opts: GitRunnerOptions
): TempGitRepo {
  const dir = path.join(rootDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const git = (args: string[]) => runGitRaw(dir, args, opts);

  git(["init", "-b", "main"]);
  git(["config", "user.name", "Stoa E2E Fixture"]);
  git(["config", "user.email", "stoa-e2e@example.invalid"]);
  git(["config", "commit.gpgsign", "false"]);
  git(["config", "core.autocrlf", "false"]);
  git(["config", "core.hooksPath", opts.hooksDir]);

  fs.writeFileSync(
    path.join(dir, ".gitignore"),
    "node_modules/\n.env\n",
    "utf8"
  );
  fs.writeFileSync(
    path.join(dir, "README.md"),
    `# ${name} fixture\n\ninitial readme line\n`,
    "utf8"
  );
  fs.writeFileSync(path.join(dir, ".env.example"), "EXAMPLE_ONLY=1\n", "utf8");
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "src", "app.ts"),
    'export const value = "initial-app-value";\n',
    "utf8"
  );

  git(["add", "-A"]);
  git(["commit", "-m", "initial fixture commit"]);

  return {
    dir,
    git,
    currentBranch: () => git(["branch", "--show-current"]).trim(),
  };
}
