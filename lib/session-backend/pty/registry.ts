/**
 * Pty session registry — Stoa's in-process replacement for the tmux server.
 *
 * A process-wide Map of live PtySession objects that outlives any single
 * WebSocket. Shared by:
 *   - PtyBackend (lib/session-backend/pty-backend.ts) for the data/status ops
 *     the API routes and status detector call, and
 *   - server.ts, which subscribes WebSocket clients to a session's output.
 *
 * Tier 1: sessions survive browser disconnects but not an
 * Stoa server restart — the Map lives in the Node process. Tier 2 would move
 * this into a separate long-lived pty-host process.
 */

import { accessSync, constants, existsSync, readFileSync, statSync } from "fs";
import { delimiter, join } from "path";
import * as pty from "node-pty";
import {
  isWindows,
  homeDir,
  expandHome,
  resolveBinary,
  defaultInteractiveShell,
} from "../../platform";
import { PtySession } from "./pty-session";
import { isValidTerminalDimension } from "../../terminal-dimensions";

/**
 * The process-wide registry. Survives WebSocket lifecycles, dies with the Node process.
 *
 * On globalThis (pattern: lib/prompt-queue.ts): `server.ts` runs through tsx while
 * Next compiles the API routes into their own module graph, so BOTH sides load a
 * separate copy of this module. A module-level Map would therefore be two Maps,
 * and a PTY spawned by the terminal WebSocket attach would be invisible to
 * `POST /api/sessions/[id]/read`, which answers "Session is not running" for a
 * session that is very much alive. One Node process gets one registry.
 *
 * The Tier 2 pty-host daemon is a separate process, so it keeps its own Map by
 * construction — correct there, because those sessions are bridged over IPC.
 */
const shared = globalThis as typeof globalThis & {
  __stoaPtySessions?: Map<string, PtySession>;
  __stoaPtyExitedSessions?: Map<string, PtySession>;
};
const sessions = (shared.__stoaPtySessions ??= new Map<string, PtySession>());
// Natural exits retain a bounded, in-memory repaint source for no-spawn viewer
// reconnects. This is NEVER a liveness registry and is cleared on explicit kill.
const exitedSessions = (shared.__stoaPtyExitedSessions ??= new Map<
  string,
  PtySession
>());
const MAX_EXITED_SNAPSHOT_SESSIONS = 32;

export interface SpawnSpec {
  /** Executable to run (e.g. "claude"); resolved on PATH and .cmd-wrapped on Windows. */
  binary: string;
  /** Arguments, passed as a real argv array (no shell quoting). */
  args: string[];
  /** Working directory; "~"/"$HOME" are expanded. */
  cwd: string;
  cols?: number;
  rows?: number;
  /** Extra environment overlaid on the inherited env. */
  env?: Record<string, string>;
}

const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

/**
 * On Windows, opt node-pty into the bundled conpty.dll path. This avoids
 * node-pty's kill-time Node helper (the `conpty_console_list` agent), which can
 * flash a console window when a session is spawned or killed. No-op off Windows.
 */
export function windowsConptyOptions(
  platform: NodeJS.Platform = process.platform
): { useConptyDll?: true } {
  return platform === "win32" ? { useConptyDll: true } : {};
}

/**
 * Resolve a binary + args into a spawnable (file, args) pair, cross-platform.
 *
 * On Windows, npm-installed CLIs are `.cmd`/`.bat` shims that CreateProcess
 * cannot launch directly. Prefer unwrapping standard npm shims to their real
 * node/exe target so argv stays shell-free; fail closed on unrecognized shims.
 * Otherwise spawn the resolved absolute path (or the bare name if not found on
 * PATH).
 */
interface ResolveSpawnDeps {
  onWindows?: boolean;
  resolveBin?: (name: string) => string | null;
  readFile?: (path: string) => string;
  exists?: (path: string) => boolean;
}

function dirnameAnySep(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("\\"), filePath.lastIndexOf("/"));
  return idx >= 0 ? filePath.slice(0, idx) : ".";
}

function joinAnySep(dir: string, relativePath: string): string {
  const sep = dir.includes("\\") ? "\\" : "/";
  const cleanDir = dir.replace(/[\\/]+$/, "");
  const cleanRelative = relativePath.replace(/[\\/]+/g, sep);
  return `${cleanDir}${sep}${cleanRelative}`;
}

function resolveNpmCmdShim(
  shimPath: string,
  args: string[],
  deps: ResolveSpawnDeps
): { file: string; args: string[] } | null {
  const read = deps.readFile ?? ((p: string) => readFileSync(p, "utf8"));
  let content: string;
  try {
    content = read(shimPath);
  } catch {
    return null;
  }

  const baseDir = dirnameAnySep(shimPath);
  const nodeScript = content.match(/"%_prog%"\s+"%dp0%\\([^"]+)"\s+%\*/i);
  if (nodeScript) {
    const exists = deps.exists ?? existsSync;
    const localNode = joinAnySep(baseDir, "node.exe");
    const nodePath = exists(localNode)
      ? localNode
      : (deps.resolveBin ?? resolveBinary)("node") ||
        process.execPath ||
        "node";
    return {
      file: nodePath,
      args: [joinAnySep(baseDir, nodeScript[1]), ...args],
    };
  }

  // A shim that runs a native exe next to it: npm's `"%dp0%\x.exe" %*`, or a
  // hand-written launcher's `"%~dp0..\share\x\x.exe" %*` (Prime Agent's native
  // installer). `%~dp0` already ends in a backslash, so the one after is
  // optional; a relative `..\` resolves against the shim's own folder, exactly
  // as cmd.exe would run it. Only the exe line is honoured: any other line of
  // the shim (Prime's launcher also defaults PRIME_AGENT_CODING_AGENT_DIR to
  // %USERPROFILE%\.prime\agent) is NOT run. Prime falls back to HOME, which
  // buildEnv sets to the same folder unless HOME is already set elsewhere.
  const directExe = content.match(
    /(?:^|[&|])\s*"(?:%dp0%|%~dp0)\\?([^"\r\n]+\.(?:exe|com))"\s+%\*/im
  );
  if (directExe) {
    return { file: joinAnySep(baseDir, directExe[1]), args: [...args] };
  }

  return null;
}

function unsupportedCmdShim(shimPath: string): never {
  throw new Error(`Unable to safely launch Windows command shim: ${shimPath}`);
}

export function resolveSpawnCommand(
  binary: string,
  args: string[],
  deps: ResolveSpawnDeps = {}
): { file: string; args: string[] } {
  const resolved = (deps.resolveBin ?? resolveBinary)(binary) || binary;
  if ((deps.onWindows ?? isWindows) && /\.(cmd|bat)$/i.test(resolved)) {
    const npmShim = resolveNpmCmdShim(resolved, args, deps);
    if (npmShim) return npmShim;
    return unsupportedCmdShim(resolved);
  }
  return { file: resolved, args };
}

/**
 * Build the child environment for an interactive xterm PTY, overlaying `extra`
 * on the parent env. The server itself may be launched from a non-interactive
 * wrapper (script, CI shell, or agent tool shell) carrying NO_COLOR=1 or
 * TERM=dumb; those describe the server's console, not the xterm.js PTY, and make
 * color-aware TUIs (Claude Code, Hermes) emit monochrome output while plain
 * shells keep coloring their prompt. Strip inherited NO_COLOR and normalize a
 * dumb/unset TERM to xterm-256color (matching pty.spawn's `name`), without
 * forcing FORCE_COLOR. Explicit `extra` entries still win.
 */
export function buildEnv(
  extra?: Record<string, string>
): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v != null) base[k] = v;
  }
  // Many CLIs read HOME even on Windows; ensure it's set alongside USERPROFILE.
  if (!base.HOME) base.HOME = homeDir();
  for (const key of Object.keys(base)) {
    if (key.toUpperCase() === "NO_COLOR") delete base[key];
  }
  if (!base.TERM || base.TERM.toLowerCase() === "dumb") {
    base.TERM = "xterm-256color";
  }
  base.COLORTERM = base.COLORTERM || "truecolor";
  return { ...base, ...(extra ?? {}) };
}

/**
 * Validate the cwd before node-pty reaches CreateProcess. Windows reports a
 * missing directory as opaque error 267; surfacing the path here makes stale
 * worktrees and deleted projects actionable instead of looking like a pty bug.
 */
function resolveSpawnCwd(rawCwd: string): string {
  const cwd = expandHome(rawCwd) || homeDir();
  try {
    if (statSync(cwd).isDirectory()) return cwd;
  } catch {
    // Fall through to the consistent error below.
  }
  throw new Error(`Working directory does not exist: ${cwd}`);
}

function missingCliError(binary: string): Error {
  return new Error(
    `Agent CLI "${binary}" was not found — install it or add it to PATH`
  );
}

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, isWindows ? constants.F_OK : constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Fail before spawning when the executable is missing. On Windows node-pty throws
 * synchronously, but on POSIX exec failure happens in the child AFTER pty.spawn
 * returns (forkpty execvp on Linux, spawn-helper execvp on macOS) — producing a
 * session that silently exits 1 instead of an actionable error.
 */
function assertSpawnableBinary(file: string, binary: string): void {
  if (file.includes("/") || file.includes("\\")) {
    if (!isExecutableFile(file)) throw missingCliError(binary);
    return;
  }
  const extensions = isWindows
    ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD")
        .split(";")
        .map((ext) => ext.trim())
        .filter(Boolean)
    : [""];
  for (const dir of (process.env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      if (isExecutableFile(join(dir, `${file}${ext}`))) return;
    }
  }
  throw missingCliError(binary);
}

/** Whether a session with this key currently exists (alive or not yet reaped). */
export function hasSession(key: string): boolean {
  return sessions.has(key);
}

export function getSession(key: string): PtySession | undefined {
  return sessions.get(key);
}

export function listSessions(): PtySession[] {
  return [...sessions.values()];
}

function retainExitedSession(session: PtySession): void {
  if (session.dying) return;
  const key = session.key;
  exitedSessions.delete(key);
  exitedSessions.set(key, session);
  while (exitedSessions.size > MAX_EXITED_SNAPSHOT_SESSIONS) {
    const oldest = exitedSessions.keys().next().value;
    if (oldest === undefined) break;
    exitedSessions.delete(oldest);
  }
}

function forgetExitedSession(key: string, session?: PtySession): void {
  exitedSessions.delete(key);
  if (!session) return;
  for (const [candidateKey, candidate] of exitedSessions) {
    if (candidate === session) exitedSessions.delete(candidateKey);
  }
}

/**
 * Serialize a naturally exited session for a no-spawn repaint. A fresh spawn,
 * explicit kill, or cache replacement during the async flush invalidates the
 * attempt so an old snapshot can never overtake the new live session.
 */
export async function captureExitedSnapshot(
  key: string
): Promise<string | null> {
  const exited = exitedSessions.get(key);
  if (!exited) return null;
  const snapshot = await exited.serializeFlushed();
  if (sessions.has(key) || exitedSessions.get(key) !== exited) return null;
  return snapshot;
}

/**
 * Spawn a new session under `key`. If one already exists it is returned as-is
 * (idempotent attach-or-create, mirroring `tmux attach || tmux new`).
 */
export function spawnSession(key: string, spec: SpawnSpec): PtySession {
  const existing = sessions.get(key);
  if (existing && existing.alive) return existing;
  if (existing) sessions.delete(key); // dead remnant; replace

  const cols = isValidTerminalDimension(spec.cols) ? spec.cols : DEFAULT_COLS;
  const rows = isValidTerminalDimension(spec.rows) ? spec.rows : DEFAULT_ROWS;
  const cwd = resolveSpawnCwd(spec.cwd);
  const { file, args } = resolveSpawnCommand(spec.binary, spec.args);
  assertSpawnableBinary(file, spec.binary);

  let proc: pty.IPty;
  try {
    proc = pty.spawn(file, args, {
      name: "xterm-256color",
      cols,
      rows,
      cwd,
      env: buildEnv(spec.env),
      ...windowsConptyOptions(),
    });
  } catch (error) {
    // node-pty reports a missing executable as the nameless "File not found: ".
    // Re-raise with the binary and the remediation so the error that reaches the
    // user is actionable instead of a generic "Failed to attach session".
    const raw = error instanceof Error ? error.message : String(error);
    if (/file not found|enoent/i.test(raw)) {
      throw missingCliError(spec.binary);
    }
    throw error;
  }

  const session = new PtySession({ key, pty: proc, cwd, cols, rows });
  // The new process replaces any exited repaint source for this key. Reap only
  // the live registry on exit; natural-exit snapshots remain attachable.
  exitedSessions.delete(key);
  session.onExit(() => {
    retainExitedSession(session);
    deleteByIdentity(session);
  });
  sessions.set(key, session);
  return session;
}

/** Remove a session from the registry by IDENTITY, whatever key it now lives
 * under — so a rename (possibly racing an async kill) can't leave it leaked or
 * make a delete-by-stale-key clobber a different session reusing that key. */
function deleteByIdentity(session: PtySession): void {
  for (const [k, v] of sessions) {
    if (v === session) {
      sessions.delete(k);
      return;
    }
  }
}

/**
 * Spawn an interactive shell session (for the "shell" provider / plain terminal).
 */
export function spawnShellSession(
  key: string,
  cwd: string,
  cols?: number,
  rows?: number
): PtySession {
  const shell = isWindows
    ? resolveBinary("pwsh") || process.env.ComSpec || "powershell.exe"
    : defaultInteractiveShell();
  return spawnSession(key, {
    binary: shell,
    args: [],
    cwd,
    cols,
    rows,
  });
}

export function killSession(key: string): void {
  const session = sessions.get(key);
  if (session) {
    session.kill();
    deleteByIdentity(session);
  }
  forgetExitedSession(key, session);
}

export async function killSessionAndWait(
  key: string,
  timeoutMs?: number
): Promise<void> {
  const session = sessions.get(key);
  if (session) {
    // Mark the session as dying BEFORE awaiting process exit so any concurrent
    // attach sees the flag and rejects instead of subscribing to a session that
    // is about to be deleted from the registry.
    session.markDying();
    await session.killAndWait(timeoutMs);
    // Delete by identity — a rename during the await could move it to a new key,
    // and a delete-by-original-key would miss it (or clobber a session that
    // reused the key).
    deleteByIdentity(session);
  }
  forgetExitedSession(key, session);
}

/** Returns true if the rename happened, false on a no-op (missing/collision). */
export function renameSession(oldKey: string, newKey: string): boolean {
  if (oldKey === newKey) return true;
  const session = sessions.get(oldKey);
  if (!session) return false;
  // Don't clobber an existing session under newKey.
  if (sessions.has(newKey)) return false;
  sessions.delete(oldKey);
  session.key = newKey; // keep the label in sync (list/listWithActivity report it)
  sessions.set(newKey, session);
  exitedSessions.delete(newKey);
  return true;
}

/** Exposed for tests/diagnostics. */
export async function _resetRegistryForTests(): Promise<void> {
  const live = [...sessions.values()];
  await Promise.all(
    live.map(async (session) => {
      try {
        // Bounded graceful window, then Windows tree reap (taskkill /T /F) so
        // orphaned child processes don't hold pipes open for 5s per session.
        await session.killAndWait(500);
      } catch {
        // best-effort test teardown; never reject or skip remaining sessions
      }
    })
  );
  sessions.clear();
  exitedSessions.clear();
}
