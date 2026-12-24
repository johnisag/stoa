/**
 * PATCH /api/sessions/[id] and the working directory: the 403 says which rule was
 * broken, and a move OUTSIDE the current folder re-files the session under the
 * project for the folder it lands in (the same rule session creation applies).
 * Without that, auto-filing at creation would strand every session: the first
 * registration would make all later moves refuse.
 *
 * The refusal still stands where re-filing is unsafe — an explicit target project
 * (the anti "satisfy A, relocate to B" invariant), a worktree/workspace session
 * (their paths carry their own Git-ownership rules), a server-owned session (the
 * launch-profile immutability trigger aborts its project_id), and a folder outside
 * any home for a session that cannot register (a volume root, Stoa's own tree).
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
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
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
}));

// Pin the home folder beside the fixtures. The OS temp dir is inside the real
// home on Windows and outside it on Linux/macOS, so without this the
// "outside the home folder" cases mean different things on each runner — and the
// re-filing path (which only runs when the current root refuses) would be tested
// on one OS and skipped on another.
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
import { insertFleetOwnedSession } from "./fleet-session-fixture";
import { PATCH } from "@/app/api/sessions/[id]/route";

const HOME_FOLDERS_ONLY =
  "workingDirectory is outside the home folder. A session without a project can only work there";
const OUTSIDE_PROJECT = "workingDirectory is outside the project workspace";
const OUTSIDE_TARGET = "Session paths are outside the target project workspace";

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

const sessionRow = async (response: Response) =>
  ((await response.json()) as { session: Session }).session;

function addSession(
  id: string,
  workingDirectory: string,
  projectId: string | null,
  agentType = "claude"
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
      agentType,
      0,
      projectId
    );
}

let fixtureRoot = "";
let projectRoot = "";
let insideProject = "";
let targetRoot = "";
let insideTarget = "";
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
  // A home BESIDE the fixtures: every other folder below is outside it, so
  // "outside the home folder" is the same fact on Windows and POSIX runners.
  holder.home = path.join(fixtureRoot, "home");
  projectRoot = path.join(fixtureRoot, "project");
  insideProject = path.join(projectRoot, "inside");
  targetRoot = path.join(fixtureRoot, "target");
  insideTarget = path.join(targetRoot, "inside");
  foreignRoot = path.join(fixtureRoot, "foreign");
  for (const dir of [holder.home, insideProject, insideTarget, foreignRoot]) {
    mkdirSync(dir, { recursive: true });
  }
  const createProject = queries.createProject(holder.db);
  createProject.run(
    "proj1",
    "Project",
    projectRoot,
    "claude",
    "sonnet",
    null,
    1
  );
  createProject.run("proj2", "Target", targetRoot, "claude", "sonnet", null, 2);
  // No placeholder project is seeded.
});

afterEach(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("PATCH /api/sessions/[id] working directory", () => {
  it("re-files a bound session that moves to another folder", async () => {
    addSession("bound", projectRoot, "proj1");
    const response = await patch("bound", { workingDirectory: foreignRoot });
    expect(response.status).toBe(200);
    const session = await sessionRow(response);
    // The registrar stores the canonical folder (realpath), which is what the
    // sandbox authorizes against — on macOS the temp dir itself is a link.
    expect(session.working_directory).toBe(realpathSync(foreignRoot));
    // …under the project for the folder it landed in, not the one it left: the
    // project-to-path invariant is preserved by re-deriving it, not by refusing.
    expect(session.project_id).not.toBe("proj1");
    const row = holder.db
      .prepare("SELECT name, working_directory FROM projects WHERE id = ?")
      .get(session.project_id) as { name: string; working_directory: string };
    expect(row.name).toBe("foreign");
    expect(row.working_directory).toBe(realpathSync(foreignRoot));
  });

  it("re-files a session that had no project at all", async () => {
    addSession("loose", fixtureRoot, null);
    const response = await patch("loose", { workingDirectory: foreignRoot });
    expect(response.status).toBe(200);
    const session = await sessionRow(response);
    expect(session.project_id).toBeTruthy();
    expect(session.working_directory).toBe(realpathSync(foreignRoot));
  });

  it("reuses the project that already owns the destination folder", async () => {
    addSession("bound", projectRoot, "proj1");
    const response = await patch("bound", { workingDirectory: insideTarget });
    expect(response.status).toBe(200);
    const session = await sessionRow(response);
    expect(session.project_id).toBe("proj2");
    // The destination is a SUBFOLDER of proj2: filing must not move the session's
    // cwd up to the project root (that would run the agent in the wrong directory).
    expect(session.working_directory).toBe(realpathSync(insideTarget));
  });

  it("adopts the destination project even when home already allows the move", async () => {
    const homeProject = path.join(holder.home, "code", "home-project");
    mkdirSync(homeProject, { recursive: true });
    queries
      .createProject(holder.db)
      .run("home", "Home project", homeProject, "claude", "sonnet", null, 3);
    addSession("loose", holder.home, null);

    const response = await patch("loose", { workingDirectory: homeProject });
    expect(response.status).toBe(200);
    const session = await sessionRow(response);
    expect(session.project_id).toBe("home");
    expect(session.working_directory).toBe(realpathSync(homeProject));
  });

  it("rejects an empty cwd even when the server runs inside home", async () => {
    addSession("loose", holder.home, null);
    const previous = process.cwd();
    process.chdir(holder.home);
    try {
      const response = await patch("loose", { workingDirectory: "" });
      expect(response.status).toBe(400);
      const row = holder.db
        .prepare("SELECT working_directory FROM sessions WHERE id = 'loose'")
        .get() as { working_directory: string };
      expect(row.working_directory).toBe(holder.home);
    } finally {
      process.chdir(previous);
    }
  });

  it("rejects a regular file even when it is inside home", async () => {
    const file = path.join(holder.home, "cwd.txt");
    writeFileSync(file, "not a directory");
    addSession("loose", holder.home, null);

    const response = await patch("loose", { workingDirectory: file });
    expect(response.status).toBe(400);
    const row = holder.db
      .prepare(
        "SELECT project_id, working_directory FROM sessions WHERE id = 'loose'"
      )
      .get() as { project_id: string | null; working_directory: string };
    expect(row.project_id).toBeNull();
    expect(row.working_directory).toBe(holder.home);
  });

  it("does not auto-register a folder for a shell session", async () => {
    addSession("shell", holder.home, null, "shell");
    const before = (
      holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as {
        n: number;
      }
    ).n;
    const response = await patch("shell", { workingDirectory: foreignRoot });
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe(HOME_FOLDERS_ONLY);
    const after = (
      holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as {
        n: number;
      }
    ).n;
    expect(after).toBe(before);
    const row = holder.db
      .prepare("SELECT project_id FROM sessions WHERE id = 'shell'")
      .get() as { project_id: string | null };
    expect(row.project_id).toBeNull();
  });

  it("keeps the registered project when a later field is invalid", async () => {
    addSession("loose", fixtureRoot, null);
    const before = (
      holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as {
        n: number;
      }
    ).n;
    const response = await patch("loose", {
      workingDirectory: foreignRoot,
      systemPrompt: "x".repeat(SYSTEM_PROMPT_MAX_LENGTH + 1),
    });
    expect(response.status).toBe(400);
    const after = (
      holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as {
        n: number;
      }
    ).n;
    // Registration is durable: the new row survives, but the failed PATCH does
    // not move or re-file the session itself.
    expect(after).toBe(before + 1);
    const row = holder.db
      .prepare(
        "SELECT project_id, working_directory FROM sessions WHERE id = 'loose'"
      )
      .get() as { project_id: string | null; working_directory: string };
    expect(row.project_id).toBeNull();
    expect(row.working_directory).toBe(fixtureRoot);

    // A later move to the same folder reuses the surviving project.
    const retry = await patch("loose", { workingDirectory: foreignRoot });
    expect(retry.status).toBe(200);
    const moved = await sessionRow(retry);
    expect(
      holder.db
        .prepare("SELECT id FROM projects WHERE working_directory = ?")
        .get(realpathSync(foreignRoot))
    ).toMatchObject({ id: moved.project_id });
    const finalCount = (
      holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as {
        n: number;
      }
    ).n;
    expect(finalCount).toBe(before + 1);
  });

  it("does not re-file a session that owns a worktree", async () => {
    // Its paths carry their own Git-ownership rules; fusing them to project
    // re-filing is a separate decision, so this keeps the old refusal.
    addSession("wt", projectRoot, "proj1");
    holder.db
      .prepare("UPDATE sessions SET worktree_path = ? WHERE id = 'wt'")
      .run(path.join(projectRoot, "wt-check"));
    const response = await patch("wt", { workingDirectory: foreignRoot });
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe(OUTSIDE_PROJECT);
    const row = holder.db
      .prepare("SELECT project_id FROM sessions WHERE id = 'wt'")
      .get() as { project_id: string };
    expect(row.project_id).toBe("proj1");
  });

  it("refuses a server-owned session before any re-filing", async () => {
    // A fleet-owned row is not user-editable at all, and its project_id is
    // immutable by trigger — so the re-file path must never be reached for it.
    insertFleetOwnedSession(holder.db, {
      runId: "run-1",
      ownerType: "plan_review",
      ownerId: "review-1",
      sessionId: "owned",
      provider: "claude",
      model: "sonnet",
      approvalMode: "manual",
      workingDirectory: projectRoot,
      workerTask: "review the commit",
      worktreePath: null,
      branchName: null,
      baseBranch: null,
    });
    const before = (
      holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as {
        n: number;
      }
    ).n;
    const response = await patch("owned", { workingDirectory: foreignRoot });
    expect(response.status).toBe(409);
    const after = (
      holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as {
        n: number;
      }
    ).n;
    expect(after).toBe(before);
    const row = holder.db
      .prepare("SELECT project_id FROM sessions WHERE id = 'owned'")
      .get() as { project_id: string };
    expect(row.project_id).toBeNull();
  });

  it("still accepts a folder inside the project", async () => {
    addSession("bound", projectRoot, "proj1");
    const response = await patch("bound", {
      workingDirectory: insideProject,
    });
    expect(response.status).toBe(200);
    expect((await sessionRow(response)).working_directory).toBe(
      path.resolve(insideProject)
    );
  });

  it("refuses a volume root for an unfiled session", async () => {
    addSession("loose", fixtureRoot, null);
    const response = await patch("loose", {
      workingDirectory: filesystemRoot,
    });
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe(HOME_FOLDERS_ONLY);
  });
});

describe("PATCH /api/sessions/[id] project", () => {
  it("still rejects a move to an unknown project", async () => {
    addSession("bound", projectRoot, "proj1");
    const response = await patch("bound", { projectId: "deleted" });
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe("Project not found");
  });

  it("answers not found for a projectId that is not a string", async () => {
    addSession("bound", projectRoot, "proj1");
    for (const projectId of [123, {}, [], true]) {
      const response = await patch("bound", { projectId });
      expect(response.status).toBe(400);
      expect(await errorOf(response)).toBe("Project not found");
    }
    const row = holder.db
      .prepare(`SELECT project_id FROM sessions WHERE id = 'bound'`)
      .get() as { project_id: string };
    expect(row.project_id).toBe("proj1");
  });
});

describe("PATCH /api/sessions/[id] move with a new folder", () => {
  it("judges the new folder by the project the session moves to", async () => {
    addSession("bound", projectRoot, "proj1");
    const response = await patch("bound", {
      projectId: "proj2",
      workingDirectory: insideTarget,
    });
    expect(response.status).toBe(200);
    const session = await sessionRow(response);
    expect(session.project_id).toBe("proj2");
    expect(session.working_directory).toBe(path.resolve(insideTarget));
  });

  it("takes a project-less session into a project with a folder inside it", async () => {
    addSession("loose", fixtureRoot, null);
    const response = await patch("loose", {
      projectId: "proj1",
      workingDirectory: insideProject,
    });
    expect(response.status).toBe(200);
    const session = await sessionRow(response);
    expect(session.project_id).toBe("proj1");
    expect(session.working_directory).toBe(path.resolve(insideProject));
  });

  it("names the target project's workspace when the folder lies outside it", async () => {
    addSession("loose", fixtureRoot, null);
    const response = await patch("loose", {
      projectId: "proj1",
      workingDirectory: foreignRoot,
    });
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe(OUTSIDE_PROJECT);
  });

  it("treats the legacy Uncategorized id as an explicit unfile request", async () => {
    addSession("bound", projectRoot, "proj1");
    const response = await patch("bound", {
      projectId: "uncategorized",
      workingDirectory: holder.home,
    });
    expect(response.status).toBe(200);
    expect((await sessionRow(response)).project_id).toBeNull();
  });

  it("still requires an unfiled folder to be under home", async () => {
    addSession("bound", projectRoot, "proj1");
    const response = await patch("bound", {
      projectId: "uncategorized",
      workingDirectory: filesystemRoot,
    });
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe(HOME_FOLDERS_ONLY);
  });

  it("still checks an existing worktree against the target project", async () => {
    addSession("bound", projectRoot, "proj1");
    holder.db
      .prepare("UPDATE sessions SET worktree_path = ? WHERE id = ?")
      .run(foreignRoot, "bound");
    const response = await patch("bound", {
      projectId: "proj2",
      workingDirectory: insideTarget,
    });
    expect(response.status).toBe(403);
    expect(await errorOf(response)).toBe(OUTSIDE_TARGET);
  });

  it("still rejects a move to an unknown project that comes with a new folder", async () => {
    addSession("bound", projectRoot, "proj1");
    const response = await patch("bound", {
      projectId: "deleted",
      workingDirectory: insideTarget,
    });
    expect(response.status).toBe(400);
    expect(await errorOf(response)).toBe("Project not found");
  });
});
