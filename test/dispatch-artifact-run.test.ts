/**
 * Focused regression tests for the shared worktree-artifact run state machine
 * (lib/dispatch/artifact-run.ts) and its planner/maintainer adapters.
 *
 * Locks:
 * - kind partition ('plan' vs 'survey') across records, guards, ids, cleanup and
 *   the survey orphan sweep — even under an identical run id;
 * - shared poller liveness via backend tmux_name + DB session row, list() errors
 *   treated as running, and the once-after-death artifact re-read for BOTH kinds;
 * - exact public status shapes / unknown-run errors for each adapter;
 * - distinct spawn-failure policies (planner terminal record + throw-free poll vs
 *   survey remove-record + worktree reclaim + throw) and cleanup ordering.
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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const state = vi.hoisted(() => ({
  db: null as unknown,
  list: vi.fn(async (): Promise<string[]> => []),
  kill: vi.fn(async (_tmuxName: string): Promise<void> => {}),
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return { ...actual, getDb: () => state.db };
});
vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({ list: state.list, kill: state.kill }),
}));
vi.mock("@/lib/worktrees", () => ({
  createWorktree: vi.fn(),
  deleteWorktree: vi.fn(async () => {}),
  getMainRepoPath: vi.fn(async () => "/main/repo"),
  isStoaWorktree: vi.fn(() => true),
}));
vi.mock("@/lib/dispatch/reviewer", () => ({
  spawnWorktreeWorker: vi.fn(),
}));

import { queries } from "@/lib/db";
import * as worktrees from "@/lib/worktrees";
import { spawnWorktreeWorker } from "@/lib/dispatch/reviewer";
import {
  cleanupArtifactRun,
  getArtifactRun,
  listArtifactRuns,
  putArtifactRun,
  trackedArtifactIds,
  type ArtifactRunRecord,
} from "@/lib/dispatch/artifact-run";
import {
  cleanupPlanRun,
  getPlanRun,
  readPlanRun,
  spawnPlanner,
} from "@/lib/dispatch/planner";
import {
  cleanupSurveyRun,
  hasSurveyRun,
  readSurveyRun,
  spawnSurvey,
  sweepOrphanedSurveys,
  trackedSurveyIds,
} from "@/lib/dispatch/maintainer";
import type { DispatchRepo } from "@/lib/dispatch/types";

function db(): InstanceType<typeof Database> {
  return state.db as InstanceType<typeof Database>;
}

const repo = (id = "r1"): DispatchRepo =>
  ({
    id,
    repo_path: "/main/repo",
    repo_slug: "o/r",
    agent_type: "claude",
    base_branch: "main",
    project_id: null,
  }) as unknown as DispatchRepo;

function addSession(id: string, name: string, tmuxName: string): void {
  queries
    .createSession(db())
    .run(
      id,
      name,
      tmuxName,
      "/cwd",
      null,
      "sonnet",
      null,
      "sessions",
      "claude",
      1,
      null
    );
}

const planText = (title = "Task A") =>
  `STOA_PLAN_BEGIN\n${JSON.stringify({ tasks: [{ title, body: "do a", claims: ["lib/x"] }] })}\nSTOA_PLAN_END`;
const surveyText = (title = "Survey A") =>
  `STOA_SURVEY_BEGIN\n${JSON.stringify({ tasks: [{ title, body: "do b", rationale: "sig", rank: 1 }] })}\nSTOA_SURVEY_END`;

const planTasks = [{ title: "Task A", body: "do a", claims: ["lib/x"] }];
const surveyTasks = [
  { title: "Survey A", body: "do b", rationale: "sig", rank: 1 },
];

let tempRoot = "";
let wtCounter = 0;
let sessionCounter = 0;
const wtPathFor = (label: string) => {
  const p = join(tempRoot, label);
  mkdirSync(p, { recursive: true });
  return p;
};

beforeAll(() => {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  state.db = d;
});

beforeEach(() => {
  tempRoot = mkdtempSync(join(tmpdir(), "stoa-artifact-run-"));
  wtCounter = 0;
  sessionCounter = 0;
  db().exec("DELETE FROM sessions;");
  vi.clearAllMocks();
  state.list.mockResolvedValue([]);
  state.kill.mockResolvedValue(undefined);
  vi.mocked(worktrees.deleteWorktree).mockResolvedValue(undefined);
  vi.mocked(worktrees.getMainRepoPath).mockResolvedValue("/main/repo");
  vi.mocked(worktrees.isStoaWorktree).mockReturnValue(true);
  vi.mocked(worktrees.createWorktree).mockImplementation(async () => {
    const n = ++wtCounter;
    return {
      worktreePath: wtPathFor(`wt-${n}`),
      branchName: `feature/wt-${n}`,
      baseBranch: "main",
      projectPath: "/main/repo",
      projectName: "repo",
    };
  });
  vi.mocked(spawnWorktreeWorker).mockImplementation(
    async (_t, _n, _p, onSpawn) => {
      const sid = `sess-${++sessionCounter}`;
      onSpawn(sid);
      return sid;
    }
  );
});

afterEach(async () => {
  for (const kind of ["plan", "survey"] as const) {
    for (const id of trackedArtifactIds(kind)) {
      await cleanupArtifactRun(kind, id);
    }
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

afterAll(() => {
  db().close();
});

function seedRecord(
  kind: "plan" | "survey",
  id: string,
  over: Partial<ArtifactRunRecord> = {}
): ArtifactRunRecord {
  const rec: ArtifactRunRecord = {
    repoId: "r1",
    sessionName: `display-${id}`,
    sessionId: null,
    worktreePath: wtPathFor(`${kind}-${id}`),
    projectPath: "/main/repo",
    artifactName: kind === "plan" ? "PLAN.md" : "SURVEY-abcd1234.md",
    ...over,
  };
  putArtifactRun(kind, id, rec);
  return rec;
}

describe("kind partition — records, guards and unknown-run errors", () => {
  it("a plan run never makes hasSurveyRun true or appears in trackedSurveyIds", async () => {
    const planId = await spawnPlanner(repo("r1"), "spec", 8);
    expect(getPlanRun(planId)).toBeDefined();
    expect(hasSurveyRun("r1")).toBe(false);
    expect(trackedSurveyIds()).toEqual([]);
    expect(trackedArtifactIds("survey")).toEqual([]);

    const surveyId = await spawnSurvey(repo("r1"), "goal", []);
    expect(hasSurveyRun("r1")).toBe(true);
    expect(trackedSurveyIds()).toEqual([surveyId]);
    expect(getPlanRun(surveyId)).toBeUndefined();
  });

  it("preserves each kind's exact unknown-run failure shape", async () => {
    expect(await readPlanRun("missing")).toEqual({
      status: "failed",
      error: "unknown plan run",
    });
    expect(await readSurveyRun("missing")).toEqual({
      status: "failed",
      repoId: "",
    });

    seedRecord("plan", "plan-only");
    seedRecord("survey", "survey-only");
    expect(await readSurveyRun("plan-only")).toEqual({
      status: "failed",
      repoId: "",
    });
    expect(await readPlanRun("survey-only")).toEqual({
      status: "failed",
      error: "unknown plan run",
    });
  });
});

describe("kind partition — cleanup and sweep", () => {
  it("plan and survey with the SAME id never clean each other up", async () => {
    const planWt = wtPathFor("shared-plan");
    const surveyWt = wtPathFor("shared-survey");
    addSession("sess-plan", "stoa-plan-11112222", "tmux-plan");
    addSession("sess-survey", "stoa-survey-11112222", "tmux-survey");
    seedRecord("plan", "same-id", {
      sessionId: "sess-plan",
      worktreePath: planWt,
    });
    seedRecord("survey", "same-id", {
      sessionId: "sess-survey",
      worktreePath: surveyWt,
    });

    await cleanupSurveyRun("same-id");
    expect(state.kill.mock.calls.map((c) => c[0])).toEqual(["tmux-survey"]);
    expect(vi.mocked(worktrees.deleteWorktree).mock.calls).toEqual([
      [surveyWt, "/main/repo", true],
    ]);
    expect(getPlanRun("same-id")).toBeDefined();

    vi.mocked(worktrees.deleteWorktree).mockClear();
    state.kill.mockClear();
    await cleanupPlanRun("same-id");
    expect(state.kill.mock.calls.map((c) => c[0])).toEqual(["tmux-plan"]);
    expect(vi.mocked(worktrees.deleteWorktree).mock.calls).toEqual([
      [planWt, "/main/repo", true],
    ]);
    expect(getArtifactRun("survey", "same-id")).toBeUndefined();
  });

  it("cross-kind cleanup ids are a no-op for the other kind's run", async () => {
    addSession("sess-p", "stoa-plan-aaaabbbb", "tmux-p");
    seedRecord("plan", "plan-only", { sessionId: "sess-p" });

    await cleanupSurveyRun("plan-only");
    expect(state.kill).not.toHaveBeenCalled();
    expect(vi.mocked(worktrees.deleteWorktree)).not.toHaveBeenCalled();
    expect(getPlanRun("plan-only")).toBeDefined();

    seedRecord("survey", "survey-only", { sessionId: null });
    await cleanupPlanRun("survey-only");
    expect(getArtifactRun("survey", "survey-only")).toBeDefined();
  });

  it("sweepOrphanedSurveys uses survey-only tracking and leaves plan runs alone", async () => {
    // Plan's sessionId happens to match an untracked survey session row: that
    // survey row is NOT tracked by a survey run and must still be reaped.
    addSession("sess-plan", "stoa-plan-11112222", "tmux-plan");
    addSession("sess-orphan", "stoa-survey-aaaaaaaa", "tmux-orphan");
    addSession("sess-live-survey", "stoa-survey-bbbbbbbb", "tmux-live-survey");
    queries
      .updateSessionWorktree(db())
      .run("/wt/orphan", "b", "main", null, "sess-orphan");
    queries
      .updateSessionWorktree(db())
      .run("/wt/live", "b", "main", null, "sess-live-survey");

    seedRecord("plan", "p1", { sessionId: "sess-plan" });
    seedRecord("survey", "s1", { sessionId: "sess-live-survey" });

    await sweepOrphanedSurveys();

    expect(state.kill.mock.calls.map((c) => c[0])).toEqual(["tmux-orphan"]);
    expect(vi.mocked(worktrees.deleteWorktree)).toHaveBeenCalledWith(
      "/wt/orphan",
      "/main/repo",
      true
    );
    const remainingIds = (
      queries.getAllSessions(db()).all() as { id: string }[]
    )
      .map((r) => r.id)
      .sort();
    expect(remainingIds).toEqual(["sess-live-survey", "sess-plan"]);
    expect(getPlanRun("p1")).toBeDefined();
    expect(getArtifactRun("survey", "s1")).toBeDefined();
  });
});

describe("cleanup ordering, idempotency and best-effort guarantees", () => {
  it("drops from map FIRST, then kills by tmux_name, then deletes worktree", async () => {
    const order: string[] = [];
    addSession("sess-p", "stoa-plan-11112222", "tmux-plan-key");
    seedRecord("plan", "p1", {
      sessionId: "sess-p",
      worktreePath: "/wt/p1",
      projectPath: "/proj",
    });
    state.kill.mockImplementation(async (tmuxName: string) => {
      order.push(`kill:${tmuxName}:mapGone=${!getPlanRun("p1")}`);
    });
    vi.mocked(worktrees.deleteWorktree).mockImplementation(async () => {
      order.push("worktree");
    });

    await cleanupPlanRun("p1");
    expect(order).toEqual(["kill:tmux-plan-key:mapGone=true", "worktree"]);

    // Idempotent second call — nothing left to kill or reclaim.
    await cleanupPlanRun("p1");
    expect(order).toHaveLength(2);
  });

  it("still reclaims the worktree and drops the record when kill fails", async () => {
    addSession("sess-s", "stoa-survey-11112222", "tmux-s");
    seedRecord("survey", "s1", { sessionId: "sess-s" });
    state.kill.mockRejectedValueOnce(new Error("backend down"));

    await cleanupSurveyRun("s1");
    expect(vi.mocked(worktrees.deleteWorktree)).toHaveBeenCalledTimes(1);
    expect(getArtifactRun("survey", "s1")).toBeUndefined();
    expect(listArtifactRuns("survey")).toEqual([]);
  });

  it("cleanup never throws even if deleteWorktree rejects", async () => {
    seedRecord("plan", "p2");
    vi.mocked(worktrees.deleteWorktree).mockRejectedValueOnce(
      new Error("locked")
    );
    await expect(cleanupPlanRun("p2")).resolves.toBeUndefined();
    expect(getPlanRun("p2")).toBeUndefined();
  });
});

describe("shared poller — liveness, status shapes and error handling", () => {
  it("plan: running via tmux_name (never display name), ready strips repoId", async () => {
    const rec = seedRecord("plan", "p1", { sessionId: "sess-p" });
    addSession("sess-p", rec.sessionName, "tmux-plan-key");
    state.list.mockResolvedValue(["tmux-plan-key"]);
    expect(await readPlanRun("p1")).toEqual({ status: "running" });

    // Display name present in backend list does NOT make a dead session alive.
    state.list.mockResolvedValue([rec.sessionName]);
    expect(await readPlanRun("p1")).toEqual({
      status: "failed",
      error: "the planner finished without writing a valid plan",
    });

    writeFileSync(join(rec.worktreePath, "PLAN.md"), planText());
    expect(await readPlanRun("p1")).toEqual({
      status: "ready",
      tasks: planTasks,
    });
  });

  it("survey: running via tmux_name, ready/failed shapes carry repoId and read its per-run artifact only", async () => {
    const rec = seedRecord("survey", "s1", {
      sessionId: "sess-s",
      artifactName: "SURVEY-abc12345.md",
    });
    addSession("sess-s", rec.sessionName, "tmux-survey-key");

    // A committed/stale SURVEY.md or PLAN.md in the worktree is NOT this run's artifact.
    writeFileSync(join(rec.worktreePath, "SURVEY.md"), surveyText());
    writeFileSync(join(rec.worktreePath, "PLAN.md"), planText());
    state.list.mockResolvedValue(["tmux-survey-key"]);
    expect(await readSurveyRun("s1")).toEqual({ status: "running" });

    // Missing DB session row → dead (backend listing alone isn't enough).
    state.list.mockResolvedValue(["tmux-survey-key"]);
    db().prepare("DELETE FROM sessions WHERE id = ?").run("sess-s");
    expect(await readSurveyRun("s1")).toEqual({
      status: "failed",
      repoId: "r1",
    });
    addSession("sess-s", rec.sessionName, "tmux-survey-key");

    writeFileSync(join(rec.worktreePath, rec.artifactName), surveyText());
    expect(await readSurveyRun("s1")).toEqual({
      status: "ready",
      repoId: "r1",
      tasks: surveyTasks,
    });
  });

  it("treats backend list() errors as running and mid-spawn (null sessionId) as running", async () => {
    seedRecord("plan", "p-live", { sessionId: "sess-p" });
    seedRecord("survey", "s-live", { sessionId: "sess-s" });
    addSession("sess-p", "n1", "tmux-p");
    addSession("sess-s", "n2", "tmux-s");
    state.list.mockRejectedValue(new Error("tmux unavailable"));
    expect(await readPlanRun("p-live")).toEqual({ status: "running" });
    expect(await readSurveyRun("s-live")).toEqual({ status: "running" });

    state.list.mockClear();
    seedRecord("plan", "p-mid", { sessionId: null });
    seedRecord("survey", "s-mid", { sessionId: null });
    expect(await readPlanRun("p-mid")).toEqual({ status: "running" });
    expect(await readSurveyRun("s-mid")).toEqual({ status: "running" });
    expect(state.list).not.toHaveBeenCalled();
  });

  it("surfaces a parser error for a dead planner session", async () => {
    const rec = seedRecord("plan", "p-bad", { sessionId: "sess-p" });
    addSession("sess-p", "n", "tmux-p");
    writeFileSync(join(rec.worktreePath, "PLAN.md"), "garbage, no markers");
    expect(await readPlanRun("p-bad")).toEqual({
      status: "failed",
      error: "no STOA_PLAN_BEGIN marker",
    });
  });

  it("re-reads the artifact once after dead-session detection for BOTH plan and survey (TOCTOU)", async () => {
    const planRec = seedRecord("plan", "p-toctou", { sessionId: "sess-p" });
    const surveyRec = seedRecord("survey", "s-toctou", { sessionId: "sess-s" });
    addSession("sess-p", "np", "tmux-p");
    addSession("sess-s", "ns", "tmux-s");

    // Worker writes its artifact and exits between the first read and list():
    // list() returns [] (dead session) AND drops the artifact on disk.
    state.list.mockImplementation(async () => {
      writeFileSync(join(planRec.worktreePath, "PLAN.md"), planText());
      writeFileSync(
        join(surveyRec.worktreePath, surveyRec.artifactName),
        surveyText()
      );
      return [];
    });

    expect(await readPlanRun("p-toctou")).toEqual({
      status: "ready",
      tasks: planTasks,
    });
    expect(await readSurveyRun("s-toctou")).toEqual({
      status: "ready",
      repoId: "r1",
      tasks: surveyTasks,
    });
  });
});

describe("spawn-failure policies — preserved per kind", () => {
  it("planner keeps a terminally failed record, reclaims worktree, and fails before liveness", async () => {
    vi.mocked(spawnWorktreeWorker).mockResolvedValueOnce(null);
    const planId = await spawnPlanner(repo("r1"), "Build X", 8);

    expect(getPlanRun(planId)).toBeDefined();
    const run = getPlanRun(planId)!;
    // A leaked worktree may still contain a parseable stale plan; terminal
    // spawn failure must win before reading it.
    writeFileSync(join(run.worktreePath, "PLAN.md"), planText("Stale plan"));
    expect(vi.mocked(worktrees.deleteWorktree)).toHaveBeenCalledWith(
      run.worktreePath,
      run.projectPath,
      true
    );

    expect(await readPlanRun(planId)).toEqual({
      status: "failed",
      error: "the planner worker failed to start",
    });

    // Even if a sessionId were present and listed alive, failed wins before liveness.
    run.sessionId = "sess-late";
    addSession("sess-late", "stoa-plan-11112222", "tmux-late");
    state.list.mockResolvedValue(["tmux-late"]);
    expect(await readPlanRun(planId)).toEqual({
      status: "failed",
      error: "the planner worker failed to start",
    });
    expect(state.list).not.toHaveBeenCalled();
  });

  it("survey deletes its record, reclaims worktree and THROWS on failed spawn", async () => {
    vi.mocked(spawnWorktreeWorker).mockResolvedValueOnce(null);
    await expect(spawnSurvey(repo("r1"), "keep CI green", [])).rejects.toThrow(
      "survey worker spawn failed for o/r"
    );
    expect(trackedSurveyIds()).toEqual([]);
    expect(hasSurveyRun("r1")).toBe(false);
    expect(vi.mocked(worktrees.deleteWorktree)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(worktrees.deleteWorktree).mock.calls[0][0]).toBe(
      join(tempRoot, "wt-1")
    );
  });

  it("survey spawn failure does NOT disturb a concurrently tracked plan for the same repo", async () => {
    const planId = await spawnPlanner(repo("r1"), "spec", 8);
    vi.mocked(spawnWorktreeWorker).mockResolvedValueOnce(null);
    await expect(spawnSurvey(repo("r1"), "goal", [])).rejects.toThrow();

    expect(getPlanRun(planId)).toBeDefined();
    expect(trackedSurveyIds()).toEqual([]);
    // deleteWorktree only for survey's failed worktree (wt-2), never plan's (wt-1).
    expect(vi.mocked(worktrees.deleteWorktree).mock.calls).toEqual([
      [join(tempRoot, "wt-2"), expect.any(String), true],
    ]);
  });
});
