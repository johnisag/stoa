/**
 * Worktree removal & ownership acceptance tests (real git, real filesystem,
 * in-memory Stoa DB, temp HOME).
 *
 * Every Stoa worktree path used here lives under a per-suite temp HOME's
 * `.stoa/worktrees`, and every source repository lives inside a per-test temp
 * directory. Nothing touches the developer's real `~/.stoa/worktrees` or any
 * real repository. Git calls use structured argv (never shell strings).
 * Cross-platform junctions (`junction` on Windows, `dir` symlink elsewhere —
 * neither needs admin privileges) exercise realpath escape safety.
 *
 * Removal outcomes are reported by routes (`res.ok`) or `deleteWorktree`
 * (resolves vs rejects); refusal tests assert BOTH that removal was refused and
 * that the directory, file contents, and git branch survived. Safety-fence
 * refusals are tested WITH a valid confirmation envelope so a test can never
 * pass vacuously on the confirmation check alone.
 *
 * Performance notes (Windows git.exe process creation is ~110–180ms):
 * - One template git repo is built once in `beforeAll`; per-test repos are plain
 *   `fs.cpSync` copies (no absolute paths inside `.git`, so copies are fully
 *   independent and need zero fixture git spawns).
 * - Concurrent tests get fully isolated per-test DBs, project maps, background
 *   task queues, repo dirs, and uniquely named worktrees via `AsyncLocalStorage`.
 * - Fixture `makeWorktree` clones a pre-built real linked-worktree layout on disk
 *   (gitfile, admin dir, index, ref) and upserts the same `worktrees` row, with
 *   zero fixture git spawns; tests of creation itself still exercise
 *   `createWorktree`/`sessionsPost` directly.
 * - GET /api/worktrees scans the shared worktrees root: foreign sibling rows read
 *   branch/common-dir from git files on disk instead of spawning git with `cwd`
 *   inside another test's worktree (whose directory lock on Windows breaks that
 *   owner's concurrent `git worktree remove`). Own worktrees always run real git.
 * - Only the two tests touching exact `worktreesDir` parent entries share a tiny
 *   mutex so they never overlap each other, while running concurrently with all
 *   other tests.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { execFile } from "child_process";
import { promisify } from "util";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";
import { generateBranchName } from "@/lib/git";

interface TestContext {
  caseRoot: string;
  shortId: string;
  db: InstanceType<typeof Database>;
  projectDirs: Map<string, string>;
  backgroundTasks: Array<Promise<unknown>>;
}

const holder = vi.hoisted(() => {
  const { AsyncLocalStorage } = process.getBuiltinModule("node:async_hooks");
  type Store = {
    caseRoot: string;
    shortId: string;
    db: InstanceType<typeof Database>;
    projectDirs: Map<string, string>;
    backgroundTasks: Array<Promise<unknown>>;
  };
  const als = new AsyncLocalStorage<Store>();
  const fallback = {
    db: null as unknown as InstanceType<typeof Database>,
    projectDirs: new Map<string, string>(),
    backgroundTasks: [] as Array<Promise<unknown>>,
  };
  const current = (): Store | typeof fallback => als.getStore() ?? fallback;
  return {
    als,
    fallback,
    worktreesRoot: "",
    get shortId(): string {
      return als.getStore()?.shortId ?? "";
    },
    get db() {
      return current().db;
    },
    get projectDirs() {
      return current().projectDirs;
    },
    get backgroundTasks() {
      return current().backgroundTasks;
    },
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

// GET /api/worktrees scans EVERY sibling directory in the shared WORKTREES_DIR and
// runs branch/status/common-dir git commands with `cwd` set to each one. On Windows,
// a foreign git child whose cwd is inside a worktree holds a directory handle that
// makes a concurrent owner's `git worktree remove` fail with EPERM ("Permission
// denied"). For FOREIGN sibling worktrees only (never this test's own worktrees),
// serve branch and common-dir straight from git's on-disk gitfile/HEAD/commondir
// files and skip foreign dirty/ahead/behind counts (no test asserts another
// context's row metadata; own worktrees always run real git unchanged). This also
// eliminates hundreds of pointless git spawns from overlapping GET scans.
vi.mock("@/lib/git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git")>();
  const nodePath = await import("node:path");
  const nodeFs = await import("node:fs");

  const isForeignWorktree = (p: string): boolean => {
    const root = holder.worktreesRoot;
    const id = holder.shortId;
    if (!root || !id || !p) return false;
    const resolved = nodePath.resolve(p);
    return (
      nodePath.dirname(resolved) === nodePath.resolve(root) &&
      !nodePath.basename(resolved).includes(id)
    );
  };

  const adminDirOf = (wtPath: string): string | null => {
    try {
      const raw = nodeFs.readFileSync(nodePath.join(wtPath, ".git"), "utf8");
      const m = /^gitdir:\s*(.+)$/m.exec(raw);
      return m ? m[1].trim() : null;
    } catch {
      return null;
    }
  };

  const commonDirOf = (wtPath: string): string | null => {
    const adminDir = adminDirOf(wtPath);
    if (!adminDir) return null;
    try {
      const commondir = nodeFs
        .readFileSync(nodePath.join(adminDir, "commondir"), "utf8")
        .trim();
      return nodePath.resolve(adminDir, commondir);
    } catch {
      return null;
    }
  };

  return {
    ...actual,
    getCurrentBranch: async (dirPath: string): Promise<string> => {
      if (!isForeignWorktree(dirPath)) {
        return actual.getCurrentBranch(dirPath);
      }
      const adminDir = adminDirOf(dirPath);
      if (!adminDir) return "";
      try {
        const head = nodeFs
          .readFileSync(nodePath.join(adminDir, "HEAD"), "utf8")
          .trim();
        if (head.startsWith("ref:")) {
          return head
            .slice(4)
            .trim()
            .replace(/^refs\/heads\//, "");
        }
        return "HEAD";
      } catch {
        return "";
      }
    },
    getGitStatus: async (dirPath: string) => {
      if (!isForeignWorktree(dirPath)) {
        return actual.getGitStatus(dirPath);
      }
      return { staged: 0, unstaged: 0, untracked: 0, ahead: 0, behind: 0 };
    },
    runGit: async (
      cwd: string,
      args: string[],
      timeout: number
    ): Promise<{ stdout: string; stderr: string }> => {
      if (
        isForeignWorktree(cwd) &&
        args.length === 3 &&
        args[0] === "rev-parse" &&
        args[2] === "--git-common-dir"
      ) {
        const commonDir = commonDirOf(cwd);
        if (commonDir) return { stdout: commonDir + "\n", stderr: "" };
      }
      return actual.runGit(cwd, args, timeout);
    },
  };
});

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
let worktreesDir = "";
let templateRepoDir = "";
let templateAdminDir = "";
let templateWtPath = "";
let templateMainSha = "";
let wtAdminSeq = 0;
let testSeq = 0;

const execFileAsync = promisify(execFile);

const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const originalNoSystemGitConfig = process.env.GIT_CONFIG_NOSYSTEM;
const originalOptionalLocks = process.env.GIT_OPTIONAL_LOCKS;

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

/** Async structured argv git runner — never blocks the event loop for peers. */
async function gitAsync(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return String(stdout).trim();
}

function currentStore(): TestContext {
  const store = holder.als.getStore();
  if (!store) throw new Error("Expected an active per-test context");
  return store;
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

/** A real git repo copied from the once-built template (zero git spawns). */
function makeRepo(name: string): string {
  const store = currentStore();
  // Include shortId in the leaf name so projectName-derived Stoa worktree dir
  // names never collide between concurrent tests sharing WORKTREES_DIR.
  const repoPath = path.join(store.caseRoot, "src", `${name}-${store.shortId}`);
  fs.cpSync(templateRepoDir, repoPath, { recursive: true });
  return repoPath;
}

function registerProject(repoPath: string, id: string): void {
  holder.projectDirs.set(id, repoPath);
  // Keep an actual projects row so sessions.project_id FK is satisfied.
  dbQueries.createProject(holder.db).run(id, path.basename(repoPath), repoPath);
}

function cloneLinkedWorktreeAt(
  repoPath: string,
  worktreePath: string,
  branchName: string
): void {
  const adminDir = path.join(
    repoPath,
    ".git",
    "worktrees",
    `stoa-wt-${++wtAdminSeq}`
  );
  fs.cpSync(templateAdminDir, adminDir, { recursive: true });
  fs.cpSync(templateWtPath, worktreePath, { recursive: true });
  const fwd = (p: string) => p.replace(/\\/g, "/");
  const dotGit = path.join(worktreePath, ".git");
  fs.rmSync(dotGit, { force: true });
  fs.writeFileSync(dotGit, `gitdir: ${fwd(adminDir)}\n`);
  fs.rmSync(path.join(adminDir, "gitdir"), { force: true });
  fs.writeFileSync(
    path.join(adminDir, "gitdir"),
    `${fwd(path.join(worktreePath, ".git"))}\n`
  );
  fs.rmSync(path.join(adminDir, "HEAD"), { force: true });
  fs.writeFileSync(
    path.join(adminDir, "HEAD"),
    `ref: refs/heads/${branchName}\n`
  );
  const refFile = path.join(
    repoPath,
    ".git",
    ...`refs/heads/${branchName}`.split("/")
  );
  fs.mkdirSync(path.dirname(refFile), { recursive: true });
  fs.writeFileSync(refFile, `${templateMainSha}\n`);
}

function worktreeHeadSha(worktreePath: string): string {
  const dotGitContent = fs
    .readFileSync(path.join(worktreePath, ".git"), "utf8")
    .trim();
  const adminDir = dotGitContent.replace(/^gitdir:\s*/, "");
  const head = fs.readFileSync(path.join(adminDir, "HEAD"), "utf8").trim();
  if (!head.startsWith("ref:")) return head;
  const refName = head.slice(4).trim();
  const commonDir = path.resolve(
    adminDir,
    fs.readFileSync(path.join(adminDir, "commondir"), "utf8").trim()
  );
  try {
    const raw = fs
      .readFileSync(path.join(commonDir, ...refName.split("/")), "utf8")
      .trim();
    if (/^[0-9a-f]{40,64}$/i.test(raw)) return raw;
  } catch {
    // fall through
  }
  const packed = fs.readFileSync(path.join(commonDir, "packed-refs"), "utf8");
  for (const line of packed.split(/\r?\n/)) {
    if (!line || line.startsWith("#") || line.startsWith("^")) continue;
    const sp = line.indexOf(" ");
    if (sp > 0 && line.slice(sp + 1) === refName) return line.slice(0, sp);
  }
  throw new Error("Unresolved worktree HEAD ref: " + refName);
}

async function makeWorktree(
  repoPath: string,
  featureName: string
): Promise<{ worktreePath: string; branchName: string }> {
  // Fixture-only setup: clone a pre-built REAL linked worktree layout (index,
  // HEAD, admin dir) into this test's repo copy and write git's exact gitfile /
  // gitdir / branch-ref files. Zero git spawns (~25ms pure fs). Production
  // removal still runs real git worktree list / status / rev-parse / merge-base
  // and non-force git worktree remove. Creation scenarios call createWorktree /
  // sessionsPost directly.
  const branchName = generateBranchName(featureName);
  const worktreePath = path.resolve(
    wtLib.worktreePathForFeature(repoPath, featureName)
  );
  cloneLinkedWorktreeAt(repoPath, worktreePath, branchName);
  const record = wtLib.upsertWorktreeRecord({
    path: worktreePath,
    repositoryPath: path.resolve(repoPath),
    branchName,
    baseBranch: "main",
    owned: true,
  });
  expect(record.owned).toBe(1);
  expect(fs.existsSync(worktreePath)).toBe(true);
  expect(isStrictlyInside(worktreePath, worktreesDir)).toBe(true);
  return { worktreePath, branchName };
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

/** Read a git ref SHA directly from loose refs or packed-refs (no git spawn). */
function readRefSha(repoPath: string, refName: string): string | null {
  const dotGit = path.join(repoPath, ".git");
  try {
    const raw = fs
      .readFileSync(path.join(dotGit, ...refName.split("/")), "utf8")
      .trim();
    if (/^[0-9a-f]{40,64}$/i.test(raw)) return raw;
  } catch {
    // fall through to packed-refs
  }
  try {
    const packed = fs.readFileSync(path.join(dotGit, "packed-refs"), "utf8");
    for (const line of packed.split(/\r?\n/)) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const sp = line.indexOf(" ");
      if (sp > 0 && line.slice(sp + 1).trim() === refName) {
        return line.slice(0, sp);
      }
    }
  } catch {
    // no packed-refs file
  }
  return null;
}

function headSha(repoPath: string): string {
  const head = fs
    .readFileSync(path.join(repoPath, ".git", "HEAD"), "utf8")
    .trim();
  if (head.startsWith("ref:")) {
    const sha = readRefSha(repoPath, head.slice(4).trim());
    if (!sha) throw new Error(`Unresolved HEAD ref in ${repoPath}: ${head}`);
    return sha;
  }
  return head;
}

function branchExistsAt(repoPath: string, branch: string): boolean {
  return readRefSha(repoPath, `refs/heads/${branch}`) !== null;
}

async function registeredWorktreePaths(repoPath: string): Promise<string[]> {
  const porcelain = await gitAsync(repoPath, [
    "worktree",
    "list",
    "--porcelain",
  ]);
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

async function runInTestContext(
  fn: () => unknown | Promise<unknown>
): Promise<void> {
  const id = ++testSeq;
  const shortId = `c${id}x`;
  const ctxCaseRoot = fs.realpathSync(
    fs.mkdtempSync(path.join(rootBase, `case-${id}-`))
  );
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  createSchema(database);
  const ctx: TestContext = {
    caseRoot: ctxCaseRoot,
    shortId,
    db: database,
    projectDirs: new Map(),
    backgroundTasks: [],
  };
  try {
    await holder.als.run(ctx, fn);
  } finally {
    await holder.als.run(ctx, async () => {
      await drainBackground().catch(() => undefined);
      try {
        database.close();
      } catch {
        // already closed
      }
      const cleanups: Array<Promise<unknown>> = [rmDir(ctxCaseRoot)];
      try {
        for (const entry of fs.readdirSync(worktreesDir)) {
          if (entry.includes(shortId)) {
            cleanups.push(rmDir(path.join(worktreesDir, entry)));
          }
        }
      } catch {
        // worktreesDir listing is best-effort cleanup
      }
      await Promise.all(cleanups).catch(() => undefined);
    });
  }
}

function acceptanceIt(
  name: string,
  fn: () => unknown | Promise<unknown>,
  timeout = 30_000
): void {
  it.concurrent(name, () => runInTestContext(fn), timeout);
}

beforeAll(async () => {
  // Native realpath expands Windows 8.3 short names in os.tmpdir() (RUNNER~1 on
  // GitHub Actions) so fixture paths match git's canonical porcelain paths.
  rootBase = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "stoa-wt-accept-"))
  );
  fakeHome = path.join(rootBase, "home");
  fs.mkdirSync(fakeHome, { recursive: true });
  // Must happen BEFORE importing lib/worktrees: WORKTREES_DIR is computed from
  // os.homedir() once at module load.
  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  // `git status` in read-only checks (e.g. GET /api/worktrees scanning other
  // tests' worktrees) must never take an index.lock that races git worktree
  // removal. Only optional index stat-cache refresh locks are suppressed.
  process.env.GIT_OPTIONAL_LOCKS = "0";

  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  createSchema(database);
  holder.fallback.db = database;

  // Run module imports concurrently with building the template git repo/worktree.
  const importsPromise = (async () => {
    wtLib = await import("@/lib/worktrees");
    dbQueries = (await import("@/lib/db")).queries;
    sessionsPost = (await import("@/app/api/sessions/route")).POST;
    sessionDelete = (await import("@/app/api/sessions/[id]/route")).DELETE;
    worktreesApi = await import("@/app/api/worktrees/route");
  })();

  const templatePromise = (async () => {
    templateRepoDir = path.join(rootBase, "templates", "base-repo");
    fs.mkdirSync(path.join(templateRepoDir, "src"), { recursive: true });
    await gitAsync(templateRepoDir, ["init", "-q", "-b", "main"]);
    // Sample hooks are never executable; omitting .git/hooks avoids copying and
    // deleting 14 sample files per per-test repo copy.
    fs.rmSync(path.join(templateRepoDir, ".git", "hooks"), {
      recursive: true,
      force: true,
    });
    fs.appendFileSync(
      path.join(templateRepoDir, ".git", "config"),
      "\n[user]\n\tname = Stoa Acceptance\n\temail = stoa-acceptance@example.invalid\n" +
        "[commit]\n\tgpgsign = false\n[tag]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n"
    );
    fs.writeFileSync(
      path.join(templateRepoDir, "README.md"),
      "initial readme\n"
    );
    fs.writeFileSync(
      path.join(templateRepoDir, ".gitignore"),
      ".env\nnode_modules/\nignored-cache/\n"
    );
    fs.writeFileSync(
      path.join(templateRepoDir, "src", "keep.ts"),
      "export const keep = true;\n"
    );
    await gitAsync(templateRepoDir, ["add", "."]);
    await gitAsync(templateRepoDir, ["commit", "-q", "-m", "initial commit"]);
    // Mirror an origin default-branch ref (and origin/HEAD) so production
    // createWorktree resolves origin/main on its FIRST `git worktree add` spawn
    // and getDefaultBranch resolves on its FIRST `symbolic-ref` spawn. With
    // branch.autoSetupMerge=false, branching from origin/main creates the exact
    // same branch/upstream state as refs/heads/main.
    const mainSha = fs
      .readFileSync(
        path.join(templateRepoDir, ".git", "refs", "heads", "main"),
        "utf8"
      )
      .trim();
    templateMainSha = mainSha;
    fs.mkdirSync(
      path.join(templateRepoDir, ".git", "refs", "remotes", "origin"),
      {
        recursive: true,
      }
    );
    fs.writeFileSync(
      path.join(templateRepoDir, ".git", "refs", "remotes", "origin", "main"),
      `${mainSha}\n`
    );
    fs.writeFileSync(
      path.join(templateRepoDir, ".git", "refs", "remotes", "origin", "HEAD"),
      "ref: refs/remotes/origin/main\n"
    );
    fs.appendFileSync(
      path.join(templateRepoDir, ".git", "config"),
      "[branch]\n\tautoSetupMerge = false\n"
    );

    // Build ONE template linked worktree in a separate repo copy (so templateRepoDir
    // itself stays free of .git/worktrees admin entries), then keep pristine copies
    // of its admin dir and checked-out files for per-test fs cloning.
    const templateWtRepoDir = path.join(rootBase, "templates", "wt-repo");
    fs.cpSync(templateRepoDir, templateWtRepoDir, { recursive: true });
    templateWtPath = path.join(rootBase, "templates", "wt-checkout");
    await gitAsync(templateWtRepoDir, [
      "worktree",
      "add",
      "-q",
      "-b",
      "feature/template-fixture",
      "--",
      templateWtPath,
      "refs/heads/main",
    ]);
    const templateAdminRoot = path.join(templateWtRepoDir, ".git", "worktrees");
    const adminEntries = fs.readdirSync(templateAdminRoot);
    if (adminEntries.length !== 1) {
      throw new Error(`Expected one template admin dir, got ${adminEntries}`);
    }
    templateAdminDir = path.join(rootBase, "templates", "pristine-admin");
    fs.cpSync(path.join(templateAdminRoot, adminEntries[0]), templateAdminDir, {
      recursive: true,
    });
    const pristineCheckout = path.join(
      rootBase,
      "templates",
      "pristine-checkout"
    );
    fs.cpSync(templateWtPath, pristineCheckout, { recursive: true });
    templateWtPath = pristineCheckout;
  })();

  await Promise.all([importsPromise, templatePromise]);

  // Hard guard: never run destructive removal tests against the real home.
  worktreesDir = path.resolve(wtLib.getWorktreesDir());
  holder.worktreesRoot = worktreesDir;
  const expected = path.resolve(fakeHome, ".stoa", "worktrees");
  if (worktreesDir !== expected) {
    throw new Error(
      `Refusing to run worktree removal tests outside temp home: ${worktreesDir} !== ${expected}`
    );
  }
  fs.mkdirSync(worktreesDir, { recursive: true });
}, 60_000);

afterAll(async () => {
  await drainBackground();
  try {
    holder.fallback.db.close();
  } catch {
    // already closed
  }
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (originalUserProfile === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = originalUserProfile;
  if (originalNoSystemGitConfig === undefined)
    delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = originalNoSystemGitConfig;
  if (originalOptionalLocks === undefined)
    delete process.env.GIT_OPTIONAL_LOCKS;
  else process.env.GIT_OPTIONAL_LOCKS = originalOptionalLocks;

  if (rootBase) {
    await rmDir(rootBase).catch(() => undefined);
  }
}, 60_000);

describe.concurrent("worktrees list API checks", () => {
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

      const [registered, mainRepo, porcelain] = await Promise.all([
        wtLib.listWorktrees(repo),
        wtLib.getMainRepoPath(wt),
        gitAsync(repo, ["status", "--porcelain"]),
      ]);
      expect(registered.some((w) => samePath(w.path, wt))).toBe(true);
      expect(norm(mainRepo ?? "")).toBe(norm(repo));

      // The source checkout stays untouched on main (.git/HEAD ground truth).
      const headRef = fs
        .readFileSync(path.join(repo, ".git", "HEAD"), "utf8")
        .trim();
      expect(headRef).toBe("ref: refs/heads/main");
      expect(porcelain).toBe("");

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
      const [registered, listed] = await Promise.all([
        registeredWorktreePaths(repo),
        wtLib.listWorktrees(repo),
      ]);
      // Git registration cleaned up too (not just rm'd folder).
      expect(registered.some((p) => samePath(p, target.worktreePath))).toBe(
        false
      );
      expect(listed.some((w) => samePath(w.path, target.worktreePath))).toBe(
        false
      );

      // Sibling worktree + its contents + registration untouched.
      expect(fs.existsSync(siblingNote)).toBe(true);
      expect(branchExistsAt(repo, sibling.branchName)).toBe(true);
      expect(registered.some((p) => samePath(p, sibling.worktreePath))).toBe(
        true
      );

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
});

// ---------------------------------------------------------------------------
// 1. Create & attach association
// ---------------------------------------------------------------------------

describe.concurrent("worktree association on create and attach", () => {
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
});

// ---------------------------------------------------------------------------
// 5. Shared-parent checks — serialized ONLY against each other via a mutex
// (run concurrently with all other tests; neither creates sibling entries
// under .stoa except the short-lived worktrees-evil guarded by the mutex)
// ---------------------------------------------------------------------------

let sharedRootLock: Promise<unknown> = Promise.resolve();

function withSharedRootLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = sharedRootLock.then(fn, fn);
  sharedRootLock = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

describe.concurrent("shared worktree root boundary checks", () => {
  // Declared first so FIFO test scheduling runs this ~10ms test and releases
  // the mutex before the hostile-name test starts its createWorktree loop.
  acceptanceIt(
    "refuses sibling-prefix paths, the worktrees root itself, and traversal out of it",
    () =>
      withSharedRootLock(async () => {
        const evilSibling = worktreesDir + "-evil";
        try {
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
        } finally {
          await rmDir(evilSibling);
        }
      })
  );

  acceptanceIt(
    "never escapes the Stoa worktrees dir for hostile or empty feature names",
    () =>
      withSharedRootLock(async () => {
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
            // Remove each verified worktree before the next iteration so this
            // test keeps at most one worktree dir in the shared Stoa root.
            await rmDir(createdPath);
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
        expect(await gitAsync(repo, ["status", "--porcelain"])).toBe("");
        expect(fs.existsSync(path.join(repo, ".git"))).toBe(true);
      }),
    60_000
  );
});

// ---------------------------------------------------------------------------
// 2. Explicit targeted removal & confirmation
// ---------------------------------------------------------------------------

describe.concurrent("explicit targeted removal and confirmation", () => {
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
      const results = await Promise.all(
        bodies.map((body) => deleteWorktreeHttp(body))
      );
      for (const res of results) {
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
        (await registeredWorktreePaths(repo)).some((p) =>
          samePath(p, a.worktreePath)
        )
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

describe.concurrent.each(REMOVAL_VECTORS)(
  "worktree removal safety — $label",
  ({ attempt }) => {
    acceptanceIt(
      "refuses worktrees with unmerged/ahead commits on a clean branch and preserves the commits",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "unmerged-ahead");
        fs.writeFileSync(
          path.join(wt.worktreePath, "feature-only.txt"),
          "committed only in this worktree\n"
        );
        await gitAsync(wt.worktreePath, ["add", "feature-only.txt"]);
        await gitAsync(wt.worktreePath, [
          "commit",
          "-q",
          "-m",
          "unmerged feature work",
        ]);
        const wtHead = worktreeHeadSha(wt.worktreePath);
        const porcelain = await gitAsync(wt.worktreePath, [
          "status",
          "--porcelain",
        ]);
        // Worktree status is clean; only the branch ref is ahead of main.
        expect(porcelain).toBe("");

        const removed = await attempt(wt.worktreePath, repo);

        expect(removed).toBe(false);
        expect(worktreeHeadSha(wt.worktreePath)).toBe(wtHead);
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
      "refuses worktrees with ONLY ignored files (.env, node_modules) and preserves them",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "ignored-only");
        // Sanity: ordinary porcelain status reports clean, hiding ignored files.
        expect(await gitAsync(wt.worktreePath, ["status", "--porcelain"])).toBe(
          ""
        );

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
        await gitAsync(wt.worktreePath, ["add", "README.md"]);

        const removed = await attempt(wt.worktreePath, repo);

        expect(removed).toBe(false);
        expect(fs.readFileSync(file, "utf8")).toBe("staged work\n");
        expect(
          await gitAsync(wt.worktreePath, ["diff", "--cached", "--name-only"])
        ).toBe("README.md");
      }
    );

    acceptanceIt(
      "refuses detached-HEAD worktrees (uncertain branch ownership) and preserves them",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "detached-head");
        await gitAsync(wt.worktreePath, ["checkout", "--detach", "HEAD"]);
        expect(await gitAsync(wt.worktreePath, ["status", "--porcelain"])).toBe(
          ""
        );

        const removed = await attempt(wt.worktreePath, repo);

        expect(removed).toBe(false);
        expect(fs.existsSync(wt.worktreePath)).toBe(true);
        expect(fs.existsSync(path.join(wt.worktreePath, "README.md"))).toBe(
          true
        );
      }
    );

    acceptanceIt(
      "refuses locked worktrees (`git worktree lock`) and preserves them",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "locked-wt");
        await gitAsync(repo, ["worktree", "lock", wt.worktreePath]);

        const removed = await attempt(wt.worktreePath, repo);

        expect(removed).toBe(false);
        expect(fs.existsSync(wt.worktreePath)).toBe(true);
        expect(branchExistsAt(repo, wt.branchName)).toBe(true);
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
      "refuses worktrees containing a nested git repository and preserves its objects/files",
      async () => {
        const repo = makeRepo("alpha");
        const wt = await makeWorktree(repo, "nested-repo");
        const nested = path.join(wt.worktreePath, "embedded-vendor-repo");
        fs.cpSync(templateRepoDir, nested, { recursive: true });
        fs.writeFileSync(path.join(nested, "payload.txt"), "nested precious\n");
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
      "refuses an unowned plain directory sitting inside the worktrees root",
      async () => {
        const repo = makeRepo("alpha");
        const plainDir = path.join(
          worktreesDir,
          `user-manual-backup-${currentStore().shortId}`
        );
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
        const external = path.join(
          currentStore().caseRoot,
          "external-plain-source"
        );
        fs.mkdirSync(external, { recursive: true });
        const precious = path.join(external, "precious.txt");
        fs.writeFileSync(precious, "irreplaceable source data\n");

        const linkPath = path.join(
          worktreesDir,
          `escape-link-plain-${currentStore().shortId}`
        );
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
        const headBefore = headSha(externalRepo);

        const linkPath = path.join(
          worktreesDir,
          `escape-link-git-${currentStore().shortId}`
        );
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
        expect(headSha(externalRepo)).toBe(headBefore);
      }
    );

    acceptanceIt(
      "refuses a path lexically under the Stoa root whose symlinked/junctioned ancestor escapes outside",
      async () => {
        const repo = makeRepo("alpha");
        const externalParent = path.join(
          currentStore().caseRoot,
          "external-worktree-host"
        );
        fs.mkdirSync(externalParent, { recursive: true });

        const realChildWt = path.join(externalParent, "child-worktree");
        cloneLinkedWorktreeAt(repo, realChildWt, "feature/escape-child");

        const linkDir = path.join(
          worktreesDir,
          `linked-parent-escape-${currentStore().shortId}`
        );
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
        const headBefore = headSha(repo);

        const removed = await attempt(repo, repo);

        expect(removed).toBe(false);
        expect(fs.existsSync(path.join(repo, ".git"))).toBe(true);
        expect(fs.readFileSync(path.join(repo, "README.md"), "utf8")).toBe(
          "initial readme\n"
        );
        expect(
          fs.readFileSync(path.join(repo, "local-untracked.txt"), "utf8")
        ).toBe("keep me\n");
        expect(headSha(repo)).toBe(headBefore);
        expect(branchExistsAt(repo, "main")).toBe(true);
      }
    );
  }
);

// ---------------------------------------------------------------------------
// 4. Cross-repository ownership mismatch & session-delete source-folder safety
// ---------------------------------------------------------------------------

describe.concurrent(
  "cross-repository ownership and session deletion boundaries",
  () => {
    acceptanceIt(
      "deleteWorktree refuses a worktree owned by another repo when given a mismatched projectPath and never deletes branches there",
      async () => {
        const repoA = makeRepo("alpha");
        const repoB = makeRepo("beta");
        // Same feature slug -> identical `feature/shared-name` branch name in BOTH
        // repos. A buggy caller repo mismatch could force-delete A's branch.
        await gitAsync(repoA, ["branch", "feature/shared-name", "main"]);
        const repoABranchSha = readRefSha(
          repoA,
          "refs/heads/feature/shared-name"
        );
        expect(repoABranchSha).toBeTruthy();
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
        expect(readRefSha(repoA, "refs/heads/feature/shared-name")).toBe(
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
        fs.writeFileSync(
          path.join(wt2, "s2-notes.txt"),
          "second session data\n"
        );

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
        const innocentSource = path.join(
          currentStore().caseRoot,
          "innocent-source-folder"
        );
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
  }
);
