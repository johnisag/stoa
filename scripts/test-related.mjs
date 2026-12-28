#!/usr/bin/env node
// Run ONLY unit tests related to changed files — never the full suite or PTY.
//
// Usage:
//   npm run test:related                    # changed (staged+unstaged+untracked) files vs HEAD
//   npm run test:related -- <files...>      # explicit changed files
//   node scripts/test-related.mjs --dry-run [files...]  # print planned child argv (or NONE) as JSON lines
//
// Why not `vitest related`?
//  - Rebuilds Vite's SSR transform graph for every test module (~10–28s wall).
//  - Follows transitive imports into app/page.tsx and drags in giant <Home> suites.
//  - Misses tests that fs.readFileSync source strings instead of importing them.
//  - forceRerunTriggers (package.json, configs, setupFiles) silently run ALL specs.
// Here we compute a static import graph + source-text reference map in pure Node
// (~0.2s) and pass explicit test file paths to `vitest run --project unit` — a
// command that is never emitted with an empty test-file list.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const ROOT_DIR = path.resolve(path.dirname(SCRIPT_PATH), "..");

// Directories that contain unit-tested TypeScript/JS source code. Root configs
// (package.json, vitest.config.ts, tsconfig.json) are deliberately excluded.
const SOURCE_DIR_PREFIXES = [
  "app/",
  "components/",
  "contexts/",
  "data/",
  "hooks/",
  "lib/",
  "mcp/",
  "stores/",
];

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx"]);
const SCRIPT_EXTENSIONS = new Set([".js", ".mjs"]);
const UNIT_TEST_RE = /^test\/.*\.test\.tsx?$/;
const ALL_CODE_EXTS = [
  "",
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".json",
  ".css",
];

// Reuse the uppercase drive letter so Windows module identities stay single-instance.
function uppercaseDrive(p) {
  return /^[a-z]:/.test(p) ? p.charAt(0).toUpperCase() + p.slice(1) : p;
}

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
  if (p.endsWith(".d.ts") || p.endsWith(".d.mts")) return null;

  if (UNIT_TEST_RE.test(p)) {
    return { kind: "test", file: p };
  }

  if (p === "server.ts" || (segments[0] === "styles" && ext === ".css")) {
    return { kind: "source", file: p };
  }

  if (segments[0] === "scripts") {
    if (SCRIPT_EXTENSIONS.has(ext)) return { kind: "source", file: p };
    return null;
  }

  if (segments[0] === "app" && ext === ".css") {
    return { kind: "source", file: p };
  }

  if (
    SOURCE_EXTENSIONS.has(ext) &&
    (segments[0] === "test" ||
      SOURCE_DIR_PREFIXES.some((dir) => p.startsWith(dir)))
  ) {
    return { kind: "source", file: p };
  }

  return null;
}

function walkFiles(root, relDir, exts, out) {
  const abs = path.join(root, relDir);
  if (!existsSync(abs)) return out;
  let entries;
  try {
    entries = readdirSync(abs, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    if (
      entry.name === "node_modules" ||
      entry.name === ".git" ||
      entry.name.startsWith(".")
    ) {
      continue;
    }
    const rel = `${relDir}/${entry.name}`;
    if (entry.isDirectory()) walkFiles(root, rel, exts, out);
    else if (!exts || exts.includes(path.posix.extname(entry.name))) {
      out.push(rel);
    }
  }
  return out;
}

const IMPORT_RE =
  /(?:import|export)\s+(?:[^"']*?\s+from\s+)?["']([^"']+)["']|(?:import|require)\s*\(\s*["']([^"']+)["']\s*\)|vi\.(?:mock|doMock)\s*\(\s*["']([^"']+)["']/g;
const QUOTED_TOKEN_RE = /["'`]([^"'`\n]{1,90})["'`]/g;

/**
 * Build the static dependency graph in pure Node (~0.2s for the whole repo).
 * Exposed for tests via planRelatedTests's `graph` override.
 */
export function buildRepoGraph(root = ROOT_DIR) {
  const codeExts = new Set([
    ".ts",
    ".tsx",
    ".js",
    ".mjs",
    ".cjs",
    ".mts",
    ".cts",
  ]);
  const graphDirs = [
    ...SOURCE_DIR_PREFIXES.map((d) => d.slice(0, -1)),
    "test",
    "scripts",
    "styles",
  ];
  const codeFiles = graphDirs.flatMap((d) =>
    walkFiles(root, d, [...codeExts], [])
  );
  const literalPool = new Set(
    graphDirs.flatMap((d) =>
      walkFiles(root, d, [...ALL_CODE_EXTS.slice(1)], [])
    )
  );
  for (const extra of ["server.ts", "package.json"]) {
    if (existsSync(path.join(root, extra))) literalPool.add(extra);
  }
  codeFiles.push("server.ts");
  for (const extra of ["next.config.ts"]) {
    if (existsSync(path.join(root, extra))) codeFiles.push(extra);
  }
  const allCodeSet = new Set(
    codeFiles.filter((f) => existsSync(path.join(root, f)))
  );

  function resolveSpec(fromFile, spec) {
    let base;
    if (spec.startsWith("@/")) base = spec.slice(2);
    else if (spec.startsWith(".")) {
      base = path.posix.normalize(
        path.posix.join(path.posix.dirname(fromFile), spec)
      );
      if (base.startsWith("..")) return null;
    } else return null;
    for (const ext of ALL_CODE_EXTS) {
      if (allCodeSet.has(base + ext)) return base + ext;
    }
    return null;
  }

  function resolveRootRel(base) {
    for (const ext of ALL_CODE_EXTS) {
      if (literalPool.has(base + ext)) return base + ext;
    }
    return null;
  }

  const importers = new Map(); // sourceFile -> Set<importerFile>
  const literalReaders = new Map(); // sourceFile -> Set<testFile>

  const addEdge = (map, target, from) => {
    let set = map.get(target);
    if (!set) {
      set = new Set();
      map.set(target, set);
    }
    set.add(from);
  };

  const cleanSeg = (s) =>
    Boolean(s) &&
    !/[\s*?<>]/.test(s) &&
    !s.includes("://") &&
    !s.startsWith("node:");

  for (const f of allCodeSet) {
    let text;
    try {
      text = readFileSync(path.join(root, f), "utf8");
    } catch {
      continue;
    }

    const deps = new Set();
    for (const m of text.matchAll(IMPORT_RE)) {
      const spec = m[1] || m[2] || m[3];
      const r = spec && resolveSpec(f, spec);
      if (r) deps.add(r);
    }
    for (const d of deps) addEdge(importers, d, f);

    // Source-text reference edges only for test files (readFileSync/source()).
    if (UNIT_TEST_RE.test(f)) {
      const toks = [];
      for (const m of text.matchAll(QUOTED_TOKEN_RE)) {
        toks.push(m[1].replace(/\\/g, "/").trim());
      }
      const refs = new Set();
      for (let i = 0; i < toks.length; i++) {
        for (let k = 1; k <= 4 && i + k <= toks.length; k++) {
          const part = toks.slice(i, i + k);
          if (!part.every(cleanSeg)) continue;
          const joined = part.join("/");
          if (joined.startsWith("@/")) {
            const r = resolveRootRel(joined.slice(2));
            if (r) refs.add(r);
          } else if (joined.startsWith("./") || joined.startsWith("../")) {
            const base = path.posix.normalize(
              path.posix.join(path.posix.dirname(f), joined)
            );
            const r = base.startsWith("..") ? null : resolveRootRel(base);
            if (r) refs.add(r);
          } else if (!joined.startsWith("/") && !/^[A-Za-z]:/.test(joined)) {
            const r = resolveRootRel(joined);
            if (r) refs.add(r);
          }
        }
      }
      for (const r of refs) addEdge(literalReaders, r, f);
    }
  }

  return { importers, literalReaders };
}

let cachedGraph = null;
let cachedGraphRoot = null;
function getCachedGraph(root) {
  if (!cachedGraph || cachedGraphRoot !== root) {
    cachedGraph = buildRepoGraph(root);
    cachedGraphRoot = root;
  }
  return cachedGraph;
}

const MAX_IMPORT_HOPS = 2;
// Bounded safety check for server/lib spawn guards: this file walks lib/, app/api/,
// mcp/, and server.ts for windowsHide on process spawns via readdirSync.
const WINDOWS_HIDE_TEST = "test/windows-hide-coverage.test.ts";

/**
 * Pure planner: turn a list of changed file paths into bounded Vitest CLI argv
 * arrays of explicit unit test file paths. NEVER emits an unfiltered run.
 *
 * @param {string[]} changedPaths
 * @param {{ root?: string, graph?: { importers: Map<string, Set<string>>, literalReaders: Map<string, Set<string>> } }} [options]
 * @returns {{ sourceFiles: string[], testFiles: string[], relatedTestFiles: string[], commands: string[][] }}
 */
export function planRelatedTests(changedPaths, options = {}) {
  const root = uppercaseDrive(options.root || ROOT_DIR);
  const sourceSet = new Set();
  const directTestSet = new Set();

  for (const raw of Array.isArray(changedPaths) ? changedPaths : []) {
    const classified = classifyChangedFile(raw);
    if (!classified) continue;
    if (classified.kind === "test") directTestSet.add(classified.file);
    else sourceSet.add(classified.file);
  }

  const sourceFiles = [...sourceSet].sort();
  const testFiles = [...directTestSet].sort();

  if (sourceFiles.length === 0 && testFiles.length === 0) {
    return { sourceFiles, testFiles, relatedTestFiles: [], commands: [] };
  }

  const graph = options.graph || getCachedGraph(root);
  const relatedTestSet = new Set(testFiles);

  for (const src of sourceFiles) {
    // Bounded BFS (<= 2 import hops) through non-test source modules so a tiny
    // lib does not fan out through app/page.tsx into every <Home> suite.
    const bestDepth = new Map([[src, 0]]);
    const queue = [src];
    while (queue.length > 0) {
      const cur = queue.shift();
      const depth = bestDepth.get(cur);
      if (depth >= MAX_IMPORT_HOPS) continue;
      for (const importer of graph.importers.get(cur) || []) {
        if (UNIT_TEST_RE.test(importer)) {
          relatedTestSet.add(importer);
          continue;
        }
        if (importer.startsWith("test/")) continue;
        const nextDepth = depth + 1;
        const prev = bestDepth.get(importer);
        if (prev === undefined || nextDepth < prev) {
          bestDepth.set(importer, nextDepth);
          queue.push(importer);
        }
      }
    }

    // Direct source-text readers (fs.readFileSync / source() assertions).
    for (const testFile of graph.literalReaders.get(src) || []) {
      if (UNIT_TEST_RE.test(testFile)) relatedTestSet.add(testFile);
    }

    // Directory-walk spawn guard for server/API/lib code only (never UI).
    if (
      src === "server.ts" ||
      src.startsWith("app/api/") ||
      src.startsWith("mcp/") ||
      /^lib\/[^/]+\.ts$/.test(src)
    ) {
      relatedTestSet.add(WINDOWS_HIDE_TEST);
    }
  }

  const relatedTestFiles = [...relatedTestSet].sort();
  const commands = [];
  // Chunk explicit test paths so Windows argv length stays small; never emit a
  // command with zero test positionals (which would run the entire unit project).
  for (let i = 0; i < relatedTestFiles.length; i += 100) {
    commands.push([
      "run",
      "--project",
      "unit",
      "--passWithNoTests",
      ...relatedTestFiles.slice(i, i + 100),
    ]);
  }

  return { sourceFiles, testFiles, relatedTestFiles, commands };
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

function main(argv = process.argv.slice(2)) {
  const dryRun = argv.includes("--dry-run");
  const fileArgs = argv.filter((arg) => arg !== "--" && arg !== "--dry-run");

  const root = runGitSync(ROOT_DIR, ["rev-parse", "--show-toplevel"]).trim();
  const cwd = uppercaseDrive(root);
  const vitestEntry = path.join(cwd, "node_modules", "vitest", "vitest.mjs");

  const changed = fileArgs.length > 0 ? fileArgs : getChangedFiles(cwd);
  const plan = planRelatedTests(changed, { root: cwd });
  const childCommands = plan.commands.map((vitestArgs) => [
    process.execPath,
    vitestEntry,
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

  if (!existsSync(vitestEntry)) {
    console.error(`Vitest entry not found: ${vitestEntry}`);
    return 1;
  }

  for (const cmd of childCommands) {
    const result = spawnSync(cmd[0], cmd.slice(1), {
      cwd,
      stdio: "inherit",
      shell: false,
      windowsHide: true,
      timeout: 15 * 60 * 1000,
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
