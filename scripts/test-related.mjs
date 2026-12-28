#!/usr/bin/env node
// Run ONLY unit tests related to changed files — never the full suite or PTY.
//
// Usage:
//   npm run test:related                    # changed (staged+unstaged+untracked) files vs HEAD
//   npm run test:related -- <files...>      # explicit changed files
//   node scripts/test-related.mjs --dry-run [files...]  # print planned child argv (or NONE) as JSON lines

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(SCRIPT_PATH), "..");
const VITEST_ENTRY = path.join(
  ROOT_DIR,
  "node_modules",
  "vitest",
  "vitest.mjs"
);

// Only directories whose code has Vitest unit tests. Root configs such as
// vitest.config.ts and package.json are intentionally excluded: Vitest treats
// them as forceRerunTriggers and would run the ENTIRE unit project.
const SOURCE_DIR_PREFIXES = [
  "app/",
  "components/",
  "contexts/",
  "data/",
  "hooks/",
  "lib/",
  "stores/",
];

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);
const SCRIPT_EXTENSIONS = new Set([".js", ".mjs"]);
const UNIT_TEST_RE = /^test\/.*\.test\.tsx?$/;

/**
 * Normalize a changed path to a repo-relative POSIX path, or return null when
 * it is unsafe or cannot map to unit tests (docs, json configs, e2e specs, etc.).
 *
 * @param {unknown} rawPath
 * @returns {{ kind: "source" | "test", file: string } | null}
 */
export function classifyChangedFile(rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0) return null;
  if (rawPath.includes("\0")) return null;

  let p = rawPath.replace(/\\/g, "/");
  // Strip leading "./" segments before normalization.
  while (p.startsWith("./")) p = p.slice(2);
  if (p.length === 0 || p.startsWith("/") || /^[A-Za-z]:/.test(p)) return null;

  p = path.posix.normalize(p);
  if (p === ".." || p.startsWith("../") || p.startsWith("/")) return null;
  if (p.startsWith("-")) return null;

  const segments = p.split("/");
  if (
    segments.some((s) => s === ".." || s === "node_modules" || s === ".git")
  ) {
    return null;
  }

  const ext = path.posix.extname(p);
  const base = path.posix.basename(p);

  // Never map Playwright specs or files under e2e/ to Vitest.
  if (segments[0] === "e2e" || /\.spec\.[^.]+$/.test(base)) return null;
  // Declaration files have no runtime module graph of their own.
  if (p.endsWith(".d.ts") || p.endsWith(".d.mts")) return null;

  if (UNIT_TEST_RE.test(p)) {
    return { kind: "test", file: p };
  }

  if (segments[0] === "scripts") {
    if (SCRIPT_EXTENSIONS.has(ext)) return { kind: "source", file: p };
    return null;
  }

  if (SOURCE_EXTENSIONS.has(ext)) {
    if (
      segments[0] === "test" ||
      SOURCE_DIR_PREFIXES.some((dir) => p.startsWith(dir))
    ) {
      return { kind: "source", file: p };
    }
  }

  return null;
}

/**
 * Pure planner: turn a list of changed file paths into bounded Vitest CLI argv arrays.
 * Never produces an unfiltered `vitest run` and always pins `--project unit`.
 *
 * @param {string[]} changedPaths
 * @returns {{ sourceFiles: string[], testFiles: string[], commands: string[][] }}
 */
export function planRelatedTests(changedPaths) {
  const sourceSet = new Set();
  const testSet = new Set();

  for (const raw of Array.isArray(changedPaths) ? changedPaths : []) {
    const classified = classifyChangedFile(raw);
    if (!classified) continue;
    if (classified.kind === "test") testSet.add(classified.file);
    else sourceSet.add(classified.file);
  }

  const sourceFiles = [...sourceSet].sort();
  const testFiles = [...testSet].sort();

  /** @type {string[][]} */
  const commands = [];
  if (sourceFiles.length > 0) {
    // `vitest related` sets passWithNoTests by default; pass it explicitly so the
    // contract is visible in dry-run output.
    commands.push([
      "related",
      "--run",
      "--project",
      "unit",
      "--passWithNoTests",
      ...sourceFiles,
    ]);
  }
  if (testFiles.length > 0) {
    // passWithNoTests ensures changed PTY-only test files (excluded from the unit
    // project) or deleted test files exit 0 instead of failing with FilesNotFound.
    commands.push([
      "run",
      "--project",
      "unit",
      "--passWithNoTests",
      ...testFiles,
    ]);
  }

  return { sourceFiles, testFiles, commands };
}

/**
 * Collect staged + unstaged modified files against HEAD plus untracked files.
 * Uses NUL-delimited output so spaces/special characters in paths stay intact.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function getChangedFiles(root = ROOT_DIR) {
  const git = (args) =>
    execFileSync("git", args, {
      cwd: root,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });

  const trackedDiff = git([
    "diff",
    "--name-only",
    "--diff-filter=d",
    "-z",
    "HEAD",
    "--",
  ]);
  const untracked = git(["ls-files", "--others", "--exclude-standard", "-z"]);

  const files = [];
  for (const chunk of [trackedDiff, untracked]) {
    for (const entry of chunk.split("\0")) {
      if (!entry) continue;
      if (existsSync(path.join(root, entry))) files.push(entry);
    }
  }
  return files;
}

function runGitSync(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    shell: false,
    windowsHide: true,
  });
}

/**
 * Spawn Vitest with an exact argv array (no shell, no npx/.cmd shims) from the
 * uppercase-drive repo root so Windows module identities stay single-instance.
 */
function main(argv = process.argv.slice(2)) {
  const dryRun = argv.includes("--dry-run");
  const fileArgs = argv.filter((arg) => arg !== "--" && arg !== "--dry-run");

  const root = runGitSync(ROOT_DIR, ["rev-parse", "--show-toplevel"]).trim();
  // Normalize drive letter casing on Windows (git may report lowercase c:).
  const cwd =
    process.platform === "win32"
      ? root.charAt(0).toUpperCase() + root.slice(1)
      : root;

  const changed = fileArgs.length > 0 ? fileArgs : getChangedFiles(cwd);
  const plan = planRelatedTests(changed);

  const childCommands = plan.commands.map((vitestArgs) => [
    process.execPath,
    VITEST_ENTRY,
    ...vitestArgs,
  ]);

  if (dryRun) {
    if (childCommands.length === 0) {
      process.stdout.write("NONE\n");
    } else {
      for (const cmd of childCommands) {
        process.stdout.write(`${JSON.stringify(cmd)}\n`);
      }
    }
    return 0;
  }

  if (childCommands.length === 0) {
    console.log("No related unit tests to run.");
    return 0;
  }

  if (!existsSync(VITEST_ENTRY)) {
    console.error(`Vitest entry not found: ${VITEST_ENTRY}`);
    return 1;
  }

  for (const cmd of childCommands) {
    const result = spawnSync(cmd[0], cmd.slice(1), {
      cwd,
      stdio: "inherit",
      shell: false,
      windowsHide: true,
      timeout: 10 * 60 * 1000,
    });
    if (result.error) {
      console.error(`Failed to run Vitest: ${result.error.message}`);
      return 1;
    }
    if (result.status !== 0) {
      return result.status === null ? 1 : result.status;
    }
  }
  return 0;
}

const resolvedArgv1 = process.argv[1] ? path.resolve(process.argv[1]) : "";
const invokedAs =
  resolvedArgv1.length > 0 &&
  (process.platform === "win32"
    ? resolvedArgv1.toLowerCase() === SCRIPT_PATH.toLowerCase()
    : resolvedArgv1 === SCRIPT_PATH);

if (invokedAs) {
  process.exitCode = main();
}
