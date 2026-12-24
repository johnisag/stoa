/** POST /api/git/commit-message must refuse paths outside the workspace. */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import Database from "better-sqlite3";
import type { NextRequest } from "next/server";
import { createSchema } from "../lib/db/schema";
import { runMigrations } from "../lib/db/migrations";

const holder = vi.hoisted(() => ({
  db: null as unknown as import("better-sqlite3").Database,
  runClaudeOneshot: vi.fn(),
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return { ...actual, getDb: () => holder.db };
});
vi.mock("@/lib/claude-oneshot", () => ({
  runClaudeOneshot: holder.runClaudeOneshot,
}));

import { POST } from "@/app/api/git/commit-message/route";

describe("POST /api/git/commit-message", () => {
  beforeAll(() => {
    holder.db = new Database(":memory:");
    createSchema(holder.db);
    runMigrations(holder.db);
  });
  afterAll(() => {
    holder.db.close();
  });

  it("returns 403 for a path outside the allowed workspace", async () => {
    const res = await POST(
      new Request("http://localhost/api/git/commit-message", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: "/stoa-commit-message-denied-xyz" }),
      }) as unknown as NextRequest
    );
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe(
      "Path is outside the allowed workspace"
    );
    expect(holder.runClaudeOneshot).not.toHaveBeenCalled();
  });
});
