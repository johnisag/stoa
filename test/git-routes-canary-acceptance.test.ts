import { execFileSync } from "child_process";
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
import { rm } from "fs/promises";
import { basename, dirname, join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { isWindows, tmpDir } from "@/lib/platform";

// Route-level real-Git canary coverage for the remaining focused-Git claims in
// docs/acceptance.md line 37 / coverage line 159:
// - porcelain `-z` parsing of spaces/non-ASCII (and POSIX newline) paths and
//   staged rename oldPath records through GET /api/git/status, plus per-file
//   staged/unstaged hunk sets on odd paths;
// - diverged ahead/behind/branch vs `git` subprocess ground truth;
// - POST /api/git/branch and POST /api/git/commit at route level (HEAD/index
//   isolation from the main checkout, existing branch survival, 400 gates);
// - discard confirm fail-closed byte-unchanged + staged-index byte restore and
//   untracked-only unlink through POST /api/git/discard;
// - hostile leading-dash and `$(touch PWN)` literal pathspecs through routes;
// - mocked non-zero git exits on stage/unstage/discard/commit returning
//   structured 500 `{ error }` with success never true and no fake output;
// - option-shaped branch/revision strings → 400 and escaping-junction → 403.

const securityState = vi.hoisted(() => ({ roots: [] as string[] }));

const gitState = vi.hoisted(() => ({
  failSubcommands: new Set<string>(),
  calls: [] as Array<{ args: string[]; cwd?: unknown }>,
}));

// execFileSync is the seam used by lib/git-status.ts (status/stage/unstage/
// discard/commit) and lib/git-history.ts. Default behaviour delegates to the
// REAL git binary; tests opt specific subcommands into non-zero exits.
vi.mock("child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("child_process")>();
  const realExecFileSync = actual.execFileSync;
  return {
    ...actual,
    execFileSync: (
      cmd: string,
      args: string[],
      opts?: Parameters<typeof actual.execFileSync>[2]
    ) => {
      gitState.calls.push({ args: [...args], cwd: opts?.cwd });
      if (cmd === "git" && gitState.failSubcommands.has(String(args[0]))) {
        throw Object.assign(new Error(`injected git ${args[0]} failure`), {
          code: 128,
          status: 128,
          stdout: "FAKE_GIT_STDOUT",
          stderr: `fatal: injected git ${String(args[0])} failure`,
        });
      }
      return realExecFileSync(cmd, args, opts as never);
    },
  };
});

vi.mock("@/lib/api-security", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-security")>();
  return {
    ...actual,
    getAllowedPathRoots: () => securityState.roots,
  };
});

import { GET as statusRouteGET } from "@/app/api/git/status/route";
import { POST as stageRoutePOST } from "@/app/api/git/stage/route";
import { POST as unstageRoutePOST } from "@/app/api/git/unstage/route";
import { POST as commitRoutePOST } from "@/app/api/git/commit/route";
import { POST as discardRoutePOST } from "@/app/api/git/discard/route";
import {
  GET as branchRouteGET,
  POST as branchRoutePOST,
} from "@/app/api/git/branch/route";
import { GET as historyRouteGET } from "@/app/api/git/history/route";
import { GET as historyDetailRouteGET } from "@/app/api/git/history/[hash]/route";
import { GET as historyDiffRouteGET } from "@/app/api/git/history/[hash]/diff/route";

const WT_BRANCH = "feature/canary-git-routes";
const BASE_SUBJECT = "base commit on main";
const LAMBDA_FILE = "dir/a λ.txt";
const NEWLINE_FILE = "odd\nname.txt";

interface Fixture {
  base: string;
  repo: string;
  worktree: string;
  nonRepo: string;
  hooksDir: string;
  baseHead: string;
}

let fx: Fixture;
let createdLinks: string[] = [];
const savedGitEnv: Record<string, string | undefined> = {};

const GIT_ENV_KEYS = [
  "GIT_CONFIG_GLOBAL",
  "GIT_CONFIG_NOSYSTEM",
  "GIT_TERMINAL_PROMPT",
] as const;

function gitRaw(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    windowsHide: isWindows,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 20 * 1024 * 1024,
  });
}

function gitBuf(cwd: string, args: string[]): Buffer {
  return execFileSync("git", args, {
    cwd,
    windowsHide: isWindows,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 20 * 1024 * 1024,
  });
}

function writeAt(
  root: string,
  relPath: string,
  content: string | Buffer
): void {
  const full = join(root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
}

function readBuf(root: string, relPath: string): Buffer {
  return readFileSync(join(root, relPath));
}

function configureRepoIdentity(cwd: string, hooksDir: string): void {
  gitRaw(cwd, ["config", "user.name", "Stoa Git Route Canary"]);
  gitRaw(cwd, ["config", "user.email", "git-routes-canary@example.invalid"]);
  gitRaw(cwd, ["config", "commit.gpgsign", "false"]);
  gitRaw(cwd, ["config", "core.autocrlf", "false"]);
  gitRaw(cwd, ["config", "core.hooksPath", hooksDir.replace(/\\/g, "/")]);
}

beforeEach(async () => {
  for (const key of GIT_ENV_KEYS) savedGitEnv[key] = process.env[key];
  gitState.failSubcommands = new Set();
  gitState.calls = [];
  createdLinks = [];

  const base = realpathSync(
    mkdtempSync(join(tmpDir(), "stoa-git-routes-canary-"))
  );
  const emptyConfig = join(base, "empty-gitconfig");
  writeFileSync(emptyConfig, "", "utf8");
  process.env.GIT_CONFIG_GLOBAL = emptyConfig;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_TERMINAL_PROMPT = "0";

  const hooksDir = join(base, "empty-hooks");
  mkdirSync(hooksDir, { recursive: true });
  const repo = join(base, "repo");
  mkdirSync(repo, { recursive: true });
  gitRaw(repo, ["init", "-b", "main"]);
  configureRepoIdentity(repo, hooksDir);

  writeAt(repo, "shared.txt", "shared base line1\nshared base line2\n");
  writeAt(repo, LAMBDA_FILE, "lambda base v1\n");
  writeAt(repo, "rename-src.txt", "rename base\n");
  writeAt(repo, "staged-index.txt", "HEAD original bytes\n");
  gitRaw(repo, ["add", "-A"]);
  gitRaw(repo, ["commit", "-q", "-m", BASE_SUBJECT]);

  const worktree = join(base, "wt");
  gitRaw(repo, ["worktree", "add", "-q", "-b", WT_BRANCH, worktree, "HEAD"]);

  const nonRepo = join(base, "plain-folder");
  mkdirSync(nonRepo, { recursive: true });
  writeAt(nonRepo, "not-a-repo.txt", "plain\n");

  fx = {
    base,
    repo,
    worktree,
    nonRepo,
    hooksDir,
    baseHead: gitRaw(repo, ["rev-parse", "HEAD"]).trim(),
  };
  securityState.roots = [repo, worktree, nonRepo];
}, 60_000);

afterEach(async () => {
  vi.restoreAllMocks();
  gitState.failSubcommands = new Set();
  gitState.calls = [];
  securityState.roots = [];
  for (const key of GIT_ENV_KEYS) {
    const prev = savedGitEnv[key];
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
  }
  // Remove links/junctions before deleting targets (Windows junction safety).
  for (const link of createdLinks) {
    try {
      rmSync(link, { force: true });
    } catch {
      // Best effort before recursive temp cleanup below.
    }
  }
  createdLinks = [];
  if (fx?.base) {
    await rm(fx.base, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}, 60_000);

function urlFor(routePath: string, params: Record<string, string>): string {
  return `${routePath}?${new URLSearchParams(params).toString()}`;
}

function getRoute(
  handler: (req: NextRequest) => Promise<Response> | Response,
  url: string,
  admin = true
): Promise<{ status: number; body: Record<string, any> }> {
  const headers: Record<string, string> = {};
  if (admin) headers["x-stoa-scope"] = "admin";
  const req = new NextRequest(`http://localhost${url}`, { headers });
  return Promise.resolve(handler(req)).then(async (res) => ({
    status: res.status,
    body: await res.json(),
  }));
}

function postRoute(
  handler: (req: NextRequest) => Promise<Response>,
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
  return Promise.resolve(handler(req)).then(async (res) => ({
    status: res.status,
    body: await res.json(),
  }));
}

function pathsOf(list: Array<{ path: string }>): string[] {
  return list.map((f) => f.path).sort();
}

function expectNoPwnFile(...extraDirs: string[]): void {
  for (const dir of [
    fx.worktree,
    fx.repo,
    fx.base,
    process.cwd(),
    ...extraDirs,
  ]) {
    expect(existsSync(join(dir, "PWN"))).toBe(false);
  }
}

describe("GET /api/git/status -z odd filenames and ground-truth ahead/behind", () => {
  it("preserves spaces, non-ASCII, rename oldPath and (POSIX) newline paths through -z and returns only that file's staged/unstaged hunks", async () => {
    // Dirty main checkout canaries that must never appear in worktree lists.
    writeAt(fx.repo, "shared.txt", "main checkout dirty canary\n");
    writeAt(fx.repo, "main-only-canary.txt", "main untracked canary\n");

    // Worktree odd staged+unstaged path, staged odd added path, staged rename
    // (two NUL tokens in -z porcelain), untracked odd paths.
    writeAt(fx.worktree, LAMBDA_FILE, "lambda staged v2\n");
    gitRaw(fx.worktree, ["add", "--", LAMBDA_FILE]);
    writeAt(fx.worktree, LAMBDA_FILE, "lambda unstaged v3\n");

    const stagedOddAdded = "staged λ file.txt";
    writeAt(fx.worktree, stagedOddAdded, "staged odd content\n");
    gitRaw(fx.worktree, ["add", "--", stagedOddAdded]);

    const renameDst = "renamed λ dst.txt";
    gitRaw(fx.worktree, ["mv", "rename-src.txt", renameDst]);

    const untrackedOdd = "untracked space λ.txt";
    writeAt(fx.worktree, untrackedOdd, "untracked odd content\n");
    if (!isWindows) {
      // NTFS/Win32 forbids control byte 0x0A in filenames; POSIX allows it.
      writeAt(fx.worktree, NEWLINE_FILE, "newline filename content\n");
    }

    const res = await getRoute(
      statusRouteGET,
      urlFor("/api/git/status", { path: fx.worktree })
    );
    expect(res.status).toBe(200);

    expect(res.body.branch).toBe(WT_BRANCH);
    expect(pathsOf(res.body.staged)).toEqual(
      [LAMBDA_FILE, stagedOddAdded, renameDst].sort()
    );
    expect(pathsOf(res.body.unstaged)).toEqual([LAMBDA_FILE]);
    const expectedUntracked = isWindows
      ? [untrackedOdd]
      : [untrackedOdd, NEWLINE_FILE].sort();
    expect(pathsOf(res.body.untracked)).toEqual(expectedUntracked);

    expect(
      res.body.staged.find((f: any) => f.path === renameDst)
    ).toMatchObject({
      status: "renamed",
      oldPath: "rename-src.txt",
      staged: true,
    });

    // Base-checkout drift surfaced without main's file paths in lists.
    expect(res.body.baseWorktree).toMatchObject({ branch: "main" });
    const listedAll = [
      ...pathsOf(res.body.staged),
      ...pathsOf(res.body.unstaged),
      ...pathsOf(res.body.untracked),
    ];
    expect(listedAll).not.toContain("shared.txt");
    expect(listedAll).not.toContain("main-only-canary.txt");

    // Per-file route diff returns ONLY that hunk set for staged=true vs false.
    const stagedDiff = await getRoute(
      statusRouteGET,
      urlFor("/api/git/status", {
        path: fx.worktree,
        file: LAMBDA_FILE,
        staged: "true",
      })
    );
    expect(stagedDiff.status).toBe(200);
    expect(stagedDiff.body.diff).toContain("+lambda staged v2");
    expect(stagedDiff.body.diff).toContain("-lambda base v1");
    expect(stagedDiff.body.diff).not.toContain("lambda unstaged v3");

    const unstagedDiff = await getRoute(
      statusRouteGET,
      urlFor("/api/git/status", {
        path: fx.worktree,
        file: LAMBDA_FILE,
        staged: "false",
      })
    );
    expect(unstagedDiff.status).toBe(200);
    expect(unstagedDiff.body.diff).toContain("+lambda unstaged v3");
    expect(unstagedDiff.body.diff).toContain("-lambda staged v2");
    expect(unstagedDiff.body.diff).not.toContain("+lambda base v1");
  }, 30_000);

  it("matches diverged ahead/behind/branch against git subprocess ground truth", async () => {
    const originBare = join(fx.base, "origin.git");
    gitRaw(fx.base, ["init", "--bare", "-b", "main", originBare]);
    gitRaw(fx.worktree, ["remote", "add", "origin", originBare]);
    gitRaw(fx.worktree, ["push", "-q", "-u", "origin", WT_BRANCH]);

    // Two local commits on the worktree branch → ahead by 2.
    for (let i = 1; i <= 2; i++) {
      writeAt(fx.worktree, `local-ahead-${i}.txt`, `local commit ${i}\n`);
      gitRaw(fx.worktree, ["add", "--", `local-ahead-${i}.txt`]);
      gitRaw(fx.worktree, ["commit", "-q", "-m", `local ahead ${i}`]);
    }

    // One independent commit pushed to the upstream branch from a peer clone →
    // worktree branch is behind by 1 as well (diverged, not merely ahead).
    const peer = join(fx.base, "peer-clone");
    gitRaw(fx.base, ["clone", "-q", "-b", WT_BRANCH, originBare, peer]);
    configureRepoIdentity(peer, fx.hooksDir);
    writeAt(peer, "upstream-peer.txt", "upstream peer commit\n");
    gitRaw(peer, ["add", "--", "upstream-peer.txt"]);
    gitRaw(peer, ["commit", "-q", "-m", "upstream peer advance"]);
    gitRaw(peer, ["push", "-q", "origin", WT_BRANCH]);
    gitRaw(fx.worktree, ["fetch", "-q", "origin"]);

    const [behindGt, aheadGt] = gitRaw(fx.worktree, [
      "rev-list",
      "--left-right",
      "--count",
      "@{upstream}...HEAD",
    ])
      .trim()
      .split(/\s+/)
      .map(Number);
    const branchGt = gitRaw(fx.worktree, ["branch", "--show-current"]).trim();
    // Sanity-check ground truth itself is genuinely diverged (both non-zero).
    expect({ aheadGt, behindGt }).toEqual({ aheadGt: 2, behindGt: 1 });
    expect(branchGt).toBe(WT_BRANCH);

    const res = await getRoute(
      statusRouteGET,
      urlFor("/api/git/status", { path: fx.worktree })
    );
    expect(res.status).toBe(200);
    expect(res.body.ahead).toBe(aheadGt);
    expect(res.body.behind).toBe(behindGt);
    expect(res.body.branch).toBe(branchGt);

    const mainRes = await getRoute(
      statusRouteGET,
      urlFor("/api/git/status", { path: fx.repo })
    );
    expect(mainRes.status).toBe(200);
    expect(mainRes.body.branch).toBe("main");
  }, 45_000);
});

describe("POST /api/git/branch and /api/git/commit at route level", () => {
  it("branch route creates and switches in worktree only, leaves existing branch HEAD untouched, and 400s invalid/option-shaped names", async () => {
    const created = "feature/route-created";
    const res = await postRoute(branchRoutePOST, "/api/git/branch", {
      path: fx.worktree,
      branchName: created,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, branch: created });
    expect(gitRaw(fx.worktree, ["branch", "--show-current"]).trim()).toBe(
      created
    );
    expect(gitRaw(fx.worktree, ["rev-parse", "HEAD"]).trim()).toBe(fx.baseHead);
    expect(gitRaw(fx.repo, ["branch", "--show-current"]).trim()).toBe("main");
    expect(gitRaw(fx.repo, ["rev-parse", "main"]).trim()).toBe(fx.baseHead);
    expect(gitState.calls).toContainEqual(
      expect.objectContaining({ args: ["checkout", "-b", created] })
    );

    const getInfo = await getRoute(
      branchRouteGET,
      urlFor("/api/git/branch", { path: fx.worktree })
    );
    expect(getInfo.status).toBe(200);
    expect(getInfo.body.branch).toBe(created);
    expect(getInfo.body.branches).toContain(created);
    expect(getInfo.body.branches).toContain("main");

    // Existing branch with a distinct HEAD sha is never force-reset (`-B`).
    const existing = "feature/existing-untouched";
    gitRaw(fx.worktree, ["branch", existing, fx.baseHead]);
    writeAt(fx.worktree, "advance-current.txt", "advance\n");
    gitRaw(fx.worktree, ["add", "--", "advance-current.txt"]);
    gitRaw(fx.worktree, ["commit", "-q", "-m", "advance current branch"]);
    const currentHead = gitRaw(fx.worktree, ["rev-parse", "HEAD"]).trim();
    expect(currentHead).not.toBe(fx.baseHead);

    const dup = await postRoute(branchRoutePOST, "/api/git/branch", {
      path: fx.worktree,
      branchName: existing,
    });
    expect(dup.status).toBeGreaterThanOrEqual(400);
    expect(dup.body.success).toBeUndefined();
    expect(typeof dup.body.error).toBe("string");
    expect(gitRaw(fx.worktree, ["rev-parse", existing]).trim()).toBe(
      fx.baseHead
    );
    expect(gitRaw(fx.worktree, ["branch", "--show-current"]).trim()).toBe(
      created
    );

    // Invalid and option-shaped branch names refuse 400 before any git spawn.
    gitState.calls = [];
    for (const bad of [
      "-B",
      "-d",
      "--force",
      "--detach",
      "",
      "bad name",
      "bad..name",
      "a\0b",
    ]) {
      const r = await postRoute(branchRoutePOST, "/api/git/branch", {
        path: fx.worktree,
        branchName: bad,
      });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "Invalid branch name" });
    }
    expect(gitState.calls).toEqual([]);
    expect(gitRaw(fx.worktree, ["rev-parse", "HEAD"]).trim()).toBe(currentHead);
    expect(gitRaw(fx.worktree, ["branch", "--show-current"]).trim()).toBe(
      created
    );
  }, 30_000);

  it("commit route advances worktree HEAD by one commit, leaves main HEAD unchanged, and commits odd filenames", async () => {
    writeAt(fx.worktree, "shared.txt", "shared committed via route\n");
    writeAt(fx.worktree, LAMBDA_FILE, "lambda commit odd content\n");
    gitRaw(fx.worktree, ["add", "--", "shared.txt", LAMBDA_FILE]);
    if (!isWindows) {
      writeAt(fx.worktree, NEWLINE_FILE, "committed newline path\n");
      gitRaw(fx.worktree, ["add", "--", NEWLINE_FILE]);
    }
    // Unstaged and untracked entries stay out of the commit.
    writeAt(fx.worktree, "staged-index.txt", "left unstaged in worktree\n");
    writeAt(fx.worktree, "untracked-keep.txt", "left untracked\n");

    const wtHeadBefore = gitRaw(fx.worktree, ["rev-parse", "HEAD"]).trim();
    const countBefore = Number(
      gitRaw(fx.worktree, ["rev-list", "--count", "HEAD"]).trim()
    );
    const mainHeadBefore = gitRaw(fx.repo, ["rev-parse", "HEAD"]).trim();
    const message = "route commit $(touch PWN)\n\nbody λ line";

    const res = await postRoute(commitRoutePOST, "/api/git/commit", {
      path: fx.worktree,
      message,
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.newBranch).toBe(false);
    expect(typeof res.body.output).toBe("string");

    const wtHeadAfter = gitRaw(fx.worktree, ["rev-parse", "HEAD"]).trim();
    expect(wtHeadAfter).not.toBe(wtHeadBefore);
    expect(gitRaw(fx.worktree, ["rev-parse", "HEAD^"]).trim()).toBe(
      wtHeadBefore
    );
    expect(
      Number(gitRaw(fx.worktree, ["rev-list", "--count", "HEAD"]).trim())
    ).toBe(countBefore + 1);
    expect(
      gitRaw(fx.worktree, ["show", "-s", "--format=%B", "HEAD"]).trim()
    ).toBe(message);
    expect(gitRaw(fx.repo, ["rev-parse", "HEAD"]).trim()).toBe(mainHeadBefore);
    expect(gitRaw(fx.repo, ["branch", "--show-current"]).trim()).toBe("main");
    expectNoPwnFile();

    // Uncommitted worktree-only entries remain uncommitted in this checkout.
    const afterStatus = await getRoute(
      statusRouteGET,
      urlFor("/api/git/status", { path: fx.worktree })
    );
    expect(pathsOf(afterStatus.body.staged)).toEqual([]);
    expect(pathsOf(afterStatus.body.unstaged)).toEqual(["staged-index.txt"]);
    expect(pathsOf(afterStatus.body.untracked)).toEqual(["untracked-keep.txt"]);

    // History detail/diff routes reflect the new worktree HEAD and exact -z
    // odd paths; main's history stays on main's own HEAD.
    const detail = await getRoute(
      (req) =>
        historyDetailRouteGET(req, {
          params: Promise.resolve({ hash: wtHeadAfter }),
        }),
      urlFor(`/api/git/history/${wtHeadAfter}`, { path: fx.worktree })
    );
    expect(detail.status).toBe(200);
    expect(detail.body.commit.hash).toBe(wtHeadAfter);
    const committedPaths = detail.body.commit.files.map((f: any) => f.path);
    expect(committedPaths).toContain("shared.txt");
    expect(committedPaths).toContain(LAMBDA_FILE);
    if (!isWindows) expect(committedPaths).toContain(NEWLINE_FILE);
    expect(committedPaths).not.toContain("untracked-keep.txt");

    const diff = await getRoute(
      (req) =>
        historyDiffRouteGET(req, {
          params: Promise.resolve({ hash: wtHeadAfter }),
        }),
      urlFor(`/api/git/history/${wtHeadAfter}/diff`, {
        path: fx.worktree,
        file: LAMBDA_FILE,
      })
    );
    expect(diff.status).toBe(200);
    expect(diff.body.diff).toContain("+lambda commit odd content");

    const mainHistory = await getRoute(
      historyRouteGET,
      urlFor("/api/git/history", { path: fx.repo })
    );
    expect(mainHistory.status).toBe(200);
    expect(mainHistory.body.commits[0].hash).toBe(mainHeadBefore);
    expect(mainHistory.body.commits[0].subject).toBe(BASE_SUBJECT);
  }, 45_000);

  it("commit route returns 400 for nothing staged, blank/NUL/missing message and option-shaped branchName without running git", async () => {
    writeAt(fx.worktree, "shared.txt", "unstaged only dirty\n");
    writeAt(fx.worktree, "untracked-only.txt", "untracked only\n");
    const headBefore = gitRaw(fx.worktree, ["rev-parse", "HEAD"]).trim();

    // Unstaged/untracked dirt is not staged work → 400, zero git commit spawn.
    gitState.calls = [];
    const noneStaged = await postRoute(commitRoutePOST, "/api/git/commit", {
      path: fx.worktree,
      message: "valid message",
    });
    expect(noneStaged.status).toBe(400);
    expect(noneStaged.body).toEqual({ error: "No staged changes to commit" });
    expect(gitState.calls.filter((c) => c.args[0] === "commit")).toEqual([]);

    // Stage real work so only message/branchName validation can fail.
    gitRaw(fx.worktree, ["add", "--", "shared.txt"]);

    gitState.calls = [];
    for (const badMessage of [
      "",
      "   \n\t",
      "has\0nul",
      undefined,
      123,
    ] as unknown[]) {
      const r = await postRoute(commitRoutePOST, "/api/git/commit", {
        path: fx.worktree,
        message: badMessage,
      });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "Commit message is required" });
    }
    for (const badBranch of ["-B", "--no-verify", "-m"]) {
      const r = await postRoute(commitRoutePOST, "/api/git/commit", {
        path: fx.worktree,
        message: "valid message",
        branchName: badBranch,
      });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "Invalid branch name" });
    }
    // Every message/branchName refusal happened before any git subprocess.
    expect(gitState.calls).toEqual([]);
    expect(gitRaw(fx.worktree, ["rev-parse", "HEAD"]).trim()).toBe(headBefore);
    expect(gitRaw(fx.worktree, ["branch", "--show-current"]).trim()).toBe(
      WT_BRANCH
    );

    // Non-git directory paths return 400 on the git mutation routes too.
    for (const [handler, url, payload] of [
      [stageRoutePOST, "/api/git/stage", { files: ["a.txt"] }],
      [unstageRoutePOST, "/api/git/unstage", { files: ["a.txt"] }],
      [commitRoutePOST, "/api/git/commit", { message: "ok", files: undefined }],
      [discardRoutePOST, "/api/git/discard", { file: "a.txt", confirm: true }],
      [branchRoutePOST, "/api/git/branch", { branchName: "ok-branch" }],
    ] as const) {
      const r = await postRoute(handler, url, {
        ...payload,
        path: fx.nonRepo,
      });
      expect(r.status).toBe(400);
      expect(r.body).toEqual({ error: "Not a git repository" });
    }
  }, 30_000);
});

describe("POST /api/git/discard byte-level fail-closed and index restore", () => {
  it("refuses omitted/false/'true' confirm and invalid file with byte-unchanged files and zero git spawns", async () => {
    // Staged change plus a further unstaged edit in worktree; dirty same-named
    // file in main; sibling file next to target in worktree.
    writeAt(fx.worktree, "staged-index.txt", "STAGED INDEX BYTES\n");
    gitRaw(fx.worktree, ["add", "--", "staged-index.txt"]);
    writeAt(fx.worktree, "staged-index.txt", "WORKTREE EDIT BYTES\n");
    writeAt(fx.worktree, "sibling-keep.txt", "sibling untouched\n");
    writeAt(fx.repo, "staged-index.txt", "MAIN DIRTY BYTES\n");

    const wtBytesBefore = readBuf(fx.worktree, "staged-index.txt");
    const indexBlobBefore = gitBuf(fx.worktree, ["show", ":staged-index.txt"]);
    const mainBytesBefore = readBuf(fx.repo, "staged-index.txt");
    const siblingBefore = readBuf(fx.worktree, "sibling-keep.txt");

    const payloads: Array<Record<string, unknown>> = [
      { path: fx.worktree, file: "staged-index.txt" },
      { path: fx.worktree, file: "staged-index.txt", confirm: false },
      { path: fx.worktree, file: "staged-index.txt", confirm: "true" },
      { path: fx.worktree, file: "", confirm: true },
      { path: fx.worktree, file: 42, confirm: true },
    ];

    gitState.calls = [];
    for (const payload of payloads) {
      const r = await postRoute(discardRoutePOST, "/api/git/discard", payload);
      expect(r.status).toBe(400);
      expect(r.body.success).toBeUndefined();
      expect(typeof r.body.error).toBe("string");
    }
    // Gate failed closed before sandbox/git/any destructive subprocess.
    expect(gitState.calls).toEqual([]);

    expect(readBuf(fx.worktree, "staged-index.txt")).toEqual(wtBytesBefore);
    expect(gitBuf(fx.worktree, ["show", ":staged-index.txt"])).toEqual(
      indexBlobBefore
    );
    expect(readBuf(fx.repo, "staged-index.txt")).toEqual(mainBytesBefore);
    expect(readBuf(fx.worktree, "sibling-keep.txt")).toEqual(siblingBefore);
  }, 30_000);

  it("with confirm:true restores tracked bytes from the staged index, restores HEAD bytes when unstaged-only, and unlinks only the targeted untracked file", async () => {
    // staged-index.txt has distinct HEAD, index, and worktree byte sequences.
    writeAt(fx.worktree, "staged-index.txt", "STAGED INDEX BYTES\n");
    gitRaw(fx.worktree, ["add", "--", "staged-index.txt"]);
    writeAt(fx.worktree, "staged-index.txt", "WORKTREE EDIT BYTES\n");
    const headBlob = gitBuf(fx.worktree, ["show", "HEAD:staged-index.txt"]);
    const indexBlob = gitBuf(fx.worktree, ["show", ":staged-index.txt"]);
    expect(indexBlob.equals(headBlob)).toBe(false);

    // shared.txt has only an unstaged edit → discard restores HEAD bytes.
    writeAt(fx.worktree, "shared.txt", "unstaged only edit\n");
    const sharedHeadBlob = gitBuf(fx.worktree, ["show", "HEAD:shared.txt"]);

    // Untracked target + sibling untracked in worktree + same-named untracked in main.
    writeAt(fx.worktree, "sub/u-target.txt", "worktree untracked target\n");
    writeAt(fx.worktree, "sub/u-sibling.txt", "worktree untracked sibling\n");
    writeAt(fx.repo, "sub/u-target.txt", "main same-named untracked\n");
    writeAt(fx.repo, "staged-index.txt", "MAIN STILL DIRTY\n");

    gitState.calls = [];
    const r1 = await postRoute(discardRoutePOST, "/api/git/discard", {
      path: fx.worktree,
      file: "staged-index.txt",
      confirm: true,
    });
    expect(r1.status).toBe(200);
    expect(r1.body).toEqual({ success: true });
    expect(readBuf(fx.worktree, "staged-index.txt").equals(indexBlob)).toBe(
      true
    );
    expect(readBuf(fx.worktree, "staged-index.txt").equals(headBlob)).toBe(
      false
    );
    expect(gitState.calls).toContainEqual(
      expect.objectContaining({
        args: ["checkout", "--", "staged-index.txt"],
      })
    );

    const r2 = await postRoute(discardRoutePOST, "/api/git/discard", {
      path: fx.worktree,
      file: "shared.txt",
      confirm: true,
    });
    expect(r2.status).toBe(200);
    expect(readBuf(fx.worktree, "shared.txt").equals(sharedHeadBlob)).toBe(
      true
    );

    const r3 = await postRoute(discardRoutePOST, "/api/git/discard", {
      path: fx.worktree,
      file: "sub/u-target.txt",
      confirm: true,
    });
    expect(r3.status).toBe(200);
    expect(r3.body).toEqual({ success: true });
    expect(existsSync(join(fx.worktree, "sub/u-target.txt"))).toBe(false);
    expect(readBuf(fx.worktree, "sub/u-sibling.txt").toString("utf8")).toBe(
      "worktree untracked sibling\n"
    );
    expect(readBuf(fx.repo, "sub/u-target.txt").toString("utf8")).toBe(
      "main same-named untracked\n"
    );
    expect(readBuf(fx.repo, "staged-index.txt").toString("utf8")).toBe(
      "MAIN STILL DIRTY\n"
    );

    // Sibling-prefix traversal via route refuses before any destructive git op
    // and leaves the outside sentinel byte-identical (route-level check).
    const siblingDir = `${fx.worktree}-sibling`;
    writeAt(siblingDir, "secret.txt", "sibling secret bytes\n");
    gitState.calls = [];
    const escape = await postRoute(discardRoutePOST, "/api/git/discard", {
      path: fx.worktree,
      file: `../${basename(fx.worktree)}-sibling/secret.txt`,
      confirm: true,
    });
    expect(escape.status).toBeGreaterThanOrEqual(400);
    expect(escape.body.success).toBeUndefined();
    expect(escape.body.error).toMatch(/outside the repository/);
    const destructiveCalls = gitState.calls.filter((c) =>
      ["checkout", "add", "reset", "commit"].includes(String(c.args[0]))
    );
    expect(destructiveCalls).toEqual([]);
    expect(readBuf(siblingDir, "secret.txt").toString("utf8")).toBe(
      "sibling secret bytes\n"
    );
  }, 30_000);
});

describe("hostile literal pathspecs through routes", () => {
  it("passes leading-dash and $(touch PWN) paths after -- on stage/diff/commit/unstage/discard and PWN never exists", async () => {
    const dashName = "-leading-dash.txt";
    const pwnName = "$(touch PWN)";
    const dashPwnName = "-dash-$(touch PWN).txt";
    const hostile = [dashName, pwnName, dashPwnName];

    writeAt(fx.worktree, dashName, "dash original bytes\n");
    writeAt(fx.worktree, pwnName, "pwn original bytes\n");
    writeAt(fx.worktree, dashPwnName, "dash pwn original bytes\n");

    const staged = await postRoute(stageRoutePOST, "/api/git/stage", {
      path: fx.worktree,
      files: hostile,
    });
    expect(staged.status).toBe(200);
    expect(staged.body).toEqual({ success: true });

    const indexEntries = gitRaw(fx.worktree, ["ls-files", "-z"])
      .split("\0")
      .filter(Boolean);
    for (const name of hostile) expect(indexEntries).toContain(name);

    const dashDiff = await getRoute(
      statusRouteGET,
      urlFor("/api/git/status", {
        path: fx.worktree,
        file: dashName,
        staged: "true",
      })
    );
    expect(dashDiff.status).toBe(200);
    expect(dashDiff.body.diff).toContain("+dash original bytes");

    const committed = await postRoute(commitRoutePOST, "/api/git/commit", {
      path: fx.worktree,
      message: "commit literal $(touch PWN)",
    });
    expect(committed.status).toBe(200);
    expect(committed.body.success).toBe(true);

    // Modify all three tracked files; route discard must `checkout --` the
    // leading-dash file (restore bytes), never misclassify it as untracked and
    // unlink it from disk.
    writeAt(fx.worktree, dashName, "dash modified bytes\n");
    writeAt(fx.worktree, pwnName, "pwn modified bytes\n");
    writeAt(fx.worktree, dashPwnName, "dash pwn modified bytes\n");

    for (const [file, restored] of [
      [dashName, "dash original bytes\n"],
      [pwnName, "pwn original bytes\n"],
      [dashPwnName, "dash pwn original bytes\n"],
    ] as const) {
      const d = await postRoute(discardRoutePOST, "/api/git/discard", {
        path: fx.worktree,
        file,
        confirm: true,
      });
      expect(d.status).toBe(200);
      expect(d.body).toEqual({ success: true });
      expect(existsSync(join(fx.worktree, file))).toBe(true);
      expect(readFileSync(join(fx.worktree, file), "utf8")).toBe(restored);
    }

    // Unstage leading-dash path via route: index reverts to HEAD, worktree keeps
    // its literal file.
    writeAt(fx.worktree, dashName, "dash staged then unstaged\n");
    expect(
      (
        await postRoute(stageRoutePOST, "/api/git/stage", {
          path: fx.worktree,
          files: [dashName],
        })
      ).status
    ).toBe(200);
    const unstaged = await postRoute(unstageRoutePOST, "/api/git/unstage", {
      path: fx.worktree,
      files: [dashName],
    });
    expect(unstaged.status).toBe(200);
    expect(unstaged.body).toEqual({ success: true });
    expect(readFileSync(join(fx.worktree, dashName), "utf8")).toBe(
      "dash staged then unstaged\n"
    );
    const cachedNames = gitRaw(fx.worktree, [
      "diff",
      "--cached",
      "--name-only",
      "-z",
    ])
      .split("\0")
      .filter(Boolean);
    expect(cachedNames).not.toContain(dashName);

    // Untracked hostile file discard unlinks literal target only; a shell would
    // have run `touch PWN` and failed on leading-dash flags.
    const untrackedPwn = "untracked-$(touch PWN)";
    writeAt(fx.worktree, untrackedPwn, "remove me literally\n");
    writeAt(fx.repo, untrackedPwn, "keep main's untracked copy\n");
    const rmRes = await postRoute(discardRoutePOST, "/api/git/discard", {
      path: fx.worktree,
      file: untrackedPwn,
      confirm: true,
    });
    expect(rmRes.status).toBe(200);
    expect(existsSync(join(fx.worktree, untrackedPwn))).toBe(false);
    expect(readFileSync(join(fx.repo, untrackedPwn), "utf8")).toBe(
      "keep main's untracked copy\n"
    );

    expectNoPwnFile();
  }, 45_000);
});

describe("mocked non-zero git exits and escaping junction containment", () => {
  it("returns structured 500 { error } with success never true and no fake output for mocked stage/unstage/discard/commit failures", async () => {
    writeAt(fx.worktree, "stage-target.txt", "untracked stage target\n");
    writeAt(fx.worktree, "shared.txt", "staged shared edit\n");
    gitRaw(fx.worktree, ["add", "--", "shared.txt"]);
    writeAt(fx.worktree, "staged-index.txt", "unstaged tracked edit\n");
    const wtHeadBefore = gitRaw(fx.worktree, ["rev-parse", "HEAD"]).trim();

    const cases = [
      {
        label: "stage",
        subcommand: "add",
        handler: stageRoutePOST,
        url: "/api/git/stage",
        payload: { path: fx.worktree, files: ["stage-target.txt"] },
        expectedArgv: ["add", "--", "stage-target.txt"],
        verifyUnchanged: () => {
          expect(
            gitRaw(fx.worktree, [
              "status",
              "--porcelain=v1",
              "-z",
              "--",
              "stage-target.txt",
            ])
          ).toBe("?? stage-target.txt\0");
        },
      },
      {
        label: "unstage",
        subcommand: "reset",
        handler: unstageRoutePOST,
        url: "/api/git/unstage",
        payload: { path: fx.worktree, files: ["shared.txt"] },
        expectedArgv: ["reset", "HEAD", "--", "shared.txt"],
        verifyUnchanged: () => {
          expect(
            gitRaw(fx.worktree, [
              "diff",
              "--cached",
              "--name-only",
              "--",
              "shared.txt",
            ]).trim()
          ).toBe("shared.txt");
        },
      },
      {
        label: "discard",
        subcommand: "checkout",
        handler: discardRoutePOST,
        url: "/api/git/discard",
        payload: {
          path: fx.worktree,
          file: "staged-index.txt",
          confirm: true,
        },
        expectedArgv: ["checkout", "--", "staged-index.txt"],
        verifyUnchanged: () => {
          expect(
            readFileSync(join(fx.worktree, "staged-index.txt"), "utf8")
          ).toBe("unstaged tracked edit\n");
        },
      },
      {
        label: "commit",
        subcommand: "commit",
        handler: commitRoutePOST,
        url: "/api/git/commit",
        payload: { path: fx.worktree, message: "must not land" },
        expectedArgv: ["commit", "-m", "must not land"],
        verifyUnchanged: () => {
          expect(gitRaw(fx.worktree, ["rev-parse", "HEAD"]).trim()).toBe(
            wtHeadBefore
          );
        },
      },
    ];

    for (const c of cases) {
      gitState.calls = [];
      gitState.failSubcommands = new Set([c.subcommand]);
      const r = await postRoute(c.handler, c.url, c.payload);
      gitState.failSubcommands = new Set();

      expect(r.status, c.label).toBe(500);
      expect(typeof r.body.error, c.label).toBe("string");
      expect(r.body.error.length).toBeGreaterThan(0);
      expect(r.body.success).not.toBe(true);
      expect(r.body.success).toBeUndefined();
      expect(r.body.output).toBeUndefined();
      expect(JSON.stringify(r.body)).not.toContain("FAKE_GIT_STDOUT");
      expect(gitState.calls).toContainEqual(
        expect.objectContaining({ args: c.expectedArgv })
      );

      // Real git state was not mutated behind a reported failure.
      c.verifyUnchanged();
    }

    // Unstage with omitted files (unstageAll) also surfaces mocked non-zero exit.
    gitState.calls = [];
    gitState.failSubcommands = new Set(["reset"]);
    const allRes = await postRoute(unstageRoutePOST, "/api/git/unstage", {
      path: fx.worktree,
    });
    gitState.failSubcommands = new Set();
    expect(allRes.status).toBe(500);
    expect(typeof allRes.body.error).toBe("string");
    expect(allRes.body.success).toBeUndefined();
    expect(gitState.calls).toContainEqual(
      expect.objectContaining({ args: ["reset", "HEAD"] })
    );
    expect(
      gitRaw(fx.worktree, [
        "diff",
        "--cached",
        "--name-only",
        "--",
        "shared.txt",
      ]).trim()
    ).toBe("shared.txt");
  }, 30_000);

  it("escaping junction inside an allowed root returns 403 on /api/git/* handlers before any git runs and leaves outside repo untouched", async () => {
    const allowedRoot = join(fx.base, "allowed-container");
    const outsideRepo = join(fx.base, "outside-repo");
    mkdirSync(allowedRoot, { recursive: true });
    mkdirSync(outsideRepo, { recursive: true });
    gitRaw(outsideRepo, ["init", "-b", "main"]);
    configureRepoIdentity(outsideRepo, fx.hooksDir);
    writeAt(outsideRepo, "tracked.txt", "outside tracked original\n");
    gitRaw(outsideRepo, ["add", "-A"]);
    gitRaw(outsideRepo, ["commit", "-q", "-m", "outside init"]);
    writeAt(outsideRepo, "tracked.txt", "outside tracked dirty\n");
    writeAt(outsideRepo, "outside-untracked.txt", "outside untracked canary\n");

    const link = join(allowedRoot, "escape-junction");
    symlinkSync(
      outsideRepo,
      link,
      process.platform === "win32" ? "junction" : "dir"
    );
    createdLinks.push(link);

    securityState.roots = [allowedRoot];

    gitState.calls = [];
    const getChecks = await Promise.all([
      getRoute(statusRouteGET, urlFor("/api/git/status", { path: link })),
      getRoute(branchRouteGET, urlFor("/api/git/branch", { path: link })),
      getRoute(historyRouteGET, urlFor("/api/git/history", { path: link })),
    ]);
    for (const r of getChecks) {
      expect(r.status).toBe(403);
      expect(r.body).toEqual({
        error: "Path is outside the allowed workspace",
      });
    }

    const postChecks = await Promise.all([
      postRoute(stageRoutePOST, "/api/git/stage", {
        path: link,
        files: ["tracked.txt"],
      }),
      postRoute(unstageRoutePOST, "/api/git/unstage", {
        path: link,
        files: ["tracked.txt"],
      }),
      postRoute(commitRoutePOST, "/api/git/commit", {
        path: link,
        message: "should never run",
      }),
      postRoute(discardRoutePOST, "/api/git/discard", {
        path: link,
        file: "outside-untracked.txt",
        confirm: true,
      }),
      postRoute(branchRoutePOST, "/api/git/branch", {
        path: link,
        branchName: "escape-branch",
      }),
    ]);
    for (const r of postChecks) {
      expect(r.status).toBe(403);
      expect(r.body.success).toBeUndefined();
      expect(r.body.error).toMatch(/outside the allowed workspace/);
    }

    // Direct outside-allowed-root path (no junction involved) likewise 403s
    // across the same handlers with zero git subprocess spawns.
    for (const p of [link, outsideRepo]) {
      const directStatus = await getRoute(
        statusRouteGET,
        urlFor("/api/git/status", { path: p })
      );
      const directCommit = await postRoute(commitRoutePOST, "/api/git/commit", {
        path: p,
        message: "nope",
      });
      const directDiscard = await postRoute(
        discardRoutePOST,
        "/api/git/discard",
        { path: p, file: "outside-untracked.txt", confirm: true }
      );
      for (const r of [directStatus, directCommit, directDiscard]) {
        expect(r.status).toBe(403);
        expect(r.body.success).toBeUndefined();
      }
    }
    // Sandbox realpath check refused before any git subprocess ran on the link.
    expect(gitState.calls).toEqual([]);

    expect(readFileSync(join(outsideRepo, "tracked.txt"), "utf8")).toBe(
      "outside tracked dirty\n"
    );
    expect(existsSync(join(outsideRepo, "outside-untracked.txt"))).toBe(true);
    expect(gitRaw(outsideRepo, ["branch", "--show-current"]).trim()).toBe(
      "main"
    );
    expect(
      gitRaw(outsideRepo, ["status", "--porcelain=v1", "--untracked-files=all"])
        .split("\n")
        .filter(Boolean)
        .sort()
    ).toEqual([" M tracked.txt", "?? outside-untracked.txt"].sort());
  }, 30_000);
});
