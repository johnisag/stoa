/**
 * Regression test for remote admin callers on Dispatch board actions:
 * POST /api/dispatch/dispatches/[id] and .../merge must accept an admin-scoped
 * caller from a non-loopback address (e.g. a phone over Tailscale) and still
 * reject a caller without admin scope.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import Database from "better-sqlite3";
import { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const holder = vi.hoisted(() => ({
  db: null as unknown as import("better-sqlite3").Database,
}));
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return { ...actual, getDb: () => holder.db };
});

const mergePRMock = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/dispatch/merge", () => ({
  mergePR: mergePRMock,
}));

import { POST as ACTION_POST } from "@/app/api/dispatch/dispatches/[id]/route";
import { POST as MERGE_POST } from "@/app/api/dispatch/dispatches/[id]/merge/route";
import { queries } from "@/lib/db";

beforeAll(() => {
  const mem = new Database(":memory:");
  createSchema(mem);
  runMigrations(mem);
  holder.db = mem;
  queries
    .createDispatchRepo(mem)
    .run(
      "r1",
      "/tmp/repo",
      "o/r",
      "claude",
      5,
      5,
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

beforeEach(() => {
  holder.db.exec("DELETE FROM issue_dispatches;");
  mergePRMock.mockClear();
});

afterAll(() => {
  holder.db.close();
});

function post(
  id: string,
  subpath: string,
  body: unknown,
  scope?: "admin"
): NextRequest {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-stoa-remote-addr": "100.64.0.5",
  };
  if (scope) headers["x-stoa-scope"] = scope;
  return new NextRequest(
    `http://stoa.local/api/dispatch/dispatches/${id}${subpath}`,
    {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    }
  );
}

function insertRow(id: string, status: string, prNumber?: number): void {
  holder.db
    .prepare(
      `INSERT INTO issue_dispatches (id, repo_id, issue_number, status, pr_number, worktree_path)
       VALUES (?, 'r1', 42, ?, ?, '/tmp/repo')`
    )
    .run(id, status, prNumber ?? null);
}

function statusOf(id: string): string {
  return (
    holder.db
      .prepare(`SELECT status FROM issue_dispatches WHERE id = ?`)
      .get(id) as { status: string }
  ).status;
}

describe("dispatch action routes — remote admin scope", () => {
  it("allows an admin-scoped remote caller to cancel a pending dispatch", async () => {
    insertRow("cancel-admin", "pending");
    const res = await ACTION_POST(
      post("cancel-admin", "", { action: "cancel" }, "admin"),
      { params: Promise.resolve({ id: "cancel-admin" }) }
    );
    expect(res.status).toBe(200);
    expect(statusOf("cancel-admin")).toBe("cancelled");
  });

  it("rejects a cancel without the admin scope header and leaves the row pending", async () => {
    insertRow("cancel-remote", "pending");
    const res = await ACTION_POST(
      post("cancel-remote", "", { action: "cancel" }),
      { params: Promise.resolve({ id: "cancel-remote" }) }
    );
    expect(res.status).toBe(403);
    expect(statusOf("cancel-remote")).toBe("pending");
  });

  it("returns 403 without admin scope and does not 403 for admin on merge", async () => {
    insertRow("merge-remote", "pr_open", 7);

    const denied = await MERGE_POST(post("merge-remote", "/merge", {}), {
      params: Promise.resolve({ id: "merge-remote" }),
    });
    expect(denied.status).toBe(403);
    expect(mergePRMock).not.toHaveBeenCalled();
    expect(statusOf("merge-remote")).toBe("pr_open");

    const allowed = await MERGE_POST(
      post("merge-remote", "/merge", {}, "admin"),
      { params: Promise.resolve({ id: "merge-remote" }) }
    );
    expect(allowed.status).not.toBe(403);
    expect(allowed.status).toBe(200);
    expect(mergePRMock).toHaveBeenCalledTimes(1);
    expect(statusOf("merge-remote")).toBe("merged");
  });
});
