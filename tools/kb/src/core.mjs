// core.mjs — shared infrastructure: config load, frontmatter parse, corpus walk,
// git-tracked file enumeration, deterministic helpers, error classes.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { parseYaml, YamlError } from './yaml.mjs';

export const EXIT = { OK: 0, GATE: 1, USAGE: 2 };

export class UsageError extends Error {} // exit 2
/** Exit 1. `findings` holds every violation found, so a generator reports all of them, then fails once. */
export class GateError extends Error {
  constructor(message, findings = [message]) {
    super(message);
    this.findings = findings;
  }
}

export const CONFIG_NAME = 'kb.config.json';
// Until 0.4 the tool was called mkb. A project set up then keeps every name it has: this config file and
// its mkbCommand key, the copy in tools/mkb, the command that runs it (bin/mkb.mjs) and the two hooks.
// kb-kit reads and writes each where it finds it, and renames nothing in a project.
export const OLD_CONFIG_NAME = 'mkb.config.json';
// Generated indexes are BUILT into <docsRoot>/_gen by `kb gen` and ignored by
// git — never committed, so they can neither drift nor merge-conflict.
export const GEN_DIR = '_gen';
export const DEFAULT_PROJECTIONS = ['status-index', 'id-registry', 'xref-map', 'impact-map', 'sessions-index'];
// What kb-kit no longer has. doctor names these leftovers; `init --force` removes them.
// Config keys with no effect: KB-V2's manifest/snapshot keys, and agentOwnership of
// the removed agent-routing projection.
export const RETIRED_CONFIG_KEYS = ['manifest', 'snapshotFile', 'staleAfterDays', 'agentOwnership'];
// Projections that no longer exist -> the hint `check` prints when one is configured.
export const RETIRED_PROJECTIONS = new Map([
  ['readme', "'readme' was retired in KB-V3 (the KB README is static now)"],
  ['agent-routing', "'agent-routing' was removed from kb-kit"],
]);
// kit-owned files (project-relative) that kb-kit no longer ships.
export const RETIRED_FILES = ['templates/ci/gitlab-kb-gate.yml'];

/**
 * The config file this folder holds, under its current name or the one from before the rename; null
 * without one. Both at once is an error: kb-kit would have to guess which of them the project means
 * (an mkb that does not see kb.config.json writes mkb.config.json anew).
 */
export function configNameIn(dir) {
  const found = [CONFIG_NAME, OLD_CONFIG_NAME].filter((name) => fs.existsSync(path.join(dir, name)));
  if (found.length > 1) throw new UsageError(`${dir} holds both ${CONFIG_NAME} and ${OLD_CONFIG_NAME} — a project has one config. Where an mkb 0.4 did not see ${CONFIG_NAME} and set the project up again, it wrote ${OLD_CONFIG_NAME}, .claude/hooks/mkb-*.sh with their entries in .claude/settings.json, and maybe tools/mkb/: remove those`);
  return found[0] ?? null;
}

/**
 * The key that holds the project's command: kbCommand, or mkbCommand, its name until 0.4. A config holds
 * one of them; one that holds neither gets the key that goes with the file's name.
 */
export function commandKeyIn(raw, where) {
  if ('kbCommand' in raw && 'mkbCommand' in raw) throw new UsageError(`${where}: holds both 'kbCommand' and 'mkbCommand' — they are one setting under two names: keep one`);
  if ('kbCommand' in raw) return 'kbCommand';
  return 'mkbCommand' in raw || path.basename(where) === OLD_CONFIG_NAME ? 'mkbCommand' : 'kbCommand';
}

/** A config file's content. One that does not parse is a usage error, never "no config". */
export function readConfig(configPath) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    throw new UsageError(`${configPath}: invalid JSON — ${e.message}`);
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new UsageError(`${configPath}: must hold a JSON object`);
  return raw;
}

/** The project a folder without a config lies inside of, in the same repository; null when there is none. */
export function projectAbove(dir) {
  let d = path.resolve(dir);
  while (!fs.existsSync(path.join(d, '.git')) && path.dirname(d) !== d) {
    d = path.dirname(d);
    if (configNameIn(d)) return d;
  }
  return null;
}

/** Locate the config file by walking up from cwd. */
export function findConfig(startDir) {
  let dir = path.resolve(startDir);
  for (;;) {
    const name = configNameIn(dir);
    if (name) return path.join(dir, name);
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export function loadConfig(cwd) {
  const configPath = findConfig(cwd);
  if (!configPath) throw new UsageError(`no ${CONFIG_NAME} (or ${OLD_CONFIG_NAME}) found from ${cwd} upward — run init at the top of the project first`);
  const raw = readConfig(configPath);
  const root = path.dirname(configPath);
  const commandKey = commandKeyIn(raw, configPath);
  const cfg = {
    root,
    configPath,
    configName: path.basename(configPath),
    docsRoot: normalizeDocsRoot(raw.docsRoot ?? 'kb', configPath),
    vocab: raw.vocab ?? 'kb/_meta/vocab.json',
    baseline: raw.baseline ?? 'kb/_meta/baseline.json',
    conceptRegistry: raw.conceptRegistry ?? 'kb/_meta/concepts.yaml',
    projections: raw.projections ?? DEFAULT_PROJECTIONS.slice(),
    kbCommand: raw[commandKey] ?? 'node bin/kb.mjs',
    commandKey,
    // Optional: globs of files that some doc must cover (e.g. ingested material).
    requireCoverage: raw.requireCoverage ?? [],
    retiredKeys: RETIRED_CONFIG_KEYS.filter((k) => k in raw),
  };
  if (!Array.isArray(cfg.requireCoverage) || !cfg.requireCoverage.every((g) => typeof g === 'string' && g)) {
    throw new UsageError(`${configPath}: 'requireCoverage' must be an array of path globs`);
  }
  cfg.genDir = path.posix.join(cfg.docsRoot, GEN_DIR);
  return cfg;
}

/**
 * The docs root as one canonical relative path: 'docs/', './docs' and 'docs' are the same
 * root, so the .gitignore line and every path built from it agree. It must stay inside the project.
 */
export function normalizeDocsRoot(value, where = '--docs-root') {
  const v = String(value).replace(/\\/g, '/');
  const norm = path.posix.normalize(v).replace(/\/+$/, '');
  if (!v.trim() || norm === '.' || norm === '..' || norm.startsWith('../') || path.posix.isAbsolute(norm) || /^[A-Za-z]:/.test(norm)) {
    throw new UsageError(`${where}: docsRoot '${value}' must be a folder inside the project, such as kb or docs/kb`);
  }
  return norm;
}

/** A path as one shell word: quoted when it holds a space or another character the shell reads. */
export function shellWord(p) {
  return /^[A-Za-z0-9_./@%+=:,-]+$/.test(p) ? p : `"${p.replace(/(["\\$`])/g, '\\$1')}"`;
}

export function abs(cfg, rel) {
  return path.join(cfg.root, rel);
}

export function rel(cfg, absPath) {
  return path.relative(cfg.root, absPath).split(path.sep).join('/');
}

/**
 * Resolve the git hooks directory for a repo root, following git's own
 * semantics. Prefers `git rev-parse --git-path hooks` so that a custom
 * `core.hooksPath`, a linked worktree's shared .git, and the standard
 * `.git/hooks` directory are all honoured. Returns null when there is no
 * resolvable git dir (not a git repo) — callers skip hook installation
 * rather than crash.
 */
export function resolveGitHooksDir(root) {
  try {
    const out = execFileSync('git', ['-C', root, 'rev-parse', '--git-path', 'hooks'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (out) return path.isAbsolute(out) ? out : path.resolve(root, out);
  } catch {
    /* not a git repo, or git unavailable — fall through */
  }
  const dotGit = path.join(root, '.git');
  let st;
  try {
    st = fs.statSync(dotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return path.join(dotGit, 'hooks');
  try {
    const m = /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dotGit, 'utf8'));
    if (!m) return null;
    const gitDir = path.resolve(root, m[1]);
    const commonDirFile = path.join(gitDir, 'commondir');
    const base = fs.existsSync(commonDirFile) ? path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim()) : gitDir;
    return path.join(base, 'hooks');
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Frontmatter
// ---------------------------------------------------------------------------

/**
 * Parse YAML frontmatter from a markdown string.
 * Returns { fm: object|null, body: string, fmRaw: string|null }.
 */
export function parseFrontmatter(src, file) {
  if (!src.startsWith('---\n') && !src.startsWith('---\r\n')) return { fm: null, body: src, fmRaw: null };
  const end = src.indexOf('\n---', 3);
  if (end === -1) return { fm: null, body: src, fmRaw: null };
  const fmRaw = src.slice(src.indexOf('\n') + 1, end);
  const body = src.slice(src.indexOf('\n', end + 1) + 1);
  const fm = parseYaml(fmRaw, file, 1); // the frontmatter starts on the file's line 2
  if (Array.isArray(fm) || typeof fm !== 'object' || fm === null) {
    throw new YamlError('frontmatter must be a mapping', file, 1);
  }
  return { fm, body, fmRaw };
}

/** Parse a doc's frontmatter, returning null on any parse error (the frontmatter gate reports those). */
export function safeFrontmatter(cfg, file) {
  try {
    return parseFrontmatter(fs.readFileSync(abs(cfg, file), 'utf8'), file).fm;
  } catch {
    return null;
  }
}

/** Normalise a lifecycle status: case-fold + whitespace/underscore → hyphen. */
export function normalizeStatus(s) {
  return String(s ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
}

// ---------------------------------------------------------------------------

/**
 * Locale-independent code-point comparator. Generated output must be byte-identical
 * across machines; localeCompare depends on the process ICU locale (LC_ALL/LANG).
 */
export function codePointCompare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

// ---------------------------------------------------------------------------
// Corpus enumeration
// ---------------------------------------------------------------------------

// One git spawn per (root, base) per process: every gate and generator asks for
// the same list, and a spawn costs ~150ms on Windows. Nothing kb-kit does within a
// single process changes the tracked set (gen writes only into the ignored _gen).
const trackedCache = new Map();

/** All tracked + untracked-not-ignored files under `base` (git ls-files; fs-walk fallback). Relative POSIX paths from cfg.root. */
export function trackedFiles(cfg, base = '.') {
  const key = `${cfg.root}\0${base}`;
  if (!trackedCache.has(key)) trackedCache.set(key, enumerateFiles(cfg, base));
  return trackedCache.get(key);
}

// NUL-separated and unquoted: by default git prints a path holding a non-ASCII byte
// ("café.md") quoted and escaped, which matches no file on disk.
const LIST = ['-c', 'core.quotePath=false'];
const split0 = (out) => out.split('\0').filter(Boolean);

function enumerateFiles(cfg, base) {
  try {
    const out = execFileSync('git', [...LIST, 'ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', base], {
      cwd: cfg.root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      maxBuffer: 1024 ** 3,
    });
    // --cached lists deleted-but-unstaged paths too; a missing file must surface
    // as an empty read at the gate level, not an ENOENT crash — keep what is on disk.
    const files = split0(out).filter((f) => fs.existsSync(path.join(cfg.root, f)));
    if (files.length > 0) return files.sort();
  } catch {
    /* not a git repo — fs walk */
  }
  return fsWalk(cfg, base);
}

function fsWalk(cfg, base) {
  const results = [];
  const start = path.join(cfg.root, base);
  if (!fs.existsSync(start)) return results;
  const stack = [start];
  while (stack.length) {
    const dir = stack.pop();
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (rel(cfg, p) !== cfg.genDir) stack.push(p);
      } else results.push(rel(cfg, p));
    }
  }
  return results.sort();
}

/** All markdown sources under the docs root — never the generated _gen/ directory. */
export function docsFiles(cfg) {
  const gen = cfg.genDir + '/';
  return trackedFiles(cfg, cfg.docsRoot).filter((f) => (f.endsWith('.md') || f.endsWith('.mdx')) && !f.startsWith(gen));
}

/**
 * Paths that differ from `since` (committed changes vs the working tree, plus
 * untracked files), relative to the project root like every other path here — which may
 * sit below the git root, hence `--relative`. Returns null when git cannot resolve the diff.
 */
export function changedFiles(cfg, since) {
  const opts = { cwd: cfg.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] };
  try {
    // --end-of-options: a ref that starts with '-' is a ref, never a git option.
    const diff = execFileSync('git', [...LIST, 'diff', '-z', '--name-only', '--relative', '--end-of-options', since, '--'], opts);
    const others = execFileSync('git', [...LIST, 'ls-files', '-z', '--others', '--exclude-standard'], opts);
    return [...new Set([...split0(diff), ...split0(others)])].sort();
  } catch {
    return null;
  }
}

/**
 * Committer time (unix seconds) of the newest commit touching each path, relative to the
 * project root like every other path here. Returns null without usable history: not a git
 * repo, no commits, or a shallow clone (where every file looks equally old).
 */
export function lastCommitTimes(cfg) {
  const opts = { cwd: cfg.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1024 ** 3 };
  try {
    if (execFileSync('git', ['rev-parse', '--is-shallow-repository'], opts).trim() !== 'false') return null;
    const out = execFileSync('git', [...LIST, 'log', '-z', '--format=%x01%ct', '--name-only', '--relative', '--', '.'], opts);
    const times = new Map();
    for (const commit of out.split('\x01').slice(1)) {
      const [ct, ...files] = commit.split(/[\n\0]/).filter(Boolean);
      for (const f of files) if (!(times.get(f) >= Number(ct))) times.set(f, Number(ct));
    }
    return times;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Deterministic helpers
// ---------------------------------------------------------------------------

export function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/** Fingerprint a small explicit typed source set (never the corpus). */
export function sourceFingerprint(cfg, relPaths) {
  const parts = relPaths.map((p) => {
    const full = abs(cfg, p);
    return fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
  });
  return sha256(parts.join('\u0000'));
}

export function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

/** Extract the first YYYY-MM-DD anywhere in a string (filename dating). */
export function dateFromName(name) {
  const m = /(\d{4}-\d{2}-\d{2})/.exec(name);
  return m ? m[1] : null;
}

/**
 * Minimal glob: `**` spans directories, `*` and `?` stay within one segment.
 * A pattern without wildcards matches that exact path or anything beneath it.
 */
export function matchesGlob(pattern, file) {
  if (!/[*?]/.test(pattern)) {
    const p = pattern.replace(/\/+$/, '');
    return file === p || file.startsWith(p + '/');
  }
  let re = '^';
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '*' && pattern[i + 1] === '*') {
      i++;
      if (pattern[i + 1] === '/') {
        i++;
        re += '(?:.*/)?';
      } else re += '.*';
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(re + '$').test(file);
}

/** Normalise generated output: \n endings, no trailing ws, single trailing \n. */
export function normalizeOutput(text) {
  return (
    text
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((l) => l.replace(/[ \t]+$/, ''))
      .join('\n')
      .replace(/\n+$/, '') + '\n'
  );
}

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

export function makeReporter() {
  const failures = [];
  const warnings = [];
  return {
    ok(msg) {
      console.log(`✓ ${msg}`);
    },
    info(msg) {
      console.log(`· ${msg}`);
    },
    warn(msg) {
      warnings.push(msg);
      console.log(`⚠ ${msg}`);
    },
    fail(msg) {
      failures.push(msg);
      console.error(`✗ ${msg}`);
    },
    get failed() {
      return failures.length > 0;
    },
    get failures() {
      return failures;
    },
    get warnings() {
      return warnings;
    },
  };
}
