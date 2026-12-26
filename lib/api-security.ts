/**
 * Shared security helpers for App Router API routes.
 *
 * These are deliberately small, pure, and unit-testable so they can be applied
 * surgically without pulling in heavy auth middleware. They cover:
 *   - localhost/origin gating for sensitive routes
 *   - JSON body parsing that returns 400 instead of 500
 *   - numeric clamping / string length guards
 *   - path sandboxing to retained project and interactive-session roots
 *   - simple shell-command tokenization for dev-server argv construction
 */

import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";
import * as fs from "fs";
import * as path from "path";
import { expandHome, homeDir, isWindows, stoaHomeDir } from "./platform";
import { getDb, queries } from "./db";

// ── localhost / origin gating ──

/** Host values we treat as "local" for the trivial route-level bind. */
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function hostFromHeader(host: string | null): string | null {
  if (!host) return null;
  // IPv6 bracket form ([::1] or [::1]:3011) — return the address inside brackets.
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    if (end > 0) return host.slice(1, end) || null;
    return null;
  }
  const colons = host.split(":").length - 1;
  // A single colon is host:port (IPv4 or a hostname) — strip the port.
  if (colons === 1) return host.split(":")[0] || null;
  // Bare IPv6 (no brackets, no port) has more than one colon — return as-is.
  if (colons > 1) return host;
  // No colon — a bare hostname/IP.
  return host || null;
}

/** HTTP header server.ts sets from the real TCP remote address. */
export const REMOTE_ADDR_HEADER = "x-stoa-remote-addr";

/**
 * The trustworthy client IP. Next 16's custom server does NOT populate
 * NextRequest.ip, so server.ts injects the connection's `req.socket.remoteAddress`
 * as `x-stoa-remote-addr`, OVERWRITING any client-supplied copy — so this is not
 * spoofable. Falls back to request.ip for runtimes that set it (and unit tests).
 */
function connectionIp(request: NextRequest): string | null {
  const header = request.headers.get(REMOTE_ADDR_HEADER);
  if (header) return header.trim() || null;
  const ip = (request as unknown as { ip?: string | null }).ip;
  return ip || null;
}

// Request scope injected by server.ts's auth gate, OVERWRITING any client-supplied
// copy (so it is unspoofable, same as the remote-addr header). Routes use
// requireAdmin for admin-only reads and mutations.
export const SCOPE_HEADER = "x-stoa-scope";

/** The caller's request scope as injected by the server auth gate: "admin" for
 * an exact "admin" header, else null (no credential scope, fail-closed). */
export function requestScope(request: NextRequest): "admin" | null {
  return request.headers.get(SCOPE_HEADER) === "admin" ? "admin" : null;
}

/** 403 unless the caller has admin scope, else null. */
export function requireAdmin(request: NextRequest): NextResponse | null {
  if (requestScope(request) === "admin") return null;
  return NextResponse.json({ error: "admin token required" }, { status: 403 });
}

function looksLocal(request: NextRequest): boolean {
  // The connection IP is the only trustworthy signal. When it is present and NOT
  // loopback, reject immediately — a remote client can spoof Host/Origin/Referer
  // but cannot spoof the TCP remote address.
  const ip = connectionIp(request);
  if (ip) {
    const lower = ip.toLowerCase();
    if (
      lower === "127.0.0.1" ||
      lower === "::1" ||
      lower === "localhost" ||
      lower.startsWith("::ffff:127.")
    ) {
      return true;
    }
    return false;
  }

  // Some runtimes (edge/middleware) don't surface request.ip. Fall back to the
  // Host header and Origin/Referer as a best-effort signal only when there is no
  // connection IP to contradict it.
  const host = hostFromHeader(request.headers.get("host"));
  if (host && LOCAL_HOSTS.has(host.toLowerCase())) return true;

  for (const header of [
    request.headers.get("origin"),
    request.headers.get("referer"),
  ]) {
    if (!header) continue;
    try {
      const h = new URL(header).hostname.toLowerCase();
      if (LOCAL_HOSTS.has(h)) return true;
    } catch {
      // malformed URL — ignore
    }
  }

  return false;
}

/**
 * Returns a 403 response if the request does not appear to come from localhost.
 * This is a lightweight, best-effort defense for the most destructive routes.
 * It is NOT a substitute for real auth when exposing Stoa to a network.
 */
export function requireLocalhost(
  request: NextRequest
): { ok: true } | { ok: false; response: Response } {
  if (!looksLocal(request)) {
    const body = JSON.stringify({
      error: "This endpoint is only available from localhost.",
    });
    return {
      ok: false,
      response: new Response(body, {
        status: 403,
        headers: { "Content-Type": "application/json" },
      }),
    };
  }
  return { ok: true };
}

// ── safe JSON body parsing ──

/**
 * Parse a route's JSON body, returning a clear 400 on malformed input instead of
 * letting the exception bubble up as a generic 500.
 */
export async function parseJsonBody<T = unknown>(
  request: Request
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  try {
    const data = await request.json();
    return { ok: true, data: data as T };
  } catch {
    const body = JSON.stringify({ error: "Invalid JSON body" });
    return {
      ok: false,
      response: new Response(body, {
        status: 400,
        headers: { "Content-Type": "application/json" },
      }),
    };
  }
}

// ── numeric / string guards ──

export function clampInteger(
  value: unknown,
  min: number,
  max: number,
  defaultValue: number
): number {
  if (typeof value === "string") {
    const parsed = parseInt(value, 10);
    if (Number.isNaN(parsed)) return defaultValue;
    return Math.max(min, Math.min(max, parsed));
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(min, Math.min(max, Math.floor(value)));
  }
  return defaultValue;
}

/** Reject strings that are obviously not a plain integer in the allowed range. */
export function parseBoundedInt(
  value: unknown,
  min: number,
  max: number,
  defaultValue: number
): number {
  return clampInteger(value, min, max, defaultValue);
}

export const SESSION_NAME_MAX_LENGTH = 200;
export const SYSTEM_PROMPT_MAX_LENGTH = 50_000;
export const SEND_KEYS_MAX_LENGTH = 10_000;
export const UPLOAD_TEMP_MAX_BYTES = 5 * 1024 * 1024;

const SESSION_NAME_BAD_CHARS = /[\x00-\x1f\x7f]/g;

export function sanitizeSessionName(name: unknown): string | null {
  if (typeof name !== "string") return null;
  const trimmed = name.trim().replace(SESSION_NAME_BAD_CHARS, "");
  if (!trimmed) return null;
  return trimmed.slice(0, SESSION_NAME_MAX_LENGTH);
}

export function sanitizeGroupPath(path: unknown): string | null {
  if (typeof path !== "string") return null;
  const trimmed = path.trim().replace(/[\x00-\x1f\x7f]/g, "");
  if (!trimmed) return null;
  // Only allow simple dotted/grouped paths: alphanumerics, dashes, dots, slashes.
  if (!/^[\w\-.\/]+$/.test(trimmed)) return null;
  // Reject path-traversal components so a group path can't escape its container.
  for (const segment of trimmed.split("/")) {
    if (segment === "." || segment === "..") return null;
  }
  return trimmed.slice(0, 200);
}

// ── path sandboxing ──

function normalizeForSandbox(p: string): string {
  // Normalize Windows-style separators to the current platform's separator so
  // cross-platform sandbox comparisons work (tests feed Windows paths on POSIX).
  const normalized = isWindows ? p : p.replace(/\\/g, "/");
  const resolved = path.resolve(expandHome(normalized));
  return isWindows ? resolved.toLowerCase() : resolved;
}

function isUnderRoot(input: string, root: string): boolean {
  const nInput = normalizeForSandbox(input);
  const nRoot = normalizeForSandbox(root);
  const relative = path.relative(nRoot, nInput);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

/** Exact Stoa DB (and SQLite sidecars) and token storage files that must never
 * be exposed as file contents even if a custom DB_PATH sits inside a workspace. */
function isProtectedStoaStorageFile(candidates: string[]): boolean {
  const stateHome = stoaHomeDir();
  const dbFiles: string[] = [];
  const addDbParts = (dbPath: string) => {
    for (const suffix of ["", "-wal", "-shm", "-journal", ".init-lock"]) {
      dbFiles.push(dbPath + suffix);
    }
  };
  addDbParts(path.join(stateHome, "stoa-clean.db"));
  const envDbPath = process.env.DB_PATH?.trim();
  if (envDbPath) addDbParts(path.resolve(expandHome(envDbPath)));
  const tokenFile = path.join(stateHome, "token");

  const candidateSet = new Set(candidates);
  for (const file of [...dbFiles, tokenFile]) {
    if (candidateSet.has(normalizeForSandbox(file))) return true;
  }

  // Also match canonical targets (e.g. a symlink to stoa.db outside STOA_HOME).
  const realTargets = new Set<string>();
  for (const file of [...dbFiles, tokenFile]) {
    try {
      realTargets.add(normalizeForSandbox(fs.realpathSync(file)));
    } catch {
      // A non-existent storage file cannot be a symlink's resolved target.
    }
  }
  for (const identity of candidateSet) {
    if (realTargets.has(identity)) return true;
  }
  return false;
}

/** Generic project/file APIs must never turn Stoa's authority store into a
 * workspace. The historical source checkout (`repo`) and session worktrees
 * (`worktrees`) under default ~/.stoa are workspaces, but they remain scoped by
 * allowed roots; the token, database, and every other STOA_HOME child remain
 * server-owned. */
export function isProtectedStoaAuthorityPath(input: string): boolean {
  const candidate = normalizeForSandbox(input);
  const candidates = new Set([candidate]);
  try {
    // macOS commonly exposes /var through the canonical /private/var tree. The
    // authority roots are canonicalized below, so the candidate must carry the
    // same identity or an explicit broad root could authorize the alias.
    candidates.add(normalizeForSandbox(fs.realpathSync(candidate)));
  } catch {
    // Missing paths retain their lexical identity. Write APIs separately
    // canonicalize the nearest existing parent before authorizing creation.
  }
  if (isProtectedStoaStorageFile(Array.from(candidates))) return true;
  const defaultHome = normalizeForSandbox(path.join(homeDir(), ".stoa"));
  const configuredHome = normalizeForSandbox(stoaHomeDir());
  const authorities = new Map<string, boolean>();

  const addAuthority = (root: string, allowsHistoricalWorkspaces: boolean) => {
    const normalized = normalizeForSandbox(root);
    authorities.set(
      normalized,
      (authorities.get(normalized) ?? false) || allowsHistoricalWorkspaces
    );
    try {
      const canonical = normalizeForSandbox(fs.realpathSync(root));
      authorities.set(
        canonical,
        (authorities.get(canonical) ?? false) || allowsHistoricalWorkspaces
      );
    } catch {
      // A not-yet-created authority directory still has its lexical boundary.
    }
  };

  addAuthority(defaultHome, true);
  addAuthority(configuredHome, configuredHome === defaultHome);

  for (const candidateIdentity of candidates) {
    for (const [authority, allowsHistoricalWorkspaces] of authorities) {
      if (!isUnderRoot(candidateIdentity, authority)) continue;

      // The installer source checkout and user-session worktrees predate the
      // dedicated authority store and are intentionally generic workspaces.
      // Apply this exception to each identity independently: a lexical
      // workspace alias must not exempt a canonical target in another authority.
      if (allowsHistoricalWorkspaces) {
        const relative = path.relative(authority, candidateIdentity);
        const first = relative
          .split(path.sep)
          .filter(Boolean)[0]
          ?.toLowerCase();
        if (first === "repo" || first === "worktrees") continue;
      }
      return true;
    }
  }
  return false;
}

function addGenericPathRoot(roots: Set<string>, value: string | null): void {
  if (!value) return;
  const expanded = expandHome(value);
  if (!isProtectedStoaAuthorityPath(expanded)) roots.add(expanded);
}

/**
 * Validate that the managed worktrees directory is a real `worktrees` child of a
 * non-broad Stoa state directory (never redirected through a symlink/junction to
 * the home tree or filesystem root). Used as a pure safety predicate only — the
 * directory itself is never added as a blanket sandbox root.
 */
export function isSafeImplicitWorktreesRoot(
  worktreesRoot: string = path.join(homeDir(), ".stoa", "worktrees"),
  stateRoot: string = path.join(homeDir(), ".stoa"),
  userHome: string = homeDir()
): boolean {
  if (
    normalizeForSandbox(worktreesRoot) !==
    normalizeForSandbox(path.join(stateRoot, "worktrees"))
  ) {
    return false;
  }

  try {
    const realState = normalizeForSandbox(fs.realpathSync(stateRoot));
    const realWorktrees = normalizeForSandbox(fs.realpathSync(worktreesRoot));
    const realHome = normalizeForSandbox(fs.realpathSync(userHome));
    const filesystemRoot = normalizeForSandbox(path.parse(realState).root);

    if (
      realState === realHome ||
      realState === filesystemRoot ||
      isUnderRoot(realHome, realState)
    ) {
      return false;
    }
    if (
      realWorktrees !== normalizeForSandbox(path.join(realState, "worktrees"))
    ) {
      return false;
    }
    if (
      realWorktrees === realHome ||
      realWorktrees === filesystemRoot ||
      isUnderRoot(realHome, realWorktrees)
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Build the set of filesystem roots that API routes are allowed to touch, sourced
 * ONLY from:
 *   - retained projects (`projects.directory`),
 *   - retained sessions' working directories (`sessions.working_directory`), and
 *   - retained worktree records (`worktrees.path`).
 *
 * The Stoa state/worktrees parent directories are never blanket roots: the state
 * root holds the token and the `stoa-clean.db` SQLite database.
 */
export function getAllowedPathRoots(): string[] {
  const roots = new Set<string>();

  try {
    const db = getDb();
    const projects = queries.getAllProjects(db).all() as Array<{
      directory: string | null;
    }>;
    for (const p of projects) {
      addGenericPathRoot(roots, p.directory);
    }

    const sessions = queries.getAllSessions(db).all() as Array<{
      working_directory: string | null;
    }>;
    for (const s of sessions) {
      addGenericPathRoot(roots, s.working_directory);
    }

    const worktrees = queries.getAllWorktrees(db).all() as Array<{
      path: string | null;
    }>;
    for (const w of worktrees) {
      addGenericPathRoot(roots, w.path);
    }
  } catch {
    // If the DB isn't ready, callers still pass their own explicit roots.
  }

  return Array.from(roots);
}

export interface SandboxResult {
  allowed: boolean;
  resolved: string;
}

/**
 * Resolve `inputPath` and verify it lives under one of the allowed roots.
 * Returns { allowed: true, resolved } on success. On failure `resolved` is still
 * the resolved path so callers can log it safely.
 */
export function resolveSandboxedPath(
  inputPath: string,
  roots: string[]
): SandboxResult {
  const resolved = path.resolve(expandHome(inputPath));
  if (isProtectedStoaAuthorityPath(resolved)) {
    return { allowed: false, resolved };
  }
  for (const root of roots) {
    if (isUnderRoot(resolved, root)) return { allowed: true, resolved };
  }
  return { allowed: false, resolved };
}

/**
 * Resolve an existing path and its allowed roots through filesystem links before
 * applying the sandbox boundary. This closes symlink/junction escapes that a
 * lexical path-prefix check alone cannot detect.
 */
export async function resolveRealSandboxedPath(
  inputPath: string,
  roots: string[]
): Promise<SandboxResult> {
  const resolved = path.resolve(expandHome(inputPath));
  if (isProtectedStoaAuthorityPath(resolved)) {
    return { allowed: false, resolved };
  }

  let realInput: string;
  try {
    realInput = await fs.promises.realpath(resolved);
  } catch {
    return { allowed: false, resolved };
  }
  if (isProtectedStoaAuthorityPath(realInput)) {
    return { allowed: false, resolved: realInput };
  }

  for (const root of roots) {
    try {
      const realRoot = await fs.promises.realpath(
        path.resolve(expandHome(root))
      );
      if (isProtectedStoaAuthorityPath(realRoot)) continue;
      if (isUnderRoot(realInput, realRoot)) {
        // Preserve the verified caller path; callers may intentionally display
        // and store a project alias rather than its canonical target.
        return { allowed: true, resolved };
      }
    } catch {
      // Stale/missing roots cannot authorize an existing target.
    }
  }

  return { allowed: false, resolved: realInput };
}

/**
 * Validate a write destination without requiring the final file to exist.
 * Existing targets are canonicalized directly (so a file symlink cannot cross
 * the sandbox); for a new target, the nearest existing parent is canonicalized
 * before authorizing the lexical destination. This is cross-platform and also
 * catches Windows junctions through fs.realpath.
 */
export async function resolveRealSandboxedWritePath(
  inputPath: string,
  roots: string[]
): Promise<SandboxResult> {
  const resolved = path.resolve(expandHome(inputPath));
  if (isProtectedStoaAuthorityPath(resolved)) {
    return { allowed: false, resolved };
  }

  try {
    const realInput = await fs.promises.realpath(resolved);
    if (isProtectedStoaAuthorityPath(realInput)) {
      return { allowed: false, resolved: realInput };
    }
    for (const root of roots) {
      try {
        const realRoot = await fs.promises.realpath(
          path.resolve(expandHome(root))
        );
        if (
          !isProtectedStoaAuthorityPath(realRoot) &&
          isUnderRoot(realInput, realRoot)
        ) {
          return { allowed: true, resolved };
        }
      } catch {
        // A stale root cannot authorize an existing write target.
      }
    }
    return { allowed: false, resolved: realInput };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      return { allowed: false, resolved };
    }
  }

  let parent = path.dirname(resolved);
  while (true) {
    try {
      const realParent = await fs.promises.realpath(parent);
      if (isProtectedStoaAuthorityPath(realParent)) {
        return { allowed: false, resolved: realParent };
      }
      for (const root of roots) {
        try {
          const realRoot = await fs.promises.realpath(
            path.resolve(expandHome(root))
          );
          if (
            !isProtectedStoaAuthorityPath(realRoot) &&
            isUnderRoot(realParent, realRoot)
          ) {
            return { allowed: true, resolved };
          }
        } catch {
          // Missing/stale roots cannot authorize a new target.
        }
      }
      return { allowed: false, resolved: realParent };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return { allowed: false, resolved: parent };
      }
      const next = path.dirname(parent);
      if (next === parent) return { allowed: false, resolved: parent };
      parent = next;
    }
  }
}

/**
 * Like resolveSandboxedPath, but also allows paths that are under the user's
 * home directory. Used for project-creation/discovery flows where the user has
 * not yet registered a project root.
 */
export function resolveSandboxedPathOrHome(
  inputPath: string,
  roots: string[]
): SandboxResult {
  const resolved = path.resolve(expandHome(inputPath));
  if (isProtectedStoaAuthorityPath(resolved)) {
    return { allowed: false, resolved };
  }
  const h = homeDir();
  if (isUnderRoot(resolved, h)) return { allowed: true, resolved };
  for (const root of roots) {
    if (isUnderRoot(resolved, root)) return { allowed: true, resolved };
  }
  return { allowed: false, resolved };
}

/**
 * Realpath-safe form of resolveSandboxedPathOrHome. Missing leaf paths retain
 * the discovery flow's historical behavior, but their nearest existing parent
 * is canonicalized so a symlink/junction cannot escape the boundary.
 */
export async function resolveRealSandboxedPathOrHome(
  inputPath: string,
  roots: string[]
): Promise<SandboxResult> {
  return resolveRealSandboxedWritePath(inputPath, [...roots, homeDir()]);
}

// ── shell-command tokenization ──

export class UnsafeCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafeCommandError";
  }
}

/**
 * Tokenize a simple command line into an argv array suitable for `spawn(file,
 * args, { shell: false })`. Supports plain tokens and single/double-quoted
 * strings with basic escaping. Rejects shell metacharacters and command
 * chaining (`;`, `|`, `&&`, `||`, `$()`, backticks, redirects, etc.).
 *
 * This is intentionally conservative: if a command uses syntax we don't
 * understand, we refuse it rather than risk mis-parsing.
 */
export function tokenizeCommand(command: string): string[] {
  const trimmed = command.trim();
  if (!trimmed) throw new UnsafeCommandError("Empty command");

  const tokens: string[] = [];
  let i = 0;

  while (i < trimmed.length) {
    // Skip whitespace between tokens.
    while (i < trimmed.length && /\s/.test(trimmed[i])) i++;
    if (i >= trimmed.length) break;

    const ch = trimmed[i];
    let token = "";

    if (ch === '"') {
      i++; // opening quote
      while (i < trimmed.length && trimmed[i] !== '"') {
        if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
          const next = trimmed[i + 1];
          if (next === '"' || next === "\\" || next === "$" || next === "`") {
            token += next;
            i += 2;
            continue;
          }
        }
        token += trimmed[i];
        i++;
      }
      if (i >= trimmed.length || trimmed[i] !== '"') {
        throw new UnsafeCommandError("Unterminated double quote in command");
      }
      i++; // closing quote
    } else if (ch === "'") {
      i++; // opening quote
      while (i < trimmed.length && trimmed[i] !== "'") {
        token += trimmed[i];
        i++;
      }
      if (i >= trimmed.length || trimmed[i] !== "'") {
        throw new UnsafeCommandError("Unterminated single quote in command");
      }
      i++; // closing quote
    } else {
      while (i < trimmed.length && !/\s/.test(trimmed[i])) {
        const c = trimmed[i];
        if (c === '"' || c === "'") break; // start a quoted token next loop
        if (c === "\\" && i + 1 < trimmed.length) {
          const next = trimmed[i + 1];
          // Only backslash-escape quotes. Otherwise treat backslash as a literal
          // path separator (Windows) or normal character, so paths like
          // C:\Users\foo\.bin\npm.cmd are preserved rather than mangled.
          if (next === '"' || next === "'") {
            token += next;
            i += 2;
            continue;
          }
        }
        // Reject shell metacharacters outside quotes.
        if (
          c === ";" ||
          c === "|" ||
          c === "&" ||
          c === ">" ||
          c === "<" ||
          c === "(" ||
          c === ")" ||
          c === "{" ||
          c === "}" ||
          c === "$" ||
          c === "`" ||
          c === "#" ||
          c === "*" ||
          c === "?" ||
          c === "[" ||
          c === "]" ||
          c === "~"
        ) {
          throw new UnsafeCommandError(
            `Shell metacharacter not allowed in command: ${c}`
          );
        }
        token += c;
        i++;
      }
    }

    tokens.push(token);
  }

  if (tokens.length === 0) throw new UnsafeCommandError("Empty command");
  return tokens;
}

/**
 * Escape a single argv token for insertion into a POSIX shell script. Simple
 * tokens are returned unchanged; anything needing escaping is wrapped in single
 * quotes with embedded single quotes handled safely.
 */
export function shellEscape(arg: string): string {
  if (arg === "") return "''";
  if (/^[a-zA-Z0-9_./:@\-]+$/.test(arg)) return arg;
  const escaped = arg.replace(/'/g, "'\"'\"'");
  return `'${escaped}'`;
}

// ── GitHub label validation ──

const GITHUB_LABEL_MAX_LENGTH = 50;

export function validateGitHubLabels(
  labels: unknown[]
): { ok: true; labels: string[] } | { ok: false; reason: string } {
  const out: string[] = [];
  if (!Array.isArray(labels))
    return { ok: false, reason: "labels must be an array" };
  for (const l of labels) {
    if (typeof l !== "string")
      return { ok: false, reason: "each label must be a string" };
    const trimmed = l.trim();
    if (!trimmed) return { ok: false, reason: "empty label" };
    if (trimmed.length > GITHUB_LABEL_MAX_LENGTH) {
      return {
        ok: false,
        reason: `label too long: ${trimmed.slice(0, 20)}...`,
      };
    }
    // GitHub label characters: alphanumerics, hyphen, underscore, dot, plus.
    if (!/^[\w\-.+]+$/.test(trimmed)) {
      return { ok: false, reason: `invalid label characters: ${trimmed}` };
    }
    out.push(trimmed);
  }
  return { ok: true, labels: out };
}

// ── MIME / upload validation ──

const ALLOWED_UPLOAD_MIME_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
};

export function validateUploadMimeType(
  mimeType: unknown
): { ok: true; ext: string } | { ok: false; reason: string } {
  if (typeof mimeType !== "string" || !mimeType) {
    return { ok: true, ext: "png" }; // default to png when absent
  }
  const normalized = mimeType.toLowerCase().trim();
  const ext = ALLOWED_UPLOAD_MIME_TYPES[normalized];
  if (!ext) return { ok: false, reason: "Unsupported MIME type" };
  return { ok: true, ext };
}

// ── rate limiting (simple in-memory per-IP) ──

interface RateBucket {
  count: number;
  windowStart: number;
}

const RATE_LIMITS = new Map<string, RateBucket>();
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 60;

function getClientIp(request: NextRequest): string {
  // Use the connection IP only (server-injected from req.socket.remoteAddress).
  // X-Forwarded-For is client-supplied and trivially spoofed, so trusting it
  // would let a remote caller bypass per-client rate limits.
  return connectionIp(request) ?? "unknown";
}

export function checkRateLimit(request: NextRequest): {
  allowed: boolean;
  retryAfter?: number;
} {
  const ip = getClientIp(request);
  const now = Date.now();
  // Prune stale buckets so the in-memory map doesn't grow unboundedly.
  for (const [key, bucket] of RATE_LIMITS.entries()) {
    if (now - bucket.windowStart > RATE_WINDOW_MS) RATE_LIMITS.delete(key);
  }
  const bucket = RATE_LIMITS.get(ip);
  if (!bucket || now - bucket.windowStart > RATE_WINDOW_MS) {
    RATE_LIMITS.set(ip, { count: 1, windowStart: now });
    return { allowed: true };
  }
  if (bucket.count >= RATE_MAX_REQUESTS) {
    const retryAfter = Math.ceil(
      (bucket.windowStart + RATE_WINDOW_MS - now) / 1000
    );
    return { allowed: false, retryAfter };
  }
  bucket.count++;
  return { allowed: true };
}
