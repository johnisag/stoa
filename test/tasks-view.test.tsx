// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import {
  jsonResponse,
  pressEnter,
  renderTasksView,
  stubTaskFetch,
} from "./tasks-view-helpers";
import { setPendingTasksTarget } from "@/lib/tasks-intake";

// The Tasks surface (packet V3-10) replaced the placeholder: the view now
// fetches /api/schedules, so the placeholder's "must not fetch" contract is
// intentionally gone. The nav/registry contracts live in their own suites.

const EMPTY = { schedules: [], nextOffset: null };

/** Standard empty catalogs; tests override the list and detail payloads. */
export function stubCatalogs(
  schedules: unknown = EMPTY,
  detail?: unknown,
  runs: unknown = { runs: [], nextOffset: null }
) {
  stubTaskFetch((path) => {
    if (path === "/api/schedules") return jsonResponse(schedules);
    if (/^\/api\/schedules\/[^/]+\/runs$/.test(path)) return jsonResponse(runs);
    if (/^\/api\/schedules\/[^/]+$/.test(path)) {
      if (detail === undefined)
        return jsonResponse({ error: "not found" }, 404);
      return jsonResponse({ schedule: detail });
    }
    if (path === "/api/sessions")
      return jsonResponse({ sessions: [], groups: [] });
    if (path === "/api/projects") return jsonResponse({ projects: [] });
    if (path === "/api/assistant/conversations")
      return jsonResponse({ conversations: [] });
    if (path === "/api/saved-workflows") return jsonResponse({ workflows: [] });
    return jsonResponse({ error: "not found" }, 404);
  });
}

describe("TasksView shell", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("titles the view and states that the server must be running", async () => {
    stubCatalogs();
    renderTasksView();
    expect(screen.getByText("Tasks")).toBeTruthy();
    expect(
      screen.getByText(/Stoa server must be running for tasks to fire/i)
    ).toBeTruthy();
    await screen.findByRole("button", { name: "New task" });
  });

  it("closes through its button when a close affordance is given", async () => {
    stubCatalogs();
    const onClose = vi.fn();
    renderTasksView({ onClose });
    fireEvent.click(screen.getByRole("button", { name: "Close Tasks" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("the close control carries the 44 px phone hit area", async () => {
    stubCatalogs();
    renderTasksView({ onClose: vi.fn() });
    const classes = screen
      .getByRole("button", { name: "Close Tasks" })
      .className.split(/\s+/);
    for (const token of ["h-11", "w-11", "md:size-8"]) {
      expect(classes, token).toContain(token);
    }
  });

  it("opens the new-task dialog from the keyboard and restores focus on Escape", async () => {
    stubCatalogs();
    renderTasksView();
    const newTask = (
      await screen.findAllByRole("button", { name: "New task" })
    )[0];
    newTask.focus();
    pressEnter(newTask);
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toBeTruthy();
    // UI-009: focus moved into the dialog, not left on the trigger.
    expect(dialog.contains(document.activeElement)).toBe(true);
    fireEvent.keyDown(dialog, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    // UI-009: focus restored to the trigger (no silent drop to <body>).
    await waitFor(() => expect(document.activeElement).toBe(newTask));
  });

  it("consumes the deep-link intake once and announces the landing", async () => {
    const linked = {
      id: "sched-9",
      name: "Linked task",
      enabled: true,
      version: 1,
      action: { kind: "send_prompt", sessionId: "s", prompt: "p" },
      actionHash: "h",
      schedule: { kind: "daily", hour: 9, minute: 0 },
      recurrence: null,
      timezone: "UTC",
      missedPolicy: "skip",
      nextRunAt: "2027-01-01T09:00:00.000Z",
      lastOccurrenceId: null,
      lastError: null,
      actor: "operator",
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    stubCatalogs({ schedules: [linked], nextOffset: null }, linked, {
      runs: [],
      nextOffset: null,
    });
    setPendingTasksTarget({ scheduleId: "sched-9", occurrenceId: null });
    renderTasksView();
    // The detail opens without a row click — the schedule id came from the link.
    const back = await screen.findByRole("button", { name: "Back to tasks" });
    expect(back).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Linked task" })).toBeTruthy();
    // UI-010: one polite live region announced the landing.
    const live = document.querySelector('[aria-live="polite"]');
    expect(live?.textContent).toMatch(/linked scheduled task/i);
  });
});
