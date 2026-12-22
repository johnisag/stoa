import { beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

type Db = InstanceType<typeof Database>;
let db: Db;

function freshDb(): Db {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  return memory;
}

function indexSql(d: Db, name: string): string {
  return (
    (
      d
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = ?"
        )
        .get(name) as { sql: string } | undefined
    )?.sql.replace(/\s+/g, " ") ?? ""
  );
}

function expectV3Indexes(d: Db) {
  expect(indexSql(d, "idx_assistant_conversations_status")).toContain(
    "(status, last_message_at DESC)"
  );
  expect(indexSql(d, "idx_assistant_conversations_project")).toContain(
    "(project_id, last_message_at DESC)"
  );
  expect(indexSql(d, "idx_assistant_messages_sequence")).toContain(
    "(conversation_id, sequence DESC)"
  );
  expect(indexSql(d, "idx_schedule_runs_due")).toContain(
    "(schedule_id, scheduled_for DESC)"
  );
  expect(indexSql(d, "idx_schedule_runs_status_due")).toContain(
    "(status, scheduled_for)"
  );
}

beforeEach(() => {
  db = freshDb();
});

describe("V3 normative indexes", () => {
  it("creates the assistant and occurrence indexes in a fresh schema", () => {
    expectV3Indexes(db);
  });

  it("creates the same indexes when migrations 89 and 90 build the tables", () => {
    db.exec("DROP TABLE schedule_runs");
    db.exec("DROP TABLE assistant_messages");
    db.exec("DROP TABLE assistant_conversations");
    db.prepare("DELETE FROM _migrations WHERE id IN (89, 90)").run();

    runMigrations(db);
    expectV3Indexes(db);
  });
});
