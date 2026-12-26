/**
 * DELETE /api/sessions/[id] on clean createSchema: session-only tombstone claim,
 * backend stop via SessionBackend, single-row delete, and ZERO filesystem,
 * worktree-row, project, or folder cleanup.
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
import DatabaseConstructor from "better-sqlite3";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  existsSync,
  readFileSync,
} from "fs";
import path from "path";
import { createSchema } from "@/lib/db/schema";
import { tmpDir } from "@/lib/platform";

const state = vi.hoisted(() => ({
  db: null as unknown as InstanceType<typeof DatabaseConstructor>,
  backendKill: vi.fn(async (_key: string) => {}),
  clearQueue: vi.fn((_id: string) => {}),
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    get db() {
      return state.db;
    },
    getDb: () => state.db,
  };
});
vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({ kill: state.backendKill }),
}));
vi.mock("@/lib/prompt-queue", () => ({ clearQueue: state.clearQueue }));

import { queries, type Session } from "@/lib/db";
import { DELETE as deleteSession } from "@/app/api/sessions/[id]/route";
import {
  isSessionDeletionBackendKeyFenced,
  isSessionDeletionFenced,
} from "@/lib/session-deletion";

let rootDir = "";

function addSession(id: string, over: Partial<Session> = {}): void {
  queries
    .createSession(state.db)
    .run(
      id,
      over.name ?? id,
      over.tmux_name === undefined ? `claude-${id}` : over.tmux_name,
      over.working_directory ?? "/repo",
      over.agent_type ?? "claude",
      "sonnet",
      0,
      "prompt",
      over.project_id ?? null,
      over.worktree_id ?? null,
      over.worktree_path ?? null,
      over.branch_name ?? null,
      over.parent_session_id ?? null,
      null,
      null,
      null,
      null
    );
}

async function remove(id: string) {
  return deleteSession(
    new Request(`http://localhost/api/sessions/${id}`) as never,
    { params: Promise.resolve({ id }) }
  );
}

beforeAll(() => {
  const database = new DatabaseConstructor(":memory:");
  database.pragma("foreign_keys = ON");
  createSchema(database);
  state.db = database;
});

afterAll(() => {
  state.db?.close();
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
});

beforeEach(() => {
  state.db.exec(`
    DROP TABLE IF EXISTS test_session_delete_blocker;
    DELETE FROM session_deletion_tombstones;
    DELETE FROM sessions;
    DELETE FROM worktrees;
    DELETE FROM projects;
  `);
  state.backendKill.mockReset();
  state.backendKill.mockResolvedValue(undefined);
  state.clearQueue.mockClear();
});

describe("DELETE /api/sessions/[id] session-only boundary", () => {
  it("deletes only the target row, stops its exact backend key, and unfiles fork children", async () => {
    addSession("target", { tmux_name: "renamed-tmux-key" });
    addSession("fork-child", {
      parent_session_id: "target",
    } as Partial<Session>);
    addSession("bystander");

    const response = await remove("target");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ success: true });
    expect(state.backendKill).toHaveBeenCalledWith("renamed-tmux-key");
    expect(state.backendKill).toHaveBeenCalledTimes(1);
    expect(state.clearQueue).toHaveBeenCalledWith("target");

    expect(queries.getSession(state.db).get("target")).toBeUndefined();
    expect(
      (queries.getSession(state.db).get("fork-child") as Session)
        .parent_session_id
    ).toBeNull();
    expect(queries.getSession(state.db).get("bystander")).toBeDefined();
    expect(isSessionDeletionFenced(state.db, "target")).toBe(true);
  });

  it("404s on an unknown session without killing any backend", async () => {
    const response = await remove("missing");
    expect(response.status).toBe(404);
    expect(state.backendKill).not.toHaveBeenCalled();
  });

  it("NEVER removes a worktree folder, source folder, or worktrees DB row (even owned=1)", async () => {
    rootDir = rootDir || mkdtempSync(path.join(tmpDir(), "stoa-del-safe-"));
    const caseDir = mkdtempSync(path.join(rootDir, "case-"));
    const sourceDir = path.join(caseDir, "source-checkout");
    const wtDir = path.join(rootDir, ".stoa", "worktrees", "feat");
    mkdirSync(sourceDir, { recursive: true });
    mkdirSync(wtDir, { recursive: true });
    writeFileSync(path.join(sourceDir, "src.ts"), "export const keep = 1;\n");
    writeFileSync(path.join(wtDir, "work.txt"), "uncommitted work\n");

    queries
      .createWorktree(state.db)
      .run("wt-owned", null, sourceDir, wtDir, "feature/feat", "main", 1);
    addSession("solo", {
      working_directory: wtDir,
      worktree_id: "wt-owned",
      worktree_path: wtDir,
      branch_name: "feature/feat",
    });
    // Also a corrupt workspace-style row whose cwd is an ordinary source folder
    // while worktree_path points elsewhere.
    addSession("source-cwd", {
      working_directory: sourceDir,
      worktree_path: wtDir,
    });

    try {
      for (const id of ["solo", "source-cwd"]) {
        const res = await remove(id);
        expect(res.status).toBe(200);
      }
      expect(readFileSync(path.join(sourceDir, "src.ts"), "utf8")).toBe(
        "export const keep = 1;\n"
      );
      expect(readFileSync(path.join(wtDir, "work.txt"), "utf8")).toBe(
        "uncommitted work\n"
      );
      // Worktree DB rows are never implicitly deleted by session delete.
      expect(state.db.prepare("SELECT id, owned FROM worktrees").all()).toEqual(
        [{ id: "wt-owned", owned: 1 }]
      );
      expect(existsSync(caseDir)).toBe(true);
    } finally {
      rmSync(caseDir, { recursive: true, force: true });
      rmSync(path.join(rootDir, ".stoa"), { recursive: true, force: true });
    }
  });

  it("rejects a restrictive foreign-key blocker before any backend stop or tombstone", async () => {
    addSession("s1");
    state.db.exec(`
      CREATE TABLE test_session_delete_blocker (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id)
      );
      INSERT INTO test_session_delete_blocker (id, session_id)
      VALUES ('blocker', 's1');
    `);

    const response = await remove("s1");
    expect(response.status).toBe(409);
    expect(state.backendKill).not.toHaveBeenCalled();
    expect(state.db.prepare(`SELECT id FROM sessions`).all()).toEqual([
      { id: "s1" },
    ]);
    expect(isSessionDeletionFenced(state.db, "s1")).toBe(false);
  });

  it("keeps tombstone fences on a failed backend stop and completes on retry", async () => {
    addSession("s1");
    state.backendKill.mockRejectedValueOnce(new Error("daemon unavailable"));

    const failed = await remove("s1");
    expect(failed.status).toBe(503);
    expect(isSessionDeletionFenced(state.db, "s1")).toBe(true);
    expect(isSessionDeletionBackendKeyFenced(state.db, "claude-s1")).toBe(true);
    expect(
      state.db.prepare(`SELECT id FROM sessions WHERE id = 's1'`).get()
    ).toEqual({ id: "s1" });

    // While tombstoned, re-creating the session or reusing its key is blocked.
    expect(() => addSession("s1")).toThrow(/session deletion is in progress/i);
    expect(() => addSession("other", { tmux_name: "claude-s1" })).toThrow(
      /session deletion is in progress/i
    );

    const retried = await remove("s1");
    expect(retried.status).toBe(200);
    expect(state.db.prepare(`SELECT id FROM sessions`).all()).toEqual([]);
    expect(isSessionDeletionFenced(state.db, "s1")).toBe(true);
  });
});
