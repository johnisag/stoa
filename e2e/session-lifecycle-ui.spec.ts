import type { APIRequestContext, Locator, Page } from "@playwright/test";
import { test, expect, assertIsolatedConfig } from "./fixtures/test";
import type { SessionRecord } from "./support/api";
import type { WsCapture } from "./support/websocket-capture";
import {
  ensureDesktopSidebarExpanded,
  openApp,
  openSessionInUi,
} from "./support/ui";

/**
 * Remaining browser claims of docs/acceptance.md lines 104-105 that
 * e2e/terminal-stream.spec.ts does not already assert:
 *
 * - Line 104 (covered here that terminal-stream.spec.ts leaves open):
 *   session creation through the New session DIALOG (agent = Terminal) with
 *   `before + 1` ground truth and one sidebar row; reset -> output snapshot ->
 *   live output sequence on the session socket with no exit/error frame; the 50
 *   CANARY_LINE_001..050 markers each exactly once in the terminal WS output
 *   stream and the server headless xterm screen (`/read`); `FROM_SECOND_PAGE`
 *   echoed once in BOTH viewers; viewer 2
 *   context CLOSED while page 1 keeps typing `STILL_ALIVE_AFTER_VIEWER_CLOSE`
 *   (once), session count stays `before + 1`, and `POST /read` returns it.
 *   (terminal-stream.spec.ts test 2 already asserts viewer 2 attach does not
 *   change viewer 1's reset count and both receive a post-join marker, so this
 *   spec asserts that invariant inline rather than adding a duplicate test.)
 * - Line 105: `exit 42` once (`code === 42`), post-exit input produces no shell
 *   echo/output, viewer socket close/reconnect repaints reset+snapshot of the
 *   dead screen without respawning, explicit UI Relaunch keeps cwd/count and
 *   runs `echo RELAUNCHED_OK` once; 1280x800 resize + split-divider drag dedupe
 *   consecutive resize frames and match child-reported Node TTY dimensions;
 *   raw `/ws/events` parseable `status` frames carrying the session id and
 *   `{ type: "task_changed", taskId }` on create AND pause with zero prompt
 *   canary leakage.
 *
 * All children are platform shells or plain `node` helper scripts — never an
 * agent CLI. Only plain shell output is echoed, and markers are counted on
 * trimmed exact output lines (or strings never present in typed commands) so
 * PTY command-line echo cannot inflate counts.
 */

interface CapturedSocketRecord {
  id: number;
  url: string;
  closed: boolean;
  opened: boolean;
  sent: string[];
  received: string[];
  binaryReceived: number;
}

interface SizeReport {
  kind: string;
  pid: number;
  cols: number;
  rows: number;
}

async function fetchSessions(
  request: APIRequestContext
): Promise<SessionRecord[]> {
  const res = await request.get("/api/sessions", { timeout: 20_000 });
  expect(res.status()).toBe(200);
  const body = (await res.json()) as { sessions?: SessionRecord[] };
  return body.sessions ?? [];
}

async function postRead(
  request: APIRequestContext,
  sessionId: string
): Promise<{ status: number; body: { content?: string; error?: string } }> {
  const res = await request.post(
    `/api/sessions/${encodeURIComponent(sessionId)}/read`,
    { data: { maxLines: 80 }, timeout: 20_000 }
  );
  const body = (await res.json().catch(() => ({}))) as {
    content?: string;
    error?: string;
  };
  return { status: res.status(), body };
}

function stripAnsi(text: string): string {
  return text
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?]*[\x20-\x2f]*[@-~]/g, "")
    .replace(/\x1b[@-_]/g, "");
}

function countOccurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function exactLineCount(text: string, expectedLine: string): number {
  return stripAnsi(text)
    .split(/\r?\n/)
    .filter((line) => line.trim() === expectedLine).length;
}

async function outputTextOnSocket(
  wsCapture: WsCapture,
  wsId: number
): Promise<string> {
  const frames = await wsCapture.incomingFrames(wsId);
  return frames
    .filter((f) => f.type === "output")
    .map((f) => String(f.data ?? ""))
    .join("");
}

async function capturedSockets(
  wsCapture: WsCapture
): Promise<CapturedSocketRecord[]> {
  return (await wsCapture.rawRecords()) as unknown as CapturedSocketRecord[];
}

async function sentResizeSizes(
  wsCapture: WsCapture,
  wsId: number
): Promise<Array<{ cols: number; rows: number }>> {
  const recs = await capturedSockets(wsCapture);
  const rec = recs.find((r) => r.id === wsId);
  if (!rec) return [];
  const out: Array<{ cols: number; rows: number }> = [];
  for (const raw of rec.sent) {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed.type === "resize") {
      out.push({ cols: Number(parsed.cols), rows: Number(parsed.rows) });
    }
  }
  return out;
}

async function sentAttachCount(
  wsCapture: WsCapture,
  wsId: number
): Promise<number> {
  const recs = await capturedSockets(wsCapture);
  const rec = recs.find((r) => r.id === wsId);
  if (!rec) return 0;
  return rec.sent.filter((raw) => {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return parsed.type === "attach";
  }).length;
}

/**
 * Rendered `.xterm-rows` DOM text of the active visible xterm, IF the DOM
 * renderer produced non-empty rows. Stoa defaults to WebGL/Canvas with
 * `screenReaderMode: false`, so neither `.xterm-rows` nor an accessibility tree
 * is guaranteed to exist — callers never depend on this for ground truth and
 * never treat empty/missing DOM rows as a pass.
 */
async function readActiveXtermRowsIfPresent(
  page: Page
): Promise<string | null> {
  return page.evaluate(() => {
    const xterms = Array.from(
      document.querySelectorAll<HTMLElement>(".xterm")
    ).filter((el) => el.getClientRects().length > 0);
    const root = xterms[xterms.length - 1];
    if (!root) return null;
    const rowsEl = root.querySelector(".xterm-rows");
    if (!rowsEl) return null;
    const text = (rowsEl as HTMLElement).innerText || rowsEl.textContent || "";
    return text.trim().length > 0 ? text : null;
  });
}

async function readServerScreen(
  request: APIRequestContext,
  sessionId: string
): Promise<string> {
  const r = await postRead(request, sessionId);
  expect(r.status).toBe(200);
  return r.body.content ?? "";
}

async function typeLine(
  page: Page,
  command: string,
  options: { delay?: number; scopeTextarea?: string } = {}
): Promise<void> {
  const textarea = page.locator(
    options.scopeTextarea ?? ".xterm-helper-textarea:visible"
  );
  await textarea.last().focus();
  await page.keyboard.type(command, { delay: options.delay ?? 2 });
  await page.keyboard.press("Enter");
}

async function launchShellViaUi(
  page: Page,
  wsCapture: WsCapture,
  session: SessionRecord
): Promise<{ wsId: number; key: string }> {
  const key = session.tmux_name;
  if (!key) throw new Error("Shell session row is missing tmux_name");
  await openApp(page);
  await openSessionInUi(page, session);
  const wsId = await wsCapture.waitForSingleStableSocket(key);
  return { wsId, key };
}

async function waitForShellPrompt(
  page: Page,
  wsCapture: WsCapture,
  wsId: number,
  tag: string
): Promise<void> {
  const token = `BOOT_READY_${tag}`;
  await typeLine(page, `echo ${token}`);
  await expect
    .poll(
      async () =>
        exactLineCount(await outputTextOnSocket(wsCapture, wsId), token),
      { timeout: 30_000, intervals: [200, 500, 1000] }
    )
    .toBe(1);
}

function parseSizeReports(
  frames: Array<Record<string, unknown>>
): SizeReport[] {
  const joined = stripAnsi(
    frames
      .filter((f) => f.type === "output")
      .map((f) => String(f.data ?? ""))
      .join("")
  ).replace(/[\r\n]/g, "");
  const out: SizeReport[] = [];
  for (const match of joined.matchAll(/SIZE_REPORT (\{[^{}]*\})/g)) {
    try {
      const parsed = JSON.parse(match[1]) as Partial<SizeReport>;
      if (
        typeof parsed.pid === "number" &&
        typeof parsed.cols === "number" &&
        typeof parsed.rows === "number"
      ) {
        out.push({
          kind: String(parsed.kind ?? ""),
          pid: parsed.pid,
          cols: parsed.cols,
          rows: parsed.rows,
        });
      }
    } catch {
      // Ignore an incomplete frame fragment; poll retries.
    }
  }
  return out;
}

test.describe("session lifecycle UI, relaunch, resize, and events (desktop)", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Session lifecycle UI checks run on desktop-chromium"
  );

  test("New session dialog creates one shell session, attaches reset+output, and prints 50 markers once", async ({
    page,
    request,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("ui-dialog-workspace");
    await sandbox.createProject("ui-dialog", dir);
    const sessionName = sandbox.uniqueName("ui-shell");

    await openApp(page);
    await ensureDesktopSidebarExpanded(page);
    const before = (await fetchSessions(request)).length;

    const newSessionBtn = page
      .getByRole("button", { name: "New session", exact: true })
      .filter({ visible: true })
      .first();
    await expect(newSessionBtn).toBeVisible();
    await newSessionBtn.click();

    const dialog = page.getByRole("dialog", { name: "New Session" });
    await expect(dialog).toBeVisible({ timeout: 20_000 });

    const agentTrigger = dialog.getByRole("combobox").first();
    await agentTrigger.click();
    await page.getByRole("option", { name: /^Terminal/ }).click();
    await expect(agentTrigger).toContainText("Terminal");

    await dialog.getByPlaceholder("Auto-generated if empty").fill(sessionName);
    await dialog.getByPlaceholder("~/projects/my-app").fill(dir);
    await dialog.getByRole("button", { name: "Create", exact: true }).click();

    await expect(dialog).not.toBeVisible({ timeout: 30_000 });

    // Session row count ground truth via Playwright request fixture.
    await expect
      .poll(
        async () => {
          const list = await fetchSessions(request);
          return (
            list.length === before + 1 &&
            list.filter((s) => s.name === sessionName).length === 1
          );
        },
        { timeout: 30_000, intervals: [200, 500, 1000] }
      )
      .toBe(true);
    const sessions = await fetchSessions(request);
    expect(sessions).toHaveLength(before + 1);
    const created = sessions.find((s) => s.name === sessionName);
    if (!created) throw new Error("Created shell session row not found");
    sandbox.noteSessionCreated(created);
    expect(created.agent_type).toBe("shell");
    const key = created.tmux_name;
    if (!key) throw new Error("Created shell session missing tmux_name");

    // Sidebar session list shows the created row exactly once.
    const rows = page
      .locator("[data-session-row]:not([inert] [data-session-row])")
      .filter({ hasText: sessionName });
    if (
      !(await rows
        .first()
        .isVisible()
        .catch(() => false))
    ) {
      const showMore = page
        .getByRole("button", { name: /^Show \d+ more$/ })
        .filter({ visible: true });
      if (
        await showMore
          .first()
          .isVisible()
          .catch(() => false)
      ) {
        await showMore.first().click();
      }
    }
    await expect(rows).toHaveCount(1, { timeout: 20_000 });
    await expect(rows.first()).toBeVisible();

    // handleSessionCreated auto-opens the new session in the active pane.
    const wsId = await wsCapture.waitForSingleStableSocket(key);
    await expect
      .poll(async () => (await wsCapture.incomingFrames(wsId)).length, {
        timeout: 30_000,
      })
      .toBeGreaterThan(1);

    // First attach sequence is reset, then output snapshot, then live output,
    // with only JSON text frames and zero exit/error frames on this socket.
    const initialFrames = await wsCapture.incomingFrames(wsId);
    expect(initialFrames.every((f) => f.type !== "__unparsed")).toBe(true);
    expect(initialFrames[0]).toEqual({ type: "reset" });
    expect(initialFrames[1]?.type).toBe("output");
    for (const frame of initialFrames) {
      expect(["reset", "output"]).toContain(frame.type);
    }
    expect(initialFrames.some((f) => f.type === "output")).toBe(true);
    const sentRaw = (await capturedSockets(wsCapture)).find(
      (r) => r.id === wsId
    )?.sent;
    if (!sentRaw || sentRaw.length === 0) {
      throw new Error("Expected sent frames on session socket");
    }
    const attachKeys = sentRaw
      .map((raw) => JSON.parse(raw) as Record<string, unknown>)
      .filter((parsed) => parsed.type === "attach")
      .map((parsed) => parsed.key);
    // The persistent socket may first have attached the empty placeholder tab;
    // its latest attach must be the newly created session, never a replacement.
    expect(attachKeys[attachKeys.length - 1]).toBe(key);
    expect(await sentAttachCount(wsCapture, wsId)).toBeGreaterThanOrEqual(1);
    expect(await wsCapture.binaryFramesReceived("/ws/terminal")).toBe(0);

    // Give the terminal enough rows to display all 50 marker lines at once in
    // the visible rendered screen (client and server headless VT), then run a
    // plain Node printer script (its command line never contains any
    // CANARY_LINE_0xx token).
    await page.setViewportSize({ width: 1440, height: 1700 });
    await page.waitForTimeout(600);
    expect(await wsCapture.waitForSingleStableSocket(key)).toBe(wsId);

    const scriptPath = sandbox.writeFile(
      "print-markers.mjs",
      'for (let i = 1; i <= 50; i++) console.log("CANARY_LINE_" + String(i).padStart(3, "0"));\n'
    );
    const command = `node "${scriptPath}"`;
    const expected = Array.from(
      { length: 50 },
      (_, i) => `CANARY_LINE_${String(i + 1).padStart(3, "0")}`
    );

    await typeLine(page, command, { delay: 2 });

    // Wait for every marker on BOTH the browser's received output stream and
    // the server's rendered headless xterm screen (`POST /read`).
    await expect
      .poll(
        async () => {
          const wsText = stripAnsi(await outputTextOnSocket(wsCapture, wsId));
          if (!expected.every((m) => countOccurrences(wsText, m) >= 1)) {
            return false;
          }
          const screen = await readServerScreen(request, created.id);
          return expected.every((m) => countOccurrences(screen, m) >= 1);
        },
        { timeout: 30_000, intervals: [200, 400, 800] }
      )
      .toBe(true);

    const inputSent = await wsCapture.inputTextOnSocket(wsId);
    expect(inputSent).toContain(scriptPath);

    // Both the server-rendered xterm screen (`/read`) and the browser's raw
    // output stream contain each marker exactly once and exactly 50 tokens.
    const screenText = stripAnsi(await readServerScreen(request, created.id));
    const wsText = stripAnsi(await outputTextOnSocket(wsCapture, wsId));
    for (const marker of expected) {
      expect(countOccurrences(screenText, marker)).toBe(1);
      expect(countOccurrences(wsText, marker)).toBe(1);
    }
    expect(screenText.match(/CANARY_LINE_\d{3}/g)).toHaveLength(50);
    expect(wsText.match(/CANARY_LINE_\d{3}/g)).toHaveLength(50);

    // Opportunistic DOM-row cross-check only when a DOM renderer produced real
    // rows; never substitutes for or weakens the stream + screen checks above.
    const domRows = await readActiveXtermRowsIfPresent(page);
    if (domRows !== null) {
      for (const marker of expected) {
        expect(countOccurrences(stripAnsi(domRows), marker)).toBe(1);
      }
    }

    await page.waitForTimeout(500);
    const screenAfterSettle = stripAnsi(
      await readServerScreen(request, created.id)
    );
    for (const marker of expected) {
      expect(countOccurrences(screenAfterSettle, marker)).toBe(1);
    }
    expect((await fetchSessions(request)).length).toBe(before + 1);
  });

  test("second context viewer joins without reset; after viewer close page 1 survives, /read sees echo and count stays before+1", async ({
    page,
    browser,
    request,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("viewer-lifecycle-workspace");
    const project = await sandbox.createProject("viewer-life", dir);
    const before = (await fetchSessions(request)).length;
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    expect((await fetchSessions(request)).length).toBe(before + 1);

    const { wsId, key } = await launchShellViaUi(page, wsCapture, session);
    const preMarker = `PREVIEW_BASE_${sandbox.tag}`;
    await typeLine(page, `echo ${preMarker}`);
    await expect
      .poll(
        async () =>
          exactLineCount(await outputTextOnSocket(wsCapture, wsId), preMarker),
        { timeout: 30_000, intervals: [200, 500, 1000] }
      )
      .toBe(1);

    const resetsBefore = (await wsCapture.incomingFrames(wsId)).filter(
      (f) => f.type === "reset"
    ).length;

    const ctx2 = await browser.newContext();
    try {
      const page2 = await ctx2.newPage();
      // Same-origin lightweight document: gives viewer 2 a real Origin header
      // without booting a second React workspace that would attach extra PTYs.
      await page2.goto(`${baseURL}/api/whoami`);
      const wsUrl = `${baseURL!.replace(/^http/, "ws")}/ws/terminal`;
      await page2.evaluate(
        async ({ url, attachKey }) => {
          const state = { frames: [] as string[], binary: 0 };
          (window as unknown as Record<string, unknown>).__viewer2State = state;
          const ws = new WebSocket(url);
          (window as unknown as Record<string, unknown>).__viewer2Socket = ws;
          ws.addEventListener("message", (ev) => {
            if (typeof ev.data === "string") state.frames.push(ev.data);
            else state.binary += 1;
          });
          await new Promise<void>((resolve, reject) => {
            ws.addEventListener("open", () => resolve(), { once: true });
            ws.addEventListener(
              "error",
              () => reject(new Error("viewer 2 socket failed")),
              { once: true }
            );
          });
          ws.send(
            JSON.stringify({
              type: "attach",
              key: attachKey,
              observer: true,
              cols: 90,
              rows: 28,
            })
          );
        },
        { url: wsUrl, attachKey: key }
      );

      const viewer2Output = async (): Promise<string> => {
        const raw = await page2.evaluate(() => {
          const s = (window as unknown as Record<string, { frames?: string[] }>)
            .__viewer2State;
          return s?.frames ?? [];
        });
        const out: string[] = [];
        for (const item of raw) {
          const msg = JSON.parse(item) as Record<string, unknown>;
          if (msg.type === "output") out.push(String(msg.data ?? ""));
        }
        return out.join("");
      };

      // Viewer 2 attached and received its own snapshot + live subscription.
      await expect
        .poll(
          async () => {
            const raw = await page2.evaluate(
              () =>
                (
                  window as unknown as Record<
                    string,
                    { frames?: string[] } | undefined
                  >
                ).__viewer2State?.frames?.length ?? 0
            );
            return raw;
          },
          { timeout: 30_000 }
        )
        .toBeGreaterThan(1);
      await expect
        .poll(async () => stripAnsi(await viewer2Output()).includes(preMarker))
        .toBe(true);

      // Viewer 1 was never reset and its scrollback survived viewer 2's attach
      // (still in viewer 1's output history AND still on the rendered screen).
      const resetsAfter = (await wsCapture.incomingFrames(wsId)).filter(
        (f) => f.type === "reset"
      ).length;
      expect(resetsAfter).toBe(resetsBefore);
      expect(await wsCapture.isSocketClosed(wsId)).toBe(false);
      expect(
        (await wsCapture.openSocketsForKey(key)).map((s) => s.wsId)
      ).toEqual([wsId]);
      expect(stripAnsi(await outputTextOnSocket(wsCapture, wsId))).toContain(
        preMarker
      );
      await expect
        .poll(async () =>
          stripAnsi(await readServerScreen(request, session.id)).includes(
            preMarker
          )
        )
        .toBe(true);

      // FROM_SECOND_PAGE via page 1 input appears once in EACH viewer's stream.
      await typeLine(page, "echo FROM_SECOND_PAGE");
      await expect
        .poll(
          async () => {
            const v1 = exactLineCount(
              await outputTextOnSocket(wsCapture, wsId),
              "FROM_SECOND_PAGE"
            );
            const v2 = exactLineCount(
              await viewer2Output(),
              "FROM_SECOND_PAGE"
            );
            return { v1, v2 };
          },
          { timeout: 30_000, intervals: [200, 500, 1000] }
        )
        .toEqual({ v1: 1, v2: 1 });
      await page.waitForTimeout(500);
      expect(
        exactLineCount(
          await outputTextOnSocket(wsCapture, wsId),
          "FROM_SECOND_PAGE"
        )
      ).toBe(1);
      expect(exactLineCount(await viewer2Output(), "FROM_SECOND_PAGE")).toBe(1);

      const viewer2Binary = await page2.evaluate(
        () =>
          (window as unknown as Record<string, { binary?: number }>)
            .__viewer2State?.binary ?? 0
      );
      expect(viewer2Binary).toBe(0);
      expect(await wsCapture.binaryFramesReceived("/ws/terminal")).toBe(0);
    } finally {
      await ctx2.close().catch(() => undefined);
    }

    // Viewer 2's context is closed: viewer 1's socket and the session survive.
    expect(await wsCapture.isSocketClosed(wsId)).toBe(false);
    expect((await fetchSessions(request)).length).toBe(before + 1);

    await typeLine(page, "echo STILL_ALIVE_AFTER_VIEWER_CLOSE");
    await expect
      .poll(() => wsCapture.inputTextOnSocket(wsId), { timeout: 10_000 })
      .toContain("echo STILL_ALIVE_AFTER_VIEWER_CLOSE");

    await expect
      .poll(
        async () =>
          exactLineCount(
            await outputTextOnSocket(wsCapture, wsId),
            "STILL_ALIVE_AFTER_VIEWER_CLOSE"
          ),
        { timeout: 30_000, intervals: [200, 500, 1000] }
      )
      .toBe(1);

    // POST /api/sessions/[id]/read ground truth sees the live rendered echo.
    await expect
      .poll(
        async () => {
          const r = await postRead(request, session.id);
          return (
            r.status === 200 &&
            (r.body.content ?? "").includes("STILL_ALIVE_AFTER_VIEWER_CLOSE")
          );
        },
        { timeout: 30_000, intervals: [300, 700, 1500] }
      )
      .toBe(true);
    expect((await fetchSessions(request)).length).toBe(before + 1);
  });

  test("exit 42 exits once, blocks post-exit input, never auto-respawns on viewer reconnect, and UI Relaunch restores shell", async ({
    page,
    request,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("exit-relaunch-workspace");
    const project = await sandbox.createProject("exit-relaunch", dir);
    const before = (await fetchSessions(request)).length;
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    expect((await fetchSessions(request)).length).toBe(before + 1);

    const { wsId, key } = await launchShellViaUi(page, wsCapture, session);
    await waitForShellPrompt(page, wsCapture, wsId, sandbox.tag);

    const preExitToken = `PRE_EXIT_${sandbox.tag}`;
    await typeLine(page, `echo ${preExitToken}`);
    await expect
      .poll(
        async () =>
          exactLineCount(
            await outputTextOnSocket(wsCapture, wsId),
            preExitToken
          ),
        { timeout: 20_000 }
      )
      .toBe(1);

    // Send `exit 42` via real terminal input.
    await typeLine(page, "exit 42");
    await expect
      .poll(
        async () =>
          (await wsCapture.incomingFrames(wsId)).filter(
            (f) => f.type === "exit"
          ).length,
        { timeout: 30_000, intervals: [200, 500, 1000] }
      )
      .toBe(1);

    const exitFrames = async () =>
      (await wsCapture.incomingFrames(wsId)).filter((f) => f.type === "exit");
    expect((await exitFrames())[0].code).toBe(42);

    // Let the final output drain, then baseline everything after the exit frame.
    await page.waitForTimeout(1000);
    const framesAtExit = await wsCapture.incomingFrames(wsId);
    const exitIndex = framesAtExit.findIndex((f) => f.type === "exit");
    const outputAfterExitTail = async (): Promise<string> => {
      const fs = (await wsCapture.incomingFrames(wsId)).slice(exitIndex);
      return fs
        .filter((f) => f.type === "output")
        .map((f) => String(f.data ?? ""))
        .join("");
    };
    const baselineTail = await outputAfterExitTail();

    // Further input keystrokes are sent on the socket yet yield zero shell
    // prompt echo / zero new output bytes from the exited PTY.
    await typeLine(page, "echo AFTER_EXIT_IGNORED");
    await expect
      .poll(() => wsCapture.inputTextOnSocket(wsId), { timeout: 10_000 })
      .toContain("echo AFTER_EXIT_IGNORED");
    await page.waitForTimeout(1500);
    expect(await outputAfterExitTail()).toBe(baselineTail);
    expect(baselineTail).not.toContain("AFTER_EXIT_IGNORED");
    expect(await exitFrames()).toHaveLength(1);

    // Ground truth: PTY is dead (read route refuses) and row count unchanged.
    const deadRead = await postRead(request, session.id);
    expect(deadRead.status).toBe(400);
    expect(deadRead.body.error).toBe("Session is not running");

    const relaunchBtn = page
      .getByRole("button", { name: "Relaunch", exact: true })
      .first();
    await expect(relaunchBtn).toBeVisible({ timeout: 20_000 });
    expect(
      await page
        .getByText(/Retrying in/)
        .filter({ visible: true })
        .count()
    ).toBe(0);
    expect((await fetchSessions(request)).length).toBe(before + 1);

    const uiAttachSentAtExit = await sentAttachCount(wsCapture, wsId);

    // Viewer socket close/reconnect via test-owned raw observer sockets (no
    // `spawn` field): fresh socket gets reset + snapshot of last screen before
    // exit and process stays exited (no auto-spawn of a new shell).
    const wsUrl = `${baseURL!.replace(/^http/, "ws")}/ws/terminal`;
    const openRawObserver = async (windowKey: string): Promise<void> => {
      await page.evaluate(
        async ({ url, attachKey, storeKey }) => {
          const state = { frames: [] as string[] };
          (window as unknown as Record<string, unknown>)[storeKey] = state;
          const ws = new WebSocket(url);
          (window as unknown as Record<string, unknown>)[`${storeKey}Socket`] =
            ws;
          ws.addEventListener("message", (ev) => {
            if (typeof ev.data === "string") state.frames.push(ev.data);
          });
          await new Promise<void>((resolve, reject) => {
            ws.addEventListener("open", () => resolve(), { once: true });
            ws.addEventListener(
              "error",
              () => reject(new Error("raw observer socket failed")),
              { once: true }
            );
          });
          ws.send(
            JSON.stringify({
              type: "attach",
              key: attachKey,
              observer: true,
              cols: 80,
              rows: 24,
            })
          );
        },
        { url: wsUrl, attachKey: key, storeKey: windowKey }
      );
    };

    try {
      await openRawObserver("__exitViewerA");
      await expect
        .poll(
          async () =>
            page.evaluate(
              () =>
                (window as unknown as Record<string, { frames: string[] }>)
                  .__exitViewerA?.frames.length ?? 0
            ),
          { timeout: 15_000 }
        )
        .toBeGreaterThan(1);

      await page.evaluate(() => {
        const ws = (window as unknown as Record<string, WebSocket>)
          .__exitViewerASocket;
        ws?.close();
      });
      await expect
        .poll(
          () =>
            page.evaluate(
              () =>
                (window as unknown as Record<string, WebSocket>)
                  .__exitViewerASocket?.readyState ?? -1
            ),
          { timeout: 10_000 }
        )
        .toBe(3); // WebSocket.CLOSED

      await openRawObserver("__exitViewerB");
      await expect
        .poll(
          async () =>
            page.evaluate(
              () =>
                (window as unknown as Record<string, { frames: string[] }>)
                  .__exitViewerB?.frames.length ?? 0
            ),
          { timeout: 15_000 }
        )
        .toBeGreaterThan(1);

      const bRaw = await page.evaluate(
        () =>
          (window as unknown as Record<string, { frames: string[] }>)
            .__exitViewerB?.frames ?? []
      );
      const bParsed = bRaw.map((r) => JSON.parse(r) as Record<string, unknown>);
      expect(bParsed[0]?.type).toBe("reset");
      expect(bParsed.some((m) => m.type === "exit")).toBe(false);
      expect(bParsed.some((m) => m.type === "error")).toBe(false);
      const bOutput = bParsed
        .filter((m) => m.type === "output")
        .map((m) => String(m.data ?? ""))
        .join("");
      expect(stripAnsi(bOutput)).toContain(preExitToken);

      // Process is still exited after viewer reconnect, UI still offers manual
      // Relaunch and never auto-attached, and count is still before + 1.
      const stillDead = await postRead(request, session.id);
      expect(stillDead.status).toBe(400);
      expect(stillDead.body.error).toBe("Session is not running");
      await expect(relaunchBtn).toBeVisible();
      expect(await sentAttachCount(wsCapture, wsId)).toBe(uiAttachSentAtExit);
      expect(await exitFrames()).toHaveLength(1);
      expect((await fetchSessions(request)).length).toBe(before + 1);
    } finally {
      await page
        .evaluate(() => {
          const store = window as unknown as Record<string, WebSocket>;
          store.__exitViewerASocket?.close();
          store.__exitViewerBSocket?.close();
        })
        .catch(() => undefined);
    }

    // Explicit UI relaunch: same working_directory, fresh reset+output, and
    // shell answers `echo RELAUNCHED_OK` exactly once.
    const originalCwd = (await fetchSessions(request)).find(
      (s) => s.id === session.id
    )?.working_directory;
    expect(originalCwd).toBeTruthy();

    const framesBeforeRelaunch = (await wsCapture.incomingFrames(wsId)).length;
    await relaunchBtn.click();

    await expect(relaunchBtn).not.toBeVisible({ timeout: 20_000 });
    await expect
      .poll(
        async () => {
          const fresh = (await wsCapture.incomingFrames(wsId)).slice(
            framesBeforeRelaunch
          );
          const resetIdx = fresh.findIndex((f) => f.type === "reset");
          if (resetIdx < 0) return false;
          return fresh
            .slice(resetIdx + 1)
            .some(
              (f) => f.type === "output" && String(f.data ?? "").length > 0
            );
        },
        { timeout: 30_000, intervals: [200, 500, 1000] }
      )
      .toBe(true);

    // Wait until the respawned PTY exists and its new prompt has had time to
    // initialize before typing into it.
    await expect
      .poll(async () => (await postRead(request, session.id)).status, {
        timeout: 30_000,
        intervals: [300, 700, 1500],
      })
      .toBe(200);
    await page.waitForTimeout(1200);
    await expect(relaunchBtn).not.toBeVisible();

    await typeLine(page, "echo RELAUNCHED_OK", { delay: 3 });
    const relaunchOutputSince = async () => {
      const fresh = (await wsCapture.incomingFrames(wsId)).slice(
        framesBeforeRelaunch
      );
      const resetIdx = fresh.findIndex((f) => f.type === "reset");
      return fresh
        .slice(resetIdx < 0 ? 0 : resetIdx + 1)
        .filter((f) => f.type === "output")
        .map((f) => String(f.data ?? ""))
        .join("");
    };

    await expect
      .poll(
        async () =>
          exactLineCount(await relaunchOutputSince(), "RELAUNCHED_OK"),
        { timeout: 30_000, intervals: [300, 700, 1500] }
      )
      .toBe(1);
    await page.waitForTimeout(500);
    expect(exactLineCount(await relaunchOutputSince(), "RELAUNCHED_OK")).toBe(
      1
    );
    await expect
      .poll(
        async () =>
          exactLineCount(
            await readServerScreen(request, session.id),
            "RELAUNCHED_OK"
          ),
        { timeout: 20_000 }
      )
      .toBe(1);

    const afterSessions = await fetchSessions(request);
    expect(afterSessions).toHaveLength(before + 1);
    expect(
      afterSessions.find((s) => s.id === session.id)?.working_directory
    ).toBe(originalCwd);
    expect(await exitFrames()).toHaveLength(1);
  });

  test("window resize to 1280x800 and divider drag dedupe resize frames and match child Node helper dimensions", async ({
    page,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("resize-workspace");
    const project = await sandbox.createProject("resize", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    const { wsId, key } = await launchShellViaUi(page, wsCapture, session);
    await waitForShellPrompt(page, wsCapture, wsId, sandbox.tag);

    // Plain Node PTY helper: raw-mode stdin so a single "." byte queries current
    // dimensions on demand, and "resize" events also report. Reports actual
    // getWindowSize() dimensions straight from the child TTY handle.
    const helperPath = sandbox.writeFile(
      "size-report.mjs",
      [
        'import process from "node:process";',
        "if (process.stdin.isTTY) process.stdin.setRawMode(true);",
        "process.stdin.resume();",
        "function report(kind) {",
        "  const [cols, rows] = process.stdout.getWindowSize();",
        '  process.stdout.write("\\r\\nSIZE_REPORT " + JSON.stringify({ kind, pid: process.pid, cols, rows }) + "\\r\\n");',
        "}",
        'process.stdout.on("resize", () => report("resize"));',
        'process.stdin.on("data", (buf) => {',
        "  if (buf.includes(0)) {",
        "    if (process.stdin.isTTY) process.stdin.setRawMode(false);",
        "    process.exit(0);",
        "  }",
        '  report("query");',
        "});",
        'process.stdout.write("\\r\\nSIZE_HELPER_READY\\r\\n");',
        "",
      ].join("\n")
    );

    await typeLine(page, `node "${helperPath}"`);
    await expect
      .poll(
        async () =>
          stripAnsi(await outputTextOnSocket(wsCapture, wsId)).includes(
            "SIZE_HELPER_READY"
          ),
        { timeout: 30_000, intervals: [200, 500, 1000] }
      )
      .toBe(true);

    const readReports = async (): Promise<SizeReport[]> =>
      parseSizeReports(await wsCapture.incomingFrames(wsId));

    // Initial child-reported dimensions via a query byte.
    const initialQueryBaseline = (await readReports()).length;
    await page.locator(".xterm-helper-textarea:visible").last().focus();
    await page.keyboard.press(".");
    await expect
      .poll(async () => (await readReports()).length, { timeout: 15_000 })
      .toBeGreaterThan(initialQueryBaseline);
    const reportsInitial = await readReports();
    const initialReport = reportsInitial[reportsInitial.length - 1];
    expect(initialReport.cols).toBeGreaterThan(0);
    expect(initialReport.rows).toBeGreaterThan(0);

    // Resize browser window to 1280x800, then split and drag a real divider.
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(700);

    const paneBars = page.locator("[data-pane-bar]:visible");
    await expect(paneBars).toHaveCount(1);
    await paneBars.first().getByRole("button", { name: "Split right" }).click();
    await expect(paneBars).toHaveCount(2);

    const separators = page.locator(
      'main [role="separator"]:visible:not([aria-label="Resize sessions sidebar"])'
    );
    const sepCount = await separators.count();
    expect(sepCount).toBeGreaterThan(0);
    let targetSep: Locator | null = null;
    for (let i = 0; i < sepCount; i++) {
      const cand = separators.nth(i);
      const box = await cand.boundingBox();
      if (box && box.height > box.width * 4 && box.height > 100) {
        targetSep = cand;
        break;
      }
    }
    expect(targetSep).not.toBeNull();
    if (!targetSep) throw new Error("No vertical split divider found");
    const sepBox = await targetSep.boundingBox();
    if (!sepBox) throw new Error("Split divider has no bounding box");
    const startX = sepBox.x + sepBox.width / 2;
    const startY = sepBox.y + sepBox.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 80, startY, { steps: 10 });
    await page.mouse.up();
    await page.waitForTimeout(900);

    // Our session settles back to the SAME single terminal socket after split.
    expect(await wsCapture.waitForSingleStableSocket(key)).toBe(wsId);

    // Consecutive identical resize frames on our session's socket: run <= 1.
    const resizes = await sentResizeSizes(wsCapture, wsId);
    expect(resizes.length).toBeGreaterThan(0);
    expect(
      new Set(resizes.map((r) => `${r.cols}x${r.rows}`)).size
    ).toBeGreaterThanOrEqual(2);
    let maxRun = 1;
    let currentRun = 1;
    for (let i = 1; i < resizes.length; i++) {
      if (
        resizes[i].cols === resizes[i - 1].cols &&
        resizes[i].rows === resizes[i - 1].rows
      ) {
        currentRun += 1;
        maxRun = Math.max(maxRun, currentRun);
      } else {
        currentRun = 1;
      }
    }
    expect(maxRun).toBeLessThanOrEqual(1);

    const lastSentResize = resizes[resizes.length - 1];
    expect(lastSentResize.cols).toBeGreaterThan(0);
    expect(lastSentResize.rows).toBeGreaterThan(0);

    // Focus pane 1's terminal (Split right moved focus to pane 2) and query the
    // helper: child-reported cols/rows match the positive resized dimensions.
    const pane1Root = paneBars
      .filter({ hasText: session.name })
      .first()
      .locator("xpath=..");
    await pane1Root.locator(".xterm-helper-textarea").first().focus();

    const queryBaseline = (await readReports()).length;
    await page.keyboard.press(".");
    await expect
      .poll(async () => (await readReports()).length, { timeout: 15_000 })
      .toBeGreaterThan(queryBaseline);

    await expect
      .poll(
        async () => {
          const after = (await readReports()).slice(queryBaseline);
          const latest = after[after.length - 1];
          return (
            latest?.pid === initialReport.pid &&
            latest.cols === lastSentResize.cols &&
            latest.rows === lastSentResize.rows
          );
        },
        { timeout: 15_000, intervals: [200, 400, 800] }
      )
      .toBe(true);

    const finalReports = (await readReports()).slice(queryBaseline);
    const finalReport = finalReports[finalReports.length - 1];
    expect(finalReport.cols).toBeGreaterThan(0);
    expect(finalReport.rows).toBeGreaterThan(0);
    expect(finalReport.cols).not.toBe(initialReport.cols);
  });

  test("raw /ws/events pushes parseable status with session id and create+pause task_changed without prompt canary", async ({
    page,
    request,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("events-raw-workspace");
    const project = await sandbox.createProject("events-raw", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    const sessionsBeforeTask = await fetchSessions(request);

    await launchShellViaUi(page, wsCapture, session);

    const eventsUrl = `${baseURL!.replace(/^http/, "ws")}/ws/events`;
    await page.evaluate(async (url) => {
      const ws = new WebSocket(url);
      (window as unknown as Record<string, unknown>).__rawEventsSocket = ws;
      await new Promise<void>((resolve, reject) => {
        ws.addEventListener("open", () => resolve(), { once: true });
        ws.addEventListener(
          "error",
          () => reject(new Error("raw /ws/events socket failed")),
          { once: true }
        );
      });
    }, eventsUrl);

    const readEventsRecord = async (): Promise<
      CapturedSocketRecord | undefined
    > => {
      const recs = await capturedSockets(wsCapture);
      return recs.filter((r) => r.url.includes("/ws/events")).slice(-1)[0];
    };

    try {
      // Parseable JSON frames of type "status" carrying this session's id.
      await expect
        .poll(
          async () => {
            const rec = await readEventsRecord();
            if (!rec) return false;
            for (const raw of rec.received) {
              try {
                const msg = JSON.parse(raw) as Record<string, unknown>;
                if (
                  msg.type === "status" &&
                  Array.isArray(msg.deltas) &&
                  msg.deltas.some(
                    (d) =>
                      d !== null &&
                      typeof d === "object" &&
                      (d as Record<string, unknown>).id === session.id
                  )
                ) {
                  return true;
                }
              } catch {
                return false;
              }
            }
            return false;
          },
          { timeout: 25_000, intervals: [500, 1000, 2000] }
        )
        .toBe(true);

      const statusRec = await readEventsRecord();
      if (!statusRec) throw new Error("Events socket record missing");
      expect(statusRec.binaryReceived).toBe(0);
      const statusParsed = statusRec.received.map((raw) => {
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        expect(typeof parsed.type).toBe("string");
        return parsed;
      });
      expect(
        statusParsed.some(
          (m) =>
            m.type === "status" &&
            Array.isArray(m.deltas) &&
            (m.deltas as Array<{ id?: string }>).some(
              (d) => d?.id === session.id
            )
        )
      ).toBe(true);

      // Create a future-scheduled queue_prompt task with a prompt canary via
      // Playwright request, then pause it via request. Neither runs the prompt.
      const promptCanary = `PROMPT_CANARY_${sandbox.tag}_NEVER_ON_WIRE`;
      const anchorAt = new Date(Date.now() + 15 * 60_000).toISOString();
      const createRes = await request.post("/api/tasks", {
        data: {
          name: sandbox.uniqueName("events-task"),
          action: {
            kind: "queue_prompt",
            sessionId: session.id,
            prompt: promptCanary,
          },
          schedule: {
            kind: "interval",
            everyMinutes: 5,
            anchorAt,
          },
        },
        timeout: 20_000,
      });
      expect(createRes.status()).toBe(201);
      const createBody = (await createRes.json()) as {
        task?: { id?: string };
      };
      const taskId = String(createBody.task?.id ?? "");
      expect(taskId).toBeTruthy();

      try {
        const taskChangedRaw = async (): Promise<
          Array<{ raw: string; msg: Record<string, unknown> }>
        > => {
          const rec = await readEventsRecord();
          return (rec?.received ?? [])
            .map((raw) => ({
              raw,
              msg: JSON.parse(raw) as Record<string, unknown>,
            }))
            .filter(
              (entry) =>
                entry.msg.type === "task_changed" && entry.msg.taskId === taskId
            );
        };

        // Create emits { type: "task_changed", taskId }.
        await expect
          .poll(async () => (await taskChangedRaw()).length, {
            timeout: 15_000,
          })
          .toBeGreaterThanOrEqual(1);
        const afterCreate = (await taskChangedRaw()).length;

        // Pause emits a NEW { type: "task_changed", taskId } frame.
        const pauseRes = await request.post(
          `/api/tasks/${encodeURIComponent(taskId)}/pause`,
          { data: {}, timeout: 20_000 }
        );
        expect(pauseRes.status()).toBe(200);
        const pauseBody = (await pauseRes.json()) as {
          task?: { enabled?: boolean };
        };
        expect(pauseBody.task?.enabled).toBe(false);

        await expect
          .poll(async () => (await taskChangedRaw()).length, {
            timeout: 15_000,
          })
          .toBeGreaterThan(afterCreate);

        const changedFrames = await taskChangedRaw();
        expect(changedFrames.length).toBeGreaterThanOrEqual(2);
        for (const { raw, msg } of changedFrames) {
          expect(msg.type).toBe("task_changed");
          expect(msg.taskId).toBe(taskId);
          expect(raw).not.toContain(promptCanary);
          expect(JSON.stringify(msg)).not.toContain(promptCanary);
          expect(msg).not.toHaveProperty("prompt");
        }

        // No frame on /ws/events ever leaked the prompt text, and task create/
        // pause never spawned a session.
        const rec = await readEventsRecord();
        if (!rec) throw new Error("Events socket record missing");
        for (const raw of rec.received) {
          expect(raw).not.toContain(promptCanary);
        }
        expect((await fetchSessions(request)).length).toBe(
          sessionsBeforeTask.length
        );
      } finally {
        await request
          .delete(`/api/tasks/${encodeURIComponent(taskId)}`, {
            timeout: 15_000,
          })
          .catch(() => undefined);
      }
    } finally {
      await page
        .evaluate(() => {
          const ws = (window as unknown as Record<string, WebSocket>)
            .__rawEventsSocket;
          ws?.close();
        })
        .catch(() => undefined);
    }
  });
});
