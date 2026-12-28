/**
 * Clean-slate DB schema and path acceptance (docs/acceptance.md).
 *
 * Real temporary files/directories only (never a developer DB or `~/.stoa`).
 * Every opened better-sqlite3 handle is tracked and closed before temp cleanup,
 * with bounded Windows retries. Module-load-cached DB_PATH is bypassed by
 * dynamically importing a fresh lib/db module per `initDb()` scenario.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSchema, SCHEMA_USER_VERSION } from "@/lib/db/schema";
import { resolveDbPath } from "@/lib/db/index";

const EXPECTED_TABLES = [
  "projects",
  "worktrees",
  "sessions",
  "tasks",
  "task_occurrences",
  "auth_tokens",
  "session_deletion_tombstones",
]
  .slice()
  .sort();

const EXPECTED_WORKTREE_COLUMNS = [
  "id",
  "project_id",
  "repository_path",
  "path",
  "branch_name",
  "base_branch",
  "owned",
  "created_at",
  "updated_at",
];

const savedEnv = {
  DB_PATH: process.env.DB_PATH,
  STOA_HOME: process.env.STOA_HOME,
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
};

const tempDirs: string[] = [];
const handles: Database.Database[] = [];

function makeTempDir(label: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `stoa-db-acc-${label}-`));
  tempDirs.push(dir);
  return dir;
}

function track<T extends Database.Database>(handle: T): T {
  handles.push(handle);
  return handle;
}

async function freshDbModule() {
  vi.resetModules();
  return import("@/lib/db/index");
}

function tableNames(db: Database.Database): string[] {
  return (
    db
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`
      )
      .all() as Array<{ name: string }>
  )
    .map((r) => r.name)
    .sort();
}

function assertCleanSchemaShape(db: Database.Database): void {
  expect(Number(db.pragma("user_version", { simple: true }))).toBe(
    SCHEMA_USER_VERSION
  );
  expect(tableNames(db)).toEqual(EXPECTED_TABLES);
  expect(tableNames(db)).not.toContain("preferences");
  const viewCount = db
    .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'view'`)
    .get() as { n: number };
  expect(viewCount.n).toBe(0);
}

function insertWorktreeSql(owned: number | string, suffix: string): string {
  return `INSERT INTO worktrees (id, repository_path, path, owned, created_at, updated_at) VALUES ('wt-${suffix}', '/repo', '/wt/${suffix}', ${owned}, '2026-01-01', '2026-01-01')`;
}

afterEach(() => {
  for (const h of handles.splice(0)) {
    try {
      if (h.open) h.close();
    } catch {
      // Best-effort close; temp cleanup below still runs.
    }
  }
  vi.restoreAllMocks();
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 50,
    });
  }
});

describe("clean DB path resolution", () => {
  it("with DB_PATH unset and temp STOA_HOME set resolves $STOA_HOME/stoa-clean.db", () => {
    const home = makeTempDir("stoa-home");
    process.env.STOA_HOME = home;
    delete process.env.DB_PATH;
    expect(resolveDbPath()).toBe(path.join(home, "stoa-clean.db"));
    expect(resolveDbPath()).not.toBe(path.join(home, "stoa.db"));
  });
});

describe("fresh open, exact worktrees shape, reopen", () => {
  it("creates user_version=1, exactly 7 tables, 0 views, exact worktrees columns, UNIQUE path and owned CHECK, and reopens", async () => {
    const dir = makeTempDir("fresh");
    const dbFile = path.join(dir, "stoa-clean.db");
    process.env.DB_PATH = dbFile;

    const mod = await freshDbModule();
    const db1 = track(mod.initDb());
    expect(path.resolve(dbFile)).toBe(path.resolve(mod.resolveDbPath()));
    assertCleanSchemaShape(db1);

    const wtCols = (
      db1.prepare(`PRAGMA table_info(worktrees)`).all() as Array<{
        name: string;
      }>
    ).map((c) => c.name);
    expect(wtCols).toEqual(EXPECTED_WORKTREE_COLUMNS);
    expect(wtCols).toHaveLength(9);

    // auth_tokens has no scope column.
    const tokenCols = (
      db1.prepare(`PRAGMA table_info(auth_tokens)`).all() as Array<{
        name: string;
      }>
    ).map((c) => c.name);
    expect(tokenCols).not.toContain("scope");

    // path UNIQUE enforced by duplicate insert throwing (different id).
    db1.exec(insertWorktreeSql(1, "dup"));
    expect(() =>
      db1.exec(
        `INSERT INTO worktrees (id, repository_path, path, owned, created_at, updated_at) VALUES ('wt-dup-2', '/repo', '/wt/dup', 0, '2026-01-01', '2026-01-01')`
      )
    ).toThrow(/UNIQUE constraint failed: worktrees\.path/);
    // Distinct ids share no path: verify only one row survived.
    expect(
      db1.prepare(`SELECT COUNT(*) AS n FROM worktrees`).get() as { n: number }
    ).toEqual({ n: 1 });

    // owned CHECK rejects values other than 0/1 on INSERT and UPDATE, with a
    // unique path each time so UNIQUE never masks the CHECK constraint.
    expect(() => db1.exec(insertWorktreeSql(2, "owned-2"))).toThrow(
      /CHECK constraint failed/
    );
    expect(() => db1.exec(insertWorktreeSql(-1, "owned-neg"))).toThrow(
      /CHECK constraint failed/
    );
    expect(() => db1.exec(insertWorktreeSql(0, "owned-zero"))).not.toThrow();
    expect(() =>
      db1
        .prepare(`UPDATE worktrees SET owned = 5 WHERE id = 'wt-owned-zero'`)
        .run()
    ).toThrow(/CHECK constraint failed/);

    // Close and reopen the same file cleanly.
    db1.close();
    expect(fs.existsSync(dbFile)).toBe(true);

    const modReopen = await freshDbModule();
    const db2 = track(modReopen.initDb());
    assertCleanSchemaShape(db2);
    expect(
      db2.prepare(`SELECT id, path, owned FROM worktrees ORDER BY id`).all()
    ).toEqual([
      { id: "wt-dup", path: "/wt/dup", owned: 1 },
      { id: "wt-owned-zero", path: "/wt/owned-zero", owned: 0 },
    ]);
    db2.close();
  });
});

describe("refusal before journal-mode change on real files", () => {
  async function expectRefusedUntouched(
    label: string,
    setup: (db: Database.Database) => void
  ): Promise<void> {
    const dir = makeTempDir(label);
    const dbFile = path.join(dir, `${label}.db`);

    const seed = new Database(dbFile);
    seed.pragma("journal_mode = DELETE");
    setup(seed);
    // createSchema() inside setup switches to WAL; restore rollback DELETE mode
    // before closing so we test a legacy non-WAL file and clean sidecars.
    seed.pragma("journal_mode = DELETE");
    seed.close();
    expect(fs.existsSync(`${dbFile}-wal`)).toBe(false);
    expect(fs.existsSync(`${dbFile}-shm`)).toBe(false);

    const beforeBytes = fs.readFileSync(dbFile);
    const probe = new Database(dbFile, { readonly: true });
    const journalBefore = probe.pragma("journal_mode", { simple: true });
    probe.close();
    expect(journalBefore).toBe("delete");

    process.env.DB_PATH = dbFile;
    const mod = await freshDbModule();
    expect(() => mod.initDb()).toThrow(/non-clean schema/);

    const afterProbe = new Database(dbFile, { readonly: true });
    const journalAfter = afterProbe.pragma("journal_mode", {
      simple: true,
    });
    afterProbe.close();
    expect(journalAfter).toBe(journalBefore);
    expect(fs.existsSync(`${dbFile}-wal`)).toBe(false);
    expect(fs.existsSync(`${dbFile}-shm`)).toBe(false);
    expect(fs.readFileSync(dbFile).equals(beforeBytes)).toBe(true);
    // Cross-process init lock must have been released in finally.
    expect(fs.existsSync(`${dbFile}.init-lock`)).toBe(false);
  }

  it("(a) refuses user_version=0 DB containing one user table", async () => {
    await expectRefusedUntouched("v0-one-table", (db) => {
      db.exec(`CREATE TABLE historical_sessions (id TEXT PRIMARY KEY)`);
      expect(Number(db.pragma("user_version", { simple: true }))).toBe(0);
    });
  });

  it("(b) refuses a higher user_version legacy file", async () => {
    await expectRefusedUntouched("v2-legacy", (db) => {
      db.exec(`CREATE TABLE legacy_stoa (id TEXT PRIMARY KEY)`);
      db.pragma("user_version = 2");
    });
  });

  it("(c1) refuses user_version=1 with an extra table (preferences)", async () => {
    await expectRefusedUntouched("v1-extra-table", (db) => {
      createSchema(db);
      db.exec(`CREATE TABLE preferences (key TEXT PRIMARY KEY)`);
    });
  });

  it("(c2) refuses user_version=1 with a dropped table", async () => {
    await expectRefusedUntouched("v1-dropped-table", (db) => {
      createSchema(db);
      db.exec(`DROP TABLE worktrees`);
    });
  });
});

describe("~ DB_PATH override isolation", () => {
  it("expands leading ~ via home dir and writes nothing under ~/.stoa", async () => {
    const fakeHome = makeTempDir("fake-home");
    const dotStoa = path.join(fakeHome, ".stoa");
    fs.mkdirSync(dotStoa, { recursive: true });
    const decoy = path.join(dotStoa, "stoa-clean.db");
    const decoyBytes = Buffer.from("DECOY-EXISTING-STOA-HOME-DB");
    fs.writeFileSync(decoy, decoyBytes);

    vi.spyOn(os, "homedir").mockReturnValue(fakeHome);
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    process.env.STOA_HOME = path.join(fakeHome, ".stoa");
    process.env.DB_PATH = "~/custom-clean.db";

    const mod = await freshDbModule();
    const expectedTarget = path.join(fakeHome, "custom-clean.db");
    expect(mod.resolveDbPath()).toBe(expectedTarget);

    const db = track(mod.initDb());
    assertCleanSchemaShape(db);
    db.close();

    expect(fs.existsSync(expectedTarget)).toBe(true);
    // ~/.stoa contains ONLY the untouched decoy — no DB, WAL/SHM, or init-lock writes.
    expect(fs.readdirSync(dotStoa)).toEqual(["stoa-clean.db"]);
    expect(fs.readFileSync(decoy).equals(decoyBytes)).toBe(true);
  });
});
