// @vitest-environment jsdom
/**
 * The durable-runs UI, over a mocked fetch:
 *  - status meta covers the new durable statuses canceled + interrupted;
 *  - RunsList pages via nextOffset ("Load more"), shows an explicit error
 *    with Retry (never a failed load dressed up as "no runs");
 *  - RunDetail's Cancel POSTs once per click and is disabled while in flight;
 *  - "Open session" appears only for a worker that is an interactive session
 *    in the sessions prop (internal workflow workers stay as id evidence).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { createElement, type ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RunsList } from "@/components/views/WorkflowsView/RunsList";
import { RunDetail } from "@/components/views/WorkflowsView/RunDetail";
import {
  RUN_STATUS_META,
  runStatusMeta,
  STEP_STATUS_META,
  stepStatusMeta,
} from "@/components/views/WorkflowsView/shared";
import type { Session } from "@/lib/db";
import type { WorkflowRunSummary } from "@/lib/pipeline/run-contract";
import type { PipelineSpec } from "@/lib/pipeline/types";

function createWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return createElement(QueryClientProvider, { client }, children);
  };
}

type HandlerResponse = { status: number; body: unknown };
type FetchHandler = (
  url: string,
  init?: RequestInit
) => HandlerResponse | Promise<HandlerResponse>;

function jsonResponse(handler: FetchHandler) {
  return vi.fn(async (url: string, init?: RequestInit) => {
    const out = await handler(url, init);
    return {
      ok: out.status < 400,
      status: out.status,
      json: async () => out.body,
    };
  });
}

const stepCounts = {
  pending: 0,
  running: 1,
  succeeded: 1,
  failed: 0,
  skipped: 0,
  canceled: 0,
};

function summary(over: Partial<WorkflowRunSummary>): WorkflowRunSummary {
  return {
    id: "run-1",
    definitionId: "wf-1",
    definitionRevision: 2,
    name: "Ship the fleet",
    status: "running",
    createdAt: "2026-12-21T00:00:00Z",
    updatedAt: "2026-12-21T00:01:00Z",
    endedAt: null,
    steps: { ...stepCounts },
    ...over,
  };
}

const runSpec: PipelineSpec = {
  name: "Ship the fleet",
  workingDirectory: "/repo",
  steps: [
    { id: "a", agent: "claude", task: "do a" },
    { id: "b", agent: "claude", task: "do b", dependsOn: ["a"] },
  ],
};

/** A full run view as GET /api/pipelines/[id] returns it. */
function runView(over: Record<string, unknown>) {
  return {
    id: "run-1",
    spec: runSpec,
    steps: {
      a: {
        id: "a",
        status: "succeeded",
        sessionId: "sess-a",
        startedAt: 1,
        endedAt: 2,
        detail: null,
      },
      b: {
        id: "b",
        status: "running",
        sessionId: "sess-internal",
        startedAt: 2,
        endedAt: null,
        detail: null,
      },
    },
    status: "running",
    createdAt: Date.now(),
    endedAt: null,
    definitionId: "wf-1",
    definitionRevision: 2,
    createdAtIso: "2026-12-21T00:00:00Z",
    updatedAtIso: "2026-12-21T00:01:00Z",
    endedAtIso: null,
    ...over,
  };
}

const interactiveSession = {
  id: "sess-a",
  name: "worker a",
  worktree_path: "/repo/.stoa/wt-a",
  branch_name: "stoa/a",
} as unknown as Session;

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    jsonResponse(() => ({ status: 200, body: { runs: [], nextOffset: null } }))
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("run status meta", () => {
  it("covers the durable statuses canceled and interrupted", () => {
    expect(RUN_STATUS_META.canceled.label).toBe("Canceled");
    expect(RUN_STATUS_META.interrupted.label).toBe("Interrupted");
  });

  it("an unknown status reads as its own word — never as an inherited object member", () => {
    expect(runStatusMeta("paused_by_operator")).toEqual({
      label: "paused_by_operator",
      badge: "bg-muted text-muted-foreground",
    });
    // A plain object lookup would answer with one of Object's own members.
    expect(runStatusMeta("constructor").label).toBe("constructor");
    expect(runStatusMeta("__proto__").label).toBe("__proto__");
  });

  it("a step status without an entry reads in the pending colors, under its own word", () => {
    expect(stepStatusMeta(undefined)).toEqual(STEP_STATUS_META.pending);
    expect(stepStatusMeta("succeeded")).toEqual(STEP_STATUS_META.succeeded);
    expect(stepStatusMeta("constructor")).toEqual({
      ...STEP_STATUS_META.pending,
      label: "constructor",
    });
  });
});

describe("RunsList", () => {
  it("a status this build does not know still renders its row", async () => {
    // A newer server may write a status this client has no label for: the row
    // shows it as its own word instead of unmounting the whole list.
    vi.stubGlobal(
      "fetch",
      jsonResponse(() => ({
        status: 200,
        body: {
          runs: [
            summary({
              id: "run-x",
              name: "From a newer server",
              status: "paused_by_operator" as WorkflowRunSummary["status"],
            }),
          ],
          nextOffset: null,
        },
      }))
    );
    render(<RunsList open onOpen={vi.fn()} />, { wrapper: createWrapper() });

    expect(await screen.findByText("From a newer server")).toBeTruthy();
    expect(screen.getByText("paused_by_operator")).toBeTruthy();
  });

  it("pages through runs via nextOffset and hides Load more on the last page", async () => {
    const fetchMock = jsonResponse((url) => {
      if (url === "/api/pipelines?limit=50&offset=0") {
        return {
          status: 200,
          body: {
            runs: [summary({ id: "run-1", name: "First page run" })],
            nextOffset: 50,
          },
        };
      }
      if (url === "/api/pipelines?limit=50&offset=50") {
        return {
          status: 200,
          body: {
            runs: [summary({ id: "run-2", name: "Second page run" })],
            nextOffset: null,
          },
        };
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    const onOpen = vi.fn();
    render(<RunsList open onOpen={onOpen} />, { wrapper: createWrapper() });

    await waitFor(() =>
      expect(screen.getByText("First page run")).toBeTruthy()
    );
    fireEvent.click(screen.getByRole("button", { name: /Load more/ }));
    await waitFor(() =>
      expect(screen.getByText("Second page run")).toBeTruthy()
    );
    const urls = fetchMock.mock.calls.map(([url]) => url);
    expect(urls).toContain("/api/pipelines?limit=50&offset=0");
    expect(urls).toContain("/api/pipelines?limit=50&offset=50");
    expect(screen.queryByRole("button", { name: /Load more/ })).toBeNull();
  });

  it("shows an error with Retry — never the empty state — when the load fails", async () => {
    let ok = false;
    vi.stubGlobal(
      "fetch",
      jsonResponse(() =>
        ok
          ? { status: 200, body: { runs: [summary({})], nextOffset: null } }
          : { status: 500, body: { error: "down" } }
      )
    );
    render(<RunsList open onOpen={vi.fn()} />, { wrapper: createWrapper() });
    await waitFor(() =>
      expect(screen.getByText(/Couldn't load runs/)).toBeTruthy()
    );
    expect(screen.queryByText(/No runs yet/)).toBeNull();

    ok = true;
    fireEvent.click(screen.getByRole("button", { name: /Retry/ }));
    await waitFor(() =>
      expect(screen.getByText("Ship the fleet")).toBeTruthy()
    );
  });
});

describe("RunDetail", () => {
  it("Cancel POSTs once per click, is disabled while in flight, and shows the resulting status", async () => {
    // The cancel POST resolves only when the test releases it, so the
    // in-flight state is observable.
    let releaseCancel: (() => void) | undefined;
    const fetchMock = jsonResponse((url, init) => {
      if (url === "/api/pipelines/run-1") {
        return { status: 200, body: { run: runView({}) } };
      }
      if (url === "/api/pipelines/run-1/cancel" && init?.method === "POST") {
        return new Promise<HandlerResponse>((resolve) => {
          releaseCancel = () =>
            resolve({
              status: 200,
              body: { run: runView({ status: "canceled" }) },
            });
        });
      }
      throw new Error(`unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);
    render(
      <RunDetail
        runId="run-1"
        open
        onBack={vi.fn()}
        sessions={[interactiveSession]}
      />,
      { wrapper: createWrapper() }
    );

    await waitFor(() =>
      expect(screen.getAllByText("Running").length).toBeGreaterThan(0)
    );
    const cancel = () =>
      screen.getByRole("button", { name: /Cancel/ }) as HTMLButtonElement;
    expect(cancel().disabled).toBe(false);

    fireEvent.click(cancel());
    // In flight: disabled, so a repeat click cannot double-fire the POST.
    await waitFor(() => expect(cancel().disabled).toBe(true));
    fireEvent.click(cancel());
    releaseCancel!();

    // The resulting status renders (and Cancel goes away on a terminal run).
    await waitFor(() => expect(screen.getByText("Canceled")).toBeTruthy());
    expect(screen.queryByRole("button", { name: /Cancel/ })).toBeNull();
    const posts = fetchMock.mock.calls.filter(
      ([url, init]) =>
        url === "/api/pipelines/run-1/cancel" && init?.method === "POST"
    );
    expect(posts).toHaveLength(1);
  });

  it("offers Open session only for an interactive session present in the sessions prop", async () => {
    vi.stubGlobal(
      "fetch",
      jsonResponse((url) => {
        if (url === "/api/pipelines/run-1") {
          return { status: 200, body: { run: runView({}) } };
        }
        throw new Error(`unexpected fetch ${url}`);
      })
    );
    // Without the sessions prop: both workers are internal → no Open session.
    render(<RunDetail runId="run-1" open onBack={vi.fn()} />, {
      wrapper: createWrapper(),
    });
    await waitFor(() =>
      expect(screen.getAllByText("Running").length).toBeGreaterThan(0)
    );
    expect(screen.queryByRole("button", { name: /Open session/ })).toBeNull();

    cleanup();
    // With an interactive session row for sess-a (and a jump handler wired),
    // that step gets the jump; the internal worker stays id-only.
    render(
      <RunDetail
        runId="run-1"
        open
        onBack={vi.fn()}
        onOpenSession={vi.fn()}
        sessions={[interactiveSession]}
      />,
      { wrapper: createWrapper() }
    );
    await waitFor(() =>
      expect(
        screen.getAllByRole("button", { name: /Open session/ })
      ).toHaveLength(1)
    );
  });

  it("explains an interrupted run: never resumed, workers stopped, ids kept as evidence", async () => {
    vi.stubGlobal(
      "fetch",
      jsonResponse((url) => {
        if (url === "/api/pipelines/run-1") {
          return {
            status: 200,
            body: { run: runView({ status: "interrupted" }) },
          };
        }
        throw new Error(`unexpected fetch ${url}`);
      })
    );
    render(<RunDetail runId="run-1" open onBack={vi.fn()} />, {
      wrapper: createWrapper(),
    });
    await waitFor(() => expect(screen.getByText("Interrupted")).toBeTruthy());
    // Interrupted is terminal — no Cancel on a run nothing can resume.
    expect(screen.queryByRole("button", { name: /Cancel/ })).toBeNull();
    expect(screen.getByText(/not resumed or replayed/)).toBeTruthy();
    expect(screen.getByText(/workers were stopped/)).toBeTruthy();
    expect(screen.getByText(/session sess-internal/)).toBeTruthy();
  });

  it("a step status this build does not know still renders the board", async () => {
    // A newer server may write a step status this client has no entry for:
    // the step shows it as its own word instead of crashing the run detail.
    vi.stubGlobal(
      "fetch",
      jsonResponse((url) => {
        if (url === "/api/pipelines/run-1") {
          return {
            status: 200,
            body: {
              run: runView({
                status: "running",
                steps: {
                  a: {
                    id: "a",
                    status: "paused_by_operator" as never,
                    sessionId: "sess-a",
                    startedAt: 1,
                    endedAt: null,
                    detail: null,
                  },
                },
              }),
            },
          };
        }
        throw new Error(`unexpected fetch ${url}`);
      })
    );
    render(<RunDetail runId="run-1" open onBack={vi.fn()} />, {
      wrapper: createWrapper(),
    });
    expect(await screen.findByText("paused_by_operator")).toBeTruthy();
    expect(screen.getByText("Running")).toBeTruthy();
  });
});
