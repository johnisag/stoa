import * as fs from "node:fs";
import * as path from "node:path";
import { type Locator, type Page } from "@playwright/test";
import { test, expect, assertIsolatedConfig } from "./fixtures/test";
import { SIX_DESTINATIONS } from "./support/constants";
import { samePath } from "./support/git";
import {
  ensureDesktopSidebarExpanded,
  openApp,
  openSessionInUi,
  openWorktreesDialogViaUi,
} from "./support/ui";

const SIDEBAR_COLLAPSED_KEY = "stoa:sidebar-collapsed";
const SIDEBAR_WIDTH_KEY = "stoa:desktop-sidebar-width";

const SIDEBAR_MIN_WIDTH = 220;
const SIDEBAR_DEFAULT_WIDTH = 240;
const SIDEBAR_MAX_WIDTH = 520;
const RAIL_MAX_WIDTH = 100;

// Exact accessible-name regex from docs/acceptance.md line 116. Anchored ^...$
// so real destinations (Tasks, Projects, Sessions, Git, etc.) never match.
const FORBIDDEN_NAV_NAME =
  /^(Fleet|Dispatch|Workflows?|DAGs?|Pipelines?|Verdicts?|Verdict Inbox|Live Wall|Agent Monitor|Notes|Commands?|Custom Commands|Sharing|Tunnel(ing)?|Usage|Spend|Cost|Worktrees|MCP)$/i;

const SEARCH_SCOPE_LABELS = [
  "Content",
  "File names",
  "Sessions",
  "Projects",
  "Tasks",
];

function modBChord(): string {
  return process.platform === "darwin" ? "Meta+b" : "Control+b";
}

function sidebarAside(page: Page): Locator {
  return page.getByRole("complementary", { name: "Sessions", exact: true });
}

function mainNav(page: Page): Locator {
  return page.getByRole("navigation", { name: "Main navigation" });
}

function primaryNavButton(page: Page, label: string): Locator {
  return page
    .locator('nav[aria-label="Main navigation"]:visible')
    .getByRole("button", { name: label, exact: true });
}

async function expectCollapsedStorage(
  page: Page,
  expected: boolean
): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(
        (key) => window.localStorage.getItem(key),
        SIDEBAR_COLLAPSED_KEY
      )
    )
    .toBe(String(expected));
}

async function sidebarBoxWidth(aside: Locator): Promise<number> {
  const box = await aside.boundingBox();
  return box ? Math.round(box.width) : 0;
}

async function expectForbiddenSweep(
  page: Page,
  sidebar: Locator,
  extraScopes: Locator[] = []
): Promise<void> {
  const scopes = [
    sidebar,
    page.locator("nav:visible"),
    page.locator('header:visible, [role="banner"]:visible'),
    page.locator("main:visible").locator("[data-pane-bar]:visible"),
    page.locator('[role="toolbar"]:visible'),
    ...extraScopes,
  ];
  for (const scope of scopes) {
    for (const role of ["button", "link", "tab"] as const) {
      await expect(
        scope.getByRole(role, { name: FORBIDDEN_NAV_NAME }).filter({
          visible: true,
        })
      ).toHaveCount(0);
    }
  }
}

/** Exact-count check using the acceptance selector (all mounted controls). */
async function expectMainNavCount(page: Page): Promise<void> {
  await expect(page.locator('nav[aria-label="Main navigation"]')).toHaveCount(
    1
  );
  await expect(
    page.locator('nav[aria-label="Main navigation"]').locator("button, a")
  ).toHaveCount(6);
}

function safeSamePath(a: string, b: string): boolean {
  if (!a || !b) return false;
  try {
    return samePath(a, b);
  } catch {
    return false;
  }
}

/** Project names of `main` project rows in rendered DOM order. */
async function projectRowNamesInMain(main: Locator): Promise<string[]> {
  return main.locator("button[data-project-actions]").evaluateAll((buttons) =>
    buttons
      .map((btn) => {
        const row = btn.closest("div.group") ?? btn.parentElement;
        return (
          row?.querySelector("button[aria-expanded]")?.textContent?.trim() ?? ""
        );
      })
      .filter((name) => name.length > 0)
  );
}

function projectDisclosure(main: Locator, projectName: string): Locator {
  return main.getByRole("button", {
    name: projectName,
    exact: true,
  });
}

function projectActionsTrigger(main: Locator, projectName: string): Locator {
  return projectDisclosure(main, projectName)
    .first()
    .locator("..")
    .getByRole("button", { name: "Project actions", exact: true });
}

async function openProjectConfirmDelete(
  main: Locator,
  page: Page,
  projectName: string
): Promise<Locator> {
  const trigger = projectActionsTrigger(main, projectName);
  await expect(trigger).toBeVisible();
  await trigger.focus();
  await trigger.click();
  const item = page.getByRole("menuitem", {
    name: "Delete project",
    exact: true,
  });
  await expect(item).toBeVisible();
  await item.click();
  const dialog = page.getByRole("dialog", {
    name: "Delete project?",
    exact: true,
  });
  await expect(dialog).toBeVisible();
  await expect
    .poll(() => dialog.evaluate((el) => el.contains(document.activeElement)))
    .toBe(true);
  return dialog;
}

test.describe("final desktop nav, shortcuts, persistence, and focus restore (acceptance 115-116)", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Desktop final navigation acceptance runs on desktop-chromium only"
  );

  test("initial load six labels/order, rail names/order, nav count 6, forbidden sweep, and Settings & tools chrome", async ({
    page,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    await openApp(page);
    await ensureDesktopSidebarExpanded(page);

    const aside = sidebarAside(page);
    const nav = mainNav(page);

    // Initial expanded sidebar: canonical six labels in exact order.
    await expect(nav).toHaveCount(1);
    const navButtons = nav.getByRole("button");
    await expect(navButtons).toHaveCount(6);
    expect(await navButtons.allTextContents()).toEqual([...SIX_DESTINATIONS]);
    await expect(navButtons).toHaveText([...SIX_DESTINATIONS]);
    await expectMainNavCount(page);

    for (const label of SIX_DESTINATIONS) {
      await expect(
        nav.getByRole("button", { name: label, exact: true })
      ).toHaveCount(1);
    }

    // Settings & tools is expected expanded-sidebar chrome; Worktrees inside
    // its open menu is allowed, never a primary nav button/link.
    const settingsTrigger = aside.getByRole("button", {
      name: "Settings & tools",
      exact: true,
    });
    await expect(settingsTrigger).toBeVisible();
    await expectForbiddenSweep(page, aside);
    // Whole-page sweep too: Test 1 creates no sessions, so no session tab or
    // attention chip can coincidentally carry a forbidden label.
    await expectForbiddenSweep(page, page.locator("body"));

    await settingsTrigger.click();
    const worktreesMenuItem = page.getByRole("menuitem", {
      name: "Worktrees",
      exact: true,
    });
    await expect(worktreesMenuItem).toBeVisible();
    await expect(
      nav.getByRole("button", { name: "Worktrees", exact: true })
    ).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(worktreesMenuItem).toHaveCount(0);
    await expectForbiddenSweep(page, page.locator("body"));

    // Click collapse control -> icon rail.
    await aside
      .getByRole("button", { name: "Collapse sidebar", exact: true })
      .click();
    await expect(
      aside.getByRole("button", { name: "Expand sidebar", exact: true })
    ).toBeVisible();
    await expect
      .poll(() => sidebarBoxWidth(aside))
      .toBeLessThan(RAIL_MAX_WIDTH);

    // Rail: exact accessible names in exact order on all six icon buttons.
    await expect(nav).toHaveCount(1);
    const railButtons = nav.getByRole("button");
    await expect(railButtons).toHaveCount(6);
    const railAriaLabels = await railButtons.evaluateAll((els) =>
      els.map((el) => el.getAttribute("aria-label"))
    );
    expect(railAriaLabels).toEqual([...SIX_DESTINATIONS]);
    for (const label of SIX_DESTINATIONS) {
      const railBtn = nav.getByRole("button", {
        name: label,
        exact: true,
      });
      await expect(railBtn).toHaveCount(1);
      await expect(railBtn).toBeVisible();
      await expect(railBtn).toHaveAttribute("aria-label", label);
    }

    await expectMainNavCount(page);
    await expect(settingsTrigger).toBeVisible();
    await expectForbiddenSweep(page, aside);
    await expectForbiddenSweep(page, page.locator("body"));
  });

  test("Mod+B toggles from chrome and never hijacks xterm input; collapse persists across reload", async ({
    page,
    sandbox,
    wsCapture,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dir = sandbox.makeDir("modb-terminal-workspace");
    const project = await sandbox.createProject("modb", dir);
    const session = await sandbox.createShellSession({
      workingDirectory: dir,
      projectId: project.id,
    });
    const backendKey = session.tmux_name;
    expect(backendKey, "shell session has a backend key").toBeTruthy();
    if (!backendKey) return;

    await openApp(page);
    await ensureDesktopSidebarExpanded(page);
    await expectCollapsedStorage(page, false);

    const aside = sidebarAside(page);
    const collapseBtn = aside.getByRole("button", {
      name: "Collapse sidebar",
      exact: true,
    });
    const expandBtn = aside.getByRole("button", {
      name: "Expand sidebar",
      exact: true,
    });

    // 1) Mod+B with focus on page chrome collapses to the rail and persists.
    const chromeNewSession = aside.getByRole("button", {
      name: "New session",
      exact: true,
    });
    await chromeNewSession.focus();
    await expect(chromeNewSession).toBeFocused();
    await page.keyboard.press(modBChord());
    await expect(expandBtn).toBeVisible();
    await expect
      .poll(() => sidebarBoxWidth(aside))
      .toBeLessThan(RAIL_MAX_WIDTH);
    await expectCollapsedStorage(page, true);

    // Reload restores rail from localStorage.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(expandBtn).toBeVisible({ timeout: 60_000 });
    await expect
      .poll(() => sidebarBoxWidth(aside))
      .toBeLessThan(RAIL_MAX_WIDTH);
    await expectCollapsedStorage(page, true);

    // 2) Mod+B with focus on non-sidebar chrome expands from the rail.
    const paneChromeButton = page
      .locator("[data-pane-bar]:visible")
      .getByRole("button", { name: "Pane actions", exact: true });
    await paneChromeButton.focus();
    await expect(paneChromeButton).toBeFocused();
    await page.keyboard.press(modBChord());
    await expect(collapseBtn).toBeVisible();
    await expect
      .poll(() => sidebarBoxWidth(aside))
      .toBeGreaterThan(SIDEBAR_MIN_WIDTH - 20);
    await expectCollapsedStorage(page, false);

    // Attach a live shell session into the terminal tab.
    await openSessionInUi(page, session);
    await wsCapture.waitForSocketAttach(backendKey);
    const textarea = page
      .locator(".xterm:visible .xterm-helper-textarea:visible")
      .last();
    await textarea.click({ force: true }).catch(() => textarea.focus());
    await textarea.focus();
    await expect(textarea).toBeFocused();

    // 3) Mod+B inside .xterm while expanded: sidebar stays expanded and the
    // keystroke reaches the PTY socket (Control+B = 0x02 on POSIX/Windows).
    const beforeExpandedInput = (
      await wsCapture.allInputFramesForKey(backendKey)
    ).join("");
    await page.keyboard.press(modBChord());
    await expect(collapseBtn).toBeVisible();
    await expectCollapsedStorage(page, false);
    await expect(textarea).toBeFocused();
    if (process.platform !== "darwin") {
      await expect
        .poll(async () => {
          const joined = (
            await wsCapture.allInputFramesForKey(backendKey)
          ).join("");
          return joined.slice(beforeExpandedInput.length);
        })
        .toContain("\x02");
    } else {
      await page.waitForTimeout(300);
      await expect(collapseBtn).toBeVisible();
    }

    // 4) Same in rail mode via the collapse button first: stays rail.
    await collapseBtn.click();
    await expect(expandBtn).toBeVisible();
    await textarea.focus();
    await expect(textarea).toBeFocused();
    const beforeRailInput = (
      await wsCapture.allInputFramesForKey(backendKey)
    ).join("");
    await page.keyboard.press(modBChord());
    await expect(expandBtn).toBeVisible();
    await expect(collapseBtn).toHaveCount(0);
    await expectCollapsedStorage(page, true);
    await expect(textarea).toBeFocused();
    if (process.platform !== "darwin") {
      await expect
        .poll(async () => {
          const joined = (
            await wsCapture.allInputFramesForKey(backendKey)
          ).join("");
          return joined.slice(beforeRailInput.length);
        })
        .toContain("\x02");
    } else {
      await page.waitForTimeout(300);
      await expect(expandBtn).toBeVisible();
    }
  });

  test("sidebar width persists in localStorage, survives rail collapse, and clamps min/max/garbage values", async ({
    page,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    await openApp(page);
    await ensureDesktopSidebarExpanded(page);

    const aside = sidebarAside(page);
    const separator = page.getByRole("separator", {
      name: "Resize sessions sidebar",
      exact: true,
    });
    await expect(separator).toBeVisible();
    await expect(separator).toHaveAttribute("aria-valuemin", "220");
    await expect(separator).toHaveAttribute("aria-valuemax", "520");

    // Keyboard resize persists preference: Home (220) + 2 * ArrowRight (16) = 252.
    await separator.focus();
    await page.keyboard.press("Home");
    await expect(separator).toHaveAttribute("aria-valuenow", "220");
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    await expect(separator).toHaveAttribute("aria-valuenow", "252");
    await expect
      .poll(() =>
        page.evaluate(
          (key) => window.localStorage.getItem(key),
          SIDEBAR_WIDTH_KEY
        )
      )
      .toBe("252");

    // Reload restores exact persisted width and expanded mode.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(separator).toBeVisible({ timeout: 60_000 });
    await expect(separator).toHaveAttribute("aria-valuenow", "252");
    await expect.poll(() => sidebarBoxWidth(aside)).toBe(252);
    await expectCollapsedStorage(page, false);

    // End clamps to max width (520 at 1440px) and persists; collapsing to rail
    // keeps the width preference intact and restores it on expand + reload.
    await separator.focus();
    await page.keyboard.press("End");
    await expect(separator).toHaveAttribute(
      "aria-valuenow",
      String(SIDEBAR_MAX_WIDTH)
    );
    await expect
      .poll(() =>
        page.evaluate(
          (key) => window.localStorage.getItem(key),
          SIDEBAR_WIDTH_KEY
        )
      )
      .toBe(String(SIDEBAR_MAX_WIDTH));

    await page
      .getByRole("button", { name: "Collapse sidebar", exact: true })
      .click();
    await expect(
      page.getByRole("button", { name: "Expand sidebar", exact: true })
    ).toBeVisible();
    await expect.poll(() => sidebarBoxWidth(aside)).toBe(48);
    await expectCollapsedStorage(page, true);

    await page.reload({ waitUntil: "domcontentloaded" });
    const expandBtn = page.getByRole("button", {
      name: "Expand sidebar",
      exact: true,
    });
    await expect(expandBtn).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => sidebarBoxWidth(aside)).toBe(48);
    await expectCollapsedStorage(page, true);

    await expandBtn.click();
    await expect(separator).toBeVisible();
    await expect(separator).toHaveAttribute("aria-valuenow", "520");
    await expect.poll(() => sidebarBoxWidth(aside)).toBe(520);
    await expectCollapsedStorage(page, false);

    // Oversized, undersized, and non-numeric stored preferences clamp on load.
    const seedAndReload = async (stored: string) => {
      await page.evaluate(
        ([key, value]) => window.localStorage.setItem(key, value),
        [SIDEBAR_WIDTH_KEY, stored] as const
      );
      await page.reload({ waitUntil: "domcontentloaded" });
      await expect(separator).toBeVisible({ timeout: 60_000 });
    };

    await seedAndReload("99999");
    await expect(separator).toHaveAttribute("aria-valuenow", "520");
    await expect.poll(() => sidebarBoxWidth(aside)).toBe(520);

    await seedAndReload("10");
    await expect(separator).toHaveAttribute("aria-valuenow", "220");
    await expect.poll(() => sidebarBoxWidth(aside)).toBe(SIDEBAR_MIN_WIDTH);

    await seedAndReload("not-a-number");
    await expect(separator).toHaveAttribute(
      "aria-valuenow",
      String(SIDEBAR_DEFAULT_WIDTH)
    );
    await expect.poll(() => sidebarBoxWidth(aside)).toBe(SIDEBAR_DEFAULT_WIDTH);
  });

  test("New session dialog Escape, Cancel, and Close return focus to the opener", async ({
    page,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    await openApp(page);
    await ensureDesktopSidebarExpanded(page);

    const opener = sidebarAside(page)
      .getByRole("button", {
        name: "New session",
        exact: true,
      })
      .first();
    const dialog = page.getByRole("dialog", {
      name: "New Session",
      exact: true,
    });

    const openFromOpener = async () => {
      await opener.focus();
      await expect(opener).toBeFocused();
      await opener.click();
      await expect(dialog).toBeVisible();
      await expect
        .poll(() =>
          dialog.evaluate((el) => el.contains(document.activeElement))
        )
        .toBe(true);
    };

    // 1) Escape.
    await openFromOpener();
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();

    // 2) Cancel button.
    await openFromOpener();
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();

    // 3) Close (X) button.
    await openFromOpener();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(opener).toBeFocused();
  });

  test("Projects confirmation/settings dialogs restore trigger focus and deleted rows use deterministic neighbor fallback", async ({
    page,
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const dirA = sandbox.makeDir("projects-focus-a");
    const dirB = sandbox.makeDir("projects-focus-b");
    const dirC = sandbox.makeDir("projects-focus-c");
    // Labels sort ASC by name (sandbox prefixes share one tag), so alpha, beta,
    // gamma are contiguous and beta is a middle row.
    const projA = await sandbox.createProject("alpha", dirA);
    const projB = await sandbox.createProject("beta", dirB);
    await sandbox.createProject("gamma", dirC);

    await openApp(page);
    await ensureDesktopSidebarExpanded(page);
    await primaryNavButton(page, "Projects").click();

    const main = page.locator("main");
    await expect(
      main.getByRole("button", { name: "Open project", exact: true })
    ).toBeVisible();
    await expect(projectDisclosure(main, projA.name)).toBeVisible();
    await expect(projectDisclosure(main, projB.name)).toBeVisible();

    const actionsA = projectActionsTrigger(main, projA.name);

    // 1) Delete confirmation Cancel -> Project actions trigger.
    let dialog = await openProjectConfirmDelete(main, page, projA.name);
    await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(actionsA).toBeFocused();

    // 2) Delete confirmation Escape -> Project actions trigger.
    dialog = await openProjectConfirmDelete(main, page, projA.name);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
    await expect(actionsA).toBeFocused();

    // 3) Project Settings dialog (opened via Actions menu) Cancel -> same
    // surviving Project actions trigger (closing menu item unmounted).
    await actionsA.focus();
    await actionsA.click();
    const settingsItem = page.getByRole("menuitem", {
      name: "Project settings",
      exact: true,
    });
    await expect(settingsItem).toBeVisible();
    await settingsItem.click();
    const settingsDialog = page.getByRole("dialog", {
      name: "Project Settings",
      exact: true,
    });
    await expect(settingsDialog).toBeVisible();
    await settingsDialog
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await expect(settingsDialog).toHaveCount(0);
    await expect(actionsA).toBeFocused();

    // 4) Confirming deletion of the middle row removes its opener; focus lands
    // deterministically on the next neighbor's Project actions trigger.
    const beforeNames = await projectRowNamesInMain(main);
    const betaIndex = beforeNames.indexOf(projB.name);
    expect(betaIndex).toBeGreaterThanOrEqual(0);
    const expectedNeighborName =
      beforeNames[betaIndex + 1] ?? beforeNames[betaIndex - 1];
    expect(expectedNeighborName).toBeTruthy();

    dialog = await openProjectConfirmDelete(main, page, projB.name);
    await dialog.getByRole("button", { name: "Delete", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(projectDisclosure(main, projB.name)).toHaveCount(0);
    await expect
      .poll(async () =>
        (await api.listProjects()).some((p) => p.id === projB.id)
      )
      .toBe(false);

    const expectedNeighborActions = projectActionsTrigger(
      main,
      expectedNeighborName
    );
    await expect(expectedNeighborActions).toBeVisible();
    await expect(expectedNeighborActions).toBeFocused();
  });

  test("Worktrees confirmation/removal flow and dialog close restore focus to Settings & tools trigger", async ({
    page,
    api,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const repo = sandbox.newGitRepo("wt-focus-repo");
    const project = await sandbox.createProject("wtfocus", repo.dir);
    const wtSession = await sandbox.createShellSession({
      name: sandbox.uniqueName("wt-focus"),
      workingDirectory: repo.dir,
      projectId: project.id,
      useWorktree: true,
      featureName: `clean-focus-${sandbox.tag}`,
      baseBranch: "main",
    });
    const branchName = wtSession.branch_name;
    expect(branchName, "worktree session branch name").toBeTruthy();
    if (!branchName) return;

    // Delete the session (never deletes the worktree) so the worktree becomes
    // clean, Stoa-owned, unused, and explicitly removable.
    await api.deleteSession(wtSession.id);
    const rowsBefore = await api.listWorktrees();
    const wtRow = rowsBefore.find((row) => row.branch === branchName);
    expect(wtRow, "orphan worktree row listed").toBeTruthy();
    expect(wtRow?.attached).toBe(false);
    expect(wtRow?.dirty).toBe(false);
    if (!wtRow) return;
    const wtPath = wtRow.path;
    expect(fs.existsSync(wtPath)).toBe(true);

    await openApp(page);
    await ensureDesktopSidebarExpanded(page);
    const settingsTrigger = sidebarAside(page).getByRole("button", {
      name: "Settings & tools",
      exact: true,
    });
    const worktreesDialog = page.getByRole("dialog", {
      name: "Worktrees",
      exact: true,
    });

    // Dialog Escape and Close X both restore focus to Settings & tools trigger.
    await openWorktreesDialogViaUi(page);
    await page.keyboard.press("Escape");
    await expect(worktreesDialog).toHaveCount(0);
    await expect(settingsTrigger).toBeFocused();

    await openWorktreesDialogViaUi(page);
    await worktreesDialog
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(worktreesDialog).toHaveCount(0);
    await expect(settingsTrigger).toBeFocused();

    // Removal confirmation group: open -> cancel via its owning Remove toggle
    // (focus stays on trigger), then exact-path confirm removal -> row unmounts
    // -> closing the dialog still restores the Settings & tools trigger.
    await openWorktreesDialogViaUi(page);
    const removeToggle = worktreesDialog
      .getByText(branchName, { exact: true })
      .locator('xpath=ancestor::div[.//button[normalize-space()="Remove"]][1]')
      .getByRole("button", { name: "Remove", exact: true });
    await expect(removeToggle).toBeVisible();
    await removeToggle.click();

    const groupName = `Confirm removal of ${wtPath}`;
    let confirmGroup = worktreesDialog.getByRole("group", {
      name: groupName,
      exact: true,
    });
    await expect(confirmGroup).toBeVisible();
    const confirmRemoveBtn = confirmGroup.getByRole("button", {
      name: "Remove worktree",
      exact: true,
    });
    await expect(confirmRemoveBtn).toBeDisabled();
    await expect(removeToggle).toHaveAttribute("aria-expanded", "true");

    // Re-collapse confirmation from its owning trigger: group unmounts and
    // focus remains on the trigger button.
    await removeToggle.click();
    await expect(confirmGroup).toHaveCount(0);
    await expect(removeToggle).toBeFocused();
    await expect(removeToggle).toHaveAttribute("aria-expanded", "false");

    // Now confirm removal for real.
    await removeToggle.click();
    confirmGroup = worktreesDialog.getByRole("group", {
      name: groupName,
      exact: true,
    });
    await expect(confirmGroup).toBeVisible();
    const pathInput = confirmGroup.getByRole("textbox");
    await pathInput.fill(wtPath);
    await expect(confirmRemoveBtn).toBeEnabled();
    await confirmRemoveBtn.click();

    await expect(confirmGroup).toHaveCount(0, { timeout: 30_000 });
    await expect(
      worktreesDialog.getByText(branchName, { exact: true })
    ).toHaveCount(0);
    await expect
      .poll(() => fs.existsSync(wtPath), { timeout: 20_000 })
      .toBe(false);
    await expect
      .poll(async () =>
        (await api.listWorktrees()).some((row) => row.path === wtPath)
      )
      .toBe(false);

    await worktreesDialog
      .getByRole("button", { name: "Close", exact: true })
      .click();
    await expect(worktreesDialog).toHaveCount(0);
    await expect(settingsTrigger).toBeFocused();
  });

  test("six destination walk renders each view surface and clears Search result Files overlay across session-less tab switches", async ({
    page,
    sandbox,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    const repo = sandbox.newGitRepo("navwalk-repo");
    const project = await sandbox.createProject("navwalk", repo.dir);
    const session = await sandbox.createShellSession({
      workingDirectory: repo.dir,
      projectId: project.id,
    });
    const fileName = `navwalk-${sandbox.tag}-target.txt`;
    const canaryToken = `NAVWALK_CANARY_${sandbox.tag}_9f31`;
    fs.writeFileSync(
      path.join(repo.dir, fileName),
      `${canaryToken} first line\nsecond line\n`,
      "utf8"
    );

    await openApp(page);
    await openSessionInUi(page, session);
    await ensureDesktopSidebarExpanded(page);

    const main = page.locator("main");
    const nav = mainNav(page);
    const searchRootSelect = main.getByRole("combobox", {
      name: "Search root",
    });
    const searchTablist = main.getByRole("tablist", {
      name: "Search scope",
    });
    const refreshFilesBtn = main.getByRole("button", {
      name: "Refresh files",
      exact: true,
    });
    const backToTerminalBtn = main
      .locator("[data-pane-bar]:visible")
      .getByRole("button", { name: "Back to terminal", exact: true });
    const projectsMarker = main.getByRole("button", {
      name: "Open project",
      exact: true,
    });
    // TasksView renders New task in both its header and the empty list state;
    // take the first (header) to avoid strict-mode multi-match violations.
    const tasksMarker = main
      .getByRole("button", { name: "New task", exact: true })
      .first();
    const gitRefreshBtn = main.getByRole("button", {
      name: "Refresh git status",
      exact: true,
    });

    const expectSearchSurface = async () => {
      await expect(searchRootSelect).toBeVisible({ timeout: 30_000 });
      await expect(searchTablist).toBeVisible();
      await expect(searchTablist.getByRole("tab")).toHaveText(
        SEARCH_SCOPE_LABELS
      );
      // Primary Search opens SearchView, never the QuickSwitcher dialog.
      await expect(page.getByRole("dialog")).toHaveCount(0);
    };

    // Walk all six primary destinations in canonical order.
    for (const label of SIX_DESTINATIONS) {
      await primaryNavButton(page, label).click();

      switch (label) {
        case "Sessions":
          await expect(
            main
              .locator(".xterm:visible .xterm-helper-textarea:visible")
              .first()
          ).toBeAttached({ timeout: 30_000 });
          break;
        case "Projects":
          await expect(projectsMarker).toBeVisible({ timeout: 30_000 });
          break;
        case "Tasks":
          await expect(tasksMarker).toBeVisible({ timeout: 30_000 });
          await expect(
            main.getByRole("button", {
              name: "How Tasks works",
              exact: true,
            })
          ).toBeVisible();
          break;
        case "Search":
          await expectSearchSurface();
          break;
        case "Files":
          await expect(refreshFilesBtn).toBeVisible({ timeout: 30_000 });
          await expect(
            main.getByRole("textbox", {
              name: "Search filenames",
              exact: true,
            })
          ).toBeVisible();
          await expect(
            main.getByRole("button", {
              name: `Open file ${fileName}`,
              exact: true,
            })
          ).toBeVisible({ timeout: 30_000 });
          break;
        case "Git":
          await expect(gitRefreshBtn.first()).toBeVisible({
            timeout: 30_000,
          });
          await expect(
            main
              .getByRole("button", {
                name: /^Changes(\s+\d+)?$/,
              })
              .first()
          ).toBeVisible();
          break;
      }

      await expect(nav).toHaveCount(1);
      await expectMainNavCount(page);
      expect(await nav.getByRole("button").allTextContents()).toEqual([
        ...SIX_DESTINATIONS,
      ]);
    }

    // Search result -> Files overlay -> Projects/Tasks/Search (session-less
    // tabs) and Sessions (terminal tab) reveal each selected view, never the
    // stale overlay. Reuses Search tab state (query retained while mounted).
    await primaryNavButton(page, "Search").click();
    await expectSearchSurface();

    const optionValues = await searchRootSelect
      .locator("option")
      .evaluateAll((opts) => opts.map((o) => (o as HTMLOptionElement).value));
    const rootValue = optionValues.find((v) => safeSamePath(v, repo.dir));
    expect(rootValue, "repo root offered in Search root").toBeTruthy();
    if (!rootValue) return;
    await searchRootSelect.selectOption(rootValue);
    await expect(searchRootSelect).toHaveValue(rootValue);

    const queryInput = main.getByRole("textbox", {
      name: "Search file contents",
      exact: true,
    });

    const openOverlayFromResult = async () => {
      await searchTablist
        .getByRole("tab", { name: "Content", exact: true })
        .click();
      await queryInput.fill(canaryToken);
      const resultBtn = main
        .getByRole("button")
        .filter({ hasText: fileName })
        .filter({ hasText: canaryToken })
        .first();
      await expect(resultBtn).toBeVisible({ timeout: 30_000 });
      await resultBtn.click();

      // Files overlay covers the Search tab and shows the opened file.
      await expect(refreshFilesBtn).toBeVisible({ timeout: 30_000 });
      await expect(backToTerminalBtn).toBeVisible();
      await expect(searchRootSelect).toBeHidden();
      await expect(
        main.locator(".cm-editor:visible .cm-content").first()
      ).toContainText(canaryToken, { timeout: 30_000 });
    };

    const expectOverlayCleared = async () => {
      await expect(refreshFilesBtn).toHaveCount(0);
      await expect(backToTerminalBtn).toHaveCount(0);
    };

    await openOverlayFromResult();
    await primaryNavButton(page, "Projects").click();
    await expect(projectsMarker).toBeVisible();
    await expectOverlayCleared();

    await primaryNavButton(page, "Search").click();
    await expectSearchSurface();
    await expectOverlayCleared();

    await openOverlayFromResult();
    await primaryNavButton(page, "Tasks").click();
    await expect(tasksMarker).toBeVisible();
    await expectOverlayCleared();

    await primaryNavButton(page, "Search").click();
    await expectSearchSurface();
    await expectOverlayCleared();

    await openOverlayFromResult();
    await primaryNavButton(page, "Sessions").click();
    await expect(
      main.locator(".xterm:visible .xterm-helper-textarea:visible").first()
    ).toBeAttached();
    await expectOverlayCleared();

    await expectMainNavCount(page);
  });

  test("in-page fetch confirms GET /api/schedules 404 and POST /api/tasks action aliases 422 with no task writes", async ({
    page,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    await openApp(page);

    const result = await page.evaluate(async () => {
      const futureIso = new Date(Date.now() + 60 * 60_000).toISOString();
      const schedule = { kind: "once", runAt: futureIso };

      const listCount = async (): Promise<number> => {
        const res = await fetch("/api/tasks");
        const body = (await res.json()) as {
          tasks?: unknown[];
        };
        return Array.isArray(body.tasks) ? body.tasks.length : -1;
      };

      const beforeCount = await listCount();
      const schedulesRes = await fetch("/api/schedules", {
        method: "GET",
      });

      const aliasKinds = ["send_prompt", "start_workflow", "queuePrompt"];
      const aliasStatuses: Array<{ kind: string; status: number }> = [];
      for (const kind of aliasKinds) {
        const res = await fetch("/api/tasks", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            name: `alias-${kind}`,
            action: {
              kind,
              sessionId: "00000000-0000-0000-0000-000000000000",
              workflowId: "wf-alias",
              prompt: "should never be scheduled",
            },
            schedule,
            timezone: "UTC",
          }),
        });
        aliasStatuses.push({ kind, status: res.status });
      }

      const afterCount = await listCount();
      return {
        schedulesStatus: schedulesRes.status,
        aliasStatuses,
        beforeCount,
        afterCount,
      };
    });

    expect(result.schedulesStatus).toBe(404);
    for (const item of result.aliasStatuses) {
      expect(item.status, `alias kind ${item.kind}`).toBe(422);
    }
    expect(result.beforeCount).toBeGreaterThanOrEqual(0);
    expect(result.afterCount).toBe(result.beforeCount);
  });
});
