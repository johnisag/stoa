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
import { runMigrations } from "@/lib/db/migrations";
import { tmpDir } from "@/lib/platform";
import { SYSTEM_PROMPT_MAX_LENGTH } from "@/lib/api-security";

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
  // stoaHomeDir and expandHome must be overridden alongside homeDir: a spread
  // copy keeps the module's internal homeDir closure, so isRegistrableFolder
  // would otherwise test the REAL ~/.stoa instead of the fixture's.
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

vi.mock("@/lib/api-security", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-security")>();
  return {
    ...actual,
    getAllowedPathRoots: () => (holder.projectRoot ? [holder.projectRoot] : []),
  };
});

vi.mock("@/lib/multi-repo-worktree", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/multi-repo-worktree")>();
  return {
    ...actual,
    createWorkspace: vi.fn(async ({ rootPath }: { rootPath: string }) => ({
      workspacePath: path.join(rootPath, ".stoa-workspace"),
      worktrees: [],
      errors: [],
    })),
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

/** Best-effort directory link; false where the platform refuses one. */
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
  mkdirSync(holder.home, { recursive: true });

  queries
    .createProject(holder.db)
    .run("proj1", "Project", projectRoot, "claude", "sonnet", null, 1);
  // Only the explicit project above exists; there is no placeholder seed.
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
        useTmux: false,
      })
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { session: Session };
    // The #443 contract still holds: "" is never stored (it would fail the FK) —
    // it is resolved to a real project or to NULL, here to the owning project.
    expect(body.session.project_id).toBe("proj1");
  });

  it("resolves null, omitted and Uncategorized to the folder's project", async () => {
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
        name: "Legacy",
        projectId: "uncategorized",
        workingDirectory: projectRoot,
        useTmux: false,
      })
    );
    const omitted = await POST(
      request({
        name: "Default",
        workingDirectory: projectRoot,
        useTmux: false,
      })
    );
    // Stage 1a: a folder is its project, so a request that expresses no project
    // preference is still filed by the directory it named. The dialog already
    // derived the project from the typed folder (lib/project-folder.ts); this is
    // the server agreeing with it, not a new rule.
    expect((await none.json()).session.project_id).toBe("proj1");
    expect((await uncategorized.json()).session.project_id).toBe("proj1");
    expect((await omitted.json()).session.project_id).toBe("proj1");
    // …and no path stores the placeholder id, which the seed row used to allow.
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

  it("registers a folder outside home instead of refusing it", async () => {
    // The old behavior: 403 "…Add it as a project to start a session there",
    // which sent users to a dialog for a folder they had already picked.
    const response = await POST(
      request({
        name: "Loose",
        projectId: null,
        workingDirectory: looseRoot,
        useTmux: false,
      })
    );
    expect(response.status).toBe(201);
    const { session } = await response.json();
    expect(session.project_id).toBeTruthy();
    const row = holder.db
      .prepare("SELECT name, working_directory FROM projects WHERE id = ?")
      .get(session.project_id) as { name: string; working_directory: string };
    expect(row.name).toBe("loose");
    // Stored resolved (realpath-followed), so the project root and the session
    // cwd are the same string and the bound check cannot diverge.
    expect(row.working_directory).toBe(session.working_directory);
  });

  it("reuses the row when a second session opens the same folder", async () => {
    const first = await POST(
      request({
        name: "A",
        projectId: null,
        workingDirectory: looseRoot,
        useTmux: false,
      })
    );
    const second = await POST(
      request({
        name: "B",
        projectId: null,
        workingDirectory: looseRoot,
        useTmux: false,
      })
    );
    const a = (await first.json()).session.project_id;
    const b = (await second.json()).session.project_id;
    expect(b).toBe(a);
    const count = (
      holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as {
        n: number;
      }
    ).n;
    // proj1 + the one auto row — a folder never mints a project per session.
    expect(count).toBe(2);
  });

  it("files a subfolder under its parent project rather than a new row", async () => {
    const sub = path.join(projectRoot, "sub");
    mkdirSync(sub);
    const response = await POST(
      request({
        name: "Nested",
        projectId: null,
        workingDirectory: sub,
        useTmux: false,
      })
    );
    expect(response.status).toBe(201);
    const { session } = await response.json();
    expect(session.project_id).toBe("proj1");
    // Filed under the PARENT project, but still running in the folder that was
    // asked for — adoption must not rewrite the session's cwd to the root.
    expect(session.working_directory).toBe(realpathSync(sub));
    const count = (
      holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as {
        n: number;
      }
    ).n;
    expect(count).toBe(1);
  });

  it("inherits defaults and prompt from an automatically adopted project", async () => {
    const sub = path.join(projectRoot, "defaults");
    mkdirSync(sub);
    holder.db
      .prepare(
        "UPDATE projects SET default_model = 'opus', initial_prompt = ? WHERE id = 'proj1'"
      )
      .run("Run the project checks");

    const response = await POST(
      request({
        name: "Inherited defaults",
        projectId: null,
        workingDirectory: sub,
        useTmux: false,
      })
    );
    expect(response.status).toBe(201);
    const body = await response.json();
    expect(body.session.project_id).toBe("proj1");
    expect(body.session.model).toBe("opus");
    expect(body.initialPrompt).toContain("Run the project checks");
  });

  it("does not register a folder for a shell session", async () => {
    // Open Terminal is a window onto a folder, not an agent choosing a workspace,
    // so it must not materialize a project. It keeps the pre-existing rule: a
    // shell session needs a folder Stoa already knows.
    const response = await POST(
      request({
        name: "Terminal",
        agentType: "shell",
        projectId: null,
        workingDirectory: looseRoot,
        useTmux: false,
      })
    );
    expect(response.status).toBe(403);
    const count = (
      holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as {
        n: number;
      }
    ).n;
    expect(count).toBe(1); // proj1 only — nothing registered for the shell
  });

  it("files a shell session inside a folder it already knows", async () => {
    const response = await POST(
      request({
        name: "Terminal",
        agentType: "shell",
        projectId: null,
        workingDirectory: projectRoot,
        useTmux: false,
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
        useTmux: false,
      })
    );
    // Outside home and absent: the sandbox rejects it before registration, and a
    // registration must never invent a project for a folder that isn't there.
    expect([400, 403]).toContain(response.status);
    const count = (
      holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as {
        n: number;
      }
    ).n;
    expect(count).toBe(1); // proj1 only
  });

  it("does not register an ANCESTOR when the named folder is missing", async () => {
    // A refused check can report the nearest existing ancestor as its resolved
    // path. Deriving the registration target from THAT would file and launch the
    // session in a folder nobody named — here, a link pointing outside home with a
    // missing leaf inside it.
    const link = path.join(holder.home, "escape");
    if (!trySymlink(foreignRoot, link)) return;
    const before = realProjects();
    const response = await POST(
      request({
        name: "Ancestor",
        projectId: null,
        workingDirectory: path.join(link, "nope"),
        useTmux: false,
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
          useTmux: false,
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
        useTmux: false,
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
        request({
          name: "Empty cwd",
          projectId: null,
          workingDirectory: "",
          useTmux: false,
        })
      );
      expect(response.status).toBe(400);
      expect(queries.getAllSessions(holder.db).all()).toHaveLength(0);
    } finally {
      process.chdir(previous);
    }
  });

  it("keeps the auto-registered project when later validation rejects the request", async () => {
    const badSettings = await POST(
      request({
        name: "Bad settings",
        projectId: null,
        workingDirectory: looseRoot,
        settingsFile: "../outside.json",
        useTmux: false,
      })
    );
    expect(badSettings.status).toBe(400);
    // Registration is durable: the empty project stays so a concurrent create
    // that already adopted it never loses it.
    expect(realProjects()).toBe(2);
    const empty = holder.db
      .prepare("SELECT id FROM projects WHERE id != 'proj1'")
      .get() as { id: string };
    expect(
      holder.db
        .prepare("SELECT COUNT(*) n FROM sessions WHERE project_id = ?")
        .get(empty.id)
    ).toMatchObject({ n: 0 });

    const oversized = await POST(
      request({
        name: "Oversized",
        projectId: null,
        workingDirectory: looseRoot,
        systemPrompt: "x".repeat(SYSTEM_PROMPT_MAX_LENGTH + 1),
        useTmux: false,
      })
    );
    expect(oversized.status).toBe(400);
    expect(realProjects()).toBe(2); // reused, not re-minted

    // A subsequent create adopts/reuses the surviving empty project.
    const created = await POST(
      request({
        name: "Retry",
        projectId: null,
        workingDirectory: looseRoot,
        useTmux: false,
      })
    );
    expect(created.status).toBe(201);
    expect((await created.json()).session.project_id).toBe(empty.id);
    expect(realProjects()).toBe(2);
  });

  it("accepts an aliased workspace repo inside a canonical project root", async () => {
    const repo = path.join(projectRoot, "repo-a");
    mkdirSync(repo);
    const alias = path.join(fixtureRoot, "project-alias");
    if (!trySymlink(projectRoot, alias)) return;
    holder.db
      .prepare("UPDATE projects SET working_directory = ? WHERE id = 'proj1'")
      .run(realpathSync(projectRoot));

    const response = await POST(
      request({
        name: "Aliased workspace",
        projectId: "proj1",
        workingDirectory: alias,
        featureName: "workspace",
        workspaceRepos: [{ path: path.join(alias, "repo-a"), name: "repo-a" }],
        useTmux: false,
      })
    );
    expect(response.status).toBe(201);
    expect((await response.json()).session.project_id).toBe("proj1");
  });

  it("keeps registration when a workspace repo is outside or malformed", async () => {
    const outside = await POST(
      request({
        name: "Outside workspace",
        projectId: null,
        workingDirectory: looseRoot,
        featureName: "workspace",
        workspaceRepos: [{ path: foreignRoot, name: "foreign" }],
        useTmux: false,
      })
    );
    expect(outside.status).toBe(403);
    expect(realProjects()).toBe(2);

    const malformed = await POST(
      request({
        name: "Malformed workspace",
        projectId: null,
        workingDirectory: looseRoot,
        featureName: "workspace",
        workspaceRepos: [null],
        useTmux: false,
      })
    );
    expect(malformed.status).toBe(400);
    expect(realProjects()).toBe(2); // reused, not re-minted
    expect(queries.getAllSessions(holder.db).all()).toHaveLength(0);
  });

  it("accepts a project-less session in a registered root", async () => {
    const sub = path.join(projectRoot, "sub2");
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
