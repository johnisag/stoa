import { expect, type Locator, type Page } from "@playwright/test";
import { PANE_STATE_KEY } from "./constants";

export interface SessionLike {
  id: string;
  name: string;
  tmux_name?: string | null;
  working_directory: string;
}

/**
 * Open-drawer selector handles both modal dialog drawers (intended contract)
 * and the current mobile aside drawer (which uses fixed + -translate-x-full +
 * inert when closed). Excludes desktop's non-fixed complementary sidebar.
 */
export const OPEN_DRAWER_SELECTOR =
  '[role="dialog"][aria-modal="true"]:not([inert]):not([hidden]):not([data-state="closed"]):not([aria-hidden="true"]), ' +
  'aside.fixed:not([inert]):not([hidden]):not([data-state="closed"]):not([class*="-translate-x-full"]):not([aria-hidden="true"])';

export function openDrawerLocator(page: Page): Locator {
  return page.locator(OPEN_DRAWER_SELECTOR);
}

export function drawerTriggerLocator(page: Page): Locator {
  const byLabel = page.getByRole("button", {
    name: /^open sessions sidebar$/i,
  });
  const broader = page.getByRole("button", {
    name: /^(open )?(sessions sidebar|sessions drawer|navigation menu|nav menu|menu|sidebar)$/i,
  });
  const explicit = page.locator("[data-drawer-trigger]");
  return byLabel.or(broader).or(explicit).first();
}

export async function openMobileDrawer(page: Page): Promise<Locator> {
  const trigger = drawerTriggerLocator(page);
  await expect(trigger).toBeVisible();
  await trigger.focus();
  await trigger.click();
  const drawer = openDrawerLocator(page).first();
  await expect(drawer).toBeVisible();
  await expect
    .poll(async () => openDrawerLocator(page).count(), {
      timeout: 10_000,
    })
    .toBe(1);
  return drawer;
}

export async function closeMobileDrawerViaEscape(page: Page): Promise<void> {
  await page.keyboard.press("Escape");
  await expect
    .poll(() => openDrawerLocator(page).count(), { timeout: 10_000 })
    .toBe(0);
}

export async function closeMobileDrawerViaCloseControl(
  page: Page,
  drawer: Locator
): Promise<void> {
  const closeBtn = drawer
    .getByRole("button", {
      name: /^(close sidebar|close menu|close drawer|close navigation|close|collapse sidebar)$/i,
    })
    .first();
  await expect(closeBtn).toBeVisible();
  await closeBtn.click();
  await expect
    .poll(() => openDrawerLocator(page).count(), { timeout: 10_000 })
    .toBe(0);
}

export async function drawerTrigger(page: Page): Promise<Locator> {
  return drawerTriggerLocator(page);
}

/**
 * Accessible names of primary nav controls inside `root`, mirroring the unit
 * acceptance helpers: scope to root's <nav> when present, remove svg/hidden
 * icons, and exclude sidebar toggle, settings trigger, New session and close
 * chrome. When no <nav> is present, falls back to controls matching the six
 * destinations (or all non-chrome nav rows if a nav container is used).
 */
export async function primaryNavLabels(root: Locator): Promise<string[]> {
  return root.evaluate((node) => {
    const el = node as HTMLElement;
    const scope = (el.querySelector("nav") as HTMLElement | null) ?? el;
    const chromeNames = new Set(["New session", "Projects and sessions"]);
    const closeRe =
      /^(close|close sidebar|close menu|close drawer|close navigation|close sessions sidebar|collapse sidebar|expand sidebar)$/i;

    const accessibleName = (item: HTMLElement): string => {
      const aria = item.getAttribute("aria-label");
      if (aria && aria.trim()) return aria.trim().replace(/\s+/g, " ");
      const clone = item.cloneNode(true) as HTMLElement;
      clone
        .querySelectorAll("svg, [aria-hidden='true']")
        .forEach((n) => n.remove());
      return (clone.textContent ?? "").replace(/\s+/g, " ").trim();
    };

    const six = new Set([
      "Sessions",
      "Projects",
      "Tasks",
      "Search",
      "Files",
      "Git",
    ]);
    const navExists = Boolean(el.querySelector("nav"));

    return Array.from(scope.querySelectorAll<HTMLElement>("button, a[href]"))
      .filter(
        (item) =>
          !item.hasAttribute("data-sidebar-toggle") &&
          !item.hasAttribute("data-settings-trigger") &&
          !item.closest("[data-settings-trigger]") &&
          item.getAttribute("aria-hidden") !== "true"
      )
      .map((item) => ({ item, name: accessibleName(item) }))
      .filter(({ name }) => {
        if (!name || chromeNames.has(name) || closeRe.test(name)) return false;
        if (/^settings & tools(\b|$)/i.test(name)) return false;
        // Without a dedicated <nav> container, count only destination-like rows
        // (session cards/groups are listed below in the session section).
        if (!navExists && !six.has(name)) return false;
        return true;
      })
      .map(({ name }) => name);
  });
}

/** Destination control by accessible role (button or link) with exact name. */
export function destinationControl(root: Locator, label: string): Locator {
  const page = root.page();
  void page;
  const byButton = root.getByRole("button", { name: label, exact: true });
  const byLink = root.getByRole("link", { name: label, exact: true });
  return byButton.or(byLink);
}

export async function ensureDesktopSidebarExpanded(page: Page): Promise<void> {
  const expand = page.getByRole("button", { name: "Expand sidebar" });
  const collapse = page.getByRole("button", { name: "Collapse sidebar" });
  await expect(expand.or(collapse).first()).toBeVisible({
    timeout: 60_000,
  });
  if (await expand.isVisible()) {
    await expand.click();
    await expect(collapse).toBeVisible();
  }
}

export async function openApp(page: Page): Promise<void> {
  const response = await page.goto("/", {
    waitUntil: "domcontentloaded",
    timeout: 120_000,
  });
  if (response && response.status() >= 500) {
    throw new Error(
      `GET / returned HTTP ${response.status()} — Stoa client page failed to compile/render`
    );
  }
  await expect(page.locator(".xterm-helper-textarea").first()).toBeAttached({
    timeout: 60_000,
  });
}

export function sessionRowLocator(page: Page, sessionName: string): Locator {
  return page
    .locator("[data-session-row]:not([inert] [data-session-row])")
    .filter({ hasText: sessionName })
    .first();
}

/**
 * Open an existing session in the active pane via the session list UI (never
 * via internal state hooks). On mobile (auto-detected from <768px viewport
 * unless overridden), opens the drawer first and selects the row INSIDE the
 * open drawer, then asserts the drawer closes and terminal attaches.
 */
export async function openSessionInUi(
  page: Page,
  session: SessionLike,
  options: { mobile?: boolean } = {}
): Promise<void> {
  const mobile = options.mobile ?? (page.viewportSize()?.width ?? 1440) < 768;
  let scope: Page | Locator = page;
  let row: Locator;

  if (mobile) {
    if ((await openDrawerLocator(page).count()) === 0) {
      await openMobileDrawer(page);
    }
    const drawer = openDrawerLocator(page).first();
    await expect(drawer).toBeVisible();
    scope = drawer;
    row = drawer
      .locator("[data-session-row]")
      .filter({ hasText: session.name })
      .first();
  } else {
    await ensureDesktopSidebarExpanded(page);
    row = sessionRowLocator(page, session.name);
  }

  if (!(await row.isVisible().catch(() => false))) {
    const showMore = scope.getByRole("button", { name: /^Show \d+ more$/ });
    if (
      await showMore
        .first()
        .isVisible()
        .catch(() => false)
    ) {
      await showMore.first().click();
    }
  }

  await expect(row).toBeVisible({ timeout: 20_000 });
  const primary = row.locator("[data-row-primary]").first();
  if ((await primary.count()) > 0) {
    await primary.click();
  } else {
    await row.click();
  }

  if (mobile) {
    await expect
      .poll(() => openDrawerLocator(page).count(), { timeout: 10_000 })
      .toBe(0);
  }
  await expect(page.locator(".xterm-helper-textarea").first()).toBeAttached({
    timeout: 30_000,
  });
}

/**
 * Open a pane view tab for `view` while keeping a terminal tab for `session` in
 * the same pane. Mounts with the terminal tab active (so Pane's last-session ref
 * backs Files/Search/Git root resolution) and then clicks the view tab in the
 * tab strip UI.
 */
export async function openPaneViewTab(
  page: Page,
  view: "files" | "search" | "git",
  label: string,
  session: SessionLike
): Promise<void> {
  const state = {
    layout: { type: "leaf", paneId: "pane-e2e-view" },
    focusedPaneId: "pane-e2e-view",
    panes: {
      "pane-e2e-view": {
        tabs: [
          {
            id: "tab-e2e-term",
            sessionId: session.id,
            attachedTmux: null,
            view: "terminal",
          },
          {
            id: "tab-e2e-view",
            sessionId: null,
            attachedTmux: null,
            view,
          },
        ],
        activeTabId: "tab-e2e-term",
      },
    },
  };
  await page.evaluate(
    ([key, value]) => {
      localStorage.setItem(key as string, JSON.stringify(value));
    },
    [PANE_STATE_KEY, state] as const
  );
  await page.reload({ waitUntil: "domcontentloaded" });
  await expect(page.locator(".xterm-helper-textarea").first()).toBeAttached({
    timeout: 90_000,
  });

  const bar = page.locator("[data-pane-bar]:visible").first();
  await expect(bar).toBeVisible();
  const viewTabBtn = bar
    .locator("button")
    .filter({ hasText: new RegExp(`^${label}$`) })
    .first();
  await expect(viewTabBtn).toBeVisible({ timeout: 20_000 });
  await viewTabBtn.click();
}

/**
 * Open the Files surface (FileExplorer or FilesSurface) for `session` via the
 * UI: prefer the primary nav Files destination, fall back to the pane view tab.
 */
export async function openFilesSurface(
  page: Page,
  session: SessionLike,
  options: { mobile?: boolean } = {}
): Promise<void> {
  // Must have an active session in a pane first so root resolution is non-empty.
  await openSessionInUi(page, session, options);

  const filesSearch = page.getByRole("textbox", { name: "Search filenames" });
  const primaryNav = page.locator('nav[aria-label="Main navigation"]:visible');
  const navFiles = primaryNav
    .first()
    .getByRole("button", { name: "Files", exact: true });

  if (await navFiles.isVisible().catch(() => false)) {
    await navFiles.click();
    const ok = await filesSearch
      .waitFor({ state: "visible", timeout: 5_000 })
      .then(() => true)
      .catch(() => false);
    if (ok) return;
    await page.keyboard.press("Escape").catch(() => undefined);
  }

  await openPaneViewTab(page, "files", "Files", session);
  await expect(filesSearch).toBeVisible({ timeout: 30_000 });
}

/** Open the SearchView surface with its Search root select and query input. */
export async function openSearchSurface(
  page: Page,
  session: SessionLike,
  options: { mobile?: boolean } = {}
): Promise<void> {
  await openSessionInUi(page, session, options);

  const rootSelect = page.getByRole("combobox", { name: "Search root" });
  const queryInput = page.getByRole("textbox", {
    name: "Search file contents",
  });

  const primaryNav = page.locator('nav[aria-label="Main navigation"]:visible');
  const navSearch = primaryNav
    .first()
    .getByRole("button", { name: "Search", exact: true });

  if (await navSearch.isVisible().catch(() => false)) {
    await navSearch.click();
    const ok = await rootSelect
      .waitFor({ state: "visible", timeout: 5_000 })
      .then(() => queryInput.waitFor({ state: "visible", timeout: 3_000 }))
      .then(() => true)
      .catch(() => false);
    if (ok) return;
    await page.keyboard.press("Escape").catch(() => undefined);
  }

  await openPaneViewTab(page, "search", "Search", session);
  await expect(rootSelect).toBeVisible({ timeout: 30_000 });
  await expect(queryInput).toBeVisible({ timeout: 30_000 });
}

/** Open a single-checkout Git surface (GitSurface inside panel or drawer). */
export async function openGitSurface(
  page: Page,
  session: SessionLike,
  options: { mobile?: boolean } = {}
): Promise<Locator> {
  await openSessionInUi(page, session, options);

  const refreshButton = page.getByRole("button", {
    name: "Refresh git status",
  });

  const primaryNav = page.locator('nav[aria-label="Main navigation"]:visible');
  const navGit = primaryNav
    .first()
    .getByRole("button", { name: "Git", exact: true });

  if (await navGit.isVisible().catch(() => false)) {
    await navGit.click();
    const ok = await refreshButton
      .first()
      .waitFor({ state: "visible", timeout: 6_000 })
      .then(() => true)
      .catch(() => false);
    if (ok) return refreshButton.last();
    await page.keyboard.press("Escape").catch(() => undefined);
  }

  // Fallback: pane's Git view tab (uses GitPanel -> GitSurface rooted at session).
  await openPaneViewTab(page, "git", "Git", session);
  await expect(refreshButton.last()).toBeVisible({ timeout: 30_000 });
  return refreshButton.last();
}

/** Open the Worktrees reclaim dialog through Settings & tools in the UI. */
export async function openWorktreesDialogViaUi(
  page: Page,
  options: { mobile?: boolean } = {}
): Promise<Locator> {
  let trigger = page.locator("[data-settings-trigger]:visible").first();
  if (options.mobile && !(await trigger.isVisible().catch(() => false))) {
    await openMobileDrawer(page);
    trigger = page.locator("[data-settings-trigger]:visible").first();
  }
  await expect(trigger).toBeVisible({ timeout: 20_000 });
  await trigger.click();
  const item = page.getByRole("menuitem", { name: "Worktrees" });
  await expect(item).toBeVisible();
  await item.click();
  const dialog = page
    .getByRole("dialog")
    .filter({ hasText: "Worktrees" })
    .last();
  await expect(dialog).toBeVisible({ timeout: 20_000 });
  return dialog;
}
