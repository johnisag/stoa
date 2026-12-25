/**
 * cancelWorkflowRun (WF-056) + startup reconciliation (WF-055), end to end
 * over a real in-memory DB with a gated fake executor: cancel aborts the
 * active executor, waits (bounded) for it to settle `canceled` exactly once,
 * is idempotent and safe to repeat; canceling a terminal run is a no-op; an
 * unknown id is null; an orphan non-terminal row settles directly; startup
 * reconciliation stops every unfinished workflow worker, including workers
 * missing from run snapshots.
 */
import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const state = vi.hoisted(() => ({
  db: null as unknown,
  /** When true the fake worker reports success; otherwise it stays running. */
  finish: false,
  /** Long-poll delay so the loop keeps turning and cancel lands at a boundary. */
  pollMs: 5,
  /** Session ids the mocked backend killed (the ONLY backend touch allowed). */
  killedKeys: [] as string[],
  /** Session ids passed to the fake executor's terminate dep. */
  terminated: [] as string[],
  /** Poll count of the fake executor's checkOutcome. */
  polls: 0,
  /** The fake spawn's promise resolver; the test releases it with a session id. */
  resolveSpawn: null as null | ((v: { sessionId: string }) => void),
  /** When true, spawn waits for resolveSpawn (exact-id reconciliation test). */
  gateSpawn: false,
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    getDb: () => state.db,
    get db() {
      return state.db;
    },
  };
});
vi.mock("@/lib/async-operations", () => ({
  runInBackground: (task: () => Promise<void>) => {
    void task();
  },
}));
vi.mock("@/lib/session-backend", () => ({
  getSessionBackend: () => ({
    kill: async (key: string) => {
      state.killedKeys.push(key);
    },
    exists: async () => false,
  }),
  useContainer: undefined,
}));
vi.mock("@/lib/pipeline/default-deps", () => ({
  defaultExecutorDeps: () => ({
    async spawn(_step: { id: string }) {
      if (state.gateSpawn) {
        return await new Promise<{ sessionId: string }>((resolve) => {
          state.resolveSpawn = resolve;
        });
      }
      return { sessionId: "sess-a" };
    },
    async checkOutcome(): Promise<"running" | "succeeded"> {
      state.polls++;
      await new Promise((r) => setTimeout(r, state.pollMs));
      return state.finish ? "succeeded" : "running";
    },
    async terminate(sessionId: string): Promise<void> {
      state.terminated.push(sessionId);
    },
    now: () => 1000,
    sleep: (ms: number) => new Promise((r) => setTimeout(r, ms)),
  }),
}));

import {
  startPipeline,
  cancelWorkflowRun,
  getWorkflowRunView,
  reconcileWorkflowRunsAtStartup,
} from "@/lib/pipeline/start";
import type { PipelineSpec } from "@/lib/pipeline/types";
import { insertWorkflowRun, getWorkflowRunRow } from "@/lib/pipeline/run-store";
import { initRun } from "@/lib/pipeline/engine";
import { workflowWorkerProfile } from "@/lib/pipeline/worker-sessions";
import { sessionKey } from "@/lib/providers/registry";
import { queries, type Session } from "@/lib/db";

function db() {
  return state.db as InstanceType<typeof Database>;
}

const spec: PipelineSpec = {
  name: "cancellable",
  workingDirectory: "/repo",
  steps: [{ id: "a", agent: "claude", task: "long task" }],
};

/**
 * Insert a REAL workflow_worker session row (canonical profile) for
 * runId/stepId, so the REAL terminateWorkflowWorker ownership guard accepts it.
 */
function insertRealWorkflowWorker(
  id: string,
  runId: string,
  stepId: string
): Session {
  const backendKey = sessionKey({ kind: "agent", provider: "claude", id });
  const binding = workflowWorkerProfile({
    runId,
    stepId,
    sessionId: id,
    backendKey,
    provider: "claude",
    model: null,
    approvalMode: "full-bypass",
    workingDirectory: "/repo",
    worktreePath: null,
    branchName: null,
    baseBranch: null,
    workerTask: "long task",
  });
  queries
    .createWorkerSession(db())
    .run(
      id,
      "wf worker",
      backendKey,
      "/repo",
      null,
      "long task",
      null,
      "sessions",
      "claude",
      null,
      null,
      null,
      null,
      null,
      "full-bypass",
      binding.role,
      binding.profileJson,
      binding.profileHash
    );
  return queries.getSession(db()).get(id) as Session;
}

beforeAll(() => {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  state.db = d;
});

beforeEach(() => {
  db().exec("DELETE FROM workflow_runs;");
  db().exec("DELETE FROM sessions;");
  state.killedKeys = [];
  state.terminated = [];
  state.polls = 0;
  state.resolveSpawn = null;
  state.gateSpawn = false;
  state.finish = false;
  state.pollMs = 5;
});

describe("cancelWorkflowRun", () => {
  it("aborts an active run, persists canceled, and terminates the worker", async () => {
    const { run } = startPipeline({ spec });
    // Wait until the worker session id is in the snapshot.
    while (!run.steps.a.sessionId) {
      const view = getWorkflowRunView(run.id)!;
      if (view.steps.a.sessionId) break;
      await new Promise((r) => setTimeout(r, 2));
    }
    const canceled = await cancelWorkflowRun(run.id, { settleWaitMs: 2000 });
    expect(canceled?.status).toBe("canceled");
    expect(canceled?.endedAtIso).toBeTruthy();
    // The row settled canceled exactly once.
    const row = getWorkflowRunRow(run.id)!;
    expect(row.status).toBe("canceled");
    expect(row.ended_at).toBe(canceled?.endedAtIso);
  });

  it("is idempotent: repeated cancel returns the same settled run", async () => {
    const { run } = startPipeline({ spec });
    const first = await cancelWorkflowRun(run.id, { settleWaitMs: 2000 });
    const second = await cancelWorkflowRun(run.id, { settleWaitMs: 2000 });
    const third = await cancelWorkflowRun(run.id);
    for (const view of [first, second, third]) {
      expect(view?.status).toBe("canceled");
      expect(view?.id).toBe(run.id);
    }
    expect(second?.endedAtIso).toBe(first?.endedAtIso);
    expect(third?.endedAtIso).toBe(first?.endedAtIso);
  });

  it("returns null for an unknown run id", async () => {
    expect(await cancelWorkflowRun("no-such-run")).toBeNull();
  });

  it("canceling a TERMINAL run is a no-op that returns the run", async () => {
    state.finish = true;
    const { run } = startPipeline({ spec });
    while (getWorkflowRunRow(run.id)!.status !== "succeeded") {
      await new Promise((r) => setTimeout(r, 2));
    }
    const before = getWorkflowRunRow(run.id)!;
    const view = await cancelWorkflowRun(run.id);
    expect(view?.status).toBe("succeeded");
    const after = getWorkflowRunRow(run.id)!;
    // A cancel race with success settles exactly once — succeeded stays.
    expect(after.status).toBe("succeeded");
    expect(after.ended_at).toBe(before.ended_at);
    expect(after.updated_at).toBe(before.updated_at);
  });

  it("aborts the live executor even when cancel comes from another module copy", async () => {
    const { run } = startPipeline({ spec });
    while (getWorkflowRunView(run.id)?.steps.a.sessionId !== "sess-a") {
      await new Promise((r) => setTimeout(r, 2));
    }
    try {
      // Simulate the route bundle's separate copy of lib/pipeline/start.ts.
      vi.resetModules();
      const second = await import("@/lib/pipeline/start");
      const view = await second.cancelWorkflowRun(run.id);
      expect(view?.status).toBe("canceled");
      expect(state.terminated).toEqual(["sess-a"]);
      const pollsAfterCancel = state.polls;
      await new Promise((r) => setTimeout(r, 50));
      expect(state.polls).toBe(pollsAfterCancel);
    } finally {
      state.finish = true;
      await new Promise((r) => setTimeout(r, 30));
    }
  });

  it("an orphan non-terminal row (no live executor) settles canceled directly", async () => {
    // Simulate a pre-reconciliation orphan: a pending row with no executor.
    const initial = initRun(spec, { id: "orphan-1", now: 1000 });
    insertWorkflowRun({
      id: "orphan-1",
      definition_id: null,
      definition_revision: null,
      name: spec.name,
      spec_json: JSON.stringify(spec),
      state_json: JSON.stringify(initial),
      status: "pending",
      idempotency_key: null,
      createdAtIso: new Date(1000).toISOString(),
      updatedAtIso: new Date(1000).toISOString(),
    });
    const view = await cancelWorkflowRun("orphan-1");
    expect(view?.status).toBe("canceled");
    const row = getWorkflowRunRow("orphan-1")!;
    expect(row.status).toBe("canceled");
    expect(row.ended_at).toBeTruthy();
  });
});

describe("startup reconciliation stops exact workers", () => {
  it("stops the run's REAL workflow worker (worktree kept) via exact ownership", async () => {
    // The fake spawn waits until the test has created the REAL workflow_worker
    // session row for this run id (the run id only exists after Start).
    state.gateSpawn = true;
    const { run } = startPipeline({ spec });
    const worker = insertRealWorkflowWorker("worker-1", run.id, "a");
    state.resolveSpawn!({ sessionId: worker.id });
    // Wait until the run's snapshot carries the exact session id.
    while (getWorkflowRunView(run.id)?.steps.a.sessionId !== worker.id) {
      await new Promise((r) => setTimeout(r, 2));
    }
    // Reconcile as if the process restarted while the executor was polling.
    await reconcileWorkflowRunsAtStartup();
    const row = getWorkflowRunRow(run.id)!;
    expect(row.status).toBe("interrupted");
    // The REAL ownership guard passed: the worker's backend was killed...
    expect(state.killedKeys).toEqual([worker.tmux_name]);
    // ...its final status was recorded truthfully (worktree-keep policy).
    const after = queries.getSession(db()).get(worker.id) as Session;
    expect(after.worker_status).toBe("failed");
  });

  it("reconciliation never touches a snapshot id that is not a workflow worker", async () => {
    // An interrupted run's snapshot points at an INTERACTIVE session id — the
    // exact-ownership guard must refuse to kill it (no backend call at all).
    db()
      .prepare(
        `INSERT INTO sessions (id, name, tmux_name, working_directory, session_role)
         VALUES ('human-1', 'h', 'claude-human-1', '/repo', 'interactive')`
      )
      .run();
    const initial = initRun(spec, { id: "evil-1", now: 1000 });
    const poisoned = JSON.parse(JSON.stringify(initial));
    poisoned.steps.a = {
      ...poisoned.steps.a,
      status: "running",
      sessionId: "human-1",
    };
    insertWorkflowRun({
      id: "evil-1",
      definition_id: null,
      definition_revision: null,
      name: spec.name,
      spec_json: JSON.stringify(spec),
      state_json: JSON.stringify(poisoned),
      status: "running",
      idempotency_key: null,
      createdAtIso: new Date(1000).toISOString(),
      updatedAtIso: new Date(1000).toISOString(),
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      await reconcileWorkflowRunsAtStartup();
    } finally {
      warn.mockRestore();
    }
    // The run is interrupted, but the interactive session was NOT touched.
    expect(getWorkflowRunRow("evil-1")!.status).toBe("interrupted");
    expect(state.killedKeys).toEqual([]);
    const human = queries.getSession(db()).get("human-1") as Session;
    expect(human.worker_status ?? null).toBeNull();
  });

  it("stops a launching worker whose session id is not yet in the snapshot", async () => {
    const initial = initRun(spec, { id: "launching-1", now: 1000 });
    insertWorkflowRun({
      id: "launching-1",
      definition_id: null,
      definition_revision: null,
      name: spec.name,
      spec_json: JSON.stringify(spec),
      state_json: JSON.stringify(initial),
      status: "running",
      idempotency_key: null,
      createdAtIso: new Date(1000).toISOString(),
      updatedAtIso: new Date(1000).toISOString(),
    });
    const worker = insertRealWorkflowWorker(
      "worker-launching",
      "launching-1",
      "a"
    );
    await reconcileWorkflowRunsAtStartup();
    expect(getWorkflowRunRow("launching-1")!.status).toBe("interrupted");
    expect(state.killedKeys).toEqual([worker.tmux_name]);
  });
});
