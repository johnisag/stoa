/**
 * A database initialization lock left behind by a process that died before its
 * cleanup (SIGKILL, OOM kill, power loss) must not brick every later start.
 *
 * `lib/db/index.ts` records its pid in `${DB_PATH}.init-lock` and removes the
 * file in a `finally`. A killed process never runs that `finally`, so the file
 * survives, and before the pid-liveness check it blocked each start for the
 * full 15s deadline and then refused to open — with the lock inside the
 * protected state directory, which the app itself cannot list or clear.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";

const savedDbPath = process.env.DB_PATH;
const dirs: string[] = [];
let handle: { close(): void } | null = null;

function freshDbPath(): string {
  const dir = mkdtempSync(join(tmpdir(), "stoa-initlock-"));
  dirs.push(dir);
  return join(dir, "locked.db");
}

/** Import a module instance whose DB_PATH was captured from the current env. */
async function freshDbModule() {
  vi.resetModules();
  return import("@/lib/db/index");
}

afterEach(async () => {
  try {
    handle?.close();
  } catch {
    /* already closed */
  }
  handle = null;
  vi.unstubAllGlobals();
  vi.resetModules();
  if (savedDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = savedDbPath;
  for (const dir of dirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("database init lock staleness", () => {
  it("reclaims a lock whose recorded pid is gone and opens normally", async () => {
    const dbPath = freshDbPath();
    process.env.DB_PATH = dbPath;
    const lockPath = `${dbPath}.init-lock`;
    writeFileSync(lockPath, "999999");

    // The recorded process does not exist.
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("no such process"), { code: "ESRCH" });
    });

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const db = await freshDbModule();
    handle = db.initDb();

    expect(warn).toHaveBeenCalledWith(expect.stringContaining("stale"));
    expect(existsSync(lockPath)).toBe(false); // released by the finally
    const tables = (
      handle as unknown as {
        prepare: (q: string) => { all: () => Array<{ name: string }> };
      }
    )
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
      )
      .all()
      .map((row) => row.name)
      .sort();
    expect(tables).toEqual([
      "auth_tokens",
      "projects",
      "session_deletion_tombstones",
      "sessions",
      "task_occurrences",
      "tasks",
      "worktrees",
    ]);
  });

  it("treats an unreadable or garbage lock holder as gone", async () => {
    const dbPath = freshDbPath();
    process.env.DB_PATH = dbPath;
    const lockPath = `${dbPath}.init-lock`;
    writeFileSync(lockPath, "not-a-pid");

    const db = await freshDbModule();
    handle = db.initDb();

    expect(existsSync(lockPath)).toBe(false);
    expect(readFileSync(dbPath)).toBeInstanceOf(Buffer);
  });

  it("still opens cleanly when no lock exists", async () => {
    const dbPath = freshDbPath();
    process.env.DB_PATH = dbPath;

    const db = await freshDbModule();
    handle = db.initDb();

    expect(existsSync(`${dbPath}.init-lock`)).toBe(false);
    expect(existsSync(dbPath)).toBe(true);
  });
});
