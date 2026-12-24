/**
 * dispatch-ui-B5: when a worker fails to start, dispatchOne marks the dispatch
 * row 'failed' and resolves; the action routes must surface that as a 500 with
 * an error message instead of 200 "Dispatched".
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const holder = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
}));
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return { ...actual, getDb: () => holder.db };
});

const dispatchOneMock = vi.hoisted(() => vi.fn());
vi.mock("@/lib/dispatch/dispatcher", () => ({
  dispatchOne: dispatchOneMock,
}));

import { POST as dispatchActionPOST } from "@/app/api/dispatch/dispatches/[id]/route";
import { POST as openIssuesPOST } from "@/app/api/dispatch/repos/[id]/open-issues/route";
import { queries } from "@/lib/db";
import type { IssueDispatch } from "@/lib/dispatch/types";

const START_FAILED_ERROR =
  "The worker failed to start. Check the server log, then Retry it from In flight.";

function req(url: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      host: "localhost",
      "x-stoa-scope": "admin",
    },
    body: JSON.stringify(body),
  });
}

function setNextDispatchStatus(status: "failed" | "dispatched") {
  dispatchOneMock.mockImplementation(
    async (_repo: unknown, row: IssueDispatch) => {
      queries.updateDispatchStatus(holder.db).run(status, row.id);
    }
  );
}

beforeEach(() => {
  const mem = new Database(":memory:");
  createSchema(mem);
  runMigrations(mem);
  holder.db = mem;
  queries
    .createDispatchRepo(holder.db)
    .run(
      "repo-gh",
      "/tmp/x",
      "owner/repo",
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
  dispatchOneMock.mockReset();
});

afterEach(() => {
  holder.db.close();
});

describe("POST /api/dispatch/dispatches/[id] — failed worker start", () => {
  it("approve returns 500 with the error message when dispatchOne marks the row failed", async () => {
    queries
      .upsertDispatchCandidate(holder.db)
      .run("d1", "repo-gh", 7, "Fix login", null, null);
    setNextDispatchStatus("failed");

    const res = await dispatchActionPOST(
      req("/api/dispatch/dispatches/d1", { action: "approve" }),
      { params: Promise.resolve({ id: "d1" }) }
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: START_FAILED_ERROR });
  });

  it("approve returns 200 and the row when dispatchOne dispatches it", async () => {
    queries
      .upsertDispatchCandidate(holder.db)
      .run("d2", "repo-gh", 8, "Fix logout", null, null);
    setNextDispatchStatus("dispatched");

    const res = await dispatchActionPOST(
      req("/api/dispatch/dispatches/d2", { action: "approve" }),
      { params: Promise.resolve({ id: "d2" }) }
    );
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.dispatch.id).toBe("d2");
    expect(body.dispatch.status).toBe("dispatched");
  });
});

describe("POST /api/dispatch/repos/[id]/open-issues — failed worker start", () => {
  it("returns 500 with the error message when dispatchOne marks the row failed", async () => {
    setNextDispatchStatus("failed");

    const res = await openIssuesPOST(
      req("/api/dispatch/repos/repo-gh/open-issues", {
        number: 9,
        title: "Fix crash",
      }),
      { params: Promise.resolve({ id: "repo-gh" }) }
    );
    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: START_FAILED_ERROR });
  });
});
