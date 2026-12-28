import { execFileSync } from "child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "fs";
import { rm } from "fs/promises";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";
import { isWindows, tmpDir } from "@/lib/platform";

// Route-level honesty tests for /api/git/history*:
// - option-shaped revisions fail 400 BEFORE any git subprocess runs (spy-verified);
// - injected non-zero git exits on rev-parse, log, or show surface as structured
//   500 { error } responses (never 200 empty commits, never 200 empty diff, and
//   never 404 for a commit that actually resolved).

const state = vi.hoisted(() => ({
  calls: [] as Array<{ args: string[] }>,
  failSubcommand: null as string | null,
  roots: [] as string[],
}));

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
      state.calls.push({ args: [...args] });
      if (state.failSubcommand && args[0] === state.failSubcommand) {
        throw Object.assign(new Error(`injected git ${args[0]} failure`), {
          code: 128,
          status: 128,
          stdout: "FAKE_STDOUT",
          stderr: "fatal: injected git failure",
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
    getAllowedPathRoots: () => state.roots,
  };
});

import { getCommitFileDiff, getCommitHistory } from "@/lib/git-history";
import { GET as historyRouteGET } from "@/app/api/git/history/route";
import { GET as historyDetailRouteGET } from "@/app/api/git/history/[hash]/route";
import { GET as historyDiffRouteGET } from "@/app/api/git/history/[hash]/diff/route";

let base = "";
let repo = "";
let headSha = "";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    windowsHide: isWindows,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpDir(), "stoa-git-history-honesty-")));
  repo = join(base, "repo");
  mkdirSync(join(repo, "hooks"), { recursive: true });
  git(repo, ["init", "-b", "main"]);
  git(repo, ["config", "user.name", "Stoa History Honesty"]);
  git(repo, ["config", "user.email", "history-honesty@example.invalid"]);
  git(repo, ["config", "commit.gpgsign", "false"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  git(repo, [
    "config",
    "core.hooksPath",
    join(repo, "hooks").replace(/\\/g, "/"),
  ]);
  writeFileSync(join(repo, "a.txt"), "one\ntwo\n", "utf8");
  git(repo, ["add", "--", "a.txt"]);
  git(repo, ["commit", "-q", "-m", "initial commit"]);
  headSha = git(repo, ["rev-parse", "HEAD"]).trim();

  state.calls = [];
  state.failSubcommand = null;
  state.roots = [repo];
});

afterEach(async () => {
  vi.restoreAllMocks();
  state.failSubcommand = null;
  state.roots = [];
  if (base) {
    await rm(base, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
});

function adminReq(url: string): NextRequest {
  return new NextRequest(`http://localhost${url}`, {
    headers: { "x-stoa-scope": "admin" },
  });
}

function detailUrl(hash: string): string {
  return `/api/git/history/${encodeURIComponent(hash)}?path=${encodeURIComponent(repo)}`;
}

function diffUrl(hash: string): string {
  return `/api/git/history/${encodeURIComponent(hash)}/diff?path=${encodeURIComponent(repo)}&file=${encodeURIComponent("a.txt")}`;
}

describe("history route honesty at git boundaries", () => {
  it("rejects option-shaped hashes with 400 on both routes before ANY git subprocess executes", async () => {
    for (const hash of ["-foo", "--all", "--output=evil", "-m", "-n1"]) {
      state.calls = [];
      const detail = await historyDetailRouteGET(adminReq(detailUrl(hash)), {
        params: Promise.resolve({ hash }),
      });
      expect(detail.status).toBe(400);
      const detailBody = (await detail.json()) as {
        error?: unknown;
        commit?: unknown;
      };
      expect(typeof detailBody.error).toBe("string");
      expect(detailBody.commit).toBeUndefined();

      const diff = await historyDiffRouteGET(adminReq(diffUrl(hash)), {
        params: Promise.resolve({ hash }),
      });
      expect(diff.status).toBe(400);
      const diffBody = (await diff.json()) as {
        error?: unknown;
        diff?: unknown;
      };
      expect(typeof diffBody.error).toBe("string");
      expect(diffBody.diff).toBeUndefined();

      // Zero git commands of any kind (not even rev-parse) ran for these.
      expect(state.calls).toEqual([]);
    }
  });

  it("returns 404 on BOTH detail and diff routes for an unknown 40-hex commit hash without running git show", async () => {
    const unknownHash = "fedcba9876543210fedcba9876543210fedcba98";
    state.calls = [];

    const detail = await historyDetailRouteGET(
      adminReq(detailUrl(unknownHash)),
      { params: Promise.resolve({ hash: unknownHash }) }
    );
    expect(detail.status).toBe(404);
    expect(await detail.json()).toEqual({ error: "Commit not found" });

    const diff = await historyDiffRouteGET(adminReq(diffUrl(unknownHash)), {
      params: Promise.resolve({ hash: unknownHash }),
    });
    expect(diff.status).toBe(404);
    expect(await diff.json()).toEqual({ error: "Commit not found" });

    // Only rev-parse probes ran — never git show / git log on a missing commit.
    expect(state.calls.length).toBeGreaterThan(0);
    for (const call of state.calls) {
      expect(call.args[0]).toBe("rev-parse");
    }
  });

  it("returns structured 500 on the list route when git log exits non-zero, never 200 { commits: [] }", async () => {
    state.failSubcommand = "log";
    vi.spyOn(console, "error").mockImplementation(() => {});

    const res = await historyRouteGET(
      adminReq(`/api/git/history?path=${encodeURIComponent(repo)}`)
    );
    expect(res.status).toBe(500);
    const body = (await res.json()) as {
      error?: unknown;
      commits?: unknown;
      success?: unknown;
    };
    expect(typeof body.error).toBe("string");
    expect(body.error).not.toBe("");
    expect(body.commits).toBeUndefined();
    expect(body.success).toBeUndefined();

    expect(() => getCommitHistory(repo)).toThrow(/injected git log failure/);
  });

  it("returns structured 500 on BOTH detail and diff routes when commit resolves but git show fails", async () => {
    state.failSubcommand = "show";
    vi.spyOn(console, "error").mockImplementation(() => {});

    const detail = await historyDetailRouteGET(adminReq(detailUrl(headSha)), {
      params: Promise.resolve({ hash: headSha }),
    });
    expect(detail.status).toBe(500);
    const detailBody = (await detail.json()) as {
      error?: unknown;
      commit?: unknown;
    };
    expect(typeof detailBody.error).toBe("string");
    expect(detailBody.commit).toBeUndefined();

    const diff = await historyDiffRouteGET(adminReq(diffUrl(headSha)), {
      params: Promise.resolve({ hash: headSha }),
    });
    expect(diff.status).toBe(500);
    const diffBody = (await diff.json()) as { error?: unknown; diff?: unknown };
    expect(typeof diffBody.error).toBe("string");
    expect(diffBody.diff).toBeUndefined();

    // Direct helper also propagates the git failure rather than returning "".
    state.failSubcommand = "show";
    expect(() => getCommitFileDiff(repo, headSha, "a.txt")).toThrow(
      /injected git show failure/
    );
  });

  it("getCommitFileDiff rejects invalid file paths before invoking git", () => {
    state.calls = [];
    expect(() => getCommitFileDiff(repo, headSha, "")).toThrow();
    expect(() => getCommitFileDiff(repo, headSha, "a\0.txt")).toThrow();
    expect(() => getCommitFileDiff(repo, "-foo", "a.txt")).toThrow();
    expect(state.calls).toEqual([]);
  });
});
