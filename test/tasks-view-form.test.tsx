// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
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
  type RecordedCall,
} from "./tasks-view-helpers";
import { browserTimeZone } from "@/lib/schedule-form";
import type { ScheduleDefinition } from "@/lib/schedule-contract";

// Radix Select relies on pointer-capture APIs jsdom lacks (the freehand-test
// pattern): render a native <select> so fireEvent.change drives onValueChange.
vi.mock("@/components/ui/select", () => ({
  Select: ({
    value,
    onValueChange,
    children,
    ...rest
  }: {
    value: string;
    onValueChange: (v: string) => void;
    children: ReactNode;
  }) => (
    <select
      aria-label={(rest as { "aria-label"?: string })["aria-label"]}
      value={value}
      onChange={(e) => onValueChange(e.target.value)}
    >
      {children}
    </select>
  ),
  SelectTrigger: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SelectItem: ({
    value,
    disabled,
    children,
  }: {
    value: string;
    disabled?: boolean;
    children: ReactNode;
  }) => (
    <option value={value} disabled={disabled}>
      {children}
    </option>
  ),
}));

const NOW_ISO = "2026-12-21T12:00:00.000Z";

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

const EMPTY = { schedules: [], nextOffset: null };

async function openNewTaskDialog() {
  const newTask = (
    await screen.findAllByRole("button", { name: "New task" })
  )[0];
  newTask.focus();
  pressEnter(newTask);
  await screen.findByRole("dialog");
}

function selectByLabel(label: string): HTMLSelectElement {
  return screen.getByRole("combobox", { name: label }) as HTMLSelectElement;
}

const CATALOG_ROUTES = (path: string): Response => {
  if (path === "/api/schedules") return jsonResponse(EMPTY);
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
  if (path === "/api/assistant/conversations")
    return jsonResponse({
      conversations: [
        { id: "conv-1", title: "Refactor plan" },
        { id: "conv-2", title: "Docs" },
      ],
    });
  if (path === "/api/saved-workflows")
    return jsonResponse({
      workflows: [{ id: "wf-1", name: "Nightly suite", revision: 4 }],
    });
  return jsonResponse({ error: "not found" }, 404);
};

function stubFormRouter(
  overrides: {
    create?: (body: unknown) => Response;
    patch?: (body: unknown) => Response;
  } = {}
): RecordedCall[] {
  const calls: RecordedCall[] = [];
  stubTaskFetch((path, _url, init) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "POST" && path === "/api/schedules") {
      return (
        overrides.create?.(init?.body ? JSON.parse(String(init.body)) : null) ??
        jsonResponse({ schedule: makeSchedule() }, 201)
      );
    }
    if (method === "PATCH" && /^\/api\/schedules\/[^/]+$/.test(path)) {
      return (
        overrides.patch?.(init?.body ? JSON.parse(String(init.body)) : null) ??
        jsonResponse({ schedule: makeSchedule() })
      );
    }
    return CATALOG_ROUTES(path);
  }, calls);
  return calls;
}

describe("task form (new task and edit)", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("creates a send_prompt task: session, prompt, daily schedule, paused by default", async () => {
    const calls = stubFormRouter();
    renderTasksView();
    await openNewTaskDialog();

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Nightly check" },
    });
    fireEvent.change(selectByLabel("Session"), {
      target: { value: "sess-1" },
    });
    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "run the checks" },
    });
    // The missed-run policy defaults to skip, explained in one sentence.
    expect(selectByLabel("Missed runs").value).toBe("skip");
    expect(
      screen.getByText(
        "Missed runs are recorded as missed; only the next future run fires."
      )
    ).toBeTruthy();
    // The timezone defaults to the browser zone.
    const tzField = screen.getByLabelText("Timezone") as HTMLInputElement;
    expect(tzField.value).toBe(browserTimeZone());

    // Overlap is explained, not configured — there is no concurrency control.
    expect(screen.getByText(/skipped \(overlap\)/)).toBeTruthy();
    expect(screen.queryByLabelText(/allow overlapping runs/i)).toBeNull();

    // Save as paused (the explicit choice), then submit.
    fireEvent.click(screen.getByRole("tab", { name: "Paused" }));
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    await waitFor(() => {
      const create = calls.find(
        (c) => c.method === "POST" && c.path === "/api/schedules"
      );
      expect(create?.body).toEqual({
        name: "Nightly check",
        enabled: false,
        action: {
          kind: "send_prompt",
          sessionId: "sess-1",
          prompt: "run the checks",
        },
        missedPolicy: "skip",
        schedule: { kind: "daily", hour: 9, minute: 0 },
        timezone: browserTimeZone(),
      });
    });
  });

  it("weekly: toggles weekdays and the time; once: local date and time", async () => {
    const calls = stubFormRouter();
    renderTasksView();
    await openNewTaskDialog();

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Weekly sweep" },
    });
    fireEvent.change(selectByLabel("Session"), { target: { value: "sess-2" } });
    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "sweep" },
    });
    fireEvent.change(selectByLabel("Repeats"), { target: { value: "weekly" } });
    // Mon is preselected; add Fri, then Mon again (toggle off) and back on.
    fireEvent.click(screen.getByRole("button", { name: "Fri" }));
    fireEvent.click(screen.getByRole("button", { name: "Mon" }));
    fireEvent.click(screen.getByRole("button", { name: "Mon" }));
    fireEvent.change(screen.getByLabelText("Time of day"), {
      target: { value: "20:30" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));

    await waitFor(() => {
      const create = calls.find((c) => c.method === "POST");
      expect(create?.body).toMatchObject({
        schedule: { kind: "weekly", weekdays: [1, 5], hour: 20, minute: 30 },
      });
    });

    // Once in UTC: the local fields convert to a UTC ISO instant.
    const calls2 = stubFormRouter();
    cleanup();
    renderTasksView();
    await openNewTaskDialog();
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "One shot" },
    });
    fireEvent.change(selectByLabel("Session"), { target: { value: "sess-1" } });
    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "go" },
    });
    fireEvent.change(selectByLabel("Repeats"), { target: { value: "once" } });
    fireEvent.change(screen.getByLabelText("Date"), {
      target: { value: "2027-03-01" },
    });
    fireEvent.change(screen.getByLabelText("Time"), {
      target: { value: "09:00" },
    });
    fireEvent.change(screen.getByLabelText("Timezone"), {
      target: { value: "UTC" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => {
      const create = calls2.find((c) => c.method === "POST");
      expect(create?.body).toMatchObject({
        schedule: { kind: "once", runAt: "2027-03-01T09:00:00.000Z" },
      });
    });
  });

  it("validation errors name the field and only appear after a submit attempt", async () => {
    stubFormRouter();
    renderTasksView();
    await openNewTaskDialog();

    // Before submitting: quiet.
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    expect(await screen.findByText("Name is required")).toBeTruthy();
    expect(screen.getByText("Pick a session")).toBeTruthy();
    expect(screen.getByText("Prompt is required")).toBeTruthy();

    // An out-of-bounds interval names the bound (5 to 43200).
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Too fast" },
    });
    fireEvent.change(selectByLabel("Session"), { target: { value: "sess-1" } });
    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "go" },
    });
    fireEvent.change(selectByLabel("Repeats"), {
      target: { value: "interval" },
    });
    fireEvent.change(screen.getByLabelText(/Every \(minutes/), {
      target: { value: "4" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    expect(
      await screen.findByText(/whole number from 5 to 43200/)
    ).toBeTruthy();
    // Nothing was sent.
    const all = vi.mocked(window.fetch).mock.calls;
    expect(
      all.filter(
        (c) =>
          (c[1]?.method ?? "GET") === "POST" &&
          String(c[0]).startsWith("/api/schedules")
      ).length
    ).toBe(0);
  });

  it("an invalid timezone and a DST-gap once time each name their field", async () => {
    stubFormRouter();
    renderTasksView();
    await openNewTaskDialog();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "x" } });
    fireEvent.change(selectByLabel("Session"), { target: { value: "sess-1" } });
    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "p" },
    });
    fireEvent.change(screen.getByLabelText("Timezone"), {
      target: { value: "Mars/Olympus" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    expect(await screen.findByText(/valid IANA zone name/)).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Timezone"), {
      target: { value: "America/New_York" },
    });
    fireEvent.change(selectByLabel("Repeats"), { target: { value: "once" } });
    fireEvent.change(screen.getByLabelText("Date"), {
      target: { value: "2027-03-14" },
    });
    fireEvent.change(screen.getByLabelText("Time"), {
      target: { value: "02:30" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    expect(
      await screen.findByText(/does not exist in this timezone/)
    ).toBeTruthy();
  });

  it("assistant_turn: conversation picker and prompt", async () => {
    const calls = stubFormRouter();
    renderTasksView();
    await openNewTaskDialog();
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Turn task" },
    });
    fireEvent.change(selectByLabel("What it does"), {
      target: { value: "assistant_turn" },
    });
    fireEvent.change(selectByLabel("Conversation"), {
      target: { value: "conv-1" },
    });
    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "summarize" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => {
      const create = calls.find((c) => c.method === "POST");
      expect(create?.body).toMatchObject({
        action: {
          kind: "assistant_turn",
          conversationId: "conv-1",
          prompt: "summarize",
        },
      });
    });
  });

  it("create_session: project, agent, optional model (default stays null), optional name", async () => {
    const calls = stubFormRouter();
    renderTasksView();
    await openNewTaskDialog();
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Session task" },
    });
    fireEvent.change(selectByLabel("What it does"), {
      target: { value: "create_session" },
    });
    fireEvent.change(selectByLabel("Project"), { target: { value: "proj-1" } });
    fireEvent.change(selectByLabel("Agent"), { target: { value: "codex" } });
    fireEvent.change(selectByLabel("Model"), { target: { value: "gpt-5.5" } });
    fireEvent.change(screen.getByLabelText(/Session name/), {
      target: { value: "  fresh  " },
    });
    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "build" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => {
      const create = calls.find((c) => c.method === "POST");
      expect(create?.body).toMatchObject({
        action: {
          kind: "create_session",
          projectId: "proj-1",
          agentType: "codex",
          model: "gpt-5.5",
          name: "fresh",
          prompt: "build",
        },
      });
    });

    // A fresh dialog: switching the agent drops the previous agent's model
    // (catalog safety), and no model stays null (the agent default).
    cleanup();
    renderTasksView();
    await openNewTaskDialog();
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Session task 2" },
    });
    fireEvent.change(selectByLabel("What it does"), {
      target: { value: "create_session" },
    });
    fireEvent.change(selectByLabel("Project"), { target: { value: "proj-1" } });
    fireEvent.change(selectByLabel("Agent"), { target: { value: "codex" } });
    fireEvent.change(selectByLabel("Model"), { target: { value: "gpt-5.5" } });
    fireEvent.change(selectByLabel("Agent"), { target: { value: "claude" } });
    // The native select falls back to the placeholder option visually; the
    // submitted model is what matters (asserted below).
    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "build" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => {
      const creates = calls.filter((c) => c.method === "POST");
      const body = creates[creates.length - 1]?.body as {
        action: { model?: string | null };
      };
      expect(body.action.model).toBeNull();
    });
  });

  it("start_workflow: pinned revision by default, follow latest as the explicit choice", async () => {
    const calls = stubFormRouter();
    renderTasksView();
    await openNewTaskDialog();
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Workflow task" },
    });
    fireEvent.change(selectByLabel("What it does"), {
      target: { value: "start_workflow" },
    });
    fireEvent.change(selectByLabel("Saved workflow"), {
      target: { value: "wf-1" },
    });
    // Pinned by default to the workflow's current revision.
    expect(selectByLabel("Revision").value).toBe("pinned");
    expect(screen.getByRole("option", { name: /Pin revision 4/ })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => {
      const create = calls.find((c) => c.method === "POST");
      expect(create?.body).toMatchObject({
        action: {
          kind: "start_workflow",
          workflowId: "wf-1",
          revision: 4,
        },
      });
    });

    // The explicit follow-latest choice, in a fresh dialog.
    cleanup();
    renderTasksView();
    await openNewTaskDialog();
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Workflow task 2" },
    });
    fireEvent.change(selectByLabel("What it does"), {
      target: { value: "start_workflow" },
    });
    fireEvent.change(selectByLabel("Saved workflow"), {
      target: { value: "wf-1" },
    });
    fireEvent.change(selectByLabel("Revision"), {
      target: { value: "follow_latest" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    await waitFor(() => {
      const creates = calls.filter((c) => c.method === "POST");
      expect(creates[creates.length - 1]?.body).toMatchObject({
        action: { revision: "follow_latest" },
      });
    });
  });

  it("edit: says saving creates a new version and PATCHes with the revision", async () => {
    const calls: RecordedCall[] = [];
    stubTaskFetch((path, _url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && path === "/api/schedules")
        return jsonResponse({ schedules: [makeSchedule()], nextOffset: null });
      if (method === "GET" && /\/runs$/.test(path))
        return jsonResponse({ runs: [], nextOffset: null });
      if (method === "GET" && /^\/api\/schedules\/[^/]+$/.test(path))
        return jsonResponse({ schedule: makeSchedule() });
      if (method === "PATCH")
        return jsonResponse({
          schedule: makeSchedule({ version: 4, name: "Renamed" }),
        });
      return CATALOG_ROUTES(path);
    }, calls);
    renderTasksView();
    fireEvent.click(
      await screen.findByRole("button", { name: /Nightly check/ })
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /Edit Nightly check/ })
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog.textContent).toMatch(/creates a new version/i);
    // The existing values prefill.
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe(
      "Nightly check"
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Renamed" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    await waitFor(() => {
      const patch = calls.find((c) => c.method === "PATCH");
      expect(patch?.body).toMatchObject({ name: "Renamed", version: 3 });
    });
  });

  it("a server 422 surfaces its message", async () => {
    stubTaskFetch((path, url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && path === "/api/schedules") {
        return jsonResponse(
          {
            error: "everyMinutes must be an integer from 5 to 43200",
            code: "INVALID_SCHEDULE",
          },
          422
        );
      }
      return CATALOG_ROUTES(path);
    });
    renderTasksView();
    await openNewTaskDialog();
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Server refuse" },
    });
    fireEvent.change(selectByLabel("Session"), { target: { value: "sess-1" } });
    fireEvent.change(screen.getByLabelText("Prompt"), {
      target: { value: "p" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create task" }));
    expect(
      await screen.findByText(/everyMinutes must be an integer/)
    ).toBeTruthy();
  });

  it("a 409 revision conflict tells the user to reopen from the current version", async () => {
    stubTaskFetch((path, url, init) => {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PATCH") {
        return jsonResponse(
          {
            error: "stale revision",
            code: "REVISION_CONFLICT",
            current: { version: 4, updatedAt: "2026-12-21T12:00:00.000Z" },
          },
          409
        );
      }
      if (method === "GET" && path === "/api/schedules")
        return jsonResponse({ schedules: [makeSchedule()], nextOffset: null });
      if (method === "GET" && /\/runs$/.test(path))
        return jsonResponse({ runs: [], nextOffset: null });
      if (method === "GET" && /^\/api\/schedules\/[^/]+$/.test(path))
        return jsonResponse({ schedule: makeSchedule() });
      return CATALOG_ROUTES(path);
    });
    renderTasksView();
    fireEvent.click(
      await screen.findByRole("button", { name: /Nightly check/ })
    );
    fireEvent.click(
      await screen.findByRole("button", { name: /Edit Nightly check/ })
    );
    await screen.findByRole("dialog");
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Renamed elsewhere too" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save changes" }));
    expect(
      await screen.findByText(
        /changed elsewhere\. Close this editor and reopen/
      )
    ).toBeTruthy();
  });

  it("the dialog's Cancel button closes without a request", async () => {
    const calls = stubFormRouter();
    renderTasksView();
    await openNewTaskDialog();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(calls.find((c) => c.method === "POST")).toBeUndefined();
  });
});
