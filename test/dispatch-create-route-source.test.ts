/**
 * #34 round-2 regression: POST /api/dispatch/issues/create must NOT run `gh`
 * against a non-github (Linear) repo. `createIssue` (which shells out to `gh
 * issue create --repo <slug>`) ran unconditionally before the source gate, so a
 * Linear repo + a GitHub-issue create would `gh … --repo linear:TEAM` and 500.
 * The route now rejects it with a 400 BEFORE createIssue — proven here by a
 * createIssue spy that must never be called for a Linear repo.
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

// The gh-spawning call — must never fire for a Linear repo.
const createIssueSpy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/dispatch/create", () => ({
  createIssue: createIssueSpy,
}));

// The planner spawner — must never fire for a Linear repo (gh-only feature).
const spawnPlannerSpy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/dispatch/planner", () => ({
  spawnPlanner: spawnPlannerSpy,
  DEFAULT_TASK_CAP: 8,
  getPlanRun: vi.fn(),
  cleanupPlanRun: vi.fn(),
}));

import { POST } from "@/app/api/dispatch/issues/create/route";
import { POST as PLAN_POST } from "@/app/api/dispatch/plan/route";
import { POST as APPROVE_POST } from "@/app/api/dispatch/plan/[id]/approve/route";
import { getPlanRun, cleanupPlanRun } from "@/lib/dispatch/planner";
import { queries } from "@/lib/db";

function req(body: unknown): NextRequest {
  return {
    json: async () => body,
    headers: new Headers({ host: "localhost" }),
  } as unknown as NextRequest;
}

beforeAll(() => {
  const mem = new Database(":memory:");
  createSchema(mem);
  runMigrations(mem);
  holder.db = mem;
  // A Linear-tracked repo (linear: slug).
  queries
    .createDispatchRepo(holder.db)
    .run(
      "repo-linear",
      "/tmp/x",
      "linear:ENG",
      "claude",
      5,
      2,
      null,
      "main",
      "review",
      1,
      0,
      0,
      0,
      0,
      null,
      null
    );
  queries
    .createDispatchRepo(holder.db)
    .run(
      "repo-github",
      "/tmp/gh",
      "octo/repo",
      "claude",
      5,
      2,
      null,
      "main",
      "review",
      1,
      0,
      0,
      0,
      0,
      null,
      null
    );
});

afterAll(() => {
  holder.db.close();
});

describe("POST /api/dispatch/issues/create — source gating (#34)", () => {
  it("400s a GitHub-issue create for a Linear repo and NEVER spawns gh", async () => {
    createIssueSpy.mockClear();
    const res = await POST(
      req({
        repoId: "repo-linear",
        title: "Fix login",
        source: "github",
        disposition: "backlog",
      })
    );
    expect(res.status).toBe(400);
    // The gh-spawning path must not have run.
    expect(createIssueSpy).not.toHaveBeenCalled();
  });
});

describe("POST /api/dispatch/plan — planner is GitHub-only (#34)", () => {
  it("400s a planner run for a Linear repo and NEVER spawns a planner worker", async () => {
    spawnPlannerSpy.mockClear();
    const res = await PLAN_POST(
      req({ repoId: "repo-linear", spec: "decompose the auth refactor" })
    );
    expect(res.status).toBe(400);
    expect(spawnPlannerSpy).not.toHaveBeenCalled();
  });
});

describe("POST /api/dispatch/plan/[id]/approve — mid-way gh failure", () => {
  it("returns the already-filed tasks and keeps the plan when a later createIssue rejects", async () => {
    const cleanup = vi.mocked(cleanupPlanRun);
    vi.mocked(getPlanRun).mockReturnValue({
      repoId: "repo-github",
    } as never);
    cleanup.mockClear();
    createIssueSpy
      .mockReset()
      .mockResolvedValueOnce({
        number: 101,
        url: "https://github.com/octo/repo/issues/101",
      })
      .mockRejectedValueOnce(new Error("gh timed out"));

    const res = await APPROVE_POST(
      req({
        tasks: [
          { title: "First task", body: "body 1", claims: ["lib/a.ts"] },
          { title: "Second task", body: "body 2", claims: ["lib/b.ts"] },
        ],
      }),
      { params: Promise.resolve({ id: "plan-1" }) }
    );
    const body = await res.json();

    expect(body.created).toHaveLength(1);
    expect(body.created[0].title).toBe("First task");
    expect(body.error).toBeTruthy();
    const count = holder.db
      .prepare("SELECT COUNT(*) AS n FROM issue_dispatches WHERE repo_id = ?")
      .get("repo-github") as { n: number };
    expect(count.n).toBe(1);
    expect(cleanup).not.toHaveBeenCalled();
  });
});
