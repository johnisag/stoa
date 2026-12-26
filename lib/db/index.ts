import Database from "better-sqlite3";
import path from "path";
import fs from "fs";
import { expandHome, stoaHomeDir } from "../platform";
import { createSchema } from "./schema";

// Re-export retained types and query builders
export * from "./types";
export { queries } from "./queries";

/**
 * Resolve the clean-slate SQLite database path.
 *
 * Resolution order:
 *   1. Explicit `DB_PATH` (leading `~` expanded; "" treated as unset).
 *   2. `<STOA_HOME>/stoa-clean.db` (default `~/.stoa/stoa-clean.db`).
 *
 * NEVER copies, opens, or migrates a historical `stoa.db` (in repo cwd or
 * STOA_HOME). Historical databases are simply left untouched on disk.
 */
export function resolveDbPath(): string {
  if (process.env.DB_PATH) return expandHome(process.env.DB_PATH);
  return path.join(stoaHomeDir(), "stoa-clean.db");
}

const DB_PATH = resolveDbPath();

function sleepSync(ms: number): void {
  const sab = new SharedArrayBuffer(4);
  const arr = new Int32Array(sab);
  Atomics.wait(arr, 0, 0, ms);
}

/**
 * Whether the process recorded in a lock file still exists. `signal 0` performs
 * existence checks only; EPERM means it exists but belongs to another user, so
 * it counts as alive. A garbage/empty value counts as dead.
 */
function pidIsAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Reclaim a lock left behind by a process that died before its `finally` ran
 * (SIGKILL, OOM, power loss). Without this the dead file blocks every later
 * start for the full 15s deadline and then refuses to open — and the lock path
 * is inside the protected state directory, so the app cannot clear it either.
 * Returns true only when the stale file was actually removed.
 */
function reclaimStaleLock(lockPath: string): boolean {
  let recorded: string;
  try {
    recorded = fs.readFileSync(lockPath, "utf8").trim();
  } catch {
    return false; // unreadable: assume a live holder and keep waiting
  }
  if (pidIsAlive(Number(recorded))) return false;
  try {
    fs.unlinkSync(lockPath);
  } catch {
    // Windows keeps an unlinked-but-open file around; keep waiting instead of
    // spinning. The deadline still bounds the total wait.
    return false;
  }
  console.warn(
    `[db] reclaimed a stale initialization lock (pid ${recorded || "?"} is gone)`
  );
  return true;
}

/** Serialize cross-process schema bootstrap with an exclusive lock file. */
function withInitLock<T>(fn: () => T): T {
  if (DB_PATH === ":memory:") return fn();

  const lockPath = `${DB_PATH}.init-lock`;
  fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

  const deadline = Date.now() + 15_000;
  for (;;) {
    try {
      fs.writeFileSync(lockPath, String(process.pid), { flag: "wx" });
      break;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      if (Date.now() > deadline) {
        throw new Error(
          `Timed out waiting for database initialization lock at ${lockPath}`
        );
      }
      // Retry immediately when the holder is provably dead; otherwise wait.
      if (reclaimStaleLock(lockPath)) continue;
      sleepSync(50);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Best-effort lock release.
    }
  }
}

function openConfiguredDatabase(): Database.Database {
  let handle: Database.Database | undefined;
  try {
    handle = new Database(DB_PATH, { timeout: 10_000 });
    // Non-mutating per-handle pragmas first. Validate/bootstrap schema BEFORE
    // switching journal_mode so an old/historical DB in rollback mode is never
    // converted (and left byte-for-byte untouched) when it is refused.
    handle.pragma("foreign_keys = ON");
    handle.pragma("busy_timeout = 10000");

    createSchema(handle);
    return handle;
  } catch (err) {
    try {
      handle?.close();
    } catch {
      // Preserve original open/schema error.
    }
    throw err;
  }
}

/** Open and verify a fresh connection handle (caller owns closing it). */
export function initDb(): Database.Database {
  return withInitLock(() => openConfiguredDatabase());
}

let _db: Database.Database | null = null;

export function getDb(): Database.Database {
  if (!_db || !_db.open) {
    _db = initDb();
  }
  return _db;
}

/** Lazy proxy so importing `lib/db` never opens a database at import time. */
export const db = new Proxy({} as Database.Database, {
  get(_, prop) {
    const target = getDb();
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});
