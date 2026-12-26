/**
 * Worktree removal & ownership acceptance tests (real git, real filesystem,
 * in-memory Stoa DB, temp HOME).
 *
 * Every Stoa worktree path used here lives under a per-suite temp HOME's
 * `.stoa/worktrees`, and every source repository lives inside a per-test temp
 * directory. Nothing touches the developer's real `~/.stoa/worktrees` or any
 * real repository. All git calls use structured `execFileSync` argv (never shell
 * strings). Cross-platform junctions (`junction` on Windows, `dir` symlink
 * elsewhere — neither needs admin privileges) exercise realpath escape safety.
 *
 * Removal outcomes are reported by routes (`res.ok`) or `deleteWorktree`
 * (resolves vs rejects); refusal tests assert BOTH that removal was refused and
 * that the directory, file contents, and git branch survived. Safety-fence
 * refusals are tested WITH a valid confirmation envelope so a test can never
 * pass vacuously on the confirmation check alone.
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
import { execFileSync } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";

function acceptanceIt(
  name: string,
  fn: () => unknown | Promise<unknown>,
  timeout = 30_000
): void {
  it(name, fn, timeout);
}

const holder = vi.hoisted(() => ({
  db: null as unknown as InstanceType<typeof Database>,
  backgroundTasks: [] as Array<Promise<unknown>>,
  projectDirs: new Map<string, string>(),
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

// Self-contained project records (with both working_directory and directory
// spellings) so concurrent project-table refactors cannot break worktree tests.
vi.mock("@/lib/projects", async () => {
  const nodePath = await import("node:path");
  const projectFor = (id: string) => {
    const dir = holder.projectDirs.get(id);
    if (!dir) return undefined;
    return {
      id,
      name: id,
      directory: dir,
      created_at: "",
      updated_at: "",
    };
  };
  return {
    getProject: (id: string) => projectFor(id),
    getAllProjects: () =>
      Array.from(holder.projectDirs.keys()).map(projectFor).filter(Boolean),
    ensureProjectForDirectory: (opts: { directory: string }) => {
      const id = `proj_${nodePath.basename(opts.directory)}`;
      holder.projectDirs.set(id, opts.directory);
      return { project: projectFor(id), created: true };
    },
    canonicalFolderPath: (p: string) => nodePath.resolve(p),
    isRegistrableFolder: () => true,
  };
});

// Capture background cleanup so tests can deterministically await it before
// asserting on disk state or removing temp fixtures (never fire-and-forget).
vi.mock("@/lib/async-operations", () => ({
  runInBackground: (task: () => Promise<unknown>) => {
    const p = Promise.resolve()
      .then(task)
      .catch(() => undefined);
    holder.backgroundTasks.push(p);
  },
  runManyInBackground: (tasks: Array<() => Promise<unknown>>) => {
    for (const task of tasks) {
      const p = Promise.resolve()
        .then(task)
        .catch(() => undefined);
      holder.backgroundTasks.push(p);
    }
  },
}));

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({ kill: async () => undefined }),
}));

vi.mock("@/lib/prompt-queue", () => ({ clearQueue: () => undefined }));

interface SessionRow {
  id: string;
  working_directory: string;
  worktree_path: string | null;
  branch_name: string | null;
  project_id: string | null;
}

interface WorktreeListRow {
  path: string;
  branch: string;
  attached: boolean;
  sessionId: string | null;
  dirty: boolean;
}

let wtLib: typeof import("@/lib/worktrees");
let sessionsPost: typeof import("@/app/api/sessions/route").POST;
let sessionDelete: typeof import("@/app/api/sessions/[id]/route").DELETE;
let worktreesApi: typeof import("@/app/api/worktrees/route");
let dbQueries: typeof import("@/lib/db").queries;

let rootBase = "";
let fakeHome = "";
let caseRoot = "";
let worktreesDir = "";

const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;

function req(url: string, method: string, body?: unknown): NextRequest {
  return new Request(url, {
    method,
    ...(body !== undefined
      ? {
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        }
      : {}),
  }) as unknown as NextRequest;
}

/** Structured argv git runner — no shell strings, pipes, or redirects. */
function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  }).trim();
}

function norm(p: string): string {
  return wtLib.normalizeWorktreePath(p);
}

function samePath(a: string, b: string): boolean {
  return norm(a) === norm(b);
}

function isStrictlyInside(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

async function rmDir(p: string): Promise<void> {
  await fs.promises.rm(p, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
}

async function drainBackground(): Promise<void> {
  for (
    let round = 0;
    round < 20 && holder.backgroundTasks.length > 0;
    round++
  ) {
    const batch = holder.backgroundTasks.splice(0);
    await Promise.allSettled(batch);
  }
}

/** A real git repo with `main`, local user config, and a committed .gitignore. */
function makeRepo(name: string): string {
  const repoPath = path.join(caseRoot, "src", name);
  fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
  git(repoPath, ["init", "-b", "main"]);
  git(repoPath, ["config", "user.name", "Stoa Acceptance"]);
  git(repoPath, ["config", "user.email", "stoa-acceptance@example.invalid"]);
  git(repoPath, ["config", "commit.gpgsign", "false"]);
  git(repoPath, ["config", "tag.gpgsign", "false"]);
  git(repoPath, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(repoPath, "README.md"), "initial readme\n");
  fs.writeFileSync(
    path.join(repoPath, ".gitignore"),
    ".env\nnode_modules/\nignored-cache/\n"
  );
  fs.writeFileSync(
    path.join(repoPath, "src", "keep.ts"),
    "export const keep = true;\n"
  );
  git(repoPath, ["add", "."]);
  git(repoPath, ["commit", "-m", "initial commit"]);
  return repoPath;
}

function registerProject(repoPath: string, id: string): void {
  holder.projectDirs.set(id, repoPath);
  // Keep an actual projects row so sessions.project_id FK is satisfied.
  dbQueries.createProject(holder.db).run(id, path.basename(repoPath), repoPath);
}

async function makeWorktree(
  repoPath: string,
  featureName: string
): Promise<{ worktreePath: string; branchName: string }> {
  const info = await wtLib.createWorktree({
    projectPath: repoPath,
    featureName,
    baseBranch: "main",
  });
  expect(fs.existsSync(info.worktreePath)).toBe(true);
  expect(isStrictlyInside(info.worktreePath, worktreesDir)).toBe(true);
  return { worktreePath: info.worktreePath, branchName: info.branchName };
}

function getSessionRow(id: string): SessionRow | undefined {
  return holder.db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as
    SessionRow | undefined;
}

function insertSession(opts: {
  id: string;
  workingDirectory: string;
  projectId?: string | null;
  worktreePath?: string | null;
  branchName?: string | null;
}): void {
  dbQueries
    .createSession(holder.db)
    .run(
      opts.id,
      opts.id,
      `claude-${opts.id}`,
      opts.workingDirectory,
      "claude",
      "sonnet",
      0,
      "prompt",
      opts.projectId ?? null,
      null,
      opts.worktreePath ?? null,
      opts.branchName ?? null,
      null,
      null,
      null,
      null,
      null
    );
}

function deleteWorktreeHttp(body: unknown): Promise<Response> {
  return worktreesApi.DELETE(
    req("http://stoa.local/api/worktrees", "DELETE", body)
  );
}

async function listWorktreesHttp(): Promise<WorktreeListRow[]> {
  const res = await worktreesApi.GET();
  expect(res.status).toBe(200);
  const body = (await res.json()) as { worktrees: WorktreeListRow[] };
  return body.worktrees;
}

async function deleteSessionHttp(id: string): Promise<Response> {
  const res = await sessionDelete(
    req(`http://stoa.local/api/sessions/${id}`, "DELETE"),
    { params: Promise.resolve({ id }) }
  );
  await drainBackground();
  return res;
}

function branchExistsAt(repoPath: string, branch: string): boolean {
  return git(repoPath, ["branch", "--list", branch]).trim().length > 0;
}

function registeredWorktreePaths(repoPath: string): string[] {
  const porcelain = git(repoPath, ["worktree", "list", "--porcelain"]);
  return porcelain
    .split("\n")
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim());
}

function makeJunction(target: string, linkPath: string): void {
  fs.symlinkSync(
    fs.realpathSync(target),
    linkPath,
    process.platform === "win32" ? "junction" : "dir"
  );
}

beforeAll(async () => {
  rootBase = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "stoa-wt-accept-"))
  );
  fakeHome = path.join(rootBase, "home");
  fs.mkdirSync(fakeHome, { recursive: true });
  // Must happen BEFORE importing lib/worktrees: WORKTREES_DIR is computed from
  // os.homedir() once at module load.
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;

  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  createSchema(database);
  holder.db = database;

  wtLib = await import("@/lib/worktrees");
  dbQueries = (await import("@/lib/db")).queries;
  sessionsPost = (await import("@/app/api/sessions/route")).POST;
  sessionDelete = (await import("@/app/api/sessions/[id]/route")).DELETE;
  worktreesApi = await import("@/app/api/worktrees/route");

  // Hard guard: never run destructive removal tests against the real home.
  worktreesDir = path.resolve(wtLib.getWorktreesDir());
  const expected = path.resolve(fakeHome, ".stoa", "worktrees");
  if (worktreesDir !== expected) {
    throw new Error(
      `Refusing to run worktree removal tests outside temp home: ${worktreesDir} !== ${expected}`
    );
  }
}, 60_000);

afterAll(async () => {
  await drainBackground();
  try {
    holder.db.close();
  } catch {
    // already closed
  }
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;

  if (rootBase) {
    await rmDir(rootBase).catch(() => undefined);
  }
}, 60_000);

beforeEach(async () => {
  caseRoot = fs.realpathSync(fs.mkdtempSync(path.join(rootBase, "case-")));
  await rmDir(worktreesDir).catch(() => undefined);
  fs.mkdirSync(worktreesDir, { recursive: true });
  holder.projectDirs.clear();
  holder.db.exec(
    "DELETE FROM session_deletion_tombstones; DELETE FROM sessions; DELETE FROM worktrees; DELETE FROM projects;"
  );
  holder.backgroundTasks.length = 0;
}, 30_000);

afterEach(async () => {
  await drainBackground();
  await rmDir(caseRoot).catch(() => undefined);
  await rmDir(worktreesDir).catch(() => undefined);
}, 30_000);

// ---------------------------------------------------------------------------
// 1. Create & attach association
// ---------------------------------------------------------------------------

describe("worktree association on create and attach", () => {
  acceptanceIt(
    "POST create with useWorktree creates a Stoa worktree associated with the session and repo",
    async () => {
      const repo = makeRepo("alpha");
      registerProject(repo, "proj-alpha");

      const res = await sessionsPost(
        req("http://stoa.local/api/sessions", "POST", {
          name: "Build login",
          projectId: "proj-alpha",
          workingDirectory: repo,
          useWorktree: true,
          featureName: "assoc-create-login",
          baseBranch: "main",
          useTmux: false,
        })
      );
      expect(res.status).toBe(201);
      const { session } = (await res.json()) as { session: SessionRow };
      await drainBackground();

      expect(session.worktree_path).toBeTruthy();
      const wt = session.worktree_path as string;
      expect(samePath(session.working_directory, wt)).toBe(true);
      expect(wtLib.isStoaWorktree(wt)).toBe(true);
      expect(isStrictlyInside(wt, worktreesDir)).toBe(true);
      expect(fs.existsSync(wt)).toBe(true);
      expect(session.branch_name).toBeTruthy();
      expect(session.branch_name).not.toBe("main");
      expect(session.project_id).toBe("proj-alpha");

      const registered = await wtLib.listWorktrees(repo);
      expect(registered.some((w) => samePath(w.path, wt))).toBe(true);
      expect(norm((await wtLib.getMainRepoPath(wt)) ?? "")).toBe(norm(repo));

      // The source checkout stays untouched on main.
      expect(git(repo, ["rev-parse", "--abbrev-ref", "HEAD"])).toBe("main");
      expect(git(repo, ["status", "--porcelain"])).toBe("");

      // GET /api/worktrees sees it as owned by THIS session (not an orphan).
      const rows = await listWorktreesHttp();
      const row = rows.find((r) => samePath(r.path, wt));
      expect(row).toBeDefined();
      expect(row?.attached).toBe(true);
      expect(row?.sessionId).toBe(session.id);
    }
  );

  acceptanceIt(
    "attaching an existing orphan worktree associates it and blocks reclaim while attached",
    async () => {
      const repo = makeRepo("alpha");
      registerProject(repo, "proj-alpha");
      const orphan = await makeWorktree(repo, "assoc-recover-orphan");

      const beforeRows = await listWorktreesHttp();
      expect(
        beforeRows.find((r) => samePath(r.path, orphan.worktreePath))?.attached
      ).toBe(false);

      const attachRes = await sessionsPost(
        req("http://stoa.local/api/sessions", "POST", {
          name: "Recover",
          projectId: "proj-alpha",
          workingDirectory: orphan.worktreePath,
          useWorktree: true,
          existingWorktreePath: orphan.worktreePath,
          existingWorktreeBranch: "feature/client-spoofed",
          useTmux: false,
        })
      );
      expect(attachRes.status).toBe(201);
      const { session } = (await attachRes.json()) as { session: SessionRow };
      await drainBackground();

      expect(
        samePath(session.worktree_path as string, orphan.worktreePath)
      ).toBe(true);
      expect(samePath(session.working_directory, orphan.worktreePath)).toBe(
        true
      );
      // Branch comes from git, never client metadata.
      expect(session.branch_name).toBe(orphan.branchName);

      const afterRows = await listWorktreesHttp();
      const row = afterRows.find((r) => samePath(r.path, orphan.worktreePath));
      expect(row?.attached).toBe(true);
      expect(row?.sessionId).toBe(session.id);

      // Reclaim must refuse while attached — even with explicit confirmation.
      const reclaim = await deleteWorktreeHttp({
        path: orphan.worktreePath,
        confirm: true,
        confirmation: orphan.worktreePath,
      });
      expect(reclaim.ok).toBe(false);
      expect(fs.existsSync(orphan.worktreePath)).toBe(true);
      expect(branchExistsAt(repo, orphan.branchName)).toBe(true);
    }
  );

  acceptanceIt(
    "reclaim refuses when a session owns the worktree via worktree_path even if its cwd moved elsewhere",
    async () => {
      const repo = makeRepo("alpha");
      registerProject(repo, "proj-alpha");
      const wt = await makeWorktree(repo, "assoc-worktree-path-owner");

      // Session cwd is the repo root (e.g. user changed directory via PATCH), but
      // the session is still bound to the worktree via worktree_path.
      insertSession({
        id: "sess-bound-wt",
        workingDirectory: repo,
        projectId: "proj-alpha",
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
      });

      const res = await deleteWorktreeHttp({
        path: wt.worktreePath,
        confirm: true,
        confirmation: wt.worktreePath,
      });
      expect(res.ok).toBe(false);
      expect(fs.existsSync(wt.worktreePath)).toBe(true);
    }
  );

  acceptanceIt(
    "reclaim refuses a worktree when another live session works in a subdirectory of it",
    async () => {
      const repo = makeRepo("alpha");
      registerProject(repo, "proj-alpha");
      const wt = await makeWorktree(repo, "assoc-subdir-owner");
      const subdir = path.join(wt.worktreePath, "src");

      insertSession({
        id: "sess-subdir",
        workingDirectory: subdir,
        projectId: "proj-alpha",
        worktreePath: wt.worktreePath,
      });

      const res = await deleteWorktreeHttp({
        path: wt.worktreePath,
        confirm: true,
        confirmation: wt.worktreePath,
      });
      expect(res.ok).toBe(false);
      expect(fs.existsSync(subdir)).toBe(true);
    }
  );

  acceptanceIt(
    "refuses to attach a Stoa-rooted worktree that belongs to a different repository",
    async () => {
      const repoA = makeRepo("alpha");
      const repoB = makeRepo("beta");
      registerProject(repoA, "proj-alpha");
      registerProject(repoB, "proj-beta");
      const wtB = await makeWorktree(repoB, "assoc-foreign-wt");

      const res = await sessionsPost(
        req("http://stoa.local/api/sessions", "POST", {
          name: "Cross repo steal",
          projectId: "proj-alpha",
          workingDirectory: wtB.worktreePath,
          useWorktree: true,
          existingWorktreePath: wtB.worktreePath,
          useTmux: false,
        })
      );
      await drainBackground();

      expect(res.status).toBe(403);
      expect(
        holder.db.prepare("SELECT COUNT(*) n FROM sessions").get()
      ).toMatchObject({ n: 0 });
      expect(fs.existsSync(wtB.worktreePath)).toBe(true);
      expect(branchExistsAt(repoB, wtB.branchName)).toBe(true);
      const rows = await listWorktreesHttp();
      expect(
        rows.find((r) => samePath(r.path, wtB.worktreePath))?.attached
      ).toBe(false);
    }
  );

  acceptanceIt(
    "never escapes the Stoa worktrees dir for hostile or empty feature names",
    async () => {
      const repo = makeRepo("alpha");
      registerProject(repo, "proj-alpha");
      const dotStoaDir = path.join(fakeHome, ".stoa");

      for (const featureName of [
        "../../evil",
        "..\\..\\evil-win",
        "sub/dir",
        "###",
        "",
      ]) {
        let createdPath: string | null = null;
        try {
          const info = await wtLib.createWorktree({
            projectPath: repo,
            featureName,
            baseBranch: "main",
          });
          createdPath = info.worktreePath;
        } catch {
          // Invalid branch names may legitimately be rejected by git.
        }
        if (createdPath) {
          const real = fs.realpathSync(createdPath);
          expect(isStrictlyInside(real, fs.realpathSync(worktreesDir))).toBe(
            true
          );
          expect(createdPath).not.toContain("..");
        }
      }

      // POST session create with an unslugifiable feature name fails cleanly (400).
      const badPost = await sessionsPost(
        req("http://stoa.local/api/sessions", "POST", {
          name: "Hostile feature",
          projectId: "proj-alpha",
          workingDirectory: repo,
          useWorktree: true,
          featureName: "###",
          baseBranch: "main",
          useTmux: false,
        })
      );
      await drainBackground();
      expect(badPost.status).toBe(400);
      expect(
        holder.db.prepare("SELECT COUNT(*) n FROM sessions").get()
      ).toMatchObject({ n: 0 });

      // Nothing escaped into fakeHome or the parent .stoa dir (only worktrees/).
      expect(fs.readdirSync(fakeHome).sort()).toEqual([".stoa"]);
      expect(fs.readdirSync(dotStoaDir).sort()).toEqual(["worktrees"]);
      // Source checkout remains clean and intact.
      expect(git(repo, ["status", "--porcelain"])).toBe("");
      expect(fs.existsSync(path.join(repo, ".git"))).toBe(true);
    },
    60_000
  );
});

// ---------------------------------------------------------------------------
// 2. Explicit targeted removal & confirmation
// ---------------------------------------------------------------------------

describe("explicit targeted removal and confirmation", () => {
  acceptanceIt(
    "removes ONLY the confirmed target worktree, leaving siblings, parent dir, and source repo untouched",
    async () => {
      const repo = makeRepo("alpha");
      registerProject(repo, "proj-alpha");
      const target = await makeWorktree(repo, "target-remove-a");
      const sibling = await makeWorktree(repo, "sibling-keep-b");
      const siblingNote = path.join(sibling.worktreePath, "note-untracked.txt");
      // Untracked marker inside the sibling makes accidental sibling cleanup obvious.
      fs.writeFileSync(siblingNote, "sibling marker\n");

      const res = await deleteWorktreeHttp({
        path: target.worktreePath,
        confirm: true,
        confirmation: target.worktreePath,
      });
      expect(res.ok).toBe(true);

      expect(fs.existsSync(target.worktreePath)).toBe(false);
      // Git registration cleaned up too (not just rm'd folder).
      expect(
        registeredWorktreePaths(repo).some((p) =>
          samePath(p, target.worktreePath)
        )
      ).toBe(false);
      expect(
        (await wtLib.listWorktrees(repo)).some((w) =>
          samePath(w.path, target.worktreePath)
        )
      ).toBe(false);

      // Sibling worktree + its contents + registration untouched.
      expect(fs.existsSync(siblingNote)).toBe(true);
      expect(branchExistsAt(repo, sibling.branchName)).toBe(true);
      expect(
        registeredWorktreePaths(repo).some((p) =>
          samePath(p, sibling.worktreePath)
        )
      ).toBe(true);

      // Source checkout and the worktrees parent directory both survive.
      expect(fs.existsSync(repo)).toBe(true);
      expect(fs.existsSync(path.join(repo, ".git"))).toBe(true);
      expect(fs.existsSync(path.join(repo, "README.md"))).toBe(true);
      expect(branchExistsAt(repo, "main")).toBe(true);
      expect(fs.existsSync(worktreesDir)).toBe(true);
      expect(fs.existsSync(fakeHome)).toBe(true);

      // Sibling (with untracked marker) still listed, target no longer listed.
      const rows = await listWorktreesHttp();
      expect(rows.some((r) => samePath(r.path, target.worktreePath))).toBe(
        false
      );
      expect(rows.some((r) => samePath(r.path, sibling.worktreePath))).toBe(
        true
      );
    }
  );

  acceptanceIt(
    "refuses removal with no confirmation fields (route and service)",
    async () => {
      const repo = makeRepo("alpha");
      const target = await makeWorktree(repo, "no-confirm-wt");

      const res = await deleteWorktreeHttp({ path: target.worktreePath });
      expect(res.ok).toBe(false);
      expect(fs.existsSync(target.worktreePath)).toBe(true);
      expect(fs.existsSync(path.join(target.worktreePath, "README.md"))).toBe(
        true
      );
      expect(branchExistsAt(repo, target.branchName)).toBe(true);

      // Legacy 3-arg service call without confirmation envelope is refused too.
      await expect(
        wtLib.deleteWorktree(target.worktreePath, repo, true)
      ).rejects.toThrow();
      await expect(
        wtLib.deleteWorktree(target.worktreePath, repo, true, {
          confirm: true,
          confirmation: target.worktreePath.toUpperCase(),
        })
      ).rejects.toThrow();
      expect(fs.existsSync(target.worktreePath)).toBe(true);
    }
  );

  acceptanceIt("refuses removal with confirm:false", async () => {
    const repo = makeRepo("alpha");
    const target = await makeWorktree(repo, "false-confirm-wt");

    const res = await deleteWorktreeHttp({
      path: target.worktreePath,
      confirm: false,
      confirmation: target.worktreePath,
    });
    expect(res.ok).toBe(false);
    expect(fs.existsSync(target.worktreePath)).toBe(true);
  });

  acceptanceIt(
    "refuses confirmation naming a different worktree and leaves both intact",
    async () => {
      const repo = makeRepo("alpha");
      const target = await makeWorktree(repo, "confirm-mismatch-a");
      const other = await makeWorktree(repo, "confirm-mismatch-b");

      const res = await deleteWorktreeHttp({
        path: target.worktreePath,
        confirm: true,
        confirmation: other.worktreePath,
      });
      expect(res.ok).toBe(false);

      await expect(
        wtLib.deleteWorktree(target.worktreePath, repo, true, {
          confirm: true,
          confirmation: other.worktreePath,
        })
      ).rejects.toThrow();

      expect(fs.existsSync(target.worktreePath)).toBe(true);
      expect(fs.existsSync(other.worktreePath)).toBe(true);
    }
  );

  acceptanceIt(
    "refuses missing, blank, or non-string paths without deleting anything",
    async () => {
      const repo = makeRepo("alpha");
      const survivor = await makeWorktree(repo, "survivor-malformed");

      const bodies: unknown[] = [
        {},
        { path: "" },
        { path: "   " },
        { path: 42 },
        { path: null },
        { path: ["a"] },
        { path: { toString: "x" } },
      ];
      for (const body of bodies) {
        const res = await deleteWorktreeHttp(body);
        expect(res.ok).toBe(false);
      }

      // NUL-bearing paths cannot name a real on-disk directory; they must never
      // cause any other directory (the worktrees root or a real worktree) to go.
      const nulRes = await deleteWorktreeHttp({
        path: survivor.worktreePath + "\0suffix",
        confirm: true,
        confirmation: survivor.worktreePath + "\0suffix",
      });
      expect(nulRes.ok).toBe(false);

      expect(fs.existsSync(survivor.worktreePath)).toBe(true);
      expect(fs.existsSync(worktreesDir)).toBe(true);
    }
  );

  acceptanceIt(
    "refuses sibling-prefix paths, the worktrees root itself, and traversal out of it",
    async () => {
      makeRepo("alpha");
      const evilSibling = worktreesDir + "-evil";
      fs.mkdirSync(evilSibling, { recursive: true });
      const evilFile = path.join(evilSibling, "keep.txt");
      fs.writeFileSync(evilFile, "outside root\n");

      const targets = [
        evilSibling,
        path.join(evilSibling, "keep.txt"),
        worktreesDir,
        path.join(worktreesDir, ".."),
        path.join(worktreesDir, "..", ".."),
        fakeHome,
        path.parse(worktreesDir).root,
      ];
      for (const target of targets) {
        const res = await deleteWorktreeHttp({
          path: target,
          confirm: true,
          confirmation: target,
        });
        expect(res.ok).toBe(false);
      }

      expect(fs.readFileSync(evilFile, "utf8")).toBe("outside root\n");
      expect(fs.existsSync(worktreesDir)).toBe(true);
      expect(fs.existsSync(fakeHome)).toBe(true);
    }
  );

  acceptanceIt(
    "deleteWorktree service removes a clean linked worktree while keeping clean siblings",
    async () => {
      const repo = makeRepo("alpha");
      const a = await makeWorktree(repo, "svc-clean-a");
      const b = await makeWorktree(repo, "svc-clean-b");

      await wtLib.deleteWorktree(a.worktreePath, repo, true, {
        confirm: true,
        confirmation: a.worktreePath,
      });

      expect(fs.existsSync(a.worktreePath)).toBe(false);
      expect(
        registeredWorktreePaths(repo).some((p) => samePath(p, a.worktreePath))
      ).toBe(false);
      expect(fs.existsSync(b.worktreePath)).toBe(true);
      expect(fs.existsSync(path.join(repo, "README.md"))).toBe(true);
      expect(branchExistsAt(repo, "main")).toBe(true);
    }
  );
});

// ---------------------------------------------------------------------------
// 3. Refusal matrix across route + service (all given valid confirmation!)
// ---------------------------------------------------------------------------

type RemovalAttempt = (
  worktreePath: string,
  projectPath: string
) => Promise<boolean>; // resolves true iff removal reported success

const REMOVAL_VECTORS: Array<{ label: string; attempt: RemovalAttempt }> = [
  {
    label: "reclaim route (confirmed)",
    attempt: async (worktreePath) => {
      const res = await deleteWorktreeHttp({
        path: worktreePath,
        confirm: true,
        confirmation: worktreePath,
      });
      return res.ok;
    },
  },
  {
    label: "deleteWorktree service (confirmed)",
    attempt: async (worktreePath, projectPath) => {
      try {
        await wtLib.deleteWorktree(worktreePath, projectPath, true, {
          confirm: true,
          confirmation: worktreePath,
        });
        return true;
      } catch {
        return false;
      }
    },
  },
];

describe.each(REMOVAL_VECTORS)(
  "worktree removal safety — $label",
  ({ attempt }) => {
    acceptanceIt(
      "refuses dirty worktrees (unstaged tracked edit) and preserves content",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "dirty-unstaged");
        const file = path.join(wt.worktreePath, "README.md");
        fs.writeFileSync(file, "uncommitted user work\n");

        const removed = await attempt(wt.worktreePath, repo);

        expect(removed).toBe(false);
        expect(fs.existsSync(file)).toBe(true);
        expect(fs.readFileSync(file, "utf8")).toBe("uncommitted user work\n");
        expect(branchExistsAt(repo, wt.branchName)).toBe(true);
      }
    );

    acceptanceIt(
      "refuses dirty worktrees (staged tracked edit) and preserves index + content",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "dirty-staged");
        const file = path.join(wt.worktreePath, "README.md");
        fs.writeFileSync(file, "staged work\n");
        git(wt.worktreePath, ["add", "README.md"]);

        const removed = await attempt(wt.worktreePath, repo);

        expect(removed).toBe(false);
        expect(fs.readFileSync(file, "utf8")).toBe("staged work\n");
        expect(git(wt.worktreePath, ["diff", "--cached", "--name-only"])).toBe(
          "README.md"
        );
      }
    );

    acceptanceIt(
      "refuses worktrees with untracked files and preserves them",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "untracked-files");
        const untracked = path.join(wt.worktreePath, "notes-scratch.txt");
        fs.writeFileSync(untracked, "untracked draft\n");

        const removed = await attempt(wt.worktreePath, repo);

        expect(removed).toBe(false);
        expect(fs.readFileSync(untracked, "utf8")).toBe("untracked draft\n");
      }
    );

    acceptanceIt(
      "refuses worktrees with ONLY ignored files (.env, node_modules) and preserves them",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "ignored-only");
        // Sanity: ordinary porcelain status reports clean, hiding ignored files.
        expect(git(wt.worktreePath, ["status", "--porcelain"])).toBe("");

        const envFile = path.join(wt.worktreePath, ".env");
        const moduleFile = path.join(
          wt.worktreePath,
          "node_modules",
          "some-dep",
          "index.js"
        );
        fs.mkdirSync(path.dirname(moduleFile), { recursive: true });
        fs.writeFileSync(envFile, "API_KEY=super-secret-local-value\n");
        fs.writeFileSync(moduleFile, "module.exports = {};\n");

        const removed = await attempt(wt.worktreePath, repo);

        expect(removed).toBe(false);
        expect(fs.readFileSync(envFile, "utf8")).toBe(
          "API_KEY=super-secret-local-value\n"
        );
        expect(fs.existsSync(moduleFile)).toBe(true);
      }
    );

    acceptanceIt(
      "refuses worktrees containing a nested git repository and preserves its objects/files",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "nested-repo");
        const nested = path.join(wt.worktreePath, "embedded-vendor-repo");
        fs.mkdirSync(nested, { recursive: true });
        git(nested, ["init", "-b", "main"]);
        git(nested, ["config", "user.name", "Nested"]);
        git(nested, ["config", "user.email", "nested@example.invalid"]);
        git(nested, ["config", "commit.gpgsign", "false"]);
        fs.writeFileSync(path.join(nested, "payload.txt"), "nested precious\n");
        git(nested, ["add", "payload.txt"]);
        git(nested, ["commit", "-m", "nested history"]);
        fs.writeFileSync(path.join(nested, "uncommitted.txt"), "wip\n");

        const removed = await attempt(wt.worktreePath, repo);

        expect(removed).toBe(false);
        expect(fs.existsSync(path.join(nested, ".git"))).toBe(true);
        expect(fs.readFileSync(path.join(nested, "payload.txt"), "utf8")).toBe(
          "nested precious\n"
        );
        expect(
          fs.readFileSync(path.join(nested, "uncommitted.txt"), "utf8")
        ).toBe("wip\n");
      }
    );

    acceptanceIt(
      "refuses worktrees with unmerged/ahead commits on a clean branch and preserves the commits",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "unmerged-ahead");
        fs.writeFileSync(
          path.join(wt.worktreePath, "feature-only.txt"),
          "committed only in this worktree\n"
        );
        git(wt.worktreePath, ["add", "feature-only.txt"]);
        git(wt.worktreePath, ["commit", "-m", "unmerged feature work"]);
        const wtHead = git(wt.worktreePath, ["rev-parse", "HEAD"]);
        // Worktree status is clean; only the branch ref is ahead of main.
        expect(git(wt.worktreePath, ["status", "--porcelain"])).toBe("");

        const removed = await attempt(wt.worktreePath, repo);

        expect(removed).toBe(false);
        expect(git(wt.worktreePath, ["rev-parse", "HEAD"])).toBe(wtHead);
        expect(
          fs.readFileSync(
            path.join(wt.worktreePath, "feature-only.txt"),
            "utf8"
          )
        ).toBe("committed only in this worktree\n");
        expect(branchExistsAt(repo, wt.branchName)).toBe(true);
      }
    );

    acceptanceIt(
      "refuses locked worktrees (`git worktree lock`) and preserves them",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "locked-wt");
        git(repo, ["worktree", "lock", wt.worktreePath]);

        const removed = await attempt(wt.worktreePath, repo);

        expect(removed).toBe(false);
        expect(fs.existsSync(wt.worktreePath)).toBe(true);
        expect(branchExistsAt(repo, wt.branchName)).toBe(true);
      }
    );

    acceptanceIt(
      "refuses detached-HEAD worktrees (uncertain branch ownership) and preserves them",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "detached-head");
        git(wt.worktreePath, ["checkout", "--detach", "HEAD"]);
        expect(git(wt.worktreePath, ["status", "--porcelain"])).toBe("");

        const removed = await attempt(wt.worktreePath, repo);

        expect(removed).toBe(false);
        expect(fs.existsSync(wt.worktreePath)).toBe(true);
        expect(fs.existsSync(path.join(wt.worktreePath, "README.md"))).toBe(
          true
        );
      }
    );

    acceptanceIt(
      "refuses an unowned plain directory sitting inside the worktrees root",
      async () => {
        const repo = makeRepo("alpha");
        const plainDir = path.join(worktreesDir, "user-manual-backup");
        fs.mkdirSync(plainDir, { recursive: true });
        const file = path.join(plainDir, "do-not-delete.txt");
        fs.writeFileSync(file, "manual backup\n");

        const removed = await attempt(plainDir, repo);

        expect(removed).toBe(false);
        expect(fs.readFileSync(file, "utf8")).toBe("manual backup\n");
      }
    );

    acceptanceIt(
      "refuses an uncertain worktree whose .git linkage was lost",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "broken-git-link");
        fs.renameSync(
          path.join(wt.worktreePath, ".git"),
          path.join(wt.worktreePath, ".git.bak")
        );

        const removed = await attempt(wt.worktreePath, repo);

        expect(removed).toBe(false);
        expect(fs.existsSync(wt.worktreePath)).toBe(true);
        expect(
          fs.readFileSync(path.join(wt.worktreePath, "README.md"), "utf8")
        ).toBe("initial readme\n");
      }
    );

    acceptanceIt(
      "refuses a junction/symlink under the Stoa root pointing to an external plain source folder",
      async () => {
        const repo = makeRepo("alpha");
        const external = path.join(caseRoot, "external-plain-source");
        fs.mkdirSync(external, { recursive: true });
        const precious = path.join(external, "precious.txt");
        fs.writeFileSync(precious, "irreplaceable source data\n");

        const linkPath = path.join(worktreesDir, "escape-link-plain");
        makeJunction(external, linkPath);

        const removed = await attempt(linkPath, repo);

        expect(removed).toBe(false);
        expect(fs.existsSync(external)).toBe(true);
        expect(fs.readFileSync(precious, "utf8")).toBe(
          "irreplaceable source data\n"
        );
      }
    );

    acceptanceIt(
      "refuses a junction/symlink under the Stoa root pointing to an external git checkout",
      async () => {
        const repo = makeRepo("alpha");
        const externalRepo = makeRepo("external-repo");
        fs.writeFileSync(
          path.join(externalRepo, "local-only.txt"),
          "local untracked state\n"
        );
        const headBefore = git(externalRepo, ["rev-parse", "HEAD"]);

        const linkPath = path.join(worktreesDir, "escape-link-git");
        makeJunction(externalRepo, linkPath);

        const removed = await attempt(linkPath, repo);

        expect(removed).toBe(false);
        expect(fs.existsSync(path.join(externalRepo, ".git"))).toBe(true);
        expect(
          fs.readFileSync(path.join(externalRepo, "README.md"), "utf8")
        ).toBe("initial readme\n");
        expect(
          fs.readFileSync(path.join(externalRepo, "local-only.txt"), "utf8")
        ).toBe("local untracked state\n");
        expect(git(externalRepo, ["rev-parse", "HEAD"])).toBe(headBefore);
      }
    );

    acceptanceIt(
      "refuses a path lexically under the Stoa root whose symlinked/junctioned ancestor escapes outside",
      async () => {
        const repo = makeRepo("alpha");
        const externalParent = path.join(caseRoot, "external-worktree-host");
        fs.mkdirSync(externalParent, { recursive: true });

        const realChildWt = path.join(externalParent, "child-worktree");
        git(repo, [
          "worktree",
          "add",
          "-b",
          "feature/escape-child",
          realChildWt,
          "refs/heads/main",
        ]);

        const linkDir = path.join(worktreesDir, "linked-parent-escape");
        makeJunction(externalParent, linkDir);
        const lexicalTarget = path.join(linkDir, "child-worktree");
        expect(wtLib.isStoaWorktree(lexicalTarget)).toBe(true);

        const removed = await attempt(lexicalTarget, repo);

        expect(removed).toBe(false);
        expect(fs.existsSync(realChildWt)).toBe(true);
        expect(
          fs.readFileSync(path.join(realChildWt, "README.md"), "utf8")
        ).toBe("initial readme\n");
        expect(branchExistsAt(repo, "feature/escape-child")).toBe(true);
      }
    );

    acceptanceIt(
      "never deletes the main source checkout even if passed directly as target",
      async () => {
        const repo = makeRepo("alpha");
        fs.writeFileSync(path.join(repo, "local-untracked.txt"), "keep me\n");
        const headBefore = git(repo, ["rev-parse", "HEAD"]);

        const removed = await attempt(repo, repo);

        expect(removed).toBe(false);
        expect(fs.existsSync(path.join(repo, ".git"))).toBe(true);
        expect(fs.readFileSync(path.join(repo, "README.md"), "utf8")).toBe(
          "initial readme\n"
        );
        expect(
          fs.readFileSync(path.join(repo, "local-untracked.txt"), "utf8")
        ).toBe("keep me\n");
        expect(git(repo, ["rev-parse", "HEAD"])).toBe(headBefore);
        expect(branchExistsAt(repo, "main")).toBe(true);
      }
    );
  }
);

// ---------------------------------------------------------------------------
// 4. Cross-repository ownership mismatch & session-delete source-folder safety
// ---------------------------------------------------------------------------

describe("cross-repository ownership and session deletion boundaries", () => {
  acceptanceIt(
    "deleteWorktree refuses a worktree owned by another repo when given a mismatched projectPath and never deletes branches there",
    async () => {
      const repoA = makeRepo("alpha");
      const repoB = makeRepo("beta");
      // Same feature slug -> identical `feature/shared-name` branch name in BOTH
      // repos. A buggy caller repo mismatch could force-delete A's branch.
      git(repoA, ["branch", "feature/shared-name", "main"]);
      const repoABranchSha = git(repoA, ["rev-parse", "feature/shared-name"]);
      const wtB = await makeWorktree(repoB, "shared-name");
      expect(wtB.branchName).toBe("feature/shared-name");

      let removed = false;
      try {
        await wtLib.deleteWorktree(wtB.worktreePath, repoA, true, {
          confirm: true,
          confirmation: wtB.worktreePath,
        });
        removed = true;
      } catch {
        removed = false;
      }

      expect(removed).toBe(false);
      expect(fs.existsSync(wtB.worktreePath)).toBe(true);
      expect(fs.existsSync(path.join(wtB.worktreePath, "README.md"))).toBe(
        true
      );
      expect(branchExistsAt(repoB, wtB.branchName)).toBe(true);
      expect(branchExistsAt(repoA, "feature/shared-name")).toBe(true);
      expect(git(repoA, ["rev-parse", "feature/shared-name"])).toBe(
        repoABranchSha
      );
    }
  );

  acceptanceIt(
    "session deletion never deletes worktrees of other sessions or the source checkout",
    async () => {
      const repo = makeRepo("alpha");
      registerProject(repo, "proj-alpha");

      const createRes = async (name: string, feature: string) => {
        const res = await sessionsPost(
          req("http://stoa.local/api/sessions", "POST", {
            name,
            projectId: "proj-alpha",
            workingDirectory: repo,
            useWorktree: true,
            featureName: feature,
            baseBranch: "main",
            useTmux: false,
          })
        );
        expect(res.status).toBe(201);
        const { session } = (await res.json()) as { session: SessionRow };
        await drainBackground();
        return session;
      };

      const s1 = await createRes("First", "sess-del-first");
      const s2 = await createRes("Second", "sess-del-second");
      const wt2 = s2.worktree_path as string;
      fs.writeFileSync(path.join(wt2, "s2-notes.txt"), "second session data\n");

      const delRes = await deleteSessionHttp(s1.id);
      expect(delRes.status).toBe(200);

      // Non-target session's worktree, its uncommitted files, and source repo survive.
      expect(fs.existsSync(wt2)).toBe(true);
      expect(fs.readFileSync(path.join(wt2, "s2-notes.txt"), "utf8")).toBe(
        "second session data\n"
      );
      expect(getSessionRow(s1.id)).toBeUndefined();
      expect(fs.existsSync(repo)).toBe(true);
      expect(fs.existsSync(path.join(repo, ".git"))).toBe(true);
      expect(fs.existsSync(path.join(repo, "src", "keep.ts"))).toBe(true);
      expect(branchExistsAt(repo, "main")).toBe(true);
      expect(getSessionRow(s2.id)).toBeDefined();
    }
  );

  acceptanceIt(
    "deleting a session sharing its worktree cwd with a 'Fresh start' session keeps the folder",
    async () => {
      const repo = makeRepo("alpha");
      const wt = await makeWorktree(repo, "shared-cwd-keep");
      fs.writeFileSync(
        path.join(wt.worktreePath, "wip.txt"),
        "shared uncommitted work\n"
      );

      insertSession({
        id: "sess-owner-a",
        workingDirectory: wt.worktreePath,
        worktreePath: wt.worktreePath,
        branchName: wt.branchName,
      });
      insertSession({
        id: "sess-fresh-b",
        workingDirectory: wt.worktreePath,
        worktreePath: null,
      });

      const res = await deleteSessionHttp("sess-owner-a");
      expect(res.status).toBe(200);

      expect(fs.existsSync(wt.worktreePath)).toBe(true);
      expect(
        fs.readFileSync(path.join(wt.worktreePath, "wip.txt"), "utf8")
      ).toBe("shared uncommitted work\n");
    }
  );

  acceptanceIt(
    "session deletion never deletes an arbitrary source folder or linked Stoa worktree even with mismatched links",
    async () => {
      const repo = makeRepo("alpha");
      // A real linked worktree under Stoa root paired with a session whose
      // working_directory is an unrelated source folder (legacy corrupt
      // workspace association is no longer a column; worktree_path alone must
      // never trigger worktree or folder deletion on session delete either).
      const childWt = await makeWorktree(repo, "workspace-child-real");
      const innocentSource = path.join(caseRoot, "innocent-source-folder");
      fs.mkdirSync(innocentSource, { recursive: true });
      fs.writeFileSync(
        path.join(innocentSource, "important.txt"),
        "never delete arbitrary source folders\n"
      );

      insertSession({
        id: "sess-corrupt-workspace",
        workingDirectory: innocentSource,
        worktreePath: childWt.worktreePath,
      });

      const res = await deleteSessionHttp("sess-corrupt-workspace");
      expect(res.status).toBe(200);

      // Neither the arbitrary source folder nor the worktree is deleted.
      expect(fs.existsSync(childWt.worktreePath)).toBe(true);
      expect(branchExistsAt(repo, childWt.branchName)).toBe(true);
      expect(fs.existsSync(innocentSource)).toBe(true);
      expect(
        fs.readFileSync(path.join(innocentSource, "important.txt"), "utf8")
      ).toBe("never delete arbitrary source folders\n");
    }
  );

  acceptanceIt(
    "session deletion with spoofed worktree_path pointing to source checkout never deletes the source checkout",
    async () => {
      const repo = makeRepo("alpha");
      insertSession({
        id: "sess-spoofed-wt",
        workingDirectory: path.join(repo, "src"),
        worktreePath: repo,
        branchName: "main",
      });

      const res = await deleteSessionHttp("sess-spoofed-wt");
      expect(res.status).toBe(200);

      expect(fs.existsSync(repo)).toBe(true);
      expect(fs.existsSync(path.join(repo, ".git"))).toBe(true);
      expect(fs.existsSync(path.join(repo, "src", "keep.ts"))).toBe(true);
      expect(branchExistsAt(repo, "main")).toBe(true);
    }
  );
});
