/**
 * Migration 88 — durable workflow runs + saved-workflow revision/defaults.
 * Mirrors the session-launch.test.ts pattern: rewind (DROP/DELETE from
 * _migrations) then re-run; locks that a pre-88 saved row keeps
 * builder_doc/history byte-identical and reads back revision 1 + default
 * execution defaults, and that createSchema (fresh DB) agrees with the
 * migration (same DDL).
 */
import {
  describe,
  it,
  expect,
  vi,
  beforeAll,
  beforeEach,
  afterEach,
  afterAll,
} from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

type Db = InstanceType<typeof Database>;

const migrationName = (d: Db, id: number) =>
  (
    d.prepare("SELECT name FROM _migrations WHERE id = ?").get(id) as
      { name: string } | undefined
  )?.name;

const savedColumns = (d: Db) =>
  d.prepare("PRAGMA table_info(saved_workflows)").all() as {
    name: string;
    type: string;
  }[];

function freshDb(): Db {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  return d;
}

describe("migration 88 (workflow runs + saved defaults)", () => {
  // Non-destructive tests share one DB whose migration 88 was really executed
  // and recorded by runMigrations (never pre-marked); row cleanup per test.
  let sharedDb: Db;
  let perTestDbs: Db[] = [];

  beforeAll(() => {
    sharedDb = freshDb();
  });

  beforeEach(() => {
    sharedDb.prepare("DELETE FROM workflow_runs").run();
  });

  afterEach(() => {
    for (const d of perTestDbs.splice(0)) d.close();
  });

  afterAll(() => {
    sharedDb.close();
  });

  // Schema-mutating tests get their own fresh DB (closed in afterEach).
  function perTestDb(): Db {
    const d = freshDb();
    perTestDbs.push(d);
    return d;
  }

  it("a fresh DB has the columns and the workflow_runs table; 88 is recorded", () => {
    const d = sharedDb;
    const cols = Object.fromEntries(
      savedColumns(d).map((c) => [c.name, c.type])
    );
    expect(cols.revision).toBe("INTEGER");
    expect(cols.execution_defaults_json).toBe("TEXT");
    expect(cols.source_manifest_json).toBe("TEXT");
    expect(
      d
        .prepare(
          `SELECT name FROM sqlite_master WHERE type='table' AND name='workflow_runs'`
        )
        .get()
    ).toBeTruthy();
    expect(migrationName(d, 88)).toBe("add_workflow_runs_and_saved_defaults");
  });

  it("rewind + re-run: an old saved row keeps builder_doc/history byte-identical", () => {
    const d = perTestDb();
    const DOC =
      '{"name":"old","workingDirectory":"/repo","nodes":[],"notes":[]}';
    const HISTORY = '[{"id":"h1","name":"1 step","createdAt":"z"}]';
    d.prepare(
      `INSERT INTO saved_workflows (id, name, builder_doc, history) VALUES (?, ?, ?, ?)`
    ).run("wf-old", "Old flow", DOC, HISTORY);

    // Rewind to a pre-88 database: drop the new columns/table, unrecord 88.
    d.exec("ALTER TABLE saved_workflows DROP COLUMN revision");
    d.exec("ALTER TABLE saved_workflows DROP COLUMN execution_defaults_json");
    d.exec("ALTER TABLE saved_workflows DROP COLUMN source_manifest_json");
    d.exec("DROP TABLE workflow_runs");
    d.prepare("DELETE FROM _migrations WHERE id = ?").run(88);
    expect(savedColumns(d).some((c) => c.name === "revision")).toBe(false);

    // Re-run (an unrecorded re-run reaches the guarded migration body).
    runMigrations(d);
    expect(savedColumns(d).some((c) => c.name === "revision")).toBe(true);
    expect(migrationName(d, 88)).toBe("add_workflow_runs_and_saved_defaults");

    const row = d
      .prepare(`SELECT * FROM saved_workflows WHERE id = ?`)
      .get("wf-old") as {
      builder_doc: string;
      history: string;
      revision: number;
      execution_defaults_json: string | null;
      source_manifest_json: string | null;
    };
    // Byte-identical content, revision defaults to 1, defaults columns NULL.
    expect(row.builder_doc).toBe(DOC);
    expect(row.history).toBe(HISTORY);
    expect(row.revision).toBe(1);
    expect(row.execution_defaults_json).toBeNull();
    expect(row.source_manifest_json).toBeNull();
  });

  it("re-running a recorded 88 is a no-op (exactly one revision column)", () => {
    const d = sharedDb;
    runMigrations(d);
    expect(savedColumns(d).filter((c) => c.name === "revision")).toHaveLength(
      1
    );
    // And the table was not recreated (its rows survive).
    d.prepare(
      `INSERT INTO workflow_runs (id, name, spec_json, state_json, status) VALUES ('r1','n','{}','{}','pending')`
    ).run();
    runMigrations(d);
    expect(
      (
        d.prepare(`SELECT COUNT(*) AS n FROM workflow_runs`).get() as {
          n: number;
        }
      ).n
    ).toBe(1);
  });

  it("workflow_runs carries the full durable shape (unique idempotency key)", () => {
    const d = sharedDb;
    const insert = d.prepare(
      `INSERT INTO workflow_runs
       (id, definition_id, definition_revision, name, spec_json, state_json,
        status, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insert.run(
      "r1",
      "wf1",
      3,
      "Run",
      '{"name":"Run"}',
      "{}",
      "pending",
      "key-1"
    );
    // A second row with the SAME idempotency key is rejected (UNIQUE).
    expect(() =>
      insert.run("r2", null, null, "Run2", "{}", "{}", "pending", "key-1")
    ).toThrow(/UNIQUE/);
    // A row with no idempotency key is fine (NULLs don't collide).
    expect(() =>
      insert.run("r3", null, null, "Run3", "{}", "{}", "running", null)
    ).not.toThrow();
  });

  it("an unrecorded re-run without the saved_workflows table does not throw", () => {
    const d = perTestDb();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      d.exec("DROP TABLE saved_workflows");
      d.prepare("DELETE FROM _migrations WHERE id = ?").run(88);
      expect(() => runMigrations(d)).not.toThrow();
    } finally {
      log.mockRestore();
    }
  });
});
