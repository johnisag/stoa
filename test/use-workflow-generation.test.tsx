// @vitest-environment jsdom
/**
 * The generation state machine (WF-021/022/028), over a mocked fetch:
 *  - idle → validating → generating → draft_ready, terminal failed/canceled;
 *  - a duplicate Generate while active is ignored;
 *  - Cancel aborts the exact fetch (previous canvas untouched — the machine
 *    never applies by itself);
 *  - a stale response (canvas changed, or superseded attempt) is never applied;
 *  - a retry after failure/cancel is a NEW attempt with a NEW generationId.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, act, waitFor } from "@testing-library/react";
import { useWorkflowGeneration } from "@/hooks/useWorkflowGeneration";

type HandlerResponse = { status: number; body: unknown; delayMs?: number };

function jsonResponse(
  handler: (url: string, init?: RequestInit) => HandlerResponse
) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const out = handler(url, init);
    if (out.delayMs) {
      await new Promise((resolve) => setTimeout(resolve, out.delayMs));
      // An aborted request rejects; simulate fetch's AbortError behavior.
      if (init?.signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
    }
    return {
      ok: out.status < 400,
      status: out.status,
      json: async () => out.body,
    };
  });
}

const draftId = "draft-12345678";
const input = {
  projectId: "p1",
  source: { kind: "file" as const, path: "specs.md" },
  summary: null,
  agentCount: 4,
  sameProfileForAll: true,
  conductor: { agent: "claude", model: null },
  worker: { agent: "claude", model: null },
};

const response = {
  doc: { name: "d", workingDirectory: "/r", nodes: [], notes: [] },
  executionDefaults: {
    agentCount: 4,
    sameProfileForAll: true,
    conductor: { agent: "claude", model: null },
    worker: { agent: "claude", model: null },
  },
  manifest: { files: [], totalBytes: 0, ignoredCount: 0, digest: "abc" },
  generationId: "from-server",
  warnings: [],
};

function setup(
  fingerprint = vi.fn(() => "fp-1"),
  validate?: () => Promise<void>
) {
  return renderHook(() =>
    useWorkflowGeneration({ draftId, getFingerprint: fingerprint, validate })
  );
}

function okHandler() {
  return jsonResponse((url, init) => {
    if (url === "/api/command/generate-workflow" && init?.method === "POST") {
      return { status: 200, body: response, delayMs: 5 };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
}

function postBodies(mock: ReturnType<typeof jsonResponse>) {
  return mock.mock.calls
    .filter(([url, init]) => url === "/api/command/generate-workflow")
    .map(([, init]) => JSON.parse(String(init?.body)));
}

beforeEach(() => {
  vi.stubGlobal("fetch", okHandler());
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** A fetch whose POST hangs until the test releases it — the mock re-checks
 * the request's abort signal after the gate, like fetch does. */
function gatedOkFetch() {
  let release: (() => void) | null = null;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const mock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/command/generate-workflow") {
      await gate;
      if (init?.signal?.aborted) {
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      return { ok: true, status: 200, json: async () => response };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  return { mock, release: () => release?.() };
}

describe("useWorkflowGeneration", () => {
  it("starts idle, then validating → generating → draft_ready with the result", async () => {
    const gated = gatedOkFetch();
    vi.stubGlobal("fetch", gated.mock);
    const { result } = setup();
    expect(result.current.phase).toBe("idle");
    expect(result.current.active).toBe(false);

    act(() => result.current.start(input));
    expect(result.current.phase).toBe("validating");
    expect(result.current.active).toBe(true);

    await waitFor(() => expect(result.current.phase).toBe("generating"));
    gated.release();
    await waitFor(() => expect(result.current.phase).toBe("draft_ready"));
    expect(result.current.result?.generationId).toBe("from-server");
    expect(result.current.failure).toBeNull();
    expect(result.current.active).toBe(false);
  });

  it("sends draftId + a client generationId that satisfies isClientId", async () => {
    const fetchMock = okHandler();
    vi.stubGlobal("fetch", fetchMock);
    const { result } = setup();
    act(() => result.current.start(input));
    await waitFor(() => expect(result.current.phase).toBe("draft_ready"));
    const body = postBodies(fetchMock)[0];
    expect(body.draftId).toBe(draftId);
    expect(body.generationId).toMatch(/^[A-Za-z0-9_-]{8,64}$/);
    expect(body.agentCount).toBe(4);
    expect(body.sameProfileForAll).toBe(true);
  });

  it("ignores a duplicate start while a request is active", async () => {
    const fetchMock = okHandler();
    vi.stubGlobal("fetch", fetchMock);
    const { result } = setup();
    act(() => result.current.start(input));
    const firstId = result.current.generationId;
    act(() => result.current.start(input)); // duplicate Generate — ignored
    expect(result.current.generationId).toBe(firstId);
    await waitFor(() => expect(result.current.phase).toBe("draft_ready"));
    expect(postBodies(fetchMock)).toHaveLength(1);
  });

  it("Cancel aborts the fetch and settles at canceled, keeping the canvas state", async () => {
    const gated = gatedOkFetch();
    vi.stubGlobal("fetch", gated.mock);
    const { result } = setup();
    act(() => result.current.start(input));
    await waitFor(() => expect(result.current.phase).toBe("generating"));
    act(() => result.current.cancel());
    gated.release(); // the mock then honors the abort signal
    await waitFor(() => expect(result.current.phase).toBe("canceled"));
    expect(result.current.result).toBeNull();
    expect(result.current.failure).toBeNull();
    expect(gated.mock).toHaveBeenCalledTimes(1); // one POST, no retry
  });

  it("cancel is a no-op when idle", () => {
    const { result } = setup();
    act(() => result.current.cancel());
    expect(result.current.phase).toBe("idle");
  });

  it("a rejected response fails the attempt with the server's message and code", async () => {
    vi.stubGlobal(
      "fetch",
      jsonResponse((url) => {
        if (url === "/api/command/generate-workflow")
          return {
            status: 422,
            body: {
              error: "specs.md is 90 bytes over the per-file limit",
              code: "SPEC_FILE_TOO_LARGE",
              path: "docs/big.md",
            },
          };
        throw new Error(`unexpected fetch ${url}`);
      })
    );
    const { result } = setup();
    act(() => result.current.start(input));
    await waitFor(() => expect(result.current.phase).toBe("failed"));
    expect(result.current.failure).toEqual({
      message: "specs.md is 90 bytes over the per-file limit",
      code: "SPEC_FILE_TOO_LARGE",
      path: "docs/big.md",
    });
    expect(result.current.result).toBeNull();
  });

  it("a pre-flight validation failure fails during validating without a POST", async () => {
    const fetchMock = okHandler();
    vi.stubGlobal("fetch", fetchMock);
    const { result } = setup(
      vi.fn(() => "fp-1"),
      async () => {
        throw new Error("specs.md disappeared");
      }
    );
    act(() => result.current.start(input));
    await waitFor(() => expect(result.current.phase).toBe("failed"));
    expect(result.current.failure?.message).toBe("specs.md disappeared");
    expect(postBodies(fetchMock)).toHaveLength(0);
  });

  it("never applies a stale response: the canvas changed mid-flight (WF-028)", async () => {
    const fingerprint = vi.fn(() => "fp-1");
    const { result } = setup(fingerprint);
    act(() => result.current.start(input));
    // The operator edits the canvas while the conductor runs.
    fingerprint.mockReturnValue("fp-2");
    await waitFor(() => expect(result.current.phase).toBe("failed"));
    expect(result.current.result).toBeNull();
    expect(result.current.failure?.message).toMatch(/canvas changed/);
  });

  it("never applies a superseded attempt's late response", async () => {
    const gated = gatedOkFetch();
    vi.stubGlobal("fetch", gated.mock);
    const { result } = setup();
    act(() => result.current.start(input));
    await waitFor(() => expect(result.current.phase).toBe("generating"));

    // Cancel voids the attempt; the late response then settles and is dropped.
    act(() => result.current.cancel());
    gated.release();
    await waitFor(() => expect(result.current.phase).toBe("canceled"));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.result).toBeNull();
  });

  it("a retry after failure is a NEW attempt with a NEW generationId", async () => {
    let fail = true;
    const fetchMock = jsonResponse((url) => {
      if (url === "/api/command/generate-workflow")
        return fail
          ? {
              status: 500,
              body: { error: "conductor crashed", code: "GENERATION_FAILED" },
            }
          : { status: 200, body: response };
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const { result } = setup();
    act(() => result.current.start(input));
    await waitFor(() => expect(result.current.phase).toBe("failed"));
    const firstId = result.current.generationId;
    fail = false;
    act(() => result.current.start(input));
    expect(result.current.generationId).not.toBe(firstId);
    expect(result.current.phase).toBe("validating");
    await waitFor(() => expect(result.current.phase).toBe("draft_ready"));
    const bodies = postBodies(fetchMock);
    expect(bodies).toHaveLength(2);
    expect(bodies[1].generationId).not.toBe(bodies[0].generationId);
  });

  it("reset returns to idle and clears the result", async () => {
    const { result } = setup();
    act(() => result.current.start(input));
    await waitFor(() => expect(result.current.phase).toBe("draft_ready"));
    act(() => result.current.reset());
    expect(result.current.phase).toBe("idle");
    expect(result.current.result).toBeNull();
    expect(result.current.generationId).toBeNull();
  });
});
