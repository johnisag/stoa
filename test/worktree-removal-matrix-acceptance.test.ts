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
import { execFile, execFileSync } from "child_process";
import * as crypto from "crypto";
import fs from "fs";
import * as os from "os";
import * as path from "path";
import * as zlib from "zlib";
import { promisify } from "util";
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
      // Real git execution with the same argv/cwd/timeout and structured
      // stdout/stderr + numeric exit-code errors as lib/git.ts runGit, using
      // execFile's default maxBuffer (outputs here are small git metadata) to
      // avoid per-spawn large-buffer overhead on Windows.
      const { stdout, stderr } = await execFileAsync("git", args, {
        cwd,
        timeout,
        shell: false,
        windowsHide: true,
        encoding: "utf8",
      });
      return { stdout: String(stdout), stderr: String(stderr) };
    },
  };
});

let wtLib: typeof import("@/lib/worktrees");
let worktreesApi: typeof import("@/app/api/worktrees/route");

let rootBase = "";
let fakeHome = "";
let emptyHooksDir = "";
let caseRoot = "";
let trashDir = "";
let trashSeq = 0;
let worktreesDir = "";
let templateDir = "";
let dualBaseTemplateDir = "";
let dualBaseMasterSha = "";
let templateSubOuterDir = "";
let subOriginRepoDir = "";
let subOriginSha = "";
let templateExtrasDir = "";

let canLinkFile = false;
let canLinkDir = false;

const originalEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT,
  PATH: process.env.PATH,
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

const execFileAsync = promisify(execFile);

/** Async twin of gitResult so independent git checks can run concurrently. */
async function gitResultAsync(
  cwd: string,
  args: string[]
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync("git", args, {
      cwd,
      encoding: "utf8",
      shell: false,
      windowsHide: true,
      timeout: 30_000,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    return { code: 0, stdout: String(stdout), stderr: String(stderr) };
  } catch (error) {
    const e = error as {
      code?: unknown;
      stdout?: unknown;
      stderr?: unknown;
      message?: unknown;
    };
    return {
      code: typeof e.code === "number" ? e.code : -1,
      stdout: e.stdout != null ? String(e.stdout) : "",
      stderr: e.stderr != null ? String(e.stderr) : String(e.message ?? ""),
    };
  }
}

async function gitAsync(cwd: string, args: string[]): Promise<string> {
  const r = await gitResultAsync(cwd, args);
  if (r.code !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed (${r.code}) in ${cwd}: ${r.stderr}`
    );
  }
  return r.stdout.trim();
}

function resolveCommonGitDir(cwd: string): string {
  const dirs = resolveGitDirs(cwd);
  if (!dirs) throw new Error(`No git dir found for ${cwd}`);
  return dirs.gitDir;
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

function fwd(p: string): string {
  return p.replace(/\\/g, "/");
}

function readTextOrNull(p: string): string | null {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return null;
  }
}

function resolveGitDirs(
  cwd: string
): { gitDir: string; commonDir: string } | null {
  const dotGit = path.join(cwd, ".git");
  const st = fs.lstatSync(dotGit, { throwIfNoEntry: false });
  if (!st) return null;
  let gitDir: string;
  if (st.isDirectory()) {
    gitDir = dotGit;
  } else if (st.isFile()) {
    const content = readTextOrNull(dotGit);
    const m = content ? /^gitdir:\s*(.+)$/m.exec(content) : null;
    if (!m) return null;
    const raw = m[1].trim();
    gitDir = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
  } else {
    return null;
  }
  if (!fs.existsSync(gitDir)) return null;
  const commondirRaw = readTextOrNull(path.join(gitDir, "commondir"));
  const commonDir = commondirRaw
    ? path.resolve(gitDir, commondirRaw.trim())
    : gitDir;
  if (!fs.existsSync(commonDir)) return null;
  return { gitDir, commonDir };
}

function resolveRefSha(commonDir: string, gitDir: string, ref: string): string {
  for (const base of [commonDir, gitDir]) {
    const content = readTextOrNull(path.join(base, ref));
    if (content !== null) {
      const t = content.trim();
      if (/^[0-9a-f]{40,64}$/i.test(t)) return t.toLowerCase();
    }
  }
  const packed = readTextOrNull(path.join(commonDir, "packed-refs"));
  if (packed) {
    for (const line of packed.split(/\r?\n/)) {
      if (!line || line.startsWith("#") || line.startsWith("^")) continue;
      const idx = line.indexOf(" ");
      if (idx > 0 && line.slice(idx + 1).trim() === ref) {
        const sha = line.slice(0, idx).trim();
        if (/^[0-9a-f]{40,64}$/i.test(sha)) return sha.toLowerCase();
      }
    }
  }
  return "";
}

function readLooseObject(
  commonDir: string,
  sha: string
): { type: string; body: Buffer } | null {
  const file = path.join(commonDir, "objects", sha.slice(0, 2), sha.slice(2));
  if (!fs.existsSync(file)) return null;
  const raw = zlib.inflateSync(fs.readFileSync(file));
  const nul = raw.indexOf(0);
  if (nul < 0) return null;
  const header = raw.subarray(0, nul).toString("ascii");
  const sp = header.indexOf(" ");
  if (sp < 0) return null;
  return { type: header.slice(0, sp), body: raw.subarray(nul + 1) };
}

/** Collect files/dirs for a commit's root tree from loose objects (null if packed). */
function collectTreeEntries(
  commonDir: string,
  commitSha: string
): Array<{ rel: string; mode: string; sha: string }> | null {
  const commitObj = readLooseObject(commonDir, commitSha);
  if (!commitObj || commitObj.type !== "commit") return null;
  const headerLine = commitObj.body.toString("utf8").split("\n", 1)[0];
  const m = /^tree ([0-9a-f]{40,64})$/.exec(headerLine.trim());
  if (!m) return null;
  const out: Array<{ rel: string; mode: string; sha: string }> = [];
  const walk = (treeSha: string, relBase: string): boolean => {
    const obj = readLooseObject(commonDir, treeSha);
    if (!obj || obj.type !== "tree") return false;
    let pos = 0;
    while (pos < obj.body.length) {
      const sp = obj.body.indexOf(0x20, pos);
      const nul = obj.body.indexOf(0, sp + 1);
      if (sp < 0 || nul < 0 || nul + 21 > obj.body.length) return false;
      const mode = obj.body.subarray(pos, sp).toString("ascii");
      const name = obj.body.subarray(sp + 1, nul).toString("utf8");
      const sha = obj.body.subarray(nul + 1, nul + 21).toString("hex");
      pos = nul + 21;
      const rel = relBase ? `${relBase}/${name}` : name;
      if (mode === "40000" || mode === "040000") {
        if (!walk(sha, rel)) return false;
      } else {
        out.push({ rel, mode, sha });
      }
    }
    return true;
  };
  return walk(m[1], "") ? out : null;
}

/** Write a real loose git commit object (one parent on `parentSha`) and return its SHA. */
function writeLooseCommit(
  repo: string,
  parentSha: string,
  message: string
): string {
  const commonDir = resolveGitDirs(repo)!.commonDir;
  const parentObj = readLooseObject(commonDir, parentSha);
  if (!parentObj || parentObj.type !== "commit") {
    throw new Error("Expected loose parent commit object");
  }
  const firstLine = parentObj.body.toString("utf8").split("\n", 1)[0].trim();
  const treeSha = firstLine.slice("tree ".length).trim();
  const ts = Math.floor(Date.now() / 1000);
  const body =
    `tree ${treeSha}\nparent ${parentSha}\n` +
    `author Stoa Matrix Acceptance <wt-matrix@example.invalid> ${ts} +0000\n` +
    `committer Stoa Matrix Acceptance <wt-matrix@example.invalid> ${ts} +0000\n\n${message}\n`;
  const bodyBuf = Buffer.from(body, "utf8");
  const raw = Buffer.concat([
    Buffer.from(`commit ${bodyBuf.length}\0`, "utf8"),
    bodyBuf,
  ]);
  const sha = crypto.createHash("sha1").update(raw).digest("hex");
  const objDir = path.join(commonDir, "objects", sha.slice(0, 2));
  fs.mkdirSync(objDir, { recursive: true });
  fs.writeFileSync(path.join(objDir, sha.slice(2)), zlib.deflateSync(raw));
  return sha;
}

function makeRepo(
  name: string,
  parentDir: string = caseRoot,
  srcTemplate: string = templateDir
): string {
  const repoPath = path.join(parentDir, name);
  fs.mkdirSync(repoPath, { recursive: true });
  fs.cpSync(srcTemplate, repoPath, { recursive: true });
  return repoPath;
}

/**
 * Create a real linked worktree on disk without spawning `git worktree add`.
 * A linked worktree's on-disk layout is plain files: `.git/worktrees/<id>/{HEAD,
 * commondir,gitdir,index}`, a loose branch ref in common `refs/heads`, and a
 * `gitdir:` gitfile at `<worktree>/.git`. Materializes the exact commit tree from
 * loose git objects and copies the matching index; falls back to real
 * `git worktree add` whenever any precondition is not met.
 */
function createLinkedWorktree(
  repo: string,
  worktreePath: string,
  branch: string,
  opts?: { baseRef?: string; createBranch?: boolean }
): void {
  const createBranch = opts?.createBranch ?? true;
  const baseRef = opts?.baseRef ?? "refs/heads/main";
  const dirs = resolveGitDirs(repo);
  if (dirs) {
    const baseRefSha = resolveRefSha(dirs.commonDir, dirs.gitDir, baseRef);
    const headRefName = branch.startsWith("refs/heads/")
      ? branch
      : `refs/heads/${branch}`;
    const repoHead = headState(repo);
    const refFile = path.join(dirs.commonDir, headRefName);
    const indexFile = path.join(dirs.commonDir, "index");
    const okPreconditions =
      Boolean(baseRefSha) &&
      (!createBranch || !fs.existsSync(refFile)) &&
      repoHead.sha.toLowerCase() === baseRefSha &&
      fs.existsSync(indexFile) &&
      !fs.existsSync(worktreePath);
    if (okPreconditions) {
      const entries = collectTreeEntries(dirs.commonDir, baseRefSha);
      if (entries) {
        fs.mkdirSync(worktreePath, { recursive: true });
        for (const e of entries) {
          const dest = path.join(worktreePath, ...e.rel.split("/"));
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          if (e.mode === "160000") {
            fs.mkdirSync(dest, { recursive: true });
          } else if (e.mode === "120000") {
            const obj = readLooseObject(dirs.commonDir, e.sha);
            if (!obj) break;
            fs.symlinkSync(obj.body.toString("utf8"), dest);
          } else {
            fs.writeFileSync(
              dest,
              readLooseObject(dirs.commonDir, e.sha)!.body
            );
          }
        }
        const metaBase = path.join(dirs.commonDir, "worktrees");
        const baseId =
          path.basename(worktreePath).replace(/[^A-Za-z0-9._-]/g, "-") || "wt";
        let metaDir = path.join(metaBase, baseId);
        let seq = 1;
        while (fs.existsSync(metaDir)) {
          metaDir = path.join(metaBase, `${baseId}-${seq++}`);
        }
        fs.mkdirSync(metaDir, { recursive: true });
        fs.writeFileSync(path.join(metaDir, "HEAD"), `ref: ${headRefName}\n`);
        fs.writeFileSync(path.join(metaDir, "commondir"), "../..\n");
        fs.writeFileSync(
          path.join(metaDir, "gitdir"),
          `${fwd(path.join(worktreePath, ".git"))}\n`
        );
        fs.copyFileSync(indexFile, path.join(metaDir, "index"));
        fs.writeFileSync(
          path.join(worktreePath, ".git"),
          `gitdir: ${fwd(metaDir)}\n`
        );
        if (createBranch) {
          fs.mkdirSync(path.dirname(refFile), { recursive: true });
          fs.writeFileSync(refFile, `${baseRefSha}\n`);
        }
        return;
      }
    }
  }
  git(
    repo,
    createBranch
      ? ["worktree", "add", "-b", branch, "--", worktreePath, baseRef]
      : ["worktree", "add", "--", worktreePath, branch]
  );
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
  createLinkedWorktree(repo, worktreePath, branch, { baseRef });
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
  const dirs = resolveGitDirs(cwd);
  if (!dirs) return { code: 128, sha: "", symref: "" };
  const raw = readTextOrNull(path.join(dirs.gitDir, "HEAD"));
  if (raw === null) return { code: 128, sha: "", symref: "" };
  const text = raw.trim();
  if (text.startsWith("ref:")) {
    const symref = text.slice("ref:".length).trim();
    const sha = resolveRefSha(dirs.commonDir, dirs.gitDir, symref);
    return { code: sha ? 0 : 128, sha, symref };
  }
  const sha = /^[0-9a-f]{40,64}$/i.test(text) ? text.toLowerCase() : "";
  return { code: sha ? 0 : 128, sha, symref: "" };
}

/**
 * Pure-fs equivalent of `git worktree list --porcelain` identity/HEAD/lock state
 * for ground-truth before/after equality (zero git spawns).
 */
function worktreeRegistrationSnapshot(sourceRepo: string): Array<{
  path: string;
  head: string | null;
  locked: string | null;
  gitdir: string | null;
}> {
  const dirs = resolveGitDirs(sourceRepo);
  if (!dirs) return [];
  const mainPath =
    path.basename(dirs.commonDir).toLowerCase() === ".git"
      ? path.dirname(dirs.commonDir)
      : sourceRepo;
  const out: Array<{
    path: string;
    head: string | null;
    locked: string | null;
    gitdir: string | null;
  }> = [
    {
      path: norm(mainPath),
      head: readTextOrNull(path.join(dirs.gitDir, "HEAD"))?.trim() ?? null,
      locked: null,
      gitdir: null,
    },
  ];
  const wtMetaRoot = path.join(dirs.commonDir, "worktrees");
  if (fs.existsSync(wtMetaRoot)) {
    const names = fs
      .readdirSync(wtMetaRoot, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name)
      .sort();
    for (const name of names) {
      const meta = path.join(wtMetaRoot, name);
      const gitdirRaw = readTextOrNull(path.join(meta, "gitdir"));
      const gitdir = gitdirRaw !== null ? gitdirRaw.trim() : null;
      const absGitfile = gitdir
        ? path.isAbsolute(gitdir)
          ? gitdir
          : path.resolve(meta, gitdir)
        : "";
      const wtPath = absGitfile.replace(/[\\/]\.git$/i, "");
      out.push({
        path: norm(wtPath || meta),
        head: readTextOrNull(path.join(meta, "HEAD"))?.trim() ?? null,
        locked: readTextOrNull(path.join(meta, "locked")),
        gitdir,
      });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function porcelainWorktreePaths(stdout: string): string[] {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => norm(line.slice("worktree ".length)));
}

function assertNoForbiddenGitOps(
  calls: ReadonlyArray<{ args: string[] }>,
  opts: { requireNoRemoval: boolean }
): void {
  const violations: string[] = [];
  for (const c of calls) {
    if (c.args.includes("--force")) {
      violations.push(`argv must never contain --force: ${c.args.join(" ")}`);
    }
    if (c.args.includes("-f")) {
      violations.push(`argv must never contain -f: ${c.args.join(" ")}`);
    }
    if (c.args[0] === "branch" && c.args.includes("-D")) {
      violations.push(`never force-delete branches (-D): ${c.args.join(" ")}`);
    }
  }
  if (opts.requireNoRemoval) {
    for (const c of calls) {
      if (c.args[0] === "worktree" && c.args[1] === "remove") {
        violations.push(
          `refusal must never call git worktree remove: ${c.args.join(" ")}`
        );
      }
      if (
        c.args[0] === "branch" &&
        c.args.some(
          (a) => a === "-d" || a === "--delete" || a === "--delete-force"
        )
      ) {
        violations.push(
          `refusal must never delete branches: ${c.args.join(" ")}`
        );
      }
    }
  }
  expect(violations, violations.join("\n")).toEqual([]);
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
  const regBefore = worktreeRegistrationSnapshot(exp.sourceRepo);
  const listedPathsBefore = regBefore.map((r) => r.path);
  if (exp.mustBeListed !== false) {
    expect(listedPathsBefore).toContain(norm(exp.worktreePath));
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

  // Directory still present and every tracked/untracked/ignored file byte and
  // symlink target identical, gitfile bytes identical, and HEAD/ref identical.
  expect(fs.existsSync(exp.worktreePath)).toBe(dirExistsBefore);
  expect(snapshotWorktreeTree(exp.worktreePath)).toEqual(treeBefore);
  expect(headState(exp.worktreePath)).toEqual(headBefore);
  // Refusal never mutates the index or working tree through git either.
  const forbiddenMutatingGit = new Set([
    "add",
    "rm",
    "reset",
    "checkout",
    "restore",
    "switch",
    "clean",
    "stash",
    "commit",
    "update-index",
    "read-tree",
  ]);
  expect(
    windowCalls.filter((c) => forbiddenMutatingGit.has(c.args[0]))
  ).toEqual([]);
  expect(worktreeRegistrationSnapshot(exp.sourceRepo)).toEqual(regBefore);
  if (exp.mustBeListed !== false) {
    expect(regBefore.map((r) => r.path)).toContain(norm(exp.worktreePath));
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
  // Use native realpath so Windows 8.3 short names in os.tmpdir() (RUNNER~1 on
  // GitHub Actions) expand to the same long path git reports in porcelain.
  rootBase = fs.realpathSync.native(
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
  // Prefer mingw64/bin/git.exe directly over Git for Windows' cmd/git.exe wrapper
  // (when cmd/ precedes it on PATH) to avoid double process creation per spawn.
  if (isWindows()) {
    const execPath = execFileSync("git", ["--exec-path"], {
      encoding: "utf8",
      windowsHide: true,
    }).trim();
    const realGitBinDir = path.resolve(execPath, "..", "..", "bin");
    if (fs.existsSync(path.join(realGitBinDir, "git.exe"))) {
      process.env.PATH =
        realGitBinDir + path.delimiter + (process.env.PATH ?? "");
    }
  }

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
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  createSchema(database);
  holder.db = database;

  // Dynamic import AFTER HOME/USERPROFILE so WORKTREES_DIR binds to fakeHome.
  wtLib = await import("@/lib/worktrees");
  worktreesApi = await import("@/app/api/worktrees/route");

  worktreesDir = path.resolve(wtLib.getWorktreesDir());
  trashDir = path.join(rootBase, "after-each-trash");
  fs.mkdirSync(trashDir, { recursive: true });
  const expectedWorktreesDir = path.resolve(fakeHome, ".stoa", "worktrees");
  if (worktreesDir !== expectedWorktreesDir) {
    throw new Error(
      `Refusing to run worktree tests outside temp home: ${worktreesDir} !== ${expectedWorktreesDir}`
    );
  }

  // Build one tiny template repository ONCE (~3 git spawns total) and clone it
  // per test via fs.cpSync (zero git spawns per test). Plain `git init` repos have
  // no absolute self-paths inside `.git`, so each copy is a fully independent repo.
  templateDir = path.join(rootBase, "template-repo");
  fs.mkdirSync(templateDir, { recursive: true });
  git(templateDir, ["init", "-q", "-b", "main"]);
  // Sample hooks are unused (core.hooksPath points at emptyHooksDir); dropping
  // them from the template keeps per-test copies and cleanups tiny.
  fs.rmSync(path.join(templateDir, ".git", "hooks"), {
    recursive: true,
    force: true,
  });
  fs.appendFileSync(
    path.join(templateDir, ".git", "config"),
    [
      "",
      "[user]",
      "\tname = Stoa Matrix Acceptance",
      "\temail = wt-matrix@example.invalid",
      "[commit]",
      "\tgpgsign = false",
      "[tag]",
      "\tgpgsign = false",
      "[core]",
      "\tautocrlf = false",
      `\thooksPath = ${fwd(emptyHooksDir)}`,
      "",
    ].join("\n")
  );
  fs.writeFileSync(
    path.join(templateDir, "canary-base.txt"),
    "base canary bytes v1\n"
  );
  fs.writeFileSync(
    path.join(templateDir, ".gitignore"),
    "*.log\nnode_modules/\n"
  );
  fs.mkdirSync(path.join(templateDir, "src"), { recursive: true });
  fs.writeFileSync(
    path.join(templateDir, "src", "keep.ts"),
    "export const keep = true;\n"
  );
  git(templateDir, [
    "add",
    "--",
    ".gitignore",
    "canary-base.txt",
    "src/keep.ts",
  ]);
  git(templateDir, ["commit", "-q", "-m", "base commit"]);
  // Lets `git symbolic-ref refs/remotes/origin/HEAD` resolve `origin/HEAD` to
  // `main` in one git call instead of falling back to extra `rev-parse` probes.
  fs.mkdirSync(path.join(templateDir, ".git", "refs", "remotes", "origin"), {
    recursive: true,
  });
  fs.writeFileSync(
    path.join(templateDir, ".git", "refs", "remotes", "origin", "HEAD"),
    "ref: refs/remotes/origin/main\n"
  );

  // Dual-base template (main at C1, master at C0 != C1) and a pre-built
  // outer-repo-with-submodule template built once, concurrently.
  dualBaseTemplateDir = path.join(rootBase, "template-dual-base");
  templateSubOuterDir = path.join(rootBase, "template-sub-outer");
  const subOriginDir = path.join(rootBase, "submodule-origin-src");
  fs.cpSync(templateDir, dualBaseTemplateDir, { recursive: true });
  fs.cpSync(templateDir, templateSubOuterDir, { recursive: true });
  fs.cpSync(templateDir, subOriginDir, { recursive: true });
  const c0 = headState(dualBaseTemplateDir).sha;

  fs.writeFileSync(path.join(dualBaseTemplateDir, "second-main.txt"), "c1\n");
  fs.writeFileSync(
    path.join(subOriginDir, "sub-marker.txt"),
    "submodule data\n"
  );

  await Promise.all([
    (async () => {
      await gitAsync(dualBaseTemplateDir, ["add", "--", "second-main.txt"]);
      await gitAsync(dualBaseTemplateDir, [
        "commit",
        "-q",
        "-m",
        "second main commit",
      ]);
      fs.writeFileSync(
        path.join(dualBaseTemplateDir, ".git", "refs", "heads", "master"),
        `${c0}\n`
      );
    })(),
    (async () => {
      await gitAsync(subOriginDir, ["add", "--", "sub-marker.txt"]);
      await gitAsync(subOriginDir, ["commit", "-q", "-m", "submodule commit"]);
      const subSha = headState(subOriginDir).sha;
      subOriginRepoDir = subOriginDir;
      subOriginSha = subSha;
      // Commit .gitmodules + gitlink entry directly in index (no `submodule add`
      // clone fan-out); submodule initialized once below in a template copy.
      fs.writeFileSync(
        path.join(templateSubOuterDir, ".gitmodules"),
        `[submodule "vendor/sub"]\n\tpath = vendor/sub\n\turl = ${fwd(subOriginDir)}\n`
      );
      fs.appendFileSync(
        path.join(templateSubOuterDir, ".git", "config"),
        `\n[submodule "vendor/sub"]\n\turl = ${fwd(subOriginDir)}\n\tactive = true\n`
      );
      fs.mkdirSync(path.join(templateSubOuterDir, "vendor", "sub"), {
        recursive: true,
      });
      await gitAsync(templateSubOuterDir, [
        "update-index",
        "--add",
        "--cacheinfo",
        `160000,${subSha},vendor/sub`,
      ]);
      await gitAsync(templateSubOuterDir, ["add", "--", ".gitmodules"]);
      await gitAsync(templateSubOuterDir, [
        "commit",
        "-q",
        "-m",
        "add submodule to main",
      ]);
    })(),
    (async () => {
      // Pre-tracked seed files let tests commit modifications with a single
      // `git commit -am` instead of separate `git add` + `git commit` spawns.
      templateExtrasDir = path.join(rootBase, "template-extras");
      fs.cpSync(templateDir, templateExtrasDir, { recursive: true });
      for (const f of [
        "ahead-one.txt",
        "ahead-two.txt",
        "behind-one.txt",
        "unmerged.txt",
        "feature-deliverable.txt",
        "main-advance.txt",
      ]) {
        fs.writeFileSync(path.join(templateExtrasDir, f), "seed\n");
      }
      await gitAsync(templateExtrasDir, ["add", "--", "."]);
      await gitAsync(templateExtrasDir, [
        "commit",
        "-q",
        "-m",
        "seed tracked extras",
      ]);
    })(),
  ]);
  dualBaseMasterSha = c0.toLowerCase();

  // Verify pure-fs HEAD / registration snapshots and fast linked worktrees
  // against real git output once before the suite relies on them.
  const probeRepo = makeRepo("fs-helper-probe", rootBase);
  const probeWtPath = path.join(rootBase, "fs-helper-probe-wt");
  createLinkedWorktree(probeRepo, probeWtPath, "feature/fs-helper-probe");
  try {
    const [headSha, headSymref, cleanStatus, realPorcelain] = await Promise.all(
      [
        gitAsync(probeWtPath, ["rev-parse", "HEAD"]),
        gitAsync(probeWtPath, ["symbolic-ref", "-q", "HEAD"]),
        gitResultAsync(probeWtPath, [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
          "--ignored",
        ]),
        gitAsync(probeRepo, ["worktree", "list", "--porcelain"]),
      ]
    );
    expect(headState(probeWtPath)).toEqual({
      code: 0,
      sha: headSha,
      symref: headSymref,
    });
    expect(cleanStatus.stdout).toBe("");
    expect(porcelainWorktreePaths(realPorcelain)).toEqual(
      expect.arrayContaining([norm(probeRepo), norm(probeWtPath)])
    );
    expect(worktreeRegistrationSnapshot(probeRepo).map((r) => r.path)).toEqual(
      expect.arrayContaining([norm(probeRepo), norm(probeWtPath)])
    );
    const probeGitDir = resolveCommonGitDir(probeWtPath);
    fs.writeFileSync(path.join(probeGitDir, "HEAD"), `${headSha}\n`);
    expect(headState(probeWtPath).symref).toBe("");
    const detachedOut = await gitAsync(probeWtPath, ["rev-parse", "HEAD"]);
    expect(headState(probeWtPath).sha).toBe(detachedOut);
    fs.writeFileSync(
      path.join(probeGitDir, "HEAD"),
      "ref: refs/heads/unborn-probe\n"
    );
    expect(headState(probeWtPath).code).not.toBe(0);
    const [unbornSym, unbornRev] = await Promise.all([
      gitAsync(probeWtPath, ["symbolic-ref", "-q", "HEAD"]),
      gitResultAsync(probeWtPath, ["rev-parse", "--verify", "HEAD"]),
    ]);
    expect(unbornSym).toBe("refs/heads/unborn-probe");
    expect(unbornRev.code).not.toBe(0);
    fs.writeFileSync(
      path.join(probeGitDir, "HEAD"),
      "ref: refs/heads/feature/fs-helper-probe\n"
    );
    await gitAsync(probeRepo, ["worktree", "remove", "--", probeWtPath]);
  } finally {
    if (fs.existsSync(probeWtPath)) {
      git(probeWtPath, [
        "symbolic-ref",
        "HEAD",
        "refs/heads/feature/fs-helper-probe",
      ]);
      git(probeRepo, ["worktree", "remove", "--", probeWtPath]);
    }
  }
  fs.rmSync(probeRepo, { recursive: true, force: true });

  await fs.promises.rm(probeDir, {
    recursive: true,
    force: true,
    maxRetries: 5,
  });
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
  restoreEnvVar("PATH");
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
  // O(1) directory renames out of the way per test instead of ~60 sequential
  // recursive Windows rm walks; everything lands under rootBase and is removed
  // in one pass by afterAll.
  const moves: Array<[string, string]> = [];
  if (caseRoot && fs.existsSync(caseRoot)) {
    moves.push([caseRoot, path.join(trashDir, path.basename(caseRoot))]);
  }
  if (fs.existsSync(worktreesDir)) {
    moves.push([worktreesDir, path.join(trashDir, `wt-trash-${trashSeq++}`)]);
  }
  for (const [src, dst] of moves) {
    try {
      fs.renameSync(src, dst);
    } catch {
      // Leave in place; afterAll recursive rm handles it.
    }
  }
  fs.mkdirSync(worktreesDir, { recursive: true });
}, TEST_TIMEOUT);

interface WorktreeRow {
  path: string;
  branch: string;
  projectId: string;
  projectName: string;
  attached: boolean;
  sessionId: string | null;
  sessionName: string | null;
  sessions: Array<{ id: string; name: string }>;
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
      createLinkedWorktree(repo, extPath, "feature/shape-external");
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
        "sessions",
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
      expect(attachedRow?.sessions).toEqual([
        { id: "sess-shape-1", name: "Row Shape Agent" },
      ]);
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

      const repoAlpha = makeRepo("a-alpha-repo", caseRoot, templateExtrasDir);
      await gitAsync(repoAlpha, ["remote", "add", "origin", originBare]);
      // Seed refs/remotes/origin/main at base commit directly (exact loose ref
      // git fetch/push writes) without spawning push/receive-pack helpers.
      const originMainRefFile = path.join(
        repoAlpha,
        ".git",
        "refs",
        "remotes",
        "origin",
        "main"
      );
      fs.mkdirSync(path.dirname(originMainRefFile), { recursive: true });
      fs.writeFileSync(originMainRefFile, `${headState(repoAlpha).sha}\n`);

      const attachedWt = addOwnedWorktree(
        repoAlpha,
        "alpha-attached-wt",
        "feature/alpha-attached"
      );
      // Point feature/alpha-attached upstream at origin/main via direct config
      // append (avoids rewriting .git/config while commits read it on Windows).
      fs.appendFileSync(
        path.join(repoAlpha, ".git", "config"),
        [
          "",
          '[branch "feature/alpha-attached"]',
          "\tremote = origin",
          "\tmerge = refs/heads/main",
          "",
        ].join("\n")
      );
      // Branch-ahead commits and main-ahead commit touch separate indexes and
      // separate branch refs -> run the two commit chains concurrently.
      await Promise.all([
        (async () => {
          // Compare against origin/main so ahead/behind are non-zero on both sides.
          fs.writeFileSync(
            path.join(attachedWt.worktreePath, "ahead-one.txt"),
            "one\n"
          );
          await gitAsync(attachedWt.worktreePath, [
            "commit",
            "-q",
            "-am",
            "ahead 1",
          ]);
          fs.writeFileSync(
            path.join(attachedWt.worktreePath, "ahead-two.txt"),
            "two\n"
          );
          await gitAsync(attachedWt.worktreePath, [
            "commit",
            "-q",
            "-am",
            "ahead 2",
          ]);
        })(),
        (async () => {
          // Advance origin/main by one commit not in the worktree -> behind = 1.
          fs.writeFileSync(path.join(repoAlpha, "behind-one.txt"), "behind\n");
          await gitAsync(repoAlpha, [
            "commit",
            "-q",
            "-am",
            "base moves ahead",
          ]);
          // Advance origin/main remote-tracking ref to new main tip (as fetch would).
          fs.writeFileSync(originMainRefFile, `${headState(repoAlpha).sha}\n`);
        })(),
      ]);

      // Dirty: unstaged tracked edit + staged new file + untracked file.
      fs.writeFileSync(
        path.join(attachedWt.worktreePath, "canary-base.txt"),
        "dirty unstaged canary\n"
      );
      fs.writeFileSync(
        path.join(attachedWt.worktreePath, "staged-canary.txt"),
        "staged\n"
      );
      await gitAsync(attachedWt.worktreePath, [
        "add",
        "--",
        "staged-canary.txt",
      ]);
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

      // Subprocess ground truth for ahead/behind/dirty (run concurrently).
      const [revCountOut, dirtyStatusOut, orphanCleanStatus] =
        await Promise.all([
          gitAsync(attachedWt.worktreePath, [
            "rev-list",
            "--left-right",
            "--count",
            "HEAD...@{upstream}",
          ]),
          gitAsync(attachedWt.worktreePath, ["status", "--porcelain=v1"]),
          gitAsync(orphanZ.worktreePath, [
            "status",
            "--porcelain=v1",
            "--ignored",
            "--untracked-files=all",
          ]),
        ]);
      const revCount = revCountOut.split(/\s+/).map(Number);
      const expectedAhead = revCount[0];
      const expectedBehind = revCount[1];
      expect(expectedAhead).toBe(2);
      expect(expectedBehind).toBe(1);
      const groundTruthDirty = dirtyStatusOut.trim().length > 0;
      expect(groundTruthDirty).toBe(true);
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
      createLinkedWorktree(repo, wtPath, "feature/unrecorded-wt");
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
      createLinkedWorktree(repo, outsideWt, "feature/outside-root");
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
      expect(headState(innerMain).symref).toBe("refs/heads/main");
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
      expect(await gitAsync(wt.worktreePath, ["diff", "--name-only"])).toBe(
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
      await gitAsync(wt.worktreePath, ["add", "--", "canary-base.txt"]);
      const stagedPatchBefore = await gitAsync(wt.worktreePath, [
        "diff",
        "--cached",
      ]);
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
      expect(await gitAsync(wt.worktreePath, ["diff", "--cached"])).toBe(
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
      const allStatus = await gitAsync(wt.worktreePath, [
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
      expect(
        await gitAsync(wt.worktreePath, ["status", "--porcelain=v1"])
      ).toBe("");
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
      fs.cpSync(templateDir, inner, { recursive: true });
      fs.writeFileSync(
        path.join(inner, "inner-canary.txt"),
        "inner repo work\n"
      );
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
      const repo = makeRepo("submodule-outer", caseRoot, templateSubOuterDir);
      const wt = addOwnedWorktree(repo, "submodule-wt", "feature/submodule-wt");
      // Materialize the initialized submodule via pure fs (same on-disk layout
      // `git submodule update --init` produces in a linked worktree): gitdir at
      // worktrees/<id>/modules/vendor/sub (objects/refs/index from subOrigin),
      // detached HEAD at subOriginSha, working tree files, and .git gitfile.
      const wtDirs = resolveGitDirs(wt.worktreePath);
      expect(wtDirs).not.toBeNull();
      const subModuleDest = path.join(
        wtDirs!.gitDir,
        "modules",
        "vendor",
        "sub"
      );
      fs.cpSync(path.join(subOriginRepoDir, ".git"), subModuleDest, {
        recursive: true,
      });
      const dstSubTree = path.join(wt.worktreePath, "vendor", "sub");
      fs.writeFileSync(path.join(subModuleDest, "HEAD"), `${subOriginSha}\n`);
      fs.appendFileSync(
        path.join(subModuleDest, "config"),
        `\n[core]\n\tworktree = ${fwd(dstSubTree)}\n\tbare = false\n`
      );
      for (const ent of fs.readdirSync(subOriginRepoDir)) {
        if (ent === ".git") continue;
        fs.cpSync(
          path.join(subOriginRepoDir, ent),
          path.join(dstSubTree, ent),
          {
            recursive: true,
          }
        );
      }
      fs.writeFileSync(
        path.join(dstSubTree, ".git"),
        `gitdir: ${fwd(subModuleDest)}\n`
      );

      const subGitPath = path.join(wt.worktreePath, "vendor", "sub", ".git");
      expect(fs.lstatSync(subGitPath).isFile()).toBe(true);
      const subGitBytes = fs.readFileSync(subGitPath);
      // Worktree status (including ignored + untracked=all) is genuinely clean so
      // refusal must come from the nested .git file guard, not dirty status.
      expect(
        await gitAsync(wt.worktreePath, [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
          "--ignored",
        ])
      ).toBe("");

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
        (await gitAsync(wt.worktreePath, ["status", "--porcelain=v1"]))
          .length === 0;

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
      const repo = makeRepo("ahead-refuse-repo", caseRoot, templateExtrasDir);
      const wt = addOwnedWorktree(repo, "ahead-wt", "feature/ahead-wt");
      fs.writeFileSync(
        path.join(wt.worktreePath, "unmerged.txt"),
        "ahead work\n"
      );
      await gitAsync(wt.worktreePath, [
        "commit",
        "-q",
        "-am",
        "unmerged commit",
      ]);
      const aheadSha = headState(wt.worktreePath).sha;
      expect(
        (
          await gitResultAsync(repo, [
            "merge-base",
            "--is-ancestor",
            aheadSha,
            "main",
          ])
        ).code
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
      expect(
        await gitAsync(repo, ["rev-parse", "refs/heads/feature/ahead-wt"])
      ).toBe(aheadSha);
    },
    TEST_TIMEOUT
  );

  it(
    "refuses detached HEAD worktrees with clean status",
    async () => {
      const repo = makeRepo("detached-repo");
      const wt = addOwnedWorktree(repo, "detached-wt", "feature/detached-wt");
      const gitdir = resolveCommonGitDir(wt.worktreePath);
      const sha = headState(wt.worktreePath).sha;
      fs.writeFileSync(path.join(gitdir, "HEAD"), `${sha}\n`);
      const [cleanOut, headAfter] = await Promise.all([
        gitAsync(wt.worktreePath, ["status", "--porcelain"]),
        gitAsync(wt.worktreePath, ["rev-parse", "HEAD"]),
      ]);
      expect(cleanOut).toBe("");
      expect(headAfter).toBe(sha);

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
      const gitdir = resolveCommonGitDir(wt.worktreePath);
      fs.writeFileSync(
        path.join(gitdir, "HEAD"),
        "ref: refs/heads/unborn-canary-branch\n"
      );
      const [symBefore, verifyBefore] = await Promise.all([
        gitAsync(wt.worktreePath, ["symbolic-ref", "HEAD"]),
        gitResultAsync(wt.worktreePath, ["rev-parse", "--verify", "HEAD"]),
      ]);
      expect(symBefore).toBe("refs/heads/unborn-canary-branch");
      expect(verifyBefore.code).not.toBe(0);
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
      const [symAfter, verifyAfter] = await Promise.all([
        gitAsync(wt.worktreePath, ["symbolic-ref", "HEAD"]),
        gitResultAsync(wt.worktreePath, ["rev-parse", "--verify", "HEAD"]),
      ]);
      expect(symAfter).toBe("refs/heads/unborn-canary-branch");
      expect(verifyAfter.code).not.toBe(0);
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
      const metaDir = resolveCommonGitDir(wt.worktreePath);
      const lockFile = path.join(metaDir, "locked");
      fs.writeFileSync(lockFile, "");
      expect(await gitAsync(repo, ["worktree", "list", "--porcelain"])).toMatch(
        /locked/
      );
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
        fs.unlinkSync(lockFile);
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
      const origHeadSha = headState(wt.worktreePath).sha;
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
      const [headAfter, statusAfter] = await Promise.all([
        gitAsync(wt.worktreePath, ["rev-parse", "HEAD"]),
        gitAsync(wt.worktreePath, ["status", "--porcelain"]),
      ]);
      expect(headAfter).toBe(origHeadSha);
      expect(statusAfter).toBe("");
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
      const origHeadSha = headState(wt.worktreePath).sha;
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
      const [headAfter, statusAfter] = await Promise.all([
        gitAsync(wt.worktreePath, ["rev-parse", "HEAD"]),
        gitAsync(wt.worktreePath, ["status", "--porcelain"]),
      ]);
      expect(headAfter).toBe(origHeadSha);
      expect(statusAfter).toBe("");
    },
    TEST_TIMEOUT
  );

  it(
    "refuses `.git` gitfile pointing to a different repository's worktree gitdir (wrong gitdir/common dir pair)",
    async () => {
      const repoA = makeRepo("repo-a-wrong-pair");
      const repoB = makeRepo("repo-b-wrong-pair");
      const wtB = addOwnedWorktree(repoB, "wt-b-for-pair", "feature/wt-b-pair");
      const wtBGitDir = resolveCommonGitDir(wtB.worktreePath);

      const wtA = addOwnedWorktree(
        repoA,
        "wt-a-target-pair",
        "feature/wt-a-pair"
      );
      const gitfileA = path.join(wtA.worktreePath, ".git");
      const origContentA = fs.readFileSync(gitfileA, "utf8");
      const origHeadA = headState(wtA.worktreePath).sha;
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
      const [headAAfter, statusAAfter, headBAfter] = await Promise.all([
        gitAsync(wtA.worktreePath, ["rev-parse", "HEAD"]),
        gitAsync(wtA.worktreePath, ["status", "--porcelain"]),
        gitAsync(wtB.worktreePath, ["rev-parse", "HEAD"]),
      ]);
      expect(headAAfter).toBe(origHeadA);
      expect(statusAAfter).toBe("");
      expect(headBAfter).toBeTruthy();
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
      const gitDir = resolveCommonGitDir(wt.worktreePath);
      const commondirFile = path.join(gitDir, "commondir");
      const origCommonBytes = fs.readFileSync(commondirFile);
      const origHead = headState(wt.worktreePath).sha;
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
      const [headWcAfter, statusWcAfter] = await Promise.all([
        gitAsync(wt.worktreePath, ["rev-parse", "HEAD"]),
        gitAsync(wt.worktreePath, ["status", "--porcelain"]),
      ]);
      expect(headWcAfter).toBe(origHead);
      expect(statusWcAfter).toBe("");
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
      const gitDir = resolveCommonGitDir(wt.worktreePath);
      const indexFile = path.join(gitDir, "index");
      const origIndex = fs.readFileSync(indexFile);
      let sawStatusCall = false;
      try {
        // Git status uses optional locks so a bare index.lock file is ignored by
        // git; corrupting index bytes makes git status itself exit 128 for real.
        fs.writeFileSync(indexFile, Buffer.from("CORRUPT INDEX NOT GIT\0\0\0"));
        expect(
          (await gitResultAsync(wt.worktreePath, ["status", "--porcelain"]))
            .code
        ).toBe(128);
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
      expect(await gitAsync(wt.worktreePath, ["status", "--porcelain"])).toBe(
        ""
      );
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
      const gitDir = resolveCommonGitDir(wt.worktreePath);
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
      expect(await gitAsync(wt.worktreePath, ["status", "--porcelain"])).toBe(
        ""
      );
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
    const repo = makeRepo(
      `dual-base-${dirName}`,
      caseRoot,
      dualBaseTemplateDir
    );
    const mainSha = headState(repo).sha.toLowerCase();
    const c0 = dualBaseMasterSha;
    expect(mainSha).not.toBe(c0);
    const wt = addOwnedWorktree(
      repo,
      `dual-wt-${dirName}`,
      `feature/${dirName}`
    );
    expect(headState(wt.worktreePath).sha).toBe(mainSha);
    return {
      repo,
      wt,
      mainSha,
      masterSha: c0,
    };
  }

  it(
    "refuses merge-base exit code 2 (uncertain) even though HEAD is merged, never calling worktree remove",
    async () => {
      const { repo, wt } = makeDualBaseFixture("mb-exit-2");
      expect(
        (
          await gitResultAsync(repo, [
            "merge-base",
            "--is-ancestor",
            headState(wt.worktreePath).sha,
            "main",
          ])
        ).code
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
        (
          await gitResultAsync(repo, [
            "merge-base",
            "--is-ancestor",
            headState(wt.worktreePath).sha,
            "main",
          ])
        ).code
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
      const masterDescSha = writeLooseCommit(
        repo,
        mainSha,
        "master descendant of worktree HEAD"
      );
      const commonDir = resolveGitDirs(repo)!.commonDir;
      fs.writeFileSync(
        path.join(commonDir, "refs", "heads", "master"),
        `${masterDescSha}\n`
      );
      const [mbMaster, mbMain] = await Promise.all([
        gitResultAsync(repo, [
          "merge-base",
          "--is-ancestor",
          mainSha,
          masterDescSha,
        ]),
        gitResultAsync(repo, ["merge-base", "--is-ancestor", mainSha, mainSha]),
      ]);
      expect(mbMaster.code).toBe(0);
      expect(mbMain.code).toBe(0);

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
      // Move main checkout off main onto another branch (pure HEAD/ref fs update,
      // same commit so index/tree unchanged) so a linked worktree can hold `main`.
      fs.writeFileSync(
        path.join(repo, ".git", "refs", "heads", "trunk-checkout"),
        `${headState(repo).sha}\n`
      );
      fs.writeFileSync(
        path.join(repo, ".git", "HEAD"),
        "ref: refs/heads/trunk-checkout\n"
      );
      const wtPath = path.join(worktreesDir, "wt-on-main-branch");
      createLinkedWorktree(repo, wtPath, "main", {
        baseRef: "refs/heads/main",
        createBranch: false,
      });
      wtLib.upsertWorktreeRecord({
        path: wtPath,
        repositoryPath: repo,
        branchName: "main",
        baseBranch: "main",
        owned: true,
      });
      expect(headState(wtPath).symref).toBe("refs/heads/main");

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
      const branchSha = headState(wt.worktreePath).sha;
      const [cleanOut, mbPre] = await Promise.all([
        gitAsync(wt.worktreePath, [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
          "--ignored",
        ]),
        gitResultAsync(repo, [
          "merge-base",
          "--is-ancestor",
          branchSha,
          "main",
        ]),
      ]);
      expect(cleanOut).toBe("");
      // Explicit merged-into-main precondition.
      expect(mbPre.code).toBe(0);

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

      const [porcelain, branchShaAfter, branchList] = await Promise.all([
        gitAsync(repo, ["worktree", "list", "--porcelain"]),
        gitAsync(repo, ["rev-parse", `refs/heads/${branch}`]),
        gitAsync(repo, ["branch", "--list", branch]),
      ]);
      expect(fs.existsSync(wt.worktreePath)).toBe(false);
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
      expect(branchShaAfter).toBe(branchSha);
      expect(branchList).toContain(branch);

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
      const branchSha = headState(wt.worktreePath).sha;
      expect(
        (
          await gitResultAsync(repo, [
            "merge-base",
            "--is-ancestor",
            branchSha,
            "main",
          ])
        ).code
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
      expect(await gitAsync(repo, ["rev-parse", `refs/heads/${branch}`])).toBe(
        branchSha
      );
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
      const repo = makeRepo(
        "happy-feature-branch-repo",
        caseRoot,
        templateExtrasDir
      );
      const branch = "feature/merged-happy-proof";
      const wt = addOwnedWorktree(repo, "happy-feature-wt", branch);
      fs.writeFileSync(
        path.join(wt.worktreePath, "feature-deliverable.txt"),
        "feature deliverable v1\n"
      );
      await gitAsync(wt.worktreePath, [
        "commit",
        "-q",
        "-am",
        "feature deliverable commit",
      ]);
      const branchSha = headState(wt.worktreePath).sha;

      // 1. Merged-into-main precondition: NOT merged into main yet -> refused.
      expect(
        (
          await gitResultAsync(repo, [
            "merge-base",
            "--is-ancestor",
            branchSha,
            "main",
          ])
        ).code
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
      expect(await gitAsync(repo, ["rev-parse", `refs/heads/${branch}`])).toBe(
        branchSha
      );

      // 2. Merge branch into main with --no-ff (plus main's own new commit) so
      // branch tip is an ANCESTOR of main but main tip != branch tip.
      fs.writeFileSync(path.join(repo, "main-advance.txt"), "main moved\n");
      await gitAsync(repo, [
        "commit",
        "-q",
        "-am",
        "main advances before merge",
      ]);
      await gitAsync(repo, [
        "merge",
        "--no-ff",
        branch,
        "-m",
        "merge feature into main",
      ]);
      const mainTip = headState(repo).sha;
      expect(mainTip).not.toBe(branchSha);
      expect(
        (
          await gitResultAsync(repo, [
            "merge-base",
            "--is-ancestor",
            branchSha,
            "main",
          ])
        ).code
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
      const [porcelain, revBranchAfter, branchListAfter] = await Promise.all([
        gitAsync(repo, ["worktree", "list", "--porcelain"]),
        gitResultAsync(repo, ["rev-parse", "--verify", `refs/heads/${branch}`]),
        gitAsync(repo, ["branch", "--list", branch]),
      ]);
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
      expect(revBranchAfter.code).not.toBe(0);
      expect(branchListAfter).toBe("");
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
      const branchSha = headState(wt.worktreePath).sha;
      const [cleanOut, mbPre] = await Promise.all([
        gitAsync(wt.worktreePath, [
          "status",
          "--porcelain=v1",
          "--untracked-files=all",
          "--ignored",
        ]),
        gitResultAsync(repo, [
          "merge-base",
          "--is-ancestor",
          branchSha,
          "main",
        ]),
      ]);
      expect(cleanOut).toBe("");
      expect(mbPre.code).toBe(0);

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
      const [porcelain, branchShaAfter] = await Promise.all([
        gitAsync(repo, ["worktree", "list", "--porcelain"]),
        gitAsync(repo, ["rev-parse", `refs/heads/${branch}`]),
      ]);
      expect(fs.existsSync(wt.worktreePath)).toBe(false);
      expect(porcelainWorktreePaths(porcelain)).not.toContain(
        norm(wt.worktreePath)
      );
      expect(
        holder.db
          .prepare("SELECT COUNT(*) AS n FROM worktrees WHERE path = ?")
          .get(wt.worktreePath)
      ).toMatchObject({ n: 0 });
      expect(branchShaAfter).toBe(branchSha);
      expect(gitSeam.calls.filter((c) => c.args[0] === "branch")).toEqual([]);
      assertNoForbiddenGitOps(gitSeam.calls, { requireNoRemoval: false });
      expectFsRmSpiesUnused();
    },
    TEST_TIMEOUT
  );
});
