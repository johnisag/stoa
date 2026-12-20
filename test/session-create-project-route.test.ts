/**
 * POST /api/sessions and the project: a blank id is "no project", and the two
 * working-directory rejections say which rule was broken. A project-less
 * session may sit under the home folder or a registered root; a project-bound
 * one only inside its project. Telling the first case that it left "the
 * project workspace" sent users hunting for a project they never picked.
 */
import {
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
  home: "",
  projectRoot: "",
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

// The temp dir sits under the real home folder on Windows, where a project-less
// session is always allowed. A "home" beside the fixtures and a single
// registered root keep the two cases apart on every OS.
vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>();
  return { ...actual, homeDir: () => holder.home };
});

vi.mock("@/lib/api-security", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-security")>();
  return {
    ...actual,
    getAllowedPathRoots: () => (holder.projectRoot ? [holder.projectRoot] : []),
  };
});

import { queries, type Session } from "@/lib/db";
import { POST } from "@/app/api/sessions/route";

function request(body: unknown): NextRequest {
  return new Request("http://stoa.local/api/sessions", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

let fixtureRoot = "";
let projectRoot = "";
let foreignRoot = "";
let looseRoot = "";

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  runMigrations(memory);
  holder.db = memory;
});

beforeEach(() => {
  holder.db.exec("DELETE FROM sessions; DELETE FROM projects;");
  fixtureRoot = mkdtempSync(path.join(tmpDir(), "stoa-session-project-"));
  projectRoot = path.join(fixtureRoot, "project");
  foreignRoot = path.join(fixtureRoot, "foreign");
  looseRoot = path.join(fixtureRoot, "loose");
  for (const dir of [projectRoot, foreignRoot, looseRoot]) {
    mkdirSync(dir);
  }
  holder.projectRoot = projectRoot;
  // Outside fixtureRoot, so nothing under it counts as the home folder.
  holder.home = path.join(tmpDir(), "stoa-session-project-home");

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

describe("POST /api/sessions project id", () => {
  it("stores a blank project id as no project", async () => {
    const response = await POST(
      request({
        name: "Blank",
        projectId: "",
        workingDirectory: projectRoot,
        useTmux: false,
      })
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { session: Session };
    expect(body.session.project_id).toBeNull();
  });

  it("keeps an explicit null and the Uncategorized default apart from a blank", async () => {
    const none = await POST(
      request({
        name: "None",
        projectId: null,
        workingDirectory: projectRoot,
        useTmux: false,
      })
    );
    const uncategorized = await POST(
      request({
        name: "Default",
        workingDirectory: projectRoot,
        useTmux: false,
      })
    );
    expect((await none.json()).session.project_id).toBeNull();
    expect((await uncategorized.json()).session.project_id).toBe(
      "uncategorized"
    );
  });

  it("still rejects an unknown project id", async () => {
    const response = await POST(
      request({
        name: "Ghost",
        projectId: "deleted",
        workingDirectory: projectRoot,
        useTmux: false,
      })
    );
    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("Project not found");
  });
});

describe("POST /api/sessions working directory", () => {
  it("names the project workspace for a project-bound session", async () => {
    const response = await POST(
      request({
        name: "Bound",
        projectId: "proj1",
        workingDirectory: foreignRoot,
        useTmux: false,
      })
    );
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe(
      "workingDirectory is outside the project workspace"
    );
  });

  it("tells a project-less session to register the folder instead", async () => {
    const response = await POST(
      request({
        name: "Loose",
        projectId: null,
        workingDirectory: looseRoot,
        useTmux: false,
      })
    );
    expect(response.status).toBe(403);
    const { error } = await response.json();
    expect(error).not.toMatch(/project workspace/);
    expect(error).toMatch(/Add it as a project/);
  });

  it("accepts a project-less session in a registered root", async () => {
    const sub = path.join(projectRoot, "sub");
    mkdirSync(sub);
    const response = await POST(
      request({
        name: "Registered",
        projectId: null,
        workingDirectory: sub,
        useTmux: false,
      })
    );
    expect(response.status).toBe(201);
  });
});
