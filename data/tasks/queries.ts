/**
 * Durable Tasks — React Query hooks for /api/tasks ONLY. Types come from
 * lib/schedule-contract.ts (pure, client-safe). Mutations never auto-retry.
 */
import {
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type {
  TaskDefinition,
  TaskListResponse,
  TaskOccurrence,
  TaskOccurrenceListResponse,
  TaskWriteBody,
} from "@/lib/schedule-contract";
import { taskKeys } from "./keys";

const PAGE_LIMIT = 50;

/** A refusal from /api/tasks: `{ error, code }` plus 409 extras. */
export class TaskApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly activeOccurrenceId: string | null;
  readonly currentVersion: number | null;

  constructor(
    status: number,
    body: {
      error?: string;
      code?: string;
      activeOccurrenceId?: string;
      current?: { version?: number };
    }
  ) {
    super(body.error || "The tasks request failed");
    this.name = "TaskApiError";
    this.status = status;
    this.code = body.code || "UNKNOWN";
    this.activeOccurrenceId = body.activeOccurrenceId ?? null;
    this.currentVersion = body.current?.version ?? null;
  }
}

async function readError(res: Response): Promise<never> {
  const body = await res.json().catch(() => ({}));
  throw new TaskApiError(res.status, body);
}

async function fetchTasks(offset: number): Promise<TaskListResponse> {
  const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });
  if (offset > 0) params.set("offset", String(offset));
  const res = await fetch(`/api/tasks?${params.toString()}`);
  if (!res.ok) throw await readError(res);
  return (await res.json()) as TaskListResponse;
}

export function isOccurrenceActive(
  occ: TaskOccurrence | undefined | null
): boolean {
  return occ?.status === "dispatching";
}

export function useTasksQuery() {
  return useInfiniteQuery({
    queryKey: taskKeys.list(),
    queryFn: ({ pageParam }) => fetchTasks(pageParam),
    initialPageParam: 0,
    getNextPageParam: (lastPage) => lastPage.nextOffset,
    staleTime: 5000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: (query) =>
      flattenTaskPages(query.state.data).some(
        (t) => t.lastOccurrenceStatus === "dispatching"
      )
        ? 5000
        : 30_000,
  });
}

export function flattenTaskPages(
  data: { pages: TaskListResponse[] } | undefined
): TaskDefinition[] {
  return data?.pages.flatMap((page) => page.tasks) ?? [];
}

async function fetchTask(id: string): Promise<TaskDefinition> {
  const res = await fetch(`/api/tasks/${encodeURIComponent(id)}`);
  if (!res.ok) throw await readError(res);
  return ((await res.json()) as { task: TaskDefinition }).task;
}

export function useTaskQuery(id: string | null, faster = false) {
  return useQuery({
    queryKey: taskKeys.detail(id ?? "__disabled__"),
    queryFn: id ? () => fetchTask(id) : skipToken,
    enabled: !!id,
    staleTime: 5000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: faster ? 5000 : 30_000,
  });
}

async function fetchOccurrences(
  id: string,
  offset: number
): Promise<TaskOccurrenceListResponse> {
  const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });
  if (offset > 0) params.set("offset", String(offset));
  const res = await fetch(
    `/api/tasks/${encodeURIComponent(id)}/occurrences?${params.toString()}`
  );
  if (!res.ok) throw await readError(res);
  return (await res.json()) as TaskOccurrenceListResponse;
}

export function useTaskOccurrencesQuery(id: string | null, enabled = true) {
  return useInfiniteQuery({
    queryKey: taskKeys.occurrences(id ?? "__disabled__"),
    queryFn: ({ pageParam }) => fetchOccurrences(id as string, pageParam),
    initialPageParam: 0,
    getNextPageParam: (lastPage) => lastPage.nextOffset,
    enabled: enabled && !!id,
    staleTime: 5000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: (query) =>
      (query.state.data?.pages ?? []).some((page) =>
        page.occurrences.some((occ) => isOccurrenceActive(occ))
      )
        ? 5000
        : 30_000,
  });
}

export function flattenOccurrencePages(
  data: { pages: TaskOccurrenceListResponse[] } | undefined
): TaskOccurrence[] {
  return data?.pages.flatMap((page) => page.occurrences) ?? [];
}

export function newTaskIdempotencyKey(): string {
  return `manual-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function useInvalidateTask() {
  const qc = useQueryClient();
  return (task: TaskDefinition) => {
    qc.setQueryData(taskKeys.detail(task.id), task);
    void qc.invalidateQueries({ queryKey: taskKeys.list() });
    void qc.invalidateQueries({
      queryKey: taskKeys.occurrences(task.id),
    });
  };
}

export function useCreateTask() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (body: TaskWriteBody): Promise<TaskDefinition> => {
      const res = await fetch("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw await readError(res);
      return ((await res.json()) as { task: TaskDefinition }).task;
    },
    onSuccess: (task) => {
      qc.setQueryData(taskKeys.detail(task.id), task);
      void qc.invalidateQueries({ queryKey: taskKeys.list() });
    },
  });
}

export function useUpdateTask() {
  const invalidate = useInvalidateTask();
  return useMutation({
    retry: 0,
    mutationFn: async (input: {
      id: string;
      body: Partial<TaskWriteBody>;
    }): Promise<TaskDefinition> => {
      const res = await fetch(`/api/tasks/${encodeURIComponent(input.id)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(input.body),
      });
      if (!res.ok) throw await readError(res);
      return ((await res.json()) as { task: TaskDefinition }).task;
    },
    onSuccess: invalidate,
  });
}

export function usePauseTask() {
  const invalidate = useInvalidateTask();
  return useMutation({
    retry: 0,
    mutationFn: async (input: {
      id: string;
      version?: number;
    }): Promise<TaskDefinition> => {
      const res = await fetch(
        `/api/tasks/${encodeURIComponent(input.id)}/pause`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            input.version !== undefined ? { version: input.version } : {}
          ),
        }
      );
      if (!res.ok) throw await readError(res);
      return ((await res.json()) as { task: TaskDefinition }).task;
    },
    onSuccess: invalidate,
  });
}

export function useResumeTask() {
  const invalidate = useInvalidateTask();
  return useMutation({
    retry: 0,
    mutationFn: async (input: {
      id: string;
      version?: number;
    }): Promise<TaskDefinition> => {
      const res = await fetch(
        `/api/tasks/${encodeURIComponent(input.id)}/resume`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(
            input.version !== undefined ? { version: input.version } : {}
          ),
        }
      );
      if (!res.ok) throw await readError(res);
      return ((await res.json()) as { task: TaskDefinition }).task;
    },
    onSuccess: invalidate,
  });
}

export function useRunTaskNow() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (input: {
      id: string;
      idempotencyKey: string;
      version?: number;
    }): Promise<{ occurrence: TaskOccurrence; created: boolean }> => {
      const res = await fetch(
        `/api/tasks/${encodeURIComponent(input.id)}/run`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            idempotencyKey: input.idempotencyKey,
            ...(input.version !== undefined ? { version: input.version } : {}),
          }),
        }
      );
      if (!res.ok) throw await readError(res);
      return (await res.json()) as {
        occurrence: TaskOccurrence;
        created: boolean;
      };
    },
    onSuccess: (_data, input) => {
      void qc.invalidateQueries({
        queryKey: taskKeys.occurrences(input.id),
      });
      void qc.invalidateQueries({ queryKey: taskKeys.detail(input.id) });
      void qc.invalidateQueries({ queryKey: taskKeys.list() });
    },
  });
}

export function useDeleteTask() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (id: string): Promise<{ removed: boolean }> => {
      const res = await fetch(`/api/tasks/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (!res.ok) throw await readError(res);
      return (await res.json()) as { removed: boolean };
    },
    onSuccess: (_data, id) => {
      qc.removeQueries({ queryKey: taskKeys.detail(id) });
      qc.removeQueries({ queryKey: taskKeys.occurrences(id) });
      void qc.invalidateQueries({ queryKey: taskKeys.list() });
    },
  });
}
