/**
 * DELETE /api/projects/[id] removes project grouping ONLY (clean `projects`
 * table): sessions and worktrees become unfiled (`project_id = NULL`), their
 * `working_directory`/`path` and rows and on-disk folders are never deleted.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterAll,
  afterEach,
  vi,
} from "vitest";
import Database from "better-sqlite3";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "fs";
import path from "path";
import { createSchema } from "@/lib/db/schema";
import { tmpDir } from "@/lib/platform";

const holder = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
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

import { db, queries } from "@/lib/db";
import { DELETE } from "@/app/api/projects/[id]/route";

const req = (): any => ({
  url: "http://x",
  headers: new Headers(),
});
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });

let rootDir = "";

beforeAll(() => {
  const mem = new Database(":memory:");
  createSchema(mem);
  holder.db = mem;
});

afterAll(() => {
  holder.db.close();
});

beforeEach(() => {
  holder.db.exec(
    "DELETE FROM session_deletion_tombstones; DELETE FROM sessions; DELETE FROM worktrees; DELETE FROM projects;"
  );
});

afterEach(() => {
  if (rootDir) rmSync(rootDir, { recursive: true, force: true });
  rootDir = "";
});

describe("DELETE /api/projects/[id] grouping-only removal", () => {
  it("unfiles sessions and worktrees without deleting sessions, folders, or worktrees rows", async () => {
    rootDir = mkdtempSync(path.join(tmpDir(), "stoa-proj-del-"));
    const folder = path.join(rootDir, "project-folder");
    const wtFolder = path.join(rootDir, "worktree-folder");
    mkdirSync(folder);
    mkdirSync(wtFolder);
    writeFileSync(path.join(folder, "keep.txt"), "project data");

    queries.createProject(db).run("proj1", "P1", folder);
    queries
      .createSession(db)
      .run(
        "s1",
        "S1",
        "claude-s1",
        folder,
        "claude",
        "sonnet",
        0,
        "prompt",
        "proj1",
        null,
        null,
        null,
        null,
        null,
        null,
        null,
        null
      );
    queries
      .createWorktree(db)
      .run("wt1", "proj1", folder, wtFolder, "feature/x", "main", 1);
    db.prepare("UPDATE sessions SET worktree_id = 'wt1' WHERE id = 's1'").run();

    const res = await DELETE(req(), ctx("proj1"));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ success: true });

    expect(queries.getProject(db).get("proj1")).toBeUndefined();
    const s1 = queries.getSession(db).get("s1") as {
      project_id: string | null;
      working_directory: string;
      worktree_id: string | null;
    };
    expect(s1.project_id).toBeNull();
    expect(s1.working_directory).toBe(folder);
    expect(s1.worktree_id).toBe("wt1");
    expect(
      db.prepare("SELECT project_id FROM worktrees WHERE id = 'wt1'").get()
    ).toEqual({ project_id: null });
    expect(existsSync(path.join(folder, "keep.txt"))).toBe(true);
    expect(existsSync(wtFolder)).toBe(true);
  });

  it("404s for an unknown project without touching sessions", async () => {
    queries
      .createProject(db)
      .run("other", "Other", path.join(tmpDir(), "other"));
    const res = await DELETE(req(), ctx("nope"));
    expect(res.status).toBe(404);
    expect(queries.getProject(db).get("other")).toBeDefined();
  });
});
