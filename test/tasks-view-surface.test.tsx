// @vitest-environment jsdom
import { readFileSync } from "fs";
import { join } from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import {
  jsonResponse,
  pressEnter,
  renderTasksView,
  stubTaskFetch,
} from "./tasks-view-helpers";
import { setPendingTasksTarget } from "@/lib/tasks-intake";
import { scheduleKeys } from "@/data/schedules/keys";
import type {
  ScheduleDefinition,
  ScheduleOccurrence,
} from "@/lib/schedule-contract";

// Packet V3-10 surface: SCH-UI-001…005 against mocked /api/schedules routes.
// No network, no agent CLIs, no database.

const squash = (code: string) => code.replace(/\s+/g, "");

function makeSchedule(
  overrides: Partial<ScheduleDefinition> = {}
): ScheduleDefinition {
  return {
    id: "sched-1",
    name: "Nightly check",
    enabled: true,
    version: 3,
    action: { kind: "send_prompt", sessionId: "sess-1", prompt: "run it" },
    actionHash: "hash-1",
    schedule: { kind: "daily", hour: 9, minute: 0 },
    recurrence: null,
    timezone: "UTC",
    missedPolicy: "skip",
    nextRunAt: "2027-01-05T09:00:00.000Z",
    lastOccurrenceId: null,
    lastError: null,
    actor: "operator",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeRun(
  overrides: Partial<ScheduleOccurrence> = {}
): ScheduleOccurrence {
  return {
    id: "run-1",
    scheduleId: "sched-1",
    scheduleVersion: 3,
    scheduledFor: "2027-01-04T09:00:00.000Z",
    status: "delivered",
    sessionId: "sess-1",
    runId: null,
    turnId: null,
    failureCode: null,
    errorSummary: null,
    actor: "scheduler",
    createdAt: "2027-01-04T09:00:01.000Z",
    startedAt: "2027-01-04T09:00:02.000Z",
    endedAt: null,
    ...overrides,
  };
}

const TASK_A = makeSchedule();
const TASK_B = makeSchedule({
  id: "sched-2",
  name: "Morning brief",
  enabled: false,
  nextRunAt: null,
  lastError: "target session missing",
  schedule: null,
  recurrence: "hourly",
  actor: "assistant_proposal",
  action: {
    kind: "create_session",
    projectId: "proj-1",
    agentType: "claude",
    model: null,
    name: "brief",
    prompt: "write the brief",
  },
});
const TASK_C = makeSchedule({
  id: "sched-3",
  name: "Later task",
  nextRunAt: null,
  schedule: { kind: "weekly", weekdays: [1], hour: 8, minute: 30 },
  action: { kind: "send_prompt", sessionId: "sess-2", prompt: "go" },
});

/** A routing stub with per-method overrides and recorded calls. */
function installRouter(fixtures: {
  list?: unknown;
  page2?: unknown;
  detail?: unknown;
  runs?: unknown;
  onCall?: (
    method: string,
    path: string,
    body: unknown
  ) => Response | Promise<Response> | undefined;
}) {
  const calls: { method: string; path: string; body: unknown }[] = [];
  stubTaskFetch((path, url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    let body: unknown = null;
    if (typeof init?.body === "string" && init.body.trim()) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    const handled = fixtures.onCall?.(method, path, body);
    if (handled) return handled;
    if (path === "/api/schedules") {
      const offset = Number(url.searchParams.get("offset") ?? 0);
      if (offset > 0)
        return jsonResponse(
          fixtures.page2 ?? { schedules: [], nextOffset: null }
        );
      return jsonResponse(
        fixtures.list ?? {
          schedules: [TASK_A, TASK_B, TASK_C],
          nextOffset: null,
        }
      );
    }
    if (method === "POST" && /\/archive$/.test(path))
      return jsonResponse({
        schedule: fixtures.detail ?? TASK_A,
      });
    if (method === "POST" && /\/runs\/[^/]+\/cancel$/.test(path))
      return jsonResponse({
        occurrence: makeRun({ status: "canceled" }),
      });
    if (/\/runs$/.test(path))
      return jsonResponse(fixtures.runs ?? { runs: [], nextOffset: null });
    if (/^\/api\/schedules\/[^/]+$/.test(path)) {
      if (method === "DELETE") return jsonResponse({ removed: true });
      if (method === "PATCH") {
        // Echo the patched enabled flag back (the optimistic-concurrency
        // round trip the form/detail rely on).
        const current = (fixtures.detail ?? TASK_A) as ScheduleDefinition;
        const nextEnabled = (body as { enabled?: boolean })?.enabled;
        return jsonResponse({
          schedule: {
            ...current,
            enabled:
              typeof nextEnabled === "boolean" ? nextEnabled : current.enabled,
          },
        });
      }
      return jsonResponse({
        schedule: fixtures.detail ?? TASK_A,
      });
    }
    if (path === "/api/sessions")
      return jsonResponse({
        sessions: [
          { id: "sess-1", name: "api-fixes" },
          { id: "sess-2", name: "docs" },
        ],
        groups: [],
      });
    if (path === "/api/projects")
      return jsonResponse({
        projects: [{ id: "proj-1", name: "Stoa" }],
      });
    if (path === "/api/saved-workflows")
      return jsonResponse({
        workflows: [{ id: "wf-1", name: "Nightly suite", revision: 4 }],
      });
    return jsonResponse({ error: "not found" }, 404);
  }, calls);
  return calls;
}

async function openDetail(name = "Nightly check") {
  fireEvent.click(await screen.findByRole("button", { name: /Nightly check/ }));
  await screen.findByRole("heading", { name });
}

describe("task list (SCH-UI-001)", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      value: true,
    });
  });

  it("shows name, enabled state, next occurrence, target, cadence and outcome per row", async () => {
    installRouter({});
    renderTasksView();
    // Enabled row: the next local occurrence formatted in the task's zone.
    expect(await screen.findByText("Nightly check")).toBeTruthy();
    expect(screen.getByText("Jan 5, 09:00")).toBeTruthy();
    expect(screen.getByText("Prompt → api-fixes")).toBeTruthy();
    expect(screen.getByText("Daily at 9:00")).toBeTruthy();
    // Paused row says Paused; a task with no next run says so.
    expect(screen.getAllByText("Paused").length).toBeGreaterThan(0);
    // The paused legacy proposal names its target and its legacy cadence.
    expect(screen.getByText("New Claude Code session in Stoa")).toBeTruthy();
    expect(screen.getByText("Legacy hourly cadence")).toBeTruthy();
    // The last outcome falls back to the bounded diagnostic.
    expect(screen.getByText("Last error: target session missing")).toBeTruthy();
    // A proposal is marked, and enabling it is the human confirmation.
    expect(screen.getByText("Proposed")).toBeTruthy();
    // An enabled task with no future occurrence says so.
    expect(screen.getByText("No future run")).toBeTruthy();
  });

  it("renders the server's last outcome without opening task detail", async () => {
    installRouter({
      list: {
        schedules: [
          makeSchedule({
            lastOccurrenceId: "run-failed",
            lastOccurrenceStatus: "failed",
          }),
        ],
        nextOffset: null,
      },
    });
    renderTasksView();
    expect(await screen.findByText("Last: Failed")).toBeTruthy();
    expect(screen.queryByText("No runs yet")).toBeNull();
  });

  it("marks an MCP-created task as a proposal requiring human enablement", async () => {
    installRouter({
      list: {
        schedules: [makeSchedule({ actor: "mcp", enabled: false })],
        nextOffset: null,
      },
    });
    renderTasksView();
    expect(await screen.findByText("Proposed")).toBeTruthy();
  });

  it("consumes a deep link that arrives while Tasks is already mounted", async () => {
    installRouter({
      detail: TASK_A,
      runs: {
        runs: [makeRun({ id: "run-live", status: "waiting_approval" })],
        nextOffset: null,
      },
    });
    renderTasksView();
    await screen.findByText("Nightly check");

    act(() => {
      setPendingTasksTarget({
        scheduleId: "sched-1",
        occurrenceId: "run-live",
      });
    });

    await screen.findByRole("heading", { name: "Nightly check" });
    await waitFor(() =>
      expect(document.getElementById("occ-run-live")?.className).toContain(
        "ring-1"
      )
    );
  });

  it("pages: Load more fetches the next offset and then disappears", async () => {
    const calls = installRouter({
      list: { schedules: [TASK_A, TASK_B], nextOffset: 50 },
      page2: { schedules: [TASK_C], nextOffset: null },
    });
    renderTasksView();
    const loadMore = await screen.findByRole("button", { name: "Load more" });
    fireEvent.click(loadMore);
    expect(await screen.findByText("Later task")).toBeTruthy();
    await waitFor(() =>
      expect(calls.some((c) => c.path.includes("offset=50"))).toBe(true)
    );
    expect(screen.queryByRole("button", { name: "Load more" })).toBeNull();
  });

  it("loading shows skeletons, never a false empty state", async () => {
    const holder: { release?: () => void } = {};
    const gate = new Promise<Response>((resolve) => {
      holder.release = () =>
        resolve(jsonResponse({ schedules: [], nextOffset: null }));
    });
    stubTaskFetch((path) => {
      if (path === "/api/schedules") return gate;
      return jsonResponse({
        sessions: [],
        groups: [],
        projects: [],
        workflows: [],
      });
    });
    renderTasksView();
    expect(screen.getByLabelText("Loading tasks")).toBeTruthy();
    expect(screen.queryByText("No scheduled tasks")).toBeNull();
    holder.release?.();
    await screen.findByText("No scheduled tasks");
  });

  it("error has a distinct retry state", async () => {
    stubTaskFetch((path) => {
      if (path === "/api/schedules")
        return jsonResponse({ error: "boom" }, 500);
      return jsonResponse({ error: "not found" }, 404);
    });
    renderTasksView();
    expect(await screen.findByText("Failed to load tasks")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Retry" })).toBeTruthy();
    expect(screen.queryByText("No scheduled tasks")).toBeNull();
  });

  it("offline is its own state, distinct from error and empty", async () => {
    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      value: false,
    });
    stubTaskFetch(() => jsonResponse({ error: "unreachable" }, 500));
    renderTasksView();
    expect(await screen.findByText("You are offline")).toBeTruthy();
    expect(screen.queryByText("Failed to load tasks")).toBeNull();
    expect(screen.queryByText("No scheduled tasks")).toBeNull();
  });

  it("a poll over shown data is a quiet stale state, not a skeleton", async () => {
    const calls = installRouter({});
    renderTasksView();
    await screen.findByText("Nightly check");
    // Pause invalidates the list; make the refetch hang while old rows show.
    await openDetail();
    const pending = new Promise<Response>(() => {});
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), "http://localhost");
        const method = (init?.method ?? "GET").toUpperCase();
        calls.push({ method, path: url.pathname + url.search, body: null });
        if (method === "GET" && url.pathname === "/api/schedules")
          return pending;
        if (method === "PATCH" && url.pathname === "/api/schedules/sched-1")
          return jsonResponse({ schedule: { ...TASK_A, enabled: false } });
        if (/\/runs$/.test(url.pathname))
          return jsonResponse({ runs: [], nextOffset: null });
        if (/^\/api\/schedules\/[^/]+$/.test(url.pathname))
          return jsonResponse({ schedule: TASK_A });
        if (url.pathname === "/api/sessions")
          return jsonResponse({ sessions: [], groups: [] });
        if (url.pathname === "/api/projects")
          return jsonResponse({ projects: [] });
        if (url.pathname === "/api/saved-workflows")
          return jsonResponse({ workflows: [] });
        return jsonResponse({ error: "not found" }, 404);
      })
    );
    fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    expect(await screen.findByText("Refreshing…")).toBeTruthy();
    // The stale rows stay on screen meanwhile — data never blanks out.
    expect(screen.getAllByText("Nightly check").length).toBeGreaterThan(0);
  });
});

describe("task detail (SCH-UI-002, SCH-UI-003)", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      value: true,
    });
  });

  const ALL_STATUSES: ScheduleOccurrence["status"][] = [
    "scheduled",
    "dispatching",
    "waiting_approval",
    "running",
    "delivered",
    "completed",
    "succeeded",
    "failed",
    "interrupted",
    "missed",
    "skipped_overlap",
    "canceled",
  ];

  it("shows the immutable history: every status label, its version and its note", async () => {
    const runs = ALL_STATUSES.map((status, i) =>
      makeRun({
        id: `run-${i}`,
        status,
        scheduleVersion: 2,
        sessionId: null,
        failureCode: status === "failed" ? "EXECUTOR_FAILED" : null,
        errorSummary: status === "failed" ? "spawn failed" : null,
      })
    );
    installRouter({ runs: { runs, nextOffset: null } });
    renderTasksView();
    await openDetail();
    for (const status of ALL_STATUSES) {
      const label = {
        scheduled: "Scheduled",
        dispatching: "Dispatching",
        waiting_approval: "Waiting for approval",
        running: "Running",
        delivered: "Delivered",
        completed: "Completed",
        succeeded: "Succeeded",
        failed: "Failed",
        interrupted: "Interrupted",
        missed: "Missed",
        skipped_overlap: "Skipped (overlap)",
        canceled: "Canceled",
      }[status];
      expect(screen.getAllByText(label).length, status).toBeGreaterThan(0);
    }
    // Each row carries the definition version it ran with.
    expect(screen.getAllByText("v2").length).toBe(ALL_STATUSES.length);
    // The quiet notes that keep delivered and succeeded honest.
    expect(
      screen.getByText(
        "The prompt was accepted — the agent has not necessarily finished."
      )
    ).toBeTruthy();
    expect(
      screen.getByText(
        "The workflow run succeeded — this says nothing about tests."
      )
    ).toBeTruthy();
    expect(
      screen.getByText("The one-shot assistant response was saved.")
    ).toBeTruthy();
    expect(
      screen.getByText("A previous run of this task was still active.")
    ).toBeTruthy();
    // The failed row's bounded diagnostic.
    expect(screen.getByText(/EXECUTOR_FAILED: spawn failed/)).toBeTruthy();
    // The detail header states the definition version.
    expect(screen.getByText("Version")).toBeTruthy();
  });

  it("an active occurrence is marked as blocking and shows a session link", async () => {
    const onOpenSession = vi.fn();
    installRouter({
      runs: {
        runs: [
          makeRun({
            id: "run-active",
            status: "running",
            sessionId: "sess-1",
          }),
        ],
        nextOffset: null,
      },
    });
    renderTasksView({ onOpenSession });
    await openDetail();
    expect(screen.getByText("(blocks the next run)")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open the session" }));
    expect(onOpenSession).toHaveBeenCalledWith("sess-1");
  });

  it("a legacy assistant task renders as retired history — no assistant links, no edit", async () => {
    installRouter({
      detail: makeSchedule({
        action: {
          kind: "assistant_turn",
          conversationId: "conv-1",
          prompt: "review it",
        },
      }),
      runs: {
        runs: [
          makeRun({
            status: "canceled",
            sessionId: null,
            turnId: "turn-7",
          }),
        ],
        nextOffset: null,
      },
    });
    renderTasksView();
    await openDetail();
    // The retired badge, the plain-words target and the occurrence's turn id
    // stay readable — with no "Open in My Stoa" link anywhere.
    expect(screen.getByText("Retired")).toBeTruthy();
    expect(screen.getByText("Retired assistant task (conv-1)")).toBeTruthy();
    expect(screen.getByText("Assistant turn turn-7")).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Open in My Stoa" })
    ).toBeNull();
    // Retired tasks carry no editing or run-now affordance.
    expect(
      screen.queryByRole("button", { name: "Edit Nightly check" })
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Run Nightly check now" })
    ).toBeNull();
  });

  it("without an onOpenSession prop the linked ids stay readable text", async () => {
    installRouter({
      runs: {
        runs: [
          makeRun({
            sessionId: "sess-1",
            runId: "pip-run-9",
            turnId: "turn-7",
            status: "succeeded",
          }),
        ],
        nextOffset: null,
      },
    });
    renderTasksView();
    await openDetail();
    expect(screen.getByText("Session sess-1")).toBeTruthy();
    expect(screen.getByText("Workflow run pip-run-9")).toBeTruthy();
    expect(screen.getByText("Assistant turn turn-7")).toBeTruthy();
  });

  it("each control calls its own route with the right body", async () => {
    const calls = installRouter({
      runs: {
        runs: [makeRun({ id: "run-0", status: "scheduled", sessionId: null })],
        nextOffset: null,
      },
    });
    renderTasksView();
    await openDetail();

    // Pause — PATCH with the current revision.
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() => {
      const patch = calls.find(
        (c) => c.method === "PATCH" && c.path === "/api/schedules/sched-1"
      );
      expect(patch?.body).toEqual({ enabled: false, version: 3 });
    });
    // Flipping to paused swaps the control for Enable and announces quietly.
    expect(await screen.findByRole("button", { name: "Enable" })).toBeTruthy();
    await waitFor(() =>
      expect(
        (document.querySelector('[aria-live="polite"]')?.textContent ?? "")
          .length
      ).toBeGreaterThan(0)
    );

    // Enable — the same PATCH with enabled: true.
    fireEvent.click(screen.getByRole("button", { name: "Enable" }));
    await waitFor(() => {
      const patches = calls.filter(
        (c) => c.method === "PATCH" && c.path === "/api/schedules/sched-1"
      );
      expect(patches[patches.length - 1]?.body).toEqual({
        enabled: true,
        version: 3,
      });
    });

    // Run now — its own POST with an idempotency key.
    fireEvent.click(
      screen.getByRole("button", { name: /Run Nightly check now/ })
    );
    await waitFor(() => {
      const run = calls.find(
        (c) => c.method === "POST" && c.path === "/api/schedules/sched-1/run"
      );
      expect(run).toBeTruthy();
      expect(
        (run?.body as { idempotencyKey?: string })?.idempotencyKey
      ).toMatch(/^manual-/);
    });

    // Cancel occurrence — per-run route.
    fireEvent.click(
      screen.getByRole("button", {
        name: "Cancel the scheduled occurrence",
      })
    );
    await waitFor(() => {
      expect(
        calls.find(
          (c) =>
            c.method === "POST" &&
            c.path === "/api/schedules/sched-1/runs/run-0/cancel"
        )
      ).toBeTruthy();
    });

    // Archive — the default removal, on its own route.
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    fireEvent.click(await screen.findByRole("button", { name: "Archive" }));
    await waitFor(() => {
      expect(
        calls.find(
          (c) =>
            c.method === "POST" && c.path === "/api/schedules/sched-1/archive"
        )
      ).toBeTruthy();
    });
  });

  it("enable says it does not bypass approval; enable/pause are distinct controls", async () => {
    installRouter({});
    renderTasksView();
    await openDetail();
    expect(
      screen.getByText(/Enabling a task never bypasses action approval/)
    ).toBeTruthy();
    // Exactly one of Enable/Pause renders at a time.
    expect(screen.queryByRole("button", { name: "Pause" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Enable" })).toBeNull();
  });

  it("a proposed task shows its confirmation in the Enable control", async () => {
    installRouter({ detail: TASK_B });
    renderTasksView();
    fireEvent.click(
      await screen.findByRole("button", { name: /Morning brief/ })
    );
    await screen.findByRole("heading", { name: "Morning brief" });
    expect(screen.getByText(/Proposed — enable to confirm/)).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Enable (confirm proposal)" })
    ).toBeTruthy();
  });

  it("keeps the definition timezone and exact UTC instant in detail", async () => {
    installRouter({
      detail: makeSchedule({
        timezone: "America/New_York",
        nextRunAt: "2027-01-05T14:00:00.000Z",
      }),
    });
    renderTasksView();
    await openDetail();
    expect(
      screen.getByText(/America\/New_York; UTC: 2027-01-05T14:00:00\.000Z/)
    ).toBeTruthy();
  });

  it("pause works from the keyboard alone (UI-004)", async () => {
    const calls = installRouter({});
    renderTasksView();
    await openDetail();
    const pause = screen.getByRole("button", { name: "Pause" });
    pause.focus();
    pressEnter(pause);
    await waitFor(() => {
      const patch = calls.find((c) => c.method === "PATCH");
      expect(patch?.body).toEqual({ enabled: false, version: 3 });
    });
  });

  it("Run now shows the new occurrence", async () => {
    const fresh = makeRun({
      id: "run-manual",
      status: "dispatching",
      scheduledFor: "2026-12-21T12:00:00.000Z",
      actor: "operator",
    });
    let runs: ScheduleOccurrence[] = [
      makeRun({ id: "run-0", status: "scheduled", sessionId: null }),
    ];
    const calls = installRouter({
      runs: { runs, nextOffset: null },
      onCall: (method, path) => {
        if (method === "POST" && path === "/api/schedules/sched-1/run") {
          runs = [fresh, ...runs];
          return jsonResponse({ occurrence: fresh, created: true }, 201);
        }
        if (/\/runs$/.test(path))
          return jsonResponse({ runs, nextOffset: null });
        return undefined;
      },
    });
    renderTasksView();
    await openDetail();
    fireEvent.click(
      screen.getByRole("button", { name: /Run Nightly check now/ })
    );
    expect(await screen.findByText("Dispatching")).toBeTruthy();
    expect(
      calls.find((c) => c.method === "POST" && c.path.endsWith("/run"))
    ).toBeTruthy();
  });

  it("overlapping Run now intents share one key until every request settles", async () => {
    const releases: (() => void)[] = [];
    const calls = installRouter({
      onCall: (method, path) => {
        if (method === "POST" && path === "/api/schedules/sched-1/run") {
          return new Promise<Response>((resolve) => {
            releases.push(() =>
              resolve(
                jsonResponse(
                  { occurrence: makeRun({ id: "run-manual" }), created: true },
                  201
                )
              )
            );
          });
        }
        return undefined;
      },
    });
    renderTasksView();
    await openDetail();
    const button = screen.getByRole("button", {
      name: /Run Nightly check now/,
    }) as HTMLButtonElement;
    const clickWhileInFlight = () => fireEvent.click(button);

    fireEvent.click(button);
    await waitFor(() => expect(releases).toHaveLength(1));
    clickWhileInFlight();
    await waitFor(() => expect(releases).toHaveLength(2));
    const keys = () =>
      calls
        .filter((c) => c.method === "POST" && c.path.endsWith("/run"))
        .map((c) => (c.body as { idempotencyKey: string }).idempotencyKey);
    expect(keys()[0]).toBe(keys()[1]);

    // The latest request settling first must not release the older one's key.
    await act(async () => releases[1]());
    clickWhileInFlight();
    await waitFor(() => expect(releases).toHaveLength(3));
    expect(keys()[2]).toBe(keys()[0]);
    await act(async () => {
      releases[0]();
      releases[2]();
    });

    clickWhileInFlight();
    await waitFor(() => expect(releases).toHaveLength(4));
    expect(keys()[3]).not.toBe(keys()[0]);
    await act(async () => releases[3]());
  });

  it("a stale-version refusal refreshes the task, so the next click carries the current version", async () => {
    let detailReads = 0;
    const calls = installRouter({
      runs: { runs: [], nextOffset: null },
      onCall: (method, path) => {
        if (method === "GET" && path === "/api/schedules/sched-1") {
          detailReads += 1;
          // Another window edited the task: every read after the first
          // carries the newer version.
          if (detailReads > 1)
            return jsonResponse({ schedule: makeSchedule({ version: 7 }) });
          return undefined;
        }
        if (method === "PATCH" && path === "/api/schedules/sched-1") {
          return jsonResponse(
            {
              error: "the task changed since you loaded it",
              code: "REVISION_CONFLICT",
              current: { version: 7, updatedAt: "2026-12-21T12:00:00.000Z" },
            },
            409
          );
        }
        return undefined;
      },
    });
    renderTasksView();
    await openDetail();
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /changed since you loaded/
    );
    // Re-read at once — never on the next poll.
    await waitFor(() =>
      expect(
        calls.filter(
          (c) => c.method === "GET" && c.path === "/api/schedules/sched-1"
        ).length
      ).toBeGreaterThan(1)
    );
    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    await waitFor(() =>
      expect(
        calls.filter((c) => c.method === "PATCH").map((c) => c.body)
      ).toEqual([
        { enabled: false, version: 3 },
        { enabled: false, version: 7 },
      ])
    );
  });

  it("a 409 OVERLAP_CONFLICT names the active occurrence and links to it", async () => {
    const active = makeRun({
      id: "run-active",
      status: "running",
      scheduledFor: "2027-01-04T09:00:00.000Z",
      sessionId: null,
    });
    installRouter({
      runs: { runs: [active], nextOffset: null },
      onCall: (method, path) => {
        if (method === "POST" && path === "/api/schedules/sched-1/run") {
          return jsonResponse(
            {
              error: "an occurrence is still active",
              code: "OVERLAP_CONFLICT",
              activeOccurrenceId: "run-active",
            },
            409
          );
        }
        return undefined;
      },
    });
    renderTasksView();
    await openDetail();
    fireEvent.click(
      screen.getByRole("button", { name: /Run Nightly check now/ })
    );
    const banner = await screen.findByRole("alert");
    expect(banner.textContent).toMatch(/still active/i);
    expect(banner.textContent).toMatch(/running/i);
    expect(banner.textContent).toMatch(/Jan 4, 09:00/);
    // The link targets the active occurrence, not an error toast alone.
    fireEvent.click(
      screen.getByRole("button", { name: "Show the active run" })
    );
    await waitFor(() => {
      const el = document.getElementById("occ-run-active");
      expect(el?.className).toContain("bg-accent");
    });
    expect(
      screen.queryByRole("button", { name: "Show the active run" })
    ).toBeNull();
  });

  it("archive confirms that the run history is KEPT (SCH-UI-005)", async () => {
    const calls = installRouter({});
    renderTasksView();
    await openDetail();
    // Open the archive confirmation.
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(/Nightly check/);
    expect(dialog.textContent).toMatch(/history is kept/i);
    // Cancel first: no request.
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls.find((c) => c.path.endsWith("/archive"))).toBeUndefined();
    // Confirm: archive route called and the detail closes.
    fireEvent.click(screen.getByRole("button", { name: "Archive" }));
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Archive",
      })
    );
    await waitFor(() => {
      expect(
        calls.find((c) => c.method === "POST" && c.path.endsWith("/archive"))
      ).toBeTruthy();
    });
    expect(screen.queryByRole("heading", { name: "Nightly check" })).toBeNull();
  });

  it("delete confirmation names the task and states the history is deleted", async () => {
    const calls = installRouter({});
    renderTasksView();
    await openDetail();
    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(/Delete “Nightly check”\?/);
    expect(dialog.textContent).toMatch(/entire run history/i);
    fireEvent.click(screen.getByRole("button", { name: "Delete task" }));
    await waitFor(() => {
      expect(
        calls.find(
          (c) => c.method === "DELETE" && c.path === "/api/schedules/sched-1"
        )
      ).toBeTruthy();
    });
    // After removal the detail closes (the list refetch hides the task).
    expect(screen.queryByRole("heading", { name: "Nightly check" })).toBeNull();
  });

  it("the deep-link occurrence is highlighted on landing", async () => {
    const { setPendingTasksTarget } = await import("@/lib/tasks-intake");
    installRouter({
      runs: {
        runs: [
          makeRun({
            id: "run-target",
            status: "waiting_approval",
            sessionId: "sess-1",
          }),
          makeRun({ id: "run-other", status: "delivered", sessionId: null }),
        ],
        nextOffset: null,
      },
    });
    setPendingTasksTarget({
      scheduleId: "sched-1",
      occurrenceId: "run-target",
    });
    renderTasksView();
    await screen.findByRole("heading", { name: "Nightly check" });
    await waitFor(() => {
      const el = document.getElementById("occ-run-target");
      expect(el?.className).toContain("bg-accent");
    });
    // The approval surface note rides the waiting row.
    expect(
      screen.getByText(
        "Needs your decision in the target session or conversation."
      )
    ).toBeTruthy();
  });
});

describe("phone layout and live announcements", () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 320,
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    Object.defineProperty(window, "innerWidth", {
      configurable: true,
      value: 1024,
    });
    fireEvent(window, new Event("resize"));
    Object.defineProperty(window.navigator, "onLine", {
      configurable: true,
      value: true,
    });
  });

  it("at 320px the layout is list-then-detail, no side-by-side panes (UI-006/007)", async () => {
    installRouter({});
    renderTasksView();
    fireEvent(window, new Event("resize"));
    // The list is full-width (no desktop 320px rail beside the detail).
    await screen.findByText("Nightly check");
    fireEvent.click(screen.getByRole("button", { name: /Nightly check/ }));
    await screen.findByRole("heading", { name: "Nightly check" });
    // The list is replaced by the detail — one surface at a time.
    expect(screen.queryByRole("button", { name: /Morning brief/ })).toBeNull();
    expect(screen.getByRole("button", { name: "Back to tasks" })).toBeTruthy();
  });

  it("the view never registers global shortcuts; hooks refetch on focus and reconnect", () => {
    // Wiring contracts (the pattern of pane-ui-wiring): the hooks carry the
    // focus/reconnect refetch, and the view adds no global key handler.
    const hookSource = squash(
      readFileSync(
        join(process.cwd(), "data", "schedules", "queries.ts"),
        "utf8"
      )
    );
    expect(hookSource).toContain(squash("refetchOnWindowFocus: true"));
    expect(hookSource).toContain(squash("refetchOnReconnect: true"));
    const viewSource = squash(
      readFileSync(
        join(process.cwd(), "components", "views", "TasksView", "index.tsx"),
        "utf8"
      )
    );
    expect(viewSource).not.toContain("addEventListener");
    expect(viewSource).not.toContain("newWebSocket");
  });

  it("drops the active state once a previously opened task's run finishes", async () => {
    let status: ScheduleOccurrence["status"] = "running";
    installRouter({
      onCall: (method, path) => {
        if (method === "GET" && path === "/api/schedules")
          return jsonResponse({
            schedules: [
              makeSchedule({
                lastOccurrenceId: "run-1",
                lastOccurrenceStatus: status,
              }),
            ],
            nextOffset: null,
          });
        if (method === "GET" && path === "/api/schedules/sched-1/runs")
          return jsonResponse({
            runs: [makeRun({ status })],
            nextOffset: null,
          });
        return undefined;
      },
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    renderTasksView({}, client);
    fireEvent(window, new Event("resize"));
    await openDetail();
    await waitFor(() =>
      expect(document.getElementById("occ-run-1")).not.toBeNull()
    );

    fireEvent.click(screen.getByRole("button", { name: "Back to tasks" }));
    status = "succeeded";
    await act(() =>
      client.invalidateQueries({ queryKey: scheduleKeys.list() })
    );

    expect(await screen.findByText("Last: Succeeded")).toBeTruthy();
    expect(screen.queryByText(/Run active/)).toBeNull();
  });
});
