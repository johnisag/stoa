/**
 * Auto mode (POST /api/sessions/[id]/ceremony) spawns reviewers/fixers with the
 * session's own agent and hands them the task ONLY as a launch prompt. FreeHand
 * has no launch-prompt flag, so its reviewers would start with no task and the
 * ceremony would sit in "reviewing" forever. The route must reject it with a
 * 400 BEFORE the live `gh` PR lookup — proven by a spy that must never fire.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from "vitest";
import Database from "better-sqlite3";
import type { NextRequest } from "next/server";
import { createSchema } from "../lib/db/schema";
import { runMigrations } from "../lib/db/migrations";

const holder = vi.hoisted(() => ({
  db: null as unknown as import("better-sqlite3").Database,
}));
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return { ...actual, getDb: () => holder.db };
});

const prLookupSpy = vi.hoisted(() => vi.fn(async () => null));
vi.mock("@/lib/dispatch/issues", () => ({
  getPRForBranchAnyState: prLookupSpy,
}));
vi.mock("@/lib/dispatch/merge", () => ({ mergePR: vi.fn() }));

import { POST } from "@/app/api/sessions/[id]/ceremony/route";
import { queries } from "@/lib/db";

function req(): NextRequest {
  return {
    json: async () => ({}),
    headers: new Headers({ host: "localhost" }),
  } as unknown as NextRequest;
}

function insertSession(id: string, agent: string) {
  queries
    .createSession(holder.db)
    .run(
      id,
      `sess-${id}`,
      id,
      "/repo",
      null,
      "",
      null,
      "sessions",
      agent,
      0,
      null
    );
  holder.db
    .prepare(
      `UPDATE sessions SET worktree_path = ?, branch_name = ? WHERE id = ?`
    )
    .run("/repo-wt", "feature/x", id);
}

const post = (id: string) => POST(req(), { params: Promise.resolve({ id }) });

beforeAll(() => {
  holder.db = new Database(":memory:");
  createSchema(holder.db);
  runMigrations(holder.db);
  insertSession("fh", "freehand");
  insertSession("cl", "claude");
});

afterAll(() => holder.db.close());

describe("POST /api/sessions/[id]/ceremony — agent gate", () => {
  it("rejects a FreeHand session before the PR lookup", async () => {
    prLookupSpy.mockClear();
    const res = await post("fh");
    expect(res.status).toBe(400);
    // Windows hits the host gate first; macOS/Linux the launch-prompt gate.
    expect((await res.json()).error).toMatch(/launch prompt|macOS and Linux/);
    expect(prLookupSpy).not.toHaveBeenCalled();
  });

  it("lets a Claude session through to the PR lookup", async () => {
    prLookupSpy.mockClear();
    const res = await post("cl");
    expect(prLookupSpy).toHaveBeenCalledTimes(1);
    // No open PR (spy returns null) → the route's own "open one first" 400.
    expect(res.status).toBe(400);
    expect((await res.json()).error).toMatch(/No open PR/);
  });
});
