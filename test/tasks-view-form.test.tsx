// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { AUTO_APPROVE_OFF_NOTE } from "@/lib/schedule-form";
import {
  defaultTaskMockState,
  installTaskFetchMock,
  makeTask,
  renderTasksView,
  type TaskMockState,
} from "./tasks-view-helpers";

function setup(state: TaskMockState) {
  const calls = installTaskFetchMock(state);
  const view = renderTasksView();
  return { ...view, calls };
}

beforeEach(() => {
  window.innerWidth = 1024;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

async function openNewTaskDialog() {
  fireEvent.click(
    (await screen.findAllByRole("button", { name: "New task" }))[0]
  );
  return screen.findByRole("dialog");
}

describe("TaskFormDialog: two targets, four schedules, auto-approve OFF", () => {
  it("offers ONLY queue_prompt and create_session radios and four schedule options, with no auto-approve control", async () => {
    setup(defaultTaskMockState());
    const dialog = await openNewTaskDialog();

    const radios = within(dialog).getAllByRole("radio");
    expect(radios.map((r) => (r as HTMLInputElement).value)).toEqual([
      "queue_prompt",
      "create_session",
    ]);
    expect(radios.map((r) => r.getAttribute("name"))).toEqual([
      "task-action-kind",
      "task-action-kind",
    ]);

    const repeat = within(dialog).getByLabelText("Repeat") as HTMLSelectElement;
    expect(Array.from(repeat.options).map((o) => o.value)).toEqual([
      "once",
      "interval",
      "daily",
      "weekly",
    ]);

    expect(dialog.textContent).not.toMatch(
      /workflow|assistant_turn|send_prompt/i
    );
    // Auto-approve appears ONLY in the explanatory note when create_session is chosen,
    // never as a checkbox/select control.
    expect(
      within(dialog)
        .queryAllByRole("checkbox")
        .map((el) => el.closest("label")?.textContent)
    ).toEqual(["Enabled (fire on schedule)"]);
    expect(dialog.textContent).not.toContain(AUTO_APPROVE_OFF_NOTE);
  });

  it("blocks invalid submit on the client without calling POST /api/tasks", async () => {
    const { calls } = setup(defaultTaskMockState());
    const dialog = await openNewTaskDialog();

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create task" })
    );
    await waitFor(() => {
      expect(dialog.textContent).toContain("Pick a session");
      expect(dialog.textContent).toContain("prompt is required");
    });
    expect(calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("creates a queue_prompt interval task via POST /api/tasks without autoApprove or recurrence", async () => {
    const { calls } = setup(defaultTaskMockState());
    const dialog = await openNewTaskDialog();

    fireEvent.change(within(dialog).getByLabelText("Target session"), {
      target: { value: "s1" },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Prompt/), {
      target: { value: "Check build" },
    });
    fireEvent.change(within(dialog).getByLabelText("Repeat"), {
      target: { value: "interval" },
    });
    fireEvent.change(within(dialog).getByLabelText(/Every N minutes/), {
      target: { value: "30" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create task" })
    );

    await waitFor(() => {
      expect(
        calls.some((c) => c.method === "POST" && c.path === "/api/tasks")
      ).toBe(true);
    });
    const post = calls.find(
      (c) => c.method === "POST" && c.path === "/api/tasks"
    )!;
    const body = post.body as Record<string, unknown>;
    expect(body.action).toEqual({
      kind: "queue_prompt",
      sessionId: "s1",
      prompt: "Check build",
    });
    expect(body.schedule).toMatchObject({ kind: "interval", everyMinutes: 30 });
    expect(body.timezone).toBeTruthy();
    expect(body).not.toHaveProperty("autoApprove");
    expect(body).not.toHaveProperty("recurrence");

    await waitFor(() => {
      expect(screen.queryByRole("dialog")).toBeNull();
      expect(document.querySelector('[role="status"]')?.textContent).toContain(
        "Task created"
      );
    });
  });

  it("create_session target shows project/agent/model fields, auto-approve-off note, and posts safe action", async () => {
    const { calls } = setup(defaultTaskMockState());
    const dialog = await openNewTaskDialog();

    fireEvent.click(
      within(dialog).getByRole("radio", {
        name: "Create a new agent session",
      })
    );
    expect(dialog.textContent).toContain(AUTO_APPROVE_OFF_NOTE);

    fireEvent.change(within(dialog).getByLabelText(/^Project/), {
      target: { value: "p1" },
    });
    const agentSelect = within(dialog).getByLabelText(
      /^Agent/
    ) as HTMLSelectElement;
    expect(agentSelect.tagName).toBe("SELECT");
    expect(agentSelect.options).toHaveLength(9);
    expect(Array.from(agentSelect.options).map((o) => o.value)).not.toContain(
      "shell"
    );
    fireEvent.change(agentSelect, { target: { value: "codex" } });
    fireEvent.change(within(dialog).getByLabelText(/^Session name/), {
      target: { value: "Codex helper" },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Initial prompt/), {
      target: { value: "Fix the failing test" },
    });

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create task" })
    );
    await waitFor(() => {
      expect(
        calls.some((c) => c.method === "POST" && c.path === "/api/tasks")
      ).toBe(true);
    });
    const body = calls.find((c) => c.method === "POST")!.body as Record<
      string,
      Record<string, unknown> | string
    >;
    expect(body.action).toMatchObject({
      kind: "create_session",
      projectId: "p1",
      agentType: "codex",
      name: "Codex helper",
      prompt: "Fix the failing test",
    });
    expect(body.action).not.toHaveProperty("autoApprove");
    expect(body.action).not.toHaveProperty("auto_approve");
  });

  it("validates once future date in the dialog, then creates a daily rule, and round-trips weekly via Edit/PATCH", async () => {
    const weekly = makeTask({
      id: "task-weekly",
      name: "Weekly report",
      schedule: { kind: "weekly", weekdays: [1, 3], hour: 8, minute: 0 },
      timezone: "UTC",
      version: 3,
    });
    const { calls } = setup(defaultTaskMockState({ tasks: [weekly] }));
    const dialog = await openNewTaskDialog();

    // Past once date rejected client-side.
    fireEvent.change(within(dialog).getByLabelText("Repeat"), {
      target: { value: "once" },
    });
    fireEvent.change(within(dialog).getByLabelText("Date"), {
      target: { value: "2020-01-01" },
    });
    fireEvent.change(within(dialog).getByLabelText("Time"), {
      target: { value: "09:00" },
    });
    fireEvent.change(within(dialog).getByLabelText("Target session"), {
      target: { value: "s1" },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Prompt/), {
      target: { value: "later" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create task" })
    );
    await waitFor(() => {
      expect(dialog.textContent).toContain("Pick a future date and time");
    });
    expect(calls.some((c) => c.method === "POST")).toBe(false);

    // Switch to daily and save.
    fireEvent.change(within(dialog).getByLabelText("Repeat"), {
      target: { value: "daily" },
    });
    fireEvent.change(within(dialog).getByLabelText("Time of day"), {
      target: { value: "10:15" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create task" })
    );
    await waitFor(() => {
      expect(calls.some((c) => c.method === "POST")).toBe(true);
    });
    const dailyPost = calls.find((c) => c.method === "POST")!;
    expect((dailyPost.body as { schedule: unknown }).schedule).toEqual({
      kind: "daily",
      hour: 10,
      minute: 15,
    });

    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Edit the weekly task -> PATCH with version and weekly schedule.
    fireEvent.click(
      await screen.findByRole("button", { name: /Weekly report/ })
    );
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const editDialog = await screen.findByRole("dialog");
    await waitFor(() => {
      expect(
        (within(editDialog).getByLabelText("Repeat") as HTMLSelectElement).value
      ).toBe("weekly");
    });
    expect(
      (within(editDialog).getByLabelText("Mon") as HTMLInputElement).checked
    ).toBe(true);
    expect(
      (within(editDialog).getByLabelText("Wed") as HTMLInputElement).checked
    ).toBe(true);
    fireEvent.click(within(editDialog).getByLabelText("Tue"));
    fireEvent.click(
      within(editDialog).getByRole("button", { name: "Save changes" })
    );

    await waitFor(() => {
      expect(
        calls.some(
          (c) => c.method === "PATCH" && c.path === "/api/tasks/task-weekly"
        )
      ).toBe(true);
    });
    const patch = calls.find((c) => c.method === "PATCH")!;
    expect(patch.body).toMatchObject({
      version: 3,
      schedule: { kind: "weekly", weekdays: [1, 2, 3], hour: 8, minute: 0 },
    });
  });

  it("surfaces server 422 refusals in role=alert without closing the dialog", async () => {
    const state = defaultTaskMockState({
      failCreateWith: {
        status: 422,
        body: { error: "Target session is unavailable" },
      },
    });
    setup(state);
    const dialog = await openNewTaskDialog();

    fireEvent.change(within(dialog).getByLabelText("Target session"), {
      target: { value: "s1" },
    });
    fireEvent.change(within(dialog).getByLabelText(/^Prompt/), {
      target: { value: "do it" },
    });
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Create task" })
    );

    await screen.findByRole("alert");
    expect(screen.getByRole("alert").textContent).toContain(
      "Target session is unavailable"
    );
    expect(screen.getByRole("dialog")).toBeTruthy();
  });
});
