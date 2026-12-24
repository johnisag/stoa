// @vitest-environment jsdom
import { createElement, type ReactNode } from "react";
import { renderHook, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  useAbandonFleetLanding,
  useArchiveFleetRun,
  useAuthorizeFleetLanding,
  useFleetAnalyticsQuery,
  useFleetCancellationPreview,
  useFleetCleanupPreview,
  useFleetMergeStatus,
  useFleetSupervisorSnapshot,
  useMessageFleetWorker,
  useRequestFleetCleanup,
  useRequestFleetMerge,
  useRetryFleetLanding,
  useRetryFleetTask,
} from "@/data/fleet/queries";
import { fleetKeys } from "@/data/fleet/keys";

function wrapper() {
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

afterEach(() => vi.unstubAllGlobals());

describe("Fleet lifecycle client controls", () => {
  it("binds archive confirmation and retention to the selected run", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        archivedAt: "2026-08-01T00:00:00.000Z",
        retentionDays: 45,
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const { result } = renderHook(() => useArchiveFleetRun("run/a"), {
      wrapper: wrapper(),
    });

    await result.current.mutateAsync({ retentionDays: 45 });

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/fleet/runs/run%2Fa/archive",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          confirm: true,
          confirmation: "run/a",
          retentionDays: 45,
          actor: "operator",
        }),
      })
    );
  });

  it("loads a cleanup preview and sends the exact destructive confirmation", async () => {
    const preview = {
      runId: "run-1",
      archived: true,
      terminal: true,
      eligible: [],
      skipped: [],
    };
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
      Response.json(init?.method === "POST" ? { queued: 0, preview } : preview)
    );
    vi.stubGlobal("fetch", fetchMock);
    const lifecycle = renderHook(
      () => ({
        preview: useFleetCleanupPreview("run-1", true),
        cleanup: useRequestFleetCleanup("run-1"),
      }),
      { wrapper: wrapper() }
    );

    await waitFor(() =>
      expect(lifecycle.result.current.preview.isSuccess).toBe(true)
    );
    await lifecycle.result.current.cleanup.mutateAsync({
      confirmation: "run-1",
      previewDigest: "a".repeat(64),
    });

    expect(fetchMock).toHaveBeenCalledWith("/api/fleet/runs/run-1/cleanup", {
      cache: "no-store",
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/fleet/runs/run-1/cleanup",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          confirm: true,
          confirmation: "run-1",
          previewDigest: "a".repeat(64),
          actor: "operator",
        }),
      })
    );
  });

  it("loads the bounded destructive cancellation inventory without caching", async () => {
    const preview = {
      runId: "run/a",
      complete: true,
      objectLimit: 128,
      truncatedKinds: [],
      excludedWorktreeCount: 0,
      owners: [],
      sessions: [],
      worktrees: [],
      branches: [],
      artifacts: [],
      effects: {
        stopActiveSessions: true,
        deleteVerifiedWorktrees: true,
        preserveBranches: true,
        preserveArtifactMetadata: true,
        artifactBodyRetentionDays: 30,
      },
    };
    const fetchMock = vi.fn(async () => Response.json(preview));
    vi.stubGlobal("fetch", fetchMock);
    const result = renderHook(
      () => useFleetCancellationPreview("run/a", true),
      { wrapper: wrapper() }
    );

    await waitFor(() => expect(result.result.current.isSuccess).toBe(true));
    expect(fetchMock).toHaveBeenCalledWith("/api/fleet/runs/run%2Fa/cancel", {
      cache: "no-store",
    });
    expect(result.result.current.data).toEqual(preview);
  });

  it("loads bounded historical analytics", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        runCount: 2,
        archivedRunCount: 1,
        runOutcomes: { completed: 1 },
        taskOutcomes: {},
        providerOutcomes: {},
        durations: {
          completedRuns: 1,
          averageSeconds: 10,
          maximumSeconds: 10,
        },
        budget: { configuredUsd: 5, reservedUsd: 0, spentUsd: 1 },
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const analytics = renderHook(() => useFleetAnalyticsQuery(true), {
      wrapper: wrapper(),
    });

    await waitFor(() => expect(analytics.result.current.isSuccess).toBe(true));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/fleet/analytics?limitRuns=100"
    );
    expect(analytics.result.current.data?.runCount).toBe(2);
  });

  it("polls merge readiness and requests an exact merge target", async () => {
    const status = {
      readiness: {
        runId: "run merge",
        requested: false,
        target: null,
        integrationState: "idle",
        readyTaskIds: [],
        waitingTaskIds: ["task-1"],
        mergedTaskIds: [],
        blockers: ["task-1 is waiting"],
        allTasksIntegrated: false,
        canFinalize: false,
      },
      integration: {
        state: "idle",
        target: null,
        requestedAt: null,
        requestedBy: null,
        requestKind: null,
        branch: null,
        worktree: null,
        baseSha: null,
        headSha: null,
        prNumber: null,
        prUrl: null,
        prHeadSha: null,
        mergeSha: null,
        error: null,
      },
      operations: [],
    };
    const fetchMock = vi.fn(async () => Response.json(status));
    vi.stubGlobal("fetch", fetchMock);
    const merge = renderHook(
      () => ({
        status: useFleetMergeStatus("run merge", true),
        request: useRequestFleetMerge("run merge"),
      }),
      { wrapper: wrapper() }
    );

    await waitFor(() =>
      expect(merge.result.current.status.isSuccess).toBe(true)
    );
    await merge.result.current.request.mutateAsync({
      target: "github_pr",
      expectedPlanHash: "1".repeat(64),
      expectedBaseSha: null,
      expectedIntegrationHeadSha: null,
    });

    expect(fetchMock).toHaveBeenCalledWith("/api/fleet/runs/run%20merge/merge");
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/fleet/runs/run%20merge/merge",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          target: "github_pr",
          expectedPlanHash: "1".repeat(64),
          expectedBaseSha: null,
          expectedIntegrationHeadSha: null,
        }),
      })
    );
  });

  it("loads the hash-bound advisory supervisor snapshot", async () => {
    const fetchMock = vi.fn(async () =>
      Response.json({
        version: 1,
        rulesVersion: 1,
        snapshotHash: "a".repeat(64),
        attention: [],
        recommendations: [],
      })
    );
    vi.stubGlobal("fetch", fetchMock);
    const supervisor = renderHook(
      () => useFleetSupervisorSnapshot("run/supervisor", true),
      { wrapper: wrapper() }
    );

    await waitFor(() => expect(supervisor.result.current.isSuccess).toBe(true));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/fleet/runs/run%2Fsupervisor/supervisor"
    );
    expect(supervisor.result.current.data?.snapshotHash).toBe("a".repeat(64));
  });

  it("sends exact task and worker operator preconditions", async () => {
    const response = {
      ok: true,
      action: "accepted",
      idempotent: false,
      run: {
        run: { id: "run/a" },
        tasks: [],
        workers: [],
        artifacts: [],
        verifications: [],
        events: [],
      },
    };
    const fetchMock = vi.fn(async () => Response.json(response));
    vi.stubGlobal("fetch", fetchMock);
    const controls = renderHook(
      () => ({
        retry: useRetryFleetTask("run/a", "task 1"),
        message: useMessageFleetWorker("run/a", "worker 1"),
      }),
      { wrapper: wrapper() }
    );
    const taskInput = {
      requestId: "request-task",
      expectedPlanHash: "b".repeat(64),
      expectedAttempt: 2,
      expectedHeadSha: "c".repeat(40),
    };
    const workerInput = {
      requestId: "request-worker",
      expectedAttempt: 3,
      expectedSessionId: "session-1",
      message: "Please report the blocker.",
    };

    await controls.result.current.retry.mutateAsync(taskInput);
    await controls.result.current.message.mutateAsync(workerInput);

    expect(fetchMock).toHaveBeenCalledWith(
      "/api/fleet/runs/run%2Fa/tasks/task%201/retry",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(taskInput),
      })
    );
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/fleet/runs/run%2Fa/workers/worker%201/message",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify(workerInput),
      })
    );
  });

  it("binds string merge targets to the cached run hashes", async () => {
    const runId = "run/merge";
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal("fetch", fetchMock);
    const client = new QueryClient({
      defaultOptions: {
        queries: { retry: false },
        mutations: { retry: false },
      },
    });
    client.setQueryData(fleetKeys.run(runId), {
      run: {
        id: runId,
        planHash: "p".repeat(64),
        automationBaseSha: "b".repeat(40),
        integrationHeadSha: "h".repeat(40),
      },
    });
    const Wrapper = ({ children }: { children: ReactNode }) =>
      createElement(QueryClientProvider, { client }, children);
    const { result } = renderHook(() => useRequestFleetMerge(runId), {
      wrapper: Wrapper,
    });

    await result.current.mutateAsync("github_pr");
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/fleet/runs/${encodeURIComponent(runId)}/merge`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          target: "github_pr",
          expectedPlanHash: "p".repeat(64),
          expectedBaseSha: "b".repeat(40),
          expectedIntegrationHeadSha: "h".repeat(40),
        }),
      }
    );

    client.setQueryData(fleetKeys.run(runId), { run: { id: runId } });
    await expect(result.current.mutateAsync("local")).rejects.toThrow(
      "Refresh the Fleet run before requesting an exact merge"
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("Fleet landing mutations", () => {
  const runId = "run/merge 1";
  const authInput = {
    target: "local" as const,
    expectedPlanHash: "1".repeat(64),
    expectedExecutionHash: "2".repeat(64),
    expectedBaseSha: "3".repeat(40),
    expectedIntegrationHeadSha: "4".repeat(40),
  };
  const recoveryInput = { ...authInput, expectedOperationId: "op-1" };
  const cases: Array<{
    name: string;
    useLanding: (id: string | null) => {
      mutateAsync: (input: never) => Promise<unknown>;
    };
    url: string;
    input: object;
    body: unknown;
    fallback: string;
  }> = [
    {
      name: "authorize",
      useLanding: useAuthorizeFleetLanding,
      url: `/api/fleet/runs/${encodeURIComponent(runId)}/merge/authorize`,
      input: authInput,
      body: authInput,
      fallback: "Failed to authorize Fleet landing",
    },
    {
      name: "retry",
      useLanding: useRetryFleetLanding,
      url: `/api/fleet/runs/${encodeURIComponent(runId)}/merge/retry`,
      input: recoveryInput,
      body: { action: "retry", ...recoveryInput },
      fallback: "Failed to retry Fleet landing",
    },
    {
      name: "abandon",
      useLanding: useAbandonFleetLanding,
      url: `/api/fleet/runs/${encodeURIComponent(runId)}/merge/retry`,
      input: recoveryInput,
      body: {
        action: "abandon",
        confirm: true,
        confirmation: runId,
        ...recoveryInput,
      },
      fallback: "Failed to abandon Fleet landing",
    },
  ];

  for (const row of cases) {
    it(`sends the exact ${row.name} request and updates merge caches`, async () => {
      const status = { integration: { state: "merging" } };
      const fetchMock = vi.fn(async () => Response.json(status));
      vi.stubGlobal("fetch", fetchMock);
      const client = new QueryClient({
        defaultOptions: {
          queries: { retry: false },
          mutations: { retry: false },
        },
      });
      client.setQueryData(fleetKeys.run(runId), { run: { id: runId } });
      client.setQueryData(fleetKeys.runs(), [{ id: runId }]);
      const Wrapper = ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client }, children);
      const { result } = renderHook(() => row.useLanding(runId), {
        wrapper: Wrapper,
      });

      await result.current.mutateAsync(row.input as never);

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(fetchMock).toHaveBeenCalledWith(row.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(row.body),
      });
      expect(client.getQueryData([...fleetKeys.run(runId), "merge"])).toEqual(
        status
      );
      expect(client.getQueryState(fleetKeys.run(runId))?.isInvalidated).toBe(
        true
      );
      expect(client.getQueryState(fleetKeys.runs())?.isInvalidated).toBe(true);
    });

    it(`throws ${row.name} fallback and null-run errors without retry`, async () => {
      const fetchMock = vi.fn(async () => Response.json({}, { status: 409 }));
      vi.stubGlobal("fetch", fetchMock);
      const { result } = renderHook(() => row.useLanding(runId), {
        wrapper: wrapper(),
      });

      await expect(
        result.current.mutateAsync(row.input as never)
      ).rejects.toThrow(row.fallback);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      const nullRun = renderHook(() => row.useLanding(null), {
        wrapper: wrapper(),
      });
      await expect(
        nullRun.result.current.mutateAsync(row.input as never)
      ).rejects.toThrow("No fleet run selected");
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
  }
});
