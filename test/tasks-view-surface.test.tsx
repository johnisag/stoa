// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import {
  AUTO_APPROVE_OFF_NOTE,
  OVERLAP_NOTE,
  SERVER_REQUIRED_NOTE,
} from "@/lib/schedule-form";
import {
  setPendingTasksTarget,
  takePendingTasksTarget,
} from "@/lib/tasks-intake";
import { taskKeys } from "@/data/tasks/keys";
import {
  flattenOccurrencePages,
  flattenTaskPages,
  isOccurrenceActive,
  newTaskIdempotencyKey,
} from "@/data/tasks/queries";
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
  props: Parameters<typeof renderTasksView>[0] = {}
) {
  const calls = installTaskFetchMock(state);
  const view = renderTasksView(props);
  return { ...view, calls };
}

beforeEach(() => {
  window.innerWidth = 1024;
  takePendingTasksTarget();
});

afterEach(() => {
  takePendingTasksTarget();
  cleanup();
  vi.unstubAllGlobals();
});

describe("TasksView help, deep links, notes, and states", () => {
  it("toggles the accessible How Tasks works region with overlap/server/auto-approve/recovery notes", async () => {
    setup(defaultTaskMockState());
    const toggle = screen.getByRole("button", { name: "How Tasks works" });
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(
      screen.queryByRole("region", { name: "How Tasks works" })
    ).toBeNull();

    fireEvent.click(toggle);
    const region = screen.getByRole("region", { name: "How Tasks works" });
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(region.textContent).toContain(SERVER_REQUIRED_NOTE);
    expect(region.textContent).toContain(OVERLAP_NOTE);
    expect(region.textContent).toContain(AUTO_APPROVE_OFF_NOTE);
    expect(region.textContent).toContain("Interrupted");
    expect(region.textContent).toContain("RECOVERY_BLOCKED");

    fireEvent.click(screen.getByRole("button", { name: "Close help" }));
    expect(
      screen.queryByRole("region", { name: "How Tasks works" })
    ).toBeNull();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
  });

  it("deep-link intake selects the linked task and highlights the linked occurrence once", async () => {
    const t = makeTask({ id: "task-dl", name: "Deep linked task" });
    const state = defaultTaskMockState({
      tasks: [t],
      occurrences: {
        "task-dl": [
          makeOccurrence({ id: "occ-dl", taskId: "task-dl" }),
          makeOccurrence({ id: "occ-other", taskId: "task-dl" }),
        ],
      },
    });
    setPendingTasksTarget({ scheduleId: "task-dl", occurrenceId: "occ-dl" });
    setup(state);

    await screen.findByRole("heading", { name: "Deep linked task" });
    await waitFor(() => {
      expect(document.getElementById("occurrence-occ-dl")!.className).toContain(
        "border-primary"
      );
    });
    expect(
      document.getElementById("occurrence-occ-other")!.className
    ).not.toContain("border-primary");
    expect(takePendingTasksTarget()).toBeNull();
  });

  it("create_session detail renders AUTO_APPROVE_OFF_NOTE and never an auto-approve control", async () => {
    const t = makeTask({
      id: "task-cs",
      name: "Create agent task",
      action: {
        kind: "create_session",
        projectId: "p1",
        agentType: "claude",
        model: null,
        name: "",
        prompt: "Write tests",
      },
    });
    setup(defaultTaskMockState({ tasks: [t] }));

    fireEvent.click(
      await screen.findByRole("button", { name: /Create agent task/ })
    );
    await screen.findByRole("heading", { name: "Create agent task" });
    expect(screen.getByText(AUTO_APPROVE_OFF_NOTE)).toBeTruthy();
    expect(screen.queryByRole("switch")).toBeNull();
    expect(
      screen
        .queryAllByRole("checkbox")
        .every((el) => el.closest("label")?.textContent?.includes("Enabled"))
    ).toBe(true);
  });

  it("shows empty state and recovers from list errors via Retry", async () => {
    const state = defaultTaskMockState({
      tasks: [],
      failListWith: { status: 500, body: { error: "db unavailable" } },
    });
    setup(state);

    await screen.findByText("Could not load tasks.");
    state.failListWith = undefined;
    state.tasks = [makeTask({ id: "task-retry", name: "Back online" })];
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await screen.findByRole("button", { name: /Back online/ });
  });

  it("empty list explains tasks; onClose renders a labelled close control", async () => {
    const onClose = vi.fn();
    setup(defaultTaskMockState(), { onClose });
    expect(
      await screen.findByText(
        /No tasks yet\. Create one to run a prompt in a session or start a new session on a schedule/
      )
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close Tasks" }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe("data/tasks pure helpers", () => {
  it("keys and pagination/status helpers are stable", () => {
    expect(taskKeys.list()).toEqual(["tasks", "list"]);
    expect(taskKeys.detail("x")).toEqual(["tasks", "detail", "x"]);
    expect(taskKeys.occurrences("x")).toEqual(["tasks", "occurrences", "x"]);

    const t = makeTask({ id: "a" });
    expect(
      flattenTaskPages({ pages: [{ tasks: [t], nextOffset: null }] })
    ).toEqual([t]);
    expect(flattenTaskPages(undefined)).toEqual([]);

    const active = makeOccurrence({ status: "dispatching" });
    const done = makeOccurrence({ status: "delivered" });
    expect(isOccurrenceActive(active)).toBe(true);
    expect(isOccurrenceActive(done)).toBe(false);
    expect(isOccurrenceActive(null)).toBe(false);
    expect(
      flattenOccurrencePages({
        pages: [
          { occurrences: [active], nextOffset: 1 },
          { occurrences: [done], nextOffset: null },
        ],
      })
    ).toHaveLength(2);
    expect(newTaskIdempotencyKey()).not.toBe(newTaskIdempotencyKey());
  });
});
