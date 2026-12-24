/**
 * dispatchOne session/worktree/spawn recipe — now delegated to spawnWorktreeWorker.
 * Uses a real in-memory SQLite DB (real createSession/setDispatchSession/queries and
 * real buildAgentArgs + wrapWithBanner) with mocked git/worktree/backend I/O so we
 * verify session naming, link-before-create timing, warm vs cold worktree setup,
 * and exact failure cleanup on both cold and warm paths.
 */
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const mocks = vi.hoisted(() => ({
  db: null as unknown,
  backendCreate: vi.fn(),
  createWorktree: vi.fn(),
  deleteWorktree: vi.fn(async () => undefined),
  setupWorktree: vi.fn(async () => undefined),
  claimWarm: vi.fn(
    async () => null as { worktreePath: string; branchName: string } | null
  ),
  scheduleReplenish: vi.fn(),
  getLessonsBlock: vi.fn(() => ""),
  branchExists: vi.fn(async () => false),
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return { ...actual, getDb: () => mocks.db };
});

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({ create: mocks.backendCreate }),
}));

vi.mock("@/lib/worktrees", () => ({
  createWorktree: mocks.createWorktree,
  deleteWorktree: mocks.deleteWorktree,
}));

vi.mock("@/lib/env-setup", () => ({
  setupWorktree: mocks.setupWorktree,
}));

vi.mock("@/lib/git", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/git")>();
  return { ...actual, branchExists: mocks.branchExists };
});

vi.mock("@/lib/dispatch/warm-pool", () => ({
  claimWarm: mocks.claimWarm,
  scheduleReplenish: mocks.scheduleReplenish,
}));

vi.mock("@/lib/dispatch/lessons", () => ({
  getLessonsBlock: mocks.getLessonsBlock,
}));

import { dispatchOne, buildIssuePrompt } from "@/lib/dispatch/dispatcher";
import { queries } from "@/lib/db";
import type { DispatchRepo, IssueDispatch } from "@/lib/dispatch/types";

function db(): InstanceType<typeof Database> {
  return mocks.db as InstanceType<typeof Database>;
}

interface SessionRow {
  id: string;
  name: string;
  tmux_name: string;
  working_directory: string;
  model: string | null;
  agent_type: string;
  project_id: string | null;
}

function allSessions(): SessionRow[] {
  return queries.getAllSessions(db()).all() as SessionRow[];
}

function seedPending(
  issueNumber = 42,
  issueTitle = "Fix flaky test",
  defaultModel: string | null = null
): { repo: DispatchRepo; candidate: IssueDispatch } {
  queries
    .createDispatchRepo(db())
    .run(
      "repo-1",
      "/repo",
      "acme/widgets",
      "claude",
      5,
      2,
      null,
      "main",
      "auto",
      1,
      0,
      0,
      0,
      0,
      null,
      null
    );
  if (defaultModel) {
    db()
      .prepare(
        `UPDATE dispatch_repos SET default_model = ? WHERE id = 'repo-1'`
      )
      .run(defaultModel);
  }
  queries
    .upsertDispatchCandidate(db())
    .run(`disp-${issueNumber}`, "repo-1", issueNumber, issueTitle, null, null);
  const repo = queries.getDispatchRepo(db()).get("repo-1") as DispatchRepo;
  const candidate = queries
    .getDispatchByRepoIssue(db())
    .get("repo-1", issueNumber) as IssueDispatch;
  return { repo, candidate };
}

beforeAll(() => {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  mocks.db = d;
});

beforeEach(() => {
  db().exec(
    "DELETE FROM issue_dispatches; DELETE FROM sessions; DELETE FROM dispatch_repos;"
  );
  vi.clearAllMocks();
  mocks.claimWarm.mockResolvedValue(null);
  mocks.createWorktree.mockResolvedValue({
    worktreePath: "/wt/cold",
    branchName: "feature/issue-42",
  });
  mocks.setupWorktree.mockResolvedValue(undefined);
  mocks.deleteWorktree.mockResolvedValue(undefined);
  mocks.backendCreate.mockResolvedValue(undefined);
  mocks.getLessonsBlock.mockReturnValue("");
  mocks.branchExists.mockResolvedValue(false);
});

afterAll(() => {
  db().close();
});

describe("dispatchOne via spawnWorktreeWorker", () => {
  it("cold path: sets up worktree, links session before backend.create, spawns with prompt + banner, replenishes", async () => {
    const { repo, candidate } = seedPending(42, "Fix flaky test", "haiku");
    let sawLinkedAtCreate = false;

    mocks.backendCreate.mockImplementation(
      async (opts: {
        name: string;
        cwd: string;
        command: string;
        args: string[];
      }) => {
        const row = db()
          .prepare(`SELECT id FROM sessions WHERE tmux_name = ?`)
          .get(opts.name) as { id: string } | undefined;
        const disp = queries
          .getDispatchByRepoIssue(db())
          .get("repo-1", 42) as IssueDispatch;
        sawLinkedAtCreate = Boolean(
          row && disp.session_id === row.id && opts.cwd === "/wt/cold"
        );
      }
    );

    await dispatchOne(repo, candidate);

    expect(mocks.createWorktree).toHaveBeenCalledTimes(1);
    expect(mocks.createWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: "/repo",
        featureName: "issue-42",
        baseBranch: "main",
      })
    );
    expect(mocks.setupWorktree).toHaveBeenCalledTimes(1);
    expect(mocks.backendCreate).toHaveBeenCalledTimes(1);
    expect(sawLinkedAtCreate).toBe(true);

    const sessions = allSessions();
    expect(sessions).toHaveLength(1);
    const sess = sessions[0];
    expect(sess.name).toBe("#42 Fix flaky test");
    expect(sess.tmux_name).toMatch(/^claude-/);
    expect(sess.working_directory).toBe("/wt/cold");
    expect(sess.agent_type).toBe("claude");
    // Repo-pinned model is clamped through resolveModelForAgent (haiku catalog id).
    expect(sess.model).toBeTruthy();

    const createArg = mocks.backendCreate.mock.calls[0][0] as {
      name: string;
      cwd: string;
      command: string;
      binary: string;
      args: string[];
    };
    expect(createArg.name).toBe(sess.tmux_name);
    expect(createArg.cwd).toBe("/wt/cold");
    // wrapWithBanner command (bash init script) + clean binary/args both passed.
    expect(createArg.command).toMatch(/^bash .+stoa-init-.+\.sh/);
    expect(createArg.binary).toBeTruthy();
    expect(createArg.args.join("\n")).toContain("gh issue view 42");
    expect(createArg.args.join("\n")).toContain("acme/widgets");

    const disp = queries
      .getDispatchByRepoIssue(db())
      .get("repo-1", 42) as IssueDispatch;
    expect(disp.status).toBe("dispatched");
    expect(disp.session_id).toBe(sess.id);
    expect(disp.worktree_path).toBe("/wt/cold");
    expect(disp.branch_name).toBe("feature/issue-42");
    expect(mocks.deleteWorktree).not.toHaveBeenCalled();
    expect(mocks.scheduleReplenish).toHaveBeenCalledTimes(1);
    expect(mocks.scheduleReplenish).toHaveBeenCalledWith(repo);
  });

  it("warm path: uses claimed warm worktree without createWorktree or setupWorktree", async () => {
    const { repo, candidate } = seedPending(7, "Warm issue");
    mocks.claimWarm.mockResolvedValue({
      worktreePath: "/wt/warm",
      branchName: "warm/branch-7",
    });

    await dispatchOne(repo, candidate);

    expect(mocks.createWorktree).not.toHaveBeenCalled();
    expect(mocks.setupWorktree).not.toHaveBeenCalled();
    expect(mocks.backendCreate).toHaveBeenCalledTimes(1);
    expect(mocks.backendCreate.mock.calls[0][0].cwd).toBe("/wt/warm");
    expect(mocks.backendCreate.mock.calls[0][0].args.join("\n")).toContain(
      buildIssuePrompt(repo, 7, "Warm issue", "/wt/warm", "warm/branch-7", "")
    );

    const disp = queries
      .getDispatchByRepoIssue(db())
      .get("repo-1", 7) as IssueDispatch;
    expect(disp.status).toBe("dispatched");
    expect(disp.worktree_path).toBe("/wt/warm");
    expect(disp.branch_name).toBe("warm/branch-7");
    expect(allSessions()[0].working_directory).toBe("/wt/warm");
    expect(mocks.scheduleReplenish).toHaveBeenCalledTimes(1);
  });

  it("backend create failure: reclaims session row, deletes worktree, marks failed, skips replenish", async () => {
    const { repo, candidate } = seedPending(42);
    mocks.backendCreate.mockRejectedValue(new Error("backend create boom"));
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await dispatchOne(repo, candidate);
    } finally {
      consoleSpy.mockRestore();
    }

    expect(allSessions()).toHaveLength(0);
    expect(mocks.deleteWorktree).toHaveBeenCalledTimes(1);
    expect(mocks.deleteWorktree).toHaveBeenCalledWith(
      "/wt/cold",
      "/repo",
      true
    );
    const disp = queries
      .getDispatchByRepoIssue(db())
      .get("repo-1", 42) as IssueDispatch;
    expect(disp.status).toBe("failed");
    expect(disp.session_id).toBeNull();
    expect(mocks.scheduleReplenish).not.toHaveBeenCalled();
  });

  it("worktree creation failure: marks failed without spawning or deleting an uncreated worktree", async () => {
    const { repo, candidate } = seedPending(42);
    mocks.createWorktree.mockRejectedValue(
      new Error("git worktree add failed")
    );
    const consoleSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      await dispatchOne(repo, candidate);
    } finally {
      consoleSpy.mockRestore();
    }

    expect(mocks.backendCreate).not.toHaveBeenCalled();
    expect(mocks.deleteWorktree).not.toHaveBeenCalled();
    expect(allSessions()).toHaveLength(0);
    const disp = queries
      .getDispatchByRepoIssue(db())
      .get("repo-1", 42) as IssueDispatch;
    expect(disp.status).toBe("failed");
    expect(mocks.scheduleReplenish).not.toHaveBeenCalled();
  });

  it("claim loss (already claimed): bails without worktree or spawn side effects", async () => {
    const { repo, candidate } = seedPending(42);
    queries.claimDispatch(db()).run(candidate.id);

    await dispatchOne(repo, candidate);

    expect(mocks.createWorktree).not.toHaveBeenCalled();
    expect(mocks.claimWarm).not.toHaveBeenCalled();
    expect(mocks.backendCreate).not.toHaveBeenCalled();
    expect(allSessions()).toHaveLength(0);
  });

  it("suffixes featureName when the default branch already exists (retry of dead/reaped worker)", async () => {
    const { repo, candidate } = seedPending(42, "Fix flaky test");
    mocks.branchExists.mockResolvedValue(true);

    await dispatchOne(repo, candidate);

    expect(mocks.branchExists).toHaveBeenCalledWith(
      "/repo",
      "feature/issue-42"
    );
    expect(mocks.createWorktree).toHaveBeenCalledTimes(1);
    expect(mocks.createWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        featureName: expect.stringMatching(/^issue-42-[0-9a-f]{8}$/),
      })
    );
    const disp = queries
      .getDispatchByRepoIssue(db())
      .get("repo-1", 42) as IssueDispatch;
    expect(disp.status).toBe("dispatched");
  });
});
