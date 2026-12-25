/**
 * Reconciler behavior against a real in-memory SQLite (real schema + queries),
 * with the side-effecting collaborators mocked: gh ingestion, the spawning
 * dispatcher, gh PR lookup, and the session backend. Asserts the core policy:
 * auto dispatches up to the slot count, review leaves candidates pending,
 * disabled repos are skipped, and ingestion is idempotent.
 */
import {
  describe,
  it,
  expect,
  beforeAll,
  beforeEach,
  afterEach,
  vi,
} from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";
import type { EligibleIssue } from "@/lib/dispatch/types";
import type { statusDetector } from "@/lib/status-detector";

type StatusDetail = Awaited<ReturnType<typeof statusDetector.getStatusDetail>>;
const RUNNING_DETAIL: StatusDetail = {
  status: "running",
  lastLine: "",
  rateLimit: null,
  prompt: null,
};

// Mutable holder so the db mock can return the in-memory db created in beforeAll.
const state = vi.hoisted(() => ({ db: null as unknown }));
// Reconfigurable backend.list() — drives the dead-worker sweep.
const backendList = vi.hoisted(() => vi.fn(async (): Promise<string[]> => []));
const backendKill = vi.hoisted(() => vi.fn(async (_name: string) => {}));
const getStatusDetail = vi.hoisted(() =>
  vi.fn(async (): Promise<StatusDetail> => ({
    status: "running",
    lastLine: "",
    rateLimit: null,
    prompt: null,
  }))
);

vi.mock("@/lib/dispatch/dispatcher", () => ({ dispatchOne: vi.fn() }));
vi.mock("@/lib/dispatch/issues", () => ({
  listOpenIssues: vi.fn(async () => []),
  getPRForBranchAnyState: vi.fn(async () => null),
}));
vi.mock("@/lib/dispatch/reviewer", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/dispatch/reviewer")>();
  return { ...actual, aggregatePanelVerdict: vi.fn() };
});
vi.mock("@/lib/status-detector", () => ({
  statusDetector: { getStatusDetail },
}));
vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({ list: backendList, kill: backendKill }),
}));
// M2c: control the rate-limit window the reconciler/sweeper reads (server-only reader).
vi.mock("@/lib/rate-limit-window-source", () => ({
  readRateLimitWindow: vi.fn(() => null),
}));
vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return { ...actual, getDb: () => state.db };
});

import { randomUUID } from "crypto";
import {
  reconcileTick,
  reviewGatePass,
  stopSettledFixers,
  sweepActiveWorkers,
} from "@/lib/dispatch/reconciler";
import { queries } from "@/lib/db";
import { dispatchOne } from "@/lib/dispatch/dispatcher";
import { aggregatePanelVerdict } from "@/lib/dispatch/reviewer";
import { readRateLimitWindow } from "@/lib/rate-limit-window-source";
import type { RateLimitWindow } from "@/lib/rate-limit-window";
import { listOpenIssues, getPRForBranchAnyState } from "@/lib/dispatch/issues";
import type { IssueDispatch } from "@/lib/dispatch/types";

function db() {
  return state.db as InstanceType<typeof Database>;
}

let repoSeq = 0;
function addRepo(over: Partial<Record<string, unknown>> = {}): string {
  const id = `repo-${repoSeq++}`;
  queries
    .createDispatchRepo(db())
    .run(
      id,
      (over.repo_path as string) ?? "/tmp/repo",
      (over.repo_slug as string) ?? "o/r",
      (over.agent_type as string) ?? "claude",
      (over.daily_quota as number) ?? 5,
      (over.max_concurrency as number) ?? 5,
      (over.label_filter as string | null) ?? null,
      (over.base_branch as string) ?? "main",
      (over.mode as string) ?? "auto",
      (over.enabled as number) ?? 1,
      (over.review_gate as number) ?? 0,
      (over.ci_autofix as number) ?? 0,
      (over.merge_train as number) ?? 0,
      (over.verify_gate as number) ?? 0,
      (over.verify_command as string | null) ?? null,
      null
    );
  return id;
}

let candSeq = 0;
function addPending(repoId: string, issueNumber: number) {
  queries
    .upsertDispatchCandidate(db())
    .run(
      `cand-${candSeq++}`,
      repoId,
      issueNumber,
      `Issue ${issueNumber}`,
      `https://x/${issueNumber}`,
      "2026-06-01T00:00:00Z"
    );
}

const issue = (n: number): EligibleIssue => ({
  number: n,
  title: `Issue ${n}`,
  url: `https://x/${n}`,
  createdAt: "2026-06-01T00:00:00Z",
  labels: [],
});

beforeAll(() => {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  state.db = d;
});

beforeEach(() => {
  db().exec(
    "DELETE FROM issue_dispatches; DELETE FROM dispatch_repos; DELETE FROM sessions;"
  );
  vi.clearAllMocks();
  vi.mocked(listOpenIssues).mockResolvedValue([]);
  vi.mocked(getPRForBranchAnyState).mockResolvedValue(null);
  backendList.mockResolvedValue([]);
  getStatusDetail.mockResolvedValue(RUNNING_DETAIL);
  vi.mocked(aggregatePanelVerdict).mockResolvedValue({
    byLens: {},
    complete: false,
    decision: null,
    headRefOid: null,
  });
  vi.mocked(readRateLimitWindow).mockReturnValue(null); // no window unless a test sets one
});

// Insert a live-worker dispatch: a session row (so getSession resolves) + a
// 'dispatched' issue row pointing at it, dispatched_at=now (counts toward today).
function addDispatchedWithSession(
  repoId: string,
  issueNumber: number,
  opts: { tmuxName: string; worktree?: string; branch?: string }
): string {
  const sessionId = randomUUID();
  queries
    .createSession(db())
    .run(
      sessionId,
      `#${issueNumber}`,
      opts.tmuxName,
      opts.worktree ?? "/tmp/wt",
      null,
      "sonnet",
      null,
      "sessions",
      "claude",
      1,
      null
    );
  const dispatchId = `disp-${candSeq++}`;
  db()
    .prepare(
      `INSERT INTO issue_dispatches (id, repo_id, issue_number, status, session_id, worktree_path, branch_name, dispatched_at)
       VALUES (?, ?, ?, 'dispatched', ?, ?, ?, datetime('now'))`
    )
    .run(
      dispatchId,
      repoId,
      issueNumber,
      sessionId,
      opts.worktree ?? "/tmp/wt",
      opts.branch ?? "feature/x"
    );
  return dispatchId;
}

// Backdate a worker's dispatched_at so the age reaper sees it as hung.
function setDispatchedAt(dispatchId: string, sqliteTime: string) {
  db()
    .prepare("UPDATE issue_dispatches SET dispatched_at = ? WHERE id = ?")
    .run(sqliteTime, dispatchId);
}

const getStatus = (id: string) =>
  (queries.getDispatch(db()).get(id) as IssueDispatch).status;

afterEach(() => {
  delete process.env.STOA_DISPATCH_WORKER_MAX_AGE_MS;
  delete process.env.STOA_DISPATCH_RATELIMIT_BACKOFF;
});

const saturated: RateLimitWindow = { pct: 0.95, resetAt: null, tone: "full" };

describe("reconcileTick", () => {
  it("auto mode dispatches up to the slot count (concurrency-bound)", async () => {
    const repo = addRepo({ mode: "auto", daily_quota: 5, max_concurrency: 2 });
    addPending(repo, 1);
    addPending(repo, 2);
    addPending(repo, 3);

    await reconcileTick();

    expect(vi.mocked(dispatchOne)).toHaveBeenCalledTimes(2); // capped at 2
  });

  it("review mode never dispatches — candidates stay pending", async () => {
    const repo = addRepo({
      mode: "review",
      daily_quota: 5,
      max_concurrency: 5,
    });
    addPending(repo, 1);
    addPending(repo, 2);

    await reconcileTick();

    expect(vi.mocked(dispatchOne)).not.toHaveBeenCalled();
    const n = (queries.countLiveInFlight(db()).get(repo) as { n: number }).n;
    expect(n).toBe(0);
    const pending = queries.listPendingForRepo(db()).all(repo);
    expect(pending).toHaveLength(2);
  });

  it("ingests eligible issues as pending candidates, idempotently", async () => {
    const repo = addRepo({ mode: "review", label_filter: "ready" });
    vi.mocked(listOpenIssues).mockResolvedValue([issue(1), issue(2)]);

    await reconcileTick();
    expect(queries.listPendingForRepo(db()).all(repo)).toHaveLength(2);
    expect(vi.mocked(listOpenIssues)).toHaveBeenCalledWith(
      expect.objectContaining({ id: repo }),
      { label: "ready" }
    );

    await reconcileTick(); // same issues again
    expect(queries.listPendingForRepo(db()).all(repo)).toHaveLength(2); // not 4
  });

  it("skips disabled repos entirely (no ingest, no dispatch)", async () => {
    const repo = addRepo({ enabled: 0, mode: "auto" });
    vi.mocked(listOpenIssues).mockResolvedValue([issue(1)]);

    await reconcileTick();

    expect(vi.mocked(listOpenIssues)).not.toHaveBeenCalled();
    expect(vi.mocked(dispatchOne)).not.toHaveBeenCalled();
    expect(queries.listPendingForRepo(db()).all(repo)).toHaveLength(0);
  });

  it("THE FENCE: auto mode never dispatches a maintainer-proposed row (waits for approve)", async () => {
    const repo = addRepo({ mode: "auto", daily_quota: 5, max_concurrency: 5 });
    // A normal pending candidate AND a maintainer-proposed one.
    addPending(repo, 1);
    queries
      .insertMaintainerTask(db())
      .run(
        "maint-1",
        repo,
        "Maintainer proposal",
        "[maintainer] stale dep",
        "2026-06-01T00:00:00Z"
      );

    await reconcileTick();

    // Exactly one dispatch — the normal candidate; the maintainer row is fenced.
    expect(vi.mocked(dispatchOne)).toHaveBeenCalledTimes(1);
    const dispatched = vi.mocked(dispatchOne).mock.calls[0][1] as IssueDispatch;
    expect(dispatched.maintainer_proposed).toBe(0);
    expect(dispatched.id).not.toBe("maint-1");
    // It stays visible for one-tap approval (still pending in the plain list).
    expect(getStatus("maint-1")).toBe("pending");
  });

  it("honors the daily cap read from the DB (already-dispatched today)", async () => {
    const repo = addRepo({ mode: "auto", daily_quota: 2, max_concurrency: 5 });
    // Two workers already dispatched today → quota exhausted.
    addDispatchedWithSession(repo, 1, { tmuxName: "claude-a" });
    addDispatchedWithSession(repo, 2, { tmuxName: "claude-b" });
    addPending(repo, 3);
    backendList.mockResolvedValue(["claude-a", "claude-b"]); // both still live

    await reconcileTick();

    expect(vi.mocked(dispatchOne)).not.toHaveBeenCalled(); // 2/2 used today
  });
});

describe("sweepActiveWorkers", () => {
  it("links a PR and frees the slot (dispatched → pr_open)", async () => {
    const repo = addRepo();
    const d = addDispatchedWithSession(repo, 1, {
      tmuxName: "claude-x",
      branch: "feature/x",
      worktree: "/tmp/wt",
    });
    backendList.mockResolvedValue(["claude-x"]);
    vi.mocked(getPRForBranchAnyState).mockResolvedValue({
      number: 7,
      url: "https://pr/7",
      state: "OPEN",
    });

    await sweepActiveWorkers({ guardEmptyList: false });

    const row = queries.getDispatch(db()).get(d) as IssueDispatch;
    expect(row.status).toBe("pr_open");
    expect(row.pr_number).toBe(7);
    expect(row.pr_url).toBe("https://pr/7");
    // pr_open no longer counts against the concurrency cap.
    expect((queries.countLiveInFlight(db()).get(repo) as { n: number }).n).toBe(
      0
    );
  });

  it("records a merged PR as 'merged' (not mislabeled failed)", async () => {
    const repo = addRepo();
    const d = addDispatchedWithSession(repo, 1, {
      tmuxName: "claude-gone",
      branch: "feature/x",
    });
    backendList.mockResolvedValue([]); // agent exited after the merge
    vi.mocked(getPRForBranchAnyState).mockResolvedValue({
      number: 9,
      url: "https://pr/9",
      state: "MERGED",
    });

    await sweepActiveWorkers({ guardEmptyList: false });

    expect(getStatus(d)).toBe("merged");
  });

  it("marks a dead worker (no PR, session gone) failed", async () => {
    const repo = addRepo();
    const d = addDispatchedWithSession(repo, 1, { tmuxName: "claude-gone" });
    backendList.mockResolvedValue(["claude-other"]); // session not live

    await sweepActiveWorkers({ guardEmptyList: false });

    expect(getStatus(d)).toBe("failed");
  });

  it("keeps a fresh claim with no worktree_path dispatched during spawn setup, but fails an old one", async () => {
    const repo = addRepo();
    const fresh = `disp-${candSeq++}`;
    db()
      .prepare(
        `INSERT INTO issue_dispatches (id, repo_id, issue_number, status, dispatched_at)
         VALUES (?, ?, 10, 'dispatched', datetime('now'))`
      )
      .run(fresh, repo);
    const stale = `disp-${candSeq++}`;
    db()
      .prepare(
        `INSERT INTO issue_dispatches (id, repo_id, issue_number, status, dispatched_at)
         VALUES (?, ?, 11, 'dispatched', datetime('now'))`
      )
      .run(stale, repo);
    setDispatchedAt(stale, "2020-01-01 00:00:00");
    backendList.mockResolvedValue([]);

    await sweepActiveWorkers({ guardEmptyList: false });

    expect(getStatus(fresh)).toBe("dispatched");
    expect(getStatus(stale)).toBe("failed");
  });

  it("leaves a live worker dispatched", async () => {
    const repo = addRepo();
    const d = addDispatchedWithSession(repo, 1, { tmuxName: "claude-live" });
    backendList.mockResolvedValue(["claude-live"]);

    await sweepActiveWorkers({ guardEmptyList: false });

    expect(getStatus(d)).toBe("dispatched");
  });

  it("startup guard does NOT mass-fail on an empty list (Tier-2 rehydration race)", async () => {
    const repo = addRepo();
    const d = addDispatchedWithSession(repo, 1, { tmuxName: "claude-x" });
    backendList.mockResolvedValue([]); // ambiguous: daemon may be mid-hydration

    await sweepActiveWorkers({ guardEmptyList: true });

    expect(getStatus(d)).toBe("dispatched"); // not failed at startup
  });

  it("steady-state sweep DOES fail a dead worker on an empty list (no deadlock)", async () => {
    const repo = addRepo();
    const d = addDispatchedWithSession(repo, 1, { tmuxName: "claude-x" });
    backendList.mockResolvedValue([]); // genuinely no live sessions, 60s in

    await sweepActiveWorkers({ guardEmptyList: false });

    expect(getStatus(d)).toBe("failed"); // slot freed — won't pin forever
  });

  it("watchdog reaps a HUNG live worker (old dispatched_at) when the age reaper is armed", async () => {
    process.env.STOA_DISPATCH_WORKER_MAX_AGE_MS = "3600000"; // 1h ceiling
    const repo = addRepo();
    const d = addDispatchedWithSession(repo, 1, { tmuxName: "claude-hung" });
    setDispatchedAt(d, "2020-01-01 00:00:00"); // dispatched years ago
    backendList.mockResolvedValue(["claude-hung"]); // STILL live, but wedged

    await sweepActiveWorkers({ guardEmptyList: false });

    expect(getStatus(d)).toBe("failed"); // slot reclaimed despite being live
    expect((queries.countLiveInFlight(db()).get(repo) as { n: number }).n).toBe(
      0
    );
  });

  it("M2c: does NOT reap an old worker while the rate-limit window is saturated (throttled, not hung)", async () => {
    process.env.STOA_DISPATCH_WORKER_MAX_AGE_MS = "3600000"; // reaper armed
    process.env.STOA_DISPATCH_RATELIMIT_BACKOFF = "0.9"; // backoff armed
    vi.mocked(readRateLimitWindow).mockReturnValue(saturated); // 95% — at the wall
    const repo = addRepo();
    const d = addDispatchedWithSession(repo, 1, {
      tmuxName: "claude-throttled",
    });
    setDispatchedAt(d, "2020-01-01 00:00:00"); // old enough to be "hung" by age
    backendList.mockResolvedValue(["claude-throttled"]); // still live, just waiting

    await sweepActiveWorkers({ guardEmptyList: false });

    // Spared: a worker parked on the limit must not be reaped + orphaned.
    expect(getStatus(d)).toBe("dispatched");
  });

  it("M2c: still reaps when armed but the window is NOT saturated (backoff is the only gate)", async () => {
    process.env.STOA_DISPATCH_WORKER_MAX_AGE_MS = "3600000";
    process.env.STOA_DISPATCH_RATELIMIT_BACKOFF = "0.9";
    vi.mocked(readRateLimitWindow).mockReturnValue({
      pct: 0.5,
      resetAt: null,
      tone: "ok",
    }); // plenty of headroom → genuinely hung
    const repo = addRepo();
    const d = addDispatchedWithSession(repo, 1, { tmuxName: "claude-hung" });
    setDispatchedAt(d, "2020-01-01 00:00:00");
    backendList.mockResolvedValue(["claude-hung"]);

    await sweepActiveWorkers({ guardEmptyList: false });

    expect(getStatus(d)).toBe("failed");
  });

  it("leaves an old live worker dispatched when the reaper is DISARMED (default)", async () => {
    // No STOA_DISPATCH_WORKER_MAX_AGE_MS → today's behavior, never reap by age.
    const repo = addRepo();
    const d = addDispatchedWithSession(repo, 1, { tmuxName: "claude-old" });
    setDispatchedAt(d, "2020-01-01 00:00:00");
    backendList.mockResolvedValue(["claude-old"]);

    await sweepActiveWorkers({ guardEmptyList: false });

    expect(getStatus(d)).toBe("dispatched"); // untouched
  });

  it("leaves a RECENT live worker dispatched even when the reaper is armed", async () => {
    process.env.STOA_DISPATCH_WORKER_MAX_AGE_MS = "3600000"; // 1h ceiling
    const repo = addRepo();
    // dispatched_at defaults to datetime('now') — well within the 1h ceiling.
    const d = addDispatchedWithSession(repo, 1, { tmuxName: "claude-fresh" });
    backendList.mockResolvedValue(["claude-fresh"]);

    await sweepActiveWorkers({ guardEmptyList: false });

    expect(getStatus(d)).toBe("dispatched"); // too young to reap
  });

  it("does NOT reap a hung worker under the startup guard (empty live list)", async () => {
    process.env.STOA_DISPATCH_WORKER_MAX_AGE_MS = "3600000"; // 1h ceiling
    const repo = addRepo();
    const d = addDispatchedWithSession(repo, 1, { tmuxName: "claude-x" });
    setDispatchedAt(d, "2020-01-01 00:00:00"); // old, but…
    backendList.mockResolvedValue([]); // …ambiguous startup: daemon mid-hydration

    await sweepActiveWorkers({ guardEmptyList: true });

    // The age reaper respects the startup guard — a worker that may just not have
    // rehydrated yet is NOT reaped on age alone (no false-fail during the race).
    expect(getStatus(d)).toBe("dispatched");
  });
});

describe("reconcileTick — M2c proactive rate-limit backoff", () => {
  it("holds NEW claude dispatches when the window is saturated and backoff is armed", async () => {
    process.env.STOA_DISPATCH_RATELIMIT_BACKOFF = "0.9";
    vi.mocked(readRateLimitWindow).mockReturnValue(saturated); // 95% of the binding window
    const repo = addRepo({ mode: "auto", agent_type: "claude" });
    addPending(repo, 1);
    addPending(repo, 2);

    await reconcileTick();

    // Candidates stay pending (FIFO) for a later, less-saturated tick.
    expect(vi.mocked(dispatchOne)).not.toHaveBeenCalled();
  });

  it("does NOT back off a non-claude repo — the window is Claude-account-specific", async () => {
    process.env.STOA_DISPATCH_RATELIMIT_BACKOFF = "0.9";
    vi.mocked(readRateLimitWindow).mockReturnValue(saturated);
    const repo = addRepo({ mode: "auto", agent_type: "codex" });
    addPending(repo, 1);

    await reconcileTick();

    expect(vi.mocked(dispatchOne)).toHaveBeenCalledTimes(1); // codex isn't gated
  });

  it("does not back off below the threshold", async () => {
    process.env.STOA_DISPATCH_RATELIMIT_BACKOFF = "0.9";
    vi.mocked(readRateLimitWindow).mockReturnValue({
      pct: 0.5,
      resetAt: null,
      tone: "ok",
    });
    const repo = addRepo({ mode: "auto", agent_type: "claude" });
    addPending(repo, 1);

    await reconcileTick();

    expect(vi.mocked(dispatchOne)).toHaveBeenCalledTimes(1);
  });

  it("is OFF by default — no env means no backoff AND no window read", async () => {
    // Even a saturated window is ignored when the feature isn't armed; and the reader
    // is never consulted, so the default path adds zero I/O.
    vi.mocked(readRateLimitWindow).mockReturnValue(saturated);
    const repo = addRepo({ mode: "auto", agent_type: "claude" });
    addPending(repo, 1);

    await reconcileTick();

    expect(vi.mocked(dispatchOne)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(readRateLimitWindow)).not.toHaveBeenCalled();
  });
});

describe("reviewGatePass — verdict pinned to reviewed commit", () => {
  function addApprovedPrOpen(repoId: string): string {
    const id = `disp-${candSeq++}`;
    db()
      .prepare(
        `INSERT INTO issue_dispatches
           (id, repo_id, issue_number, status, worktree_path, branch_name, pr_number, reviewer_session_id, review_decision, review_sha, fix_rounds, dispatched_at)
         VALUES (?, ?, 42, 'pr_open', '/tmp/wt', 'feature/x', 7, 'rev-session-1', 'APPROVED', 'A', 0, datetime('now'))`
      )
      .run(id, repoId);
    return id;
  }

  const getReviewRow = (id: string) =>
    queries.getDispatch(db()).get(id) as IssueDispatch;

  it("resetReviewAfterRebase clears review columns and raises fix_rounds by 1", () => {
    const repo = addRepo({ review_gate: 1 });
    const id = addApprovedPrOpen(repo);

    queries.resetReviewAfterRebase(db()).run(id);

    const row = getReviewRow(id);
    expect(row.reviewer_session_id).toBeNull();
    expect(row.review_decision).toBeNull();
    expect(row.review_sha).toBeNull();
    expect(row.fix_rounds).toBe(1);
  });

  it("resets a cached approval when headRefOid moved to 'B' from review_sha 'A'", async () => {
    const repo = addRepo({ review_gate: 1 });
    const id = addApprovedPrOpen(repo);
    vi.mocked(aggregatePanelVerdict).mockResolvedValue({
      byLens: {
        correctness: "APPROVE",
        conventions: "APPROVE",
        simplicity: "APPROVE",
      },
      complete: true,
      decision: "APPROVED",
      headRefOid: "B",
    });

    await reviewGatePass();

    const row = getReviewRow(id);
    expect(row.review_decision).toBeNull();
    expect(row.review_sha).toBeNull();
    expect(row.fix_rounds).toBe(1);
  });

  it("leaves the cached approval unchanged when headRefOid matches review_sha 'A'", async () => {
    const repo = addRepo({ review_gate: 1 });
    const id = addApprovedPrOpen(repo);
    vi.mocked(aggregatePanelVerdict).mockResolvedValue({
      byLens: {
        correctness: "APPROVE",
        conventions: "APPROVE",
        simplicity: "APPROVE",
      },
      complete: true,
      decision: "APPROVED",
      headRefOid: "A",
    });

    await reviewGatePass();

    const row = getReviewRow(id);
    expect(row.review_decision).toBe("APPROVED");
    expect(row.review_sha).toBe("A");
    expect(row.reviewer_session_id).toBe("rev-session-1");
    expect(row.fix_rounds).toBe(0);
  });
});

describe("stopSettledFixers", () => {
  function addFixerSession(tmuxName: string): string {
    const id = randomUUID();
    queries
      .createSession(db())
      .run(
        id,
        tmuxName,
        tmuxName,
        "/tmp/wt",
        null,
        "sonnet",
        null,
        "sessions",
        "claude",
        1,
        null
      );
    return id;
  }

  function addPrOpenWithFixers(
    repoId: string,
    cols: {
      fixer?: string | null;
      ciFixer?: string | null;
      rebaseFixer?: string | null;
    }
  ): string {
    const id = `disp-${candSeq++}`;
    db()
      .prepare(
        `INSERT INTO issue_dispatches
           (id, repo_id, issue_number, status, fixer_session_id, ci_fixer_session_id, rebase_fixer_session_id, pr_number)
         VALUES (?, ?, 1, 'pr_open', ?, ?, ?, 1)`
      )
      .run(
        id,
        repoId,
        cols.fixer ?? null,
        cols.ciFixer ?? null,
        cols.rebaseFixer ?? null
      );
    return id;
  }

  const settledDetail = (status: "waiting" | "idle" = "waiting") => ({
    status,
    lastLine: "",
    rateLimit: null,
    prompt: null,
  });

  it("kills a settled fixer ({status:'waiting', prompt:null, rateLimit:null}) on the second call, once", async () => {
    const repo = addRepo();
    const sid = addFixerSession("fixer-waiting");
    addPrOpenWithFixers(repo, { fixer: sid });
    getStatusDetail.mockResolvedValue(settledDetail("waiting"));

    await stopSettledFixers();
    expect(backendKill).not.toHaveBeenCalled();

    await stopSettledFixers();
    expect(backendKill).toHaveBeenCalledTimes(1);
    expect(backendKill).toHaveBeenCalledWith("fixer-waiting");
    // The session row stays so existing liveness logic simply sees it dead.
    expect(queries.getSession(db()).get(sid)).toBeTruthy();

    await stopSettledFixers();
    expect(backendKill).toHaveBeenCalledTimes(1);
  });

  it("also stops an 'idle' fixer on the second tick", async () => {
    const repo = addRepo();
    const sid = addFixerSession("fixer-idle");
    addPrOpenWithFixers(repo, { fixer: sid });
    getStatusDetail.mockResolvedValue(settledDetail("idle"));

    await stopSettledFixers();
    expect(backendKill).not.toHaveBeenCalled();

    await stopSettledFixers();
    expect(backendKill).toHaveBeenCalledWith("fixer-idle");
  });

  it("never kills when status is 'running'", async () => {
    const repo = addRepo();
    const sid = addFixerSession("fixer-running");
    addPrOpenWithFixers(repo, { fixer: sid });
    getStatusDetail.mockResolvedValue({
      ...settledDetail(),
      status: "running",
    });

    for (let i = 0; i < 3; i++) await stopSettledFixers();
    expect(backendKill).not.toHaveBeenCalled();
  });

  it.each(["waiting", "idle"] as const)(
    "never kills when prompt is set and status is %s",
    async (status) => {
      const repo = addRepo();
      const sid = addFixerSession("fixer-prompt");
      addPrOpenWithFixers(repo, { fixer: sid });
      getStatusDetail.mockResolvedValue({
        ...settledDetail(status),
        prompt: { kind: "continue", line: "Press Enter to continue" },
      });

      for (let i = 0; i < 3; i++) await stopSettledFixers();
      expect(backendKill).not.toHaveBeenCalled();
    }
  );

  it("never kills when rateLimit is set", async () => {
    const repo = addRepo();
    const sid = addFixerSession("fixer-ratelimit");
    addPrOpenWithFixers(repo, { fixer: sid });
    getStatusDetail.mockResolvedValue({
      ...settledDetail("idle"),
      rateLimit: { reason: "usage limit", resetAt: null },
    });

    for (let i = 0; i < 3; i++) await stopSettledFixers();
    expect(backendKill).not.toHaveBeenCalled();
  });

  it("resets the two-tick confirmation when a reading is not settled", async () => {
    const repo = addRepo();
    const sid = addFixerSession("fixer-flaky");
    addPrOpenWithFixers(repo, { fixer: sid });

    getStatusDetail.mockResolvedValueOnce(settledDetail());
    await stopSettledFixers(); // 1st settled tick
    getStatusDetail.mockResolvedValueOnce(RUNNING_DETAIL);
    await stopSettledFixers(); // breaks the streak
    getStatusDetail.mockResolvedValueOnce(settledDetail());
    await stopSettledFixers(); // settled again, but not consecutive
    expect(backendKill).not.toHaveBeenCalled();

    getStatusDetail.mockResolvedValueOnce(settledDetail());
    await stopSettledFixers(); // 2nd consecutive settled tick
    expect(backendKill).toHaveBeenCalledTimes(1);
    expect(backendKill).toHaveBeenCalledWith("fixer-flaky");
  });

  it("covers ci/rebase fixers on pr_open rows and fixer/ci fixers on active ceremonies", async () => {
    const repo = addRepo();
    const ciFixer = addFixerSession("ci-fixer-1");
    const rebaseFixer = addFixerSession("rebase-fixer-1");
    const cerFixer = addFixerSession("cer-fixer-1");
    const cerCiFixer = addFixerSession("cer-ci-fixer-1");
    addPrOpenWithFixers(repo, { ciFixer, rebaseFixer });
    const owner = addFixerSession("cer-owner");
    db()
      .prepare(
        `INSERT INTO session_ceremonies (id, session_id, step, fixer_session_id, ci_fixer_session_id)
         VALUES ('cer-1', ?, 'fixing', ?, ?)`
      )
      .run(owner, cerFixer, cerCiFixer);
    getStatusDetail.mockResolvedValue(settledDetail());

    await stopSettledFixers();
    expect(backendKill).not.toHaveBeenCalled();

    await stopSettledFixers();
    expect(backendKill).toHaveBeenCalledTimes(4);
    for (const name of [
      "ci-fixer-1",
      "rebase-fixer-1",
      "cer-fixer-1",
      "cer-ci-fixer-1",
    ]) {
      expect(backendKill).toHaveBeenCalledWith(name);
    }
  });
});
