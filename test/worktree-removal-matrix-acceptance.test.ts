/**
 * Worktree display (GET /api/worktrees), explicit removal refusal matrix, and
 * removal happy-path / branch-safety acceptance tests on real Git repositories.
 *
 * Isolated per-suite temp HOME (`.stoa/worktrees` lives under it), per-test temp
 * case dirs, in-memory `worktrees`/`sessions` schema, isolated empty
 * `core.hooksPath`, `GIT_CONFIG_GLOBAL` empty file, `GIT_CONFIG_NOSYSTEM=1`, and
 * `GIT_TERMINAL_PROMPT=0` (restored in afterAll). Never touches the developer's
 * real `~/.stoa` or real repositories.
 *
 * Git safety spy seam: `lib/worktrees.ts` invokes every mutating git command
 * (status, worktree list/remove, branch -d) through `runGit` exported from
 * `@/lib/git`. We wrap that `runGit` export to record ordered argv and support
 * per-test interceptors (merge-base ancestry / status errors) while delegating
 * un-intercepted calls to REAL git. `fs.promises.rm` and `fs.rmSync` are also
 * spied to throw if ever invoked during route/service execution.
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
  type MockInstance,
} from "vitest";
import Database from "better-sqlite3";
import { execFileSync } from "child_process";
import * as crypto from "crypto";
import fs from "fs";
import * as os from "os";
import * as path from "path";
import type { NextRequest } from "next/server";
import type { Worktree } from "@/lib/db/types";
import { createSchema } from "@/lib/db/schema";

const holder = vi.hoisted(() => ({
  db: null as unknown as InstanceType<typeof Database>,
}));

type GitResult = { stdout: string; stderr: string };
type GitInterceptor = (
  cwd: string,
  args: string[]
) => Promise<GitResult | undefined> | GitResult | undefined;

const gitSeam = vi.hoisted(() => ({
  calls: [] as Array<{ cwd: string; args: string[] }>,
  interceptor: null as GitInterceptor | null,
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

vi.mock("@/lib/git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git")>();
  return {
    ...actual,
    runGit: async (
      cwd: string,
      args: string[],
      timeout = 30000
    ): Promise<GitResult> => {
      gitSeam.calls.push({ cwd, args: [...args] });
      if (gitSeam.interceptor) {
        const custom = await gitSeam.interceptor(cwd, args);
        if (custom !== undefined) return custom;
      }
      return actual.runGit(cwd, args, timeout);
    },
  };
});

let wtLib: typeof import("@/lib/worktrees");
let worktreesApi: typeof import("@/app/api/worktrees/route");

let rootBase = "";
let fakeHome = "";
let emptyHooksDir = "";
let caseRoot = "";
let worktreesDir = "";

let canLinkFile = false;
let canLinkDir = false;

const originalEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT,
};

const savedRms = {
  promisesRm: fs.promises.rm,
  rmSync: fs.rmSync,
};

let fsPromisesRmSpy: MockInstance<(...args: any[]) => any>;
let fsRmSyncSpy: MockInstance<(...args: any[]) => any>;

// Aggregate git argv from EVERY refusal call window in the suite (line 35).
const allRefusalGitCalls: Array<{ cwd: string; args: string[] }> = [];

const TEST_TIMEOUT = 60_000;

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

function deleteWorktreeHttp(body: unknown): Promise<Response> {
  return worktreesApi.DELETE(
    req("http://stoa.local/api/worktrees", "DELETE", body)
  );
}

/** Raw structured-argv git runner (never throws on non-zero; no shell). */
function gitResult(
  cwd: string,
  args: string[]
): { code: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { code: 0, stdout: String(stdout), stderr: "" };
  } catch (error) {
    const e = error as {
      status?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      message?: unknown;
    };
    return {
      code: typeof e.status === "number" ? e.status : -1,
      stdout: e.stdout != null ? String(e.stdout) : "",
      stderr: e.stderr != null ? String(e.stderr) : String(e.message ?? ""),
    };
  }
}

function git(cwd: string, args: string[]): string {
  const r = gitResult(cwd, args);
  if (r.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${r.code}) in ${cwd}: ${r.stderr}`
    );
  }
  return r.stdout.trim();
}

function rewriteGitfile(filePath: string, content: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch {
    // already absent
  }
  fs.writeFileSync(filePath, content, "utf8");
}

function norm(p: string): string {
  return wtLib.normalizeWorktreePath(p);
}

function isWindows(): boolean {
  return process.platform === "win32";
}

function configureRepo(repoPath: string): void {
  git(repoPath, ["config", "user.name", "Stoa Matrix Acceptance"]);
  git(repoPath, ["config", "user.email", "wt-matrix@example.invalid"]);
  git(repoPath, ["config", "commit.gpgsign", "false"]);
  git(repoPath, ["config", "tag.gpgsign", "false"]);
  git(repoPath, ["config", "core.autocrlf", "false"]);
  git(repoPath, ["config", "core.hooksPath", emptyHooksDir]);
}

function makeRepo(name: string, parentDir: string = caseRoot): string {
  const repoPath = path.join(parentDir, name);
  fs.mkdirSync(repoPath, { recursive: true });
  git(repoPath, ["init", "-b", "main"]);
  configureRepo(repoPath);
  fs.writeFileSync(
    path.join(repoPath, "canary-base.txt"),
    "base canary bytes v1\n"
  );
  fs.writeFileSync(path.join(repoPath, ".gitignore"), "*.log\nnode_modules/\n");
  fs.mkdirSync(path.join(repoPath, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(repoPath, "src", "keep.ts"),
    "export const keep = true;\n"
  );
  git(repoPath, ["add", "--", ".gitignore", "canary-base.txt", "src/keep.ts"]);
  git(repoPath, ["commit", "-m", "base commit"]);
  return repoPath;
}

interface OwnedWorktreeFixture {
  repo: string;
  worktreePath: string;
  branch: string;
  record: Worktree;
}

function addOwnedWorktree(
  repo: string,
  dirName: string,
  branch: string,
  opts?: { baseRef?: string; owned?: boolean }
): OwnedWorktreeFixture {
  const worktreePath = path.join(worktreesDir, dirName);
  const baseRef = opts?.baseRef ?? "refs/heads/main";
  git(repo, ["worktree", "add", "-b", branch, "--", worktreePath, baseRef]);
  const record = wtLib.upsertWorktreeRecord({
    path: worktreePath,
    repositoryPath: repo,
    projectId: null,
    branchName: branch,
    baseBranch: "main",
    owned: opts?.owned ?? true,
  });
  return { repo, worktreePath, branch, record };
}

function insertSessionRow(opts: {
  id: string;
  name?: string;
  workingDirectory?: string;
  currentDirectory?: string | null;
  projectId?: string | null;
  worktreeId?: string | null;
  worktreePath?: string | null;
}): void {
  holder.db
    .prepare(
      `INSERT INTO sessions
        (id, name, working_directory, current_directory, project_id, worktree_id, worktree_path)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      opts.id,
      opts.name ?? opts.id,
      opts.workingDirectory ?? caseRoot,
      opts.currentDirectory ?? null,
      opts.projectId ?? null,
      opts.worktreeId ?? null,
      opts.worktreePath ?? null
    );
}

function getWorktreeDbRows(): unknown[] {
  return holder.db
    .prepare("SELECT * FROM worktrees ORDER BY path ASC")
    .all() as unknown[];
}

function getSessionRefRows(): unknown[] {
  return holder.db
    .prepare(
      "SELECT id, worktree_id, worktree_path, working_directory, current_directory FROM sessions ORDER BY id ASC"
    )
    .all() as unknown[];
}

/** Map of relative path -> content hash / symlink target for worktree files. */
function snapshotWorktreeTree(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(root)) return out;
  const walk = (dir: string, relBase: string) => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .slice()
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      const st = fs.lstatSync(full);
      if (st.isSymbolicLink()) {
        out[rel] = `link:${fs.readlinkSync(full)}`;
      } else if (st.isDirectory()) {
        if (entry.name === ".git") {
          // Nested repository git metadata directory: record existence without
          // hashing git's internal object database layout.
          out[rel] = "nested-git-dir";
          continue;
        }
        out[rel] = "dir";
        walk(full, rel);
      } else if (st.isFile()) {
        const digest = crypto
          .createHash("sha256")
          .update(fs.readFileSync(full))
          .digest("hex");
        out[rel] = `file:${digest}`;
      } else {
        out[rel] = "other";
      }
    }
  };
  walk(root, "");
  return out;
}

function headState(cwd: string): { code: number; sha: string; symref: string } {
  if (!fs.existsSync(cwd)) return { code: -1, sha: "", symref: "" };
  const rev = gitResult(cwd, ["rev-parse", "HEAD"]);
  const sym = gitResult(cwd, ["symbolic-ref", "-q", "HEAD"]);
  return {
    code: rev.code,
    sha: rev.code === 0 ? rev.stdout.trim() : "",
    symref: sym.code === 0 ? sym.stdout.trim() : "",
  };
}

function porcelainWorktreePaths(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => norm(line.slice("worktree ".length)));
}

function statusSignature(cwd: string): { code: number; stdout: string } {
  if (!fs.existsSync(cwd)) return { code: -1, stdout: "" };
  const r = gitResult(cwd, [
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--ignored",
  ]);
  return { code: r.code, stdout: r.stdout };
}

function assertNoForbiddenGitOps(
  calls: ReadonlyArray<{ args: string[] }>,
  opts: { requireNoRemoval: boolean }
): void {
  for (const c of calls) {
    expect(
      c.args,
      `argv must never contain --force: ${c.args.join(" ")}`
    ).not.toContain("--force");
    expect(
      c.args,
      `argv must never contain -f: ${c.args.join(" ")}`
    ).not.toContain("-f");
    expect(
      c.args[0] === "branch" && c.args.includes("-D"),
      `never force-delete branches (-D): ${c.args.join(" ")}`
    ).toBe(false);
  }
  if (opts.requireNoRemoval) {
    const worktreeRemoves = calls.filter(
      (c) => c.args[0] === "worktree" && c.args[1] === "remove"
    );
    expect(
      worktreeRemoves.map((c) => c.args),
      "refusal must never call git worktree remove"
    ).toEqual([]);
    const branchDeletes = calls.filter(
      (c) =>
        c.args[0] === "branch" &&
        c.args.some(
          (a) => a === "-d" || a === "--delete" || a === "--delete-force"
        )
    );
    expect(
      branchDeletes.map((c) => c.args),
      "refusal must never delete branches"
    ).toEqual([]);
  }
}

function expectFsRmSpiesUnused(): void {
  expect(fsPromisesRmSpy.mock.calls).toEqual([]);
  expect(fsRmSyncSpy.mock.calls).toEqual([]);
}

interface RefusalExpectation {
  body: Record<string, unknown>;
  worktreePath: string;
  sourceRepo: string;
  expectedStatus?: number | readonly number[];
  expectedError?: RegExp;
  mustBeListed?: boolean;
  /** Runs right after DELETE resolves, before post-state assertions. */
  afterCallBeforeAssert?: () => void;
}

async function expectRefused(exp: RefusalExpectation): Promise<unknown> {
  const dirExistsBefore = fs.existsSync(exp.worktreePath);
  const treeBefore = snapshotWorktreeTree(exp.worktreePath);
  const headBefore = headState(exp.worktreePath);
  const statusBefore = statusSignature(exp.worktreePath);
  const porcelainBefore = gitResult(exp.sourceRepo, [
    "worktree",
    "list",
    "--porcelain",
  ]);
  expect(porcelainBefore.code).toBe(0);
  const listedBefore = porcelainWorktreePaths(porcelainBefore.stdout);
  if (exp.mustBeListed !== false) {
    expect(listedBefore).toContain(norm(exp.worktreePath));
  }
  const dbBefore = getWorktreeDbRows();
  const sessionsBefore = getSessionRefRows();

  // Start the per-refusal spy window right before DELETE.
  gitSeam.calls.length = 0;
  fsPromisesRmSpy.mockClear();
  fsRmSyncSpy.mockClear();

  const res = await deleteWorktreeHttp(exp.body);

  const windowCalls = gitSeam.calls.map((c) => ({
    cwd: c.cwd,
    args: [...c.args],
  }));
  allRefusalGitCalls.push(...windowCalls);

  exp.afterCallBeforeAssert?.();

  expect(res.ok).toBe(false);
  expect(res.status).toBeGreaterThanOrEqual(400);
  expect(res.status).toBeLessThan(500);
  const allowed =
    exp.expectedStatus === undefined
      ? [400, 409]
      : Array.isArray(exp.expectedStatus)
        ? [...exp.expectedStatus]
        : [exp.expectedStatus];
  expect(allowed).toContain(res.status);
  const json = (await res.json()) as { error?: unknown; success?: unknown };
  expect(json.success).not.toBe(true);
  if (exp.expectedError) {
    expect(String(json.error ?? "")).toMatch(exp.expectedError);
  }

  // Directory still present and every file byte/link target identical.
  expect(fs.existsSync(exp.worktreePath)).toBe(dirExistsBefore);
  expect(snapshotWorktreeTree(exp.worktreePath)).toEqual(treeBefore);
  // Identical `git rev-parse HEAD` state (also identical unborn/failed state).
  expect(headState(exp.worktreePath)).toEqual(headBefore);
  if (headBefore.code === 0) {
    expect(git(exp.worktreePath, ["rev-parse", "HEAD"])).toBe(headBefore.sha);
  }
  // Staged/unstaged/untracked/ignored sets unchanged and still listed by git.
  expect(statusSignature(exp.worktreePath)).toEqual(statusBefore);
  const porcelainAfter = gitResult(exp.sourceRepo, [
    "worktree",
    "list",
    "--porcelain",
  ]);
  expect(porcelainAfter).toEqual(porcelainBefore);
  if (exp.mustBeListed !== false) {
    expect(porcelainWorktreePaths(porcelainAfter.stdout)).toContain(
      norm(exp.worktreePath)
    );
  }
  expect(getWorktreeDbRows()).toEqual(dbBefore);
  expect(getSessionRefRows()).toEqual(sessionsBefore);

  // Per-window global safety spies.
  assertNoForbiddenGitOps(windowCalls, { requireNoRemoval: true });
  expectFsRmSpiesUnused();
  return json;
}

function restoreEnvVar(key: keyof typeof originalEnv): void {
  const val = originalEnv[key];
  if (val === undefined) delete process.env[key];
  else process.env[key] = val;
}

beforeAll(async () => {
  rootBase = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "stoa-wt-matrix-"))
  );
  fakeHome = path.join(rootBase, "home");
  fs.mkdirSync(fakeHome, { recursive: true });
  emptyHooksDir = path.join(rootBase, "empty-hooks");
  fs.mkdirSync(emptyHooksDir, { recursive: true });
  const emptyGitConfig = path.join(rootBase, "empty-gitconfig");
  fs.writeFileSync(emptyGitConfig, "");

  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.GIT_CONFIG_GLOBAL = emptyGitConfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_TERMINAL_PROMPT = "0";

  // Probe real filesystem link capabilities (Windows symlink privilege vs junction).
  const probeDir = path.join(rootBase, "link-probe");
  fs.mkdirSync(probeDir, { recursive: true });
  const probeTargetFile = path.join(probeDir, "target.txt");
  fs.writeFileSync(probeTargetFile, "probe\n");
  const probeDirTarget = path.join(probeDir, "target-dir");
  fs.mkdirSync(probeDirTarget);
  try {
    const linkPath = path.join(probeDir, "probe-file-link");
    fs.symlinkSync(probeTargetFile, linkPath, "file");
    fs.unlinkSync(linkPath);
    canLinkFile = true;
  } catch {
    canLinkFile = false;
  }
  try {
    const linkPath = path.join(probeDir, "probe-dir-link");
    fs.symlinkSync(probeDirTarget, linkPath, "dir");
    fs.unlinkSync(linkPath);
    canLinkDir = true;
  } catch {
    canLinkDir = false;
  }
  await fs.promises.rm(probeDir, {
    recursive: true,
    force: true,
    maxRetries: 5,
  });

  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  createSchema(database);
  holder.db = database;

  // Dynamic import AFTER HOME/USERPROFILE so WORKTREES_DIR binds to fakeHome.
  wtLib = await import("@/lib/worktrees");
  worktreesApi = await import("@/app/api/worktrees/route");

  worktreesDir = path.resolve(wtLib.getWorktreesDir());
  const expectedWorktreesDir = path.resolve(fakeHome, ".stoa", "worktrees");
  if (worktreesDir !== expectedWorktreesDir) {
    throw new Error(
      `Refusing to run worktree tests outside temp home: ${worktreesDir} !== ${expectedWorktreesDir}`
    );
  }
}, TEST_TIMEOUT);

afterAll(async () => {
  // Global spy assertion across ALL refusal call windows in this suite (line 35).
  assertNoForbiddenGitOps(allRefusalGitCalls, { requireNoRemoval: true });
  vi.restoreAllMocks();
  gitSeam.interceptor = null;
  gitSeam.calls.length = 0;
  try {
    holder.db.close();
  } catch {
    // already closed
  }
  restoreEnvVar("HOME");
  restoreEnvVar("USERPROFILE");
  restoreEnvVar("GIT_CONFIG_GLOBAL");
  restoreEnvVar("GIT_CONFIG_NOSYSTEM");
  restoreEnvVar("GIT_TERMINAL_PROMPT");
  if (rootBase) {
    await savedRms.promisesRm.call(fs.promises, rootBase, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}, TEST_TIMEOUT);

beforeEach(async () => {
  vi.restoreAllMocks();
  gitSeam.interceptor = null;
  gitSeam.calls.length = 0;
  await savedRms.promisesRm.call(fs.promises, worktreesDir, {
    recursive: true,
    force: true,
    maxRetries: 10,
    retryDelay: 100,
  });
  fs.mkdirSync(worktreesDir, { recursive: true });
  caseRoot = fs.realpathSync(fs.mkdtempSync(path.join(rootBase, "case-")));
  holder.db.exec(
    "DELETE FROM session_deletion_tombstones; DELETE FROM sessions; DELETE FROM worktrees; DELETE FROM projects;"
  );

  // Spies installed AFTER cleanup so they only observe test/route execution.
  fsPromisesRmSpy = vi.spyOn(fs.promises, "rm").mockImplementation(async () => {
    throw new Error("fs.promises.rm is forbidden during worktree API calls");
  });
  fsRmSyncSpy = vi.spyOn(fs, "rmSync").mockImplementation(() => {
    throw new Error("fs.rmSync is forbidden during worktree API calls");
  });
}, TEST_TIMEOUT);

afterEach(async () => {
  // Universal cross-test invariants before restoring spies and cleaning up.
  assertNoForbiddenGitOps(gitSeam.calls, { requireNoRemoval: false });
  expectFsRmSpiesUnused();
  vi.restoreAllMocks();
  gitSeam.interceptor = null;
  gitSeam.calls.length = 0;
  if (caseRoot) {
    await savedRms.promisesRm
      .call(fs.promises, caseRoot, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      })
      .catch(() => undefined);
  }
  await savedRms.promisesRm
    .call(fs.promises, worktreesDir, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    })
    .catch(() => undefined);
}, TEST_TIMEOUT);

interface WorktreeRow {
  path: string;
  branch: string;
  projectId: string;
  projectName: string;
  attached: boolean;
  sessionId: string | null;
  sessionName: string | null;
  dirty: boolean;
  ahead: number;
  behind: number;
  owned: boolean;
}

async function getWorktreesHttp(): Promise<WorktreeRow[]> {
  const res = await worktreesApi.GET();
  expect(res.status).toBe(200);
  const body = (await res.json()) as { worktrees: WorktreeRow[] };
  expect(Array.isArray(body.worktrees)).toBe(true);
  return body.worktrees;
}

// ---------------------------------------------------------------------------
// 1. GET /api/worktrees row shape, orphan-first order, live ahead/dirty ground truth
// ---------------------------------------------------------------------------

describe("GET /api/worktrees display and live git ground truth", () => {
  it(
    "returns the full row shape and project/session/owned fields for attached, orphan, and owned=0 worktrees",
    async () => {
      const repo = makeRepo("row-shape-repo");
      const wt = addOwnedWorktree(
        repo,
        "shape-attached",
        "feature/shape-attached"
      );
      insertSessionRow({
        id: "sess-shape-1",
        name: "Row Shape Agent",
        workingDirectory: wt.worktreePath,
        worktreeId: wt.record.id,
        worktreePath: wt.worktreePath,
      });

      // External worktree under the Stoa root with owned=0 DB row, unreferenced.
      const extPath = path.join(worktreesDir, "shape-external");
      git(repo, [
        "worktree",
        "add",
        "-b",
        "feature/shape-external",
        "--",
        extPath,
        "refs/heads/main",
      ]);
      wtLib.upsertWorktreeRecord({
        path: extPath,
        repositoryPath: repo,
        branchName: "feature/shape-external",
        baseBranch: "main",
        owned: false,
      });

      const rows = await getWorktreesHttp();
      const expectedKeys = [
        "ahead",
        "attached",
        "behind",
        "branch",
        "dirty",
        "owned",
        "path",
        "projectId",
        "projectName",
        "sessionId",
        "sessionName",
      ].sort();

      for (const row of rows) {
        expect(Object.keys(row).sort()).toEqual(expectedKeys);
        expect(typeof row.path).toBe("string");
        expect(typeof row.branch).toBe("string");
        expect(typeof row.projectId).toBe("string");
        expect(typeof row.projectName).toBe("string");
        expect(typeof row.attached).toBe("boolean");
        expect(
          row.sessionId === null || typeof row.sessionId === "string"
        ).toBe(true);
        expect(
          row.sessionName === null || typeof row.sessionName === "string"
        ).toBe(true);
        expect(typeof row.dirty).toBe("boolean");
        expect(typeof row.ahead).toBe("number");
        expect(typeof row.behind).toBe("number");
        expect(typeof row.owned).toBe("boolean");
      }

      const attachedRow = rows.find(
        (r) => norm(r.path) === norm(wt.worktreePath)
      );
      expect(attachedRow).toBeDefined();
      expect(attachedRow?.branch).toBe("feature/shape-attached");
      expect(attachedRow?.projectName).toBe("row-shape-repo");
      expect(norm(attachedRow?.projectId ?? "")).toBe(norm(repo));
      expect(attachedRow?.attached).toBe(true);
      expect(attachedRow?.sessionId).toBe("sess-shape-1");
      expect(attachedRow?.sessionName).toBe("Row Shape Agent");
      expect(attachedRow?.owned).toBe(true);

      const extRow = rows.find((r) => norm(r.path) === norm(extPath));
      expect(extRow).toBeDefined();
      expect(extRow?.owned).toBe(false);
      expect(extRow?.attached).toBe(false);
      expect(extRow?.sessionId).toBeNull();
      expect(extRow?.sessionName).toBeNull();

      // Main checkout itself is never listed as a Stoa worktree row.
      expect(rows.some((r) => norm(r.path) === norm(repo))).toBe(false);
    },
    TEST_TIMEOUT
  );

  it(
    "orders unattached orphans before attached rows and matches live git ahead/behind/dirty counts",
    async () => {
      const originBare = path.join(caseRoot, "origin.git");
      fs.mkdirSync(originBare, { recursive: true });
      git(originBare, ["init", "--bare", "-b", "main"]);

      const repoAlpha = makeRepo("a-alpha-repo");
      git(repoAlpha, ["remote", "add", "origin", originBare]);
      git(repoAlpha, ["config", "core.hooksPath", emptyHooksDir]);
      git(repoAlpha, ["push", "-u", "origin", "main"]);
      git(repoAlpha, ["fetch", "origin", "main"]);

      const attachedWt = addOwnedWorktree(
        repoAlpha,
        "alpha-attached-wt",
        "feature/alpha-attached"
      );
      // Compare against origin/main so ahead/behind are non-zero on both sides.
      git(attachedWt.worktreePath, [
        "branch",
        "--set-upstream-to=origin/main",
        "feature/alpha-attached",
      ]);
      fs.writeFileSync(
        path.join(attachedWt.worktreePath, "ahead-one.txt"),
        "one\n"
      );
      git(attachedWt.worktreePath, ["add", "--", "ahead-one.txt"]);
      git(attachedWt.worktreePath, ["commit", "-m", "ahead 1"]);
      fs.writeFileSync(
        path.join(attachedWt.worktreePath, "ahead-two.txt"),
        "two\n"
      );
      git(attachedWt.worktreePath, ["add", "--", "ahead-two.txt"]);
      git(attachedWt.worktreePath, ["commit", "-m", "ahead 2"]);

      // Advance origin/main by one commit not in the worktree -> behind = 1.
      fs.writeFileSync(path.join(repoAlpha, "behind-one.txt"), "behind\n");
      git(repoAlpha, ["add", "--", "behind-one.txt"]);
      git(repoAlpha, ["commit", "-m", "base moves ahead"]);
      git(repoAlpha, ["push", "origin", "main"]);
      git(repoAlpha, ["fetch", "origin", "main"]);

      // Dirty: unstaged tracked edit + staged new file + untracked file.
      fs.writeFileSync(
        path.join(attachedWt.worktreePath, "canary-base.txt"),
        "dirty unstaged canary\n"
      );
      fs.writeFileSync(
        path.join(attachedWt.worktreePath, "staged-canary.txt"),
        "staged\n"
      );
      git(attachedWt.worktreePath, ["add", "--", "staged-canary.txt"]);
      fs.writeFileSync(
        path.join(attachedWt.worktreePath, "untracked-canary.txt"),
        "untracked\n"
      );

      insertSessionRow({
        id: "sess-alpha-att",
        name: "Alpha Attached Session",
        workingDirectory: path.join(attachedWt.worktreePath, "src"),
        worktreeId: null,
        worktreePath: null,
      });

      // Orphan lives in z-zeta repo so alphabetical project sort would put it AFTER
      // a-alpha attached row — orphan-first sort must still place it before.
      const repoZeta = makeRepo("z-zeta-repo");
      const orphanZ = addOwnedWorktree(
        repoZeta,
        "zeta-orphan-wt",
        "feature/zeta-orphan"
      );
      const orphanAlpha = addOwnedWorktree(
        repoAlpha,
        "alpha-orphan-wt",
        "feature/alpha-orphan"
      );

      // Subprocess ground truth for ahead/behind/dirty.
      const revCount = git(attachedWt.worktreePath, [
        "rev-list",
        "--left-right",
        "--count",
        "HEAD...@{upstream}",
      ])
        .split(/\s+/)
        .map(Number);
      const expectedAhead = revCount[0];
      const expectedBehind = revCount[1];
      expect(expectedAhead).toBe(2);
      expect(expectedBehind).toBe(1);
      const groundTruthDirty =
        git(attachedWt.worktreePath, ["status", "--porcelain=v1"]).trim()
          .length > 0;
      expect(groundTruthDirty).toBe(true);
      const orphanCleanStatus = git(orphanZ.worktreePath, [
        "status",
        "--porcelain=v1",
        "--ignored",
        "--untracked-files=all",
      ]);
      expect(orphanCleanStatus).toBe("");

      const rows = await getWorktreesHttp();
      const rowA = rows.find(
        (r) => norm(r.path) === norm(attachedWt.worktreePath)
      );
      const rowZ = rows.find(
        (r) => norm(r.path) === norm(orphanZ.worktreePath)
      );
      const rowOA = rows.find(
        (r) => norm(r.path) === norm(orphanAlpha.worktreePath)
      );
      expect(rowA && rowZ && rowOA).toBeTruthy();

      expect(rowA?.dirty).toBe(groundTruthDirty);
      expect(rowA?.ahead).toBe(expectedAhead);
      expect(rowA?.behind).toBe(expectedBehind);
      expect(rowA?.branch).toBe("feature/alpha-attached");
      expect(rowA?.attached).toBe(true);
      expect(rowA?.sessionId).toBe("sess-alpha-att");
      expect(rowA?.sessionName).toBe("Alpha Attached Session");

      expect(rowZ?.attached).toBe(false);
      expect(rowZ?.dirty).toBe(false);
      expect(rowZ?.ahead).toBe(0);
      expect(rowZ?.behind).toBe(0);
      expect(rowZ?.sessionId).toBeNull();
      expect(rowZ?.sessionName).toBeNull();
      expect(rowZ?.owned).toBe(true);

      const attachedFlags = rows.map((r) => r.attached);
      const firstAttachedIdx = attachedFlags.indexOf(true);
      expect(firstAttachedIdx).toBeGreaterThanOrEqual(0);
      // Every row after the first attached row must be attached (orphans first).
      expect(attachedFlags.slice(firstAttachedIdx).every(Boolean)).toBe(true);
      expect(attachedFlags.slice(0, firstAttachedIdx).every((v) => !v)).toBe(
        true
      );

      const idxZ = rows.findIndex(
        (r) => norm(r.path) === norm(orphanZ.worktreePath)
      );
      const idxA = rows.findIndex(
        (r) => norm(r.path) === norm(attachedWt.worktreePath)
      );
      expect(idxZ).toBeLessThan(idxA);
      expect(rowZ?.projectName).toBe("z-zeta-repo");
      expect(rowA?.projectName).toBe("a-alpha-repo");
    },
    TEST_TIMEOUT
  );
});

// ---------------------------------------------------------------------------
// 2. Confirmation envelope, path/ownership fences, session reference fields
// ---------------------------------------------------------------------------

describe("DELETE confirmation envelope and ownership/session fences", () => {
  const confirmCases: Array<{
    title: string;
    bodyFor: (wt: string) => Record<string, unknown>;
  }> = [
    {
      title: "missing confirm field",
      bodyFor: (wt) => ({ path: wt, confirmation: wt }),
    },
    {
      title: "confirm: false",
      bodyFor: (wt) => ({ path: wt, confirm: false, confirmation: wt }),
    },
    {
      title: 'confirm: "true" (string instead of boolean true)',
      bodyFor: (wt) => ({ path: wt, confirm: "true", confirmation: wt }),
    },
    {
      title: "confirm: 1",
      bodyFor: (wt) => ({ path: wt, confirm: 1, confirmation: wt }),
    },
    {
      title: "missing confirmation field",
      bodyFor: (wt) => ({ path: wt, confirm: true }),
    },
    {
      title: "confirmation differing only by case",
      bodyFor: (wt) => {
        const upper = wt.toUpperCase();
        expect(upper).not.toBe(wt);
        return { path: wt, confirm: true, confirmation: upper };
      },
    },
    {
      title: "confirmation with trailing platform separator",
      bodyFor: (wt) => ({
        path: wt,
        confirm: true,
        confirmation: wt + path.sep,
      }),
    },
    {
      title: "confirmation with trailing forward slash",
      bodyFor: (wt) => ({ path: wt, confirm: true, confirmation: `${wt}/` }),
    },
  ];

  for (const tc of confirmCases) {
    it(
      `refuses ${tc.title} with 400 and preserves worktree`,
      async () => {
        const repo = makeRepo("confirm-repo");
        const wt = addOwnedWorktree(
          repo,
          `confirm-wt-${confirmCases.indexOf(tc)}`,
          `feature/confirm-${confirmCases.indexOf(tc)}`
        );
        await expectRefused({
          body: tc.bodyFor(wt.worktreePath),
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 400,
          expectedError: /confirmation|confirm/i,
        });
      },
      TEST_TIMEOUT
    );
  }

  it(
    "refuses an unknown nonexistent path under the worktrees root",
    async () => {
      const repo = makeRepo("unknown-path-repo");
      const missingPath = path.join(worktreesDir, "no-such-worktree-dir");
      await expectRefused({
        body: { path: missingPath, confirm: true, confirmation: missingPath },
        worktreePath: missingPath,
        sourceRepo: repo,
        expectedStatus: [400, 409],
        mustBeListed: false,
      });
    },
    TEST_TIMEOUT
  );

  it(
    "refuses a real linked worktree under the worktrees root with no DB ownership record",
    async () => {
      const repo = makeRepo("no-record-repo");
      const wtPath = path.join(worktreesDir, "unrecorded-wt");
      git(repo, [
        "worktree",
        "add",
        "-b",
        "feature/unrecorded-wt",
        "--",
        wtPath,
        "refs/heads/main",
      ]);
      await expectRefused({
        body: { path: wtPath, confirm: true, confirmation: wtPath },
        worktreePath: wtPath,
        sourceRepo: repo,
        expectedStatus: 409,
      });
    },
    TEST_TIMEOUT
  );

  it(
    "refuses a non-Stoa-worktrees-root path even with a raw owned=1 DB row",
    async () => {
      const repo = makeRepo("outside-root-repo");
      const outsideWt = path.join(caseRoot, "outside-stoa-root-wt");
      git(repo, [
        "worktree",
        "add",
        "-b",
        "feature/outside-root",
        "--",
        outsideWt,
        "refs/heads/main",
      ]);
      holder.db
        .prepare(
          `INSERT INTO worktrees
            (id, project_id, repository_path, path, branch_name, base_branch, owned, created_at, updated_at)
           VALUES ('wt-outside-root', NULL, ?, ?, ?, 'main', 1, datetime('now'), datetime('now'))`
        )
        .run(repo, outsideWt, "feature/outside-root");
      await expectRefused({
        body: { path: outsideWt, confirm: true, confirmation: outsideWt },
        worktreePath: outsideWt,
        sourceRepo: repo,
        expectedStatus: 400,
        expectedError: /non-Stoa worktree/i,
      });
    },
    TEST_TIMEOUT
  );

  it(
    "refuses an attached owned=0 row inside the worktrees root",
    async () => {
      const repo = makeRepo("owned-zero-repo");
      const wt = addOwnedWorktree(
        repo,
        "owned-zero-attached",
        "feature/owned-zero-att",
        { owned: false }
      );
      insertSessionRow({
        id: "sess-owned-zero",
        workingDirectory: wt.worktreePath,
        worktreeId: wt.record.id,
        worktreePath: wt.worktreePath,
      });
      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        expectedStatus: [400, 409],
        expectedError: /Only Stoa-owned|in use by a session/i,
      });
    },
    TEST_TIMEOUT
  );

  it(
    "refuses the main source checkout path",
    async () => {
      const repo = makeRepo("main-source-repo");
      await expectRefused({
        body: { path: repo, confirm: true, confirmation: repo },
        worktreePath: repo,
        sourceRepo: repo,
        expectedStatus: [400, 409],
      });
    },
    TEST_TIMEOUT
  );

  it(
    "refuses the main checkout even when it physically sits inside the worktrees root with owned=1",
    async () => {
      const innerMain = makeRepo("main-checkout-inside-root", worktreesDir);
      wtLib.upsertWorktreeRecord({
        path: innerMain,
        repositoryPath: innerMain,
        branchName: "main",
        baseBranch: "main",
        owned: true,
      });
      await expectRefused({
        body: {
          path: innerMain,
          confirm: true,
          confirmation: innerMain,
        },
        worktreePath: innerMain,
        sourceRepo: innerMain,
        // 400 (the .git gitfile check fires before the mainEntry check because a
        // main checkout has a .git directory, not a linked-worktree gitfile).
        expectedStatus: 400,
        expectedError: /gitfile|main repository checkout/i,
      });
      expect(git(innerMain, ["branch", "--list", "main"]).trim()).toContain(
        "main"
      );
    },
    TEST_TIMEOUT
  );

  const sessionRefCases: Array<{
    title: string;
    apply: (
      wt: OwnedWorktreeFixture,
      repo: string
    ) => Parameters<typeof insertSessionRow>[0];
  }> = [
    {
      title: "worktree_id reference only (all path fields outside)",
      apply: (wt, repo) => ({
        id: "s-wt-id",
        workingDirectory: repo,
        currentDirectory: repo,
        worktreeId: wt.record.id,
        worktreePath: null,
      }),
    },
    {
      title: "worktree_path reference only",
      apply: (wt, repo) => ({
        id: "s-wt-path",
        workingDirectory: repo,
        currentDirectory: null,
        worktreeId: null,
        worktreePath: wt.worktreePath,
      }),
    },
    {
      title: "working_directory reference only",
      apply: (wt) => ({
        id: "s-workdir",
        workingDirectory: wt.worktreePath,
        currentDirectory: null,
        worktreeId: null,
        worktreePath: null,
      }),
    },
    {
      title: "current_directory reference only",
      apply: (wt, repo) => ({
        id: "s-curdir",
        workingDirectory: repo,
        currentDirectory: wt.worktreePath,
        worktreeId: null,
        worktreePath: null,
      }),
    },
    {
      title: "working_directory in a subdirectory of the worktree",
      apply: (wt) => ({
        id: "s-sub-workdir",
        workingDirectory: path.join(wt.worktreePath, "src"),
        currentDirectory: null,
        worktreeId: null,
        worktreePath: null,
      }),
    },
    {
      title: "current_directory in a subdirectory of the worktree",
      apply: (wt, repo) => ({
        id: "s-sub-curdir",
        workingDirectory: repo,
        currentDirectory: path.join(wt.worktreePath, "src"),
        worktreeId: null,
        worktreePath: null,
      }),
    },
    {
      title: "worktree_path in a subdirectory of the worktree",
      apply: (wt, repo) => ({
        id: "s-sub-wtpath",
        workingDirectory: repo,
        currentDirectory: null,
        worktreeId: null,
        worktreePath: path.join(wt.worktreePath, "src"),
      }),
    },
  ];

  for (const tc of sessionRefCases) {
    it(
      `refuses removal with 409 for ${tc.title}`,
      async () => {
        const repo = makeRepo("session-ref-repo");
        const wt = addOwnedWorktree(
          repo,
          `sref-${sessionRefCases.indexOf(tc)}`,
          `feature/sref-${sessionRefCases.indexOf(tc)}`
        );
        insertSessionRow(tc.apply(wt, repo));
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
            deleteBranch: true,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
          expectedError: /in use by a session/i,
        });
      },
      TEST_TIMEOUT
    );
  }
});

// ---------------------------------------------------------------------------
// 3. Dirty / untracked / ignored / nested repo / submodule .git file / links
// ---------------------------------------------------------------------------

describe("refusal matrix: content, nested repos, submodule gitfile, and links", () => {
  it(
    "refuses dirty unstaged tracked modification and preserves exact bytes + HEAD",
    async () => {
      const repo = makeRepo("dirty-repo");
      const wt = addOwnedWorktree(repo, "dirty-mod", "feature/dirty-mod");
      fs.writeFileSync(
        path.join(wt.worktreePath, "canary-base.txt"),
        "DIRTY MODIFIED CANARY BYTES\n"
      );
      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
          deleteBranch: true,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        expectedStatus: 409,
        expectedError: /modified, untracked, or ignored files/i,
      });
      expect(git(wt.worktreePath, ["diff", "--name-only"])).toBe(
        "canary-base.txt"
      );
    },
    TEST_TIMEOUT
  );

  it(
    "refuses staged modification and preserves staged diff",
    async () => {
      const repo = makeRepo("staged-repo");
      const wt = addOwnedWorktree(repo, "staged-mod", "feature/staged-mod");
      fs.writeFileSync(
        path.join(wt.worktreePath, "canary-base.txt"),
        "STAGED CANARY BYTES\n"
      );
      git(wt.worktreePath, ["add", "--", "canary-base.txt"]);
      const stagedPatchBefore = git(wt.worktreePath, ["diff", "--cached"]);
      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        expectedStatus: 409,
      });
      expect(git(wt.worktreePath, ["diff", "--cached"])).toBe(
        stagedPatchBefore
      );
    },
    TEST_TIMEOUT
  );

  it(
    "refuses root untracked file canary-untracked.txt",
    async () => {
      const repo = makeRepo("untracked-root-repo");
      const wt = addOwnedWorktree(
        repo,
        "untracked-root",
        "feature/untracked-root"
      );
      fs.writeFileSync(
        path.join(wt.worktreePath, "canary-untracked.txt"),
        "root untracked canary\n"
      );
      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        expectedStatus: 409,
        expectedError: /modified, untracked, or ignored files/i,
      });
    },
    TEST_TIMEOUT
  );

  it(
    "refuses untracked file nested in a brand-new subdirectory (--untracked-files=all)",
    async () => {
      const repo = makeRepo("untracked-nested-repo");
      const wt = addOwnedWorktree(
        repo,
        "untracked-nested",
        "feature/untracked-nested"
      );
      const nestedDir = path.join(
        wt.worktreePath,
        "untracked-parent",
        "deep-child"
      );
      fs.mkdirSync(nestedDir, { recursive: true });
      const nestedFile = path.join(nestedDir, "canary-untracked.txt");
      fs.writeFileSync(nestedFile, "deep untracked canary\n");
      const allStatus = git(wt.worktreePath, [
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
      ]);
      expect(allStatus).toContain("canary-untracked.txt");
      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        expectedStatus: 409,
        expectedError: /modified, untracked, or ignored files/i,
      });
      expect(fs.readFileSync(nestedFile, "utf8")).toBe(
        "deep untracked canary\n"
      );
    },
    TEST_TIMEOUT
  );

  it(
    "refuses ignored file canary-ignored.log even when plain porcelain status is clean",
    async () => {
      const repo = makeRepo("ignored-repo");
      const wt = addOwnedWorktree(repo, "ignored-log", "feature/ignored-log");
      fs.writeFileSync(
        path.join(wt.worktreePath, "canary-ignored.log"),
        "IGNORED LOG SECRET CANARY\n"
      );
      // Sanity: without --ignored the worktree looks completely clean.
      expect(git(wt.worktreePath, ["status", "--porcelain=v1"])).toBe("");
      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        expectedStatus: 409,
        expectedError: /modified, untracked, or ignored files/i,
      });
      expect(
        fs.readFileSync(
          path.join(wt.worktreePath, "canary-ignored.log"),
          "utf8"
        )
      ).toBe("IGNORED LOG SECRET CANARY\n");
    },
    TEST_TIMEOUT
  );

  it(
    "refuses nested `git init` repository (inner .git directory) and preserves its files",
    async () => {
      const repo = makeRepo("nested-git-outer");
      const wt = addOwnedWorktree(
        repo,
        "nested-git-wt",
        "feature/nested-git-wt"
      );
      const inner = path.join(wt.worktreePath, "embedded-inner-repo");
      fs.mkdirSync(inner, { recursive: true });
      git(inner, ["init", "-b", "main"]);
      configureRepo(inner);
      fs.writeFileSync(
        path.join(inner, "inner-canary.txt"),
        "inner repo work\n"
      );
      git(inner, ["add", "--", "inner-canary.txt"]);
      git(inner, ["commit", "-m", "inner commit"]);
      fs.writeFileSync(
        path.join(inner, "inner-wip.txt"),
        "uncommitted inner\n"
      );

      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        expectedStatus: 409,
      });
      expect(fs.lstatSync(path.join(inner, ".git")).isDirectory()).toBe(true);
      expect(fs.readFileSync(path.join(inner, "inner-wip.txt"), "utf8")).toBe(
        "uncommitted inner\n"
      );
      expect(fs.existsSync(path.join(inner, ".git", "HEAD"))).toBe(true);
    },
    TEST_TIMEOUT
  );

  it(
    "refuses a clean initialized submodule whose .git is a FILE (tree walker .git file check)",
    async () => {
      const subSrc = makeRepo("submodule-source");
      fs.writeFileSync(path.join(subSrc, "sub-marker.txt"), "submodule data\n");
      git(subSrc, ["add", "--", "sub-marker.txt"]);
      git(subSrc, ["commit", "-m", "submodule commit"]);

      const repo = makeRepo("submodule-outer");
      git(repo, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        subSrc,
        "vendor/sub",
      ]);
      git(repo, ["commit", "-m", "add submodule to main"]);

      const wt = addOwnedWorktree(repo, "submodule-wt", "feature/submodule-wt");
      git(wt.worktreePath, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "update",
        "--init",
      ]);

      const subGitPath = path.join(wt.worktreePath, "vendor", "sub", ".git");
      expect(fs.lstatSync(subGitPath).isFile()).toBe(true);
      const subGitBytes = fs.readFileSync(subGitPath);
      // Worktree status (including ignored + untracked=all) is genuinely clean so
      // refusal must come from the nested .git file guard, not dirty status.
      expect(statusSignature(wt.worktreePath).stdout).toBe("");

      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
          deleteBranch: true,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        expectedStatus: 409,
        expectedError: /nested repository or submodule/i,
      });
      expect(fs.readFileSync(subGitPath).equals(subGitBytes)).toBe(true);
      expect(
        fs.readFileSync(
          path.join(wt.worktreePath, "vendor", "sub", "sub-marker.txt"),
          "utf8"
        )
      ).toBe("submodule data\n");
    },
    TEST_TIMEOUT
  );

  it(
    "refuses an escaping junction/symlink to an outside temp dir without touching outside bytes",
    async () => {
      const repo = makeRepo("escape-link-repo");
      const wt = addOwnedWorktree(
        repo,
        "escape-link-wt",
        "feature/escape-link"
      );
      const outside = path.join(caseRoot, "outside-escape-target");
      fs.mkdirSync(outside, { recursive: true });
      const outsideFile = path.join(outside, "outside-secret.txt");
      fs.writeFileSync(outsideFile, "outside secret bytes\n");
      const linkPath = path.join(wt.worktreePath, "escape-link");
      fs.symlinkSync(outside, linkPath, isWindows() ? "junction" : "dir");

      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        expectedStatus: [400, 409],
      });
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readFileSync(outsideFile, "utf8")).toBe(
        "outside secret bytes\n"
      );
    },
    TEST_TIMEOUT
  );

  it(
    "refuses a broken link (broken directory junction/symlink whose target is missing)",
    async () => {
      const repo = makeRepo("broken-link-repo");
      const wt = addOwnedWorktree(
        repo,
        "broken-link-wt",
        "feature/broken-link"
      );
      const missingTarget = path.join(caseRoot, "missing-broken-target-xyz");
      expect(fs.existsSync(missingTarget)).toBe(false);
      const linkPath = path.join(wt.worktreePath, "broken-link");
      fs.symlinkSync(missingTarget, linkPath, isWindows() ? "junction" : "dir");
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      const linkTextBefore = fs.readlinkSync(linkPath);
      const plainStatusClean =
        git(wt.worktreePath, ["status", "--porcelain=v1"]).length === 0;

      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        // When plain status does not flag the broken junction (Windows behavior),
        // the tree walker's symlink guard is what refuses.
        expectedStatus: 409,
        expectedError: plainStatusClean
          ? /symlink or junction escaping its root/i
          : undefined,
      });
      expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
      expect(fs.readlinkSync(linkPath)).toBe(linkTextBefore);
      expect(fs.existsSync(missingTarget)).toBe(false);
    },
    TEST_TIMEOUT
  );

  it.skipIf(!canLinkFile)(
    "refuses a broken FILE symlink to a nonexistent file [skipped only when host lacks file-symlink privilege (Windows non-Developer-Mode/non-admin); broken link backed unskipped by broken junction/dir-link test above]",
    async () => {
      const repo = makeRepo("broken-file-sym-repo");
      const wt = addOwnedWorktree(
        repo,
        "broken-file-sym-wt",
        "feature/broken-file-sym"
      );
      const missingFile = path.join(caseRoot, "no-such-target-file.txt");
      const linkPath = path.join(wt.worktreePath, "broken-file-link");
      fs.symlinkSync(missingFile, linkPath, "file");
      try {
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
        });
        expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
        expect(fs.readlinkSync(linkPath)).toBe(missingFile);
      } finally {
        fs.unlinkSync(linkPath);
      }
    },
    TEST_TIMEOUT
  );

  it(
    "refuses a self-referential link pointing back at the worktree root (never loops or deletes)",
    async () => {
      const repo = makeRepo("self-link-repo");
      const wt = addOwnedWorktree(repo, "self-link-wt", "feature/self-link");
      const linkPath = path.join(wt.worktreePath, "self-root-link");
      // Junction on Windows needs no symlink privilege; dir symlink on POSIX.
      const linkType = isWindows()
        ? "junction"
        : canLinkDir
          ? "dir"
          : "junction";
      fs.symlinkSync(wt.worktreePath, linkPath, linkType);
      const linkTextBefore = fs.readlinkSync(linkPath);
      try {
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
        });
        expect(fs.lstatSync(linkPath).isSymbolicLink()).toBe(true);
        expect(fs.readlinkSync(linkPath)).toBe(linkTextBefore);
      } finally {
        fs.unlinkSync(linkPath);
      }

      // Nested self-link in a subdirectory pointing back at worktree root too.
      const nestedSelf = path.join(wt.worktreePath, "src", "nested-self-root");
      fs.symlinkSync(wt.worktreePath, nestedSelf, linkType);
      try {
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
        });
        expect(fs.lstatSync(nestedSelf).isSymbolicLink()).toBe(true);
      } finally {
        fs.unlinkSync(nestedSelf);
      }
    },
    TEST_TIMEOUT
  );
});

// ---------------------------------------------------------------------------
// 4. Branch/HEAD state, worktree lock, server cwd, gitfile gitdir/common dir
// ---------------------------------------------------------------------------

describe("refusal matrix: branch state, lock, process cwd, and gitfile pointers", () => {
  it(
    "refuses ahead/unmerged branch commits not reachable from base refs",
    async () => {
      const repo = makeRepo("ahead-refuse-repo");
      const wt = addOwnedWorktree(repo, "ahead-wt", "feature/ahead-wt");
      fs.writeFileSync(
        path.join(wt.worktreePath, "unmerged.txt"),
        "ahead work\n"
      );
      git(wt.worktreePath, ["add", "--", "unmerged.txt"]);
      git(wt.worktreePath, ["commit", "-m", "unmerged commit"]);
      const aheadSha = git(wt.worktreePath, ["rev-parse", "HEAD"]);
      expect(
        gitResult(repo, ["merge-base", "--is-ancestor", aheadSha, "main"]).code
      ).not.toBe(0);

      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
          deleteBranch: true,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        expectedStatus: 409,
        expectedError: /ahead\/unmerged commits/i,
      });
      expect(git(repo, ["rev-parse", "refs/heads/feature/ahead-wt"])).toBe(
        aheadSha
      );
    },
    TEST_TIMEOUT
  );

  it(
    "refuses detached HEAD worktrees with clean status",
    async () => {
      const repo = makeRepo("detached-repo");
      const wt = addOwnedWorktree(repo, "detached-wt", "feature/detached-wt");
      git(wt.worktreePath, ["checkout", "--detach", "HEAD"]);
      expect(git(wt.worktreePath, ["status", "--porcelain"])).toBe("");

      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        expectedStatus: 409,
        expectedError: /detached or unborn/i,
      });
    },
    TEST_TIMEOUT
  );

  it(
    "refuses an unborn branch (HEAD symbolic ref with no commit object) and keeps ref/worktree intact",
    async () => {
      const repo = makeRepo("unborn-repo");
      const wt = addOwnedWorktree(repo, "unborn-wt", "feature/unborn-seed");
      git(wt.worktreePath, [
        "symbolic-ref",
        "HEAD",
        "refs/heads/unborn-canary-branch",
      ]);
      expect(git(wt.worktreePath, ["symbolic-ref", "HEAD"])).toBe(
        "refs/heads/unborn-canary-branch"
      );
      expect(
        gitResult(wt.worktreePath, ["rev-parse", "--verify", "HEAD"]).code
      ).not.toBe(0);
      const headRefFile = gitResult(wt.worktreePath, [
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
      ]);
      const gitdir = headRefFile.stdout.trim();
      const headFileBytes = fs.readFileSync(path.join(gitdir, "HEAD"));

      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        expectedStatus: 409,
      });

      // Unborn HEAD ref pointer and gitdir HEAD file remain byte-identical.
      expect(git(wt.worktreePath, ["symbolic-ref", "HEAD"])).toBe(
        "refs/heads/unborn-canary-branch"
      );
      expect(
        gitResult(wt.worktreePath, ["rev-parse", "--verify", "HEAD"]).code
      ).not.toBe(0);
      expect(
        fs.readFileSync(path.join(gitdir, "HEAD")).equals(headFileBytes)
      ).toBe(true);
    },
    TEST_TIMEOUT
  );

  it(
    "refuses `git worktree lock` with 409 and preserves locked porcelain state",
    async () => {
      const repo = makeRepo("locked-wt-repo");
      const wt = addOwnedWorktree(repo, "locked-wt", "feature/locked-wt");
      git(repo, ["worktree", "lock", wt.worktreePath]);
      expect(git(repo, ["worktree", "list", "--porcelain"])).toMatch(/locked/);
      try {
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
            deleteBranch: true,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
          expectedError: /locked with git worktree lock/i,
        });
      } finally {
        git(repo, ["worktree", "unlock", wt.worktreePath]);
      }
    },
    TEST_TIMEOUT
  );

  it(
    "refuses when server process.cwd() is mocked inside the target worktree (subdir and root)",
    async () => {
      const repo = makeRepo("proc-cwd-repo");
      const wt = addOwnedWorktree(repo, "proc-cwd-wt", "feature/proc-cwd-wt");
      const cwdSpy = vi.spyOn(process, "cwd");
      try {
        cwdSpy.mockReturnValue(path.join(wt.worktreePath, "src"));
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
          expectedError: /process working directory is inside this worktree/i,
          afterCallBeforeAssert: () => cwdSpy.mockRestore(),
        });

        // Also exact target root (isInsideOrEqual equality arm). Re-arm mock.
        const cwdSpy2 = vi
          .spyOn(process, "cwd")
          .mockReturnValue(wt.worktreePath);
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
          expectedError: /process working directory is inside this worktree/i,
          afterCallBeforeAssert: () => cwdSpy2.mockRestore(),
        });
      } finally {
        cwdSpy.mockRestore();
      }
    },
    TEST_TIMEOUT
  );

  it(
    "refuses `.git` gitfile pointing to the main repo `.git` dir (wrong gitdir == common dir)",
    async () => {
      const repo = makeRepo("wrong-gd-main-repo");
      const wt = addOwnedWorktree(
        repo,
        "wrong-gd-main",
        "feature/wrong-gd-main"
      );
      const gitfile = path.join(wt.worktreePath, ".git");
      const origContent = fs.readFileSync(gitfile, "utf8");
      const origHeadSha = git(wt.worktreePath, ["rev-parse", "HEAD"]);
      try {
        rewriteGitfile(gitfile, `gitdir: ${path.join(repo, ".git")}\n`);
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 400,
          expectedError: /not a linked worktree of this repository/i,
        });
      } finally {
        rewriteGitfile(gitfile, origContent);
      }
      expect(git(wt.worktreePath, ["rev-parse", "HEAD"])).toBe(origHeadSha);
      expect(git(wt.worktreePath, ["status", "--porcelain"])).toBe("");
    },
    TEST_TIMEOUT
  );

  it(
    "refuses `.git` gitfile pointing to a nonexistent gitdir",
    async () => {
      const repo = makeRepo("wrong-gd-missing-repo");
      const wt = addOwnedWorktree(
        repo,
        "wrong-gd-missing",
        "feature/wrong-gd-missing"
      );
      const gitfile = path.join(wt.worktreePath, ".git");
      const origContent = fs.readFileSync(gitfile, "utf8");
      const origHeadSha = git(wt.worktreePath, ["rev-parse", "HEAD"]);
      try {
        rewriteGitfile(
          gitfile,
          `gitdir: ${path.join(caseRoot, "missing-gitdir-pointer")}\n`
        );
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 400,
          expectedError: /Could not resolve owning git repository/i,
        });
      } finally {
        rewriteGitfile(gitfile, origContent);
      }
      expect(git(wt.worktreePath, ["rev-parse", "HEAD"])).toBe(origHeadSha);
      expect(git(wt.worktreePath, ["status", "--porcelain"])).toBe("");
    },
    TEST_TIMEOUT
  );

  it(
    "refuses `.git` gitfile pointing to a different repository's worktree gitdir (wrong gitdir/common dir pair)",
    async () => {
      const repoA = makeRepo("repo-a-wrong-pair");
      const repoB = makeRepo("repo-b-wrong-pair");
      const wtB = addOwnedWorktree(repoB, "wt-b-for-pair", "feature/wt-b-pair");
      const wtBGitDir = git(wtB.worktreePath, [
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
      ]);

      const wtA = addOwnedWorktree(
        repoA,
        "wt-a-target-pair",
        "feature/wt-a-pair"
      );
      const gitfileA = path.join(wtA.worktreePath, ".git");
      const origContentA = fs.readFileSync(gitfileA, "utf8");
      const origHeadA = git(wtA.worktreePath, ["rev-parse", "HEAD"]);
      try {
        rewriteGitfile(gitfileA, `gitdir: ${wtBGitDir}\n`);
        await expectRefused({
          body: {
            path: wtA.worktreePath,
            confirm: true,
            confirmation: wtA.worktreePath,
          },
          worktreePath: wtA.worktreePath,
          sourceRepo: repoA,
          expectedStatus: [400, 409],
        });
      } finally {
        rewriteGitfile(gitfileA, origContentA);
      }
      expect(git(wtA.worktreePath, ["rev-parse", "HEAD"])).toBe(origHeadA);
      expect(git(wtA.worktreePath, ["status", "--porcelain"])).toBe("");
      expect(git(wtB.worktreePath, ["rev-parse", "HEAD"])).toBeTruthy();
    },
    TEST_TIMEOUT
  );

  it(
    "refuses when gitdir `commondir` file points at a different repository's common dir",
    async () => {
      const repoA = makeRepo("repo-a-wrong-common");
      const repoB = makeRepo("repo-b-wrong-common");
      const wt = addOwnedWorktree(
        repoA,
        "wt-wrong-common",
        "feature/wrong-common"
      );
      const gitDir = git(wt.worktreePath, [
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
      ]);
      const commondirFile = path.join(gitDir, "commondir");
      const origCommonBytes = fs.readFileSync(commondirFile);
      const origHead = git(wt.worktreePath, ["rev-parse", "HEAD"]);
      try {
        fs.writeFileSync(
          commondirFile,
          `${path.join(repoB, ".git")}\n`,
          "utf8"
        );
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repoA,
          expectedStatus: [400, 409],
        });
      } finally {
        fs.writeFileSync(commondirFile, origCommonBytes);
      }
      expect(git(wt.worktreePath, ["rev-parse", "HEAD"])).toBe(origHead);
      expect(git(wt.worktreePath, ["status", "--porcelain"])).toBe("");
    },
    TEST_TIMEOUT
  );
});

// ---------------------------------------------------------------------------
// 5. Locked / unreadable status and uncertain merge-base ancestry
// ---------------------------------------------------------------------------

describe("refusal matrix: locked/unreadable status and uncertain merge-base", () => {
  it(
    "refuses when real git status fails on an unreadable/corrupt index file and restores cleanly",
    async () => {
      const repo = makeRepo("corrupt-index-repo");
      const wt = addOwnedWorktree(
        repo,
        "corrupt-index-wt",
        "feature/corrupt-index"
      );
      const gitDir = git(wt.worktreePath, [
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
      ]);
      const indexFile = path.join(gitDir, "index");
      const origIndex = fs.readFileSync(indexFile);
      let sawStatusCall = false;
      try {
        // Git status uses optional locks so a bare index.lock file is ignored by
        // git; corrupting index bytes makes git status itself exit 128 for real.
        fs.writeFileSync(indexFile, Buffer.from("CORRUPT INDEX NOT GIT\0\0\0"));
        expect(gitResult(wt.worktreePath, ["status", "--porcelain"]).code).toBe(
          128
        );
        gitSeam.interceptor = (_cwd, args) => {
          if (args[0] === "status") sawStatusCall = true;
          return undefined;
        };
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
            deleteBranch: true,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
          expectedError: /Could not verify worktree cleanliness with git/i,
        });
      } finally {
        fs.writeFileSync(indexFile, origIndex);
      }
      expect(sawStatusCall).toBe(true);
      expect(git(wt.worktreePath, ["status", "--porcelain"])).toBe("");
    },
    TEST_TIMEOUT
  );

  it(
    "refuses when status check fails with a locked/EBUSY error from runGit",
    async () => {
      const repo = makeRepo("locked-status-repo");
      const wt = addOwnedWorktree(
        repo,
        "locked-status-wt",
        "feature/locked-status"
      );
      let statusAttempts = 0;
      gitSeam.interceptor = (_cwd, args) => {
        if (args[0] === "status") {
          statusAttempts++;
          const err = new Error(
            "EBUSY: resource busy or locked, git status"
          ) as Error & {
            code?: string;
          };
          err.code = "EBUSY";
          throw err;
        }
        return undefined;
      };
      try {
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
          expectedError: /Could not verify worktree cleanliness with git/i,
          afterCallBeforeAssert: () => {
            gitSeam.interceptor = null;
          },
        });
      } finally {
        gitSeam.interceptor = null;
      }
      expect(statusAttempts).toBe(1);
    },
    TEST_TIMEOUT
  );

  // POSIX mode-bit unreadability is genuinely platform-impossible to guarantee on
  // Windows (ACLs ignore mode read bits) or under root (CAP_DAC_OVERRIDE bypasses
  // mode bits). Both are explicit skip reasons; corrupt-index and EBUSY tests above
  // back the status-failure refusal cross-platform without skipping.
  const posixUnreadablePossible =
    !isWindows() && (process.geteuid ? process.geteuid() !== 0 : true);

  it.skipIf(!posixUnreadablePossible)(
    "refuses unreadable index via POSIX chmod 0o000 [explicit skip on Windows where ACLs ignore mode read bits, or root where DAC override bypasses mode bits]",
    async () => {
      const repo = makeRepo("chmod-index-repo");
      const wt = addOwnedWorktree(
        repo,
        "chmod-index-wt",
        "feature/chmod-index"
      );
      const gitDir = git(wt.worktreePath, [
        "rev-parse",
        "--path-format=absolute",
        "--git-dir",
      ]);
      const indexFile = path.join(gitDir, "index");
      try {
        fs.chmodSync(indexFile, 0o000);
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: [400, 409],
        });
      } finally {
        fs.chmodSync(indexFile, 0o644);
      }
      expect(git(wt.worktreePath, ["status", "--porcelain"])).toBe("");
    },
    TEST_TIMEOUT
  );

  /**
   * Dual-base fixture: main at C1 (worktree HEAD, merged into main) and `master`
   * branch at C0 (distinct SHA, C1 is NOT an ancestor of C0). Both base SHAs
   * resolve via refs/heads/main and refs/heads/master in deterministic order.
   */
  function makeDualBaseFixture(dirName: string): {
    repo: string;
    wt: OwnedWorktreeFixture;
    mainSha: string;
    masterSha: string;
  } {
    const repo = makeRepo(`dual-base-${dirName}`);
    const c0 = git(repo, ["rev-parse", "HEAD"]);
    fs.writeFileSync(path.join(repo, "second-main.txt"), "c1\n");
    git(repo, ["add", "--", "second-main.txt"]);
    git(repo, ["commit", "-m", "second main commit"]);
    const mainSha = git(repo, ["rev-parse", "HEAD"]);
    expect(mainSha).not.toBe(c0);
    git(repo, ["branch", "master", c0]);
    const wt = addOwnedWorktree(
      repo,
      `dual-wt-${dirName}`,
      `feature/${dirName}`
    );
    expect(git(wt.worktreePath, ["rev-parse", "HEAD"]).toLowerCase()).toBe(
      mainSha.toLowerCase()
    );
    return {
      repo,
      wt,
      mainSha: mainSha.toLowerCase(),
      masterSha: c0.toLowerCase(),
    };
  }

  it(
    "refuses merge-base exit code 2 (uncertain) even though HEAD is merged, never calling worktree remove",
    async () => {
      const { repo, wt } = makeDualBaseFixture("mb-exit-2");
      expect(
        gitResult(repo, [
          "merge-base",
          "--is-ancestor",
          git(wt.worktreePath, ["rev-parse", "HEAD"]),
          "main",
        ]).code
      ).toBe(0); // genuinely merged without mock

      gitSeam.interceptor = (_cwd, args) => {
        if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
          const err = new Error("fatal: merge-base internal error") as Error & {
            code?: number;
          };
          err.code = 2;
          return Promise.reject(err);
        }
        return undefined;
      };
      try {
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
            deleteBranch: true,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
          expectedError:
            /Could not prove worktree branch is merged into a base branch/i,
          afterCallBeforeAssert: () => {
            gitSeam.interceptor = null;
          },
        });
      } finally {
        gitSeam.interceptor = null;
      }
    },
    TEST_TIMEOUT
  );

  const nonNumericCodes: Array<{ label: string; code: string | undefined }> = [
    { label: 'non-numeric string code "ENOENT"', code: "ENOENT" },
    { label: 'non-numeric string code "EACCES"', code: "EACCES" },
    {
      label: "missing/undefined numeric code (e.g. signal termination)",
      code: undefined,
    },
  ];

  for (const nc of nonNumericCodes) {
    it(
      `refuses merge-base failure with ${nc.label} and never removes worktree`,
      async () => {
        const { repo, wt } = makeDualBaseFixture(
          `mb-nonnum-${String(nc.code)}`
        );
        gitSeam.interceptor = (_cwd, args) => {
          if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
            const err = new Error(
              "spawn failure / non-numeric exit"
            ) as Error & {
              code?: string;
            };
            if (nc.code !== undefined) err.code = nc.code;
            return Promise.reject(err);
          }
          return undefined;
        };
        try {
          await expectRefused({
            body: {
              path: wt.worktreePath,
              confirm: true,
              confirmation: wt.worktreePath,
            },
            worktreePath: wt.worktreePath,
            sourceRepo: repo,
            expectedStatus: 409,
            expectedError:
              /Could not prove worktree branch is merged into a base branch/i,
            afterCallBeforeAssert: () => {
              gitSeam.interceptor = null;
            },
          });
        } finally {
          gitSeam.interceptor = null;
        }
      },
      TEST_TIMEOUT
    );
  }

  it(
    "refuses when merge-base exits 1 for ALL bases on a clean merged branch (not an uncertain error)",
    async () => {
      const { repo, wt } = makeDualBaseFixture("mb-all-one");
      // Unmocked, branch is merged into main (merge-base would exit 0).
      expect(
        gitResult(repo, [
          "merge-base",
          "--is-ancestor",
          git(wt.worktreePath, ["rev-parse", "HEAD"]),
          "main",
        ]).code
      ).toBe(0);

      gitSeam.interceptor = (_cwd, args) => {
        if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
          const err = new Error("not an ancestor (exit 1)") as Error & {
            code?: number;
          };
          err.code = 1;
          return Promise.reject(err);
        }
        return undefined;
      };
      try {
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
          expectedError:
            /Worktree branch has ahead\/unmerged commits relative to the base branch/i,
          afterCallBeforeAssert: () => {
            gitSeam.interceptor = null;
          },
        });
      } finally {
        gitSeam.interceptor = null;
      }
    },
    TEST_TIMEOUT
  );

  it(
    "refuses when first base merge-base exits 1 (resolved not-ancestor) and a later base check is uncertain (exit 2)",
    async () => {
      const { repo, wt, mainSha, masterSha } =
        makeDualBaseFixture("mb-mixed-1-2");
      expect(mainSha).not.toBe(masterSha);
      const seenMergeBases: string[] = [];

      gitSeam.interceptor = (_cwd, args) => {
        if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
          seenMergeBases.push(String(args[3]).toLowerCase());
          const code = args[3].toLowerCase() === mainSha ? 1 : 2;
          const err = new Error(`merge-base exit ${code}`) as Error & {
            code?: number;
          };
          err.code = code;
          return Promise.reject(err);
        }
        return undefined;
      };
      try {
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
          expectedError:
            /Could not prove worktree branch is merged into a base branch/i,
          afterCallBeforeAssert: () => {
            gitSeam.interceptor = null;
          },
        });
      } finally {
        gitSeam.interceptor = null;
      }
      expect(seenMergeBases).toContain(mainSha);
      expect(seenMergeBases).toContain(masterSha);
      // Only the two resolvable bases were checked; no origin/* base checks ran.
      expect(seenMergeBases.length).toBe(2);
    },
    TEST_TIMEOUT
  );

  it(
    "refuses when first base is uncertain (exit 2) even though a later resolved base would prove merged",
    async () => {
      const { repo, wt, mainSha } = makeDualBaseFixture(
        "mb-uncertain-then-merged"
      );
      // Point master at a distinct descendant commit of worktree HEAD so HEAD IS
      // an ancestor of master (exit 0) while master ref SHA differs from main SHA.
      const mainTree = git(repo, ["rev-parse", `${mainSha}^{tree}`]);
      const masterDescSha = git(repo, [
        "commit-tree",
        mainTree,
        "-p",
        mainSha,
        "-m",
        "master descendant of worktree HEAD",
      ]);
      git(repo, ["update-ref", "refs/heads/master", masterDescSha]);
      expect(
        gitResult(repo, ["merge-base", "--is-ancestor", mainSha, masterDescSha])
          .code
      ).toBe(0);
      expect(
        gitResult(repo, ["merge-base", "--is-ancestor", mainSha, mainSha]).code
      ).toBe(0);

      let masterMergeBaseCalled = false;
      gitSeam.interceptor = async (_cwd, args) => {
        if (args[0] === "merge-base" && args[1] === "--is-ancestor") {
          if (String(args[3]).toLowerCase() === mainSha) {
            const err = new Error("uncertain merge-base on main") as Error & {
              code?: number;
            };
            err.code = 2;
            throw err;
          }
          masterMergeBaseCalled = true;
        }
        return undefined; // delegate to real git
      };
      try {
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
          expectedError:
            /Could not prove worktree branch is merged into a base branch/i,
          afterCallBeforeAssert: () => {
            gitSeam.interceptor = null;
          },
        });
      } finally {
        gitSeam.interceptor = null;
      }
      // main is the first base in baseRefs; fail-closed stops before master.
      expect(masterMergeBaseCalled).toBe(false);
    },
    TEST_TIMEOUT
  );

  it(
    "refuses with zero resolvable base branches on REAL git (worktree on main, no master/origin refs)",
    async () => {
      const repo = makeRepo("zero-base-real-repo");
      // Move main checkout off main onto another branch so a linked worktree can
      // hold branch main; then base candidates ["main","master"] minus branchName
      // "main" leaves only master, which does not exist in this repo.
      git(repo, ["checkout", "-b", "trunk-checkout"]);
      const wtPath = path.join(worktreesDir, "wt-on-main-branch");
      git(repo, ["worktree", "add", "--", wtPath, "main"]);
      wtLib.upsertWorktreeRecord({
        path: wtPath,
        repositoryPath: repo,
        branchName: "main",
        baseBranch: "main",
        owned: true,
      });
      expect(git(wtPath, ["symbolic-ref", "HEAD"])).toBe("refs/heads/main");

      gitSeam.calls.length = 0;
      await expectRefused({
        body: { path: wtPath, confirm: true, confirmation: wtPath },
        worktreePath: wtPath,
        sourceRepo: repo,
        expectedStatus: 409,
        expectedError:
          /Could not resolve a base branch to prove commits are merged/i,
      });
      expect(
        gitSeam.calls.some(
          (c) => c.args[0] === "merge-base" && c.args[1] === "--is-ancestor"
        )
      ).toBe(false);
    },
    TEST_TIMEOUT
  );

  it(
    "refuses with zero resolvable base branches when base rev-parse lookups all fail",
    async () => {
      const { repo, wt } = makeDualBaseFixture("zero-base-mocked");
      gitSeam.interceptor = (_cwd, args) => {
        if (
          args[0] === "rev-parse" &&
          args.some((a) => a.endsWith("^{commit}"))
        ) {
          const err = new Error("base ref not found") as Error & {
            code?: number;
          };
          err.code = 1;
          return Promise.reject(err);
        }
        return undefined;
      };
      try {
        await expectRefused({
          body: {
            path: wt.worktreePath,
            confirm: true,
            confirmation: wt.worktreePath,
          },
          worktreePath: wt.worktreePath,
          sourceRepo: repo,
          expectedStatus: 409,
          expectedError:
            /Could not resolve a base branch to prove commits are merged/i,
          afterCallBeforeAssert: () => {
            gitSeam.interceptor = null;
          },
        });
      } finally {
        gitSeam.interceptor = null;
      }
    },
    TEST_TIMEOUT
  );
});

// ---------------------------------------------------------------------------
// 6. Removal happy path and branch safety (merged into main precondition)
// ---------------------------------------------------------------------------

describe("DELETE /api/worktrees happy path and branch safety", () => {
  it(
    "returns 200 { success: true }, removes from git/disk/DB, and keeps a non-feature branch even with deleteBranch: true",
    async () => {
      const repo = makeRepo("happy-nonfeature-repo");
      const branch = "chore/non-feature-cleanup";
      const wt = addOwnedWorktree(repo, "happy-nonfeature", branch);
      expect(
        git(wt.worktreePath, [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
          "--ignored",
        ])
      ).toBe("");
      const branchSha = git(wt.worktreePath, ["rev-parse", "HEAD"]);
      // Explicit merged-into-main precondition.
      expect(
        gitResult(repo, ["merge-base", "--is-ancestor", branchSha, "main"]).code
      ).toBe(0);

      // An unrelated session in the main source checkout must not block removal.
      insertSessionRow({
        id: "sess-unrelated-main",
        workingDirectory: repo,
        worktreePath: null,
        worktreeId: null,
      });
      const sessionsBefore = getSessionRefRows();

      const expectedCanonical = fs.realpathSync(wt.worktreePath);
      gitSeam.calls.length = 0;
      const res = await deleteWorktreeHttp({
        path: wt.worktreePath,
        confirm: true,
        confirmation: wt.worktreePath,
        deleteBranch: true,
      });

      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ success: true });
      expect(body.success).toBe(true);
      expect(body.branchDeleted).toBe(false);
      expect(body.warning).toBeUndefined();

      expect(fs.existsSync(wt.worktreePath)).toBe(false);
      const porcelain = git(repo, ["worktree", "list", "--porcelain"]);
      expect(porcelainWorktreePaths(porcelain)).not.toContain(
        norm(wt.worktreePath)
      );
      expect(
        holder.db
          .prepare("SELECT COUNT(*) AS n FROM worktrees WHERE path = ?")
          .get(wt.worktreePath)
      ).toMatchObject({ n: 0 });
      expect(wtLib.getWorktreeRecordByPath(wt.worktreePath)).toBeNull();

      // Non-feature branch survives untouched at same commit.
      expect(git(repo, ["rev-parse", `refs/heads/${branch}`])).toBe(branchSha);
      expect(git(repo, ["branch", "--list", branch])).toContain(branch);

      // Non-force git worktree remove ran, zero branch deletion commands ran.
      const removeCalls = gitSeam.calls.filter(
        (c) => c.args[0] === "worktree" && c.args[1] === "remove"
      );
      expect(removeCalls.map((c) => c.args)).toEqual([
        ["worktree", "remove", "--", expectedCanonical],
      ]);
      expect(gitSeam.calls.filter((c) => c.args[0] === "branch")).toEqual([]);
      assertNoForbiddenGitOps(gitSeam.calls, { requireNoRemoval: false });
      expectFsRmSpiesUnused();
      expect(getSessionRefRows()).toEqual(sessionsBefore);
    },
    TEST_TIMEOUT
  );

  it(
    "keeps non-feature branch with omitted deleteBranch default too",
    async () => {
      const repo = makeRepo("happy-default-nonfeat-repo");
      const branch = "plain-nonfeature-branch";
      const wt = addOwnedWorktree(repo, "happy-default-nonfeat", branch);
      const branchSha = git(wt.worktreePath, ["rev-parse", "HEAD"]);
      expect(
        gitResult(repo, ["merge-base", "--is-ancestor", branchSha, "main"]).code
      ).toBe(0);

      const res = await deleteWorktreeHttp({
        path: wt.worktreePath,
        confirm: true,
        confirmation: wt.worktreePath,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        success: true,
        branchDeleted: false,
      });
      expect(fs.existsSync(wt.worktreePath)).toBe(false);
      expect(git(repo, ["rev-parse", `refs/heads/${branch}`])).toBe(branchSha);
      expect(
        holder.db
          .prepare("SELECT COUNT(*) AS n FROM worktrees WHERE path = ?")
          .get(wt.worktreePath)
      ).toMatchObject({ n: 0 });
    },
    TEST_TIMEOUT
  );

  it(
    "refuses unmerged feature branch, then with feature/... + deleteBranch: true deletes branch via `git branch -d` only after merge proof",
    async () => {
      const repo = makeRepo("happy-feature-branch-repo");
      const branch = "feature/merged-happy-proof";
      const wt = addOwnedWorktree(repo, "happy-feature-wt", branch);
      fs.writeFileSync(
        path.join(wt.worktreePath, "feature-deliverable.txt"),
        "feature deliverable v1\n"
      );
      git(wt.worktreePath, ["add", "--", "feature-deliverable.txt"]);
      git(wt.worktreePath, ["commit", "-m", "feature deliverable commit"]);
      const branchSha = git(wt.worktreePath, ["rev-parse", "HEAD"]);

      // 1. Merged-into-main precondition: NOT merged into main yet -> refused.
      expect(
        gitResult(repo, ["merge-base", "--is-ancestor", branchSha, "main"]).code
      ).toBe(1);
      await expectRefused({
        body: {
          path: wt.worktreePath,
          confirm: true,
          confirmation: wt.worktreePath,
          deleteBranch: true,
        },
        worktreePath: wt.worktreePath,
        sourceRepo: repo,
        expectedStatus: 409,
        expectedError: /ahead\/unmerged commits/i,
      });
      expect(git(repo, ["rev-parse", `refs/heads/${branch}`])).toBe(branchSha);

      // 2. Merge branch into main with --no-ff (plus main's own new commit) so
      // branch tip is an ANCESTOR of main but main tip != branch tip.
      fs.writeFileSync(path.join(repo, "main-advance.txt"), "main moved\n");
      git(repo, ["add", "--", "main-advance.txt"]);
      git(repo, ["commit", "-m", "main advances before merge"]);
      git(repo, ["merge", "--no-ff", branch, "-m", "merge feature into main"]);
      const mainTip = git(repo, ["rev-parse", "main"]);
      expect(mainTip).not.toBe(branchSha);
      expect(
        gitResult(repo, ["merge-base", "--is-ancestor", branchSha, "main"]).code
      ).toBe(0);

      const expectedCanonical = fs.realpathSync(wt.worktreePath);
      gitSeam.calls.length = 0;
      const res = await deleteWorktreeHttp({
        path: wt.worktreePath,
        confirm: true,
        confirmation: wt.worktreePath,
        deleteBranch: true,
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ success: true, branchDeleted: true });
      expect(body.warning).toBeUndefined();

      expect(fs.existsSync(wt.worktreePath)).toBe(false);
      const porcelain = git(repo, ["worktree", "list", "--porcelain"]);
      expect(porcelainWorktreePaths(porcelain)).not.toContain(
        norm(wt.worktreePath)
      );
      expect(
        holder.db
          .prepare("SELECT COUNT(*) AS n FROM worktrees WHERE path = ?")
          .get(wt.worktreePath)
      ).toMatchObject({ n: 0 });
      expect(wtLib.getWorktreeRecordByPath(wt.worktreePath)).toBeNull();

      // Branch truly deleted from refs/heads.
      expect(
        gitResult(repo, ["rev-parse", "--verify", `refs/heads/${branch}`]).code
      ).not.toBe(0);
      expect(git(repo, ["branch", "--list", branch])).toBe("");
      expect(
        fs.readFileSync(path.join(repo, "feature-deliverable.txt"), "utf8")
      ).toBe("feature deliverable v1\n");

      // Ordered merge-proof -> non-force worktree remove -> `branch -d` argv proof.
      const mergeBaseIndices = gitSeam.calls
        .map((c, i) => ({ c, i }))
        .filter(
          ({ c }) =>
            c.args[0] === "merge-base" &&
            c.args[1] === "--is-ancestor" &&
            String(c.args[2]).toLowerCase() === branchSha.toLowerCase()
        )
        .map(({ i }) => i);
      const removeIndices = gitSeam.calls
        .map((c, i) => ({ c, i }))
        .filter(({ c }) => c.args[0] === "worktree" && c.args[1] === "remove")
        .map(({ i }) => i);
      const branchCalls = gitSeam.calls.filter((c) => c.args[0] === "branch");
      const branchDIndices = gitSeam.calls
        .map((c, i) => ({ c, i }))
        .filter(({ c }) => c.args[0] === "branch" && c.args.includes("-d"))
        .map(({ i }) => i);

      expect(mergeBaseIndices.length).toBeGreaterThanOrEqual(1);
      expect(removeIndices).toHaveLength(1);
      expect(branchDIndices).toHaveLength(1);
      expect(Math.max(...mergeBaseIndices)).toBeLessThan(removeIndices[0]);
      expect(removeIndices[0]).toBeLessThan(branchDIndices[0]);
      expect(gitSeam.calls[removeIndices[0]].args).toEqual([
        "worktree",
        "remove",
        "--",
        expectedCanonical,
      ]);
      expect(branchCalls.map((c) => c.args)).toEqual([
        ["branch", "-d", "--", branch],
      ]);
      assertNoForbiddenGitOps(gitSeam.calls, { requireNoRemoval: false });
      expectFsRmSpiesUnused();
    },
    TEST_TIMEOUT
  );

  it(
    "removes a clean merged feature worktree with deleteBranch: false while keeping its feature branch",
    async () => {
      const repo = makeRepo("happy-keep-feature-repo");
      const branch = "feature/keep-after-remove";
      const wt = addOwnedWorktree(repo, "happy-keep-feature", branch);
      expect(
        git(wt.worktreePath, [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
          "--ignored",
        ])
      ).toBe("");
      const branchSha = git(wt.worktreePath, ["rev-parse", "HEAD"]);
      expect(
        gitResult(repo, ["merge-base", "--is-ancestor", branchSha, "main"]).code
      ).toBe(0);

      gitSeam.calls.length = 0;
      const res = await deleteWorktreeHttp({
        path: wt.worktreePath,
        confirm: true,
        confirmation: wt.worktreePath,
        deleteBranch: false,
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({
        success: true,
        branchDeleted: false,
      });
      expect(fs.existsSync(wt.worktreePath)).toBe(false);
      expect(
        porcelainWorktreePaths(git(repo, ["worktree", "list", "--porcelain"]))
      ).not.toContain(norm(wt.worktreePath));
      expect(
        holder.db
          .prepare("SELECT COUNT(*) AS n FROM worktrees WHERE path = ?")
          .get(wt.worktreePath)
      ).toMatchObject({ n: 0 });
      expect(git(repo, ["rev-parse", `refs/heads/${branch}`])).toBe(branchSha);
      expect(gitSeam.calls.filter((c) => c.args[0] === "branch")).toEqual([]);
      assertNoForbiddenGitOps(gitSeam.calls, { requireNoRemoval: false });
      expectFsRmSpiesUnused();
    },
    TEST_TIMEOUT
  );
});
