/**
 * The answer-only /api/ask route is retired (V3 MY-006): one-shot assistant
 * calls go through /api/command/propose and /api/assistant. The route and its
 * prompt builder are gone, no source file calls the path, and retiring the
 * route leaves stored audit evidence untouched.
 */
import { existsSync, readdirSync, readFileSync } from "fs";
import path from "path";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";

const holder = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    get db() {
      return holder.db;
    },
    getDb: () => holder.db,
  };
});

import { runMigrations } from "@/lib/db/migrations";
import { createSchema } from "@/lib/db/schema";
import { queries } from "@/lib/db";
import { auditCommand, COMMAND_AUDIT_KEY } from "@/lib/command/audit";
import * as ask from "@/lib/ask";

const SOURCE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs"]);

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(full));
    else if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) out.push(full);
  }
  return out;
}

function clientAndServerSource(): string[] {
  const root = process.cwd();
  const files = [
    ...["app", "components", "contexts", "data", "hooks", "lib"].flatMap(
      (dir) => sourceFiles(path.join(root, dir))
    ),
  ];
  const serverEntry = path.join(root, "server.ts");
  if (existsSync(serverEntry)) files.push(serverEntry);
  return files;
}

function commandAuditCount(): number {
  return (
    holder.db
      .prepare(
        "SELECT COUNT(*) AS count FROM session_events WHERE session_key = ?"
      )
      .get(COMMAND_AUDIT_KEY) as { count: number }
  ).count;
}

describe("the /api/ask surface is retired", () => {
  it("has no route files under app/api/ask (requests fall through to 404)", () => {
    expect(existsSync(path.join(process.cwd(), "app", "api", "ask"))).toBe(
      false
    );
  });

  it("is called from nowhere in the client or server source", () => {
    const offenders = clientAndServerSource().filter((file) =>
      /\/api\/ask\b/.test(readFileSync(file, "utf8"))
    );
    expect(offenders).toEqual([]);
  });

  it("no longer exports the answer-only prompt builder", () => {
    expect("buildAskPrompt" in ask).toBe(false);
  });
});

describe("retiring the route keeps audit evidence", () => {
  it("leaves existing command audit rows in place and keeps appending", () => {
    const memory = new Database(":memory:");
    createSchema(memory);
    runMigrations(memory);
    holder.db = memory;
    queries
      .appendSessionEvent(memory)
      .run(COMMAND_AUDIT_KEY, "command_executed", '{"legacy":true}', 1);
    queries
      .appendSessionEvent(memory)
      .run(COMMAND_AUDIT_KEY, "workflow_proposed", '{"legacy":true}', 2);
    expect(commandAuditCount()).toBe(2);

    runMigrations(memory);

    expect(commandAuditCount()).toBe(2);
    auditCommand("command_executed", { action: "open_view" });
    expect(commandAuditCount()).toBe(3);
  });
});
