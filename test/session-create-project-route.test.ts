/**
 * POST /api/sessions and the project: a blank id is "no project", and the two
 * working-directory rejections say which rule was broken. A project-less agent
 * session auto-files under a project for its folder (never shell), while cwd
 * keeps the exact folder the caller asked for.
 * Clean createSchema only (no migrations, clean 3-param createProject).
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
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import path from "path";
import type { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";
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

vi.mock("@/lib/platform", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/platform")>();
  return {
    ...actual,
    homeDir: () => holder.home,
    expandHome: (p: string) =>
      p === "~" || p.startsWith("~/") || p.startsWith("~\\")
        ? holder.home + p.slice(1)
        : p,
    stoaHomeDir: () => path.join(holder.home, ".stoa"),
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

const realProjects = () =>
  (holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as { n: number })
    .n;

function trySymlink(target: string, link: string): boolean {
  try {
    symlinkSync(
      target,
      link,
      process.platform === "win32" ? "junction" : "dir"
    );
    return true;
  } catch {
    return false;
  }
}

let fixtureRoot = "";
let projectRoot = "";
let foreignRoot = "";
let looseRoot = "";

beforeAll(() => {
  const memory = new Database(":memory:");
  createSchema(memory);
  holder.db = memory;
});

beforeEach(() => {
  holder.db.exec(
    "DELETE FROM session_deletion_tombstones; DELETE FROM sessions; DELETE FROM worktrees; DELETE FROM projects;"
  );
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
  mkdirSync(holder.home, { recursive: true });

  queries.createProject(holder.db).run("proj1", "Project", projectRoot);
});

afterEach(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("POST /api/sessions project id", () => {
  it("files a blank project id under the folder's own project", async () => {
    const response = await POST(
      request({
        name: "Blank",
        projectId: "",
        workingDirectory: projectRoot,
      })
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { session: Session };
    expect(body.session.project_id).toBe("proj1");
    expect(body.session).not.toHaveProperty("group_path");
    expect(body.session).not.toHaveProperty("system_prompt");
  });

  it("resolves null, omitted and Uncategorized to the folder's project", async () => {
    const none = await POST(
      request({
        name: "None",
        projectId: null,
        workingDirectory: projectRoot,
      })
    );
    const uncategorized = await POST(
      request({
        name: "Legacy",
        projectId: "uncategorized",
        workingDirectory: projectRoot,
      })
    );
    const omitted = await POST(
      request({ name: "Default", workingDirectory: projectRoot })
    );
    expect((await none.json()).session.project_id).toBe("proj1");
    expect((await uncategorized.json()).session.project_id).toBe("proj1");
    expect((await omitted.json()).session.project_id).toBe("proj1");
    const rows = holder.db
      .prepare("SELECT project_id FROM sessions")
      .all() as Array<{ project_id: string | null }>;
    expect(rows.map((r) => r.project_id)).not.toContain("uncategorized");
    expect(rows.map((r) => r.project_id)).not.toContain("");
  });

  it("still rejects an unknown project id", async () => {
    const response = await POST(
      request({
        name: "Ghost",
        projectId: "deleted",
        workingDirectory: projectRoot,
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
      })
    );
    expect(response.status).toBe(403);
    expect((await response.json()).error).toBe(
      "workingDirectory is outside the project workspace"
    );
  });

  it("registers a folder outside home instead of refusing it", async () => {
    const response = await POST(
      request({
        name: "Loose",
        projectId: null,
        workingDirectory: looseRoot,
      })
    );
    expect(response.status).toBe(201);
    const { session } = await response.json();
    expect(session.project_id).toBeTruthy();
    const row = holder.db
      .prepare("SELECT name, directory FROM projects WHERE id = ?")
      .get(session.project_id) as { name: string; directory: string };
    expect(row.name).toBe("loose");
    expect(row.directory).toBe(session.working_directory);
  });

  it("reuses the row when a second session opens the same folder", async () => {
    const first = await POST(
      request({
        name: "A",
        projectId: null,
        workingDirectory: looseRoot,
      })
    );
    const second = await POST(
      request({
        name: "B",
        projectId: null,
        workingDirectory: looseRoot,
      })
    );
    const a = (await first.json()).session.project_id;
    const b = (await second.json()).session.project_id;
    expect(b).toBe(a);
    expect(realProjects()).toBe(2); // proj1 + the one auto row
  });

  it("files a subfolder under its parent project rather than a new row", async () => {
    const sub = path.join(projectRoot, "sub");
    mkdirSync(sub);
    const response = await POST(
      request({
        name: "Nested",
        projectId: null,
        workingDirectory: sub,
      })
    );
    expect(response.status).toBe(201);
    const { session } = await response.json();
    expect(session.project_id).toBe("proj1");
    expect(session.working_directory).toBe(realpathSync(sub));
    expect(realProjects()).toBe(1);
  });

  it("accepts an aliased workingDirectory inside a canonical project root", async () => {
    const alias = path.join(fixtureRoot, "project-alias");
    if (!trySymlink(projectRoot, alias)) return;
    holder.db
      .prepare("UPDATE projects SET directory = ? WHERE id = 'proj1'")
      .run(realpathSync(projectRoot));

    const response = await POST(
      request({
        name: "Aliased",
        projectId: "proj1",
        workingDirectory: alias,
      })
    );
    expect(response.status).toBe(201);
    const { session } = await response.json();
    expect(session.project_id).toBe("proj1");
    expect(session.working_directory).toBe(path.resolve(alias));
  });

  it("does not register a folder for a shell session outside known roots", async () => {
    const response = await POST(
      request({
        name: "Terminal",
        agentType: "shell",
        projectId: null,
        workingDirectory: looseRoot,
      })
    );
    expect(response.status).toBe(403);
    expect(realProjects()).toBe(1);
  });

  it("files a shell session inside a folder it already knows", async () => {
    const response = await POST(
      request({
        name: "Terminal",
        agentType: "shell",
        projectId: null,
        workingDirectory: projectRoot,
      })
    );
    expect(response.status).toBe(201);
    const { session } = await response.json();
    expect(session.project_id).toBeNull();
  });

  it("still refuses a folder that does not exist", async () => {
    const response = await POST(
      request({
        name: "Ghost",
        projectId: null,
        workingDirectory: path.join(fixtureRoot, "nope"),
      })
    );
    expect([400, 403]).toContain(response.status);
    expect(realProjects()).toBe(1);
  });

  it("does not register an ANCESTOR when the named folder is missing", async () => {
    const link = path.join(holder.home, "escape");
    if (!trySymlink(foreignRoot, link)) return;
    const before = realProjects();
    const response = await POST(
      request({
        name: "Ancestor",
        projectId: null,
        workingDirectory: path.join(link, "nope"),
      })
    );
    expect([400, 403]).toContain(response.status);
    expect(realProjects()).toBe(before);
  });

  it("rejects empty paths and regular files without registering them", async () => {
    const file = path.join(fixtureRoot, "file.txt");
    writeFileSync(file, "not a directory");
    for (const workingDirectory of ["", file]) {
      const response = await POST(
        request({
          name: "Invalid cwd",
          projectId: null,
          workingDirectory,
        })
      );
      expect([400, 403]).toContain(response.status);
      expect(realProjects()).toBe(1);
    }

    const insideFile = path.join(projectRoot, "allowed-file.txt");
    writeFileSync(insideFile, "still not a directory");
    const bound = await POST(
      request({
        name: "File inside project",
        projectId: "proj1",
        workingDirectory: insideFile,
      })
    );
    expect(bound.status).toBe(400);
    expect(queries.getAllSessions(holder.db).all()).toHaveLength(0);
  });

  it("rejects an empty cwd even when the server runs inside home", async () => {
    const previous = process.cwd();
    process.chdir(holder.home);
    try {
      const response = await POST(
        request({ name: "Empty cwd", projectId: null, workingDirectory: "" })
      );
      expect(response.status).toBe(400);
      expect(queries.getAllSessions(holder.db).all()).toHaveLength(0);
    } finally {
      process.chdir(previous);
    }
  });

  it("keeps invalid requests side-effect free and reuses an auto-registered project on retry", async () => {
    const badSettings = await POST(
      request({
        name: "Bad settings",
        projectId: null,
        workingDirectory: looseRoot,
        settingsFile: "../outside.json",
      })
    );
    expect(badSettings.status).toBe(400);
    // Settings/model/prompt validation precedes auto-registration side effects.
    expect(realProjects()).toBe(1);
    expect(queries.getAllSessions(holder.db).all()).toHaveLength(0);

    const created = await POST(
      request({
        name: "Retry",
        projectId: null,
        workingDirectory: looseRoot,
      })
    );
    expect(created.status).toBe(201);
    const projectId = (await created.json()).session.project_id;
    expect(projectId).toBeTruthy();

    const again = await POST(
      request({
        name: "Again",
        projectId: null,
        workingDirectory: looseRoot,
      })
    );
    expect((await again.json()).session.project_id).toBe(projectId);
    expect(realProjects()).toBe(2);
  });

  it("accepts a project-less session in a registered root", async () => {
    const sub = path.join(projectRoot, "sub2");
    mkdirSync(sub);
    const response = await POST(
      request({
        name: "Registered",
        projectId: null,
        workingDirectory: sub,
      })
    );
    expect(response.status).toBe(201);
  });

  it("stores a session key even when useTmux is false in the body", async () => {
    const response = await POST(
      request({
        name: "Always keyed",
        projectId: null,
        workingDirectory: projectRoot,
        useTmux: false,
      })
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { session: Session };
    const row = holder.db
      .prepare("SELECT tmux_name FROM sessions WHERE id = ?")
      .get(body.session.id) as { tmux_name: string | null };
    expect(row.tmux_name).toBe(`claude-${body.session.id}`);
  });
});
