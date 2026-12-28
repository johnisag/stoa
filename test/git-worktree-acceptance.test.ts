import { execFileSync } from "child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "fs";
import { rm } from "fs/promises";
import { basename, dirname, join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { isWindows, tmpDir } from "@/lib/platform";

// Real-temp-git acceptance coverage for the focused Git status / diff / stage /
// history / discard seam across a project root (main worktree) and an attached
// linked worktree of the SAME repository. No child_process mocks: every git
// operation below hits real git in throwaway directories, proving per-worktree
// index/working-tree/HEAD independence end to end. Only the DB-derived allowed
// roots list is stubbed (same pattern as git-root-route.test.ts); the real
// sandbox resolution, admin checks and route handlers run unmodified.

const securityState = vi.hoisted(() => ({ roots: [] as string[] }));

vi.mock("@/lib/api-security", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/api-security")>();
  return {
    ...actual,
    getAllowedPathRoots: () => securityState.roots,
  };
});

import {
  commit,
  discardChanges,
  getFileDiff,
  getGitStatus,
  getWorktreeBaseChanges,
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

let fx: Fixture;

function gitRaw(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    windowsHide: isWindows,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 10 * 1024 * 1024,
  });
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

beforeEach(async () => {
  // realpath up front avoids macOS /var vs /private/var mismatches when comparing
  // git-reported worktree paths against fixture paths.
  const base = realpathSync(
    mkdtempSync(join(tmpDir(), "stoa-git-wt-acceptance-"))
  );
  const repo = join(base, "project");
  const worktree = join(base, "project-wt");
  const nonRepo = join(base, "plain-folder");
  const outsideDir = join(base, "outside-dir");
  mkdirSync(repo, { recursive: true });
  mkdirSync(nonRepo, { recursive: true });
  mkdirSync(outsideDir, { recursive: true });

  gitRaw(repo, ["init", "-b", "main"]);
  gitRaw(repo, ["config", "user.name", "Stoa Git Acceptance"]);
  gitRaw(repo, ["config", "user.email", "stoa-git-acceptance@localhost"]);
  gitRaw(repo, ["config", "commit.gpgsign", "false"]);
  gitRaw(repo, ["config", "core.autocrlf", "false"]);
  // Disable hooks inherited from a developer's global template/config on all OSes.
  gitRaw(repo, [
    "config",
    "core.hooksPath",
    join(base, "no-hooks").replace(/\\/g, "/"),
  ]);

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
  gitRaw(repo, ["add", "--", "staged-root.txt"]);
  writeAt(repo, "unstaged-root.txt", "unstaged root v2\n");
  writeAt(repo, "dual.txt", "dual root staged\n");
  gitRaw(repo, ["add", "--", "dual.txt"]);
  writeAt(repo, "dual.txt", "dual root worktree\n");
  writeAt(repo, "both-dirty.txt", "both root dirty\n");
  writeAt(repo, "root-only.txt", "root only untracked\n");
  writeAt(repo, "untracked-shared-name.txt", "root untracked payload\n");

  // Independent dirty state in the attached worktree.
  writeAt(worktree, "wt-staged.txt", "wt staged v2\n");
  gitRaw(worktree, ["add", "--", "wt-staged.txt"]);
  writeAt(worktree, "dual.txt", "dual wt staged\n");
  gitRaw(worktree, ["add", "--", "dual.txt"]);
  writeAt(worktree, "shared.txt", "shared wt edit\n");
  writeAt(worktree, "both-dirty.txt", "both wt dirty\n");
  writeAt(worktree, "wt-only.txt", "wt only untracked\n");
  writeAt(worktree, "untracked-shared-name.txt", "wt untracked payload\n");

  writeAt(nonRepo, "not-a-repo.txt", "plain\n");
  fx = { base, repo, worktree, nonRepo, outsideDir };
  securityState.roots = [repo, worktree, nonRepo];
}, 60_000);

afterEach(async () => {
  vi.restoreAllMocks();
  securityState.roots = [];
  if (fx?.base) {
    // Windows can briefly hold .git handles after child git exits; retry bounded.
    await rm(fx.base, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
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
  it("getGitStatus reports independent branches, staged, unstaged and untracked sets", () => {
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
  });

  it("GET /api/git/status scopes status and flags base worktree changes only for the linked worktree", async () => {
    const rootRes = await getJson(urlFor("/api/git/status", { path: fx.repo }));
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
    expect(getWorktreeBaseChanges(fx.repo)).toBeNull();

    // Linked worktree surfaces base checkout's uncommitted entry count.
    // Root has 2 staged + 3 unstaged + 2 untracked entries = 7.
    const expectedBase = getWorktreeBaseChanges(fx.worktree);
    expect(expectedBase).not.toBeNull();
    expect(wt.baseWorktree).toMatchObject({
      branch: "main",
      count: 7,
    });
    expect(normalizePath(wt.baseWorktree!.path)).toBe(
      normalizePath(expectedBase!.path)
    );
    expect(normalizePath(wt.baseWorktree!.path)).toBe(normalizePath(fx.repo));
    expect(expectedBase!.count).toBe(
      root.staged.length + root.unstaged.length + root.untracked.length
    );
  });

  it("GET /api/git/root resolves each checkout's own worktree root (not the base root)", async () => {
    mkdirSync(join(fx.worktree, "sub"), { recursive: true });
    mkdirSync(join(fx.repo, "sub"), { recursive: true });

    const wtSub = await rootRouteGET(
      new NextRequest(
        `http://localhost${urlFor("/api/git/root", {
          path: join(fx.worktree, "sub"),
        })}`,
        { headers: { "x-stoa-scope": "admin" } }
      )
    );
    expect(wtSub.status).toBe(200);
    const wtBody = (await wtSub.json()) as { repoRoot: string | null };
    expect(wtBody.repoRoot).not.toBeNull();
    expect(normalizePath(wtBody.repoRoot!)).toBe(normalizePath(fx.worktree));

    const rootSub = await rootRouteGET(
      new NextRequest(
        `http://localhost${urlFor("/api/git/root", {
          path: join(fx.repo, "sub"),
        })}`,
        { headers: { "x-stoa-scope": "admin" } }
      )
    );
    expect(rootSub.status).toBe(200);
    const rootBody = (await rootSub.json()) as { repoRoot: string | null };
    expect(rootBody.repoRoot).not.toBeNull();
    expect(normalizePath(rootBody.repoRoot!)).toBe(normalizePath(fx.repo));
  });

  it("status diff routes enforce admin scope and workspace sandbox roots", async () => {
    const diffUrl = urlFor("/api/git/status", {
      path: fx.worktree,
      file: "dual.txt",
      staged: "true",
    });

    // Per-file diff is admin-only; status without `file` is readable by observer.
    const observerDiff = await getJson(diffUrl);
    expect(observerDiff.status).toBe(403);
    const adminDiff = await getJson(diffUrl, "admin");
    expect(adminDiff.status).toBe(200);
    expect(typeof adminDiff.body.diff).toBe("string");

    // Paths outside registered/allowed roots are rejected before any git runs.
    const outside = join(fx.outsideDir);
    const deniedStatus = await getJson(
      urlFor("/api/git/status", { path: outside }),
      "admin"
    );
    expect(deniedStatus.status).toBe(403);
    expect(deniedStatus.body.error).toMatch(/outside the allowed workspace/);

    const deniedStage = await postJson(stageRoutePOST, "/api/git/stage", {
      path: fx.outsideDir,
      files: ["dual.txt"],
    });
    expect(deniedStage.status).toBe(403);
    expect(deniedStage.body.success).toBeUndefined();
  });

  it("getFileDiff separates staged vs unstaged hunks and never leaks across worktrees", async () => {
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
    expect(getFileDiff(fx.worktree, "dual.txt", false)).toBe("");

    const wtSharedDiff = getFileDiff(fx.worktree, "shared.txt", false);
    expect(wtSharedDiff).toContain("-shared base");
    expect(wtSharedDiff).toContain("+shared wt edit");
    expect(getFileDiff(fx.repo, "shared.txt", false)).toBe("");

    // Untracked files do not appear in git diff output.
    expect(getFileDiff(fx.repo, "root-only.txt", false)).toBe("");
    expect(getFileDiff(fx.worktree, "wt-only.txt", false)).toBe("");

    // Route diff mode matches service output for staged and unstaged.
    const routeStaged = await getJson(
      urlFor("/api/git/status", {
        path: fx.repo,
        file: "dual.txt",
        staged: "true",
      }),
      "admin"
    );
    expect(routeStaged.status).toBe(200);
    expect(routeStaged.body.diff).toBe(rootStagedDual);

    const routeUnstaged = await getJson(
      urlFor("/api/git/status", {
        path: fx.repo,
        file: "dual.txt",
        staged: "false",
      }),
      "admin"
    );
    expect(routeUnstaged.status).toBe(200);
    expect(routeUnstaged.body.diff).toBe(rootUnstagedDual);
  });
});

describe("staging & unstaging independence", () => {
  it("stageFile, unstageFile, stageAll and unstageAll only touch their checkout index", () => {
    const rootBefore = getGitStatus(fx.repo);

    stageFile(fx.worktree, "shared.txt");
    let wt = getGitStatus(fx.worktree);
    expect(paths(wt.staged)).toContain("shared.txt");
    expect(paths(wt.unstaged)).not.toContain("shared.txt");
    expect(getFileDiff(fx.worktree, "shared.txt", true)).toContain(
      "+shared wt edit"
    );
    expect(getFileDiff(fx.worktree, "shared.txt", false)).toBe("");
    expect(getGitStatus(fx.repo)).toEqual(rootBefore);

    unstageFile(fx.worktree, "dual.txt");
    wt = getGitStatus(fx.worktree);
    expect(paths(wt.staged)).not.toContain("dual.txt");
    expect(paths(wt.unstaged)).toContain("dual.txt");
    expect(getFileDiff(fx.worktree, "dual.txt", false)).toContain(
      "+dual wt staged"
    );
    // Same path in root keeps its own staged blob and diff.
    const rootAfterUnstageWt = getGitStatus(fx.repo);
    expect(paths(rootAfterUnstageWt.staged)).toContain("dual.txt");
    expect(getFileDiff(fx.repo, "dual.txt", true)).toContain(
      "+dual root staged"
    );

    stageAll(fx.worktree);
    wt = getGitStatus(fx.worktree);
    expect(wt.staged.length).toBeGreaterThan(0);
    expect(wt.unstaged).toEqual([]);
    expect(wt.untracked).toEqual([]);
    // Root's untracked and unstaged entries are untouched by worktree stageAll.
    expect(paths(getGitStatus(fx.repo).untracked)).toEqual(
      paths(rootBefore.untracked)
    );

    unstageAll(fx.worktree);
    wt = getGitStatus(fx.worktree);
    expect(wt.staged).toEqual([]);
    // Root's staged entries survive worktree unstageAll.
    expect(paths(getGitStatus(fx.repo).staged)).toEqual(
      paths(rootBefore.staged)
    );
  });

  it("POST /api/git/stage and /api/git/unstage scope file lists and all-modes to path", async () => {
    const stageOne = await postJson(stageRoutePOST, "/api/git/stage", {
      path: fx.worktree,
      files: ["shared.txt"],
    });
    expect(stageOne.status).toBe(200);
    expect(stageOne.body).toEqual({ success: true });
    expect(paths(getGitStatus(fx.worktree).staged)).toContain("shared.txt");
    expect(paths(getGitStatus(fx.repo).staged)).not.toContain("shared.txt");

    // Staging an untracked file in root adds it to root's index only: the
    // independent untracked file with the same relative path in worktree stays
    // untracked there.
    const stageNewInRoot = await postJson(stageRoutePOST, "/api/git/stage", {
      path: fx.repo,
      files: ["untracked-shared-name.txt"],
    });
    expect(stageNewInRoot.status).toBe(200);
    const rootStatus = getGitStatus(fx.repo);
    expect(
      rootStatus.staged.find((f) => f.path === "untracked-shared-name.txt")
    ).toMatchObject({ status: "added", staged: true });
    expect(paths(getGitStatus(fx.worktree).untracked)).toContain(
      "untracked-shared-name.txt"
    );

    const unstageOne = await postJson(unstageRoutePOST, "/api/git/unstage", {
      path: fx.repo,
      files: ["untracked-shared-name.txt"],
    });
    expect(unstageOne.status).toBe(200);
    expect(paths(getGitStatus(fx.repo).staged)).not.toContain(
      "untracked-shared-name.txt"
    );
    expect(paths(getGitStatus(fx.repo).untracked)).toContain(
      "untracked-shared-name.txt"
    );

    // Omitted/empty files array stages or unstages everything in that checkout only.
    const stageAllWt = await postJson(stageRoutePOST, "/api/git/stage", {
      path: fx.worktree,
      files: [],
    });
    expect(stageAllWt.status).toBe(200);
    expect(getGitStatus(fx.worktree).unstaged).toEqual([]);
    expect(getGitStatus(fx.repo).unstaged.length).toBeGreaterThan(0);

    const unstageAllRoot = await postJson(
      unstageRoutePOST,
      "/api/git/unstage",
      { path: fx.repo }
    );
    expect(unstageAllRoot.status).toBe(200);
    expect(getGitStatus(fx.repo).staged).toEqual([]);
    expect(getGitStatus(fx.worktree).staged.length).toBeGreaterThan(0);
  });
});

describe("history independence across root and attached worktree", () => {
  it("commit history, HEAD resolution and commit detail stay on each checkout's HEAD branch", () => {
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
  });

  it("history routes serve per-checkout commits, admin detail and scoped commit diffs", async () => {
    commit(fx.worktree, "worktree feature commit");
    stageFile(fx.repo, "staged-root.txt");
    commit(fx.repo, "root main commit");
    const wtHead = gitRaw(fx.worktree, ["rev-parse", "HEAD"]).trim();
    const rootHead = gitRaw(fx.repo, ["rev-parse", "HEAD"]).trim();

    const rootRes = await historyRouteGET(
      new NextRequest(
        `http://localhost${urlFor("/api/git/history", {
          path: fx.repo,
          limit: "10",
        })}`
      )
    );
    const wtRes = await historyRouteGET(
      new NextRequest(
        `http://localhost${urlFor("/api/git/history", {
          path: fx.worktree,
          limit: "10",
        })}`
      )
    );
    expect(rootRes.status).toBe(200);
    expect(wtRes.status).toBe(200);
    const rootCommits = ((await rootRes.json()) as { commits: any[] }).commits;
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

    const detailUrl = `http://localhost${urlFor(`/api/git/history/${wtHead}`, {
      path: fx.worktree,
    })}`;
    const deniedDetail = await historyDetailRouteGET(
      new NextRequest(detailUrl),
      { params: Promise.resolve({ hash: wtHead }) }
    );
    expect(deniedDetail.status).toBe(403);

    const okDetail = await historyDetailRouteGET(
      new NextRequest(detailUrl, {
        headers: { "x-stoa-scope": "admin" },
      }),
      { params: Promise.resolve({ hash: wtHead }) }
    );
    expect(okDetail.status).toBe(200);
    const detailBody = (await okDetail.json()) as { commit: any };
    expect(detailBody.commit.hash).toBe(wtHead);
    expect(detailBody.commit.subject).toBe("worktree feature commit");

    const diffUrl = `http://localhost${urlFor(
      `/api/git/history/${wtHead}/diff`,
      { path: fx.worktree, file: "dual.txt" }
    )}`;
    const diffRes = await historyDiffRouteGET(
      new NextRequest(diffUrl, {
        headers: { "x-stoa-scope": "admin" },
      }),
      { params: Promise.resolve({ hash: wtHead }) }
    );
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
  });

  it("history detail and file-diff routes return 400 for option-shaped hashes and 404 for unknown hashes", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const adminHeaders = { headers: { "x-stoa-scope": "admin" } };
    const optionHashes = ["-foo", "--all", "--output=leak", "-"];

    for (const hash of optionHashes) {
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
    }

    // Unknown 40-hex commit hash: honest 404 on BOTH detail and diff routes,
    // never a 200 with an empty fabricated diff.
    const unknownHash = "0123456789abcdef0123456789abcdef01234567";
    const unknownDetail = await historyDetailRouteGET(
      new NextRequest(
        `http://localhost${urlFor(`/api/git/history/${unknownHash}`, { path: fx.worktree })}`,
        adminHeaders
      ),
      { params: Promise.resolve({ hash: unknownHash }) }
    );
    expect(unknownDetail.status).toBe(404);

    const unknownDiff = await historyDiffRouteGET(
      new NextRequest(
        `http://localhost${urlFor(`/api/git/history/${unknownHash}/diff`, { path: fx.worktree, file: "dual.txt" })}`,
        adminHeaders
      ),
      { params: Promise.resolve({ hash: unknownHash }) }
    );
    expect(unknownDiff.status).toBe(404);
    expect(await unknownDiff.json()).toEqual({ error: "Commit not found" });

    // Non-git directory paths refuse 400 on both routes, not fabricated 200s.
    const nonGitDetail = await historyDetailRouteGET(
      new NextRequest(
        `http://localhost${urlFor("/api/git/history/HEAD", { path: fx.nonRepo })}`,
        adminHeaders
      ),
      { params: Promise.resolve({ hash: "HEAD" }) }
    );
    expect(nonGitDetail.status).toBe(400);
    const nonGitDiff = await historyDiffRouteGET(
      new NextRequest(
        `http://localhost${urlFor("/api/git/history/HEAD/diff", { path: fx.nonRepo, file: "dual.txt" })}`,
        adminHeaders
      ),
      { params: Promise.resolve({ hash: "HEAD" }) }
    );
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
  });

  it("history route returns structured 500 (never 200 empty commits) when git log fails on an unborn HEAD", async () => {
    const unbornRepo = join(fx.base, "unborn-repo");
    mkdirSync(unbornRepo, { recursive: true });
    gitRaw(unbornRepo, ["init", "-b", "main"]);
    gitRaw(unbornRepo, ["config", "user.name", "Stoa Git Acceptance"]);
    gitRaw(unbornRepo, [
      "config",
      "user.email",
      "stoa-git-acceptance@localhost",
    ]);
    gitRaw(unbornRepo, [
      "config",
      "core.hooksPath",
      join(fx.base, "no-hooks").replace(/\\/g, "/"),
    ]);
    securityState.roots = [...securityState.roots, unbornRepo];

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
  });
});

describe("structured argv failure honesty", () => {
  it("failing git argv in stage route returns structured 500 error, never fake success", async () => {
    const before = getGitStatus(fx.worktree);
    const res = await postJson(stageRoutePOST, "/api/git/stage", {
      path: fx.worktree,
      files: ["definitely-missing-file.txt"],
    });
    expect(res.status).toBe(500);
    expect(typeof res.body.error).toBe("string");
    expect((res.body.error as string).length).toBeGreaterThan(0);
    expect(res.body.success).toBeUndefined();
    expect(getGitStatus(fx.worktree)).toEqual(before);

    // Direct service also throws on failing git add argv rather than no-op success.
    expect(() => stageFile(fx.worktree, "another-missing-file.txt")).toThrow();
  });

  it("non-git directory throws wrapped status error and route returns 400 rather than clean status", async () => {
    expect(() => getGitStatus(fx.nonRepo)).toThrow(/Failed to get git status:/);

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
  });

  it("passes shell-metacharacter and option-shaped filenames as discrete argv tokens after --", () => {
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
    const wt = getGitStatus(fx.worktree);
    expect(paths(wt.staged)).toContain(dashName);

    // Verify git's real index staged the metachar filename verbatim (not split
    // into tokens by a shell). `-z` porcelain never C-quotes paths.
    const indexed = gitRaw(fx.worktree, ["ls-files", "-z"])
      .split("\0")
      .filter(Boolean);
    expect(indexed).toContain(evilName);
    expect(indexed).toContain(dashName);

    // Flag-shaped file was staged via `git add -- <file>` and diffs via `-- <file>`.
    const dashDiff = getFileDiff(fx.worktree, dashName, true);
    expect(dashDiff).toContain("+dash file content");
    const evilDiff = getFileDiff(fx.worktree, evilName, true);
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
  });
});

describe("confirmed discard path validation & checkout scoping", () => {
  it("discardChanges restores worktree tracked edits and deletes only worktree untracked files", () => {
    // Tracked file dirty in BOTH checkouts with different content.
    discardChanges(fx.worktree, "both-dirty.txt");
    expect(readAt(fx.worktree, "both-dirty.txt")).toBe("both base\n");
    expect(readAt(fx.repo, "both-dirty.txt")).toBe("both root dirty\n");
    expect(paths(getGitStatus(fx.worktree).unstaged)).not.toContain(
      "both-dirty.txt"
    );
    expect(paths(getGitStatus(fx.repo).unstaged)).toContain("both-dirty.txt");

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
  });

  it("POST /api/git/discard refuses anything but a literal confirm:true, leaving bytes intact", async () => {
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
  });

  it("POST /api/git/discard confirms valid discards and reports failures honestly", async () => {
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
  });

  it("rejects traversal, absolute outside paths and sibling-prefix escapes before any destructive op", async () => {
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
    expect(readFileSync(siblingSecret, "utf8")).toBe("sibling secret intact\n");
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
  });
});
