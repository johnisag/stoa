// @vitest-environment jsdom
/**
 * useWorkflowPersistence — React hook tests.
 *
 * Locks the unsaved-changes signal and the load baseline that were extracted
 * verbatim from WorkflowBuilder: `dirty` is false at the empty baseline, true
 * once the committed frame diverges, and `loadDoc` resets the baseline (dirty →
 * false) while driving the injected reset + clearSelection callbacks. The saved-
 * workflows list query is stubbed via `fetch` so this runs on every OS with no
 * backend.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderHook, act } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useWorkflowPersistence } from "@/hooks/useWorkflowPersistence";
import { docFromSpec, type BuilderDoc } from "@/lib/pipeline/builder-model";
import type { PipelineSpec, PipelineStep } from "@/lib/pipeline/types";
import { savedRow } from "./workflow-fixtures";

const EMPTY: BuilderDoc = docFromSpec({
  name: "wf",
  workingDirectory: "/repo",
  steps: [],
} as PipelineSpec);

function step(id: string): PipelineStep {
  return { id, agent: "claude", task: `do ${id}` };
}

function withNode(id: string): BuilderDoc {
  return docFromSpec({
    name: "wf",
    workingDirectory: "/repo",
    steps: [step(id)],
  } as PipelineSpec);
}

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client }, children);
  };
}

const confirmYes = vi.fn(async () => true);

function setup(opts: {
  doc: BuilderDoc;
  committedDoc: BuilderDoc;
  reset?: (d: BuilderDoc) => void;
  clearSelection?: () => void;
}) {
  const reset = opts.reset ?? vi.fn();
  const clearSelection = opts.clearSelection ?? vi.fn();
  const view = renderHook(
    (props: { doc: BuilderDoc; committedDoc: BuilderDoc }) =>
      useWorkflowPersistence({
        doc: props.doc,
        committedDoc: props.committedDoc,
        emptyDoc: EMPTY,
        reset,
        clearSelection,
        confirm: confirmYes,
      }),
    {
      wrapper: createWrapper(),
      initialProps: { doc: opts.doc, committedDoc: opts.committedDoc },
    }
  );
  return { ...view, reset, clearSelection };
}

describe("useWorkflowPersistence", () => {
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        status: 200,
        json: async () => ({ workflows: [] }),
      }))
    );
  });

  it("is not dirty at the empty baseline", () => {
    const { result } = setup({ doc: EMPTY, committedDoc: EMPTY });
    expect(result.current.dirty).toBe(false);
    expect(result.current.savedId).toBeNull();
  });

  it("becomes dirty when the committed frame diverges from the baseline", () => {
    const changed = withNode("a");
    const { result } = setup({ doc: changed, committedDoc: changed });
    expect(result.current.dirty).toBe(true);
  });

  it("tracks the committed frame, not the live doc (drag safety)", () => {
    // Live doc differs, but the committed frame still equals the baseline →
    // NOT dirty (an in-flight drag must not flip the unsaved dot).
    const { result } = setup({ doc: withNode("a"), committedDoc: EMPTY });
    expect(result.current.dirty).toBe(false);
  });

  it("loadDoc resets the baseline (dirty→false) and drives reset + clearSelection", () => {
    const changed = withNode("a");
    const { result, rerender, reset, clearSelection } = setup({
      doc: changed,
      committedDoc: changed,
    });
    expect(result.current.dirty).toBe(true);

    const loaded = withNode("b");
    act(() =>
      result.current.loadDoc(loaded, savedRow({ id: "saved-1", revision: 3 }))
    );

    expect(reset).toHaveBeenCalledWith(loaded);
    expect(clearSelection).toHaveBeenCalledTimes(1);
    expect(result.current.savedId).toBe("saved-1");
    expect(result.current.savedRevision).toBe(3);

    // After a load, the freshly-loaded committed frame is the new baseline, so
    // it reads as clean.
    rerender({ doc: loaded, committedDoc: loaded });
    expect(result.current.dirty).toBe(false);
  });

  it("create sends the FULL execution defaults + the source manifest (V3-06)", async () => {
    const postBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/saved-workflows" && init?.method === "POST") {
          postBodies.push(JSON.parse(String(init.body)));
          return {
            ok: true,
            status: 201,
            json: async () => ({ workflow: savedRow({ id: "new-1" }) }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ workflows: [] }) };
      })
    );
    const manifest = {
      files: [{ path: "specs.md", bytes: 10, sha256: "ab12" }],
      totalBytes: 10,
      ignoredCount: 0,
      digest: "d1",
    };
    const { result } = setup({
      doc: withNode("a"),
      committedDoc: withNode("a"),
    });
    act(() =>
      result.current.loadDoc(withNode("a"), null, {
        executionDefaults: {
          agentCount: 7,
          sameProfileForAll: false,
          conductor: { agent: "codex", model: "gpt-5.4" },
          worker: { agent: "hermes", model: "kimi-k3" },
        },
        sourceManifest: manifest,
      })
    );
    expect(result.current.profiles.sameProfileForAll).toBe(false);
    expect(result.current.profiles.worker).toEqual({
      agent: "hermes",
      model: "kimi-k3",
    });
    expect(result.current.sourceManifest).toEqual(manifest);
    // The generated baseline is clean: nothing unsaved yet.
    expect(result.current.dirty).toBe(false);

    await act(async () => {
      await result.current.handleSave();
    });
    expect(postBodies).toEqual([
      expect.objectContaining({
        name: "wf",
        executionDefaults: {
          agentCount: 7,
          sameProfileForAll: false,
          conductor: { agent: "codex", model: "gpt-5.4" },
          worker: { agent: "hermes", model: "kimi-k3" },
        },
        sourceManifest: manifest,
      }),
    ]);
  });

  it("update sends the full execution defaults + sourceManifest (V3-06)", async () => {
    const patchBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (
          url === "/api/saved-workflows/saved-1" &&
          init?.method === "PATCH"
        ) {
          patchBodies.push(JSON.parse(String(init.body)));
          return {
            ok: true,
            status: 200,
            json: async () => ({ workflow: savedRow({ revision: 2 }) }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ workflows: [] }) };
      })
    );
    const { result } = setup({
      doc: withNode("a"),
      committedDoc: withNode("a"),
    });
    act(() =>
      result.current.loadDoc(
        withNode("a"),
        savedRow({
          id: "saved-1",
          revision: 1,
          executionDefaults: {
            agentCount: 4,
            sameProfileForAll: false,
            conductor: { agent: "codex", model: null },
            worker: { agent: "codex", model: null },
          },
          sourceManifest: {
            files: [{ path: "docs/specs.md", bytes: 5, sha256: "cd34" }],
            totalBytes: 5,
            ignoredCount: 1,
            digest: "d2",
          },
        })
      )
    );
    // Flip same-for-all on with the same harness — a designer edit.
    act(() =>
      result.current.updateProfiles({
        sameProfileForAll: true,
        conductor: { agent: "codex", model: null },
        worker: { agent: "codex", model: null },
      })
    );
    expect(result.current.dirty).toBe(true);

    await act(async () => {
      await result.current.handleSave();
    });
    expect(patchBodies).toEqual([
      expect.objectContaining({
        revision: 1,
        executionDefaults: {
          agentCount: 4,
          sameProfileForAll: true,
          conductor: { agent: "codex", model: null },
          worker: { agent: "codex", model: null },
        },
        sourceManifest: {
          files: [{ path: "docs/specs.md", bytes: 5, sha256: "cd34" }],
          totalBytes: 5,
          ignoredCount: 1,
          digest: "d2",
        },
      }),
    ]);
  });

  it("editing the profiles or the manifest marks the canvas dirty; saving clears it", async () => {
    // An unsaved draft: the first save CREATEs a row; the next save PATCHes it.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        if (url === "/api/saved-workflows" && init?.method === "POST") {
          return {
            ok: true,
            status: 201,
            json: async () => ({ workflow: savedRow({ id: "draft-row" }) }),
          };
        }
        if (url === "/api/saved-workflows/draft-row") {
          return {
            ok: true,
            status: 200,
            json: async () => ({ workflow: savedRow({ id: "draft-row" }) }),
          };
        }
        return { ok: true, status: 200, json: async () => ({ workflows: [] }) };
      })
    );
    const { result } = setup({
      doc: withNode("a"),
      committedDoc: withNode("a"),
    });
    // A fresh one-node draft starts dirty against the empty baseline.
    expect(result.current.dirty).toBe(true);

    act(() =>
      result.current.updateProfiles({
        worker: { agent: "kimi", model: "kimi-k3" },
      })
    );
    expect(result.current.dirty).toBe(true);
    await act(async () => {
      await result.current.handleSave();
    });
    expect(result.current.dirty).toBe(false);

    const manifest = {
      files: [],
      totalBytes: 0,
      ignoredCount: 0,
      digest: "d3",
    };
    act(() => result.current.setSourceManifest(manifest));
    expect(result.current.dirty).toBe(true);
    await act(async () => {
      await result.current.handleSave();
    });
    expect(result.current.dirty).toBe(false);
    expect(result.current.sourceManifest).toEqual(manifest);
  });
});
