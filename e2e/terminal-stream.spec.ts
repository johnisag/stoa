import { test, expect, assertIsolatedConfig } from "./fixtures/test";
import { openApp, openSessionInUi } from "./support/ui";

/**
 * The terminal stream contract as the browser sees it.
 *
 * These claims were previously unasserted by any spec: the incoming frame
 * sequence (reset before output, JSON text only), `POST /api/sessions/[id]/read`
 * (its helper existed but no spec ever called it — which is exactly how the
 * custom-server split-brain, where a route could not see a PTY the WebSocket
 * spawned, stayed invisible to the browser suite), a second viewer joining
 * without resetting the first, and `/ws/events` delivery.
 */
test.describe("terminal stream, read route, and multiple viewers", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Raw socket and multi-context viewer checks run on desktop-chromium"
  );

  test("attach replays reset then JSON output, and the read route returns the live screen", async ({
    page,
    sandbox,
    wsCapture,
    api,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("stream-workspace");
    const project = await sandbox.createProject("stream", dir);
    const before = (await api.listSessions()).length;
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    const key = session.tmux_name!;
    expect((await api.listSessions()).length).toBe(before + 1);

    // The read route refuses honestly before anything is attached.
    const cold = await api.raw("POST", `/api/sessions/${session.id}/read`, {
      maxLines: 40,
    });
    expect(cold.status).toBe(400);
    expect(cold.body).toEqual({ error: "Session is not running" });

    await openApp(page);
    await openSessionInUi(page, session);
    const wsId = await wsCapture.waitForSingleStableSocket(key);

    await expect
      .poll(async () => (await wsCapture.incomingFrames(wsId)).length, {
        timeout: 30_000,
      })
      .toBeGreaterThan(1);

    const frames = await wsCapture.incomingFrames(wsId);
    expect(frames[0].type).toBe("reset");
    const types = new Set(frames.map((f) => String(f.type)));
    for (const type of types) {
      expect(["reset", "output", "exit", "error"]).toContain(type);
    }
    expect(types.has("output")).toBe(true);
    expect(types.has("error")).toBe(false);
    // Stoa's protocol is JSON text only. Counted, not dropped — and scoped to
    // /ws/, because Next's own dev-mode HMR socket legitimately carries binary.
    expect(await wsCapture.binaryFramesReceived("/ws/")).toBe(0);
    expect(
      (await wsCapture.socketUrls()).some((u) => u.includes("/ws/terminal"))
    ).toBe(true);

    // Type into the terminal and read the SAME rendered screen back through the
    // API route, which lives in the Next bundle rather than server.ts's graph.
    const marker = `STREAM_${sandbox.tag}`;
    await page.locator(".xterm-helper-textarea:visible").last().focus();
    await page.keyboard.type(`echo ${marker}`);
    await page.keyboard.press("Enter");

    await expect
      .poll(async () => (await api.readSessionScreen(session.id)).content, {
        timeout: 30_000,
        message: `read route should see the PTY the WebSocket spawned (marker ${marker})`,
      })
      .toContain(marker);

    // The browser received it too, and the session row count is unchanged.
    const received = (await wsCapture.incomingFrames(wsId))
      .filter((f) => f.type === "output")
      .map((f) => String(f.data ?? ""))
      .join("");
    expect(received).toContain(marker);
    expect((await api.listSessions()).length).toBe(before + 1);
  });

  test("a second viewer attaches without resetting the first, and both see new output", async ({
    page,
    browser,
    sandbox,
    wsCapture,
    api,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("viewer-workspace");
    const project = await sandbox.createProject("viewers", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    const key = session.tmux_name!;

    await openApp(page);
    await openSessionInUi(page, session);
    const wsId = await wsCapture.waitForSingleStableSocket(key);
    await expect
      .poll(async () => (await wsCapture.incomingFrames(wsId)).length)
      .toBeGreaterThan(1);
    const resetsBefore = (await wsCapture.incomingFrames(wsId)).filter(
      (f) => f.type === "reset"
    ).length;

    // Second viewer: a separate browser context, as a second device would be.
    const ctx2 = await browser.newContext();
    try {
      const page2 = await ctx2.newPage();
      await page2.goto(baseURL!);
      const wsUrl = `${baseURL!.replace(/^http/, "ws")}/ws/terminal`;
      await page2.evaluate(
        async ({ url, attachKey }) => {
          const store = window as unknown as {
            __viewer2?: { frames: string[]; opened: boolean };
          };
          store.__viewer2 = { frames: [], opened: false };
          const ws = new WebSocket(url);
          ws.onmessage = (ev) => store.__viewer2!.frames.push(String(ev.data));
          await new Promise<void>((resolve) => {
            ws.onopen = () => {
              store.__viewer2!.opened = true;
              resolve();
            };
          });
          ws.send(
            JSON.stringify({
              type: "attach",
              key: attachKey,
              cols: 90,
              rows: 28,
            })
          );
        },
        { url: wsUrl, attachKey: key }
      );

      const marker = `SECOND_VIEWER_${sandbox.tag}`;
      await page.locator(".xterm-helper-textarea:visible").last().focus();
      await page.keyboard.type(`echo ${marker}`);
      await page.keyboard.press("Enter");

      // Viewer 1 received the new bytes...
      await expect
        .poll(
          async () =>
            (await wsCapture.incomingFrames(wsId))
              .filter((f) => f.type === "output")
              .map((f) => String(f.data ?? ""))
              .join("")
              .includes(marker),
          { timeout: 30_000 }
        )
        .toBe(true);

      // ...and so did viewer 2, which joined after them.
      await expect
        .poll(
          async () =>
            page2.evaluate(
              (token) =>
                (
                  (
                    window as unknown as {
                      __viewer2?: { frames: string[] };
                    }
                  ).__viewer2?.frames ?? []
                )
                  .join("")
                  .includes(token),
              marker
            ),
          { timeout: 30_000 }
        )
        .toBe(true);

      // Joining must never repaint viewer 1 from scratch.
      const resetsAfter = (await wsCapture.incomingFrames(wsId)).filter(
        (f) => f.type === "reset"
      ).length;
      expect(resetsAfter).toBe(resetsBefore);
    } finally {
      await ctx2.close();
    }
  });

  test("/ws/events pushes session status and task_changed for an API-created task", async ({
    page,
    sandbox,
    api,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("events-workspace");
    const project = await sandbox.createProject("events", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });

    await openApp(page);
    // Status is derived from the rendered screen of LIVE sessions, so the
    // session must actually be attached before a tick can report it.
    await openSessionInUi(page, session);
    const wsUrl = `${baseURL!.replace(/^http/, "ws")}/ws/events`;
    await page.evaluate(async (url) => {
      const store = window as unknown as {
        __events?: string[];
        __eventSocket?: WebSocket;
      };
      store.__events = [];
      const ws = new WebSocket(url);
      store.__eventSocket = ws;
      ws.onmessage = (ev) => store.__events!.push(String(ev.data));
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error("events socket failed"));
      });
    }, wsUrl);

    // A status frame covering the managed sessions arrives. The server ticks on
    // STATUS_TICK_INTERVAL_MS (30s) and forces a full re-broadcast for a
    // newly-connected client, so allow two intervals.
    await expect
      .poll(
        async () =>
          page.evaluate(
            (id) =>
              (
                (window as unknown as { __events?: string[] }).__events ?? []
              ).some((f) => f.includes('"type":"status"') && f.includes(id)),
            session.id
          ),
        { timeout: 75_000, intervals: [1000, 2000, 5000] }
      )
      .toBe(true);

    // A task created through the API must invalidate the Tasks cache in-browser.
    const anchor = new Date(Date.now() + 10 * 60_000).toISOString();
    const created = await api.raw("POST", "/api/tasks", {
      name: "events-probe",
      action: {
        kind: "queue_prompt",
        sessionId: session.id,
        prompt: "echo EVENTS_CANARY",
      },
      schedule: { kind: "interval", everyMinutes: 5, anchorAt: anchor },
    });
    expect(created.status).toBe(201);
    const taskId = String(
      (created.body as { task?: { id?: string } })?.task?.id
    );
    expect(taskId).toBeTruthy();

    try {
      await expect
        .poll(
          async () =>
            page.evaluate(
              (id) =>
                (
                  (window as unknown as { __events?: string[] }).__events ?? []
                ).some((f) => f.includes("task_changed") && f.includes(id)),
              taskId
            ),
          { timeout: 30_000 }
        )
        .toBe(true);
    } finally {
      await api.raw("DELETE", `/api/tasks/${taskId}`);
    }
  });
});
