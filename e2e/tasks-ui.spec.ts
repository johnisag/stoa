import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { test, assertIsolatedConfig } from "./fixtures/test";
import type { SessionRecord } from "./support/api";
import { ensureDesktopSidebarExpanded, openApp } from "./support/ui";
import type {
  TaskDefinition,
  TaskOccurrence,
  TaskOccurrenceListResponse,
} from "../lib/schedule-contract";

const CANARY_TOKEN = "TASK_QUEUE_CANARY";
const CANARY_PROMPT = "echo TASK_QUEUE_CANARY";
const EXPECTED_SESSION_AGENT_IDS = [
  "claude",
  "codex",
  "hermes",
  "kilo",
  "kimi",
  "prime",
  "opencode",
  "freehand",
  "qwen",
];

async function fetchSessions(
  request: APIRequestContext
): Promise<SessionRecord[]> {
  const res = await request.get("/api/sessions", { timeout: 20_000 });
  if (!res.ok()) {
    throw new Error(`GET /api/sessions failed (${res.status()})`);
  }
  const body = (await res.json()) as { sessions: SessionRecord[] };
  return body.sessions;
}

function expectTargetShellAlive(
  sessions: SessionRecord[],
  targetId: string,
  expectedCount: number
): void {
  expect(sessions).toHaveLength(expectedCount);
  const found = sessions.find((s) => s.id === targetId);
  expect(found).toBeDefined();
  expect(found?.agent_type).toBe("shell");
  expect(found?.status).not.toBe("dead");
}

async function fetchTaskListBody(
  request: APIRequestContext
): Promise<{ tasks: TaskDefinition[]; nextOffset: number | null }> {
  const res = await request.get("/api/tasks?limit=100", { timeout: 20_000 });
  if (!res.ok()) throw new Error(`GET /api/tasks failed (${res.status()})`);
  return (await res.json()) as {
    tasks: TaskDefinition[];
    nextOffset: number | null;
  };
}

async function fetchTaskState(
  request: APIRequestContext,
  taskId: string
): Promise<{ status: number; task: TaskDefinition | null }> {
  const res = await request.get(`/api/tasks/${encodeURIComponent(taskId)}`, {
    timeout: 20_000,
  });
  if (!res.ok()) return { status: res.status(), task: null };
  const body = (await res.json()) as { task: TaskDefinition };
  return { status: res.status(), task: body.task };
}

async function fetchOccurrences(
  request: APIRequestContext,
  taskId: string
): Promise<TaskOccurrence[]> {
  const res = await request.get(
    `/api/tasks/${encodeURIComponent(taskId)}/occurrences?limit=100`,
    { timeout: 20_000 }
  );
  if (!res.ok()) {
    throw new Error(
      `GET /api/tasks/${taskId}/occurrences failed (${res.status()})`
    );
  }
  const body = (await res.json()) as TaskOccurrenceListResponse;
  return body.occurrences;
}

async function expectOccurrenceStatus(
  request: APIRequestContext,
  taskId: string,
  occurrenceId: string,
  expectedStatus: string
): Promise<void> {
  await expect
    .poll(
      async () => {
        const list = await fetchOccurrences(request, taskId);
        return list.find((o) => o.id === occurrenceId)?.status ?? "missing";
      },
      { timeout: 15_000, intervals: [200, 400, 1_000] }
    )
    .toBe(expectedStatus);
}

async function requireOccurrence(
  request: APIRequestContext,
  taskId: string,
  occurrenceId: string
): Promise<TaskOccurrence> {
  const list = await fetchOccurrences(request, taskId);
  const found = list.find((o) => o.id === occurrenceId);
  expect(found, `occurrence ${occurrenceId} present`).toBeDefined();
  return found as TaskOccurrence;
}

async function openTasksDestination(page: Page): Promise<void> {
  await openApp(page);
  await ensureDesktopSidebarExpanded(page);
  const nav = page.locator('nav[aria-label="Main navigation"]:visible').first();
  await nav.getByRole("button", { name: "Tasks", exact: true }).click();
  await expect(
    page.getByRole("button", { name: "How Tasks works", exact: true })
  ).toBeVisible({ timeout: 60_000 });
  await expect(
    page.getByRole("button", { name: "New task", exact: true }).first()
  ).toBeVisible({ timeout: 30_000 });
}

test.describe("Durable Tasks UI and lifecycle (acceptance line 113)", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Desktop Tasks UI scenario runs on desktop-chromium project"
  );

  // Tasks are not tracked by TestSandbox; sweep only this test's tag-prefixed
  // tasks before sandbox session/dir teardown so a failed run never leaves a
  // timer task firing against later tests on the shared server.
  test.afterEach(async ({ request, sandbox }) => {
    try {
      for (let pageIndex = 0; pageIndex < 3; pageIndex += 1) {
        const offset = pageIndex * 100;
        const res = await request.get(`/api/tasks?limit=100&offset=${offset}`, {
          timeout: 10_000,
        });
        if (!res.ok()) return;
        const body = (await res.json()) as {
          tasks?: TaskDefinition[];
          nextOffset?: number | null;
        };
        const leftovers = (body.tasks ?? []).filter((t) =>
          t.name.startsWith(`${sandbox.tag}-`)
        );
        await Promise.all(
          leftovers.map((t) =>
            request
              .delete(`/api/tasks/${encodeURIComponent(t.id)}`, {
                timeout: 10_000,
              })
              .catch(() => undefined)
          )
        );
        if (!body.nextOffset) break;
      }
    } catch {
      // Best-effort task cleanup; sandbox fixture still cleans sessions.
    }
  });

  test("queue_prompt lifecycle in browser: create ground truth, UI pause/resume/run now/history, idempotent replay, confirmed UI delete, shell survives", async ({
    page,
    request,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const dir = sandbox.makeDir("tasks-lifecycle");
    const project = await sandbox.createProject("tasks-lifecycle", dir);
    const target = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    expect(target.agent_type).toBe("shell");

    const sessionsAfterTargetCreate = await fetchSessions(request);
    const S0 = sessionsAfterTargetCreate.length;
    expect(sessionsAfterTargetCreate.some((s) => s.id === target.id)).toBe(
      true
    );

    const anchorAt = new Date(Date.now() + 30 * 60_000).toISOString();
    const taskName = sandbox.uniqueName("queue-task");

    // Create queue_prompt via POST /api/tasks per acceptance line 113.
    const createRes = await request.post("/api/tasks", {
      data: {
        name: taskName,
        action: {
          kind: "queue_prompt",
          sessionId: target.id,
          prompt: CANARY_PROMPT,
        },
        schedule: { kind: "interval", everyMinutes: 5, anchorAt },
        timezone: "UTC",
      },
      timeout: 20_000,
    });
    expect(createRes.status()).toBe(201);
    const { task } = (await createRes.json()) as { task: TaskDefinition };
    expect(task.id).toBeTruthy();
    expect(task.enabled).toBe(true);
    expect(task.version).toBe(1);

    await openTasksDestination(page);
    const taskRow = page
      .locator("button[aria-pressed]")
      .filter({ hasText: taskName });
    await expect(taskRow).toHaveCount(1, { timeout: 20_000 });
    await expect(taskRow).toBeVisible();
    await taskRow.click();
    await expect(
      page.getByRole("heading", { name: taskName, exact: true })
    ).toBeVisible();

    // Prompt canary is legitimately shown in the Prompt card of the detail.
    await expect(page.getByText(CANARY_PROMPT, { exact: true })).toBeVisible();

    const pauseBtn = page.getByRole("button", {
      name: "Pause",
      exact: true,
    });
    const resumeBtn = page.getByRole("button", {
      name: "Resume",
      exact: true,
    });
    const runNowBtn = page.getByRole("button", {
      name: "Run now",
      exact: true,
    });

    // 1. Pause via Tasks UI.
    await expect(pauseBtn).toBeVisible();
    await pauseBtn.click();
    await expect(resumeBtn).toBeVisible();
    const paused = await fetchTaskState(request, task.id);
    expect(paused.status).toBe(200);
    expect(paused.task?.enabled).toBe(false);
    expect(paused.task?.nextRunAt).toBeNull();
    expectTargetShellAlive(await fetchSessions(request), target.id, S0);

    // 2. Resume via Tasks UI (future nextRunAt, zero missed backlog).
    await resumeBtn.click();
    await expect(pauseBtn).toBeVisible();
    const resumed = await fetchTaskState(request, task.id);
    expect(resumed.status).toBe(200);
    expect(resumed.task?.enabled).toBe(true);
    const resumedNextRunAt = resumed.task?.nextRunAt ?? null;
    expect(resumedNextRunAt).not.toBeNull();
    expect(Date.parse(resumedNextRunAt as string)).toBeGreaterThan(Date.now());
    const occAfterResume = await fetchOccurrences(request, task.id);
    expect(occAfterResume.filter((o) => o.status === "missed")).toHaveLength(0);
    expect(occAfterResume).toHaveLength(0);

    // 3. Run now via Tasks UI; assert its own POST /run wire response.
    const uiRunResponsePromise = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname === `/api/tasks/${task.id}/run`,
      { timeout: 30_000 }
    );
    await runNowBtn.click();
    const uiRunRes = await uiRunResponsePromise;
    expect(uiRunRes.status()).toBe(201);
    const uiRunBody = (await uiRunRes.json()) as {
      occurrence: TaskOccurrence;
      created: boolean;
    };
    expect(uiRunBody.created).toBe(true);
    expect(uiRunBody.occurrence).toBeTruthy();
    const uiOccId = uiRunBody.occurrence.id;
    expect(uiOccId).toBeTruthy();

    await expectOccurrenceStatus(request, task.id, uiOccId, "delivered");
    const uiOcc = await requireOccurrence(request, task.id, uiOccId);
    expect(uiOcc.status).toBe("delivered");
    expect(uiOcc.sessionId).toBe(target.id);
    expect(uiOcc.kind).toBe("queue_prompt");
    expect(uiOcc.errorSummary ?? "").not.toContain(CANARY_TOKEN);
    expect((uiOcc.errorSummary ?? "").length).toBeLessThanOrEqual(200);

    const afterUiRunTask = await fetchTaskState(request, task.id);
    expect(afterUiRunTask.task?.enabled).toBe(true);
    expect(afterUiRunTask.task?.nextRunAt).toBe(resumedNextRunAt);
    expectTargetShellAlive(await fetchSessions(request), target.id, S0);

    // Fresh keyless request.post run also returns 201 { occurrence, created: true }.
    const keylessRunRes = await request.post(
      `/api/tasks/${encodeURIComponent(task.id)}/run`,
      { data: {}, timeout: 20_000 }
    );
    expect(keylessRunRes.status()).toBe(201);
    const keylessRunBody = (await keylessRunRes.json()) as {
      occurrence: TaskOccurrence;
      created: boolean;
    };
    expect(keylessRunBody.created).toBe(true);
    expect(keylessRunBody.occurrence.id).not.toBe(uiOccId);
    await expectOccurrenceStatus(
      request,
      task.id,
      keylessRunBody.occurrence.id,
      "delivered"
    );
    expect((await fetchTaskState(request, task.id)).task?.enabled).toBe(true);
    expectTargetShellAlive(await fetchSessions(request), target.id, S0);

    // 4. Occurrence history UI: open task detail and inspect the row.
    // Scope every canary absence check to the history region/row/errorSummary
    // (never the whole page, where Prompt legitimately shows the canary).
    await taskRow.click();
    const history = page.getByRole("region", {
      name: "Occurrence history",
    });
    await expect(history).toBeVisible();
    const historyRow = history.locator(`#occurrence-${uiOccId}`);
    await expect(historyRow).toBeVisible({ timeout: 20_000 });
    await expect(historyRow).toContainText("Queued (delivered to queue)");
    await expect(historyRow).toContainText("operator");
    expect(uiOcc.startedAt).not.toBeNull();
    await expect(historyRow).toContainText(uiOcc.startedAt as string);
    expect(await historyRow.innerText()).not.toContain(CANARY_TOKEN);
    expect(await history.innerText()).not.toContain(CANARY_TOKEN);
    expect((uiOcc.errorSummary ?? "").includes(CANARY_TOKEN)).toBe(false);
    await expect(page.getByText(CANARY_PROMPT, { exact: true })).toBeVisible();

    // 5. Idempotent replay via request.post with identical key.
    const beforeReplay = await fetchOccurrences(request, task.id);
    const firstReplayRes = await request.post(
      `/api/tasks/${encodeURIComponent(task.id)}/run`,
      { data: { idempotencyKey: "pw-run-replay" }, timeout: 20_000 }
    );
    expect(firstReplayRes.status()).toBe(201);
    const firstReplay = (await firstReplayRes.json()) as {
      occurrence: TaskOccurrence;
      created: boolean;
    };
    expect(firstReplay.created).toBe(true);

    const secondReplayRes = await request.post(
      `/api/tasks/${encodeURIComponent(task.id)}/run`,
      { data: { idempotencyKey: "pw-run-replay" }, timeout: 20_000 }
    );
    expect(secondReplayRes.status()).toBe(200);
    const secondReplay = (await secondReplayRes.json()) as {
      occurrence: TaskOccurrence;
      created: boolean;
    };
    expect(secondReplay.created).toBe(false);
    expect(firstReplay.occurrence.id).toBe(secondReplay.occurrence.id);

    await expectOccurrenceStatus(
      request,
      task.id,
      firstReplay.occurrence.id,
      "delivered"
    );
    const afterReplay = await fetchOccurrences(request, task.id);
    expect(afterReplay.length - beforeReplay.length).toBeLessThanOrEqual(1);
    expect(
      afterReplay.filter((o) => o.id === firstReplay.occurrence.id)
    ).toHaveLength(1);
    expect(
      afterReplay.filter((o) => o.id === firstReplay.occurrence.id)[0]
        ?.sessionId
    ).toBe(target.id);
    expect((await fetchTaskState(request, task.id)).task?.enabled).toBe(true);
    expectTargetShellAlive(await fetchSessions(request), target.id, S0);

    // 6. Delete via Tasks UI with confirmation (Cancel first is non-destructive).
    const deleteBtn = page.getByRole("button", {
      name: "Delete",
      exact: true,
    });
    await deleteBtn.click();
    let confirmDialog = page.getByRole("alertdialog", {
      name: "Confirm delete task",
    });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await expect(confirmDialog).toBeHidden();
    expect((await fetchTaskState(request, task.id)).status).toBe(200);

    await deleteBtn.click();
    confirmDialog = page.getByRole("alertdialog", {
      name: "Confirm delete task",
    });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog
      .getByRole("button", { name: "Delete permanently", exact: true })
      .click();

    await expect(confirmDialog).toBeHidden({ timeout: 20_000 });
    await expect(taskRow).toHaveCount(0, { timeout: 20_000 });
    await expect(
      page.getByRole("heading", { name: taskName, exact: true })
    ).toHaveCount(0);

    expect((await fetchTaskState(request, task.id)).status).toBe(404);
    const listAfterDelete = await fetchTaskListBody(request);
    expect(listAfterDelete.tasks.map((t) => t.id)).not.toContain(task.id);
    const deletedOccRes = await request.get(
      `/api/tasks/${encodeURIComponent(task.id)}/occurrences`,
      { timeout: 20_000 }
    );
    expect(deletedOccRes.status()).toBe(404);

    // Target shell session survives task deletion and still has S0 count.
    expectTargetShellAlive(await fetchSessions(request), target.id, S0);
  });

  test("POST /api/tasks rejects shell create_session, autoApprove extras and third/aliased action kinds with 422 and creates nothing", async ({
    request,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const dir = sandbox.makeDir("tasks-validation");
    const project = await sandbox.createProject("tasksval", dir);
    const anchorAt = new Date(Date.now() + 60 * 60_000).toISOString();
    const schedule = { kind: "interval", everyMinutes: 5, anchorAt };

    const beforeTasks = (await fetchTaskListBody(request)).tasks.length;
    const beforeSessions = (await fetchSessions(request)).length;

    const invalidBodies: Array<{
      label: string;
      body: Record<string, unknown>;
    }> = [
      {
        label: "create_session agentType shell",
        body: {
          name: `${sandbox.tag}-bad-shell-agent`,
          action: {
            kind: "create_session",
            projectId: project.id,
            agentType: "shell",
            prompt: "echo NEVER_RUN_SHELL_TASK",
          },
          schedule,
        },
      },
      {
        label: "create_session extra autoApprove true",
        body: {
          name: `${sandbox.tag}-bad-auto-approve`,
          action: {
            kind: "create_session",
            projectId: project.id,
            agentType: "claude",
            model: null,
            name: "",
            prompt: "echo NEVER_RUN_AUTO_APPROVE",
            autoApprove: true,
          },
          schedule,
        },
      },
      {
        label: "queue_prompt extra autoApprove true",
        body: {
          name: `${sandbox.tag}-bad-qp-auto-approve`,
          action: {
            kind: "queue_prompt",
            sessionId: "00000000-0000-0000-0000-000000000000",
            prompt: "echo NEVER_RUN_QP_BYPASS",
            autoApprove: true,
          },
          schedule,
        },
      },
      ...(
        [
          "queuePrompt",
          "createSession",
          "send_prompt",
          "spawn_agent",
          "shell",
        ] as const
      ).map((kind) => ({
        label: `aliased/third action kind ${kind}`,
        body: {
          name: `${sandbox.tag}-bad-kind-${kind}`,
          action: {
            kind,
            sessionId: "00000000-0000-0000-0000-000000000000",
            prompt: "echo NEVER_RUN_ALIAS",
          },
          schedule,
        },
      })),
    ];

    for (const item of invalidBodies) {
      const res = await request.post("/api/tasks", {
        data: item.body,
        timeout: 20_000,
      });
      expect(res.status(), item.label).toBe(422);
      const body = (await res.json()) as { error?: string };
      expect(typeof body.error, item.label).toBe("string");
      expect(body.error, item.label).toBeTruthy();

      // Assert after each rejection so any side effect is pinpointed.
      expect(
        (await fetchTaskListBody(request)).tasks.length,
        `${item.label}: tasks count`
      ).toBe(beforeTasks);
      expect(
        (await fetchSessions(request)).length,
        `${item.label}: sessions count`
      ).toBe(beforeSessions);
    }

    // Final ground truth: still zero new tasks and zero spawned sessions.
    expect((await fetchTaskListBody(request)).tasks.length).toBe(beforeTasks);
    expect((await fetchSessions(request)).length).toBe(beforeSessions);
  });

  test("TaskFormDialog UI create offers only queue_prompt/create_session targets without shell agent and validates interval before POST", async ({
    page,
    request,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const dir = sandbox.makeDir("tasks-ui-form");
    const project = await sandbox.createProject("tasks-ui-form", dir);
    const target = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    const s0 = (await fetchSessions(request)).length;

    await openTasksDestination(page);

    let createPostCount = 0;
    page.on("request", (req) => {
      if (
        req.method() === "POST" &&
        new URL(req.url()).pathname === "/api/tasks"
      ) {
        createPostCount += 1;
      }
    });

    await page
      .getByRole("button", { name: "New task", exact: true })
      .first()
      .click();
    const dialog = page.getByRole("dialog", { name: "New task" });
    await expect(dialog).toBeVisible({ timeout: 20_000 });

    // Exactly two action kinds are offered.
    await expect(dialog.locator('input[name="task-action-kind"]')).toHaveCount(
      2
    );
    const queueRadio = dialog.getByRole("radio", {
      name: "Queue prompt to a session",
      exact: true,
    });
    const createSessionRadio = dialog.getByRole("radio", {
      name: "Create a new agent session",
      exact: true,
    });
    await expect(queueRadio).toBeChecked();

    await createSessionRadio.click();
    await expect(createSessionRadio).toBeChecked();
    const agentSelect = dialog.getByRole("combobox", {
      name: "Agent",
      exact: true,
    });
    await expect(agentSelect).toBeVisible();
    const agentValues = await agentSelect
      .locator("option")
      .evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
    expect(agentValues).toEqual(EXPECTED_SESSION_AGENT_IDS);
    expect(agentValues).not.toContain("shell");

    // Switch back to queue_prompt targeting the shell session.
    await queueRadio.click();
    await expect(queueRadio).toBeChecked();

    const taskName = sandbox.uniqueName("ui-task");
    await dialog.getByRole("textbox", { name: /^Name\b/ }).fill(taskName);
    const targetSelect = dialog.getByRole("combobox", {
      name: /^Target session/,
    });
    await targetSelect.selectOption(target.id);
    await expect(targetSelect).toHaveValue(target.id);
    await dialog
      .getByRole("textbox", { name: /^Prompt\b/ })
      .fill(CANARY_PROMPT);

    await dialog
      .getByRole("combobox", { name: "Repeat", exact: true })
      .selectOption("interval");
    const minutesInput = dialog.getByRole("spinbutton", {
      name: /Every N minutes/,
    });
    await minutesInput.fill("2");
    await dialog.getByRole("textbox", { name: /IANA timezone/ }).fill("UTC");

    // Client validation refuses interval < 5 min without any POST.
    await dialog
      .getByRole("button", { name: "Create task", exact: true })
      .click();
    await expect(
      dialog.getByText(/^Minutes must be a whole number from 5 to 43200$/)
    ).toBeVisible();
    expect(createPostCount).toBe(0);
    await expect(dialog).toBeVisible();

    await minutesInput.fill("5");
    const uiCreateResPromise = page.waitForResponse(
      (res) =>
        res.request().method() === "POST" &&
        new URL(res.url()).pathname === "/api/tasks",
      { timeout: 30_000 }
    );
    await dialog
      .getByRole("button", { name: "Create task", exact: true })
      .click();
    const uiCreateRes = await uiCreateResPromise;
    expect(uiCreateRes.status()).toBe(201);
    const { task } = (await uiCreateRes.json()) as {
      task: TaskDefinition;
    };
    expect(task.enabled).toBe(true);
    expect(task.version).toBe(1);
    expect(task.action.kind).toBe("queue_prompt");
    expect(task.action.prompt).toBe(CANARY_PROMPT);

    await expect(dialog).toBeHidden({ timeout: 20_000 });
    await expect(
      page.getByRole("heading", { name: taskName, exact: true })
    ).toBeVisible({ timeout: 20_000 });
    const taskRow = page
      .locator("button[aria-pressed]")
      .filter({ hasText: taskName });
    await expect(taskRow).toHaveCount(1);
    await expect(page.getByText(CANARY_PROMPT, { exact: true })).toBeVisible();
    expect((await fetchSessions(request)).length).toBe(s0);

    // Clean up through the same Tasks UI confirmation flow.
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    const confirmDialog = page.getByRole("alertdialog", {
      name: "Confirm delete task",
    });
    await expect(confirmDialog).toBeVisible();
    await confirmDialog
      .getByRole("button", { name: "Delete permanently", exact: true })
      .click();
    await expect(taskRow).toHaveCount(0, { timeout: 20_000 });
    expect((await fetchTaskState(request, task.id)).status).toBe(404);
    expect((await fetchSessions(request)).length).toBe(s0);
  });
});
