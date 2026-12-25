/**
 * Scheduled tasks — query contracts and hooks for /api/schedules (packet
 * V3-10). Types come only from lib/schedule-contract.ts (pure, client-safe).
 * The list pages through `nextOffset`; mutations never retry automatically (a
 * retried POST could create a second task or a second manual occurrence).
 */
import {
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import type {
  ScheduleDefinition,
  ScheduleListResponse,
  ScheduleOccurrence,
  ScheduleRunListResponse,
  ScheduleWriteBody,
} from "@/lib/schedule-contract";
import { SCHEDULE_ACTIVE_RUN_STATUSES } from "@/lib/schedule-contract";
import { scheduleKeys } from "./keys";

const PAGE_LIMIT = 50;

/** A refusal from the schedules API: the contract `{ error, code }` body plus
 * its status and the 409 extras (the blocking occurrence, the current
 * revision). */
export class ScheduleApiError extends Error {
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
    super(body.error || "The schedules request failed");
    this.name = "ScheduleApiError";
    this.status = status;
    this.code = body.code || "UNKNOWN";
    this.activeOccurrenceId = body.activeOccurrenceId ?? null;
    this.currentVersion = body.current?.version ?? null;
  }
}

async function readError(res: Response): Promise<never> {
  const body = await res.json().catch(() => ({}));
  throw new ScheduleApiError(res.status, body);
}

async function fetchSchedules(offset: number): Promise<ScheduleListResponse> {
  const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });
  if (offset > 0) params.set("offset", String(offset));
  const res = await fetch(`/api/schedules?${params.toString()}`);
  if (!res.ok) throw await readError(res);
  return (await res.json()) as ScheduleListResponse;
}

/** The bounded task list, one page at a time ("Load more" via nextOffset).
 * Polls every 5 s while any task's last occurrence is active, else 30 s. */
export function useSchedulesQuery() {
  return useInfiniteQuery({
    queryKey: scheduleKeys.list(),
    queryFn: ({ pageParam }) => fetchSchedules(pageParam),
    initialPageParam: 0,
    getNextPageParam: (lastPage) => lastPage.nextOffset,
    staleTime: 5000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: (query) =>
      flattenSchedulePages(query.state.data).some(
        (s) =>
          s.lastOccurrenceStatus != null &&
          SCHEDULE_ACTIVE_RUN_STATUSES.includes(s.lastOccurrenceStatus)
      )
        ? 5000
        : 30_000,
  });
}

/** All loaded tasks flattened, in server order (enabled first, soonest next). */
export function flattenSchedulePages(
  data: { pages: ScheduleListResponse[] } | undefined
): ScheduleDefinition[] {
  return data?.pages.flatMap((page) => page.schedules) ?? [];
}

async function fetchSchedule(id: string): Promise<ScheduleDefinition> {
  const res = await fetch(`/api/schedules/${id}`);
  if (!res.ok) throw await readError(res);
  return ((await res.json()) as { schedule: ScheduleDefinition }).schedule;
}

/** One task. `id` null disables the query (nothing selected). */
export function useScheduleQuery(id: string | null, faster = false) {
  return useQuery({
    queryKey: scheduleKeys.detail(id ?? "__disabled__"),
    queryFn: id ? () => fetchSchedule(id) : skipToken,
    enabled: !!id,
    staleTime: 5000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: faster ? 5000 : 30_000,
  });
}

async function fetchRuns(
  id: string,
  offset: number
): Promise<ScheduleRunListResponse> {
  const params = new URLSearchParams({ limit: String(PAGE_LIMIT) });
  if (offset > 0) params.set("offset", String(offset));
  const res = await fetch(`/api/schedules/${id}/runs?${params.toString()}`);
  if (!res.ok) throw await readError(res);
  return (await res.json()) as ScheduleRunListResponse;
}

/** A run the target is still working on (skip-overlap blocks the next one). */
export function isOccurrenceActive(
  run: ScheduleOccurrence | undefined
): boolean {
  return (
    run != null &&
    (run.status === "dispatching" ||
      run.status === "waiting_approval" ||
      run.status === "running")
  );
}

/**
 * The immutable occurrence history of one task, newest first, paged. Polls
 * fast while any loaded occurrence is still active and settles back to the
 * slow tick once everything is terminal — a terminal occurrence never changes.
 */
export function useScheduleRunsQuery(id: string | null, enabled = true) {
  return useInfiniteQuery({
    queryKey: scheduleKeys.runs(id ?? "__disabled__"),
    queryFn: ({ pageParam }) => fetchRuns(id as string, pageParam),
    initialPageParam: 0,
    getNextPageParam: (lastPage) => lastPage.nextOffset,
    enabled: enabled && !!id,
    staleTime: 5000,
    refetchOnWindowFocus: true,
    refetchOnReconnect: true,
    refetchInterval: (query) =>
      (query.state.data?.pages ?? []).some((page) =>
        page.runs.some((run) => isOccurrenceActive(run))
      )
        ? 5000
        : 30_000,
  });
}

/** Loaded occurrences of one task flattened, newest first. */
export function flattenRunPages(
  data: { pages: ScheduleRunListResponse[] } | undefined
): ScheduleOccurrence[] {
  return data?.pages.flatMap((page) => page.runs) ?? [];
}

/** One idempotency key per Run-now intent — a double-click or a retry replays
 * the SAME manual occurrence instead of spawning a second one. */
export function newScheduleIdempotencyKey(): string {
  return `manual-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function useCreateSchedule() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (
      body: ScheduleWriteBody
    ): Promise<ScheduleDefinition> => {
      const res = await fetch("/api/schedules", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw await readError(res);
      return ((await res.json()) as { schedule: ScheduleDefinition }).schedule;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: scheduleKeys.list() }),
  });
}

export function useUpdateSchedule() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (input: {
      id: string;
      version: number;
      body: Partial<ScheduleWriteBody>;
    }): Promise<ScheduleDefinition> => {
      const res = await fetch(`/api/schedules/${input.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...input.body, version: input.version }),
      });
      if (!res.ok) throw await readError(res);
      return ((await res.json()) as { schedule: ScheduleDefinition }).schedule;
    },
    onSuccess: (schedule) => {
      qc.setQueryData(scheduleKeys.detail(schedule.id), schedule);
      void qc.invalidateQueries({ queryKey: scheduleKeys.list() });
    },
  });
}

/** Enable / pause (SCH-UI-04): the same PATCH with only the enabled flag and
 * the current revision, so two surfaces can't silently overwrite each other. */
export function useSetScheduleEnabled() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (input: {
      id: string;
      version: number;
      enabled: boolean;
    }): Promise<ScheduleDefinition> => {
      const res = await fetch(`/api/schedules/${input.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          enabled: input.enabled,
          version: input.version,
        }),
      });
      if (!res.ok) throw await readError(res);
      return ((await res.json()) as { schedule: ScheduleDefinition }).schedule;
    },
    onSuccess: (schedule) => {
      qc.setQueryData(scheduleKeys.detail(schedule.id), schedule);
      void qc.invalidateQueries({ queryKey: scheduleKeys.list() });
    },
  });
}

/** Run now (SCH-021). A 409 OVERLAP_CONFLICT carries the blocking
 * occurrence's id — the caller links to it instead of toasting alone. */
export function useRunScheduleNow() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (input: {
      id: string;
      idempotencyKey: string;
    }): Promise<{ occurrence: ScheduleOccurrence; created: boolean }> => {
      const res = await fetch(`/api/schedules/${input.id}/run`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idempotencyKey: input.idempotencyKey }),
      });
      if (!res.ok) throw await readError(res);
      return (await res.json()) as {
        occurrence: ScheduleOccurrence;
        created: boolean;
      };
    },
    onSuccess: (_data, input) => {
      void qc.invalidateQueries({
        queryKey: scheduleKeys.runs(input.id),
      });
      void qc.invalidateQueries({ queryKey: scheduleKeys.list() });
    },
  });
}

export function useCancelScheduleOccurrence() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (input: {
      id: string;
      runId: string;
    }): Promise<ScheduleOccurrence> => {
      const res = await fetch(
        `/api/schedules/${input.id}/runs/${input.runId}/cancel`,
        { method: "POST" }
      );
      if (!res.ok) throw await readError(res);
      return ((await res.json()) as { occurrence: ScheduleOccurrence })
        .occurrence;
    },
    onSuccess: (_data, input) => {
      void qc.invalidateQueries({ queryKey: scheduleKeys.runs(input.id) });
      void qc.invalidateQueries({ queryKey: scheduleKeys.list() });
    },
  });
}

/** Archive — the DEFAULT removal: hidden, paused, every occurrence kept. */
export function useArchiveSchedule() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (id: string): Promise<ScheduleDefinition> => {
      const res = await fetch(`/api/schedules/${id}/archive`, {
        method: "POST",
      });
      if (!res.ok) throw await readError(res);
      return ((await res.json()) as { schedule: ScheduleDefinition }).schedule;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: scheduleKeys.list() }),
  });
}

/** Physical delete — the separate destructive operation; the run history is
 * cascaded away. */
export function useDeleteSchedule() {
  const qc = useQueryClient();
  return useMutation({
    retry: 0,
    mutationFn: async (id: string): Promise<{ removed: boolean }> => {
      const res = await fetch(`/api/schedules/${id}`, { method: "DELETE" });
      if (!res.ok) throw await readError(res);
      return (await res.json()) as { removed: boolean };
    },
    onSuccess: (_data, id) => {
      qc.removeQueries({ queryKey: scheduleKeys.detail(id) });
      qc.removeQueries({ queryKey: scheduleKeys.runs(id) });
      void qc.invalidateQueries({ queryKey: scheduleKeys.list() });
    },
  });
}
