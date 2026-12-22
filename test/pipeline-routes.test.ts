/**
 * Pipeline + saved-workflow routes (V3-05 contract the UI codes against).
 * Real in-memory SQLite; the executor deps are faked so a Start completes
 * instantly without any real worker. Locks: list pagination (default 50, max
 * 100, nextOffset), detail/cancel 404, idempotent cancel, admin gate on
 * mutations, Start shapes A/B with their exact status codes (201/200/400/404/
 * 409/422), and the saved-workflow PATCH conflict shape.
 */
import { describe, it, expect, vi, beforeEach, beforeAll } from "vitest";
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
vi.mock("@/lib/async-operations", () => ({
  runInBackground: (task: () => Promise<void>) => {
    void task();
  },
}));
vi.mock("@/lib/pipeline/default-deps", () => ({
  defaultExecutorDeps: () => ({
    async spawn(step: { id: string }) {
      return { sessionId: `sess-${step.id}` };
    },
    async checkOutcome(): Promise<"succeeded"> {
      return "succeeded";
    },
    now: () => 1000,
    sleep: async () => {},
  }),
}));

import { GET as listRuns, POST as startRun } from "@/app/api/pipelines/route";
import { GET as getRunRoute } from "@/app/api/pipelines/[id]/route";
import { POST as cancelRunRoute } from "@/app/api/pipelines/[id]/cancel/route";
import { POST as createWorkflowRoute } from "@/app/api/saved-workflows/route";
import { PATCH as patchWorkflowRoute } from "@/app/api/saved-workflows/[id]/route";
import { initRun } from "@/lib/pipeline/engine";
import { insertWorkflowRun, getWorkflowRunRow } from "@/lib/pipeline/run-store";
import { createSavedWorkflow } from "@/lib/saved-workflows";
import {
  DEFAULT_EXECUTION_DEFAULTS,
  withAgentCount,
} from "@/lib/pipeline/run-contract";
import type { PipelineSpec } from "@/lib/pipeline/types";
import type { BuilderDoc, SavedWorkflow } from "@/lib/pipeline/builder-model";
import type { NextRequest } from "next/server";

function db() {
  return state.db as InstanceType<typeof Database>;
}

function req(
  path: string,
  opts: { method?: string; body?: unknown; scope?: string } = {}
): NextRequest {
  return new Request(`http://localhost:3011${path}`, {
    method: opts.method ?? "GET",
    headers: {
      "content-type": "application/json",
      "x-stoa-scope": opts.scope ?? "admin",
    },
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  }) as unknown as NextRequest;
}

const spec: PipelineSpec = {
  name: "route-spec",
  workingDirectory: "/repo",
  steps: [{ id: "a", agent: "claude", task: "t" }],
};

function seedRun(id: string, createdAtMs: number, status = "pending"): void {
  const initial = initRun(spec, { id, now: createdAtMs });
  insertWorkflowRun({
    id,
    definition_id: null,
    definition_revision: null,
    name: spec.name,
    spec_json: JSON.stringify(spec),
    state_json: JSON.stringify(initial),
    status,
    idempotency_key: null,
    createdAtIso: new Date(createdAtMs).toISOString(),
    updatedAtIso: new Date(createdAtMs).toISOString(),
  });
}

beforeAll(() => {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  state.db = d;
});

beforeEach(() => {
  db().exec("DELETE FROM workflow_runs;");
  db().exec("DELETE FROM saved_workflows;");
});

describe("GET /api/pipelines (list)", () => {
  it("defaults to 50 rows with nextOffset (newest first, no snapshots)", async () => {
    for (let i = 0; i < 55; i++) seedRun(`r${i}`, 1000 + i * 1000);
    const res = await listRuns(req("/api/pipelines"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      runs: Array<{ id: string; steps: Record<string, number> }>;
      nextOffset: number | null;
    };
    expect(body.runs).toHaveLength(50);
    expect(body.nextOffset).toBe(50);
    // Newest first: the last-seeded run leads.
    expect(body.runs[0].id).toBe("r54");
    // Summaries carry step counts, not the raw snapshot/spec.
    expect(body.runs[0].steps).toEqual({
      pending: 1,
      running: 0,
      succeeded: 0,
      failed: 0,
      skipped: 0,
      canceled: 0,
    });
    expect("spec" in body.runs[0]).toBe(false);
  });

  it("clamps limit to 100 and pages to a null nextOffset on the last page", async () => {
    for (let i = 0; i < 110; i++) seedRun(`n${i}`, 1000 + i * 1000);
    const res1 = await listRuns(req("/api/pipelines?limit=500"));
    const body1 = (await res1.json()) as {
      runs: unknown[];
      nextOffset: number | null;
    };
    expect(body1.runs).toHaveLength(100);
    expect(body1.nextOffset).toBe(100);

    const res2 = await listRuns(req("/api/pipelines?limit=50&offset=100"));
    const body2 = (await res2.json()) as {
      runs: unknown[];
      nextOffset: number | null;
    };
    expect(body2.runs).toHaveLength(10);
    expect(body2.nextOffset).toBeNull();
  });
});

describe("GET /api/pipelines/[id] and POST .../cancel", () => {
  it("returns the full run view, 404 on an unknown id", async () => {
    seedRun("detail-1", 1000, "running");
    const ok = await getRunRoute(req("/api/pipelines/detail-1"), {
      params: Promise.resolve({ id: "detail-1" }),
    } as never);
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as {
      run: { id: string; spec: PipelineSpec };
    };
    expect(body.run.id).toBe("detail-1");
    expect(body.run.spec.name).toBe("route-spec");

    const missing = await getRunRoute(req("/api/pipelines/ghost"), {
      params: Promise.resolve({ id: "ghost" }),
    } as never);
    expect(missing.status).toBe(404);
  });

  it("cancel settles a non-terminal run and is idempotent; 404 unknown", async () => {
    seedRun("cancel-1", 1000, "running");
    const first = await cancelRunRoute(
      req("/api/pipelines/cancel-1/cancel", { method: "POST" }),
      {
        params: Promise.resolve({ id: "cancel-1" }),
      } as never
    );
    expect(first.status).toBe(200);
    const body1 = (await first.json()) as {
      run: { status: string; endedAtIso: string | null };
    };
    expect(body1.run.status).toBe("canceled");

    const second = await cancelRunRoute(
      req("/api/pipelines/cancel-1/cancel", { method: "POST" }),
      {
        params: Promise.resolve({ id: "cancel-1" }),
      } as never
    );
    expect(second.status).toBe(200);
    const body2 = (await second.json()) as typeof body1;
    expect(body2.run.status).toBe("canceled");
    expect(body2.run.endedAtIso).toBe(body1.run.endedAtIso);

    const missing = await cancelRunRoute(
      req("/api/pipelines/ghost/cancel", { method: "POST" }),
      { params: Promise.resolve({ id: "ghost" }) } as never
    );
    expect(missing.status).toBe(404);
  });

  it("mutations require the admin scope (observer gets 403)", async () => {
    const res = await cancelRunRoute(
      req("/api/pipelines/x/cancel", { method: "POST", scope: "observer" }),
      { params: Promise.resolve({ id: "x" }) } as never
    );
    expect(res.status).toBe(403);
    const wf = await createWorkflowRoute(
      req("/api/saved-workflows", {
        method: "POST",
        scope: "observer",
        body: {},
      })
    );
    expect(wf.status).toBe(403);
  });
});

describe("POST /api/pipelines (Start shapes)", () => {
  it("shape B: a raw spec starts without a conductor (201)", async () => {
    const res = await startRun(
      req("/api/pipelines", { method: "POST", body: { spec } })
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      run: {
        id: string;
        status: string;
        definitionId: string | null;
      };
    };
    // The INITIAL (pending) snapshot is returned; the fake executor settles it
    // in the background.
    expect(body.run.status).toBe("pending");
    expect(body.run.definitionId).toBeNull();
    while (
      !["succeeded", "failed", "partial", "canceled", "interrupted"].includes(
        getWorkflowRunRow(body.run.id)!.status
      )
    ) {
      await new Promise((r) => setTimeout(r, 2));
    }
    expect(getWorkflowRunRow(body.run.id)!.status).toBe("succeeded");
  });

  it("shape B: malformed body, invalid spec, and unknown conductor are 400", async () => {
    expect(
      (await startRun(req("/api/pipelines", { method: "POST", body: {} })))
        .status
    ).toBe(400);
    expect(
      (
        await startRun(
          req("/api/pipelines", {
            method: "POST",
            body: { spec: { ...spec, steps: [] } },
          })
        )
      ).status
    ).toBe(400);
    expect(
      (
        await startRun(
          req("/api/pipelines", {
            method: "POST",
            body: { spec, conductorSessionId: "ghost" },
          })
        )
      ).status
    ).toBe(400);
  });

  it("shape B: an idempotent replay returns 200 with the SAME run", async () => {
    const first = await startRun(
      req("/api/pipelines", {
        method: "POST",
        body: { spec, idempotencyKey: "api-k1" },
      })
    );
    expect(first.status).toBe(201);
    const run1 = (await first.json()) as { run: { id: string } };
    const replay = await startRun(
      req("/api/pipelines", {
        method: "POST",
        body: { spec, idempotencyKey: "api-k1" },
      })
    );
    expect(replay.status).toBe(200);
    const run2 = (await replay.json()) as { run: { id: string } };
    expect(run2.run.id).toBe(run1.run.id);
    // Same key, different target → 409.
    const conflict = await startRun(
      req("/api/pipelines", {
        method: "POST",
        body: { spec: { ...spec, name: "other" }, idempotencyKey: "api-k1" },
      })
    );
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as { code?: string };
    expect(conflictBody.code).toBe("IDEMPOTENCY_CONFLICT");
  });

  function validDoc(): BuilderDoc {
    return {
      name: "route wf",
      workingDirectory: "/repo",
      nodes: [{ step: { id: "a", agent: "claude", task: "t" }, x: 0, y: 0 }],
      notes: [],
    };
  }

  it("shape A: starts a saved revision pinned to its lineage (201)", async () => {
    const created = createSavedWorkflow({
      name: "route wf",
      doc: validDoc(),
      executionDefaults: withAgentCount(DEFAULT_EXECUTION_DEFAULTS, 3),
    });
    const res = await startRun(
      req("/api/pipelines", {
        method: "POST",
        body: { workflowId: created.id, revision: created.revision },
      })
    );
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      run: { definitionId: string | null; definitionRevision: number | null };
    };
    expect(body.run.definitionId).toBe(created.id);
    expect(body.run.definitionRevision).toBe(1);
  });

  it("shape A: unknown workflow 404, stale revision 409 REVISION_CONFLICT", async () => {
    const missing = await startRun(
      req("/api/pipelines", {
        method: "POST",
        body: { workflowId: "ghost", revision: 1 },
      })
    );
    expect(missing.status).toBe(404);

    const created = createSavedWorkflow({ name: "wf2", doc: validDoc() });
    // The workflow moves to revision 2 (a material change).
    const patched = await patchWorkflowRoute(
      req(`/api/saved-workflows/${created.id}`, {
        method: "PATCH",
        body: {
          name: "wf2-renamed",
          doc: validDoc(),
          revision: created.revision,
        },
      }),
      { params: Promise.resolve({ id: created.id }) } as never
    );
    expect(patched.status).toBe(200);
    const patchedBody = (await patched.json()) as {
      workflow: Pick<SavedWorkflow, "revision">;
    };
    expect(patchedBody.workflow.revision).toBe(2);

    // Starting the STALE revision 1 is a 409 with the current revision echoed.
    const conflict = await startRun(
      req("/api/pipelines", {
        method: "POST",
        body: { workflowId: created.id, revision: 1 },
      })
    );
    expect(conflict.status).toBe(409);
    const conflictBody = (await conflict.json()) as {
      code: string;
      current: { revision: number };
    };
    expect(conflictBody.code).toBe("REVISION_CONFLICT");
    expect(conflictBody.current.revision).toBe(2);
  });

  it("shape A: an unexecutable saved doc is 422 INVALID_WORKFLOW", async () => {
    // Insert an invalid doc directly (bypassing the validating service) to
    // simulate a legacy/corrupt row, then Start must refuse it.
    db()
      .prepare(
        `INSERT INTO saved_workflows (id, name, builder_doc, revision) VALUES (?, ?, ?, 1)`
      )
      .run(
        "broken-wf",
        "Broken",
        JSON.stringify({
          name: "broken",
          workingDirectory: "/repo",
          nodes: [],
          notes: [],
        })
      );
    const res = await startRun(
      req("/api/pipelines", {
        method: "POST",
        body: { workflowId: "broken-wf", revision: 1 },
      })
    );
    expect(res.status).toBe(422);
    const body = (await res.json()) as { code: string; errors: unknown[] };
    expect(body.code).toBe("INVALID_WORKFLOW");
    expect(body.errors.length).toBeGreaterThan(0);
  });
});
