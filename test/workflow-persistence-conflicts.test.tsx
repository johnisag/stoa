// @vitest-environment jsdom
/**
 * WF-032/WF-033 persistence guards, over a mocked fetch:
 *  - the save guard blocks an invalid graph and names the offending node;
 *  - a 409 REVISION_CONFLICT on update surfaces the Reload / Save as copy
 *    dialog state and performs whichever the operator picks;
 *  - a 422 INVALID_WORKFLOW lands as per-node server field errors.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, renderHook, act } from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { toast } from "sonner";
import { useWorkflowPersistence } from "@/hooks/useWorkflowPersistence";
import type { BuilderDoc } from "@/lib/pipeline/builder-model";
import { defaults, docWith, savedRow, step } from "./workflow-fixtures";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}));

/** A two-step cycle — the classic invalid graph the guard must reject. */
function cyclicDoc(): BuilderDoc {
  return docWith(step("a", ["b"]), step("b", ["a"]));
}

const confirmYes = vi.fn(async () => true);

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client }, children);
  };
}

type HandlerResponse = { status: number; body: unknown };
type FetchHandler = (url: string, init?: RequestInit) => HandlerResponse;

function jsonResponse(handler: FetchHandler) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const out = handler(url, init);
    return {
      ok: out.status < 400,
      status: out.status,
      json: async () => out.body,
    };
  });
}

function setup(doc: BuilderDoc) {
  const reset = vi.fn();
  const clearSelection = vi.fn();
  const view = renderHook(
    (props: { doc: BuilderDoc }) =>
      useWorkflowPersistence({
        doc: props.doc,
        committedDoc: props.doc,
        emptyDoc: docWith(),
        reset,
        clearSelection,
        confirm: confirmYes,
      }),
    { wrapper: createWrapper(), initialProps: { doc } }
  );
  return { ...view, reset, clearSelection };
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    jsonResponse(() => ({ status: 200, body: { workflows: [] } }))
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("workflow persistence guards", () => {
  it("blocks saving an invalid graph and names the node (WF-032)", async () => {
    const fetchMock = jsonResponse((url) => {
      if (url === "/api/saved-workflows")
        return { status: 200, body: { workflows: [] } };
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = setup(cyclicDoc());
    await act(async () => {
      await result.current.handleSave();
    });
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/saved-workflows",
      expect.anything()
    );
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining("dependency cycle")
    );
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("a"));
  });

  it("blocks saving when Agents is not an integer in 1–40", async () => {
    const fetchMock = jsonResponse(() => ({
      status: 200,
      body: { workflows: [] },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const { result } = setup(docWith(step("a")));
    act(() => result.current.setAgentCountText("0"));
    await act(async () => {
      await result.current.handleSave();
    });
    expect(fetchMock).not.toHaveBeenCalledWith(
      "/api/saved-workflows",
      expect.anything()
    );
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("Agents"));
  });

  it("sends revision + executionDefaults and stores the new revision on save", async () => {
    const patchBodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      jsonResponse((url, init) => {
        if (url === "/api/saved-workflows" && init?.method === "POST") {
          return { status: 500, body: { error: "unexpected create" } };
        }
        if (url === "/api/saved-workflows/saved-1") {
          if (init?.method === "PATCH") {
            patchBodies.push(JSON.parse(String(init.body)));
            return {
              status: 200,
              body: {
                workflow: savedRow({
                  revision: 4,
                  executionDefaults: defaults(6),
                }),
              },
            };
          }
          return { status: 200, body: { workflow: savedRow({ revision: 4 }) } };
        }
        return { status: 200, body: { workflows: [] } };
      })
    );
    const { result } = setup(docWith(step("a")));
    act(() =>
      result.current.loadDoc(docWith(step("a")), savedRow({ revision: 3 }))
    );
    act(() => result.current.setAgentCountText("6"));
    await act(async () => {
      await result.current.handleSave();
    });
    expect(patchBodies).toEqual([
      expect.objectContaining({
        revision: 3,
        executionDefaults: defaults(6),
        name: "wf",
      }),
    ]);
    expect(result.current.savedRevision).toBe(4);
    expect(result.current.dirty).toBe(false);
  });

  it("409 REVISION_CONFLICT offers Reload; Reload discards local changes and refetches (WF-033)", async () => {
    const reloaded = savedRow({
      id: "saved-1",
      revision: 7,
      doc: docWith(step("fresh")),
    });
    vi.stubGlobal(
      "fetch",
      jsonResponse((url, init) => {
        if (url === "/api/saved-workflows")
          return { status: 200, body: { workflows: [] } };
        if (url === "/api/saved-workflows/saved-1") {
          if (init?.method === "PATCH") {
            return {
              status: 409,
              body: {
                error: "conflict",
                code: "REVISION_CONFLICT",
                current: { revision: 7, updatedAt: "2026-12-21T00:00:00Z" },
              },
            };
          }
          return { status: 200, body: { workflow: reloaded } }; // GET — the Reload
        }
        throw new Error(`unexpected fetch ${url}`);
      })
    );
    const { result, reset, rerender } = setup(docWith(step("a")));
    act(() =>
      result.current.loadDoc(
        docWith(step("a")),
        savedRow({ id: "saved-1", revision: 3 })
      )
    );
    await act(async () => {
      await result.current.handleSave();
    });
    expect(result.current.conflict).toEqual({
      currentRevision: 7,
      updatedAt: "2026-12-21T00:00:00Z",
    });

    // "Reload": discard local changes, reload the saved row fresh.
    await act(async () => {
      await result.current.reloadSaved();
    });
    expect(result.current.conflict).toBeNull();
    expect(result.current.savedRevision).toBe(7);
    expect(reset).toHaveBeenCalledWith(reloaded.doc);
    // With the reloaded doc on the canvas, the baseline matches again.
    rerender({ doc: reloaded.doc });
    expect(result.current.dirty).toBe(false);
  });

  it("409 REVISION_CONFLICT: Save as copy forks a new row and clears the conflict (WF-033)", async () => {
    vi.stubGlobal(
      "fetch",
      jsonResponse((url, init) => {
        if (url === "/api/saved-workflows" && init?.method === "POST") {
          return {
            status: 201,
            body: { workflow: savedRow({ id: "copy-1", revision: 1 }) },
          };
        }
        if (url === "/api/saved-workflows")
          return { status: 200, body: { workflows: [] } };
        return {
          status: 409,
          body: {
            error: "conflict",
            code: "REVISION_CONFLICT",
            current: { revision: 7, updatedAt: "2026-12-21T00:00:00Z" },
          },
        };
      })
    );
    const { result } = setup(docWith(step("a")));
    act(() =>
      result.current.loadDoc(
        docWith(step("a")),
        savedRow({ id: "saved-1", revision: 3 })
      )
    );
    await act(async () => {
      await result.current.handleSave();
    });
    expect(result.current.conflict).not.toBeNull();
    await act(async () => {
      await result.current.handleSaveCopy();
    });
    expect(result.current.conflict).toBeNull();
    expect(result.current.savedId).toBe("copy-1");
    expect(result.current.savedRevision).toBe(1);
  });

  it("surfaces a 422 INVALID_WORKFLOW as per-node server field errors (WF-032)", async () => {
    vi.stubGlobal(
      "fetch",
      jsonResponse((url, init) => {
        if (
          url === "/api/saved-workflows/saved-1" &&
          init?.method === "PATCH"
        ) {
          return {
            status: 422,
            body: {
              error: "invalid workflow",
              code: "INVALID_WORKFLOW",
              errors: [{ stepId: "b", message: "step b must have a task" }],
            },
          };
        }
        return { status: 200, body: { workflows: [] } };
      })
    );
    const { result } = setup(docWith(step("a")));
    act(() =>
      result.current.loadDoc(docWith(step("a")), savedRow({ revision: 1 }))
    );
    await act(async () => {
      await result.current.handleSave();
    });
    expect(result.current.serverErrors).toEqual([
      { stepId: "b", message: "step b must have a task" },
    ]);
  });
});
