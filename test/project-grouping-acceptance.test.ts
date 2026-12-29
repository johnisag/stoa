/**
 * Project grouping acceptance tests.
 *
 * Locks the product boundary in AGENTS.md ("A project is a folder"):
 *   - folder inference (`findProjectForDirectory`) and folder registration
 *     (`ensureProjectForDirectory`) agree on which project holds a directory;
 *   - a nested directory groups under its deepest containing project;
 *   - sessions without a project (`project_id IS NULL`) stay unfiled — never a
 *     placeholder row, never `""` or `"uncategorized"`;
 *   - removing a project leaves its source folder (and worktrees) on disk and its
 *     sessions in the DB, with those sessions becoming Unfiled;
 *   - grouping, registration and worktree association never rewrite a session's
 *     requested `working_directory` to a project root.
 *
 * Uses one isolated temp-file SQLite DB (clean createSchema, no migrations) shared across
 * the suite with explicit per-test table cleanup, closed in `afterAll`, and real
 * temp fixture directories removed after each test. All DB access — routes
 * included — goes through the `db` getter / `getDb()` mock onto that handle, so
 * the worker's `test/setup.ts` DB is never opened or touched.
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
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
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
}));

const mocks = vi.hoisted(() => ({
  createWorktree: vi.fn(),
  getMainRepoPath: vi.fn(),
  isStoaWorktree: vi.fn(),
  listWorktrees: vi.fn(),
  runInBackground: vi.fn(),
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

// Pin home and Stoa home beside the fixtures. On Windows the OS temp dir sits
// inside the real home, which would otherwise make every "outside home" and
// "under home" expectation depend on the runner's OS.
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

vi.mock("@/lib/worktrees", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worktrees")>();
  return {
    ...actual,
    createWorktree: mocks.createWorktree,
    getMainRepoPath: mocks.getMainRepoPath,
    isStoaWorktree: mocks.isStoaWorktree,
    listWorktrees: mocks.listWorktrees,
  };
});

vi.mock("@/lib/async-operations", () => ({
  runInBackground: mocks.runInBackground,
}));

import { db, queries, type Project, type Session } from "@/lib/db";
import {
  createProject,
  deleteProject,
  ensureProjectForDirectory,
  getAllProjects,
  getProject,
  isRegistrableFolder,
  updateProject,
} from "@/lib/projects";
import { findProjectForDirectory } from "@/lib/project-folder";
import { getSwitchableSessionOrder } from "@/lib/session-navigation";
import {
  GET as listSessions,
  POST as postSessionRoute,
} from "@/app/api/sessions/route";
import { PATCH as patchSession } from "@/app/api/sessions/[id]/route";
import { DELETE as removeProject } from "@/app/api/projects/[id]/route";

let dbDir = "";
let fixtureRoot = "";

beforeAll(() => {
  dbDir = mkdtempSync(path.join(tmpDir(), "stoa-grouping-db-"));
  const sqlite = new Database(path.join(dbDir, "grouping.db"));
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  createSchema(sqlite);
  holder.db = sqlite;
});

beforeEach(() => {
  vi.clearAllMocks();
  holder.db.exec(`
    DELETE FROM session_deletion_tombstones;
    DELETE FROM sessions;
    DELETE FROM worktrees;
    DELETE FROM projects;
  `);
  // Canonicalize the temp root (macOS /var -> /private/var symlink) so fixture
  // paths match the realpath-canonical directories stored on project rows when
  // compared by lexical findProjectForDirectory.
  fixtureRoot = realpathSync(
    mkdtempSync(path.join(tmpDir(), "stoa-grouping-fixtures-"))
  );
  holder.home = path.join(fixtureRoot, "home");
  mkdirSync(path.join(holder.home, ".stoa", "worktrees"), { recursive: true });
  mkdirSync(path.join(fixtureRoot, "code"), { recursive: true });
  mocks.isStoaWorktree.mockReturnValue(true);
  mocks.runInBackground.mockImplementation(() => undefined);
});

afterEach(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true });
});

afterAll(() => {
  holder.db.close();
  if (dbDir) rmSync(dbDir, { recursive: true, force: true });
});

function mkdirp(...parts: string[]): string {
  const dir = path.join(...parts);
  mkdirSync(dir, { recursive: true });
  return dir;
}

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

function codeRoot(): string {
  return path.join(fixtureRoot, "code");
}

function addProject(id: string, directory: string): Project {
  queries.createProject(db).run(id, id, directory);
  return getProject(id)!;
}

function insertSession(opts: {
  id: string;
  cwd: string;
  projectId?: string | null;
  agentType?: string;
  worktreePath?: string | null;
}): Session {
  const agentType = opts.agentType ?? "claude";
  const noModel = agentType === "shell" || agentType === "opencode";
  queries
    .createSession(db)
    .run(
      opts.id,
      opts.id,
      `${agentType}-${opts.id}`,
      opts.cwd,
      agentType,
      noModel ? null : "sonnet",
      0,
      "prompt",
      opts.projectId ?? null,
      null,
      null,
      null,
      null,
      null,
      null,
      null,
      null
    );
  if (opts.worktreePath) {
    queries
      .updateSessionWorktree(db)
      .run(null, opts.worktreePath, "feature/test", opts.id);
  }
  return getSessionRow(opts.id);
}

function getSessionRow(id: string): Session {
  return queries.getSession(db).get(id) as Session;
}

function projectCount(): number {
  return (
    holder.db.prepare("SELECT COUNT(*) n FROM projects").get() as { n: number }
  ).n;
}

function projectIdInDb(id: string): string | null {
  const row = holder.db
    .prepare("SELECT project_id FROM sessions WHERE id = ?")
    .get(id) as { project_id: string | null };
  return row.project_id;
}

function postSession(body: Record<string, unknown>): Promise<Response> {
  return postSessionRoute(
    new Request("http://stoa.local/api/sessions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }) as unknown as NextRequest
  );
}

function patchSessionRoute(
  id: string,
  body: Record<string, unknown>
): Promise<Response> {
  return patchSession(
    new Request(`http://stoa.local/api/sessions/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }) as unknown as NextRequest,
    { params: Promise.resolve({ id }) }
  );
}

const deleteProjectReq = () =>
  ({ url: "http://x", headers: new Headers() }) as unknown as NextRequest;

describe("folder inference", () => {
  it("infers the owning project from stored rows for exact, child and separator variants", () => {
    const mono = mkdirp(codeRoot(), "mono");
    const api = mkdirp(mono, "api");
    mkdirp(api, "src");
    const siblingPrefix = mkdirp(codeRoot(), "mono-tools");
    addProject("mono", realpathSync(mono));
    addProject("mono-api", realpathSync(api));
    const stored = getAllProjects();

    expect(findProjectForDirectory(mono, stored)?.id).toBe("mono");
    expect(findProjectForDirectory(mono + path.sep, stored)?.id).toBe("mono");
    expect(findProjectForDirectory(path.join(api, "src"), stored)?.id).toBe(
      "mono-api"
    );
    expect(findProjectForDirectory(siblingPrefix, stored)).toBeNull();
    expect(
      findProjectForDirectory(path.join(api, "..", ".."), stored)
    ).toBeNull();
    const homeMono = mkdirp(holder.home, "code", "mono");
    addProject("home-mono", realpathSync(homeMono));
    expect(
      findProjectForDirectory("~/code/mono/api", getAllProjects(), holder.home)
        ?.id
    ).toBe("home-mono"); // lexical inference matches the parent before a nested row exists

    const homeApi = mkdirp(homeMono, "api");
    addProject("home-mono-api", realpathSync(homeApi));
    expect(
      findProjectForDirectory("~/code/mono/api", getAllProjects(), holder.home)
        ?.id
    ).toBe("home-mono-api");
  });

  it("folds separators and drive case on Windows paths but keeps POSIX case", () => {
    const windows = [
      { id: "app", directory: "C:\\Users\\ada\\code\\app" },
      {
        id: "sub",
        directory: "C:\\Users\\ada\\code\\app\\packages\\ui",
      },
    ];
    expect(
      findProjectForDirectory("c:/users/ADA/code/app/packages/ui/src/", windows)
        ?.id
    ).toBe("sub");

    const posix = [{ id: "app", directory: "/srv/code/App" }];
    expect(findProjectForDirectory("/srv/code/App/src", posix)?.id).toBe("app");
    expect(findProjectForDirectory("/srv/code/app/src", posix)).toBeNull();
  });

  it("registers an uncovered folder once, then files matching subfolders under it", () => {
    const repo = mkdirp(codeRoot(), "fresh-repo");
    const first = ensureProjectForDirectory({ directory: repo });
    expect(first?.created).toBe(true);
    expect(first?.project.name).toBe("fresh-repo");
    expect(first?.project.directory).toBe(realpathSync(repo));

    const sub = mkdirp(repo, "packages", "core");
    const again = ensureProjectForDirectory({ directory: sub });
    expect(again?.created).toBe(false);
    expect(again?.project.id).toBe(first?.project.id);
    expect(projectCount()).toBe(1);
    expect(
      findProjectForDirectory(sub, getAllProjects(), holder.home)?.id
    ).toBe(first?.project.id);
  });

  it("never treats a shared name prefix as containment", () => {
    const base = mkdirp(codeRoot(), "site");
    const prefixed = mkdirp(codeRoot(), "site-admin");
    addProject("site", realpathSync(base));

    expect(isRegistrableFolder(prefixed)).toBe(true);
    const ensured = ensureProjectForDirectory({ directory: prefixed });
    expect(ensured?.created).toBe(true);
    expect(ensured?.project.id).not.toBe("site");
    expect(projectCount()).toBe(2);
  });

  it("refuses home, Stoa's tree, missing folders, files and blanks without writing rows", () => {
    const stoaSub = path.join(holder.home, ".stoa", "worktrees", "wt-1");
    mkdirp(stoaSub);
    const regularFile = path.join(codeRoot(), "file.txt");
    writeFileSync(regularFile, "data");

    for (const directory of [
      holder.home,
      "~",
      path.join(holder.home, ".stoa"),
      stoaSub,
      path.join(codeRoot(), "does-not-exist"),
      regularFile,
      "",
      "   ",
    ]) {
      expect(ensureProjectForDirectory({ directory })).toBeNull();
    }
    expect(projectCount()).toBe(0);
  });
});

describe("deepest-containing-project grouping", () => {
  it("groups under the deepest existing project regardless of row order", () => {
    const mono = mkdirp(codeRoot(), "mono");
    const packages = mkdirp(mono, "packages");
    const ui = mkdirp(packages, "ui");
    const uiSrc = mkdirp(ui, "src");
    const coreSrc = mkdirp(packages, "core", "src");
    const scripts = mkdirp(mono, "scripts");

    // Child registered via ensure first, then parent: two distinct projects.
    const uiCreated = ensureProjectForDirectory({ directory: ui })!;
    const monoCreated = ensureProjectForDirectory({ directory: mono })!;
    expect(uiCreated.created).toBe(true);
    expect(monoCreated.created).toBe(true);
    expect(monoCreated.project.id).not.toBe(uiCreated.project.id);
    expect(projectCount()).toBe(2);

    // packages sits inside mono (its deepest EXISTING containing project); it
    // adopts mono rather than minting an intermediate row.
    const between = ensureProjectForDirectory({ directory: packages })!;
    expect(between.created).toBe(false);
    expect(between.project.id).toBe(monoCreated.project.id);
    expect(projectCount()).toBe(2);

    // Explicit registration can add a deeper nested project row; after that the
    // deepest row wins over an earlier outer row for every ensure call.
    const pkgCreated = createProject({
      name: "packages-root",
      directory: packages,
    });
    expect(projectCount()).toBe(3);
    expect(ensureProjectForDirectory({ directory: uiSrc })?.project.id).toBe(
      uiCreated.project.id
    );
    expect(ensureProjectForDirectory({ directory: coreSrc })?.project.id).toBe(
      pkgCreated.id
    );
    expect(ensureProjectForDirectory({ directory: scripts })?.project.id).toBe(
      monoCreated.project.id
    );
    expect(projectCount()).toBe(3);

    // Pure folder inference agrees with stored rows.
    expect(
      findProjectForDirectory(uiSrc, getAllProjects(), holder.home)?.id
    ).toBe(uiCreated.project.id);
    expect(
      findProjectForDirectory(coreSrc, getAllProjects(), holder.home)?.id
    ).toBe(pkgCreated.id);
  });

  it("files route-created sessions under the deepest project while keeping their cwd in the subfolder", async () => {
    const mono = mkdirp(codeRoot(), "mono");
    const ui = mkdirp(mono, "packages", "ui");
    const uiSub = mkdirp(ui, "src", "components");
    const scripts = mkdirp(mono, "scripts");

    const inner = ensureProjectForDirectory({ directory: ui })!.project;
    const outer = ensureProjectForDirectory({ directory: mono })!.project;
    expect(inner.id).not.toBe(outer.id);

    const specs: Array<{
      name: string;
      cwd: string;
      projectId?: unknown;
      want: string;
    }> = [
      { name: "ui-null", cwd: uiSub, projectId: null, want: inner.id },
      { name: "ui-blank", cwd: uiSub, projectId: "", want: inner.id },
      {
        name: "ui-legacy",
        cwd: uiSub,
        projectId: "uncategorized",
        want: inner.id,
      },
      { name: "ui-omitted", cwd: uiSub, want: inner.id },
      { name: "mono-sub", cwd: scripts, projectId: null, want: outer.id },
    ];

    for (const spec of specs) {
      const body: Record<string, unknown> = {
        name: spec.name,
        workingDirectory: spec.cwd,
        useTmux: false,
      };
      if ("projectId" in spec) body.projectId = spec.projectId;
      const res = await postSession(body);
      expect(res.status).toBe(201);
      const { session } = (await res.json()) as { session: Session };
      expect(session.project_id).toBe(spec.want);
      expect(session.working_directory).toBe(realpathSync(spec.cwd));
      expect(session.working_directory).not.toBe(
        spec.want === inner.id ? inner.directory : outer.directory
      );
    }

    const innerIds = (
      queries.getSessionsByProject(db).all(inner.id) as Session[]
    ).map((s) => s.name);
    expect(innerIds.sort()).toEqual([
      "ui-blank",
      "ui-legacy",
      "ui-null",
      "ui-omitted",
    ]);
    const outerIds = (
      queries.getSessionsByProject(db).all(outer.id) as Session[]
    ).map((s) => s.name);
    expect(outerIds).toEqual(["mono-sub"]);
    expect(projectCount()).toBe(2);
    expect(realpathSync(mono)).toBe(outer.directory);

    const listed = (await (await listSessions()).json()) as {
      sessions: Session[];
    };
    const listedInner = listed.sessions.filter(
      (s) => s.project_id === inner.id
    );
    expect(listedInner).toHaveLength(4);
    expect(listed.sessions.every((s) => s.project_id !== "")).toBe(true);
  });
});

describe("Unfiled sessions", () => {
  it("stores NULL (never a placeholder id) for shell sessions in a known project folder", async () => {
    const repo = mkdirp(codeRoot(), "shell-repo");
    const known = addProject("known-shell", realpathSync(repo));

    const res = await postSession({
      name: "Terminal",
      agentType: "shell",
      projectId: null,
      workingDirectory: repo,
      useTmux: false,
    });
    expect(res.status).toBe(201);
    const { session } = (await res.json()) as { session: Session };
    expect(session.project_id).toBeNull();
    expect(projectIdInDb(session.id)).toBeNull();
    expect(session.working_directory).toBe(realpathSync(repo));
    expect(queries.getSessionsByProject(db).all(known.id)).toHaveLength(0);
    expect(projectCount()).toBe(1);

    const listed = (await (await listSessions()).json()) as {
      sessions: Session[];
    };
    expect(listed.sessions.map((s) => s.project_id)).toEqual([null]);
    expect(getAllProjects().map((p) => p.id)).toEqual(["known-shell"]);
  });

  it("keeps a projectless worktree attach unfiled without registering source or worktree folders", async () => {
    const repo = mkdirp(codeRoot(), "attach-repo");
    const worktree = mkdirp(fixtureRoot, "stoa-worktrees", "attach-feature");
    addProject("attach-source", realpathSync(repo));
    mocks.getMainRepoPath.mockImplementation(async () => realpathSync(repo));
    mocks.listWorktrees.mockResolvedValue([
      { path: worktree, branch: "feature/attach", head: "a".repeat(40) },
    ]);

    const res = await postSession({
      name: "Attach unfiled",
      projectId: "uncategorized",
      workingDirectory: repo,
      useWorktree: true,
      existingWorktreePath: worktree,
      useTmux: false,
    });
    expect(res.status).toBe(201);
    const { session } = (await res.json()) as { session: Session };
    expect(session.project_id).toBeNull();
    expect(projectIdInDb(session.id)).toBeNull();
    expect(session.worktree_path).toBe(worktree);
    // The attach names the worktree as its cwd; it is never re-pointed at the
    // source project root, and the worktree path itself is never registered.
    expect(session.working_directory).toBe(worktree);
    expect(projectCount()).toBe(1);
    expect(existsSync(worktree)).toBe(true);

    const listed = (await (await listSessions()).json()) as {
      sessions: Session[];
    };
    expect(listed.sessions).toHaveLength(1);
    expect(listed.sessions[0].project_id).toBeNull();
  });

  it("keeps project-less and fork/orphan sessions reachable in switch order", () => {
    const repoA = mkdirp(codeRoot(), "proj-a");
    const repoB = mkdirp(codeRoot(), "proj-b");
    const projA = addProject("proj-a", realpathSync(repoA));
    addProject("proj-b", realpathSync(repoB));

    insertSession({ id: "s-unfiled-1", cwd: codeRoot(), projectId: null });
    insertSession({ id: "s-a", cwd: repoA, projectId: projA.id });
    insertSession({ id: "s-orphan", cwd: codeRoot(), projectId: null });
    insertSession({
      id: "s-fork",
      cwd: repoA,
      projectId: projA.id,
    });
    holder.db
      .prepare("UPDATE sessions SET parent_session_id = ? WHERE id = ?")
      .run("s-a", "s-fork");

    const order = getSwitchableSessionOrder(
      queries.getAllSessions(db).all() as Session[],
      getAllProjects()
    );
    expect(order).toHaveLength(4);
    expect(order.indexOf("s-a")).toBeLessThan(order.indexOf("s-unfiled-1"));
    expect(order).toContain("s-unfiled-1");
    expect(order).toContain("s-orphan");
    expect(order).toContain("s-fork");
    expect(getAllProjects().some((p) => p.id === "uncategorized")).toBe(false);
  });
});

describe("project removal leaves source folders and sessions intact", () => {
  for (const via of ["service", "route"] as const) {
    it(`unfiles every session without deleting sessions or folders via ${via} removal`, async () => {
      const source = mkdirp(codeRoot(), "source-app");
      const sub = mkdirp(source, "packages", "sub");
      const wtDir = mkdirp(fixtureRoot, "external-worktree");
      writeFileSync(path.join(source, "package.json"), '{"name":"source-app"}');
      writeFileSync(path.join(sub, "keep.ts"), "export const keep = 1;\n");
      writeFileSync(path.join(wtDir, "work.txt"), "work in progress\n");

      const project = createProject({
        name: "Doomed",
        directory: source,
      });
      queries
        .createWorktree(db)
        .run(
          "wt-removal-1",
          project.id,
          realpathSync(source),
          wtDir,
          "feature/removal",
          "main",
          0
        );

      // Store a non-canonical spelling (trailing separator + alias segment) to
      // prove removal does not re-canonicalize cwd either.
      const nestedCwd = sub + path.sep;
      insertSession({
        id: "s-root",
        cwd: realpathSync(source),
        projectId: project.id,
      });
      insertSession({ id: "s-nested", cwd: nestedCwd, projectId: project.id });
      insertSession({
        id: "s-worktree",
        cwd: wtDir,
        projectId: project.id,
        worktreePath: wtDir,
      });

      const otherDir = mkdirp(codeRoot(), "survivor-app");
      const other = addProject("survivor", realpathSync(otherDir));
      insertSession({ id: "s-other", cwd: otherDir, projectId: other.id });
      insertSession({
        id: "s-already-unfiled",
        cwd: codeRoot(),
        projectId: null,
      });

      const beforeCwd = new Map(
        (queries.getAllSessions(db).all() as Session[]).map((s) => [
          s.id,
          s.working_directory,
        ])
      );
      const sessionCountBefore = (
        holder.db.prepare("SELECT COUNT(*) n FROM sessions").get() as {
          n: number;
        }
      ).n;

      let ok: boolean;
      if (via === "route") {
        const res = await removeProject(deleteProjectReq(), {
          params: Promise.resolve({ id: project.id }),
        });
        expect(res.status).toBe(200);
        expect(await res.json()).toEqual({ success: true });
        ok = true;
      } else {
        ok = deleteProject(project.id);
      }

      expect(ok).toBe(true);
      expect(getProject(project.id)).toBeUndefined();
      expect(projectCount()).toBe(1); // only survivor remains
      expect(getAllProjects().map((p) => p.id)).toEqual(["survivor"]);
      // The worktrees row survives too, merely unfiled from the project.
      expect(
        holder.db
          .prepare("SELECT project_id FROM worktrees WHERE id = 'wt-removal-1'")
          .get()
      ).toEqual({ project_id: null });

      // Source folder, source files and the worktree are untouched on disk.
      expect(existsSync(source)).toBe(true);
      expect(existsSync(sub)).toBe(true);
      expect(readFileSync(path.join(source, "package.json"), "utf8")).toBe(
        '{"name":"source-app"}'
      );
      expect(readFileSync(path.join(sub, "keep.ts"), "utf8")).toBe(
        "export const keep = 1;\n"
      );
      expect(readFileSync(path.join(wtDir, "work.txt"), "utf8")).toBe(
        "work in progress\n"
      );

      // Sessions survive with project_id NULL and byte-for-byte identical cwd.
      expect(
        (
          holder.db.prepare("SELECT COUNT(*) n FROM sessions").get() as {
            n: number;
          }
        ).n
      ).toBe(sessionCountBefore);
      for (const id of ["s-root", "s-nested", "s-worktree"]) {
        const row = getSessionRow(id);
        expect(row).toBeDefined();
        expect(projectIdInDb(id)).toBeNull();
        expect(row.project_id).toBeNull();
        expect(row.working_directory).toBe(beforeCwd.get(id));
      }
      expect(getSessionRow("s-worktree").worktree_path).toBe(wtDir);
      expect(getSessionRow("s-other").project_id).toBe(other.id);
      expect(getSessionRow("s-other").working_directory).toBe(otherDir);
      expect(getSessionRow("s-already-unfiled").project_id).toBeNull();
      expect(queries.getSessionsByProject(db).all(project.id)).toHaveLength(0);

      // Repeating removal is a no-op (never deletes sessions on a miss).
      expect(deleteProject(project.id)).toBe(false);
      expect(projectIdInDb("s-other")).toBe(other.id);
    });
  }

  it("404s on the route for an unknown project without touching any sessions", async () => {
    const dir = mkdirp(codeRoot(), "keep-me");
    const proj = addProject("keep-proj", realpathSync(dir));
    insertSession({ id: "s-keep", cwd: dir, projectId: proj.id });

    const res = await removeProject(deleteProjectReq(), {
      params: Promise.resolve({ id: "missing-project" }),
    });
    expect(res.status).toBe(404);
    expect(projectIdInDb("s-keep")).toBe(proj.id);
  });
});

describe("requested cwd invariant", () => {
  it("survives registration, grouping, project edits, worktree association and removal", () => {
    const repo = mkdirp(codeRoot(), "invariant-repo");
    const sub = mkdirp(repo, "packages", "ui");
    const alias = path.join(fixtureRoot, "ui-alias");
    const hasAlias = trySymlink(sub, alias);
    // A trailing separator keeps the stored string distinct from any canonical
    // rewrite; when a junction is available we also spell it through the alias.
    const requestedCwd = (hasAlias ? alias : sub) + path.sep;

    insertSession({ id: "inv", cwd: requestedCwd, projectId: null });
    const cwdIsUnchanged = () =>
      expect(getSessionRow("inv").working_directory).toBe(requestedCwd);

    // Registration (both containing and sibling projects) never rewrites cwd.
    const registered = ensureProjectForDirectory({ directory: repo });
    expect(registered?.project.directory).toBe(realpathSync(repo));
    cwdIsUnchanged();

    const project = registered!.project;
    queries.updateSessionProject(db).run(project.id, "inv");
    cwdIsUnchanged();
    expect(projectIdInDb("inv")).toBe(project.id);

    // Renaming or re-rooting the project never drags session cwd along.
    updateProject(project.id, { name: "Renamed Project" });
    const otherRoot = mkdirp(codeRoot(), "other-root");
    updateProject(project.id, { directory: otherRoot });
    cwdIsUnchanged();

    // Worktree association only touches worktree columns.
    const wt = mkdirp(fixtureRoot, "invariant-wt");
    queries.updateSessionWorktree(db).run(null, wt, "feature/inv", "inv");
    cwdIsUnchanged();
    expect(getSessionRow("inv").worktree_path).toBe(wt);

    // Re-grouping onto another project and un-filing never rewrite cwd.
    const second = addProject("second-proj", realpathSync(otherRoot));
    queries.updateSessionProject(db).run(second.id, "inv");
    cwdIsUnchanged();
    queries.updateSessionProject(db).run(null, "inv");
    cwdIsUnchanged();
    expect(projectIdInDb("inv")).toBeNull();

    // Deleting projects never rewrites the session cwd.
    deleteProject(second.id);
    cwdIsUnchanged();
    deleteProject(project.id);
    cwdIsUnchanged();
  });

  it("creates auto-filed and explicit sessions with the requested subfolder as cwd, not the project root", async () => {
    const repo = mkdirp(codeRoot(), "cwd-repo");
    const sub = mkdirp(repo, "packages", "deep");
    const project = addProject("cwd-proj", realpathSync(repo));

    const auto = await postSession({
      name: "auto",
      projectId: null,
      workingDirectory: sub,
      useTmux: false,
    });
    expect(auto.status).toBe(201);
    const autoSession = ((await auto.json()) as { session: Session }).session;
    expect(autoSession.project_id).toBe(project.id);
    expect(autoSession.working_directory).toBe(realpathSync(sub));

    // Alias spelling of an in-project cwd: realpath sandbox authorizes it and
    // the route preserves the caller's spelling instead of the project root.
    const alias = path.join(fixtureRoot, "cwd-alias");
    const hasAlias = trySymlink(sub, alias);
    const requestedAlias = hasAlias ? alias : sub;

    const explicit = await postSession({
      name: "explicit",
      projectId: project.id,
      workingDirectory: requestedAlias,
      useTmux: false,
    });
    expect(explicit.status).toBe(201);
    const explicitSession = ((await explicit.json()) as { session: Session })
      .session;
    expect(explicitSession.project_id).toBe(project.id);
    expect(explicitSession.working_directory).toBe(
      path.resolve(requestedAlias)
    );
    expect(explicitSession.working_directory).not.toBe(project.directory);

    // Moving between projects and un-filing via PATCH keeps cwd untouched.
    const moved = await patchSessionRoute(explicitSession.id, {
      projectId: project.id,
      workingDirectory: sub,
    });
    expect(moved.status).toBe(200);
    expect(
      ((await moved.json()) as { session: Session }).session.working_directory
    ).toBe(path.resolve(sub));

    const unfile = await patchSessionRoute(explicitSession.id, {
      projectId: null,
    });
    // Outside home — an explicit unfile is refused, never silently re-homed.
    expect(unfile.status).toBe(403);
    expect(getSessionRow(explicitSession.id).working_directory).toBe(
      path.resolve(sub)
    );
    expect(projectIdInDb(explicitSession.id)).toBe(project.id);

    // Worktree association on a session row never overwrites its stored cwd.
    const before = getSessionRow(explicitSession.id).working_directory;
    queries
      .updateSessionWorktree(db)
      .run(null, sub, "feature/cwd", explicitSession.id);
    expect(getSessionRow(explicitSession.id).working_directory).toBe(before);
  });

  it("keeps cwd unchanged across explicit re-filing and un-filing PATCHes inside home", async () => {
    const outerRoot = mkdirp(holder.home, "code", "outer");
    const innerRoot = mkdirp(outerRoot, "packages", "ui");
    const deep = mkdirp(innerRoot, "src");
    const outer = addProject("outer-home", realpathSync(outerRoot));
    const inner = addProject("inner-home", realpathSync(innerRoot));

    // Non-canonical trailing separator stored verbatim.
    const requestedCwd = deep + path.sep;
    insertSession({ id: "mover", cwd: requestedCwd, projectId: null });

    for (const target of [inner.id, outer.id, "uncategorized", null]) {
      const res = await patchSessionRoute("mover", { projectId: target });
      expect(res.status).toBe(200);
      const row = getSessionRow("mover");
      const expectedProject =
        target === "uncategorized" ? null : (target as string | null);
      expect(row.project_id).toBe(expectedProject);
      expect(projectIdInDb("mover")).toBe(expectedProject);
      expect(row.working_directory).toBe(requestedCwd);
    }
  });

  it("re-files a moved session under its new folder's project with the destination cwd", async () => {
    const projARoot = mkdirp(codeRoot(), "proj-a-root");
    const projBRoot = mkdirp(codeRoot(), "proj-b-root");
    const dest = mkdirp(projBRoot, "nested", "dest");
    const projA = addProject("move-a", realpathSync(projARoot));
    const projB = addProject("move-b", realpathSync(projBRoot));
    insertSession({ id: "roamer", cwd: projARoot, projectId: projA.id });

    const res = await patchSessionRoute("roamer", { workingDirectory: dest });
    expect(res.status).toBe(200);
    const session = ((await res.json()) as { session: Session }).session;
    expect(session.project_id).toBe(projB.id);
    expect(session.working_directory).toBe(realpathSync(dest));
    expect(session.working_directory).not.toBe(projB.directory);
  });

  it("binds a project worktree attach to the worktree cwd without rewriting existing sessions", async () => {
    const repo = mkdirp(codeRoot(), "wt-owner-repo");
    const wt = mkdirp(fixtureRoot, "stoa-worktrees", "wt-owner-feature");
    const project = addProject("wt-owner", realpathSync(repo));
    const existing = insertSession({
      id: "already-there",
      cwd: repo,
      projectId: project.id,
    });

    mocks.getMainRepoPath.mockImplementation(async () => realpathSync(repo));
    mocks.listWorktrees.mockResolvedValue([
      { path: wt, branch: "feature/owned", head: "b".repeat(40) },
    ]);

    const res = await postSession({
      name: "Bound attach",
      projectId: project.id,
      useWorktree: true,
      existingWorktreePath: wt,
      useTmux: false,
    });
    expect(res.status).toBe(201);
    const session = ((await res.json()) as { session: Session }).session;
    expect(session.project_id).toBe(project.id);
    expect(session.worktree_path).toBe(wt);
    expect(session.working_directory).toBe(wt);
    expect(projectCount()).toBe(1);

    // Attaching a worktree never touched the pre-existing session's cwd or root.
    expect(getSessionRow("already-there").working_directory).toBe(
      existing.working_directory
    );
    expect(getProject(project.id)?.directory).toBe(project.directory);
    expect(existsSync(wt)).toBe(true);
  });
});
