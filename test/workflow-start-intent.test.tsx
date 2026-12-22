// @vitest-environment jsdom
/**
 * WF-050 Start review + WF-051 one-run-per-Start, over a mocked fetch:
 *  - the review lists name+revision, node count, max parallel workers, the
 *    worker harness/model summary, the unattended notice and the
 *    "generation has not executed work" notice;
 *  - one idempotency key per Start intent: a double-click cannot fire a second
 *    POST, a retried click reuses the SAME key, and the start mutation never
 *    auto-retries a failed request;
 *  - per-code errors (REVISION_CONFLICT / IDEMPOTENCY_CONFLICT) surface copy.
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
import { toast } from "sonner";
import { StartReviewDialog } from "@/components/views/WorkflowsView/StartReviewDialog";
import { docWith, step } from "./workflow-fixtures";
import type { BuilderDoc } from "@/lib/pipeline/builder-model";

vi.mock("sonner", () => ({
  toast: { error: vi.fn(), success: vi.fn(), message: vi.fn() },
}));

// A doc with per-node harness/model variety for the summary assertion.
function reviewDoc(): BuilderDoc {
  return docWith(
    step("a"),
    Object.assign(step("b", ["a"]), { agent: "codex", model: "gpt-5" })
  );
}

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

function startPostBodies(mock: ReturnType<typeof jsonResponse>) {
  return mock.mock.calls
    .filter(
      ([url, init]) => url === "/api/pipelines" && init?.method === "POST"
    )
    .map(([, init]) => JSON.parse(String(init?.body)));
}

function renderReview(
  over: Partial<Parameters<typeof StartReviewDialog>[0]> = {}
) {
  return render(
    <StartReviewDialog
      workflowId="wf-1"
      revision={3}
      name="Ship the fleet"
      doc={reviewDoc()}
      agentCount={4}
      projectName="stoa"
      onCancel={vi.fn()}
      onStarted={vi.fn()}
      {...over}
    />,
    { wrapper: createWrapper() }
  );
}

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    jsonResponse(() => ({ status: 201, body: { run: { id: "run-1" } } }))
  );
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("StartReviewDialog", () => {
  it("lists name+revision, node count, max parallel workers, worker summary, and both notices", () => {
    renderReview();
    expect(screen.getByText("Ship the fleet")).toBeTruthy();
    expect(screen.getByText(/revision 3/)).toBeTruthy();
    expect(screen.getByText("2 steps")).toBeTruthy();
    expect(screen.getByText("Max parallel workers")).toBeTruthy();
    expect(screen.getByText("4")).toBeTruthy();
    expect(screen.getByText(/1 × claude/)).toBeTruthy();
    expect(screen.getByText(/1 × codex \(gpt-5\)/)).toBeTruthy();
    expect(screen.getByText(/unattended with auto-approve/)).toBeTruthy();
    expect(screen.getByText(/Generation has not executed work/)).toBeTruthy();
    expect(screen.getByText(/base branch \(main\)/)).toBeTruthy();
  });

  it("double-click fires exactly one POST carrying an idempotency key (WF-051)", async () => {
    const fetchMock = jsonResponse(() => ({
      status: 201,
      body: { run: { id: "run-1", spec: { name: "Ship the fleet" } } },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const onStarted = vi.fn();
    renderReview({ onStarted });
    const button = screen.getByRole("button", { name: /Start run/ });
    fireEvent.click(button);
    fireEvent.click(button); // still pending → disabled, no second POST
    await waitFor(() => expect(onStarted).toHaveBeenCalledWith("run-1"));
    const posts = startPostBodies(fetchMock);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({
      workflowId: "wf-1",
      revision: 3,
    });
    expect(typeof posts[0].idempotencyKey).toBe("string");
    expect(posts[0].idempotencyKey.length).toBeGreaterThan(8);
  });

  it("reuses the SAME idempotency key across a retried click; a failed start is not auto-retried", async () => {
    let fail = true;
    const fetchMock = jsonResponse(() =>
      fail
        ? { status: 500, body: { error: "boom" } }
        : { status: 201, body: { run: { id: "run-2" } } }
    );
    vi.stubGlobal("fetch", fetchMock);
    const onStarted = vi.fn();
    renderReview({ onStarted });
    const button = screen.getByRole("button", { name: /Start run/ });

    // First click fails → the mutation must NOT auto-retry (exactly one POST).
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByText("boom")).toBeTruthy());
    expect(startPostBodies(fetchMock)).toHaveLength(1);

    // Operator retries: same intent → the same idempotency key.
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: /Start run/ }));
    await waitFor(() => expect(onStarted).toHaveBeenCalledWith("run-2"));
    const posts = startPostBodies(fetchMock);
    expect(posts).toHaveLength(2);
    expect(posts[0].idempotencyKey).toBe(posts[1].idempotencyKey);
  });

  it("maps a 409 REVISION_CONFLICT to reload guidance", async () => {
    vi.stubGlobal(
      "fetch",
      jsonResponse(() => ({
        status: 409,
        body: {
          error: "conflict",
          code: "REVISION_CONFLICT",
          current: { revision: 5, updatedAt: "2026-12-21T00:00:00Z" },
        },
      }))
    );
    renderReview();
    fireEvent.click(screen.getByRole("button", { name: /Start run/ }));
    await waitFor(() =>
      expect(screen.getByText(/changed since it loaded/)).toBeTruthy()
    );
  });

  it("shows server field errors on 422 INVALID_WORKFLOW", async () => {
    vi.stubGlobal(
      "fetch",
      jsonResponse(() => ({
        status: 422,
        body: {
          error: "invalid workflow",
          code: "INVALID_WORKFLOW",
          errors: [{ stepId: "b", message: "unknown dependency a" }],
        },
      }))
    );
    renderReview();
    fireEvent.click(screen.getByRole("button", { name: /Start run/ }));
    await waitFor(() =>
      expect(screen.getByText(/unknown dependency a/)).toBeTruthy()
    );
  });

  it("Cancel closes without starting", () => {
    const fetchMock = jsonResponse(() => ({
      status: 201,
      body: { run: { id: "run-1" } },
    }));
    vi.stubGlobal("fetch", fetchMock);
    const onCancel = vi.fn();
    renderReview({ onCancel });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(startPostBodies(fetchMock)).toHaveLength(0);
  });
});
