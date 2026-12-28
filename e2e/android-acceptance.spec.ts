import type { Page } from "@playwright/test";
import { test, expect, assertIsolatedConfig } from "./fixtures/test";
import {
  EXCLUDED_DESTINATIONS,
  PANE_STATE_KEY,
  PRIMARY_DESTINATIONS,
} from "./support/constants";
import { TerminalProbe } from "./support/terminal-probe";
import {
  openApp,
  openDrawerLocator,
  openSessionInUi,
  primaryNavLabels,
} from "./support/ui";
import type { WsCapture } from "./support/websocket-capture";

/**
 * ANDROID ACCEPTANCE — ANDROID-SIZED CHROMIUM EMULATION ONLY.
 *
 * Scope: docs/acceptance.md lines 124-127 (line 124 drawer/modal/focus, line 125
 * single xterm/textarea/socket + pre-seeded 4-pane phone + touch scroll, line 126
 * exact clipboard/DataTransfer/Toolbar/manual-modal paste bytes, line 127
 * selection Ctrl+C vs interrupt and toolbar ^C). Full-app rotation/composition
 * coverage lives in android-ime.spec.ts and is intentionally not duplicated here.
 *
 * Emulation boundary: runs ONLY on Playwright's `android-chromium-emulation`
 * project (412x915, isMobile, hasTouch, Android Chrome UA). These tests exercise
 * real Chromium TouchEvents (via `.tap()` and CDP Input.dispatchTouchEvent), real
 * ClipboardEvent + DataTransfer, real xterm 6, and real PTY/WebSocket transport.
 * They NEVER run Gboard, Samsung Keyboard, or a physical Android device and never
 * claim physical IME or physical-device sign-off. Synthetic `paste`/`copy`
 * ClipboardEvents dispatched in-page are DOM events (their untrusted default
 * insertion does not run in Chromium); expected strings are asserted on WS bytes.
 */

const LARGE_LINE_COUNT = 12_300;
const MODE_CANARY = "mode2004canary";

type PasteTarget = "helper" | "screen";

interface SocketInputDelta {
  closed: boolean;
  slice: string[];
  joined: string;
}

/**
 * Read `input` payloads from ONE specific WebSocket instance (`wsId`) only.
 * Never concatenates across sockets, and never mixes a closed socket's frames
 * into a live socket's stream. `sentInputs` order is the exact `ws.send` order
 * recorded by WEBSOCKET_CAPTURE_INIT_SCRIPT before any transport chunking.
 */
async function readSocketInputsSince(
  page: Page,
  wsId: number,
  fromIndex: number
): Promise<SocketInputDelta> {
  return page.evaluate(
    ([id, start]) => {
      const recs =
        (
          window as unknown as {
            __stoaE2eWsRecords?: Array<{
              id: number;
              closed: boolean;
              sent: string[];
            }>;
          }
        ).__stoaE2eWsRecords ?? [];
      const rec = recs.find((r) => r.id === id);
      if (!rec) {
        return { closed: true, slice: [], joined: "" };
      }
      const inputs: string[] = [];
      for (const raw of rec.sent) {
        const msg = JSON.parse(raw) as { type?: unknown; data?: unknown };
        if (msg.type === "input" && typeof msg.data === "string") {
          inputs.push(msg.data);
        }
      }
      const slice = inputs.slice(start);
      return { closed: rec.closed, slice, joined: slice.join("") };
    },
    [wsId, fromIndex] as const
  );
}

async function socketInputCount(page: Page, wsId: number): Promise<number> {
  return page.evaluate((id) => {
    const recs =
      (
        window as unknown as {
          __stoaE2eWsRecords?: Array<{ id: number; sent: string[] }>;
        }
      ).__stoaE2eWsRecords ?? [];
    const rec = recs.find((r) => r.id === id);
    if (!rec) return 0;
    let count = 0;
    for (const raw of rec.sent) {
      const msg = JSON.parse(raw) as { type?: unknown; data?: unknown };
      if (msg.type === "input" && typeof msg.data === "string") count += 1;
    }
    return count;
  }, wsId);
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Exact xterm Clipboard.prepareTextForTerminal newline normalization. */
function normalizePasteBody(text: string): string {
  return text.replace(/\r?\n/g, "\r");
}

function expectedPasteWire(text: string, bracketed: boolean): string {
  const body = normalizePasteBody(text);
  return bracketed ? `\x1b[200~${body}\x1b[201~` : body;
}

/**
 * Assert one paste/insertion produced exact per-socket WS `input` bytes on
 * `wsId` (strict === and UTF-8 Buffer.byteLength equality), in ONE `input` frame
 * with no delayed duplicate after a settle window and no appended CR/LF.
 */
async function expectExactSocketInputDelta(
  page: Page,
  wsCapture: WsCapture,
  wsId: number,
  baselineCount: number,
  expected: string,
  options: { bracketed: boolean; timeoutMs?: number; settleMs?: number }
): Promise<void> {
  await expect
    .poll(
      async () => {
        const delta = await readSocketInputsSince(page, wsId, baselineCount);
        return {
          equal: delta.joined === expected,
          frameCount: delta.slice.length,
        };
      },
      {
        timeout: options.timeoutMs ?? 30_000,
        intervals: [50, 100, 200, 400],
      }
    )
    .toEqual({ equal: true, frameCount: 1 });

  // Catch delayed duplicate sends (timers / paired insertions / paste bridges).
  await page.waitForTimeout(options.settleMs ?? 450);

  const finalDelta = await readSocketInputsSince(page, wsId, baselineCount);
  expect(finalDelta.closed).toBe(false);
  expect(await wsCapture.isSocketClosed(wsId)).toBe(false);
  // Playwright `toBe` uses strict equality (Object.is / === on strings).
  expect(finalDelta.joined).toBe(expected);
  expect(finalDelta.slice).toHaveLength(1);
  expect(Buffer.byteLength(finalDelta.joined, "utf8")).toBe(
    Buffer.byteLength(expected, "utf8")
  );
  expect(finalDelta.joined.includes("\n")).toBe(false);
  if (options.bracketed) {
    expect(countOccurrences(finalDelta.joined, "\x1b[200~")).toBe(1);
    expect(countOccurrences(finalDelta.joined, "\x1b[201~")).toBe(1);
    expect(finalDelta.joined.startsWith("\x1b[200~")).toBe(true);
    expect(finalDelta.joined.endsWith("\x1b[201~")).toBe(true);
    expect(finalDelta.joined.endsWith("\x1b[201~\r")).toBe(false);
    expect(finalDelta.joined.endsWith("\x1b[201~\n")).toBe(false);
  } else {
    expect(finalDelta.joined.includes("\x1b[200~")).toBe(false);
    expect(finalDelta.joined.includes("\x1b[201~")).toBe(false);
  }
}

/**
 * Dispatch a REAL ClipboardEvent carrying a REAL DataTransfer ("text/plain") on
 * the visible helper textarea or the visible `.xterm-screen`. For `.xterm-screen`
 * the helper textarea is focused first (as during a real browser paste), and the
 * event bubbles from `.xterm-screen` to xterm's root `paste` listener.
 */
async function dispatchClipboardPaste(
  page: Page,
  target: PasteTarget,
  text: string
): Promise<void> {
  await page.evaluate(
    ([which, value]) => {
      const ta =
        Array.from(
          document.querySelectorAll<HTMLTextAreaElement>(
            ".xterm-helper-textarea"
          )
        ).find((el) => el.getClientRects().length > 0) ??
        document.querySelector<HTMLTextAreaElement>(".xterm-helper-textarea");
      if (!ta) throw new Error("xterm helper textarea missing");
      ta.focus();

      const selector =
        which === "helper" ? ".xterm-helper-textarea" : ".xterm-screen";
      const candidates = Array.from(
        document.querySelectorAll<HTMLElement>(selector)
      );
      const el =
        candidates.find((node) => node.getClientRects().length > 0) ??
        candidates[0];
      if (!el) throw new Error(`Paste target ${which} not found`);

      const dt = new DataTransfer();
      dt.setData("text/plain", value);
      const ev = new ClipboardEvent("paste", {
        bubbles: true,
        cancelable: true,
        clipboardData: dt,
      });
      if (!ev.clipboardData) {
        Object.defineProperty(ev, "clipboardData", {
          value: dt,
          configurable: true,
        });
      }
      el.dispatchEvent(ev);
    },
    [target, text] as const
  );
}

/**
 * Empirically check whether terminal mode 2004 is active on xterm right now by
 * pasting a tiny known canary and inspecting the emitted WS wire form, asserting
 * it matches `expectedMode` (which `TerminalProbe` / helper stdout explicitly
 * set via DECSET/DECRST `\x1b[?2004h` / `\x1b[?2004l`). Returns the exact wire
 * string so callers can track cumulative expected PTY stdin bytes.
 */
async function checkMode2004Active(
  page: Page,
  wsCapture: WsCapture,
  wsId: number,
  expectedMode: boolean
): Promise<string> {
  const baseline = await socketInputCount(page, wsId);
  await dispatchClipboardPaste(page, "helper", MODE_CANARY);
  const plain = normalizePasteBody(MODE_CANARY);
  const wrapped = expectedPasteWire(MODE_CANARY, true);

  await expect
    .poll(
      async () => {
        const delta = await readSocketInputsSince(page, wsId, baseline);
        return (
          delta.slice.length > 0 &&
          (delta.joined === plain || delta.joined === wrapped)
        );
      },
      { timeout: 15_000, intervals: [50, 100, 200] }
    )
    .toBe(true);

  await page.waitForTimeout(200);
  const delta = await readSocketInputsSince(page, wsId, baseline);
  const active = delta.joined.startsWith("\x1b[200~");
  expect(active).toBe(expectedMode);
  const wire = expectedPasteWire(MODE_CANARY, active);
  expect(delta.joined).toBe(wire);
  await expectExactSocketInputDelta(page, wsCapture, wsId, baseline, wire, {
    bracketed: active,
    settleMs: 200,
  });
  return wire;
}

/** Real-time delay-free viewport-independent helper for PTY cumulative bytes. */
async function expectPtyCumulativeBytes(
  probe: TerminalProbe,
  expectedWireChunks: string[],
  timeoutMs = 30_000
): Promise<void> {
  const expected = Buffer.from(expectedWireChunks.join(""), "utf8");
  await probe.expectExactBytes(expected, { timeoutMs });
}

/** `ready` record's `bracketed` flag (present in helper NDJSON, not in ProbeRecord type). */
function probeBracketedFlag(probe: TerminalProbe): boolean | undefined {
  const record = probe.readyRecord() as { bracketed?: unknown } | undefined;
  return typeof record?.bracketed === "boolean" ? record.bracketed : undefined;
}

function drawerContainer(page: Page) {
  // Acceptance-specified <aside role="dialog" aria-label="Sessions">: CSS
  // attribute selector also matches while inert (role queries omit inert subtrees).
  return page.locator('aside[role="dialog"][aria-label="Sessions"]');
}

function drawerTriggerButton(page: Page) {
  return page.getByRole("button", {
    name: "Open sessions sidebar",
    exact: true,
  });
}

async function readBodyOverflow(page: Page): Promise<string> {
  return page.evaluate(() => document.body.style.overflow);
}

async function expectDrawerClosed(page: Page): Promise<void> {
  const drawer = drawerContainer(page);
  await expect(drawer).toHaveCount(1);
  await expect
    .poll(() =>
      drawer.evaluate(
        (el) => el.hasAttribute("inert") && (el as HTMLElement).inert === true
      )
    )
    .toBe(true);
  expect(await drawer.getAttribute("aria-modal")).toBeNull();
  await expect(drawer).toHaveClass(/-translate-x-full/);
  // Off-screen to the left (after the 300ms transform transition settles).
  await expect
    .poll(async () => {
      const box = await drawer.boundingBox();
      return box !== null && box.x + box.width <= 1;
    })
    .toBe(true);
  await expect.poll(() => readBodyOverflow(page)).toBe("");
}

async function expectDrawerOpen(page: Page): Promise<void> {
  const drawer = drawerContainer(page);
  await expect(drawer).toBeVisible();
  await expect(drawer).toHaveAttribute("role", "dialog");
  await expect(drawer).toHaveAttribute("aria-modal", "true");
  expect(
    await drawer.evaluate(
      (el) => el.hasAttribute("inert") || (el as HTMLElement).inert
    )
  ).toBe(false);
  await expect(drawer).toHaveClass(/translate-x-0/);
  await expect(
    page.getByRole("dialog", { name: "Sessions", exact: true })
  ).toHaveCount(1);
  expect(await readBodyOverflow(page)).toBe("hidden");
  await expect
    .poll(async () => {
      const box = await drawer.boundingBox();
      return box !== null && Math.abs(box.x) <= 2;
    })
    .toBe(true);
  await expect
    .poll(() => drawer.evaluate((el) => el.contains(document.activeElement)))
    .toBe(true);
}

async function expectPrimaryNavLabelsInOrder(
  drawer: ReturnType<typeof drawerContainer>
) {
  const nav = drawer.getByRole("navigation", {
    name: "Main navigation",
    exact: true,
  });
  await expect(nav).toHaveCount(1);
  const navButtons = nav.getByRole("button");
  await expect(navButtons).toHaveCount(5);
  for (let i = 0; i < PRIMARY_DESTINATIONS.length; i++) {
    const label = PRIMARY_DESTINATIONS[i];
    await expect(navButtons.nth(i)).toHaveAccessibleName(label);
    await expect(
      nav.getByRole("button", { name: label, exact: true })
    ).toHaveCount(1);
  }
  expect(await primaryNavLabels(drawer)).toEqual([...PRIMARY_DESTINATIONS]);

  for (const excluded of EXCLUDED_DESTINATIONS) {
    await expect(
      nav.getByRole("button", { name: excluded, exact: true })
    ).toHaveCount(0);
    await expect(
      nav.getByRole("link", { name: excluded, exact: true })
    ).toHaveCount(0);
  }
}

/**
 * Probe xterm's own selection model WITHOUT sending any PTY input or touching
 * the OS clipboard: xterm's root `copy` handler checks `hasSelection()` and, when
 * a selection exists, writes `selectionText` into the event's DataTransfer and
 * calls `preventDefault()`. That is xterm's exposed selection state read through
 * its real DOM copy boundary (the selection itself lives in xterm's model, not
 * in `window.getSelection()`).
 */
async function probeXtermSelection(page: Page): Promise<{
  hasSelection: boolean;
  selectedText: string;
  domText: string;
}> {
  return page.evaluate(() => {
    const screen =
      Array.from(document.querySelectorAll<HTMLElement>(".xterm-screen")).find(
        (el) => el.getClientRects().length > 0
      ) ?? document.querySelector<HTMLElement>(".xterm-screen");
    if (!screen) throw new Error(".xterm-screen missing");
    const dt = new DataTransfer();
    const ev = new ClipboardEvent("copy", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    if (!ev.clipboardData) {
      Object.defineProperty(ev, "clipboardData", {
        value: dt,
        configurable: true,
      });
    }
    screen.dispatchEvent(ev);
    return {
      hasSelection: ev.defaultPrevented,
      selectedText: dt.getData("text/plain"),
      domText: window.getSelection()?.toString() ?? "",
    };
  });
}

async function readClipboardWrites(page: Page): Promise<string[]> {
  return page.evaluate(
    () =>
      (
        window as unknown as {
          __stoaCtrlCClipboardWrites?: string[];
        }
      ).__stoaCtrlCClipboardWrites ?? []
  );
}

async function readPersistedPaneSummary(page: Page): Promise<{
  leaves: number;
  paneRecords: number;
  focusedPaneId: string | null;
}> {
  return page.evaluate((key) => {
    const raw = window.localStorage.getItem(key);
    if (!raw) return { leaves: -1, paneRecords: -1, focusedPaneId: null };
    const parsed = JSON.parse(raw) as {
      layout?: unknown;
      panes?: Record<string, unknown>;
      focusedPaneId?: string;
    };
    const isNode = (n: unknown): n is { type: string; children?: unknown } =>
      Boolean(n) &&
      typeof n === "object" &&
      typeof (n as { type?: unknown }).type === "string";
    const countLeaves = (n: unknown): number => {
      if (!isNode(n)) return 0;
      if (n.type === "leaf") return 1;
      if (n.type === "split" && Array.isArray(n.children)) {
        return n.children.reduce(
          (sum: number, child: unknown) => sum + countLeaves(child),
          0
        );
      }
      return 0;
    };
    return {
      leaves: countLeaves(parsed.layout),
      paneRecords:
        parsed.panes && typeof parsed.panes === "object"
          ? Object.keys(parsed.panes).length
          : -1,
      focusedPaneId: parsed.focusedPaneId ?? null,
    };
  }, PANE_STATE_KEY);
}

test.describe("Android EMULATION acceptance (not physical device or physical IME): drawer, single session, paste, interrupt", () => {
  test.describe.configure({ timeout: 180_000 });

  test.skip(
    ({ isMobile }) => !isMobile,
    "Runs only on android-chromium-emulation (412x915, touch, Android UA)"
  );

  test("EMULATION: drawer starts closed inert/offscreen, modal on .tap() with body lock, backdrop/Escape/Close restore trigger focus, Search nav closes drawer and keeps focus, five exact labels and zero excluded labels", async ({
    page,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    expect(page.viewportSize()).toEqual({ width: 412, height: 915 });

    const dir = sandbox.makeDir("mobile-drawer-acceptance");
    const project = await sandbox.createProject("mdrawer", dir);
    await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });

    await openApp(page);
    const initialComputedBodyOverflow = await page.evaluate(
      () => getComputedStyle(document.body).overflow
    );

    // Desktop icon rail / complementary sidebar is never the primary surface.
    await expect(
      page.getByRole("button", { name: "Expand sidebar", exact: true })
    ).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: "Collapse sidebar", exact: true })
    ).toHaveCount(0);
    await expect(page.getByRole("complementary")).toHaveCount(0);

    // Starts closed: aside in DOM, inert, no aria-modal, -translate-x-full, offscreen,
    // body scroll unlocked, and every Main navigation nav in DOM lives inside it.
    await expectDrawerClosed(page);
    const initialDrawer = drawerContainer(page);
    expect(
      await page.locator('nav[aria-label="Main navigation"]').count()
    ).toBe(1);
    expect(
      await initialDrawer.locator('nav[aria-label="Main navigation"]').count()
    ).toBe(1);
    await expect(openDrawerLocator(page)).toHaveCount(0);

    const trigger = drawerTriggerButton(page);
    await expect(trigger).toBeVisible();
    await expect(trigger).toHaveAttribute(
      "aria-label",
      "Open sessions sidebar"
    );

    // 1) Touch .tap() open -> modal semantics, body lock, five labels, no excluded items.
    await trigger.tap();
    await expectDrawerOpen(page);
    await expectPrimaryNavLabelsInOrder(drawerContainer(page));

    // Tap decorative backdrop at a point to the right of the 280px drawer panel.
    const backdrop = page.locator("[data-drawer-overlay]");
    await expect(backdrop).toBeVisible();
    const backdropBox = await backdrop.boundingBox();
    expect(backdropBox).not.toBeNull();
    const tapX = Math.min((backdropBox?.width ?? 412) - 16, 360);
    await backdrop.tap({ position: { x: tapX, y: 450 } });
    await expectDrawerClosed(page);
    await expect(trigger).toBeFocused();

    // 2) Reopen via .tap(), close via Escape -> focus restored to trigger.
    await trigger.tap();
    await expectDrawerOpen(page);
    await page.keyboard.press("Escape");
    await expectDrawerClosed(page);
    await expect(trigger).toBeFocused();

    // 3) Reopen via .tap(), tap Close button -> body lock released & drawer inert/hidden-offscreen.
    await trigger.tap();
    await expectDrawerOpen(page);
    const closeButton = drawerContainer(page).getByRole("button", {
      name: "Close sidebar",
      exact: true,
    });
    await expect(closeButton).toBeVisible();
    await closeButton.tap();
    await expectDrawerClosed(page);
    await expect(trigger).toBeFocused();
    expect(await readBodyOverflow(page)).toBe("");
    expect(
      await page.evaluate(() => getComputedStyle(document.body).overflow)
    ).toBe(initialComputedBodyOverflow);

    // 4) Reopen, tap Search -> Search view renders, drawer auto-closes, focus not on body
    // (opener focus restored after close completes).
    await trigger.tap();
    await expectDrawerOpen(page);
    const searchNav = drawerContainer(page).getByRole("button", {
      name: "Search",
      exact: true,
    });
    await expect(searchNav).toBeVisible();
    await searchNav.tap();

    await expectDrawerClosed(page);
    await expect(
      page.getByRole("combobox", { name: "Search root", exact: true })
    ).toBeVisible({ timeout: 60_000 });
    await expect(
      page.getByRole("textbox", {
        name: "Search file contents",
        exact: true,
      })
    ).toBeVisible({ timeout: 30_000 });
    await expect(
      page.getByRole("tablist", { name: "Search scope", exact: true })
    ).toBeVisible();

    await expect
      .poll(() =>
        page.evaluate(() => {
          const active = document.activeElement;
          return (
            active !== null &&
            active !== document.body &&
            active !== document.documentElement
          );
        })
      )
      .toBe(true);
    await expect(trigger).toBeFocused({ timeout: 15_000 });
    // Confirm focus stays off body across the drawer's visual close transition too.
    await page.waitForTimeout(400);
    await expect(trigger).toBeFocused();

    // 5) Close and reopen drawer again -> still the exact same five labels in order.
    await trigger.tap();
    await expectDrawerOpen(page);
    await expectPrimaryNavLabelsInOrder(drawerContainer(page));
    await drawerContainer(page)
      .getByRole("button", { name: "Close sidebar", exact: true })
      .tap();
    await expectDrawerClosed(page);
    expect(await openDrawerLocator(page).count()).toBe(0);
  });

  test("EMULATION: five touch drawer toggles keep one xterm, one helper textarea, identical DOM/socket identity, one attach and unchanged session count", async ({
    page,
    api,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const dir = sandbox.makeDir("drawer-socket-identity");
    const project = await sandbox.createProject("dtog", dir);
    const sessionsBefore = await api.listSessions();
    const session = await sandbox.createShellSession({
      name: sandbox.uniqueName("dtog-shell"),
      workingDirectory: dir,
      projectId: project.id,
    });
    const key = session.tmux_name!;
    expect(key).toBeTruthy();

    // Also track sockets from Playwright's websocket events (URLs + close events)
    // alongside per-attach-key wsCapture records.
    const trackedTerminalSockets: Array<{ url: string; closed: boolean }> = [];
    page.on("websocket", (ws) => {
      if (!ws.url().includes("/ws/terminal")) return;
      const entry = { url: ws.url(), closed: false };
      trackedTerminalSockets.push(entry);
      ws.on("close", () => {
        entry.closed = true;
      });
    });

    await openApp(page);
    await openSessionInUi(page, session, { mobile: true });

    const socketId = await wsCapture.waitForSingleStableSocket(key);
    await wsCapture.waitForSocketOutput(socketId, (text) => text.length > 0);
    await expect.poll(() => wsCapture.openTerminalSocketCount()).toBe(1);

    // Tag the mounted xterm root and helper textarea with non-attribute JS
    // expando tokens: any remount replaces the DOM node and loses the token.
    await page.evaluate(() => {
      const term = document.querySelector(".xterm");
      const ta = document.querySelector(".xterm-helper-textarea");
      if (!term || !ta) throw new Error("terminal DOM missing after attach");
      (
        term as HTMLElement & { __stoaDrawerIdentity?: string }
      ).__stoaDrawerIdentity = "xterm-instance-A";
      (
        ta as HTMLTextAreaElement & { __stoaDrawerIdentity?: string }
      ).__stoaDrawerIdentity = "textarea-instance-A";
    });

    const attachCountBaseline = (await wsCapture.socketsForKey(key))
      .find((s) => s.wsId === socketId)
      ?.attachKeys.filter((k) => k === key).length;
    expect(attachCountBaseline).toBeGreaterThanOrEqual(1);
    const sessionCountBaseline = (await api.listSessions()).length;
    expect(sessionCountBaseline).toBe(sessionsBefore.length + 1);
    expect(
      (await api.listSessions()).filter((s) => s.id === session.id)
    ).toHaveLength(1);
    expect(sessionsBefore.some((s) => s.id === session.id)).toBe(false);

    const assertIdentityIntact = async (expectOpen: boolean) => {
      const counts = await page.evaluate(() => {
        const terms = Array.from(document.querySelectorAll(".xterm")).map(
          (el) =>
            (el as HTMLElement & { __stoaDrawerIdentity?: string })
              .__stoaDrawerIdentity ?? null
        );
        const tas = Array.from(
          document.querySelectorAll(".xterm-helper-textarea")
        ).map(
          (el) =>
            (el as HTMLTextAreaElement & { __stoaDrawerIdentity?: string })
              .__stoaDrawerIdentity ?? null
        );
        return {
          termCount: terms.length,
          taCount: tas.length,
          termTokens: terms,
          taTokens: tas,
        };
      });
      expect(counts).toEqual({
        termCount: 1,
        taCount: 1,
        termTokens: ["xterm-instance-A"],
        taTokens: ["textarea-instance-A"],
      });

      await expect
        .poll(async () =>
          (await wsCapture.openSocketsForKey(key)).map((s) => s.wsId)
        )
        .toEqual([socketId]);
      expect(await wsCapture.isSocketClosed(socketId)).toBe(false);
      await expect.poll(() => wsCapture.openTerminalSocketCount()).toBe(1);
      await expect
        .poll(
          () =>
            trackedTerminalSockets.filter(
              (s) => !s.closed && s.url.includes("/ws/terminal")
            ).length
        )
        .toBe(1);

      const summary = (await wsCapture.socketsForKey(key)).find(
        (s) => s.wsId === socketId
      );
      expect(summary).toBeDefined();
      expect(summary?.closed).toBe(false);
      expect(summary?.attachKeys.filter((k) => k === key).length).toBe(
        attachCountBaseline
      );
      expect(summary?.url).toContain("/ws/terminal");

      if (expectOpen) {
        expect(await openDrawerLocator(page).count()).toBe(1);
      } else {
        expect(await openDrawerLocator(page).count()).toBe(0);
      }

      const currentSessions = await api.listSessions();
      expect(currentSessions.length).toBe(sessionCountBaseline);
      expect(currentSessions.filter((s) => s.id === session.id)).toHaveLength(
        1
      );
    };

    for (let round = 1; round <= 5; round++) {
      const trigger = drawerTriggerButton(page);
      await expect(trigger).toBeVisible();
      await trigger.tap();
      await expectDrawerOpen(page);
      // Active session row rendered once inside the open drawer.
      const sessionRows = drawerContainer(page)
        .locator("[data-session-row]")
        .filter({ hasText: session.name });
      await expect(sessionRows).toHaveCount(1);
      await assertIdentityIntact(true);

      // Close with touch Close button on odd rounds and backdrop on even rounds.
      if (round % 2 === 1) {
        await drawerContainer(page)
          .getByRole("button", { name: "Close sidebar", exact: true })
          .tap();
      } else {
        const overlay = page.locator("[data-drawer-overlay]");
        const box = await overlay.boundingBox();
        await overlay.tap({
          position: { x: Math.min((box?.width ?? 412) - 16, 360), y: 420 },
        });
      }
      await expectDrawerClosed(page);
      await assertIdentityIntact(false);
    }
  });

  test("EMULATION: pre-seeded 4-pane state offers no phone split/close, survives breakpoint crossings with one socket/xterm, and CDP touch scrolls scrollback with zero input", async ({
    page,
    context,
    api,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const dir = sandbox.makeDir("four-pane-touch");
    const project = await sandbox.createProject("p4touch", dir);
    const sessionsBefore = await api.listSessions();
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    const key = session.tmux_name!;

    // Pre-seed a 2x2 four-pane tree BEFORE the app loads PaneProvider. Only pane 1
    // has a terminal tab (bound to this session); the other three panes carry
    // non-terminal view tabs so desktop crossings never spawn scratch PTYs or
    // extra terminal sockets. Logical 4-pane state is persisted untouched.
    const fourPaneState = {
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [50, 50],
        children: [
          {
            type: "split",
            direction: "vertical",
            sizes: [50, 50],
            children: [
              { type: "leaf", paneId: "pane-p1" },
              { type: "leaf", paneId: "pane-p2" },
            ],
          },
          {
            type: "split",
            direction: "vertical",
            sizes: [50, 50],
            children: [
              { type: "leaf", paneId: "pane-p3" },
              { type: "leaf", paneId: "pane-p4" },
            ],
          },
        ],
      },
      focusedPaneId: "pane-p1",
      panes: {
        "pane-p1": {
          activeTabId: "tab-p1",
          tabs: [
            {
              id: "tab-p1",
              sessionId: session.id,
              attachedTmux: key,
              view: "terminal",
            },
          ],
        },
        "pane-p2": {
          activeTabId: "tab-p2",
          tabs: [
            {
              id: "tab-p2",
              sessionId: null,
              attachedTmux: null,
              view: "projects",
            },
          ],
        },
        "pane-p3": {
          activeTabId: "tab-p3",
          tabs: [
            {
              id: "tab-p3",
              sessionId: null,
              attachedTmux: null,
              view: "projects",
            },
          ],
        },
        "pane-p4": {
          activeTabId: "tab-p4",
          tabs: [
            {
              id: "tab-p4",
              sessionId: null,
              attachedTmux: null,
              view: "projects",
            },
          ],
        },
      },
    };

    await page.addInitScript(
      ([storageKey, value]) => {
        window.localStorage.setItem(storageKey, value);
      },
      [PANE_STATE_KEY, JSON.stringify(fourPaneState)] as const
    );

    await openApp(page);

    const assertPhoneNoSplitClose = async () => {
      await expect(page.locator(".xterm")).toHaveCount(1);
      await expect(page.locator(".xterm:visible")).toHaveCount(1);
      await expect(page.locator(".xterm-helper-textarea")).toHaveCount(1);
      // MobileTabBar instead of DesktopTabBar: zero desktop pane bar / split /
      // close / Pane actions controls offered at 412px (canSplit/canClose false).
      await expect(page.locator("[data-pane-bar]:visible")).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Split right", exact: true })
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Split down", exact: true })
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Close pane", exact: true })
      ).toHaveCount(0);
      await expect(
        page.getByRole("button", { name: "Pane actions", exact: true })
      ).toHaveCount(0);

      // The persisted 4-pane logical model was NOT collapsed/destroyed by phone mode.
      const persisted = await readPersistedPaneSummary(page);
      expect(persisted.leaves).toBe(4);
      expect(persisted.paneRecords).toBe(4);
      expect(persisted.focusedPaneId).toBe("pane-p1");
    };

    const assertSingleSessionSocketAndCount = async () => {
      await expect
        .poll(async () => (await wsCapture.openSocketsForKey(key)).length)
        .toBe(1);
      await expect.poll(() => wsCapture.openTerminalSocketCount()).toBe(1);
      const openForKey = await wsCapture.openSocketsForKey(key);
      expect(openForKey).toHaveLength(1);
      expect(openForKey[0].closed).toBe(false);
      const sessions = await api.listSessions();
      expect(sessions.length).toBe(sessionsBefore.length + 1);
      expect(sessions.filter((s) => s.id === session.id)).toHaveLength(1);
    };

    await wsCapture.waitForSingleStableSocket(key);
    await assertPhoneNoSplitClose();
    await assertSingleSessionSocketAndCount();

    // Two full crossings 412 -> 1440 -> 412. On desktop the persisted 4-pane tree
    // renders four pane bars while keeping ONE terminal tab and ONE socket; on
    // return to 412 each time split/close disappear again and settle to one socket.
    for (let cycle = 0; cycle < 2; cycle++) {
      await page.setViewportSize({ width: 1440, height: 900 });
      const desktopSocketId = await wsCapture.waitForSingleStableSocket(key);
      expect(desktopSocketId).toBeGreaterThan(0);
      await expect(page.locator("[data-pane-bar]:visible")).toHaveCount(4);
      await expect(page.locator(".xterm")).toHaveCount(1);
      await expect(page.locator(".xterm-helper-textarea")).toHaveCount(1);
      await assertSingleSessionSocketAndCount();

      await page.setViewportSize({ width: 412, height: 915 });
      await wsCapture.waitForSingleStableSocket(key);
      await assertPhoneNoSplitClose();
      await assertSingleSessionSocketAndCount();
    }

    // Generate >100 lines of fresh scrollback in the live PTY session so there is
    // real scrollback above the viewport, then perform a pure touch drag scroll.
    const socketId = await wsCapture.waitForSingleStableSocket(key);
    await wsCapture.waitForSocketOutput(socketId, (text) => text.length > 0);
    await page.waitForTimeout(300);
    const textarea = page.locator(".xterm-helper-textarea:visible").first();
    await textarea.focus();
    await expect(textarea).toBeFocused();

    await page.keyboard.type(
      "node -e \"for(let i=0;i<160;i++)console.log('STOA_SCROLL_LINE_'+i)\"",
      { delay: 2 }
    );
    await page.keyboard.press("Enter");
    await wsCapture.waitForSocketOutput(socketId, (text) =>
      text.includes("STOA_SCROLL_LINE_159")
    );
    await page.waitForTimeout(300);

    const screenBox = await page
      .locator(".xterm-screen:visible")
      .first()
      .boundingBox();
    expect(screenBox).not.toBeNull();
    expect(screenBox!.height).toBeGreaterThan(100);

    // Install a trusted-TouchEvent and synthetic-wheel observer before the gesture.
    await page.evaluate(() => {
      const probe = {
        touchStarts: 0,
        touchMoves: 0,
        allTouchesAreTrustedTouchEvents: true,
        negativeWheelDeltas: 0,
      };
      (
        window as unknown as {
          __stoaTouchScrollProbe?: typeof probe;
        }
      ).__stoaTouchScrollProbe = probe;
      document.addEventListener(
        "touchstart",
        (ev) => {
          probe.touchStarts += 1;
          probe.allTouchesAreTrustedTouchEvents =
            probe.allTouchesAreTrustedTouchEvents &&
            ev.isTrusted &&
            ev instanceof TouchEvent &&
            ev.touches.length === 1;
        },
        { capture: true, passive: true }
      );
      document.addEventListener(
        "touchmove",
        (ev) => {
          probe.touchMoves += 1;
          probe.allTouchesAreTrustedTouchEvents =
            probe.allTouchesAreTrustedTouchEvents &&
            ev.isTrusted &&
            ev instanceof TouchEvent &&
            ev.touches.length === 1;
        },
        { capture: true, passive: true }
      );
      document.addEventListener(
        "wheel",
        (ev) => {
          if (
            ev instanceof WheelEvent &&
            ev.target instanceof Element &&
            ev.target.closest(".xterm") &&
            ev.deltaY < 0
          ) {
            probe.negativeWheelDeltas += 1;
          }
        },
        { capture: true, passive: true }
      );
    });

    const scrollToBottomButton = page.locator(
      'button[title="Scroll to bottom"]:visible'
    );
    // Scroll-to-bottom indicator is hidden (aria-hidden, opacity 0) at the bottom.
    await expect(
      page.locator('button[title="Scroll to bottom"]')
    ).toHaveAttribute("aria-hidden", "true");

    // Baseline WS `input` count on THIS live socket AFTER all command typing flushed.
    const inputBaseline = await socketInputCount(page, socketId);
    const x = screenBox!.x + screenBox!.width / 2; // > EDGE_ZONE (20px)
    const startY = screenBox!.y + screenBox!.height * 0.25;
    const endY = screenBox!.y + screenBox!.height * 0.7; // finger DOWN -> scroll UP

    const cdp = await context.newCDPSession(page);
    try {
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchStart",
        touchPoints: [
          { x, y: startY, id: 1, radiusX: 2, radiusY: 2, force: 1 },
        ],
      });
      const steps = 10;
      for (let step = 1; step <= steps; step++) {
        const y = startY + ((endY - startY) * step) / steps;
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [{ x, y, id: 1, radiusX: 2, radiusY: 2, force: 1 }],
        });
      }
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchEnd",
        touchPoints: [],
      });
    } finally {
      await cdp.detach();
    }

    // Touch-scroll converted the real TouchEvent sequence into upward wheel scrolls
    // and left the bottom of the buffer (scroll-to-bottom button revealed).
    await expect
      .poll(async () => {
        const value = await page.evaluate(
          () =>
            (
              window as unknown as {
                __stoaTouchScrollProbe?: {
                  touchStarts: number;
                  touchMoves: number;
                  allTouchesAreTrustedTouchEvents: boolean;
                  negativeWheelDeltas: number;
                };
              }
            ).__stoaTouchScrollProbe
        );
        return (
          value !== undefined &&
          value.touchStarts === 1 &&
          value.touchMoves >= 5 &&
          value.allTouchesAreTrustedTouchEvents &&
          value.negativeWheelDeltas > 0
        );
      })
      .toBe(true);
    await expect(
      page.locator('button[title="Scroll to bottom"]')
    ).toHaveAttribute("aria-hidden", "false");
    await expect(scrollToBottomButton).toBeVisible();

    // Zero new PTY `input` frames during/after the pure scroll gesture on this socket.
    await page.waitForTimeout(700);
    const afterScroll = await readSocketInputsSince(
      page,
      socketId,
      inputBaseline
    );
    expect(afterScroll.closed).toBe(false);
    expect(afterScroll.slice).toEqual([]);
    expect(afterScroll.joined).toBe("");
    expect(await socketInputCount(page, socketId)).toBe(inputBaseline);
    await assertPhoneNoSplitClose();
    await assertSingleSessionSocketAndCount();
  });

  test("EMULATION: mode 2004 OFF real ClipboardEvent/DataTransfer on helper and .xterm-screen, toolbar Paste, and ~600KB Unicode paste match exact CR-normalized WS bytes once", async ({
    page,
    context,
    clipboard,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const dir = sandbox.makeDir("paste-exact-off");
    const project = await sandbox.createProject("poff", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    const key = session.tmux_name!;

    await openApp(page);
    await openSessionInUi(page, session, { mobile: true });

    const probe = await TerminalProbe.launch({
      page,
      api: sandbox.api,
      ws: wsCapture,
      session,
      logPath: `${sandbox.rootDir}/io/android-paste-off.ndjson`,
      bracketed: false,
      token: `poff-${sandbox.tag}`,
    });
    expect(probeBracketedFlag(probe)).toBe(false);

    const wsId = await wsCapture.waitForSingleStableSocket(key);
    expect((await wsCapture.openSocketsForKey(key)).length).toBe(1);

    const wireChunks: string[] = [];
    wireChunks.push(await checkMode2004Active(page, wsCapture, wsId, false));
    await expectPtyCumulativeBytes(probe, wireChunks);

    const textarea = page.locator(".xterm-helper-textarea:visible").first();

    // Small s = "one\ntwo\r\nλ🚀three" on helper textarea AND once on .xterm-screen.
    const s = "one\ntwo\r\nλ🚀three";
    const expectedBody = s.replace(/\r?\n/g, "\r");
    expect(expectedBody).toBe("one\rtwo\rλ🚀three");
    for (const target of ["helper", "screen"] as const) {
      await textarea.focus();
      await expect(textarea).toBeFocused();
      const baseline = await socketInputCount(page, wsId);
      await dispatchClipboardPaste(page, target, s);
      const wire = expectedPasteWire(s, false);
      expect(wire).toBe(expectedBody);
      await expectExactSocketInputDelta(page, wsCapture, wsId, baseline, wire, {
        bracketed: false,
      });
      await expect(textarea).toHaveValue("");
      wireChunks.push(wire);
      await expectPtyCumulativeBytes(probe, wireChunks);
    }

    // Toolbar Paste with real granted Clipboard API routes once through term.paste.
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const toolbarText = "toolbar-off-λ🚀\r\nline-two\nend";
    await clipboard.writeText(toolbarText);
    // Note: do not assert clipboard.readText() === toolbarText here — host OS
    // clipboard line endings may round-trip LF to CRLF, whereas term.paste
    // CR-normalization is invariant under that conversion.
    const toolbarBtn = page.getByRole("button", {
      name: "Paste from clipboard",
      exact: true,
    });
    await expect(toolbarBtn).toBeVisible();
    const toolbarBaseline = await socketInputCount(page, wsId);
    await toolbarBtn.tap();
    const toolbarWire = expectedPasteWire(toolbarText, false);
    await expectExactSocketInputDelta(
      page,
      wsCapture,
      wsId,
      toolbarBaseline,
      toolbarWire,
      { bracketed: false }
    );
    expect(await page.getByRole("dialog", { name: "Paste text" }).count()).toBe(
      0
    );
    wireChunks.push(toolbarWire);
    await expectPtyCumulativeBytes(probe, wireChunks);

    // ~600 KB string built in page.evaluate: mixed CRLF/LF, tabs, λ, 🚀, ✓; no trailing newline.
    const rawLarge = await page.evaluate((lineCount) => {
      const lines: string[] = [];
      for (let i = 0; i < lineCount; i++) {
        const sep = i === 0 ? "" : i % 2 === 1 ? "\r\n" : "\n";
        lines.push(
          `${sep}L${String(i).padStart(5, "0")}\tλ🚀✓-${"p".repeat(32)}-end`
        );
      }
      return lines.join("");
    }, LARGE_LINE_COUNT);

    expect(rawLarge.length).toBeGreaterThan(600_000);
    expect(Buffer.byteLength(rawLarge, "utf8")).toBeGreaterThan(600_000);
    expect(Buffer.byteLength(rawLarge, "utf8")).toBeLessThan(750_000);
    expect(rawLarge.includes("\r\n")).toBe(true);
    expect(rawLarge.replace(/\r\n/g, "").includes("\n")).toBe(true);
    expect(rawLarge.includes("λ")).toBe(true);
    expect(rawLarge.includes("🚀")).toBe(true);
    expect(rawLarge.includes("\x1b")).toBe(false);
    expect(rawLarge.endsWith("\n") || rawLarge.endsWith("\r")).toBe(false);

    const expectedLargeBody = rawLarge.replace(/\r?\n/g, "\r");
    expect(expectedLargeBody.includes("\n")).toBe(false);
    expect(expectedLargeBody.includes("\r\r")).toBe(false);

    await textarea.focus();
    const largeBaseline = await socketInputCount(page, wsId);
    await dispatchClipboardPaste(page, "helper", rawLarge);
    await expectExactSocketInputDelta(
      page,
      wsCapture,
      wsId,
      largeBaseline,
      expectedLargeBody,
      { bracketed: false, timeoutMs: 60_000, settleMs: 800 }
    );
    await expect(textarea).toHaveValue("");
    wireChunks.push(expectedLargeBody);
    await expectPtyCumulativeBytes(probe, wireChunks, 60_000);
  });

  test("EMULATION: mode 2004 ON real ClipboardEvent/DataTransfer on helper and .xterm-screen, toolbar Paste, and ~600KB Unicode paste emit ONE bracketed block with exact WS bytes", async ({
    page,
    context,
    clipboard,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const dir = sandbox.makeDir("paste-exact-on");
    const project = await sandbox.createProject("pon", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    const key = session.tmux_name!;

    await openApp(page);
    await openSessionInUi(page, session, { mobile: true });

    // Helper explicitly enables mode 2004 on xterm via stdout `\x1b[?2004h`.
    const probe = await TerminalProbe.launch({
      page,
      api: sandbox.api,
      ws: wsCapture,
      session,
      logPath: `${sandbox.rootDir}/io/android-paste-on.ndjson`,
      bracketed: true,
      token: `pon-${sandbox.tag}`,
    });
    expect(probeBracketedFlag(probe)).toBe(true);

    const wsId = await wsCapture.waitForSingleStableSocket(key);
    expect((await wsCapture.openSocketsForKey(key)).length).toBe(1);

    const wireChunks: string[] = [];
    // Mode check proves xterm's bracketedPasteMode is currently active (2004).
    wireChunks.push(await checkMode2004Active(page, wsCapture, wsId, true));
    await expectPtyCumulativeBytes(probe, wireChunks);

    const textarea = page.locator(".xterm-helper-textarea:visible").first();
    const s = "one\ntwo\r\nλ🚀three";
    const expectedBody = s.replace(/\r?\n/g, "\r");

    for (const target of ["helper", "screen"] as const) {
      await textarea.focus();
      await expect(textarea).toBeFocused();
      const baseline = await socketInputCount(page, wsId);
      await dispatchClipboardPaste(page, target, s);
      const wire = `\x1b[200~${expectedBody}\x1b[201~`;
      await expectExactSocketInputDelta(page, wsCapture, wsId, baseline, wire, {
        bracketed: true,
      });
      await expect(textarea).toHaveValue("");
      wireChunks.push(wire);
      await expectPtyCumulativeBytes(probe, wireChunks);
    }

    // Toolbar Paste under mode 2004 ON -> ONE bracketed block, no auto-Enter/trailing CR.
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const toolbarText = "toolbar-on-λ🚀\r\nline-two\nend";
    await clipboard.writeText(toolbarText);
    // Note: do not assert clipboard.readText() === toolbarText here — host OS
    // clipboard line endings may round-trip LF to CRLF, whereas term.paste
    // CR-normalization is invariant under that conversion.
    const toolbarBtn = page.getByRole("button", {
      name: "Paste from clipboard",
      exact: true,
    });
    await expect(toolbarBtn).toBeVisible();
    const toolbarBaseline = await socketInputCount(page, wsId);
    await toolbarBtn.tap();
    const toolbarBody = normalizePasteBody(toolbarText);
    const toolbarWire = `\x1b[200~${toolbarBody}\x1b[201~`;
    await expectExactSocketInputDelta(
      page,
      wsCapture,
      wsId,
      toolbarBaseline,
      toolbarWire,
      { bracketed: true }
    );
    expect(await page.getByRole("dialog", { name: "Paste text" }).count()).toBe(
      0
    );
    wireChunks.push(toolbarWire);
    await expectPtyCumulativeBytes(probe, wireChunks);

    // ~600 KB mixed-Unicode CRLF/LF payload on `.xterm-screen` under mode 2004 ON.
    const rawLarge = await page.evaluate((lineCount) => {
      const lines: string[] = [];
      for (let i = 0; i < lineCount; i++) {
        const sep = i === 0 ? "" : i % 2 === 1 ? "\r\n" : "\n";
        lines.push(
          `${sep}L${String(i).padStart(5, "0")}\tλ🚀✓-${"p".repeat(32)}-end`
        );
      }
      return lines.join("");
    }, LARGE_LINE_COUNT);

    expect(rawLarge.length).toBeGreaterThan(600_000);
    expect(Buffer.byteLength(rawLarge, "utf8")).toBeGreaterThan(600_000);
    expect(rawLarge.includes("\r\n")).toBe(true);
    expect(rawLarge.replace(/\r\n/g, "").includes("\n")).toBe(true);
    expect(rawLarge.endsWith("\n") || rawLarge.endsWith("\r")).toBe(false);

    const expectedLargeBody = rawLarge.replace(/\r?\n/g, "\r");
    expect(expectedLargeBody.includes("\r\r")).toBe(false);
    const expectedLargeWire = `\x1b[200~${expectedLargeBody}\x1b[201~`;

    await textarea.focus();
    await expect(textarea).toBeFocused();
    const largeBaseline = await socketInputCount(page, wsId);
    await dispatchClipboardPaste(page, "screen", rawLarge);
    await expectExactSocketInputDelta(
      page,
      wsCapture,
      wsId,
      largeBaseline,
      expectedLargeWire,
      { bracketed: true, timeoutMs: 60_000, settleMs: 800 }
    );
    await expect(textarea).toHaveValue("");
    wireChunks.push(expectedLargeWire);
    await expectPtyCumulativeBytes(probe, wireChunks, 60_000);
  });

  test("EMULATION: unavailable clipboard opens manual paste modal via toolbar Paste; Close/Escape cancel send zero bytes and draft is cleared; confirm pastes exact normalized payload once", async ({
    page,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    // Override navigator.clipboard to undefined BEFORE app scripts run on this page.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: undefined,
      });
    });

    const dir = sandbox.makeDir("manual-paste-fallback");
    const project = await sandbox.createProject("mpaste", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    const key = session.tmux_name!;

    await openApp(page);
    expect(
      await page.evaluate(() => typeof navigator.clipboard === "undefined")
    ).toBe(true);
    await openSessionInUi(page, session, { mobile: true });

    const probe = await TerminalProbe.launch({
      page,
      api: sandbox.api,
      ws: wsCapture,
      session,
      logPath: `${sandbox.rootDir}/io/android-manual-paste.ndjson`,
      bracketed: false,
      token: `mpaste-${sandbox.tag}`,
    });
    expect(probeBracketedFlag(probe)).toBe(false);

    const wsId = await wsCapture.waitForSingleStableSocket(key);
    expect(await socketInputCount(page, wsId)).toBeGreaterThan(0);
    const ptyBaselineLength = probe.stdinBytes().length;
    expect(ptyBaselineLength).toBe(0);

    const toolbarPaste = page.getByRole("button", {
      name: "Paste from clipboard",
      exact: true,
    });
    const pasteDialog = page.getByRole("dialog", {
      name: "Paste text",
      exact: true,
    });
    const modalTextbox = pasteDialog.getByRole("textbox", {
      name: "Manual paste text",
      exact: true,
    });
    const sendButton = pasteDialog.getByRole("button", {
      name: "Send to Terminal",
      exact: true,
    });
    const closeDialogButton = pasteDialog.getByRole("button", {
      name: "Close paste dialog",
      exact: true,
    });

    const expectZeroPasteAfterCancel = async (
      wsBaseline: number,
      ptyBaseline: number
    ) => {
      await expect(pasteDialog).toHaveCount(0);
      await page.waitForTimeout(450);
      const delta = await readSocketInputsSince(page, wsId, wsBaseline);
      expect(delta.slice).toEqual([]);
      expect(delta.joined).toBe("");
      expect(probe.stdinBytes().length).toBe(ptyBaseline);
    };

    // 1) First open: toolbar tap opens manual modal (not a paste), cancel via Close button.
    await toolbarPaste.tap();
    await expect(pasteDialog).toBeVisible();
    await expect(pasteDialog).toHaveAttribute("aria-modal", "true");
    await expect(modalTextbox).toBeFocused();
    await expect(sendButton).toBeDisabled();
    await modalTextbox.fill("discarded-close-draft λ🚀");
    await expect(sendButton).toBeEnabled();

    let wsBaseline = await socketInputCount(page, wsId);
    await closeDialogButton.tap();
    await expectZeroPasteAfterCancel(wsBaseline, ptyBaselineLength);

    // 2) Reopen: draft cleared on reopen; cancel via Escape -> zero bytes, terminal refocused.
    await toolbarPaste.tap();
    await expect(pasteDialog).toBeVisible();
    await expect(modalTextbox).toHaveValue("");
    await modalTextbox.fill("discarded-escape-draft");
    wsBaseline = await socketInputCount(page, wsId);
    await page.keyboard.press("Escape");
    await expectZeroPasteAfterCancel(wsBaseline, ptyBaselineLength);
    const helperTextarea = page
      .locator(".xterm-helper-textarea:visible")
      .first();
    await expect(helperTextarea).toBeFocused();

    // 3) Third open: fill manual text and confirm via Send to Terminal -> pasted once, exact CR-normalized.
    await toolbarPaste.tap();
    await expect(pasteDialog).toBeVisible();
    await expect(modalTextbox).toHaveValue("");
    const manualText = "manual-one\r\nmanual-two\nλ🚀manual-end";
    await modalTextbox.fill(manualText);
    // HTML textarea `.value` normalizes CRLF to LF in the DOM control; the paste
    // wire contract normalizes CR/CRLF/LF line breaks to CR via xterm.
    await expect(modalTextbox).toHaveValue(manualText.replace(/\r\n/g, "\n"));

    const confirmBaseline = await socketInputCount(page, wsId);
    await sendButton.tap();
    await expect(pasteDialog).toHaveCount(0);

    const expectedManual = manualText.replace(/\r?\n/g, "\r");
    await expectExactSocketInputDelta(
      page,
      wsCapture,
      wsId,
      confirmBaseline,
      expectedManual,
      { bracketed: false, settleMs: 600 }
    );
    // All prior cancels sent zero bytes, so helper's cumulative PTY stdin is exactly this paste once.
    await probe.expectExactBytes(Buffer.from(expectedManual, "utf8"), {
      timeoutMs: 20_000,
    });
    await expect(helperTextarea).toBeFocused();
  });

  test("EMULATION: selection via real mouse drag -> Control+c copies exact selection once with zero interrupt; cleared selection Control+c and toolbar ^C each send one \\x03 without clipboard write", async ({
    page,
    context,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    // Stub navigator.clipboard.writeText with a pure recorder via addInitScript so
    // every write attempt is captured (and resolves without OS clipboard side effects).
    await context.addInitScript(() => {
      const calls: string[] = [];
      (
        window as unknown as {
          __stoaCtrlCClipboardWrites: string[];
        }
      ).__stoaCtrlCClipboardWrites = calls;
      const writeText = (text: string) => {
        calls.push(String(text));
        return Promise.resolve();
      };
      if (navigator.clipboard) {
        Object.defineProperty(navigator.clipboard, "writeText", {
          configurable: true,
          writable: true,
          value: writeText,
        });
      } else {
        Object.defineProperty(navigator, "clipboard", {
          configurable: true,
          value: { writeText },
        });
      }
    });

    const dir = sandbox.makeDir("mobile-ctrl-c");
    const project = await sandbox.createProject("ctrlc", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    const key = session.tmux_name!;
    const token = `sel-${sandbox.tag}`;

    await openApp(page);
    await openSessionInUi(page, session, { mobile: true });

    // Raw-mode helper: Ctrl+C arrives at the PTY as byte 0x03 (not OS SIGINT),
    // so helper stdin bytes give exact ground truth for zero vs one interrupt.
    const probe = await TerminalProbe.launch({
      page,
      api: sandbox.api,
      ws: wsCapture,
      session,
      logPath: `${sandbox.rootDir}/io/android-ctrl-c.ndjson`,
      bracketed: false,
      token,
    });
    expect(probe.stdinBytes().length).toBe(0);

    const wsId = await wsCapture.waitForSingleStableSocket(key);
    const textarea = page.locator(".xterm-helper-textarea:visible").first();
    await textarea.focus();
    await expect(textarea).toBeFocused();

    // Real mouse drag across rendered rows (.xterm-rows when DOM renderer active,
    // otherwise the rendered canvas surface `.xterm-screen`) spanning the banner
    // line `STOA_COPY_LINE <token>` that TerminalProbe printed near the viewport bottom.
    const rowsCount = await page.locator(".xterm-rows:visible").count();
    const dragTarget = page
      .locator(rowsCount > 0 ? ".xterm-rows:visible" : ".xterm-screen:visible")
      .first();
    const box = await dragTarget.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThan(120);
    expect(box!.height).toBeGreaterThan(80);

    const startX = box!.x + 3;
    const startY = box!.y + 4;
    const endX = box!.x + box!.width - 4;
    const endY = box!.y + box!.height - 6;

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(endX, endY, { steps: 24 });
    await page.mouse.up();

    // Confirm selection non-empty via xterm's selection model (copy boundary probe)
    // and that mousedown preventDefault kept helper textarea focused.
    let selectionProbe = await probeXtermSelection(page);
    await expect
      .poll(async () => (await probeXtermSelection(page)).hasSelection)
      .toBe(true);
    selectionProbe = await probeXtermSelection(page);
    expect(selectionProbe.hasSelection).toBe(true);
    expect(selectionProbe.selectedText.length).toBeGreaterThan(0);
    expect(selectionProbe.selectedText).toContain(token);
    await expect(textarea).toBeFocused();

    // (a) Ctrl+C with non-empty selection: exact selection written once, zero \x03 / zero WS input.
    expect(await readClipboardWrites(page)).toEqual([]);
    const selectedCopyBaseline = await socketInputCount(page, wsId);

    await page.keyboard.press("Control+c");

    await expect
      .poll(async () => (await readClipboardWrites(page)).length)
      .toBe(1);
    await page.waitForTimeout(500);
    const writesAfterCopy = await readClipboardWrites(page);
    expect(writesAfterCopy).toHaveLength(1);
    expect(writesAfterCopy).toEqual([selectionProbe.selectedText]);
    expect(writesAfterCopy[0]).toBe(selectionProbe.selectedText);
    expect(writesAfterCopy[0]).toContain(token);

    const copyDelta = await readSocketInputsSince(
      page,
      wsId,
      selectedCopyBaseline
    );
    expect(copyDelta.closed).toBe(false);
    expect(copyDelta.slice).toEqual([]);
    expect(copyDelta.joined.includes("\x03")).toBe(false);
    expect(copyDelta.joined).toBe("");
    await probe.expectNoBytes(400); // zero bytes (and zero 0x03 interrupt) at the real PTY

    // (b) Clear selection via a real plain click on an empty area of the terminal screen.
    const screenBox = await page
      .locator(".xterm-screen:visible")
      .first()
      .boundingBox();
    expect(screenBox).not.toBeNull();
    await page.mouse.click(
      screenBox!.x + screenBox!.width - 8,
      screenBox!.y + screenBox!.height - 8
    );
    await expect
      .poll(async () => (await probeXtermSelection(page)).hasSelection)
      .toBe(false);
    await expect(textarea).toBeFocused();

    const interruptBaseline = await socketInputCount(page, wsId);
    await page.keyboard.press("Control+c");

    await expect
      .poll(
        async () =>
          (await readSocketInputsSince(page, wsId, interruptBaseline)).joined
      )
      .toBe("\x03");
    await page.waitForTimeout(500);
    const interruptDelta = await readSocketInputsSince(
      page,
      wsId,
      interruptBaseline
    );
    expect(interruptDelta.slice).toEqual(["\x03"]); // exactly one \x03 payload frame
    expect(interruptDelta.joined).toBe("\x03");
    expect(countOccurrences(interruptDelta.joined, "\x03")).toBe(1);
    expect(await readClipboardWrites(page)).toEqual([
      selectionProbe.selectedText,
    ]);
    await probe.expectExactBytes(Buffer.from([0x03])); // one ETX byte reached PTY

    // (c) Toolbar ^C interrupt: one \x03 WS input frame, zero additional clipboard writes.
    const toolbarInterrupt = page.getByRole("button", {
      name: "^C",
      exact: true,
    });
    await expect(toolbarInterrupt).toBeVisible();
    const toolbarBaseline = await socketInputCount(page, wsId);
    await toolbarInterrupt.tap();

    await expect
      .poll(
        async () =>
          (await readSocketInputsSince(page, wsId, toolbarBaseline)).joined
      )
      .toBe("\x03");
    await page.waitForTimeout(500);
    const toolbarDelta = await readSocketInputsSince(
      page,
      wsId,
      toolbarBaseline
    );
    expect(toolbarDelta.slice).toEqual(["\x03"]);
    expect(toolbarDelta.joined).toBe("\x03");
    expect(countOccurrences(toolbarDelta.joined, "\x03")).toBe(1);
    expect(await readClipboardWrites(page)).toEqual([
      selectionProbe.selectedText,
    ]);

    // End-to-end PTY proof: helper received ONLY the two empty-selection/toolbar ETX bytes.
    await probe.expectExactBytes(Buffer.from([0x03, 0x03]));
    expect(await wsCapture.isSocketClosed(wsId)).toBe(false);
  });
});
