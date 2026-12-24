/**
 * Pipeline default-deps — tests the IMPURE outcome mapping (statusDetector
 * status → StepOutcome) and the spawn/terminate passthrough, with the DB +
 * collaborators mocked. V3-05: deps are bound to the RUN — spawn passes the
 * run's exact workflowOwner identity and terminate goes through
 * terminateWorkflowWorker. The key outcome contract is unchanged: `idle` only
 * counts as success AFTER the worker was observed `running` (no spawn-time
 * idle-at-prompt false positive).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const state = vi.hoisted(() => ({
  status: "running" as string,
  prompt: null as { kind: string; line: string } | null,
  rateLimit: null as { resetAt: number | null } | null,
  sessionExists: true,
}));
const spawnWorkerMock = vi.hoisted(() =>
  vi.fn(async (): Promise<{ id: string; worktree_path?: string | null }> => ({
    id: "worker-1",
  }))
);
const getStatusDetailMock = vi.hoisted(() =>
  vi.fn(async () => ({
    status: state.status,
    lastLine: "",
    prompt: state.prompt,
    rateLimit: state.rateLimit,
  }))
);
const acknowledgeMock = vi.hoisted(() => vi.fn());
const terminateWorkerMock = vi.hoisted(() => vi.fn(async () => {}));
const backend = vi.hoisted(() => ({
  listWithActivity: vi.fn(),
  capture: vi.fn(),
}));

vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => backend,
}));

const getDefaultBranchMock = vi.hoisted(() => vi.fn(async () => "master"));

vi.mock("@/lib/git", () => ({ getDefaultBranch: getDefaultBranchMock }));
vi.mock("@/lib/orchestration", () => ({
  spawnWorker: spawnWorkerMock,
  terminateWorkflowWorker: terminateWorkerMock,
  WorkerSpawnError: class WorkerSpawnError extends Error {
    constructor(
      message: string,
      readonly sessionId: string | null,
      readonly worktreePath: string | null
    ) {
      super(message);
      this.name = "WorkerSpawnError";
    }
  },
}));
vi.mock("@/lib/status-detector", () => ({
  statusDetector: {
    getStatusDetail: getStatusDetailMock,
    acknowledge: acknowledgeMock,
  },
}));
vi.mock("@/lib/providers", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/providers")>();
  return { ...actual };
});
vi.mock("@/lib/db", () => ({
  db: {},
  queries: {
    getSession: () => ({
      get: (_id: string) =>
        state.sessionExists
          ? {
              id: "worker-1",
              agent_type: "claude",
              tmux_name: "claude-worker-1",
            }
          : undefined,
    }),
  },
}));

import { defaultExecutorDeps } from "@/lib/pipeline/default-deps";
import { WorkerSpawnError } from "@/lib/orchestration";
import type { PipelineStep, PipelineSpec } from "@/lib/pipeline/types";

const RUN_ID = "run-1";

const step: PipelineStep = { id: "a", agent: "claude", task: "do it" };
const spec: PipelineSpec = {
  name: "p",
  workingDirectory: "/repo",
  steps: [step],
};

beforeEach(() => {
  state.status = "running";
  state.prompt = null;
  state.rateLimit = null;
  state.sessionExists = true;
  spawnWorkerMock.mockClear();
  getStatusDetailMock.mockClear();
  acknowledgeMock.mockClear();
  terminateWorkerMock.mockClear();
  getDefaultBranchMock.mockClear();
  getDefaultBranchMock.mockImplementation(async () => "master");
});

describe("defaultExecutorDeps.spawn", () => {
  it("forwards step fields + the run's exact workflowOwner to spawnWorker", async () => {
    const deps = defaultExecutorDeps(RUN_ID);
    const res = await deps.spawn(
      { ...step, model: "sonnet", workingDirectory: "/custom" },
      spec
    );
    expect(res.sessionId).toBe("worker-1");
    expect(spawnWorkerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        // Server-owned: the run + step identity, NEVER a conductor.
        workflowOwner: { runId: RUN_ID, stepId: "a" },
        task: "do it",
        workingDirectory: "/custom",
        agentType: "claude",
        model: "sonnet",
        useWorktree: true,
      })
    );
    // No conductorSessionId key at all — the run is not conductor-owned.
    const arg = (spawnWorkerMock.mock.calls[0] as unknown[])[0] as Record<
      string,
      unknown
    >;
    expect("conductorSessionId" in arg).toBe(false);
  });

  it("falls back to the pipeline workingDirectory when the step omits one", async () => {
    const deps = defaultExecutorDeps(RUN_ID);
    await deps.spawn(step, spec);
    expect(spawnWorkerMock).toHaveBeenCalledWith(
      expect.objectContaining({ workingDirectory: "/repo" })
    );
  });

  it("passes distinct branchName values for identical tasks and repeat spawns", async () => {
    const deps = defaultExecutorDeps(RUN_ID);
    const task = "You are a researcher. Study the API";
    await deps.spawn({ id: "step-a", agent: "claude", task }, spec);
    await deps.spawn({ id: "step-b", agent: "claude", task }, spec);
    await deps.spawn({ id: "step-a", agent: "claude", task }, spec);

    const branchNameAt = (i: number) =>
      (
        (spawnWorkerMock.mock.calls[i] as unknown[])[0] as Record<
          string,
          unknown
        >
      ).branchName;
    const b0 = branchNameAt(0);
    const b1 = branchNameAt(1);
    const b2 = branchNameAt(2);
    expect(typeof b0).toBe("string");
    expect(typeof b1).toBe("string");
    expect(typeof b2).toBe("string");
    expect(new Set([b0, b1, b2]).size).toBe(3);
  });

  it("shares ONE worktree across worktreePolicy:'shared' steps (create once, reuse)", async () => {
    const deps = defaultExecutorDeps(RUN_ID);
    const shared = (id: string): PipelineStep => ({
      id,
      agent: "claude",
      task: `t-${id}`,
      worktreePolicy: "shared",
    });

    // First shared step creates a worktree; remember its path.
    spawnWorkerMock.mockResolvedValueOnce({
      id: "w1",
      worktree_path: "/wt/shared",
    });
    const r1 = await deps.spawn(shared("s1"), spec);
    expect(r1.worktreePath).toBe("/wt/shared");
    expect(spawnWorkerMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ useWorktree: true })
    );

    // Second shared step REUSES it: no new worktree, runs in the shared path, and
    // still carries that path so its output file is readable from there.
    spawnWorkerMock.mockResolvedValueOnce({ id: "w2" });
    const r2 = await deps.spawn(shared("s2"), spec);
    expect(r2.worktreePath).toBe("/wt/shared");
    expect(spawnWorkerMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        useWorktree: false,
        workingDirectory: "/wt/shared",
      })
    );
  });

  it("bases worktrees on the repository's default branch, falling back to main when unknown", async () => {
    getDefaultBranchMock.mockResolvedValueOnce("master");
    const deps = defaultExecutorDeps(RUN_ID);
    await deps.spawn(step, spec);
    expect(getDefaultBranchMock).toHaveBeenCalledWith("/repo");
    expect(spawnWorkerMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        workingDirectory: "/repo",
        useWorktree: true,
        baseBranch: "master",
      })
    );

    getDefaultBranchMock.mockRejectedValueOnce(
      new Error("not a git repository")
    );
    await expect(deps.spawn(step, spec)).resolves.toMatchObject({
      sessionId: "worker-1",
    });
    expect(spawnWorkerMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ baseBranch: "main" })
    );
  });

  it("passes requireTaskDelivery: true on both new-worktree and shared-reuse spawns", async () => {
    const deps = defaultExecutorDeps(RUN_ID);
    await deps.spawn(step, spec);
    expect(spawnWorkerMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ useWorktree: true, requireTaskDelivery: true })
    );

    spawnWorkerMock.mockResolvedValueOnce({
      id: "w1",
      worktree_path: "/wt/shared",
    });
    await deps.spawn({ ...step, id: "s1", worktreePolicy: "shared" }, spec);
    await deps.spawn({ ...step, id: "s2", worktreePolicy: "shared" }, spec);
    expect(spawnWorkerMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ useWorktree: false, requireTaskDelivery: true })
    );
  });

  it("terminates the worker and fails with a short message on WorkerSpawnError", async () => {
    spawnWorkerMock.mockRejectedValueOnce(
      new WorkerSpawnError("Command failed: secret-task-body", "w1", "/wt/a")
    );
    const deps = defaultExecutorDeps(RUN_ID);
    await expect(deps.spawn(step, spec)).rejects.toMatchObject({
      message: "the agent did not start or did not receive its task",
    });
    expect(terminateWorkerMock).toHaveBeenCalledWith("w1", {
      runId: "run-1",
      cleanupWorktree: true,
      finalStatus: "failed",
    });
  });
});

describe("defaultExecutorDeps.terminate", () => {
  it("goes through terminateWorkflowWorker bound to the RUN id", async () => {
    const deps = defaultExecutorDeps(RUN_ID);
    await deps.terminate!("other", { cleanupWorktree: true, succeeded: false });
    expect(terminateWorkerMock).toHaveBeenCalledWith("other", {
      runId: RUN_ID,
      cleanupWorktree: true,
      finalStatus: "failed",
    });
  });

  it("records a succeeded step truthfully (completed) but still reaps it", async () => {
    const deps = defaultExecutorDeps(RUN_ID);
    await deps.terminate!("done-1", {
      cleanupWorktree: false,
      succeeded: true,
    });
    expect(terminateWorkerMock).toHaveBeenCalledWith("done-1", {
      runId: RUN_ID,
      cleanupWorktree: false,
      finalStatus: "completed",
    });
  });

  it("NEVER reaps the shared worktree owner's worktree, even on owner failure", async () => {
    const deps = defaultExecutorDeps(RUN_ID);
    spawnWorkerMock.mockResolvedValueOnce({
      id: "owner",
      worktree_path: "/wt/s",
    });
    await deps.spawn(
      { id: "s1", agent: "claude", task: "t", worktreePolicy: "shared" },
      spec
    );
    // The owner step FAILED → the executor passes cleanupWorktree:true, but the
    // shared worktree must survive (sibling shared steps ran in it). Forced false.
    await deps.terminate!("owner", { cleanupWorktree: true, succeeded: false });
    expect(terminateWorkerMock).toHaveBeenCalledWith("owner", {
      runId: RUN_ID,
      cleanupWorktree: false,
      finalStatus: "failed",
    });
  });
});

describe("defaultExecutorDeps.checkOutcome", () => {
  it("returns failed when the session is gone", async () => {
    state.sessionExists = false;
    const deps = defaultExecutorDeps("c");
    expect(await deps.checkOutcome("worker-1", step)).toBe("failed");
  });

  it("maps dead and error to failed", async () => {
    const deps = defaultExecutorDeps("c");
    state.status = "dead";
    expect(await deps.checkOutcome("worker-1", step)).toBe("failed");
    state.status = "error";
    expect(await deps.checkOutcome("worker-1", step)).toBe("failed");
  });

  it("returns running while the worker is working", async () => {
    const deps = defaultExecutorDeps("c");
    state.status = "running";
    expect(await deps.checkOutcome("worker-1", step)).toBe("running");
  });

  it("does NOT treat a spawn-time idle (never seen running) as success", async () => {
    const deps = defaultExecutorDeps("c");
    state.status = "idle";
    // First poll, before any running observed → still in flight.
    expect(await deps.checkOutcome("worker-1", step)).toBe("running");
  });

  it("treats idle as success ONLY after running was observed", async () => {
    const deps = defaultExecutorDeps("c");
    state.status = "running";
    expect(await deps.checkOutcome("worker-1", step)).toBe("running");
    state.status = "idle";
    expect(await deps.checkOutcome("worker-1", step)).toBe("succeeded");
  });

  it("treats waiting as still running", async () => {
    const deps = defaultExecutorDeps("c");
    state.status = "waiting";
    expect(await deps.checkOutcome("worker-1", step)).toBe("running");
  });

  it("acknowledges a settled promptless/rate-limit-free waiting turn so a later idle succeeds", async () => {
    const deps = defaultExecutorDeps("c");
    state.status = "running";
    expect(await deps.checkOutcome("worker-1", step)).toBe("running");

    state.status = "waiting";
    expect(await deps.checkOutcome("worker-1", step)).toBe("running");
    expect(acknowledgeMock).toHaveBeenCalledTimes(1);
    expect(acknowledgeMock).toHaveBeenCalledWith("claude-worker-1");

    state.status = "idle";
    expect(await deps.checkOutcome("worker-1", step)).toBe("succeeded");
  });

  it("never acknowledges waiting when a prompt is on screen", async () => {
    const deps = defaultExecutorDeps("c");
    state.status = "waiting";
    state.prompt = { kind: "freeform", line: "Do you want to proceed?" };
    expect(await deps.checkOutcome("worker-1", step)).toBe("running");
    expect(acknowledgeMock).not.toHaveBeenCalled();
  });

  it("never acknowledges waiting when a rate limit is on screen", async () => {
    const deps = defaultExecutorDeps("c");
    state.status = "waiting";
    state.rateLimit = { resetAt: null };
    expect(await deps.checkOutcome("worker-1", step)).toBe("running");
    expect(acknowledgeMock).not.toHaveBeenCalled();
  });

  it("tracks running per-session independently", async () => {
    const deps = defaultExecutorDeps("c");
    // worker-1 seen running; a different session's idle must not inherit it.
    state.status = "running";
    await deps.checkOutcome("worker-1", step);
    state.status = "idle";
    // worker-1 → succeeded; but a fresh session id idles without being seen.
    expect(await deps.checkOutcome("worker-1", step)).toBe("succeeded");
    expect(await deps.checkOutcome("worker-2", step)).toBe("running");
  });
});

describe("defaultExecutorDeps.checkOutcome (real statusDetector)", () => {
  it("reaches succeeded within a few 3s polls after a busy screen settles", async () => {
    vi.useFakeTimers();
    vi.resetModules();
    // Pass the REAL status-detector module to a fresh default-deps import.
    vi.doMock("@/lib/status-detector", () =>
      vi.importActual("@/lib/status-detector")
    );
    const screens = new Map<string, string>();
    try {
      backend.listWithActivity.mockImplementation(async () =>
        Array.from(screens.keys(), (name) => ({ name, activity: 1_000 }))
      );
      backend.capture.mockImplementation(
        async (name: string) => screens.get(name) ?? ""
      );
      vi.advanceTimersByTime(60_000);

      const { defaultExecutorDeps: freshDeps } =
        await import("@/lib/pipeline/default-deps");
      const deps = freshDeps(RUN_ID);
      const name = "claude-worker-1";

      screens.set(name, "Working...\nesc to interrupt\n");
      const outcomes = [await deps.checkOutcome("worker-1", step)];

      // Turn finished: spinner + busy indicator gone, no prompt/rate limit.
      screens.set(name, "All done. Wrote STOA_OUTPUT.md.\n");
      for (
        let i = 0;
        i < 10 && outcomes[outcomes.length - 1] === "running";
        i++
      ) {
        vi.advanceTimersByTime(3_000);
        outcomes.push(await deps.checkOutcome("worker-1", step));
      }
      expect(outcomes).toEqual(["running", "running", "succeeded"]);
    } finally {
      vi.useRealTimers();
      vi.doUnmock("@/lib/status-detector");
      vi.resetModules();
      backend.listWithActivity.mockReset();
      backend.capture.mockReset();
    }
  });
});
