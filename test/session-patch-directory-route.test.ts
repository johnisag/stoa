/**
 * PATCH /api/sessions/[id] and the working directory: the 403 says which rule
 * was broken. A session bound to a real project may only move inside that
 * project's folder. A session without a real project — none, or the
 * Uncategorized placeholder — may only move under the home folder, which is
 * narrower than what session creation admits.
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

import { queries, type Session } from "@/lib/db";
import { PATCH } from "@/app/api/sessions/[id]/route";

const HOME_FOLDERS_ONLY =
  "workingDirectory is outside the home folder. A session without a project can only work there";

function patch(id: string, body: unknown): Promise<Response> {
  return PATCH(
    new Request(`http://stoa.local/api/sessions/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }) as unknown as NextRequest,
    { params: Promise.resolve({ id }) }
  );
}

const errorOf = async (response: Response) =>
  ((await response.json()) as { error: string }).error;

function addSession(
  id: string,
  workingDirectory: string,
  projectId: string | null
): void {
  queries
    .createSession(holder.db)
    .run(
      id,
      id,
      `claude-${id}`,
      workingDirectory,
      null,
      "sonnet",
      null,
      "sessions",
      "claude",
      0,
      projectId
    );
}

let fixtureRoot = "";
let projectRoot = "";
let insideProject = "";
let foreignRoot = "";
// Exists on every OS and sits outside any home folder.
const filesystemRoot = path.parse(tmpDir()).root;

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  holder.db = memory;
});

afterAll(() => holder.db.close());

beforeEach(() => {
  holder.db.exec("DELETE FROM sessions; DELETE FROM projects;");
  fixtureRoot = mkdtempSync(path.join(tmpDir(), "stoa-session-patch-"));
  projectRoot = path.join(fixtureRoot, "project");
  insideProject = path.join(projectRoot, "inside");
  foreignRoot = path.join(fixtureRoot, "foreign");
  for (const dir of [insideProject, foreignRoot]) {
    mkdirSync(dir, { recursive: true });
  }
  queries
    .createProject(holder.db)
    .run("proj1", "Project", projectRoot, "claude", "sonnet", null, 1);
  holder.db
    .prepare(
      `INSERT INTO projects
       (id, name, working_directory, is_uncategorized, sort_order)
       VALUES ('uncategorized', 'Uncategorized', '~', 1, 999999)`
    )
    .run();
});

afterEach(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("PATCH /api/sessions/[id] working directory", () => {
  it("names the project workspace for a session bound to a real project", async () => {
    addSession("bound", projectRoot, "proj1");
    const response = await patch("bound", { workingDirectory: foreignRoot });
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe(
      "workingDirectory is outside the project workspace"
    );
  });

  it("still accepts a folder inside the project", async () => {
    addSession("bound", projectRoot, "proj1");
    const response = await patch("bound", {
      workingDirectory: insideProject,
    });
    expect(response.status).toBe(200);
    const body = (await response.json()) as { session: Session };
    expect(body.session.working_directory).toBe(path.resolve(insideProject));
  });

  it.each([
    ["no project", null],
    ["the Uncategorized placeholder", "uncategorized"],
  ] as const)(
    "tells a session with %s that it is confined to the home folder",
    async (_label, projectId) => {
      addSession("loose", fixtureRoot, projectId);
      const response = await patch("loose", {
        workingDirectory: filesystemRoot,
      });
      expect(response.status).toBe(403);
      expect(await errorOf(response)).toBe(HOME_FOLDERS_ONLY);
    }
  );
});

describe("PATCH /api/sessions/[id] project", () => {
  it("still rejects a move to an unknown project", async () => {
    addSession("bound", projectRoot, "proj1");
    const response = await patch("bound", { projectId: "deleted" });
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe("Project not found");
  });
});
