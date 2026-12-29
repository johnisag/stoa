import { execFile, execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "fs";
import { cp, rm } from "fs/promises";
import { basename, delimiter, dirname, join, relative, resolve } from "path";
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
import { NextRequest } from "next/server";
import { isWindows, tmpDir } from "@/lib/platform";

// Real-temp-git acceptance coverage for the focused Git status / diff / stage /
// history / discard seam across a project root (main worktree) and an attached
// linked worktree of the SAME repository. No child_process mocks: every git
// operation below hits real git in throwaway directories, proving per-worktree
// index/working-tree/HEAD independence end to end. Only the DB-derived allowed
// roots list is stubbed (same pattern as git-root-route.test.ts); the real
// sandbox resolution, admin checks and route handlers run unmodified.

const allowedRoots = vi.hoisted(() => new Set<string>());

vi.mock("@/lib/api-security", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-security")>();
  return {
    ...actual,
    getAllowedPathRoots: () => Array.from(allowedRoots),
  };
});

import {
  commit,
  discardChanges,
  getFileDiff,
  getGitStatus,
  resolveGitCommit,
  stageAll,
  stageFile,
  unstageAll,
  unstageFile,
  type GitFile,
} from "@/lib/git-status";
import { getCommitDetail, getCommitHistory } from "@/lib/git-history";
import { GET as statusRouteGET } from "@/app/api/git/status/route";
import { GET as rootRouteGET } from "@/app/api/git/root/route";
import { POST as stageRoutePOST } from "@/app/api/git/stage/route";
import { POST as unstageRoutePOST } from "@/app/api/git/unstage/route";
import { POST as discardRoutePOST } from "@/app/api/git/discard/route";
import { GET as historyRouteGET } from "@/app/api/git/history/route";
import { GET as historyDetailRouteGET } from "@/app/api/git/history/[hash]/route";
import { GET as historyDiffRouteGET } from "@/app/api/git/history/[hash]/diff/route";

const WT_BRANCH = "feature/wt-acceptance";
const BASE_SUBJECT = "initial base commit";

interface Fixture {
  base: string;
  repo: string;
  worktree: string;
  nonRepo: string;
  outsideDir: string;
}

let originalPath: string | undefined;
let templateRoot = "";
let templateBase = "";
let templateUnborn = "";
const fixturesByTask = new Map<string, { fixture: Fixture; parent: string }>();
const cleanups: Promise<unknown>[] = [];

function gitRaw(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    windowsHide: isWindows,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 10 * 1024 * 1024,
  });
}

// Lock-free read-only git probe for test-side state checks (GIT_OPTIONAL_LOCKS=0
// never touches index.lock), so independent read probes can overlap via
// Promise.all instead of serializing three execFileSync spawns per status read.
function gitReadAsync(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        encoding: "utf-8",
        windowsHide: isWindows,
        timeout: 15_000,
        maxBuffer: 10 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_OPTIONAL_LOCKS: "0",
          GIT_TERMINAL_PROMPT: "0",
        },
      },
      (error, stdout) => {
        if (error) reject(error);
        else resolvePromise(stdout);
      }
    );
  });
}

interface StatusLists {
  branch: string;
  staged: GitFile[];
  unstaged: GitFile[];
  untracked: GitFile[];
}

function parseStatusCode(code: string): GitFile["status"] {
  switch (code) {
    case "A":
      return "added";
    case "D":
      return "deleted";
    case "R":
      return "renamed";
    case "C":
      return "copied";
    case "U":
      return "unmerged";
    default:
      return "modified";
  }
}

function gitDirsFor(dir: string): { gitDir: string; commonDir: string } {
  const dotGit = join(dir, ".git");
  let gitDir = dotGit;
  if (!statSync(dotGit).isDirectory()) {
    const text = readFileSync(dotGit, "utf8");
    gitDir = resolve(dir, text.replace(/^gitdir:\s*/, "").trim());
  }
  const commondirFile = join(gitDir, "commondir");
  const commonDir = existsSync(commondirFile)
    ? resolve(gitDir, readFileSync(commondirFile, "utf8").trim())
    : gitDir;
  return { gitDir, commonDir };
}

function readBranchFromHead(dir: string): string {
  const { gitDir } = gitDirsFor(dir);
  const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
  if (!head.startsWith("ref:")) return "HEAD";
  const ref = head.slice(4).trim();
  return ref.startsWith("refs/heads/")
    ? ref.slice("refs/heads/".length)
    : "HEAD";
}

// Zero-spawn HEAD sha reader for linked worktrees and main checkouts alike.
function readHeadSha(dir: string): string {
  const { gitDir, commonDir } = gitDirsFor(dir);
  const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
  if (!head.startsWith("ref:")) return head;
  const ref = head.slice(4).trim();
  for (const baseDir of [gitDir, commonDir]) {
    const refFile = join(baseDir, ref);
    if (existsSync(refFile)) return readFileSync(refFile, "utf8").trim();
  }
  const packedFile = join(commonDir, "packed-refs");
  if (existsSync(packedFile)) {
    for (const line of readFileSync(packedFile, "utf8").split("\n")) {
      if (line.endsWith(` ${ref}`)) return line.slice(0, 40).trim();
    }
  }
  throw new Error(`Unable to read HEAD sha for ${dir}`);
}

// One `git status --porcelain=v1 -z` spawn returning the same per-file entries
// and branch as getGitStatus (fixtures have no upstream, so ahead/behind are 0).
async function statusProbe(dir: string): Promise<StatusLists> {
  const branch = readBranchFromHead(dir);
  const statusOutput = await gitReadAsync(dir, [
    "status",
    "--porcelain=v1",
    "-z",
  ]);
  const staged: GitFile[] = [];
  const unstaged: GitFile[] = [];
  const untracked: GitFile[] = [];
  const records = statusOutput.split("\0");
  for (let i = 0; i < records.length; i++) {
    const entry = records[i];
    if (!entry || entry.length < 3) continue;
    const indexStatus = entry[0];
    const workTreeStatus = entry[1];
    const filePath = entry.slice(3);
    let oldPath: string | undefined;
    if (
      indexStatus === "R" ||
      indexStatus === "C" ||
      workTreeStatus === "R" ||
      workTreeStatus === "C"
    ) {
      oldPath = records[++i];
    }
    if (indexStatus === "?" && workTreeStatus === "?") {
      untracked.push({ path: filePath, status: "untracked", staged: false });
      continue;
    }
    if (
      indexStatus === "U" ||
      workTreeStatus === "U" ||
      (indexStatus === "A" && workTreeStatus === "A") ||
      (indexStatus === "D" && workTreeStatus === "D")
    ) {
      unstaged.push({ path: filePath, status: "unmerged", staged: false });
      continue;
    }
    if (indexStatus !== " " && indexStatus !== "?") {
      staged.push({
        path: filePath,
        oldPath:
          indexStatus === "R" || indexStatus === "C" ? oldPath : undefined,
        status: parseStatusCode(indexStatus),
        staged: true,
      });
    }
    if (workTreeStatus !== " " && workTreeStatus !== "?") {
      unstaged.push({
        path: filePath,
        oldPath:
          workTreeStatus === "R" || workTreeStatus === "C"
            ? oldPath
            : undefined,
        status: parseStatusCode(workTreeStatus),
        staged: false,
      });
    }
  }
  return { branch, staged, unstaged, untracked };
}

function diffProbe(
  dir: string,
  filePath: string,
  staged: boolean
): Promise<string> {
  return gitReadAsync(dir, [
    "diff",
    ...(staged ? ["--staged"] : []),
    "--",
    filePath,
  ]);
}

function appendFixtureGitConfig(gitConfigPath: string, hooksDir: string): void {
  writeFileSync(
    gitConfigPath,
    [
      "",
      "[user]",
      "\tname = Stoa Git Acceptance",
      "\temail = stoa-git-acceptance@localhost",
      "[commit]",
      "\tgpgsign = false",
      "[core]",
      "\tautocrlf = false",
      `\thooksPath = "${hooksDir.replace(/\\/g, "/")}"`,
      "",
    ].join("\n"),
    { encoding: "utf8", flag: "a" }
  );
}

// git's linked-worktree metadata files carry absolute paths (and the .git file
// is marked hidden on Windows); replace them by unlink+write for each copy.
function rewriteMetadataFile(path: string, content: string): void {
  rmSync(path, { force: true });
  writeFileSync(path, content, "utf8");
}

function writeAt(root: string, relPath: string, content: string): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content, "utf8");
}

function readAt(root: string, relPath: string): string {
  return readFileSync(join(root, relPath), "utf8");
}

function paths(files: GitFile[]): string[] {
  return files.map((f) => f.path).sort();
}

function normalizePath(p: string): string {
  const n = p.replace(/\\/g, "/").replace(/\/+$/, "");
  return isWindows ? n.toLowerCase() : n;
}

beforeAll(() => {
  originalPath = process.env.PATH;
  // Git for Windows puts a wrapper git.exe in cmd/ that re-spawns the real
  // mingw64/bin/git.exe on every invocation (~2x process-creation cost on
  // Windows). Prepending mingw64/bin runs the exact same git binary directly
  // and still resolves all git subcommands/children normally.
  const execPath = execFileSync("git", ["--exec-path"], {
    encoding: "utf-8",
    windowsHide: isWindows,
  }).trim();
  const realGitBinDir = resolve(execPath, "..", "..", "bin");
  if (existsSync(join(realGitBinDir, isWindows ? "git.exe" : "git"))) {
    process.env.PATH = realGitBinDir + delimiter + (originalPath ?? "");
  }

  // Build the fully-populated dirty repo + linked worktree ONCE, then clone it
  // per test with fs.cp (zero per-test git spawns). Only the three absolute-path
  // metadata files are rewritten to point at the copy's own checkouts.
  // `.native` (libuv) expands Windows 8.3 short names (e.g. RUNNER~1 under CI
  // TMPDIR) to the long physical path that git's strbuf_realpath reports; the
  // default JS realpathSync only resolves symlinks and would keep `RUNNER~1`,
  // breaking relative() below against git-written absolute gitdir paths.
  templateRoot = realpathSync.native(
    mkdtempSync(join(tmpDir(), "stoa-git-wt-template-"))
  );
  templateBase = join(templateRoot, "base");
  templateUnborn = join(templateRoot, "unborn");

  const repo = join(templateBase, "project");
  const worktree = join(templateBase, "project-wt");
  const nonRepo = join(templateBase, "plain-folder");
  mkdirSync(repo, { recursive: true });
  mkdirSync(nonRepo, { recursive: true });
  mkdirSync(join(templateBase, "outside-dir"), { recursive: true });

  gitRaw(repo, ["init", "-b", "main"]);
  appendFixtureGitConfig(
    join(repo, ".git", "config"),
    join(templateBase, "no-hooks")
  );

  writeAt(repo, "shared.txt", "shared base\n");
  writeAt(repo, "staged-root.txt", "staged root base\n");
  writeAt(repo, "unstaged-root.txt", "unstaged root base\n");
  writeAt(repo, "wt-staged.txt", "wt staged base\n");
  writeAt(repo, "dual.txt", "dual base\n");
  writeAt(repo, "both-dirty.txt", "both base\n");
  gitRaw(repo, ["add", "-A"]);
  gitRaw(repo, ["commit", "-q", "-m", BASE_SUBJECT]);

  gitRaw(repo, ["worktree", "add", "-q", "-b", WT_BRANCH, worktree, "HEAD"]);

  // Dirty state in the main checkout (project root).
  writeAt(repo, "staged-root.txt", "staged root v2\n");
  writeAt(repo, "dual.txt", "dual root staged\n");
  gitRaw(repo, ["add", "--", "staged-root.txt", "dual.txt"]);
  writeAt(repo, "unstaged-root.txt", "unstaged root v2\n");
  writeAt(repo, "dual.txt", "dual root worktree\n");
  writeAt(repo, "both-dirty.txt", "both root dirty\n");
  writeAt(repo, "root-only.txt", "root only untracked\n");
  writeAt(repo, "untracked-shared-name.txt", "root untracked payload\n");

  // Independent dirty state in the attached worktree.
  writeAt(worktree, "wt-staged.txt", "wt staged v2\n");
  writeAt(worktree, "dual.txt", "dual wt staged\n");
  gitRaw(worktree, ["add", "--", "wt-staged.txt", "dual.txt"]);
  writeAt(worktree, "shared.txt", "shared wt edit\n");
  writeAt(worktree, "both-dirty.txt", "both wt dirty\n");
  writeAt(worktree, "wt-only.txt", "wt only untracked\n");
  writeAt(worktree, "untracked-shared-name.txt", "wt untracked payload\n");

  writeAt(nonRepo, "not-a-repo.txt", "plain\n");
  for (const hookFile of readdirSync(join(repo, ".git", "hooks"))) {
    if (hookFile.endsWith(".sample")) {
      rmSync(join(repo, ".git", "hooks", hookFile), { force: true });
    }
  }

  mkdirSync(templateUnborn, { recursive: true });
  gitRaw(templateUnborn, ["init", "-b", "main"]);
  appendFixtureGitConfig(
    join(templateUnborn, ".git", "config"),
    join(templateRoot, "no-hooks")
  );
}, 60_000);

beforeEach(async (ctx) => {
  // realpath up front avoids macOS /var vs /private/var mismatches when comparing
  // git-reported worktree paths against fixture paths.
  const parent = realpathSync.native(
    mkdtempSync(join(tmpDir(), "stoa-git-wt-acceptance-"))
  );
  const base = join(parent, "base");
  await cp(templateBase, base, { recursive: true });

  const repo = join(base, "project");
  const worktree = join(base, "project-wt");
  const nonRepo = join(base, "plain-folder");
  const outsideDir = join(base, "outside-dir");

  const dotGitFile = join(worktree, ".git");
  const oldGitDir = readFileSync(dotGitFile, "utf8")
    .replace(/^gitdir:\s*/, "")
    .trim();
  const newGitDir = join(base, relative(templateBase, oldGitDir));
  rewriteMetadataFile(dotGitFile, `gitdir: ${newGitDir.replace(/\\/g, "/")}\n`);
  rewriteMetadataFile(
    join(newGitDir, "gitdir"),
    `${worktree.replace(/\\/g, "/")}/.git\n`
  );
  const configPath = join(repo, ".git", "config");
  rewriteMetadataFile(
    configPath,
    readFileSync(configPath, "utf8").replaceAll(
      templateBase.replace(/\\/g, "/"),
      base.replace(/\\/g, "/")
    )
  );

  const fixture = { base, repo, worktree, nonRepo, outsideDir };
  fixturesByTask.set(ctx.task.id, { fixture, parent });
  for (const r of [repo, worktree, nonRepo]) allowedRoots.add(r);
});

afterEach((ctx) => {
  const entry = fixturesByTask.get(ctx.task.id);
  fixturesByTask.delete(ctx.task.id);
  if (entry) {
    const { repo, worktree, nonRepo } = entry.fixture;
    for (const r of [repo, worktree, nonRepo]) allowedRoots.delete(r);
    // Each test owns a unique temp tree; overlap deletion with other tests and
    // drain in afterAll. Windows can briefly hold .git handles after child exit.
    cleanups.push(
      rm(entry.parent, {
        recursive: true,
        force: true,
        maxRetries: 10,
        retryDelay: 100,
      })
    );
  }
});

function fixtureFor(ctx: { task: { id: string } }): Fixture {
  const entry = fixturesByTask.get(ctx.task.id);
  if (!entry) throw new Error("Missing per-test git fixture");
  return entry.fixture;
}

afterAll(async () => {
  await Promise.all(cleanups);
  if (templateRoot) {
    await rm(templateRoot, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
  if (originalPath !== undefined) process.env.PATH = originalPath;
}, 60_000);

function getJson(
  pathWithQuery: string,
  scope?: string
): Promise<{
  status: number;
  body: Record<string, any>;
}> {
  const headers: Record<string, string> = {};
  if (scope) headers["x-stoa-scope"] = scope;
  const req = new NextRequest(`http://localhost${pathWithQuery}`, { headers });
  return Promise.resolve(statusRouteGET(req)).then(async (res) => ({
    status: res.status,
    body: await res.json(),
  }));
}

function postJson(
  route: (req: NextRequest) => Promise<Response>,
  url: string,
  payload: unknown
): Promise<{ status: number; body: Record<string, any> }> {
  const req = new NextRequest(`http://localhost${url}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-stoa-scope": "admin",
    },
    body: JSON.stringify(payload),
  });
  return Promise.resolve(route(req)).then(async (res) => ({
    status: res.status,
    body: await res.json(),
  }));
}

function urlFor(routePath: string, params: Record<string, string>): string {
  const q = new URLSearchParams(params);
  return `${routePath}?${q.toString()}`;
}

describe("project root vs attached worktree git status & diff", () => {
  it.concurrent(
    "getGitStatus reports independent branches, staged, unstaged and untracked sets",
    (ctx) => {
      const fx = fixtureFor(ctx);
      const root = getGitStatus(fx.repo);
      const wt = getGitStatus(fx.worktree);

      expect(root.branch).toBe("main");
      expect(wt.branch).toBe(WT_BRANCH);
      expect(root.ahead).toBe(0);
      expect(root.behind).toBe(0);
      expect(wt.ahead).toBe(0);
      expect(wt.behind).toBe(0);

      expect(paths(root.staged)).toEqual(["dual.txt", "staged-root.txt"]);
      expect(paths(root.unstaged)).toEqual([
        "both-dirty.txt",
        "dual.txt",
        "unstaged-root.txt",
      ]);
      expect(paths(root.untracked)).toEqual([
        "root-only.txt",
        "untracked-shared-name.txt",
      ]);

      expect(paths(wt.staged)).toEqual(["dual.txt", "wt-staged.txt"]);
      expect(paths(wt.unstaged)).toEqual(["both-dirty.txt", "shared.txt"]);
      expect(paths(wt.untracked)).toEqual([
        "untracked-shared-name.txt",
        "wt-only.txt",
      ]);

      // dual.txt is staged in both with different index blobs and staged=false in
      // the root's unstaged view only.
      expect(root.staged.find((f) => f.path === "dual.txt")).toMatchObject({
        status: "modified",
        staged: true,
      });
      expect(root.unstaged.find((f) => f.path === "dual.txt")).toMatchObject({
        status: "modified",
        staged: false,
      });
      expect(wt.unstaged.some((f) => f.path === "dual.txt")).toBe(false);

      // Root-only paths never leak into the linked worktree's lists.
      for (const leak of [
        "staged-root.txt",
        "unstaged-root.txt",
        "root-only.txt",
      ]) {
        expect(paths(wt.staged)).not.toContain(leak);
        expect(paths(wt.unstaged)).not.toContain(leak);
        expect(paths(wt.untracked)).not.toContain(leak);
      }
      // Worktree-only paths never leak into the root's lists.
      for (const leak of ["wt-staged.txt", "wt-only.txt"]) {
        expect(paths(root.staged)).not.toContain(leak);
        expect(paths(root.unstaged)).not.toContain(leak);
        expect(paths(root.untracked)).not.toContain(leak);
      }
      expect(paths(root.unstaged)).not.toContain("shared.txt");
    }
  );

  it.concurrent(
    "GET /api/git/status scopes status and flags base worktree changes only for the linked worktree",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      const rootRes = await getJson(
        urlFor("/api/git/status", { path: fx.repo })
      );
      const wtRes = await getJson(
        urlFor("/api/git/status", { path: fx.worktree })
      );
      expect(rootRes.status).toBe(200);
      expect(wtRes.status).toBe(200);

      const root = rootRes.body as unknown as ReturnType<typeof getGitStatus>;
      const wt = wtRes.body as unknown as ReturnType<typeof getGitStatus>;
      expect(root.branch).toBe("main");
      expect(wt.branch).toBe(WT_BRANCH);
      expect(paths(root.staged)).toEqual(["dual.txt", "staged-root.txt"]);
      expect(paths(wt.staged)).toEqual(["dual.txt", "wt-staged.txt"]);

      // Main checkout is not a linked worktree: no base-checkout warning.
      expect(root.baseWorktree).toBeNull();

      // Linked worktree surfaces base checkout's uncommitted entry count.
      // Root has 2 staged + 3 unstaged + 2 untracked entries = 7. The route itself
      // computed this via getWorktreeBaseChanges(fx.worktree).
      expect(wt.baseWorktree).not.toBeNull();
      expect(wt.baseWorktree).toMatchObject({
        branch: "main",
        count: 7,
      });
      expect(normalizePath(wt.baseWorktree!.path)).toBe(normalizePath(fx.repo));
      expect(wt.baseWorktree!.count).toBe(
        root.staged.length + root.unstaged.length + root.untracked.length
      );
    }
  );

  it.concurrent(
    "GET /api/git/root resolves each checkout's own worktree root (not the base root)",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      mkdirSync(join(fx.worktree, "sub"), { recursive: true });
      mkdirSync(join(fx.repo, "sub"), { recursive: true });

      const [wtSub, rootSub] = await Promise.all([
        rootRouteGET(
          new NextRequest(
            `http://localhost${urlFor("/api/git/root", {
              path: join(fx.worktree, "sub"),
            })}`,
            { headers: { "x-stoa-scope": "admin" } }
          )
        ),
        rootRouteGET(
          new NextRequest(
            `http://localhost${urlFor("/api/git/root", {
              path: join(fx.repo, "sub"),
            })}`,
            { headers: { "x-stoa-scope": "admin" } }
          )
        ),
      ]);
      expect(wtSub.status).toBe(200);
      const wtBody = (await wtSub.json()) as { repoRoot: string | null };
      expect(wtBody.repoRoot).not.toBeNull();
      expect(normalizePath(wtBody.repoRoot!)).toBe(normalizePath(fx.worktree));

      expect(rootSub.status).toBe(200);
      const rootBody = (await rootSub.json()) as { repoRoot: string | null };
      expect(rootBody.repoRoot).not.toBeNull();
      expect(normalizePath(rootBody.repoRoot!)).toBe(normalizePath(fx.repo));
    }
  );

  it.concurrent(
    "status diff routes enforce admin scope and workspace sandbox roots",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      const diffUrl = urlFor("/api/git/status", {
        path: fx.worktree,
        file: "dual.txt",
        staged: "true",
      });

      // Per-file diff is admin-only; status without `file` is readable by observer.
      // Paths outside registered/allowed roots are rejected before any git runs.
      // All four are non-mutating requests (deniedStage fails sandbox first).
      const outside = join(fx.outsideDir);
      const [observerDiff, adminDiff, deniedStatus, deniedStage] =
        await Promise.all([
          getJson(diffUrl),
          getJson(diffUrl, "admin"),
          getJson(urlFor("/api/git/status", { path: outside }), "admin"),
          postJson(stageRoutePOST, "/api/git/stage", {
            path: fx.outsideDir,
            files: ["dual.txt"],
          }),
        ]);
      expect(observerDiff.status).toBe(403);
      expect(adminDiff.status).toBe(200);
      expect(typeof adminDiff.body.diff).toBe("string");

      expect(deniedStatus.status).toBe(403);
      expect(deniedStatus.body.error).toMatch(/outside the allowed workspace/);
      expect(deniedStage.status).toBe(403);
      expect(deniedStage.body.success).toBeUndefined();
    }
  );

  it.concurrent(
    "getFileDiff separates staged vs unstaged hunks and never leaks across worktrees",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      const rootStagedDual = getFileDiff(fx.repo, "dual.txt", true);
      expect(rootStagedDual).toContain("-dual base");
      expect(rootStagedDual).toContain("+dual root staged");
      expect(rootStagedDual).not.toContain("dual root worktree");
      expect(rootStagedDual).not.toContain("dual wt staged");

      const rootUnstagedDual = getFileDiff(fx.repo, "dual.txt", false);
      expect(rootUnstagedDual).toContain("-dual root staged");
      expect(rootUnstagedDual).toContain("+dual root worktree");
      expect(rootUnstagedDual).not.toContain("dual wt staged");

      const wtStagedDual = getFileDiff(fx.worktree, "dual.txt", true);
      expect(wtStagedDual).toContain("+dual wt staged");
      expect(wtStagedDual).not.toContain("dual root");

      const wtSharedDiff = getFileDiff(fx.worktree, "shared.txt", false);
      expect(wtSharedDiff).toContain("-shared base");
      expect(wtSharedDiff).toContain("+shared wt edit");

      // Empty diffs (clean worktree-side file and untracked files) in parallel.
      const [
        wtDualUnstaged,
        rootSharedUnstaged,
        rootUntrackedDiff,
        wtUntrackedDiff,
      ] = await Promise.all([
        diffProbe(fx.worktree, "dual.txt", false),
        diffProbe(fx.repo, "shared.txt", false),
        diffProbe(fx.repo, "root-only.txt", false),
        diffProbe(fx.worktree, "wt-only.txt", false),
      ]);
      expect(wtDualUnstaged).toBe("");
      expect(rootSharedUnstaged).toBe("");
      // Untracked files do not appear in git diff output.
      expect(rootUntrackedDiff).toBe("");
      expect(wtUntrackedDiff).toBe("");

      // Route diff mode matches service output for staged and unstaged.
      const [routeStaged, routeUnstaged] = await Promise.all([
        getJson(
          urlFor("/api/git/status", {
            path: fx.repo,
            file: "dual.txt",
            staged: "true",
          }),
          "admin"
        ),
        getJson(
          urlFor("/api/git/status", {
            path: fx.repo,
            file: "dual.txt",
            staged: "false",
          }),
          "admin"
        ),
      ]);
      expect(routeStaged.status).toBe(200);
      expect(routeStaged.body.diff).toBe(rootStagedDual);

      expect(routeUnstaged.status).toBe(200);
      expect(routeUnstaged.body.diff).toBe(rootUnstagedDual);
    }
  );
});

describe("staging & unstaging independence", () => {
  it.concurrent(
    "stageFile, unstageFile, stageAll and unstageAll only touch their checkout index",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      const rootBefore = await statusProbe(fx.repo);

      stageFile(fx.worktree, "shared.txt");
      const [wt1, wtSharedStaged, wtSharedUnstaged, root1] = await Promise.all([
        statusProbe(fx.worktree),
        diffProbe(fx.worktree, "shared.txt", true),
        diffProbe(fx.worktree, "shared.txt", false),
        statusProbe(fx.repo),
      ]);
      expect(paths(wt1.staged)).toContain("shared.txt");
      expect(paths(wt1.unstaged)).not.toContain("shared.txt");
      expect(wtSharedStaged).toContain("+shared wt edit");
      expect(wtSharedUnstaged).toBe("");
      expect(root1).toEqual(rootBefore);

      unstageFile(fx.worktree, "dual.txt");
      const [wt2, wtDualUnstaged, root2, rootDualStaged] = await Promise.all([
        statusProbe(fx.worktree),
        diffProbe(fx.worktree, "dual.txt", false),
        statusProbe(fx.repo),
        diffProbe(fx.repo, "dual.txt", true),
      ]);
      expect(paths(wt2.staged)).not.toContain("dual.txt");
      expect(paths(wt2.unstaged)).toContain("dual.txt");
      expect(wtDualUnstaged).toContain("+dual wt staged");
      // Same path in root keeps its own staged blob and diff.
      expect(paths(root2.staged)).toContain("dual.txt");
      expect(rootDualStaged).toContain("+dual root staged");

      stageAll(fx.worktree);
      const [wt3, root3] = await Promise.all([
        statusProbe(fx.worktree),
        statusProbe(fx.repo),
      ]);
      expect(wt3.staged.length).toBeGreaterThan(0);
      expect(wt3.unstaged).toEqual([]);
      expect(wt3.untracked).toEqual([]);
      // Root's untracked and unstaged entries are untouched by worktree stageAll.
      expect(paths(root3.untracked)).toEqual(paths(rootBefore.untracked));

      unstageAll(fx.worktree);
      const [wt4, root4] = await Promise.all([
        statusProbe(fx.worktree),
        statusProbe(fx.repo),
      ]);
      expect(wt4.staged).toEqual([]);
      // Root's staged entries survive worktree unstageAll.
      expect(paths(root4.staged)).toEqual(paths(rootBefore.staged));
    }
  );

  it.concurrent(
    "POST /api/git/stage and /api/git/unstage scope file lists and all-modes to path",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      const stageOne = await postJson(stageRoutePOST, "/api/git/stage", {
        path: fx.worktree,
        files: ["shared.txt"],
      });
      expect(stageOne.status).toBe(200);
      expect(stageOne.body).toEqual({ success: true });
      const [wtAfterStageOne, rootAfterStageOne] = await Promise.all([
        statusProbe(fx.worktree),
        statusProbe(fx.repo),
      ]);
      expect(paths(wtAfterStageOne.staged)).toContain("shared.txt");
      expect(paths(rootAfterStageOne.staged)).not.toContain("shared.txt");

      // Staging an untracked file in root adds it to root's index only: the
      // independent untracked file with the same relative path in worktree stays
      // untracked there.
      const stageNewInRoot = await postJson(stageRoutePOST, "/api/git/stage", {
        path: fx.repo,
        files: ["untracked-shared-name.txt"],
      });
      expect(stageNewInRoot.status).toBe(200);
      const [rootStatus, wtAfterRootStageNew] = await Promise.all([
        statusProbe(fx.repo),
        statusProbe(fx.worktree),
      ]);
      expect(
        rootStatus.staged.find((f) => f.path === "untracked-shared-name.txt")
      ).toMatchObject({ status: "added", staged: true });
      expect(paths(wtAfterRootStageNew.untracked)).toContain(
        "untracked-shared-name.txt"
      );

      const unstageOne = await postJson(unstageRoutePOST, "/api/git/unstage", {
        path: fx.repo,
        files: ["untracked-shared-name.txt"],
      });
      expect(unstageOne.status).toBe(200);
      const rootAfterUnstage = await statusProbe(fx.repo);
      expect(paths(rootAfterUnstage.staged)).not.toContain(
        "untracked-shared-name.txt"
      );
      expect(paths(rootAfterUnstage.untracked)).toContain(
        "untracked-shared-name.txt"
      );

      // Omitted/empty files array stages or unstages everything in that checkout only.
      const stageAllWt = await postJson(stageRoutePOST, "/api/git/stage", {
        path: fx.worktree,
        files: [],
      });
      expect(stageAllWt.status).toBe(200);
      const [wtAfterStageAll, rootAfterStageAll] = await Promise.all([
        statusProbe(fx.worktree),
        statusProbe(fx.repo),
      ]);
      expect(wtAfterStageAll.unstaged).toEqual([]);
      expect(rootAfterStageAll.unstaged.length).toBeGreaterThan(0);

      const unstageAllRoot = await postJson(
        unstageRoutePOST,
        "/api/git/unstage",
        { path: fx.repo }
      );
      expect(unstageAllRoot.status).toBe(200);
      const [rootAfterUnstageAll, wtAfterUnstageAll] = await Promise.all([
        statusProbe(fx.repo),
        statusProbe(fx.worktree),
      ]);
      expect(rootAfterUnstageAll.staged).toEqual([]);
      expect(wtAfterUnstageAll.staged.length).toBeGreaterThan(0);
    }
  );
});

describe("history independence across root and attached worktree", () => {
  it.concurrent(
    "commit history, HEAD resolution and commit detail stay on each checkout's HEAD branch",
    (ctx) => {
      const fx = fixtureFor(ctx);
      const baseHead = resolveGitCommit(fx.repo, "HEAD")!;
      expect(baseHead).toMatch(/^[0-9a-f]{40}$/);
      // resolveGitCommit rejects option-shaped refs instead of passing them to git.
      expect(resolveGitCommit(fx.repo, "--all")).toBeNull();

      const wtCommitOut = commit(fx.worktree, "worktree feature commit");
      expect(typeof wtCommitOut).toBe("string");
      const wtHead = resolveGitCommit(fx.worktree, "HEAD")!;
      expect(wtHead).not.toBe(baseHead);
      expect(resolveGitCommit(fx.repo, "HEAD")).toBe(baseHead);

      const wtHistory = getCommitHistory(fx.worktree, 10);
      expect(wtHistory[0].hash).toBe(wtHead);
      expect(wtHistory[0].subject).toBe("worktree feature commit");
      expect(wtHistory.some((c) => c.subject === BASE_SUBJECT)).toBe(true);

      const rootHistoryBefore = getCommitHistory(fx.repo, 10);
      expect(rootHistoryBefore.map((c) => c.subject)).toEqual([BASE_SUBJECT]);

      // Now advance root's main branch independently.
      stageFile(fx.repo, "root-only.txt");
      commit(fx.repo, "root main commit");
      const rootHead = resolveGitCommit(fx.repo, "HEAD")!;
      expect(rootHead).not.toBe(wtHead);

      const rootHistory = getCommitHistory(fx.repo, 10);
      expect(rootHistory.map((c) => c.subject)).toEqual([
        "root main commit",
        BASE_SUBJECT,
      ]);
      expect(rootHistory.map((c) => c.hash)).not.toContain(wtHead);

      const wtHistoryAfter = getCommitHistory(fx.worktree, 10);
      expect(wtHistoryAfter.map((c) => c.subject)).toEqual([
        "worktree feature commit",
        BASE_SUBJECT,
      ]);
      expect(getCommitHistory(fx.worktree, 1)).toHaveLength(1);

      const detail = getCommitDetail(fx.worktree, wtHead);
      expect(detail).not.toBeNull();
      expect(detail!.subject).toBe("worktree feature commit");
      expect(detail!.files.map((f) => f.path).sort()).toEqual([
        "dual.txt",
        "wt-staged.txt",
      ]);
      expect(detail!.files.every((f) => f.status === "modified")).toBe(true);
      expect(detail!.additions).toBeGreaterThan(0);
    }
  );

  it.concurrent(
    "history routes serve per-checkout commits, admin detail and scoped commit diffs",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      commit(fx.worktree, "worktree feature commit");
      commit(fx.repo, "root main commit");
      const wtHead = readHeadSha(fx.worktree);
      const rootHead = readHeadSha(fx.repo);

      const [rootRes, wtRes] = await Promise.all([
        historyRouteGET(
          new NextRequest(
            `http://localhost${urlFor("/api/git/history", {
              path: fx.repo,
              limit: "10",
            })}`
          )
        ),
        historyRouteGET(
          new NextRequest(
            `http://localhost${urlFor("/api/git/history", {
              path: fx.worktree,
              limit: "10",
            })}`
          )
        ),
      ]);
      expect(rootRes.status).toBe(200);
      expect(wtRes.status).toBe(200);
      const rootCommits = ((await rootRes.json()) as { commits: any[] })
        .commits;
      const wtCommits = ((await wtRes.json()) as { commits: any[] }).commits;
      expect(rootCommits.map((c) => c.hash)).toEqual([
        rootHead,
        expect.any(String),
      ]);
      expect(rootCommits.map((c) => c.subject)).toEqual([
        "root main commit",
        BASE_SUBJECT,
      ]);
      expect(wtCommits.map((c) => c.subject)).toEqual([
        "worktree feature commit",
        BASE_SUBJECT,
      ]);

      const detailUrl = `http://localhost${urlFor(
        `/api/git/history/${wtHead}`,
        {
          path: fx.worktree,
        }
      )}`;
      const [deniedDetail, okDetail, diffRes] = await Promise.all([
        historyDetailRouteGET(new NextRequest(detailUrl), {
          params: Promise.resolve({ hash: wtHead }),
        }),
        historyDetailRouteGET(
          new NextRequest(detailUrl, {
            headers: { "x-stoa-scope": "admin" },
          }),
          { params: Promise.resolve({ hash: wtHead }) }
        ),
        historyDiffRouteGET(
          new NextRequest(
            `http://localhost${urlFor(`/api/git/history/${wtHead}/diff`, { path: fx.worktree, file: "dual.txt" })}`,
            { headers: { "x-stoa-scope": "admin" } }
          ),
          { params: Promise.resolve({ hash: wtHead }) }
        ),
      ]);
      expect(deniedDetail.status).toBe(403);
      expect(okDetail.status).toBe(200);
      const detailBody = (await okDetail.json()) as { commit: any };
      expect(detailBody.commit.hash).toBe(wtHead);
      expect(detailBody.commit.subject).toBe("worktree feature commit");

      expect(diffRes.status).toBe(200);
      const diffBody = (await diffRes.json()) as { diff: string };
      expect(diffBody.diff).toContain("+dual wt staged");
      expect(diffBody.diff).not.toContain("dual root");

      // Nonexistent commit hash: honest 404, never a fabricated empty commit.
      vi.spyOn(console, "error").mockImplementation(() => {});
      const bogusHash = "0000000000000000000000000000000000000000";
      const missingRes = await historyDetailRouteGET(
        new NextRequest(
          `http://localhost${urlFor(`/api/git/history/${bogusHash}`, {
            path: fx.repo,
          })}`,
          { headers: { "x-stoa-scope": "admin" } }
        ),
        { params: Promise.resolve({ hash: bogusHash }) }
      );
      expect(missingRes.status).toBe(404);
      expect(await missingRes.json()).toEqual({ error: "Commit not found" });
    }
  );

  it.concurrent(
    "history detail and file-diff routes return 400 for option-shaped hashes and 404 for unknown hashes",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      vi.spyOn(console, "error").mockImplementation(() => {});
      const adminHeaders = { headers: { "x-stoa-scope": "admin" } };
      const optionHashes = ["-foo", "--all", "--output=leak", "-"];

      await Promise.all(
        optionHashes.map(async (hash) => {
          const detailRes = await historyDetailRouteGET(
            new NextRequest(
              `http://localhost${urlFor(`/api/git/history/${encodeURIComponent(hash)}`, { path: fx.worktree })}`,
              adminHeaders
            ),
            { params: Promise.resolve({ hash }) }
          );
          expect(detailRes.status).toBe(400);
          expect(typeof (await detailRes.json()).error).toBe("string");

          const diffRes = await historyDiffRouteGET(
            new NextRequest(
              `http://localhost${urlFor(`/api/git/history/${encodeURIComponent(hash)}/diff`, { path: fx.worktree, file: "dual.txt" })}`,
              adminHeaders
            ),
            { params: Promise.resolve({ hash }) }
          );
          expect(diffRes.status).toBe(400);
          const diffBody = (await diffRes.json()) as {
            error?: unknown;
            diff?: unknown;
          };
          expect(typeof diffBody.error).toBe("string");
          expect(diffBody.diff).toBeUndefined();
        })
      );

      // Unknown 40-hex commit hash: honest 404 on BOTH detail and diff routes,
      // never a 200 with an empty fabricated diff.
      const unknownHash = "0123456789abcdef0123456789abcdef01234567";
      const [unknownDetail, unknownDiff, nonGitDetail, nonGitDiff] =
        await Promise.all([
          historyDetailRouteGET(
            new NextRequest(
              `http://localhost${urlFor(`/api/git/history/${unknownHash}`, { path: fx.worktree })}`,
              adminHeaders
            ),
            { params: Promise.resolve({ hash: unknownHash }) }
          ),
          historyDiffRouteGET(
            new NextRequest(
              `http://localhost${urlFor(`/api/git/history/${unknownHash}/diff`, { path: fx.worktree, file: "dual.txt" })}`,
              adminHeaders
            ),
            { params: Promise.resolve({ hash: unknownHash }) }
          ),
          historyDetailRouteGET(
            new NextRequest(
              `http://localhost${urlFor("/api/git/history/HEAD", { path: fx.nonRepo })}`,
              adminHeaders
            ),
            { params: Promise.resolve({ hash: "HEAD" }) }
          ),
          historyDiffRouteGET(
            new NextRequest(
              `http://localhost${urlFor("/api/git/history/HEAD/diff", { path: fx.nonRepo, file: "dual.txt" })}`,
              adminHeaders
            ),
            { params: Promise.resolve({ hash: "HEAD" }) }
          ),
        ]);
      expect(unknownDetail.status).toBe(404);
      expect(unknownDiff.status).toBe(404);
      expect(await unknownDiff.json()).toEqual({ error: "Commit not found" });
      expect(nonGitDetail.status).toBe(400);
      expect(nonGitDiff.status).toBe(400);

      // Valid rev names (branch / HEAD) still resolve to the exact same diff.
      commit(fx.worktree, "worktree feature commit");
      const byBranchDiff = await historyDiffRouteGET(
        new NextRequest(
          `http://localhost${urlFor(`/api/git/history/${encodeURIComponent(WT_BRANCH)}/diff`, { path: fx.worktree, file: "dual.txt" })}`,
          adminHeaders
        ),
        { params: Promise.resolve({ hash: WT_BRANCH }) }
      );
      expect(byBranchDiff.status).toBe(200);
      const byBranchBody = (await byBranchDiff.json()) as { diff: string };
      expect(byBranchBody.diff).toContain("+dual wt staged");
      expect(byBranchBody.diff).not.toContain("dual root");
    }
  );

  it.concurrent(
    "history route returns structured 500 (never 200 empty commits) when git log fails on an unborn HEAD",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      const unbornRepo = join(fx.base, "unborn-repo");
      await cp(templateUnborn, unbornRepo, { recursive: true });
      const unbornConfig = join(unbornRepo, ".git", "config");
      rewriteMetadataFile(
        unbornConfig,
        readFileSync(unbornConfig, "utf8").replaceAll(
          templateRoot.replace(/\\/g, "/"),
          fx.base.replace(/\\/g, "/")
        )
      );
      allowedRoots.add(unbornRepo);

      vi.spyOn(console, "error").mockImplementation(() => {});
      expect(() => getCommitHistory(unbornRepo)).toThrow();

      const res = await historyRouteGET(
        new NextRequest(
          `http://localhost${urlFor("/api/git/history", { path: unbornRepo })}`
        )
      );
      expect(res.status).toBe(500);
      const body = (await res.json()) as {
        error?: unknown;
        commits?: unknown;
        success?: unknown;
      };
      expect(typeof body.error).toBe("string");
      expect(body.commits).toBeUndefined();
      expect(body.success).toBeUndefined();
      allowedRoots.delete(unbornRepo);
    }
  );
});

describe("structured argv failure honesty", () => {
  it.concurrent(
    "failing git argv in stage route returns structured 500 error, never fake success",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      const before = await statusProbe(fx.worktree);
      const res = await postJson(stageRoutePOST, "/api/git/stage", {
        path: fx.worktree,
        files: ["definitely-missing-file.txt"],
      });
      expect(res.status).toBe(500);
      expect(typeof res.body.error).toBe("string");
      expect((res.body.error as string).length).toBeGreaterThan(0);
      expect(res.body.success).toBeUndefined();
      expect(await statusProbe(fx.worktree)).toEqual(before);

      // Direct service also throws on failing git add argv rather than no-op success.
      expect(() =>
        stageFile(fx.worktree, "another-missing-file.txt")
      ).toThrow();
    }
  );

  it.concurrent(
    "non-git directory throws wrapped status error and route returns 400 rather than clean status",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      expect(() => getGitStatus(fx.nonRepo)).toThrow(
        /Failed to get git status:/
      );

      const res = await getJson(
        urlFor("/api/git/status", { path: fx.nonRepo }),
        "admin"
      );
      expect(res.status).toBe(400);
      expect(res.body).toEqual({ error: "Not a git repository" });
      expect(res.body.staged).toBeUndefined();

      // Commit helpers fail honestly (history/detail/diff throw on non-zero git
      // exit; unsafe detail rev returns null before git) — routes resolve hashes
      // first so unknown commits map to 404 rather than swallowed errors.
      vi.spyOn(console, "error").mockImplementation(() => {});
      expect(() => getCommitHistory(fx.nonRepo)).toThrow();
      expect(() => getCommitDetail(fx.worktree, "not-a-commit-hash")).toThrow();
      expect(getCommitDetail(fx.worktree, "-option-shaped")).toBeNull();
    }
  );

  it.concurrent(
    "passes shell-metacharacter and option-shaped filenames as discrete argv tokens after --",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      // Legal filename on NTFS + POSIX (no / \ : * ? " < > |), hostile to a shell.
      const evilName = "evil; $(touch INJECTED).txt";
      const dashName = "-option-shaped.txt";
      writeAt(fx.worktree, evilName, "literal pathspec content\n");
      writeAt(fx.worktree, dashName, "dash file content\n");

      stageFile(fx.worktree, evilName);
      stageFile(fx.worktree, dashName);

      // dashName needs no C-style quoting in porcelain v1, so getGitStatus parses
      // its exact path. (Non-z porcelain v1 wraps metachar filenames in quotes,
      // which getGitStatus's line.slice(3) leaves intact by design.)
      const [wt, indexedRaw, dashDiff, evilDiff] = await Promise.all([
        statusProbe(fx.worktree),
        gitReadAsync(fx.worktree, ["ls-files", "-z"]),
        diffProbe(fx.worktree, dashName, true),
        diffProbe(fx.worktree, evilName, true),
      ]);
      expect(paths(wt.staged)).toContain(dashName);

      // Verify git's real index staged the metachar filename verbatim (not split
      // into tokens by a shell). `-z` porcelain never C-quotes paths.
      const indexed = indexedRaw.split("\0").filter(Boolean);
      expect(indexed).toContain(evilName);
      expect(indexed).toContain(dashName);

      // Flag-shaped file was staged via `git add -- <file>` and diffs via `-- <file>`.
      expect(dashDiff).toContain("+dash file content");
      expect(evilDiff).toContain("+literal pathspec content");

      // If a shell had been involved, $(touch INJECTED) would have created this file.
      for (const dir of [fx.worktree, fx.repo, fx.base, process.cwd()]) {
        expect(existsSync(join(dir, "INJECTED"))).toBe(false);
      }

      // A failing git argv with shell metacharacters still fails honestly and
      // executes nothing.
      const evilMissing = "missing; $(touch INJECTED2).txt";
      expect(() => stageFile(fx.worktree, evilMissing)).toThrow();
      for (const dir of [fx.worktree, fx.repo, fx.base, process.cwd()]) {
        expect(existsSync(join(dir, "INJECTED2"))).toBe(false);
      }
    }
  );
});

describe("confirmed discard path validation & checkout scoping", () => {
  it.concurrent(
    "discardChanges restores worktree tracked edits and deletes only worktree untracked files",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      // Tracked file dirty in BOTH checkouts with different content.
      discardChanges(fx.worktree, "both-dirty.txt");
      const [wtAfterDiscard, rootAfterDiscard] = await Promise.all([
        statusProbe(fx.worktree),
        statusProbe(fx.repo),
      ]);
      expect(readAt(fx.worktree, "both-dirty.txt")).toBe("both base\n");
      expect(readAt(fx.repo, "both-dirty.txt")).toBe("both root dirty\n");
      expect(paths(wtAfterDiscard.unstaged)).not.toContain("both-dirty.txt");
      expect(paths(rootAfterDiscard.unstaged)).toContain("both-dirty.txt");

      // Same-named untracked file exists independently in both checkouts.
      expect(readAt(fx.worktree, "untracked-shared-name.txt")).toBe(
        "wt untracked payload\n"
      );
      discardChanges(fx.worktree, "untracked-shared-name.txt");
      expect(existsSync(join(fx.worktree, "untracked-shared-name.txt"))).toBe(
        false
      );
      expect(existsSync(join(fx.repo, "untracked-shared-name.txt"))).toBe(true);
      expect(readAt(fx.repo, "untracked-shared-name.txt")).toBe(
        "root untracked payload\n"
      );

      // Shell-metacharacter untracked filename is unlinked literally, never executed.
      const evilUntracked = "semi;$(touch PWNED).txt";
      writeAt(fx.worktree, evilUntracked, "literal\n");
      discardChanges(fx.worktree, evilUntracked);
      expect(existsSync(join(fx.worktree, evilUntracked))).toBe(false);
      for (const dir of [fx.worktree, fx.repo, fx.base, process.cwd()]) {
        expect(existsSync(join(dir, "PWNED"))).toBe(false);
      }
    }
  );

  it.concurrent(
    "POST /api/git/discard refuses anything but a literal confirm:true, leaving bytes intact",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      // The destructive route must fail CLOSED: an omitted `confirm` used to pass
      // the gate, so any caller that simply left the field out discarded work.
      const file = "confirm-gate.txt";
      writeAt(fx.worktree, file, "uncommitted work\n");

      for (const body of [
        { path: fx.worktree, file },
        { path: fx.worktree, file, confirm: false },
        { path: fx.worktree, file, confirm: "true" },
        { path: fx.worktree, file, confirm: 1 },
        { path: fx.worktree, file, confirm: null },
      ]) {
        const res = await postJson(discardRoutePOST, "/api/git/discard", body);
        expect(res.status).toBe(400);
        expect(res.body).toEqual({
          error: "Explicit confirmation is required to discard changes",
        });
      }

      // Nothing was discarded by any of the five attempts.
      expect(readAt(fx.worktree, file)).toBe("uncommitted work\n");

      const allowed = await postJson(discardRoutePOST, "/api/git/discard", {
        path: fx.worktree,
        file,
        confirm: true,
      });
      expect(allowed.status).toBe(200);
    }
  );

  it.concurrent(
    "POST /api/git/discard confirms valid discards and reports failures honestly",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      const okTracked = await postJson(discardRoutePOST, "/api/git/discard", {
        path: fx.worktree,
        file: "shared.txt",
        confirm: true,
      });
      expect(okTracked.status).toBe(200);
      expect(okTracked.body).toEqual({ success: true });
      expect(readAt(fx.worktree, "shared.txt")).toBe("shared base\n");

      const okUntracked = await postJson(discardRoutePOST, "/api/git/discard", {
        path: fx.worktree,
        file: "wt-only.txt",
        confirm: true,
      });
      expect(okUntracked.status).toBe(200);
      expect(existsSync(join(fx.worktree, "wt-only.txt"))).toBe(false);
      // Root's own untracked file is untouched.
      expect(existsSync(join(fx.repo, "root-only.txt"))).toBe(true);

      // Nonexistent file fails inside the service and surfaces as an error, not success.
      const missing = await postJson(discardRoutePOST, "/api/git/discard", {
        path: fx.worktree,
        file: "never-existed-xyz.txt",
        confirm: true,
      });
      expect(missing.status).toBe(500);
      expect(typeof missing.body.error).toBe("string");
      expect(missing.body.success).toBeUndefined();

      const noFile = await postJson(discardRoutePOST, "/api/git/discard", {
        path: fx.worktree,
      });
      expect(noFile.status).toBe(400);
      expect(noFile.body).toEqual({ error: "File is required" });

      const noPath = await postJson(discardRoutePOST, "/api/git/discard", {
        file: "shared.txt",
      });
      expect(noPath.status).toBe(400);
      expect(noPath.body).toEqual({ error: "Path is required" });
    }
  );

  it.concurrent(
    "rejects traversal, absolute outside paths and sibling-prefix escapes before any destructive op",
    async (ctx) => {
      const fx = fixtureFor(ctx);
      const sentinel = join(fx.base, "outside-secret.txt");
      writeFileSync(sentinel, "outside secret intact\n", "utf8");

      // Sibling directory sharing the worktree directory's name prefix.
      const siblingDir = `${fx.worktree}-sibling`;
      mkdirSync(siblingDir, { recursive: true });
      const siblingSecret = join(siblingDir, "secret.txt");
      writeFileSync(siblingSecret, "sibling secret intact\n", "utf8");

      const escapes = [
        `../${basename(sentinel)}`,
        `../${basename(siblingDir)}/secret.txt`,
        sentinel, // absolute path outside the checkout
        join(fx.base, "outside-dir", "f.txt"), // unrelated absolute path
      ];
      for (const escapePath of escapes) {
        expect(() => discardChanges(fx.worktree, escapePath)).toThrow(
          /outside the repository/
        );
      }

      expect(readFileSync(sentinel, "utf8")).toBe("outside secret intact\n");
      expect(readFileSync(siblingSecret, "utf8")).toBe(
        "sibling secret intact\n"
      );
      // Worktree's own dirty file was not touched by rejected escapes.
      expect(readAt(fx.worktree, "both-dirty.txt")).toBe("both wt dirty\n");

      // Same refusals through the real route handler (structured non-200 error).
      for (const file of [
        `../${basename(sentinel)}`,
        sentinel,
        "../$(touch PWNED3).txt",
      ]) {
        const r = await postJson(discardRoutePOST, "/api/git/discard", {
          path: fx.worktree,
          file,
          confirm: true,
        });
        expect(r.status).toBe(500);
        expect(r.body.error).toMatch(/outside the repository/);
        expect(r.body.success).toBeUndefined();
      }
      expect(existsSync(join(fx.base, "PWNED3"))).toBe(false);
      expect(existsSync(join(fx.worktree, "PWNED3"))).toBe(false);
    }
  );
});
