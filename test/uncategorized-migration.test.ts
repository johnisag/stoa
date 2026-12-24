/**
 * Migration 93 — `uncategorized` placeholder project removed.
 *
 * Fresh databases never create `projects.is_uncategorized` or seed the
 * `'uncategorized'` row. Upgrading databases convert legacy
 * `sessions.project_id = 'uncategorized'` (including server-owned sessions
 * guarded by trg_sessions_launch_profile_immutable) to NULL, delete the
 * placeholder and its dependent project rows without touching real projects,
 * and drop `is_uncategorized` when present — atomically and idempotently.
 */
import { createHash } from "node:crypto";
import { describe, it, expect } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import { queries } from "@/lib/db/queries";

type Db = InstanceType<typeof Database>;

function freshDb(): Db {
  const d = new Database(":memory:");
  d.pragma("foreign_keys = ON");
  createSchema(d);
  runMigrations(d);
  return d;
}

const projectColumns = (d: Db) =>
  (d.prepare(`PRAGMA table_info(projects)`).all() as { name: string }[]).map(
    (c) => c.name
  );

const triggerNames = (d: Db) =>
  (
    d
      .prepare(
        `SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'sessions' ORDER BY name`
      )
      .all() as { name: string }[]
  ).map((r) => r.name);

const insertProject = (d: Db, id: string, sortOrder = 1) =>
  d
    .prepare(
      `INSERT INTO projects (id, name, working_directory, sort_order)
       VALUES (?, ?, ?, ?)`
    )
    .run(id, `Project ${id}`, `/repo/${id}`, sortOrder);

function insertInteractiveSession(
  d: Db,
  id: string,
  projectId: string | null
): void {
  queries
    .createSession(d)
    .run(
      id,
      id,
      `tmux-${id}`,
      `/repo/${id}`,
      null,
      null,
      null,
      "sessions",
      "claude",
      0,
      projectId
    );
}

function insertServerOwnedSession(
  d: Db,
  id: string,
  projectId: string | null
): void {
  const role = "fleet_worker";
  const json = JSON.stringify({ role, sessionId: id });
  const hash = createHash("sha256").update(json).digest("hex");
  d.prepare(
    `INSERT INTO sessions (
       id, name, tmux_name, working_directory, project_id,
       session_role, launch_profile_json, launch_profile_hash
     ) VALUES (?, ?, ?, '/repo', ?, ?, ?, ?)`
  ).run(id, id, `tmux-${id}`, projectId, role, json, hash);
}

const sessionProject = (d: Db, id: string) =>
  (
    d.prepare(`SELECT project_id FROM sessions WHERE id = ?`).get(id) as
      { project_id: string | null } | undefined
  )?.project_id;

const placeholderCount = (d: Db) =>
  (
    d
      .prepare(`SELECT COUNT(*) AS n FROM projects WHERE id = 'uncategorized'`)
      .get() as { n: number }
  ).n;

/**
 * Rebuild the pre-93 state after a normal migrate-to-latest run:
 * - re-add `is_uncategorized` (unless `withFlagColumn` is false, simulating an
 *   older DB where the column was never added by a migration);
 * - restore a legacy NO ACTION `dev_servers.project_id` FK (migration 10 shape);
 * - seed the placeholder project, sessions (incl. server-owned), child rows and
 *   SET NULL rows, and unrecord migration 93.
 */
function seedPre93State(d: Db, withFlagColumn = true): void {
  if (withFlagColumn) {
    d.exec(
      `ALTER TABLE projects ADD COLUMN is_uncategorized INTEGER NOT NULL DEFAULT 0`
    );
    d.exec(
      `INSERT INTO projects (id, name, working_directory, is_uncategorized, sort_order)
       VALUES ('uncategorized', 'Uncategorized', '~', 1, 999999)`
    );
  } else {
    d.exec(
      `INSERT INTO projects (id, name, working_directory, sort_order)
       VALUES ('uncategorized', 'Uncategorized', '~', 999999)`
    );
  }

  // Legacy migration-10 dev_servers shape: NO ACTION FK, nullable project_id.
  d.exec(`
    DROP TABLE dev_servers;
    CREATE TABLE dev_servers (
      id TEXT PRIMARY KEY,
      project_id TEXT REFERENCES projects(id),
      name TEXT NOT NULL DEFAULT ''
    );
  `);

  insertProject(d, "real-proj", 2);
  insertProject(d, "proj-b", 1);

  insertInteractiveSession(d, "s-interactive-uncat", "uncategorized");
  insertInteractiveSession(d, "s-interactive-real", "real-proj");
  insertInteractiveSession(d, "s-interactive-null", null);
  insertServerOwnedSession(d, "s-server-uncat", "uncategorized");
  insertServerOwnedSession(d, "s-server-real", "real-proj");

  d.prepare(
    `INSERT INTO dev_servers (id, project_id, name) VALUES ('ds-uncat', 'uncategorized', 'u'), ('ds-real', 'real-proj', 'r')`
  ).run();

  d.prepare(
    `INSERT INTO project_dev_servers (id, project_id, name, command) VALUES ('pds-u', 'uncategorized', 'web', 'npm run dev'), ('pds-r', 'real-proj', 'web', 'npm run dev')`
  ).run();
  d.prepare(
    `INSERT INTO project_startup_commands (id, project_id, name, command) VALUES ('psc-u', 'uncategorized', 'setup', 'npm ci'), ('psc-r', 'real-proj', 'setup', 'npm ci')`
  ).run();
  d.prepare(
    `INSERT INTO project_repositories (id, project_id, name, path) VALUES ('pr-u', 'uncategorized', 'repo', '/repo/u'), ('pr-r', 'real-proj', 'repo', '/repo/r')`
  ).run();
  d.prepare(
    `INSERT INTO playbooks (id, name, body, project_id) VALUES ('pb-u', 'u', 'body', 'uncategorized'), ('pb-r', 'r', 'body', 'real-proj')`
  ).run();
  d.prepare(
    `INSERT INTO dispatch_repos (id, repo_path, repo_slug, project_id) VALUES ('dr-u', '/repo/u', 'o/u', 'uncategorized'), ('dr-r', '/repo/r', 'o/r', 'real-proj')`
  ).run();

  d.prepare(`DELETE FROM _migrations WHERE id = 93`).run();
}

describe("migration 93 (drop uncategorized project)", () => {
  it("fresh DB has no seed row, no is_uncategorized column, and records 93", () => {
    const d = freshDb();
    expect(projectColumns(d)).not.toContain("is_uncategorized");
    expect(placeholderCount(d)).toBe(0);
    expect(
      (d.prepare(`SELECT COUNT(*) AS n FROM projects`).get() as { n: number }).n
    ).toBe(0);
    expect(
      d.prepare(`SELECT name FROM _migrations WHERE id = 93`).get()
    ).toEqual({ name: "drop_uncategorized_project" });

    // createSchema + runMigrations run on EVERY initDb() open: neither the seed
    // nor the column may come back on reopen/replay.
    createSchema(d);
    runMigrations(d);
    runMigrations(d);
    expect(placeholderCount(d)).toBe(0);
    expect(projectColumns(d)).not.toContain("is_uncategorized");
  });

  it("upgrade from 92 nulls legacy sessions (incl. server-owned) and removes only the placeholder", () => {
    const d = freshDb();
    seedPre93State(d, true);
    expect(triggerNames(d)).toContain("trg_sessions_launch_profile_immutable");

    runMigrations(d);

    expect(placeholderCount(d)).toBe(0);
    expect(projectColumns(d)).not.toContain("is_uncategorized");
    expect(d.pragma("foreign_key_check")).toEqual([]);

    // Placeholder sessions survive with NULL project_id, even server-owned ones.
    expect(sessionProject(d, "s-interactive-uncat")).toBeNull();
    expect(sessionProject(d, "s-server-uncat")).toBeNull();
    // Sessions on real projects or already NULL are untouched.
    expect(sessionProject(d, "s-interactive-real")).toBe("real-proj");
    expect(sessionProject(d, "s-server-real")).toBe("real-proj");
    expect(sessionProject(d, "s-interactive-null")).toBeNull();

    // Real user projects survive.
    const ids = (
      d.prepare(`SELECT id FROM projects ORDER BY id`).all() as {
        id: string;
      }[]
    ).map((r) => r.id);
    expect(ids).toEqual(["proj-b", "real-proj"]);
    expect(
      d.prepare(`SELECT COUNT(*) AS n FROM sessions WHERE id LIKE 's-%'`).get()
    ).toEqual({ n: 5 });
  });

  it("restores both launch-profile triggers and keeps server-owned profiles immutable", () => {
    const d = freshDb();
    seedPre93State(d, true);

    runMigrations(d);

    for (const name of [
      "trg_sessions_launch_profile_immutable",
      "trg_sessions_launch_profile_insert_valid",
    ]) {
      expect(triggerNames(d)).toContain(name);
    }
    expect(() =>
      d.exec(
        `UPDATE sessions SET project_id = 'real-proj' WHERE id = 's-server-uncat'`
      )
    ).toThrow(/session launch profile is immutable/);
    expect(() =>
      d.exec(
        `UPDATE sessions SET worker_task = 'changed' WHERE id = 's-server-uncat'`
      )
    ).toThrow(/session launch profile is immutable/);
    // Ordinary interactive sessions can still be re-bound to a real project.
    d.exec(
      `UPDATE sessions SET project_id = 'real-proj' WHERE id = 's-interactive-uncat'`
    );
    expect(sessionProject(d, "s-interactive-uncat")).toBe("real-proj");
    // Insert-valid trigger is live too.
    expect(() =>
      d
        .prepare(
          `INSERT INTO sessions (id, name, session_role, launch_profile_json)
           VALUES ('bad', 'bad', 'fleet_worker', 'not-json')`
        )
        .run()
    ).toThrow(/invalid session launch profile/);
  });

  it("cleans placeholder dev_servers (legacy NO ACTION FK), cascades child rows, SET NULLs others, and preserves real project children", () => {
    const d = freshDb();
    seedPre93State(d, true);

    runMigrations(d);

    const countFor = (table: string, projectId: string) =>
      (
        d
          .prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE project_id = ?`)
          .get(projectId) as { n: number }
      ).n;

    // NO ACTION dev_servers rows for the placeholder cannot block deletion and
    // are removed explicitly; real project's dev server survives.
    expect(d.prepare(`SELECT id FROM dev_servers ORDER BY id`).all()).toEqual([
      { id: "ds-real" },
    ]);

    // CASCADE children for the placeholder are gone; real project's remain.
    for (const table of [
      "project_dev_servers",
      "project_startup_commands",
      "project_repositories",
      "playbooks",
    ]) {
      expect(countFor(table, "uncategorized")).toBe(0);
      expect(countFor(table, "real-proj")).toBe(1);
    }

    // ON DELETE SET NULL references keep their rows with NULL project_id.
    expect(
      d.prepare(`SELECT project_id FROM dispatch_repos WHERE id = 'dr-u'`).get()
    ).toEqual({ project_id: null });
    expect(countFor("dispatch_repos", "real-proj")).toBe(1);
    expect(d.pragma("foreign_key_check")).toEqual([]);
  });

  it("handles a legacy DB whose projects table never had is_uncategorized", () => {
    const d = freshDb();
    seedPre93State(d, false);
    expect(projectColumns(d)).not.toContain("is_uncategorized");

    runMigrations(d);

    expect(placeholderCount(d)).toBe(0);
    expect(projectColumns(d)).not.toContain("is_uncategorized");
    expect(sessionProject(d, "s-interactive-uncat")).toBeNull();
    expect(sessionProject(d, "s-server-uncat")).toBeNull();
    expect(d.pragma("foreign_key_check")).toEqual([]);
  });

  it("is replay-safe even when migration 93 is re-applied over migrated data", () => {
    const d = freshDb();
    seedPre93State(d, true);
    runMigrations(d);
    runMigrations(d);

    // Force the migration body to run a second time via the runner.
    d.prepare(`DELETE FROM _migrations WHERE id = 93`).run();
    expect(() => runMigrations(d)).not.toThrow();
    expect(placeholderCount(d)).toBe(0);
    expect(projectColumns(d)).not.toContain("is_uncategorized");
    expect(d.pragma("foreign_key_check")).toEqual([]);
  });

  it("rolls back atomically (including trigger restoration) if a statement fails mid-migration", () => {
    const d = freshDb();
    seedPre93State(d, true);
    // Fail when the migration tries to delete the placeholder project — after
    // the session UPDATE and trigger drop have already run inside the tx.
    d.exec(`
      CREATE TRIGGER test_abort_placeholder_delete
      BEFORE DELETE ON projects
      WHEN OLD.id = 'uncategorized'
      BEGIN
        SELECT RAISE(ABORT, 'simulated delete failure');
      END;
    `);

    expect(() => runMigrations(d)).toThrow(/simulated delete failure/);
    expect(d.inTransaction).toBe(false);
    // Pre-93 state is fully intact and 93 was NOT recorded as applied.
    expect(projectColumns(d)).toContain("is_uncategorized");
    expect(placeholderCount(d)).toBe(1);
    expect(sessionProject(d, "s-server-uncat")).toBe("uncategorized");
    expect(sessionProject(d, "s-interactive-uncat")).toBe("uncategorized");
    expect(triggerNames(d)).toContain("trg_sessions_launch_profile_immutable");
    expect(() =>
      d.exec(
        `UPDATE sessions SET project_id = 'real-proj' WHERE id = 's-server-uncat'`
      )
    ).toThrow(/session launch profile is immutable/);
    expect(
      d.prepare(`SELECT 1 FROM _migrations WHERE id = 93`).get()
    ).toBeUndefined();

    // Dropping the fault and re-running succeeds cleanly.
    d.exec(`DROP TRIGGER test_abort_placeholder_delete`);
    runMigrations(d);
    expect(placeholderCount(d)).toBe(0);
    expect(sessionProject(d, "s-server-uncat")).toBeNull();
  });

  it("queries.getAllProjects orders by sort_order, name without placeholder ordering, and deleteProject works", () => {
    const d = freshDb();
    insertProject(d, "z-later", 5);
    insertProject(d, "a-first", 5);
    insertProject(d, "first-sort", 1);

    const all = queries.getAllProjects(d).all() as { id: string }[];
    expect(all.map((p) => p.id)).toEqual(["first-sort", "a-first", "z-later"]);
    // Queries never prepare statements referencing the dropped column.
    expect(queries.deleteProject(d).run("first-sort").changes).toBe(1);
  });
});
