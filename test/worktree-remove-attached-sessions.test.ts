/**
 * Worktree removal of unused and attached-session worktrees via DELETE
 * /api/worktrees (real git, real filesystem, temp HOME, in-memory DB).
 *
 * Pins:
 * - Unused owned worktrees remove cleanly (no session deletion side effects).
 * - In-use worktrees still refuse without `deleteSessions: true` (API fence).
 * - With `deleteSessions: true`, ALL worktree safety prechecks run BEFORE any
 *   session is deleted or has its terminal stopped (dirty / unmerged refusals
 *   leave sessions, terminals, and worktree bytes untouched).
 * - Clean in-use owned worktrees stop + permanently delete ALL referencing
 *   sessions (including subdirectory cwd / worktree_id-only references), keep
 *   unrelated sessions, and leave source checkout + non-deleted branches intact.
 * - Failures in a later step report honestly what was already deleted and that
 *   the worktree was NOT removed.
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
import { execFile } from "child_process";
import { promisify } from "util";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import type { NextRequest } from "next/server";
import { createSchema } from "@/lib/db/schema";
import { isSessionDeletionFenced } from "@/lib/session-deletion";

const holder = vi.hoisted(() => ({
  db: null as unknown as InstanceType<typeof Database>,
  kill: vi.fn(async (_key: string): Promise<void> => undefined),
  clearQueue: vi.fn((_id: string): void => undefined),
  failWorktreeRemove: false,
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

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({
    kill: (key: string) => holder.kill(key),
  }),
}));

vi.mock("@/lib/prompt-queue", () => ({
  clearQueue: (id: string) => holder.clearQueue(id),
}));

vi.mock("@/lib/git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git")>();
  return {
    ...actual,
    runGit: async (
      cwd: string,
      args: string[],
      timeout: number
    ): Promise<{ stdout: string; stderr: string }> => {
      if (
        holder.failWorktreeRemove &&
        args[0] === "worktree" &&
        args[1] === "remove"
      ) {
        throw new Error("simulated git worktree remove failure");
      }
      return actual.runGit(cwd, args, timeout);
    },
  };
});

let wtLib: typeof import("@/lib/worktrees");
let worktreesApi: typeof import("@/app/api/worktrees/route");
let backendKeyForSession: (s: {
  id: string;
  tmux_name?: string | null;
  agent_type?: string | null;
}) => string;

const execFileAsync = promisify(execFile);
const originalEnv = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM,
  GIT_CONFIG_GLOBAL: process.env.GIT_CONFIG_GLOBAL,
  GIT_TERMINAL_PROMPT: process.env.GIT_TERMINAL_PROMPT,
  GIT_OPTIONAL_LOCKS: process.env.GIT_OPTIONAL_LOCKS,
};

let rootBase = "";
let fakeHome = "";
let emptyHooksDir = "";
let emptyGlobalConfig = "";
let templateRepoDir = "";
let mainSha = "";
let seq = 0;

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 30000,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return String(stdout).trim();
}

function restoreEnv(): void {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

beforeAll(async () => {
  rootBase = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "stoa-wt-attached-"))
  );
  fakeHome = path.join(rootBase, "home");
  emptyHooksDir = path.join(rootBase, "empty-hooks");
  emptyGlobalConfig = path.join(rootBase, "gitconfig-empty");
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(emptyHooksDir, { recursive: true });
  fs.writeFileSync(emptyGlobalConfig, "");

  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.GIT_CONFIG_NOSYSTEM = "1";
  process.env.GIT_CONFIG_GLOBAL = emptyGlobalConfig;
  process.env.GIT_TERMINAL_PROMPT = "0";
  process.env.GIT_OPTIONAL_LOCKS = "0";

  templateRepoDir = path.join(rootBase, "templates", "repo");
  fs.mkdirSync(path.join(templateRepoDir, "src"), { recursive: true });
  await git(templateRepoDir, ["init", "-q", "-b", "main"]);
  await git(templateRepoDir, ["config", "user.name", "Stoa Worktree Test"]);
  await git(templateRepoDir, [
    "config",
    "user.email",
    "wt-test@example.invalid",
  ]);
  await git(templateRepoDir, ["config", "commit.gpgsign", "false"]);
  await git(templateRepoDir, ["config", "core.autocrlf", "false"]);
  await git(templateRepoDir, ["config", "core.hooksPath", emptyHooksDir]);
  await git(templateRepoDir, ["config", "branch.autoSetupMerge", "false"]);
  fs.writeFileSync(path.join(templateRepoDir, "README.md"), "base readme\n");
  fs.writeFileSync(
    path.join(templateRepoDir, ".gitignore"),
    ".env\nnode_modules/\n"
  );
  fs.writeFileSync(
    path.join(templateRepoDir, "src", "keep.ts"),
    "export const keep = true;\n"
  );
  await git(templateRepoDir, ["add", "."]);
  await git(templateRepoDir, ["commit", "-q", "-m", "initial"]);
  mainSha = await git(templateRepoDir, ["rev-parse", "main"]);
  const originRefs = path.join(
    templateRepoDir,
    ".git",
    "refs",
    "remotes",
    "origin"
  );
  fs.mkdirSync(originRefs, { recursive: true });
  fs.writeFileSync(path.join(originRefs, "main"), `${mainSha}\n`);
  fs.writeFileSync(
    path.join(originRefs, "HEAD"),
    "ref: refs/remotes/origin/main\n"
  );

  wtLib = await import("@/lib/worktrees");
  worktreesApi = await import("@/app/api/worktrees/route");
  ({ backendKeyForSession } = await import("@/lib/providers/registry"));

  const expectedRoot = path.resolve(fakeHome, ".stoa", "worktrees");
  if (path.resolve(wtLib.getWorktreesDir()) !== expectedRoot) {
    throw new Error(
      `Refusing to test outside temp HOME: ${wtLib.getWorktreesDir()}`
    );
  }
}, 60_000);

afterAll(async () => {
  try {
    holder.db?.close();
  } catch {
    // already closed
  }
  restoreEnv();
  if (rootBase) {
    await fs.promises.rm(rootBase, {
      recursive: true,
      force: true,
      maxRetries: 10,
      retryDelay: 100,
    });
  }
}, 60_000);

beforeEach(() => {
  if (holder.db) {
    try {
      holder.db.close();
    } catch {
      // ignore
    }
  }
  holder.db = new Database(":memory:");
  holder.db.pragma("foreign_keys = ON");
  createSchema(holder.db);
  holder.kill.mockReset();
  holder.kill.mockImplementation(async (_key: string) => undefined);
  holder.clearQueue.mockReset();
  holder.clearQueue.mockImplementation((_id: string) => undefined);
  holder.failWorktreeRemove = false;
});

afterEach(() => {
  holder.failWorktreeRemove = false;
});

function makeDbSession(opts: {
  id: string;
  name?: string;
  workingDirectory: string;
  currentDirectory?: string | null;
  worktreeId?: string | null;
  worktreePath?: string | null;
}): { id: string; name: string; tmux_name: string } {
  const name = opts.name ?? `Session ${opts.id}`;
  const tmuxName = `claude-${opts.id}`;
  holder.db
    .prepare(
      `INSERT INTO sessions
        (id, name, tmux_name, working_directory, current_directory, agent_type,
         model, auto_approve, approval_mode, project_id, worktree_id,
         worktree_path, branch_name)
       VALUES (?, ?, ?, ?, ?, 'claude', 'sonnet', 0, 'prompt', NULL, ?, ?, NULL)`
    )
    .run(
      opts.id,
      name,
      tmuxName,
      opts.workingDirectory,
      opts.currentDirectory ?? null,
      opts.worktreeId ?? null,
      opts.worktreePath ?? null
    );
  return { id: opts.id, name, tmux_name: tmuxName };
}

function sessionRowExists(id: string): boolean {
  return Boolean(
    holder.db.prepare("SELECT 1 FROM sessions WHERE id = ?").get(id)
  );
}

async function makeCleanWorktree(feature: string): Promise<{
  repoPath: string;
  worktreePath: string;
  branchName: string;
  worktreeId: string;
}> {
  const id = ++seq;
  const repoPath = path.join(rootBase, "cases", `case-${id}-repo`);
  fs.cpSync(templateRepoDir, repoPath, { recursive: true });
  const info = await wtLib.createWorktree({
    projectPath: repoPath,
    featureName: feature,
    baseBranch: "main",
    db: holder.db,
  });
  expect(info.worktreeId).toBeTruthy();
  return {
    repoPath,
    worktreePath: info.worktreePath,
    branchName: info.branchName,
    worktreeId: info.worktreeId!,
  };
}

function deleteHttp(body: unknown): Promise<Response> {
  return worktreesApi.DELETE(
    new Request("http://stoa.local/api/worktrees", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }) as unknown as NextRequest
  );
}

describe("worktree removal with attached sessions", () => {
  it("GET lists every referencing session on an attached worktree", async () => {
    const wt = await makeCleanWorktree("get-multi-ref");
    makeDbSession({
      id: "s-get-1",
      name: "Primary agent",
      workingDirectory: wt.worktreePath,
      worktreeId: wt.worktreeId,
      worktreePath: wt.worktreePath,
    });
    makeDbSession({
      id: "s-get-2",
      name: "Subdir shell",
      workingDirectory: wt.repoPath,
      currentDirectory: path.join(wt.worktreePath, "src"),
    });

    const res = await worktreesApi.GET();
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      worktrees: Array<{
        path: string;
        attached: boolean;
        sessionId: string | null;
        sessions?: Array<{ id: string; name: string }>;
      }>;
    };
    const row = body.worktrees.find((r) => r.path === wt.worktreePath);
    expect(row).toBeDefined();
    expect(row?.attached).toBe(true);
    expect(row?.sessionId).toBe("s-get-1");
    expect(row?.sessions?.map((s) => s.id).sort()).toEqual([
      "s-get-1",
      "s-get-2",
    ]);
  });

  it("removes an unused clean owned worktree without killing or deleting unrelated sessions", async () => {
    const wt = await makeCleanWorktree("unused-keep");
    const unrelated = makeDbSession({
      id: "s-unrelated",
      workingDirectory: wt.repoPath,
    });

    const res = await deleteHttp({
      path: wt.worktreePath,
      confirm: true,
      confirmation: wt.worktreePath,
      deleteBranch: true,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      branchDeleted: boolean;
      deletedSessionIds: string[];
    };
    expect(body).toMatchObject({
      success: true,
      branchDeleted: true,
      deletedSessionIds: [],
    });

    expect(fs.existsSync(wt.worktreePath)).toBe(false);
    expect(holder.kill).not.toHaveBeenCalled();
    expect(holder.clearQueue).not.toHaveBeenCalled();
    expect(sessionRowExists(unrelated.id)).toBe(true);
    expect(fs.existsSync(wt.repoPath)).toBe(true);
    expect(await git(wt.repoPath, ["branch", "--list", wt.branchName])).toBe(
      ""
    );
    expect(await git(wt.repoPath, ["branch", "--list", "main"])).toContain(
      "main"
    );
  });

  it("still refuses an in-use worktree with 409 when deleteSessions is not set (or non-boolean)", async () => {
    const wt = await makeCleanWorktree("in-use-no-flag");
    const s = makeDbSession({
      id: "s-in-use-refuse",
      workingDirectory: wt.worktreePath,
      worktreeId: wt.worktreeId,
      worktreePath: wt.worktreePath,
    });

    const res = await deleteHttp({
      path: wt.worktreePath,
      confirm: true,
      confirmation: wt.worktreePath,
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain(
      "in use by a session"
    );

    const badType = await deleteHttp({
      path: wt.worktreePath,
      confirm: true,
      confirmation: wt.worktreePath,
      deleteSessions: "yes",
    });
    expect(badType.status).toBe(400);

    expect(sessionRowExists(s.id)).toBe(true);
    expect(holder.kill).not.toHaveBeenCalled();
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
  });

  it("prechecks run BEFORE session deletion: dirty worktree refuses with session and terminal intact", async () => {
    const wt = await makeCleanWorktree("dirty-in-use");
    const s = makeDbSession({
      id: "s-dirty-attached",
      workingDirectory: wt.worktreePath,
      worktreeId: wt.worktreeId,
      worktreePath: wt.worktreePath,
    });
    fs.writeFileSync(
      path.join(wt.worktreePath, "README.md"),
      "uncommitted precious edit\n"
    );

    const res = await deleteHttp({
      path: wt.worktreePath,
      confirm: true,
      confirmation: wt.worktreePath,
      deleteSessions: true,
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe(
      "Worktree has modified, untracked, or ignored files"
    );

    expect(sessionRowExists(s.id)).toBe(true);
    expect(isSessionDeletionFenced(holder.db, s.id)).toBe(false);
    expect(holder.kill).not.toHaveBeenCalled();
    expect(holder.clearQueue).not.toHaveBeenCalled();
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
    expect(
      fs.readFileSync(path.join(wt.worktreePath, "README.md"), "utf8")
    ).toBe("uncommitted precious edit\n");
  });

  it("prechecks run BEFORE session deletion: unmerged commits refuse with session and terminal intact", async () => {
    const wt = await makeCleanWorktree("ahead-in-use");
    const s = makeDbSession({
      id: "s-ahead-attached",
      workingDirectory: wt.worktreePath,
      worktreeId: wt.worktreeId,
      worktreePath: wt.worktreePath,
    });
    fs.writeFileSync(
      path.join(wt.worktreePath, "ahead-only.txt"),
      "committed ahead work\n"
    );
    await git(wt.worktreePath, ["add", "--", "ahead-only.txt"]);
    await git(wt.worktreePath, ["commit", "-q", "-m", "ahead commit"]);

    const res = await deleteHttp({
      path: wt.worktreePath,
      confirm: true,
      confirmation: wt.worktreePath,
      deleteSessions: true,
      deleteBranch: true,
    });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toMatch(
      /ahead\/unmerged commits/
    );

    expect(sessionRowExists(s.id)).toBe(true);
    expect(isSessionDeletionFenced(holder.db, s.id)).toBe(false);
    expect(holder.kill).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(wt.worktreePath, "ahead-only.txt"))).toBe(
      true
    );
  });

  it("clean in-use worktree stops and permanently deletes ALL referencing sessions, then removes worktree and branch", async () => {
    const wt = await makeCleanWorktree("multi-attached-clean");
    const s1 = makeDbSession({
      id: "s-multi-1",
      name: "Owner agent",
      workingDirectory: wt.worktreePath,
      worktreeId: wt.worktreeId,
      worktreePath: wt.worktreePath,
    });
    const s2 = makeDbSession({
      id: "s-multi-2",
      name: "Subdir terminal",
      workingDirectory: wt.repoPath,
      currentDirectory: path.join(wt.worktreePath, "src"),
    });
    const other = makeDbSession({
      id: "s-other-repo",
      name: "Source checkout session",
      workingDirectory: wt.repoPath,
    });
    // On POSIX a backslash is a legal filename character, not a path separator.
    // This sibling must never be mistaken for a child of the worktree and have
    // its session deleted during the attached-worktree removal flow.
    const posixBackslashSibling =
      process.platform === "win32" ? null : `${wt.worktreePath}\\scratch`;
    const posixSibling = posixBackslashSibling
      ? (fs.mkdirSync(posixBackslashSibling, { recursive: true }),
        makeDbSession({
          id: "s-posix-backslash-sibling",
          name: "Unrelated POSIX sibling",
          workingDirectory: posixBackslashSibling,
        }))
      : null;

    const res = await deleteHttp({
      path: wt.worktreePath,
      confirm: true,
      confirmation: wt.worktreePath,
      deleteSessions: true,
      deleteBranch: true,
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      success: boolean;
      branchDeleted: boolean;
      deletedSessionIds: string[];
    };
    expect(body.success).toBe(true);
    expect(body.branchDeleted).toBe(true);
    expect([...body.deletedSessionIds].sort()).toEqual([
      "s-multi-1",
      "s-multi-2",
    ]);
    if (posixSibling) expect(sessionRowExists(posixSibling.id)).toBe(true);

    // Referencing sessions permanently deleted, tombstones retained, terminals killed.
    expect(sessionRowExists(s1.id)).toBe(false);
    expect(sessionRowExists(s2.id)).toBe(false);
    expect(isSessionDeletionFenced(holder.db, s1.id)).toBe(true);
    expect(isSessionDeletionFenced(holder.db, s2.id)).toBe(true);
    const killedKeys = holder.kill.mock.calls.map((c) => c[0]).sort();
    expect(killedKeys).toEqual(
      [s1, s2].map((s) => backendKeyForSession(s)).sort()
    );
    expect(holder.clearQueue).toHaveBeenCalledTimes(2);

    // Unrelated session, source checkout, main branch untouched.
    expect(sessionRowExists(other.id)).toBe(true);
    expect(holder.kill).not.toHaveBeenCalledWith(backendKeyForSession(other));
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
    expect(
      wtLib.getWorktreeRecordByPath(wt.worktreePath, holder.db)
    ).toBeNull();
    expect(await git(wt.repoPath, ["branch", "--list", wt.branchName])).toBe(
      ""
    );
    expect(await git(wt.repoPath, ["status", "--porcelain"])).toBe("");
    expect(fs.readFileSync(path.join(wt.repoPath, "README.md"), "utf8")).toBe(
      "base readme\n"
    );
  });

  it("deleteBranch: false keeps the branch while deleting attached sessions and worktree", async () => {
    const wt = await makeCleanWorktree("keep-branch-attached");
    const s = makeDbSession({
      id: "s-keep-branch",
      workingDirectory: wt.worktreePath,
      worktreeId: wt.worktreeId,
      worktreePath: wt.worktreePath,
    });

    const res = await deleteHttp({
      path: wt.worktreePath,
      confirm: true,
      confirmation: wt.worktreePath,
      deleteSessions: true,
      deleteBranch: false,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      branchDeleted: false,
      deletedSessionIds: [s.id],
    });
    expect(sessionRowExists(s.id)).toBe(false);
    expect(fs.existsSync(wt.worktreePath)).toBe(false);
    expect(
      await git(wt.repoPath, ["branch", "--list", wt.branchName])
    ).toContain(wt.branchName);
  });

  it("reports honestly when a later session terminal fails to stop: worktree NOT removed, partial deletion stated", async () => {
    const wt = await makeCleanWorktree("kill-failure");
    const s1 = makeDbSession({
      id: "s-kill-ok",
      name: "First session",
      workingDirectory: wt.worktreePath,
      worktreeId: wt.worktreeId,
      worktreePath: wt.worktreePath,
    });
    const s2 = makeDbSession({
      id: "s-kill-fail",
      name: "Second session",
      workingDirectory: wt.worktreePath,
    });
    const s2Key = backendKeyForSession(s2);
    holder.kill.mockImplementation(async (key: string) => {
      if (key === s2Key) throw new Error("simulated terminal kill failure");
    });

    const res = await deleteHttp({
      path: wt.worktreePath,
      confirm: true,
      confirmation: wt.worktreePath,
      deleteSessions: true,
    });
    expect(res.status).toBe(503);
    const { error } = (await res.json()) as { error: string };
    expect(error).toContain("1 of 2 referencing session(s)");
    expect(error).toContain("were permanently deleted");
    expect(error).toContain("the worktree was NOT removed");
    expect(error).toContain(s2.id);

    expect(sessionRowExists(s1.id)).toBe(false);
    expect(sessionRowExists(s2.id)).toBe(true);
    // Failed session is tombstoned/fenced so a retry is safe.
    expect(isSessionDeletionFenced(holder.db, s2.id)).toBe(true);
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
  });

  it("reports honestly when git worktree remove fails AFTER sessions were deleted", async () => {
    const wt = await makeCleanWorktree("remove-failure-after-sessions");
    const s = makeDbSession({
      id: "s-remove-race",
      name: "Already removed session",
      workingDirectory: wt.worktreePath,
      worktreeId: wt.worktreeId,
      worktreePath: wt.worktreePath,
    });
    holder.failWorktreeRemove = true;

    const res = await deleteHttp({
      path: wt.worktreePath,
      confirm: true,
      confirmation: wt.worktreePath,
      deleteSessions: true,
    });
    expect(res.status).toBe(409);
    const { error } = (await res.json()) as { error: string };
    expect(error).toContain(
      "1 referencing session(s) were already permanently deleted"
    );
    expect(error).toContain("worktree removal failed");
    expect(error).toContain("simulated git worktree remove failure");

    expect(sessionRowExists(s.id)).toBe(false);
    expect(fs.existsSync(wt.worktreePath)).toBe(true);
    expect(fs.existsSync(path.join(wt.repoPath, "README.md"))).toBe(true);
  });
});
