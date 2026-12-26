import { expect, type Locator, type Page } from "@playwright/test";
import { test, assertIsolatedConfig } from "./fixtures/test";
import { PANE_STATE_KEY } from "./support/constants";
import { openApp, openSessionInUi, sessionRowLocator } from "./support/ui";

interface PersistedTab {
  id: string;
  sessionId: string | null;
  view?: string;
}

interface PersistedPaneState {
  layout: unknown;
  focusedPaneId: string;
  panes: Record<string, { tabs: PersistedTab[]; activeTabId: string }>;
}

async function readPaneState(page: Page): Promise<PersistedPaneState | null> {
  return page.evaluate((key) => {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as PersistedPaneState) : null;
  }, PANE_STATE_KEY);
}

function paneBars(page: Page): Locator {
  return page.locator("[data-pane-bar]:visible");
}

function visibleMenuItem(page: Page, name: string): Locator {
  return page.getByRole("menuitem", { name }).filter({ visible: true });
}

async function splitDownFromBar(page: Page, bar: Locator): Promise<void> {
  await bar.getByRole("button", { name: "Pane actions" }).click();
  const item = visibleMenuItem(page, "Split down");
  await expect(item).toBeVisible();
  await item.click();
}

async function closePaneFromBar(page: Page, bar: Locator): Promise<void> {
  await bar.getByRole("button", { name: "Pane actions" }).click();
  const item = visibleMenuItem(page, "Close pane");
  await expect(item).toBeVisible();
  await item.click();
}

test.describe("multi-pane workspace 1/2/4 split, resize, close, identity", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Multi-pane split controls run on desktop-chromium only"
  );

  test("1->2->4 panes, cap at 4, divider resize, close and last-pane refusal keep session count and sockets stable", async ({
    page,
    api,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);

    const dir = sandbox.makeDir("pane-workspace");
    const project = await sandbox.createProject("panes", dir);
    const sessionA = await sandbox.createShellSession({
      name: sandbox.uniqueName("pane-alpha"),
      workingDirectory: dir,
      projectId: project.id,
    });
    const sessionB = await sandbox.createShellSession({
      name: sandbox.uniqueName("pane-beta"),
      workingDirectory: dir,
      projectId: project.id,
    });
    const tmuxA = sessionA.tmux_name!;
    const tmuxB = sessionB.tmux_name!;

    await openApp(page);
    await openSessionInUi(page, sessionA);
    const sAInitial = await wsCapture.waitForSingleStableSocket(tmuxA);
    expect(sAInitial).toBeGreaterThan(0);

    const initialSessions = await api.listSessions();
    const baselineCount = initialSessions.length;
    expect(initialSessions.some((s) => s.id === sessionA.id)).toBe(true);

    await expect(paneBars(page)).toHaveCount(1);
    const bar0 = paneBars(page).nth(0);
    const splitRight0 = bar0.getByRole("button", { name: "Split right" });
    await expect(splitRight0).toBeEnabled();

    // 1 -> 2 panes via "Split right". Splitting must never create/delete Stoa
    // session rows and session A keeps exactly one attached terminal socket.
    await splitRight0.click();
    await expect(paneBars(page)).toHaveCount(2);
    await wsCapture.waitForSingleStableSocket(tmuxA);
    expect((await api.listSessions()).length).toBe(baselineCount);

    // Attach session B into pane 2 via UI: click pane 2 body to focus it, then
    // click session B in the sidebar.
    const bar1 = paneBars(page).nth(1);
    await bar1.locator("xpath=..").click({ position: { x: 30, y: 120 } });
    await openSessionInUi(page, sessionB);
    await wsCapture.waitForSingleStableSocket(tmuxB);
    expect((await api.listSessions()).length).toBe(baselineCount);

    // Session identity in persisted tab model: A and B each bound once, never
    // duplicated, and logical session ids match DB ids (not backend keys).
    const stateBeforeMoreSplits = await readPaneState(page);
    expect(stateBeforeMoreSplits).not.toBeNull();
    const tabsBefore = Object.values(stateBeforeMoreSplits!.panes).flatMap(
      (p) => p.tabs
    );
    expect(tabsBefore.filter((t) => t.sessionId === sessionA.id)).toHaveLength(
      1
    );
    expect(tabsBefore.filter((t) => t.sessionId === sessionB.id)).toHaveLength(
      1
    );

    // Grow to 4 panes in a 2x2 arrangement without touching pane A's socket:
    // split pane 2 (containing B) vertically, then split a third pane down.
    const sABeforeSplits = await wsCapture.waitForSingleStableSocket(tmuxA);
    expect(sABeforeSplits).toBeTruthy();

    // Pick a bar that is NOT the bar hosting session A.
    const nonABarIndex = async (): Promise<number> => {
      const count = await paneBars(page).count();
      for (let i = 0; i < count; i++) {
        const b = paneBars(page).nth(i);
        const hasA = await b
          .locator("span[title]")
          .filter({ hasText: sessionA.name })
          .count();
        if (!hasA) return i;
      }
      return count - 1;
    };

    let idx = await nonABarIndex();
    await splitDownFromBar(page, paneBars(page).nth(idx));
    await expect(paneBars(page)).toHaveCount(3);

    idx = await nonABarIndex();
    await splitDownFromBar(page, paneBars(page).nth(idx));
    await expect(paneBars(page)).toHaveCount(4);

    // Logical session identity & DB session count unchanged by splits.
    const stateAt4 = await readPaneState(page);
    const tabsAt4 = Object.values(stateAt4!.panes).flatMap((p) => p.tabs);
    expect(tabsAt4.filter((t) => t.sessionId === sessionA.id)).toHaveLength(1);
    expect(tabsAt4.filter((t) => t.sessionId === sessionB.id)).toHaveLength(1);
    expect((await api.listSessions()).length).toBe(baselineCount);

    // MAX_PANES cap: every pane's Split right and Split down are disabled at 4.
    for (let i = 0; i < 4; i++) {
      const b = paneBars(page).nth(i);
      await expect(
        b.getByRole("button", { name: "Split right" })
      ).toBeDisabled();
      await b.getByRole("button", { name: "Pane actions" }).click();
      const down = visibleMenuItem(page, "Split down");
      await expect(down).toBeVisible();
      const isDisabled = await down.evaluate(
        (el) =>
          el.hasAttribute("data-disabled") ||
          el.getAttribute("aria-disabled") === "true" ||
          (el as HTMLButtonElement).disabled
      );
      expect(isDisabled).toBe(true);
      await page.keyboard.press("Escape");
      await expect(down).toHaveCount(0);
    }
    await expect(paneBars(page)).toHaveCount(4);

    // Resize a pane split divider via real mouse drag: pane A and B socket
    // identities (wsId) must not change at all during resize, sizes must change,
    // session count stays constant, and no extra sockets open.
    await wsCapture.waitForSingleStableSocket(tmuxA);
    await wsCapture.waitForSingleStableSocket(tmuxB);
    const sAForResize = (await wsCapture.openSocketsForKey(tmuxA))[0].wsId;
    const sBForResize = (await wsCapture.openSocketsForKey(tmuxB))[0].wsId;

    const barsBefore = await paneBars(page).evaluateAll((els) =>
      els.map((el) => el.getBoundingClientRect().width)
    );

    const separators = page.locator(
      'main [role="separator"]:visible:not([aria-label="Resize sessions sidebar"])'
    );
    const sepCount = await separators.count();
    expect(sepCount).toBeGreaterThan(0);

    // Find a vertical divider line (narrow width, tall height).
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
    const box = (await targetSep!.boundingBox())!;
    const startX = box.x + box.width / 2;
    const startY = box.y + box.height / 2;
    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(startX + 80, startY, { steps: 10 });
    await page.mouse.up();

    await expect
      .poll(
        async () => {
          const after = await paneBars(page).evaluateAll((els) =>
            els.map((el) => el.getBoundingClientRect().width)
          );
          return after.some((w, i) => Math.abs(w - (barsBefore[i] ?? w)) > 20);
        },
        { timeout: 10_000 }
      )
      .toBe(true);

    // Settle and verify exact socket identity unchanged on resize.
    await page.waitForTimeout(600);
    expect(await wsCapture.isSocketClosed(sAForResize)).toBe(false);
    expect(await wsCapture.isSocketClosed(sBForResize)).toBe(false);
    expect(
      (await wsCapture.openSocketsForKey(tmuxA)).map((s) => s.wsId)
    ).toEqual([sAForResize]);
    expect(
      (await wsCapture.openSocketsForKey(tmuxB)).map((s) => s.wsId)
    ).toEqual([sBForResize]);
    expect(await paneBars(page).count()).toBe(4);
    expect((await api.listSessions()).length).toBe(baselineCount);

    // Close pane B: pane count drops to 3, closed pane's viewer socket closes,
    // but session B row in the DB survives (closing a pane never deletes a session),
    // and pane A's socket identity is untouched.
    const barWithB = paneBars(page).filter({ hasText: sessionB.name }).first();
    await expect(barWithB).toBeVisible();
    await barWithB.locator("xpath=..").click({ position: { x: 30, y: 120 } });
    await closePaneFromBar(page, barWithB);
    await expect(paneBars(page)).toHaveCount(3);

    await expect
      .poll(() => wsCapture.isSocketClosed(sBForResize), { timeout: 15_000 })
      .toBe(true);
    expect(await wsCapture.isSocketClosed(sAForResize)).toBe(false);
    const sessionsAfterClose = await api.listSessions();
    expect(sessionsAfterClose.length).toBe(baselineCount);
    expect(sessionsAfterClose.some((s) => s.id === sessionB.id)).toBe(true);
    expect(sessionRowLocator(page, sessionA.name)).toBeVisible();

    // Close down to 1 pane: last pane can never be closed (canClose=false).
    for (let guard = 0; guard < 5; guard++) {
      const beforeCount = await paneBars(page).count();
      if (beforeCount <= 1) break;
      await closePaneFromBar(page, paneBars(page).last());
      await expect(paneBars(page)).toHaveCount(beforeCount - 1);
    }
    await expect(paneBars(page)).toHaveCount(1);

    await paneBars(page)
      .first()
      .getByRole("button", { name: "Pane actions" })
      .click();
    const lastCloseItem = visibleMenuItem(page, "Close pane");
    await expect(lastCloseItem).toBeVisible();
    const lastDisabled = await lastCloseItem.evaluate(
      (el) =>
        el.hasAttribute("data-disabled") ||
        el.getAttribute("aria-disabled") === "true" ||
        (el as HTMLButtonElement).disabled
    );
    expect(lastDisabled).toBe(true);
    await page.keyboard.press("Escape");
    await expect(paneBars(page)).toHaveCount(1);
    expect((await api.listSessions()).length).toBe(baselineCount);
  });
});
