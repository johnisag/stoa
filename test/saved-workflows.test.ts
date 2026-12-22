/**
 * Saved workflows service: schema + queries round-trip over a real in-memory
 * SQLite (real schema + migrations + queries, getDb() mocked to point at it).
 * Locks create/list/get/delete, the BuilderDoc (incl. canvas positions) JSON
 * round-trip, ordering, history snapshots, the corrupt-row fallback — AND the
 * V3-05 revision contract: optimistic-revision save (409 without lost
 * writes), material vs non-material revision bumps, graph validation
 * (INVALID_WORKFLOW), and legacy rows reading back revision 1 + defaults.
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import { createSchema } from "@/lib/db/schema";
import { runMigrations } from "@/lib/db/migrations";

const state = vi.hoisted(() => ({ db: null as unknown }));
// Override BOTH getDb AND the `db` proxy: the service uses the `db` proxy, whose
// internal getDb() call is the module-local one (not the export), so mocking only
// getDb would leave the service writing to the real database. A live getter keeps
// `db` pointed at the in-memory instance created in beforeAll.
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

import {
  createSavedWorkflow,
  listSavedWorkflows,
  getSavedWorkflow,
  updateSavedWorkflow,
  deleteSavedWorkflow,
  parseExecutionDefaults,
  parseSourceManifestInput,
  SavedWorkflowValidationError,
} from "@/lib/saved-workflows";
import type { BuilderDoc, BuilderNode } from "@/lib/pipeline/builder-model";
import { computeSpecManifestDigest } from "@/lib/pipeline/spec-hash";
import {
  DEFAULT_EXECUTION_DEFAULTS,
  withAgentCount,
  type WorkflowExecutionDefaults,
} from "@/lib/pipeline/run-contract";

/** The default profiles with the given agent count. */
function defaults(agentCount: number): WorkflowExecutionDefaults {
  return withAgentCount(DEFAULT_EXECUTION_DEFAULTS, agentCount);
}

function db() {
  return state.db as InstanceType<typeof Database>;
}

const nodeA: BuilderNode = {
  step: { id: "a", agent: "claude", task: "do a" },
  x: 16,
  y: 16,
};
const nodeB: BuilderNode = {
  step: { id: "b", agent: "claude", task: "do b", dependsOn: ["a"] },
  x: 226,
  y: 16,
};

const doc = (over: Partial<BuilderDoc> = {}): BuilderDoc => ({
  name: "wf",
  workingDirectory: "/repo",
  nodes: [structuredClone(nodeA), structuredClone(nodeB)],
  notes: [],
  ...over,
});

/** Update with the workflow's CURRENT revision unless overridden. */
function save(
  id: string,
  input: {
    name?: string;
    doc?: BuilderDoc;
    revision?: number;
    executionDefaults?: WorkflowExecutionDefaults;
    sourceManifest?: Parameters<
      typeof updateSavedWorkflow
    >[1]["sourceManifest"];
  }
) {
  const current = getSavedWorkflow(id);
  return updateSavedWorkflow(id, {
    name: input.name ?? current?.name ?? "wf",
    doc: input.doc ?? current?.doc ?? doc(),
    revision: input.revision ?? current?.revision ?? 1,
    executionDefaults:
      input.executionDefaults ?? current?.executionDefaults ?? undefined,
    sourceManifest: input.sourceManifest ?? current?.sourceManifest ?? null,
  });
}

beforeAll(() => {
  const d = new Database(":memory:");
  createSchema(d);
  runMigrations(d);
  state.db = d;
});

beforeEach(() => {
  db().exec("DELETE FROM saved_workflows;");
});

describe("saved-workflows service", () => {
  it("creates and reads back a workflow with its doc + positions intact", () => {
    const created = createSavedWorkflow({ name: "My flow", doc: doc() });
    expect(created.id).toBeTruthy();
    expect(created.name).toBe("My flow");
    expect(created.createdAt).toBeTruthy();

    const got = getSavedWorkflow(created.id);
    expect(got?.doc.nodes).toHaveLength(2);
    expect(got?.doc.nodes[1]).toMatchObject({ x: 226, y: 16 });
    expect(got?.doc.nodes[1].step.dependsOn).toEqual(["a"]);
  });

  it("creates at revision 1 with default execution defaults", () => {
    const created = createSavedWorkflow({ name: "v1", doc: doc() });
    expect(created.revision).toBe(1);
    expect(created.executionDefaults).toEqual(defaults(4));
    // An explicit agentCount is honored, with the default profiles kept.
    const counted = createSavedWorkflow({
      name: "v2",
      doc: doc(),
      executionDefaults: defaults(12),
    });
    expect(counted.executionDefaults).toEqual(defaults(12));
  });

  it("rejects saving an INVALID graph (INVALID_WORKFLOW with bounded errors)", () => {
    const cyclic = doc({
      nodes: [
        {
          step: { id: "a", agent: "claude", task: "a", dependsOn: ["b"] },
          x: 0,
          y: 0,
        },
        {
          step: { id: "b", agent: "claude", task: "b", dependsOn: ["a"] },
          x: 10,
          y: 0,
        },
      ],
    });
    expect(() => createSavedWorkflow({ name: "bad", doc: cyclic })).toThrow(
      SavedWorkflowValidationError
    );
    // A direct caller gets the same fence on update.
    const created = createSavedWorkflow({ name: "ok", doc: doc() });
    const badDoc = doc({
      nodes: [{ step: { id: "x", agent: "claude", task: "" }, x: 0, y: 0 }],
    });
    const result = updateSavedWorkflow(created.id, {
      name: "ok",
      doc: badDoc,
      revision: created.revision,
    });
    expect(result).toMatchObject({ ok: false, error: "invalid_workflow" });
    if (!result.ok && result.error === "invalid_workflow") {
      expect(result.errors.length).toBeGreaterThan(0);
      expect(result.errors[0].message).toMatch(/task/);
    }
    // Nothing was written.
    expect(getSavedWorkflow(created.id)?.doc.nodes).toHaveLength(2);
  });

  it("trims a padded name and rejects a whitespace-only one", () => {
    // A padded name is stored trimmed (not verbatim).
    const created = createSavedWorkflow({ name: "  Spaced  ", doc: doc() });
    expect(created.name).toBe("Spaced");
    expect(getSavedWorkflow(created.id)?.name).toBe("Spaced");
    // A whitespace-only name is rejected rather than persisted as blank.
    expect(() => createSavedWorkflow({ name: "   ", doc: doc() })).toThrow(
      /name is required/i
    );
    // update also trims, and rejects a whitespace-only name (symmetric w/ create).
    const up = save(created.id, { name: "  Renamed  " });
    expect(up.ok && up.workflow.name).toBe("Renamed");
    expect(() =>
      updateSavedWorkflow(created.id, {
        name: "   ",
        doc: doc(),
        revision: getSavedWorkflow(created.id)!.revision,
      })
    ).toThrow(/name is required/i);
  });

  it("lists newest-first", () => {
    const first = createSavedWorkflow({ name: "first", doc: doc() });
    // Bump updated_at so ordering is deterministic regardless of insert timing.
    db()
      .prepare(
        `UPDATE saved_workflows SET updated_at = datetime('now','-1 hour') WHERE id = ?`
      )
      .run(first.id);
    const second = createSavedWorkflow({ name: "second", doc: doc() });
    expect(listSavedWorkflows().map((w) => w.id)).toEqual([
      second.id,
      first.id,
    ]);
  });

  it("updates name + doc under the current revision", () => {
    const created = createSavedWorkflow({ name: "old", doc: doc() });
    const result = updateSavedWorkflow(created.id, {
      name: "new",
      doc: doc({ nodes: [structuredClone(nodeA)] }),
      revision: created.revision,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.workflow.name).toBe("new");
      expect(result.workflow.doc.nodes).toHaveLength(1);
    }
    expect(getSavedWorkflow(created.id)?.name).toBe("new");
  });

  it("update reports not_found for a missing id", () => {
    expect(
      updateSavedWorkflow("ghost", { name: "x", doc: doc(), revision: 1 })
    ).toMatchObject({ ok: false, error: "not_found" });
  });

  it("deletes and reports whether a row was removed", () => {
    const created = createSavedWorkflow({ name: "tmp", doc: doc() });
    expect(deleteSavedWorkflow(created.id)).toBe(true);
    expect(getSavedWorkflow(created.id)).toBeUndefined();
    expect(deleteSavedWorkflow(created.id)).toBe(false);
  });

  it("falls back to an empty doc (keeping the name) on a corrupt row", () => {
    db()
      .prepare(
        `INSERT INTO saved_workflows (id, name, builder_doc) VALUES (?, ?, ?)`
      )
      .run("corrupt", "Broken", "{ not json");
    const got = getSavedWorkflow("corrupt");
    expect(got?.name).toBe("Broken");
    expect(got?.doc.nodes).toEqual([]);
    // Legacy rows (pre-88 columns) read back revision 1 + default defaults.
    expect(got?.revision).toBe(1);
    expect(got?.executionDefaults).toEqual(defaults(4));
  });
});

describe("saved-workflow history", () => {
  it("creates a workflow with an empty history", () => {
    const created = createSavedWorkflow({ name: "fresh", doc: doc() });
    expect(created.history).toEqual([]);
    expect(getSavedWorkflow(created.id)?.history).toEqual([]);
  });

  it("appends a history snapshot on update", () => {
    const created = createSavedWorkflow({
      name: "v1",
      doc: doc({ name: "v1" }),
    });
    const updated = save(created.id, {
      name: "v2",
      doc: doc({ name: "v2" }),
    });
    expect(updated.ok && updated.workflow.history).toHaveLength(1);
    if (updated.ok) {
      expect(updated.workflow.history[0].doc.name).toBe("v1");
      expect(updated.workflow.history[0].name).toBe("2 steps");
      expect(updated.workflow.history[0].id).toBeTruthy();
      expect(updated.workflow.history[0].createdAt).toBeTruthy();
    }

    const updated2 = save(created.id, {
      name: "v3",
      doc: doc({ name: "v3" }),
    });
    expect(updated2.ok && updated2.workflow.history).toHaveLength(2);
    if (updated2.ok) {
      expect(updated2.workflow.history[0].doc.name).toBe("v2");
      expect(updated2.workflow.history[1].doc.name).toBe("v1");
    }
  });

  it("caps history at 10 snapshots (newest first)", () => {
    const created = createSavedWorkflow({
      name: "base",
      doc: doc({ name: "base" }),
    });
    for (let i = 1; i <= 11; i++) {
      const result = save(created.id, {
        name: `v${i}`,
        doc: doc({ name: `v${i}` }),
      });
      expect(result.ok).toBe(true);
    }
    const got = getSavedWorkflow(created.id);
    expect(got?.history).toHaveLength(10);
    // 11 updates produce snapshots of v10 down to v1 (the base doc is evicted).
    expect(got?.history[0].doc.name).toBe("v10");
    expect(got?.history[9].doc.name).toBe("v1");
  });

  it("tolerates corrupt history JSON and falls back to an empty history", () => {
    const created = createSavedWorkflow({ name: "clean", doc: doc() });
    db()
      .prepare(`UPDATE saved_workflows SET history = ? WHERE id = ?`)
      .run("{ not json", created.id);
    const got = getSavedWorkflow(created.id);
    expect(got?.history).toEqual([]);
  });

  it("tolerates a malformed history entry and falls back to an empty history", () => {
    const created = createSavedWorkflow({ name: "clean", doc: doc() });
    db()
      .prepare(`UPDATE saved_workflows SET history = ? WHERE id = ?`)
      .run(
        JSON.stringify([
          { id: "only-id", name: 123, createdAt: "now", doc: doc() },
        ]),
        created.id
      );
    const got = getSavedWorkflow(created.id);
    expect(got?.history).toEqual([]);
  });

  it("labels a history snapshot with its step (and note) count", () => {
    const created = createSavedWorkflow({
      name: "v1",
      doc: doc({
        name: "v1",
        nodes: [{ step: { id: "a", agent: "claude", task: "t" }, x: 0, y: 0 }],
        notes: [{ id: "n1", text: "hi", x: 0, y: 0 }],
      }),
    });
    const updated = save(created.id, {
      name: "v2",
      doc: doc({ name: "v2" }),
    });
    expect(updated.ok && updated.workflow.history[0].name).toBe(
      "1 step, 1 note"
    );
  });

  it("tolerates a valid-JSON non-array history and falls back to empty", () => {
    const created = createSavedWorkflow({ name: "clean", doc: doc() });
    db()
      .prepare(`UPDATE saved_workflows SET history = ? WHERE id = ?`)
      .run(JSON.stringify({ not: "an array" }), created.id);
    expect(getSavedWorkflow(created.id)?.history).toEqual([]);
  });
});

describe("saved-workflow revisions (WF-032/033)", () => {
  it("a MATERIAL graph change increments the revision", () => {
    const created = createSavedWorkflow({ name: "wf", doc: doc() });
    // A step's prompt changed → the executable spec changed.
    const result = save(created.id, {
      doc: doc({
        nodes: [
          structuredClone(nodeA),
          {
            step: { ...structuredClone(nodeB).step, task: "do b differently" },
            x: 226,
            y: 16,
          },
        ],
      }),
    });
    expect(result.ok && result.workflow.revision).toBe(2);
  });

  it("a name change is material; canvas-only moves and note edits are NOT", () => {
    const created = createSavedWorkflow({ name: "wf", doc: doc() });
    // Name-only change → revision 2.
    const renamed = save(created.id, { name: "renamed" });
    expect(renamed.ok && renamed.workflow.revision).toBe(2);

    // Move a node + edit a note: the executable spec is unchanged → same rev.
    const moved = doc({
      nodes: [
        { step: structuredClone(nodeA).step, x: 999, y: 888 },
        structuredClone(nodeB),
      ],
      notes: [{ id: "n1", text: "edited", x: 5, y: 5 }],
    });
    const movedResult = save(created.id, { doc: moved });
    expect(movedResult.ok && movedResult.workflow.revision).toBe(2);

    // But changing the node's TASK is material again → revision 3.
    const taskChanged = doc({
      nodes: [
        {
          step: { ...structuredClone(nodeA).step, task: "do a better" },
          x: 999,
          y: 888,
        },
        structuredClone(nodeB),
      ],
      notes: [{ id: "n1", text: "edited", x: 5, y: 5 }],
    });
    const taskResult = save(created.id, { doc: taskChanged });
    expect(taskResult.ok && taskResult.workflow.revision).toBe(3);
  });

  it("an executionDefaults change is material", () => {
    const created = createSavedWorkflow({ name: "wf", doc: doc() });
    const result = save(created.id, { executionDefaults: defaults(8) });
    expect(result.ok && result.workflow.revision).toBe(2);
    expect(result.ok && result.workflow.executionDefaults).toEqual(defaults(8));
  });

  it("a profile change is material; key order alone is not", () => {
    const created = createSavedWorkflow({ name: "wf", doc: doc() });
    const { agentCount, sameProfileForAll, conductor, worker } =
      created.executionDefaults;
    const reordered = { worker, conductor, sameProfileForAll, agentCount };
    const same = save(created.id, { executionDefaults: reordered });
    expect(same.ok && same.workflow.revision).toBe(1);
    const changed = save(created.id, {
      executionDefaults: {
        ...created.executionDefaults,
        sameProfileForAll: false,
        worker: { agent: "codex", model: "gpt-5.5" },
      },
    });
    expect(changed.ok && changed.workflow.revision).toBe(2);
    expect(changed.ok && changed.workflow.executionDefaults.worker).toEqual({
      agent: "codex",
      model: "gpt-5.5",
    });
  });

  it("a stale revision is a 409-shaped conflict and writes NOTHING", () => {
    const created = createSavedWorkflow({ name: "wf", doc: doc() });
    // Tab A saves first (material → revision 2, its doc stored).
    const tabA = save(created.id, { doc: doc({ name: "tab-a" }) });
    expect(tabA.ok && tabA.workflow.revision).toBe(2);
    const afterA = getSavedWorkflow(created.id)!;

    // Tab B still holds revision 1 and tries to save its own doc: rejected...
    const stale = updateSavedWorkflow(created.id, {
      name: "tab-b",
      doc: doc({ name: "tab-b" }),
      revision: 1,
    });
    expect(stale).toMatchObject({
      ok: false,
      error: "revision_conflict",
      currentRevision: 2,
      updatedAt: afterA.updatedAt,
    });
    // ...and the SECOND writer's doc is NOT stored (no lost write, no
    // last-write-wins): the row still holds tab A's doc.
    const row = db()
      .prepare(`SELECT builder_doc FROM saved_workflows WHERE id = ?`)
      .get(created.id) as { builder_doc: string };
    expect(JSON.parse(row.builder_doc).name).toBe("tab-a");
    expect(getSavedWorkflow(created.id)?.doc.name).toBe("tab-a");
    // Tab B's name never landed either.
    expect(getSavedWorkflow(created.id)?.name).toBe("wf");
  });

  it("parseExecutionDefaults: null/legacy reads default; out-of-range falls back", () => {
    expect(parseExecutionDefaults(null)).toEqual(defaults(4));
    expect(parseExecutionDefaults(undefined)).toEqual(defaults(4));
    expect(parseExecutionDefaults("")).toEqual(defaults(4));
    // A legacy row stored only the agent count: the profiles read as defaults.
    expect(parseExecutionDefaults('{"agentCount":7}')).toEqual(defaults(7));
    expect(parseExecutionDefaults('{"agentCount":41}')).toEqual(defaults(4));
    expect(parseExecutionDefaults('{"agentCount":0}')).toEqual(defaults(4));
    expect(parseExecutionDefaults("{ not json")).toEqual(defaults(4));
    // A stored profile the catalog refuses reads as the default, never throws.
    expect(
      parseExecutionDefaults('{"agentCount":6,"worker":{"agent":"nope"}}')
    ).toEqual(defaults(4));
    expect(
      parseExecutionDefaults(
        '{"agentCount":6,"sameProfileForAll":false,"conductor":{"agent":"codex","model":"gpt-5.6-sol"}}'
      )
    ).toEqual({
      ...defaults(6),
      sameProfileForAll: false,
      conductor: { agent: "codex", model: "gpt-5.6-sol" },
    });
  });
});

// ─── source manifest on saved workflows (WF-006) ─────────────────────────────

describe("saved-workflow source manifests", () => {
  const entry = (path: string, sha256 = "a".repeat(64)) => ({
    path,
    bytes: 10,
    sha256,
  });
  const manifestInput = (files = [entry("specs/a.md")]) => ({
    files,
    ignoredCount: 0,
    digest: "deadbeef-not-trusted", // a client-supplied digest is ignored
  });

  it("parses a valid manifest, re-sorts canonically, and RECOMPUTES the digest", () => {
    const parsed = parseSourceManifestInput(
      manifestInput([entry("specs/b.md", "b".repeat(64)), entry("specs/a.md")])
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.files.map((f) => f.path)).toEqual([
      "specs/a.md",
      "specs/b.md",
    ]);
    expect(parsed!.totalBytes).toBe(20);
    expect(parsed!.digest).toBe(
      computeSpecManifestDigest(parsed!.files) // server-side, from the entries
    );
    expect(parsed!.digest).not.toBe("deadbeef-not-trusted");
  });

  it("rejects malformed manifests (shape, bounds, duplicates)", () => {
    expect(parseSourceManifestInput(undefined)).toBeNull();
    expect(parseSourceManifestInput(null)).toBeNull();
    expect(parseSourceManifestInput("nope")).toBeNull();
    expect(parseSourceManifestInput([])).toBeNull();
    expect(parseSourceManifestInput({ files: [] })).toBeNull(); // an import never yields 0 files
    expect(
      parseSourceManifestInput({ files: [entry("x.md")], ignoredCount: -1 })
    ).toBeNull();
    expect(
      parseSourceManifestInput({
        files: [entry("x.md", "nothex")],
        ignoredCount: 0,
      })
    ).toBeNull();
    expect(
      parseSourceManifestInput({
        files: [{ path: "x.md", bytes: 1.5, sha256: "a".repeat(64) }],
        ignoredCount: 0,
      })
    ).toBeNull();
    expect(
      parseSourceManifestInput({
        files: [entry("x.md"), entry("x.md", "b".repeat(64))],
        ignoredCount: 0,
      })
    ).toBeNull();
    expect(
      parseSourceManifestInput({
        files: Array.from({ length: 21 }, (_, i) => entry(`f${i}.md`)),
        ignoredCount: 0,
      })
    ).toBeNull();
  });

  it("stores the manifest on create and reads it back", () => {
    const manifest = parseSourceManifestInput(manifestInput())!;
    const created = createSavedWorkflow({
      name: "generated",
      doc: doc(),
      sourceManifest: manifest,
    });
    expect(created.sourceManifest).toEqual(manifest);
    expect(getSavedWorkflow(created.id)?.sourceManifest).toEqual(manifest);
    // A workflow without one reads null.
    const plain = createSavedWorkflow({ name: "hand-built", doc: doc() });
    expect(plain.sourceManifest).toBeNull();
  });

  it("re-saving the SAME manifest is idempotent (no revision bump)", () => {
    const manifest = parseSourceManifestInput(manifestInput())!;
    const created = createSavedWorkflow({
      name: "wf",
      doc: doc(),
      sourceManifest: manifest,
    });
    const result = save(created.id, {
      executionDefaults: created.executionDefaults,
    });
    // save() re-sends the CURRENT stored manifest (same digest) + doc → not material.
    expect(result.ok && result.workflow.revision).toBe(1);
  });

  it("a different digest is a material change and bumps the revision", () => {
    const manifest = parseSourceManifestInput(manifestInput())!;
    const created = createSavedWorkflow({
      name: "wf",
      doc: doc(),
      sourceManifest: manifest,
    });
    expect(created.revision).toBe(1);
    // The spec changed on disk → new sha → new digest.
    const changed = parseSourceManifestInput(
      manifestInput([entry("specs/a.md", "c".repeat(64))])
    )!;
    const result = updateSavedWorkflow(created.id, {
      name: created.name,
      doc: created.doc,
      revision: created.revision,
      executionDefaults: created.executionDefaults,
      sourceManifest: changed,
    });
    expect(result.ok && result.workflow.revision).toBe(2);
    expect(result.ok && result.workflow.sourceManifest?.digest).toBe(
      changed.digest
    );
    // Clearing the manifest is a digest change too (digest → null).
    const cleared = updateSavedWorkflow(created.id, {
      name: created.name,
      doc: created.doc,
      revision: 2,
      executionDefaults: created.executionDefaults,
      sourceManifest: null,
    });
    expect(cleared.ok && cleared.workflow.revision).toBe(3);
    expect(cleared.ok && cleared.workflow.sourceManifest).toBeNull();
  });

  it("a corrupt stored manifest reads as null (never fails a load)", () => {
    const created = createSavedWorkflow({ name: "wf", doc: doc() });
    db()
      .prepare(
        `UPDATE saved_workflows SET source_manifest_json = '{ not json' WHERE id = ?`
      )
      .run(created.id);
    expect(getSavedWorkflow(created.id)?.sourceManifest).toBeNull();
    db()
      .prepare(
        `UPDATE saved_workflows SET source_manifest_json = '{"files":"junk"}' WHERE id = ?`
      )
      .run(created.id);
    expect(getSavedWorkflow(created.id)?.sourceManifest).toBeNull();
  });
});
