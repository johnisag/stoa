import {
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
// Type-only imports are erased at build, so pulling the pipeline types from the
// (server-touching) lib/pipeline module does NOT drag node builtins into the
// client bundle — the same trick data/dispatch/queries.ts uses for lib/dispatch.
import {
  isWorkflowRunTerminal,
  RUN_LIST_DEFAULT_LIMIT,
  type WorkflowRunListResponse,
  type WorkflowRunStatus,
  type WorkflowRunView,
} from "@/lib/pipeline/run-contract";
import { workflowApiError } from "./errors";
import { pipelineKeys } from "./keys";

/**
 * A fetched run's full view. Its status reads as the durable set
 * (WorkflowRunStatus): `interrupted` never appears in the in-process
 * PipelineRun type — it is stamped by startup reconciliation over persisted
 * rows — but the API returns it, so the client must accept it.
 */
export type RunView = Omit<WorkflowRunView, "status"> & {
  status: WorkflowRunStatus;
};

// ── reads ──

async function fetchRuns(offset: number): Promise<WorkflowRunListResponse> {
  const res = await fetch(
    `/api/pipelines?limit=${RUN_LIST_DEFAULT_LIMIT}&offset=${offset}`
  );
  if (!res.ok) throw new Error("Failed to load runs");
  const data = await res.json();
  return { runs: data.runs ?? [], nextOffset: data.nextOffset ?? null };
}

async function fetchRun(id: string): Promise<RunView> {
  const res = await fetch(`/api/pipelines/${id}`);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || "Pipeline run not found");
  return data.run as RunView;
}

/** A run still doing work — poll it fast; a terminal run never changes again. */
function isRunActive(run: RunView | undefined): boolean {
  return run != null && !isWorkflowRunTerminal(run.status);
}

/**
 * Recent runs, newest first, one page at a time (Load more via `nextOffset`).
 * Polls only while the view is open (enabled).
 */
export function useListRuns(enabled = true) {
  return useInfiniteQuery({
    queryKey: pipelineKeys.list(),
    queryFn: ({ pageParam }) => fetchRuns(pageParam),
    initialPageParam: 0,
    getNextPageParam: (lastPage) => lastPage.nextOffset,
    enabled,
    staleTime: 4000,
    refetchInterval: enabled ? 6000 : false,
  });
}

/**
 * One run's live state. Polls every 2.5s WHILE the run is active and stops once
 * it reaches a terminal status (a kept run never changes), so an open-but-done
 * run isn't hammered. `id` null disables the query (nothing selected).
 */
export function usePollRun(id: string | null, enabled = true) {
  return useQuery({
    queryKey: pipelineKeys.detail(id ?? "__disabled__"),
    queryFn: enabled && id ? () => fetchRun(id) : skipToken,
    staleTime: 1500,
    refetchInterval: (query) =>
      isRunActive(query.state.data as RunView | undefined) ? 2500 : false,
  });
}

// ── mutations ──

export interface StartRunInput {
  /** The saved workflow definition to run. */
  workflowId: string;
  /** The saved revision Start pins (a moved-on row 409s instead of running stale). */
  revision: number;
  /**
   * One key per Start intent — reused across double-clicks and operator retries
   * so a repeated POST replays the same run instead of spawning a duplicate.
   */
  idempotencyKey: string;
}

/**
 * Start a workflow run. Never auto-retries (starting spawns workers; react-query
 * retrying a POST could double-spawn — the operator re-confirms instead, with
 * the same idempotency key).
 */
export function useStartRun() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (input: StartRunInput): Promise<RunView> => {
      const res = await fetch("/api/pipelines", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input),
      });
      if (!res.ok) throw await workflowApiError(res, "Failed to start the run");
      return (await res.json()).run as RunView;
    },
    onSuccess: (run) => {
      qc.setQueryData(pipelineKeys.detail(run.id), run);
      qc.invalidateQueries({ queryKey: pipelineKeys.list() });
    },
  });
}

/**
 * Cancel an active run. Idempotent server-side — a repeat cancels nothing new
 * and returns the run — so the button may be pressed again after a failure.
 */
export function useCancelRun() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (id: string): Promise<RunView> => {
      const res = await fetch(`/api/pipelines/${id}/cancel`, {
        method: "POST",
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to cancel the run");
      return data.run as RunView;
    },
    onSuccess: (run) => {
      qc.setQueryData(pipelineKeys.detail(run.id), run);
      qc.invalidateQueries({ queryKey: pipelineKeys.list() });
    },
  });
}
