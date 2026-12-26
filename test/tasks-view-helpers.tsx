// @vitest-environment jsdom
import { render } from "@testing-library/react";
import type { ReactElement } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { vi } from "vitest";
import { TasksView } from "@/components/views/TasksView";
import type {
  TaskAction,
  TaskDefinition,
  TaskOccurrence,
  TaskWriteBody,
} from "@/lib/schedule-contract";

/**
 * Shared stateful fetch mock + render helpers for the TasksView suites.
 * Plain module (not a test file). Mocks ONLY /api/tasks, /api/sessions and
 * /api/projects; every other URL returns 404 and is recorded for assertions.
 */

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

let seq = 0;

export function makeTask(
  overrides: Partial<TaskDefinition> = {}
): TaskDefinition {
  seq += 1;
  const id = overrides.id ?? `task-${seq}`;
  const action: TaskAction = overrides.action ?? {
    kind: "queue_prompt",
    sessionId: "s1",
    prompt: "Run the checks",
  };
  return {
    id,
    name: overrides.name ?? `Task ${seq}`,
    enabled: overrides.enabled ?? true,
    version: overrides.version ?? 1,
    action,
    actionHash: overrides.actionHash ?? "a".repeat(64),
    schedule: overrides.schedule ?? {
      kind: "daily",
      hour: 9,
      minute: 0,
    },
    timezone: "timezone" in overrides ? (overrides.timezone ?? null) : "UTC",
    missedPolicy: overrides.missedPolicy ?? "skip",
    nextRunAt:
      "nextRunAt" in overrides
        ? (overrides.nextRunAt ?? null)
        : "2026-06-11T09:00:00.000Z",
    lastRunAt: overrides.lastRunAt ?? null,
    lastOccurrenceId: overrides.lastOccurrenceId ?? null,
    lastOccurrenceStatus: overrides.lastOccurrenceStatus ?? null,
    lastError: overrides.lastError ?? null,
    createdAt: overrides.createdAt ?? "2026-06-10T08:00:00.000Z",
    updatedAt: overrides.updatedAt ?? "2026-06-10T08:00:00.000Z",
  };
}

export function makeOccurrence(
  overrides: Partial<TaskOccurrence> = {}
): TaskOccurrence {
  seq += 1;
  return {
    id: overrides.id ?? `occ-${seq}`,
    taskId: overrides.taskId ?? "task-1",
    version: overrides.version ?? 1,
    kind: overrides.kind ?? "queue_prompt",
    scheduledFor: overrides.scheduledFor ?? "2026-06-10T09:00:00.000Z",
    status: overrides.status ?? "delivered",
    actor: overrides.actor ?? "scheduler",
    sessionId: "sessionId" in overrides ? (overrides.sessionId ?? null) : "s1",
    failureCode: overrides.failureCode ?? null,
    errorSummary: overrides.errorSummary ?? null,
    createdAt: overrides.createdAt ?? "2026-06-10T09:00:00.000Z",
    startedAt:
      "startedAt" in overrides
        ? (overrides.startedAt ?? null)
        : "2026-06-10T09:00:00.000Z",
    endedAt:
      "endedAt" in overrides
        ? (overrides.endedAt ?? null)
        : "2026-06-10T09:00:01.000Z",
  };
}

export interface RecordedCall {
  method: string;
  path: string;
  body: unknown;
}

export interface TaskMockState {
  tasks: TaskDefinition[];
  occurrences: Record<string, TaskOccurrence[]>;
  sessions: Array<{ id: string; name: string; status?: string }>;
  projects: Array<{ id: string; name: string }>;
  failListWith?: { status: number; body: unknown };
  failCreateWith?: { status: number; body: unknown };
}

export function defaultTaskMockState(
  overrides: Partial<TaskMockState> = {}
): TaskMockState {
  return {
    tasks: [],
    occurrences: {},
    sessions: [{ id: "s1", name: "Main session", status: "idle" }],
    projects: [{ id: "p1", name: "Stoa repo" }],
    ...overrides,
  };
}

export function installTaskFetchMock(state: TaskMockState): RecordedCall[] {
  const calls: RecordedCall[] = [];
  const runKeys = new Map<string, TaskOccurrence>();

  const mockFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const raw =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const u = new URL(raw, "http://localhost");
    const method = (init?.method ?? "GET").toUpperCase();
    const body =
      typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path: `${u.pathname}${u.search}`, body });

    if (u.pathname === "/api/sessions" && method === "GET") {
      return jsonResponse({ sessions: state.sessions });
    }
    if (u.pathname === "/api/projects" && method === "GET") {
      return jsonResponse({ projects: state.projects });
    }
    if (u.pathname === "/api/tasks" && method === "GET") {
      if (state.failListWith) {
        return jsonResponse(state.failListWith.body, state.failListWith.status);
      }
      const offset = Number(u.searchParams.get("offset") ?? "0");
      const limit = Number(u.searchParams.get("limit") ?? "50");
      const slice = state.tasks.slice(offset, offset + limit);
      const nextOffset =
        offset + slice.length < state.tasks.length
          ? offset + slice.length
          : null;
      return jsonResponse({ tasks: slice, nextOffset });
    }
    if (u.pathname === "/api/tasks" && method === "POST") {
      if (state.failCreateWith) {
        return jsonResponse(
          state.failCreateWith.body,
          state.failCreateWith.status
        );
      }
      const write = body as TaskWriteBody;
      const task = makeTask({
        name: write.name ?? "",
        enabled: write.enabled ?? true,
        action: write.action,
        schedule: write.schedule,
        timezone: write.timezone ?? null,
        missedPolicy: write.missedPolicy ?? "skip",
        nextRunAt:
          write.schedule.kind === "once"
            ? write.schedule.runAt
            : new Date(Date.now() + 60 * 60_000).toISOString(),
      });
      state.tasks.push(task);
      state.occurrences[task.id] = [];
      return jsonResponse({ task }, 201);
    }

    const m = /^\/api\/tasks\/([^/]+)(?:\/(.*))?$/.exec(u.pathname);
    if (m) {
      const id = decodeURIComponent(m[1]);
      const sub = m[2] ?? "";
      const task = state.tasks.find((t) => t.id === id);
      if (!task) return jsonResponse({ error: "not found" }, 404);

      if (sub === "" && method === "GET") return jsonResponse({ task });
      if (sub === "" && method === "PATCH") {
        const patch = body as Partial<TaskWriteBody> & { version?: number };
        if (patch.name !== undefined) task.name = patch.name;
        if (patch.action !== undefined) {
          task.action = patch.action;
          task.version += 1;
        }
        if (patch.schedule !== undefined) {
          task.schedule = patch.schedule;
          task.version += 1;
        }
        if (patch.timezone !== undefined) task.timezone = patch.timezone;
        if (patch.missedPolicy !== undefined)
          task.missedPolicy = patch.missedPolicy;
        if (patch.enabled !== undefined) task.enabled = patch.enabled;
        if (!task.enabled) task.nextRunAt = null;
        else if (!task.nextRunAt)
          task.nextRunAt = new Date(Date.now() + 3600_000).toISOString();
        return jsonResponse({ task });
      }
      if (sub === "" && method === "DELETE") {
        state.tasks = state.tasks.filter((t) => t.id !== id);
        delete state.occurrences[id];
        return jsonResponse({ removed: true });
      }
      if (sub === "pause" && method === "POST") {
        task.enabled = false;
        task.nextRunAt = null;
        return jsonResponse({ task });
      }
      if (sub === "resume" && method === "POST") {
        task.enabled = true;
        task.nextRunAt = new Date(Date.now() + 3600_000).toISOString();
        return jsonResponse({ task });
      }
      if (sub === "run" && method === "POST") {
        const active = (state.occurrences[id] ?? []).find(
          (o) => o.status === "dispatching"
        );
        if (active) {
          return jsonResponse(
            {
              error: "an occurrence of this task is already active",
              code: "OVERLAP_CONFLICT",
              activeOccurrenceId: active.id,
            },
            409
          );
        }
        const key = String(body?.idempotencyKey ?? "");
        const prev = runKeys.get(key);
        if (prev) return jsonResponse({ occurrence: prev, created: false });
        const nowIso = new Date().toISOString();
        const occ = makeOccurrence({
          id: `occ-run-${key || seq++}`,
          taskId: id,
          kind: task.action.kind,
          status: "delivered",
          actor: "operator",
          version: task.version,
          scheduledFor: nowIso,
          sessionId:
            task.action.kind === "queue_prompt"
              ? task.action.sessionId
              : "sess-new",
          startedAt: nowIso,
          endedAt: nowIso,
        });
        runKeys.set(key, occ);
        state.occurrences[id] = [occ, ...(state.occurrences[id] ?? [])];
        task.lastRunAt = nowIso;
        task.lastOccurrenceId = occ.id;
        task.lastOccurrenceStatus = "delivered";
        return jsonResponse({ occurrence: occ, created: true }, 201);
      }
      if (sub === "occurrences" && method === "GET") {
        const all = state.occurrences[id] ?? [];
        const offset = Number(u.searchParams.get("offset") ?? "0");
        const limit = Number(u.searchParams.get("limit") ?? "50");
        const slice = all.slice(offset, offset + limit);
        const nextOffset =
          offset + slice.length < all.length ? offset + slice.length : null;
        return jsonResponse({ occurrences: slice, nextOffset });
      }
    }

    return jsonResponse({ error: `unexpected ${method} ${raw}` }, 404);
  };

  vi.stubGlobal("fetch", vi.fn(mockFetch));
  return calls;
}

export function renderTasksView(
  props: Parameters<typeof TasksView>[0] = {},
  queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: 0 },
    },
  })
): ReturnType<typeof render> & { queryClient: QueryClient } {
  const view = render(
    (
      <QueryClientProvider client={queryClient}>
        <TasksView {...props} />
      </QueryClientProvider>
    ) as ReactElement
  );
  return Object.assign(view, { queryClient });
}
