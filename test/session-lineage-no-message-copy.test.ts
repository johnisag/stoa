/**
 * After retiring the pre-terminal `messages` copy/export path, session lineage
 * still works: create-with-parent, plain fork, and snapshot fork keep
 * `parent_session_id`, `forkMode`/`seeded`, and checkpoint/worktree origin while
 * neither returning `messagesCopied` nor copying legacy `messages` rows (and the
 * parent's historical rows stay intact). Snapshot-fork rollback still reclaims
 * the half-built session row and worktree.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { randomUUID } from "crypto";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync } from "fs";
import path from "path";
import type { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import { tmpDir } from "@/lib/platform";

const holder = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
}));

const mocks = vi.hoisted(() => ({
  prepareSnapshotFork: vi.fn(),
  createCheckpoint: vi.fn(),
  deleteWorktree: vi.fn(async () => undefined),
  capture: vi.fn(async () => "parent scrollback"),
  enqueuePrompt: vi.fn(),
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

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({ capture: mocks.capture }),
}));

vi.mock("@/lib/session-cost", () => ({
  readClaudeSessionUsage: vi.fn(async () => null),
}));

vi.mock("@/lib/prompt-queue", () => ({
  enqueuePrompt: mocks.enqueuePrompt,
}));

vi.mock("@/lib/checkpoints", () => ({
  prepareForkFromSnapshot: mocks.prepareSnapshotFork,
  createCheckpoint: mocks.createCheckpoint,
  buildForkFeatureName: () => "lineage-fork",
}));

vi.mock("@/lib/worktrees", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worktrees")>();
  return { ...actual, deleteWorktree: mocks.deleteWorktree };
});

import { queries, type Session } from "@/lib/db";
import { POST as createSession } from "@/app/api/sessions/route";
import { POST as forkSession } from "@/app/api/sessions/[id]/fork/route";
import { POST as forkSnapshot } from "@/app/api/sessions/[id]/snapshots/[seq]/fork/route";

function request(body: unknown): NextRequest {
  return new Request("http://stoa.local/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

let fixtureRoot = "";
let projectRoot = "";
let parentId = "";

function messageCount(sessionId: string): number {
  return (
    holder.db
      .prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ?")
      .get(sessionId) as { n: number }
  ).n;
}

beforeAll(() => {
  holder.db = new Database(":memory:");
  createSchema(holder.db);
  runMigrations(holder.db);
});

beforeEach(() => {
  vi.clearAllMocks();
  holder.db.exec(
    "DELETE FROM messages; DELETE FROM tool_calls; DELETE FROM sessions; DELETE FROM projects;"
  );
  fixtureRoot = mkdtempSync(path.join(tmpDir(), "stoa-lineage-fork-"));
  projectRoot = path.join(fixtureRoot, "project");
  mkdirSync(projectRoot);

  queries
    .createProject(holder.db)
    .run("proj1", "Project", projectRoot, "claude", "sonnet", null, 1);

  parentId = randomUUID();
  queries
    .createSession(holder.db)
    .run(
      parentId,
      "Parent",
      `claude-${parentId}`,
      projectRoot,
      null,
      "sonnet",
      null,
      "sessions",
      "claude",
      0,
      "proj1"
    );

  // Legacy rows written before the messages writers were retired: never copied
  // to children, never deleted from the parent.
  const insertLegacy = holder.db.prepare(
    "INSERT INTO messages (session_id, role, content, duration_ms) VALUES (?, ?, ?, ?)"
  );
  insertLegacy.run(
    parentId,
    "user",
    JSON.stringify([{ type: "text", text: "hi" }]),
    null
  );
  insertLegacy.run(
    parentId,
    "assistant",
    JSON.stringify([{ type: "text", text: "hello" }]),
    12
  );

  mocks.prepareSnapshotFork.mockResolvedValue({
    worktreePath: path.join(fixtureRoot, "fork-worktree"),
    projectPath: projectRoot,
    branchName: "feature/lineage-fork",
    sourceCheckpointId: "cp-source",
  });
  mocks.createCheckpoint.mockResolvedValue({ id: "cp-origin" });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

afterAll(() => {
  holder.db.close();
});

describe("session lineage without message copying", () => {
  it("plain fork keeps parent_session_id/forkMode and drops messagesCopied", async () => {
    const res = await forkSession(request({ name: "Fork" }) as never, {
      params: Promise.resolve({ id: parentId }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      session: Session;
      forkMode: string;
      seeded: boolean;
      messagesCopied?: number;
    };
    expect(body.session.parent_session_id).toBe(parentId);
    expect(body.forkMode).toBe("native");
    expect(body.seeded).toBe(false);
    expect("messagesCopied" in body).toBe(false);
    expect(messageCount(body.session.id)).toBe(0);
    expect(messageCount(parentId)).toBe(2);
  });

  it("POST /api/sessions with parentSessionId keeps lineage and copies no messages", async () => {
    const res = await createSession(
      request({
        name: "Child",
        projectId: "proj1",
        workingDirectory: projectRoot,
        parentSessionId: parentId,
        useTmux: false,
      })
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as { session: Session };
    expect(body.session.parent_session_id).toBe(parentId);
    expect(messageCount(body.session.id)).toBe(0);
    expect(messageCount(parentId)).toBe(2);
  });

  it("snapshot fork keeps forkMode, origin, and worktree fields without messagesCopied", async () => {
    const res = await forkSnapshot(request({ name: "Snap fork" }) as never, {
      params: Promise.resolve({ id: parentId, seq: "3" }),
    });
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      session: Session;
      forkMode: string;
      worktreePath: string;
      branchName: string;
      originCheckpointId: string | null;
      messagesCopied?: number;
    };
    expect(body.session.parent_session_id).toBe(parentId);
    expect(body.forkMode).toBe("native");
    expect(body.worktreePath).toBe(path.join(fixtureRoot, "fork-worktree"));
    expect(body.branchName).toBe("feature/lineage-fork");
    expect(body.originCheckpointId).toBe("cp-origin");
    expect("messagesCopied" in body).toBe(false);
    expect(messageCount(body.session.id)).toBe(0);
    expect(messageCount(parentId)).toBe(2);
  });

  it("snapshot fork rollback still reclaims the session row and worktree on failure", async () => {
    holder.db
      .prepare("UPDATE sessions SET settings_file = ? WHERE id = ?")
      .run("custom.json", parentId);
    vi.spyOn(queries, "setSessionSettingsFile").mockImplementation(() => {
      throw new Error("forced failure after insert");
    });

    const res = await forkSnapshot(request({}) as never, {
      params: Promise.resolve({ id: parentId, seq: "3" }),
    });
    expect(res.status).toBe(500);

    const remaining = holder.db
      .prepare("SELECT COUNT(*) AS n FROM sessions WHERE parent_session_id = ?")
      .get(parentId) as { n: number };
    expect(remaining.n).toBe(0);
    expect(mocks.deleteWorktree).toHaveBeenCalledWith(
      path.join(fixtureRoot, "fork-worktree"),
      projectRoot,
      true
    );
    expect(messageCount(parentId)).toBe(2);
  });

  it("keeps legacy tables and Best-of-N DDL while retiring the query builders", () => {
    const tables = holder.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('messages', 'tool_calls', 'best_of_n_runs', 'best_of_n_candidates') ORDER BY name"
      )
      .all()
      .map((row) => (row as { name: string }).name);
    expect(tables).toEqual([
      "best_of_n_candidates",
      "best_of_n_runs",
      "messages",
      "tool_calls",
    ]);

    const retired = [
      "createMessage",
      "getSessionMessages",
      "createBonRun",
      "getBonRun",
      "listBonRuns",
      "listBonRunsByProject",
      "updateBonRunStatus",
      "createBonCandidate",
      "getBonCandidatesByRun",
      "updateBonCandidateDiff",
      "markBonWinner",
    ];
    const bag = queries as unknown as Record<string, unknown>;
    for (const key of retired) {
      expect(key in bag, key).toBe(false);
    }
  });
});
