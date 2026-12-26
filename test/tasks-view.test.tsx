// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { TasksView } from "@/components/views/TasksView";
import {
  defaultTaskMockState,
  installTaskFetchMock,
  makeOccurrence,
  makeTask,
  renderTasksView,
  type TaskMockState,
} from "./tasks-view-helpers";

function setup(
  state: TaskMockState,
  props: Parameters<typeof TasksView>[0] = {}
) {
  const calls = installTaskFetchMock(state);
  const view = renderTasksView(props);
  return { ...view, calls };
}

beforeEach(() => {
  window.innerWidth = 1024;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("TasksView list and detail (/api/tasks only)", () => {
  it("lists tasks from /api/tasks with plain words and shows immutable occurrence history on selection", async () => {
    const t1 = makeTask({
      id: "task-1",
      name: "Morning checks",
      action: { kind: "queue_prompt", sessionId: "s1", prompt: "Run tests" },
      schedule: { kind: "daily", hour: 9, minute: 0 },
      timezone: "UTC",
      lastOccurrenceStatus: "delivered",
    });
    const t2 = makeTask({
      id: "task-2",
      name: "Paused job",
      enabled: false,
      nextRunAt: null,
    });
    const state = defaultTaskMockState({
      tasks: [t1, t2],
      occurrences: {
        "task-1": [
          makeOccurrence({
            id: "occ-del",
            taskId: "task-1",
            status: "delivered",
          }),
          makeOccurrence({
            id: "occ-int",
            taskId: "task-1",
            status: "interrupted",
            failureCode: "INTERRUPTED",
          }),
          makeOccurrence({
            id: "occ-ov",
            taskId: "task-1",
            status: "skipped_overlap",
          }),
          makeOccurrence({
            id: "occ-blk",
            taskId: "task-1",
            status: "failed",
            failureCode: "RECOVERY_BLOCKED",
            errorSummary: "session may have been created",
            sessionId: "sess-abc",
          }),
        ],
      },
    });
    const onOpenSession = vi.fn();
    const { calls } = setup(state, { onOpenSession });

    await screen.findByRole("button", { name: /Morning checks/ });
    expect(screen.getByRole("button", { name: /Paused job/ })).toBeTruthy();
    expect(screen.getAllByText("Prompt → Main session").length).toBeGreaterThan(
      0
    );

    fireEvent.click(screen.getByRole("button", { name: /Morning checks/ }));
    await screen.findByRole("heading", { name: "Morning checks" });
    await screen.findByText("Queued (delivered to queue)");

    expect(screen.getByText("Interrupted")).toBeTruthy();
    expect(screen.getByText("Skipped (overlap)")).toBeTruthy();
    expect(screen.getByText("Code: RECOVERY_BLOCKED")).toBeTruthy();
    expect(screen.getByText("session may have been created")).toBeTruthy();
    expect(screen.getByLabelText("Occurrence history")).toBeTruthy();

    const openButtons = screen.getAllByRole("button", {
      name: "Open session",
    });
    fireEvent.click(openButtons[openButtons.length - 1]);
    expect(onOpenSession).toHaveBeenCalledWith("sess-abc");

    // Never touches retired endpoints.
    const urls = calls.map((c) => c.path);
    expect(urls.some((p) => p.startsWith("/api/tasks?"))).toBe(true);
    expect(
      urls.some((p) => p.startsWith("/api/tasks/task-1/occurrences"))
    ).toBe(true);
    for (const p of urls) {
      expect(p.startsWith("/api/schedules")).toBe(false);
      expect(p.startsWith("/api/saved-workflows")).toBe(false);
      expect(p.startsWith("/api/command")).toBe(false);
    }
  });

  it("Pause, Resume and Run now call nested /api/tasks routes and report status", async () => {
    const t = makeTask({ id: "task-life", name: "Lifecycle row" });
    const state = defaultTaskMockState({ tasks: [t] });
    const { calls } = setup(state);

    fireEvent.click(
      await screen.findByRole("button", { name: /Lifecycle row/ })
    );
    fireEvent.click(await screen.findByRole("button", { name: "Pause" }));
    await screen.findByRole("button", { name: "Resume" });
    expect(
      calls.some(
        (c) => c.method === "POST" && c.path === "/api/tasks/task-life/pause"
      )
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Resume" }));
    await screen.findByRole("button", { name: "Pause" });
    expect(
      calls.some(
        (c) => c.method === "POST" && c.path === "/api/tasks/task-life/resume"
      )
    ).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Run now" }));
    await waitFor(() => {
      const statusEl = document.querySelector('[role="status"]');
      expect(statusEl?.textContent).toContain(
        "Run now finished with status delivered"
      );
    });
    const runCall = calls.find(
      (c) => c.method === "POST" && c.path === "/api/tasks/task-life/run"
    );
    expect(runCall).toBeTruthy();
    expect(runCall!.body).toMatchObject({ version: t.version });
    expect(
      String((runCall!.body as { idempotencyKey: string }).idempotencyKey)
    ).toMatch(/^manual-/);
  });

  it("Run now overlap 409 shows overlap banner and highlights the active occurrence on demand", async () => {
    const t = makeTask({ id: "task-ov", name: "Overlap task" });
    const active = makeOccurrence({
      id: "occ-active-99",
      taskId: "task-ov",
      status: "dispatching",
      endedAt: null,
    });
    const state = defaultTaskMockState({
      tasks: [t],
      occurrences: { "task-ov": [active] },
    });
    setup(state);

    fireEvent.click(
      await screen.findByRole("button", { name: /Overlap task/ })
    );
    fireEvent.click(await screen.findByRole("button", { name: "Run now" }));

    await screen.findByText("An occurrence of this task is already active.");
    const li = document.getElementById("occurrence-occ-active-99")!;
    expect(li.className).not.toContain("border-primary");
    fireEvent.click(
      screen.getByRole("button", { name: "Show active occurrence" })
    );
    expect(li.className).toContain("border-primary");
  });

  it("Delete requires inline confirmation and DELETEs /api/tasks/[id] permanently", async () => {
    const t = makeTask({ id: "task-del", name: "Delete me" });
    const state = defaultTaskMockState({ tasks: [t] });
    const { calls } = setup(state);

    fireEvent.click(await screen.findByRole("button", { name: /Delete me/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete" }));
    expect(screen.getByRole("alertdialog")).toBeTruthy();
    expect(
      screen.getByText(
        /Permanently delete this task and all of its occurrence history/
      )
    ).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(calls.some((c) => c.method === "DELETE")).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete permanently" }));
    await waitFor(() => {
      expect(calls.some((c) => c.method === "DELETE")).toBe(true);
    });
    expect(
      calls.some(
        (c) => c.method === "DELETE" && c.path === "/api/tasks/task-del"
      )
    ).toBe(true);
    await waitFor(() => {
      expect(screen.queryByRole("heading", { name: "Delete me" })).toBeNull();
    });
  });
});
