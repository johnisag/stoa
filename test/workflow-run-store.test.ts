/**
 * Durable workflow run store — SQLite truth for runs (migration 88). Over a
 * real in-memory DB: insert, the one-statement snapshot mirror (status frozen
 * + ended_at only on the FIRST terminal status), bounded newest-first list
 * pages with nextOffset, idempotency-key lookup, and the startup reconciliation
 * statement (non-terminal → interrupted exactly once). Plus the pure engine
 * additions: a canceled step derives a canceled run, and cancelRun is terminal.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const state = vi.hoisted(() => ({ db: null as unknown }));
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

import { initRun, cancelRun, deriveRunStatus } from "@/lib/pipeline/engine";
import {
  insertWorkflowRun,
  mirrorWorkflowRunSnapshot,
  getWorkflowRunRow,
  getWorkflowRunByIdempotencyKey,
  listWorkflowRunRows,
  workflowRunRowToView,
  reconcileInterruptedWorkflowRows,
} from "@/lib/pipeline/run-store";
import { putRun, getRun, clearRuns } from "@/lib/pipeline/registry";
import { WORKFLOW_STEP_STATUSES } from "@/lib/pipeline/run-contract";
import type { PipelineSpec } from "@/lib/pipeline/types";

function db() {
  return state.db as InstanceType<typeof Database>;
}

const spec: PipelineSpec = {
  name: "store-spec",
  workingDirectory: "/repo",
  steps: [
    { id: "a", agent: "claude", task: "a" },
    { id: "b", agent: "claude", task: "b", dependsOn: ["a"] },
  ],
};

function insertPending(id: string, opts: { key?: string } = {}) {
  const initial = initRun(spec, { id, now: 1000 });
  insertWorkflowRun({
    id,
    definition_id: null,
    definition_revision: null,
    name: spec.name,
    spec_json: JSON.stringify(spec),
    state_json: JSON.stringify(initial),
    status: initial.status,
    idempotency_key: opts.key ?? null,
    createdAtIso: new Date(1000).toISOString(),
    updatedAtIso: new Date(1000).toISOString(),
  });
  return initial;
}

beforeAll(() => {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  state.db = d;
});

beforeEach(() => {
  db().exec("DELETE FROM workflow_runs;");
  clearRuns();
});

describe("workflow run store", () => {
  it("inserts and reads a run row (view carries lineage + ISO timestamps)", () => {
    const initial = insertPending("r1");
    const row = getWorkflowRunRow("r1");
    expect(row?.status).toBe("pending");
    const view = workflowRunRowToView(row!);
    expect(view.id).toBe("r1");
    expect(view.status).toBe("pending");
    expect(view.steps.a.status).toBe("pending");
    expect(view.spec).toEqual(spec);
    expect(view.createdAtIso).toBe(new Date(1000).toISOString());
    expect(view.endedAtIso).toBeNull();
    expect(view.definitionId).toBeNull();
    void initial;
  });

  it("finds a run by idempotency key", () => {
    insertPending("r1", { key: "k-1" });
    expect(getWorkflowRunByIdempotencyKey("k-1")?.id).toBe("r1");
    expect(getWorkflowRunByIdempotencyKey("k-other")).toBeUndefined();
  });

  it("mirrors a snapshot in one statement and stamps ended_at only on the FIRST terminal status", () => {
    insertPending("r1");
    const run1 = initRun(spec, { id: "r1", now: 2000 });
    mirrorWorkflowRunSnapshot(run1, {
      status: "running",
      nowIso: new Date(2000).toISOString(),
    });
    let row = getWorkflowRunRow("r1")!;
    expect(row.status).toBe("running");
    expect(row.ended_at).toBeNull();
    expect(JSON.parse(row.state_json)).not.toHaveProperty("spec");
    expect(workflowRunRowToView(row).spec).toEqual(spec);

    // Non-terminal mirror does not write ended_at.
    mirrorWorkflowRunSnapshot(run1, {
      status: "running",
      nowIso: new Date(3000).toISOString(),
    });
    expect(getWorkflowRunRow("r1")!.ended_at).toBeNull();

    // First terminal status writes ended_at...
    mirrorWorkflowRunSnapshot(run1, {
      status: "succeeded",
      nowIso: new Date(4000).toISOString(),
    });
    row = getWorkflowRunRow("r1")!;
    expect(row.status).toBe("succeeded");
    expect(row.ended_at).toBe(new Date(4000).toISOString());

    // ...and a DIFFERENT terminal status can never overwrite a settled row.
    mirrorWorkflowRunSnapshot(run1, {
      status: "canceled",
      nowIso: new Date(5000).toISOString(),
    });
    row = getWorkflowRowAfterLaterMirror();
    expect(row.status).toBe("succeeded");
    expect(row.ended_at).toBe(new Date(4000).toISOString());
    // updated_at still tracks the mirror (state freshness).
    expect(row.updated_at).toBe(new Date(5000).toISOString());
  });

  function getWorkflowRowAfterLaterMirror() {
    return getWorkflowRunRow("r1")!;
  }

  it("lists bounded pages newest-first with nextOffset (no spec_json in list rows)", () => {
    for (let i = 0; i < 5; i++) {
      const initial = initRun(spec, { id: `r${i}`, now: 1000 + i });
      insertWorkflowRun({
        id: `r${i}`,
        definition_id: null,
        definition_revision: null,
        name: spec.name,
        spec_json: JSON.stringify(spec),
        state_json: JSON.stringify(initial),
        status: "pending",
        idempotency_key: null,
        // Newest first = descending created_at; r4 is newest.
        createdAtIso: new Date(1000 + i * 1000).toISOString(),
        updatedAtIso: new Date(1000 + i * 1000).toISOString(),
      });
    }
    const page1 = listWorkflowRunRows(2, 0);
    expect(page1.rows.map((r) => r.id)).toEqual(["r4", "r3"]);
    expect(page1.nextOffset).toBe(2);
    const page3 = listWorkflowRunRows(2, 4);
    expect(page3.rows.map((r) => r.id)).toEqual(["r0"]);
    expect(page3.nextOffset).toBeNull(); // last page
    // List rows stay bounded: they never carry the immutable spec copy.
    expect("spec_json" in page1.rows[0]).toBe(false);
  });

  it("reconciliation turns every non-terminal row interrupted (exactly once, terminal untouched)", () => {
    insertPending("r1");
    insertPending("r2");
    insertPending("r3");
    mirrorWorkflowRunSnapshot(initRun(spec, { id: "r3", now: 1000 }), {
      status: "succeeded",
      nowIso: new Date(2000).toISOString(),
    });

    const reconciled = reconcileInterruptedWorkflowRows(
      new Date(9000).toISOString()
    );
    expect(reconciled.map((r) => r.runId).sort()).toEqual(["r1", "r2"]);
    expect(getWorkflowRunRow("r1")!.status).toBe("interrupted");
    expect(getWorkflowRunRow("r1")!.ended_at).toBe(
      new Date(9000).toISOString()
    );
    expect(getWorkflowRunRow("r3")!.status).toBe("succeeded");
    expect(getWorkflowRunRow("r3")!.ended_at).toBe(
      new Date(2000).toISOString()
    );

    // A second reconciliation pass is a no-op (no non-terminal rows left).
    expect(
      reconcileInterruptedWorkflowRows(new Date(9999).toISOString())
    ).toEqual([]);
    expect(getWorkflowRunRow("r1")!.ended_at).toBe(
      new Date(9000).toISOString()
    );
  });

  it("reconciliation collects the exact worker session ids from the snapshot", () => {
    insertPending("r1");
    const run = initRun(spec, { id: "r1", now: 1000 });
    const launched = JSON.parse(JSON.stringify(run));
    launched.steps.a = {
      ...launched.steps.a,
      status: "running",
      sessionId: "sess-a",
    };
    mirrorWorkflowRunSnapshot(launched, {
      status: "running",
      nowIso: new Date(2000).toISOString(),
    });
    const reconciled = reconcileInterruptedWorkflowRows(
      new Date(9000).toISOString()
    );
    expect(reconciled).toEqual([{ runId: "r1", sessionIds: ["sess-a"] }]);
  });

  it("a simulated restart: row survives registry loss and reads back interrupted", () => {
    insertPending("r1", { key: "k-restart" });
    mirrorWorkflowRunSnapshot(initRun(spec, { id: "r1", now: 1000 }), {
      status: "running",
      nowIso: new Date(2000).toISOString(),
    });
    putRun(workflowRunRowToView(getWorkflowRunRow("r1")!));

    // Registry loss (cache is only a cache — SQLite still has the truth).
    clearRuns();
    expect(getRun("r1")).toBeUndefined();
    expect(getWorkflowRunRow("r1")!.status).toBe("running");

    // Restart reconciliation.
    reconcileInterruptedWorkflowRows(new Date(9000).toISOString());
    const view = workflowRunRowToView(getWorkflowRunRow("r1")!);
    expect(view.status).toBe("interrupted");
    // The pre-restart step evidence stays inspectable.
    expect(view.steps.a.status).toBe("pending");
  });
});

describe("engine: canceled + interrupted statuses", () => {
  it("adds canceled to the step status contract", () => {
    expect(WORKFLOW_STEP_STATUSES).toContain("canceled");
  });

  it("any canceled step derives a canceled run (mixed with succeeded too)", () => {
    const run = initRun(spec, { id: "r", now: 1000 });
    const canceled = cancelRun(run, 2000, "operator cancel");
    expect(canceled.status).toBe("canceled");
    expect(deriveRunStatus(canceled.steps)).toBe("canceled");
    expect(canceled.endedAt).toBe(2000);
    expect(canceled.steps.a.status).toBe("canceled");
    expect(canceled.steps.b.status).toBe("canceled");

    // Mixed: one succeeded then cancel → still canceled (cancellation wins).
    const mixed = {
      ...canceled,
      steps: {
        ...canceled.steps,
        a: { ...canceled.steps.a, status: "succeeded" as const },
      },
    };
    expect(deriveRunStatus(mixed.steps)).toBe("canceled");
  });

  it("cancelRun keeps terminal steps and is idempotent", () => {
    const run = initRun(spec, { id: "r", now: 1000 });
    const withSuccess = {
      ...run,
      steps: {
        ...run.steps,
        a: { ...run.steps.a, status: "succeeded" as const, endedAt: 1500 },
      },
    };
    const once = cancelRun(withSuccess, 2000);
    expect(once.steps.a.status).toBe("succeeded");
    expect(once.steps.b.status).toBe("canceled");
    const twice = cancelRun(once, 3000);
    expect(twice.steps.b.endedAt).toBe(2000); // untouched by the second cancel
    expect(twice.status).toBe("canceled");
  });
});
