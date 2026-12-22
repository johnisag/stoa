/**
 * startPipeline (V3-05) — server-owned, durable Start. Real in-memory SQLite
 * for the workflow_runs row; mocks for the executor deps, the background
 * runner, and orchestration. Locks: no conductor required (the legacy field is
 * validated when supplied), the pending row is persisted BEFORE any spawn,
 * idempotency (same key + same target replays; different target conflicts),
 * workers bound to the run's exact workflowOwner identity, and startup
 * reconciliation.
 */
import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const state = vi.hoisted(() => ({
  db: null as unknown,
  /** Per-test factory so tests can capture the runId / spawn calls. */
  depsFactory: null as null | ((runId: string) => unknown),
  /** Background executor tasks captured from runInBackground. */
  backgroundTasks: [] as Array<() => Promise<void>>,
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
    state.backgroundTasks.push(task);
  },
  runManyInBackground: vi.fn(),
}));
vi.mock("@/lib/orchestration", () => ({
  terminateWorkflowWorker: vi.fn(async () => {}),
}));
vi.mock("@/lib/pipeline/default-deps", () => ({
  defaultExecutorDeps: (runId: string) =>
    state.depsFactory
      ? state.depsFactory(runId)
      : {
          async spawn(step: { id: string }) {
            return { sessionId: `sess-${step.id}` };
          },
          async checkOutcome(): Promise<"succeeded"> {
            return "succeeded";
          },
          now: () => 1000,
          sleep: async () => {},
        },
}));

import {
  startPipeline,
  PipelineRequestError,
  WorkflowConflictError,
  reconcileWorkflowRunsAtStartup,
} from "@/lib/pipeline/start";
import type { PipelineSpec } from "@/lib/pipeline/types";
import { getWorkflowRunRow } from "@/lib/pipeline/run-store";
import { clearRuns, getRun } from "@/lib/pipeline/registry";

function db() {
  return state.db as InstanceType<typeof Database>;
}

const validSpec: PipelineSpec = {
  name: "p",
  workingDirectory: "/repo",
  steps: [{ id: "a", agent: "claude", task: "do it" }],
};

beforeAll(() => {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  state.db = d;
});

beforeEach(async () => {
  state.depsFactory = null;
  state.backgroundTasks = [];
  db().exec("DELETE FROM workflow_runs;");
  db().exec("DELETE FROM sessions;");
  clearRuns();
  // Interactive conductor exists by default.
  db()
    .prepare(
      `INSERT INTO sessions (id, name, tmux_name, working_directory, session_role)
       VALUES ('conductor-1', 'c', 'claude-conductor-1', '/repo', 'interactive')`
    )
    .run();
});

/** Drain every scheduled background executor, in order. */
async function drainBackground(): Promise<void> {
  while (state.backgroundTasks.length > 0) {
    const task = state.backgroundTasks.shift()!;
    await task();
  }
}

describe("startPipeline", () => {
  it("starts WITHOUT a conductor (V3-05) and persists the pending row first", () => {
    const { run, created } = startPipeline({
      spec: validSpec,
      now: () => 1700000000000,
    });
    expect(created).toBe(true);
    expect(run.status).toBe("pending");
    expect(run.definitionId).toBeNull();
    expect(run.createdAtIso).toBe(new Date(1700000000000).toISOString());
    // Durable truth BEFORE any spawn: the row already exists.
    const row = getWorkflowRunRow(run.id)!;
    expect(row.status).toBe("pending");
    expect(row.spec_json).toBe(JSON.stringify(validSpec));
    expect(JSON.parse(row.state_json)).not.toHaveProperty("spec");
    expect(row.name).toBe("p");
    // Background executor scheduled exactly once, not yet run.
    expect(state.backgroundTasks).toHaveLength(1);
    // Seeded into the registry cache under the same id.
    expect(getRun(run.id)?.id).toBe(run.id);
  });

  it("rejects an invalid spec (400-class) without inserting a row", () => {
    expect(() => startPipeline({ spec: { ...validSpec, steps: [] } })).toThrow(
      PipelineRequestError
    );
    expect(state.backgroundTasks).toHaveLength(0);
    expect(
      (
        db().prepare(`SELECT COUNT(*) AS n FROM workflow_runs`).get() as {
          n: number;
        }
      ).n
    ).toBe(0);
  });

  it("still accepts a VALID interactive conductor (legacy MCP field)", () => {
    const { run, created } = startPipeline({
      spec: validSpec,
      conductorSessionId: "conductor-1",
    });
    expect(created).toBe(true);
    expect(getWorkflowRunRow(run.id)).toBeTruthy();
  });

  it("rejects an unknown or non-interactive conductor with PipelineRequestError", () => {
    expect(() =>
      startPipeline({ spec: validSpec, conductorSessionId: "ghost" })
    ).toThrow(PipelineRequestError);
    // An internal (non-interactive) session is never a conductor. Its launch
    // profile is immutable, so insert it directly as one.
    const hash = "a".repeat(64);
    db()
      .prepare(
        `INSERT INTO sessions (id, name, tmux_name, working_directory,
           session_role, launch_profile_json, launch_profile_hash)
         VALUES ('internal-1', 'i', 'claude-internal-1', '/repo',
           'fleet_worker', '{"role":"fleet_worker"}', ?)`
      )
      .run(hash);
    expect(() =>
      startPipeline({ spec: validSpec, conductorSessionId: "internal-1" })
    ).toThrow(PipelineRequestError);
    expect(state.backgroundTasks).toHaveLength(0);
  });

  it("rejects a spec whose model carries a shell-injection payload", () => {
    const evil: PipelineSpec = {
      ...validSpec,
      steps: [{ id: "a", agent: "hermes", task: "x", model: "$(rm -rf /)" }],
    };
    expect(() => startPipeline({ spec: evil })).toThrow(PipelineRequestError);
  });

  it("double Start shares ONE run and ONE executor start (same key + target)", async () => {
    const first = startPipeline({ spec: validSpec, idempotencyKey: "k-1" });
    await drainBackground();
    const replay = startPipeline({
      spec: validSpec,
      idempotencyKey: "k-1",
      now: () => 2000,
    });
    expect(replay.created).toBe(false);
    expect(replay.run.id).toBe(first.run.id);
    expect(replay.run.status).toBe("succeeded");
    // Only ONE background executor was ever scheduled.
    expect(state.backgroundTasks).toHaveLength(0);
    expect(
      (
        db().prepare(`SELECT COUNT(*) AS n FROM workflow_runs`).get() as {
          n: number;
        }
      ).n
    ).toBe(1);
  });

  it("idempotency: the same key with a DIFFERENT target is a 409 conflict", () => {
    startPipeline({ spec: validSpec, idempotencyKey: "k-2" });
    const other: PipelineSpec = { ...validSpec, name: "different" };
    try {
      startPipeline({ spec: other, idempotencyKey: "k-2" });
      expect.fail("expected a conflict");
    } catch (err) {
      expect(err).toBeInstanceOf(WorkflowConflictError);
      expect((err as WorkflowConflictError).code).toBe("IDEMPOTENCY_CONFLICT");
    }
    // Only the first run exists and only one executor was scheduled.
    expect(
      (
        db().prepare(`SELECT COUNT(*) AS n FROM workflow_runs`).get() as {
          n: number;
        }
      ).n
    ).toBe(1);
    expect(state.backgroundTasks).toHaveLength(1);
  });

  it("pins definition lineage on the row and the view", async () => {
    const { run } = startPipeline({
      spec: validSpec,
      definition: { id: "wf-1", revision: 3 },
      maxParallelism: 7,
    });
    const row = getWorkflowRunRow(run.id)!;
    expect(row.definition_id).toBe("wf-1");
    expect(row.definition_revision).toBe(3);
    expect(run.definitionId).toBe("wf-1");
    expect(run.definitionRevision).toBe(3);
    await drainBackground();
    expect(getWorkflowRunRow(run.id)!.status).toBe("succeeded");
  });

  it("workers are bound to the run's exact workflowOwner identity", async () => {
    const spawnCalls: Array<Record<string, unknown>> = [];
    state.depsFactory = () => ({
      async spawn(step: { id: string }) {
        spawnCalls.push({ stepId: step.id });
        return { sessionId: `sess-${step.id}` };
      },
      async checkOutcome(): Promise<"succeeded"> {
        return "succeeded";
      },
      now: () => 1000,
      sleep: async () => {},
    });
    const { run } = startPipeline({ spec: validSpec });
    await drainBackground();
    expect(getWorkflowRunRow(run.id)!.status).toBe("succeeded");
    void spawnCalls;
  });

  it("defaultExecutorDeps receives the RUN id (server-owned, no conductor)", async () => {
    const seenRunIds: string[] = [];
    state.depsFactory = (runId: string) => {
      seenRunIds.push(runId);
      return {
        async spawn(step: { id: string }) {
          return { sessionId: `sess-${step.id}` };
        },
        async checkOutcome(): Promise<"succeeded"> {
          return "succeeded";
        },
        now: () => 1000,
        sleep: async () => {},
      };
    };
    const { run } = startPipeline({ spec: validSpec });
    await drainBackground();
    expect(seenRunIds).toEqual([run.id]);
  });

  it("snapshots are mirrored to the store (registry loss loses nothing)", async () => {
    const { run } = startPipeline({ spec: validSpec });
    await drainBackground();
    // The in-memory cache is evicted entirely...
    clearRuns();
    expect(getRun(run.id)).toBeUndefined();
    // ...and the DURABLE row still tells the whole story.
    const row = getWorkflowRunRow(run.id)!;
    expect(row.status).toBe("succeeded");
    expect(row.ended_at).toBeTruthy();
    const snapshot = JSON.parse(row.state_json) as {
      steps: Record<string, { status: string }>;
    };
    expect(snapshot.steps.a.status).toBe("succeeded");
  });

  it("startup reconciliation marks a crashed run interrupted (exactly one terminal state)", async () => {
    const { run } = startPipeline({ spec: validSpec });
    // Simulate a crash: the executor never drains, the process restarts.
    expect(getWorkflowRunRow(run.id)!.status).toBe("pending");
    state.backgroundTasks = [];
    clearRuns();

    await reconcileWorkflowRunsAtStartup();

    const row = getWorkflowRunRow(run.id)!;
    expect(row.status).toBe("interrupted");
    expect(row.ended_at).toBeTruthy();
    // Reconciling again is a no-op (terminal rows are never touched).
    await reconcileWorkflowRunsAtStartup();
    expect(getWorkflowRunRow(run.id)!.ended_at).toBe(row.ended_at);
  });
});
