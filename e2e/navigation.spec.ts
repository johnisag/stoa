import { test, expect, assertIsolatedConfig } from "./fixtures/test";
import {
  PRIMARY_DESTINATIONS,
  EXCLUDED_DESTINATIONS,
} from "./support/constants";
import {
  destinationControl,
  openApp,
  openDrawerLocator,
  openMobileDrawer,
  primaryNavLabels,
} from "./support/ui";

test.describe("final five-nav primary navigation — desktop", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Desktop sidebar sweep runs on desktop-chromium only"
  );

  test("expanded sidebar and collapsed rail expose only the five destinations in order", async ({
    page,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    await openApp(page);

    const aside = page.getByRole("complementary", { name: "Sessions" });
    await expect(aside).toBeVisible();
    const collapseBtn = page.getByRole("button", { name: "Collapse sidebar" });
    await expect(collapseBtn).toBeVisible({ timeout: 30_000 });

    // Expanded list: canonical five in order, no retired destinations or Sessions item.
    expect(await primaryNavLabels(aside)).toEqual([...PRIMARY_DESTINATIONS]);
    for (const label of PRIMARY_DESTINATIONS) {
      const control = destinationControl(aside, label).first();
      await expect(control).toBeVisible();
      const tabIndex = await control.evaluate(
        (el) => (el as HTMLElement).tabIndex
      );
      expect(tabIndex).not.toBe(-1);
      expect(
        await destinationControl(aside, label).count()
      ).toBeGreaterThanOrEqual(1);
    }
    for (const excluded of EXCLUDED_DESTINATIONS) {
      expect(
        await aside.getByRole("button", { name: excluded, exact: true }).count()
      ).toBe(0);
      expect(
        await aside.getByRole("link", { name: excluded, exact: true }).count()
      ).toBe(0);
    }

    // Also sweep all <nav> landmarks on the page for excluded destinations.
    for (const nav of await page.locator("nav").all()) {
      for (const excluded of EXCLUDED_DESTINATIONS) {
        await expect(
          nav.getByRole("button", { name: excluded, exact: true })
        ).toHaveCount(0);
        await expect(
          nav.getByRole("link", { name: excluded, exact: true })
        ).toHaveCount(0);
      }
    }

    // Collapse to the icon rail: every icon destination keeps its accessible name.
    await collapseBtn.click();
    const expandBtn = page.getByRole("button", { name: "Expand sidebar" });
    await expect(expandBtn).toBeVisible();

    expect(await primaryNavLabels(aside)).toEqual([...PRIMARY_DESTINATIONS]);
    for (const label of PRIMARY_DESTINATIONS) {
      const iconBtn = aside.getByRole("button", {
        name: label,
        exact: true,
      });
      await expect(iconBtn).toBeVisible();
      await expect(iconBtn).toHaveAttribute("aria-label", label);
    }
    for (const excluded of EXCLUDED_DESTINATIONS) {
      await expect(
        aside.getByRole("button", { name: excluded, exact: true })
      ).toHaveCount(0);
    }
  });
});

test.describe("final five-nav primary navigation — mobile drawer", () => {
  test.skip(
    ({ isMobile }) => !isMobile,
    "Mobile drawer sweep runs on Android-sized Chromium project"
  );

  test("open drawer exposes exactly the five destinations across close/reopen and omits excluded ones", async ({
    page,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    await openApp(page);

    // Drawer starts closed on a phone.
    await expect
      .poll(() => openDrawerLocator(page).count(), { timeout: 20_000 })
      .toBe(0);

    const firstDrawer = await openMobileDrawer(page);
    expect(await primaryNavLabels(firstDrawer)).toEqual([
      ...PRIMARY_DESTINATIONS,
    ]);
    for (const label of PRIMARY_DESTINATIONS) {
      const controls = destinationControl(firstDrawer, label);
      await expect(controls.first()).toBeVisible();
      expect(await controls.count()).toBe(1);
    }
    for (const excluded of EXCLUDED_DESTINATIONS) {
      await expect(
        firstDrawer.getByRole("button", { name: excluded, exact: true })
      ).toHaveCount(0);
      await expect(
        firstDrawer.getByRole("link", { name: excluded, exact: true })
      ).toHaveCount(0);
    }

    // Close via the drawer close control (also checks close chrome is not tallied).
    const closeBtn = firstDrawer
      .getByRole("button", {
        name: /^(close sidebar|close menu|close drawer|collapse sidebar)$/i,
      })
      .first();
    await closeBtn.click();
    await expect
      .poll(() => openDrawerLocator(page).count(), { timeout: 10_000 })
      .toBe(0);

    // Reopen: same five destinations, no newly surfaced fleet/workspace items.
    const secondDrawer = await openMobileDrawer(page);
    expect(await primaryNavLabels(secondDrawer)).toEqual([
      ...PRIMARY_DESTINATIONS,
    ]);
    await page.keyboard.press("Escape");
  });

  test("mobile drawer modal semantics, focus moves inside, and focus returns to trigger on Close and Escape", async ({
    page,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    await openApp(page);

    const trigger = page
      .getByRole("button", { name: /^open sessions sidebar$/i })
      .first();
    await expect(trigger).toBeVisible({ timeout: 30_000 });

    // 1) Pointer-open via focused trigger -> modal dialog, focus inside -> Close
    // control returns focus to trigger.
    await trigger.focus();
    await expect(trigger).toBeFocused();
    await trigger.click();

    const dialog = page.locator('[role="dialog"][aria-modal="true"]:visible');
    await expect(dialog).toHaveCount(1, { timeout: 10_000 });
    await expect(dialog).toHaveAttribute("role", "dialog");
    await expect(dialog).toHaveAttribute("aria-modal", "true");

    // Focus must be inside on open (or enter on first Tab from trigger).
    if (!(await dialog.evaluate((el) => el.contains(document.activeElement)))) {
      await page.keyboard.press("Tab");
    }
    await expect
      .poll(() => dialog.evaluate((el) => el.contains(document.activeElement)))
      .toBe(true);

    // Focus stays trapped inside across a full Tab cycle.
    const focusableCount = await dialog.evaluate(
      (el) =>
        Array.from(
          el.querySelectorAll<HTMLElement>(
            'button:not([disabled]), a[href], input:not([disabled]), [tabindex]:not([tabindex="-1"])'
          )
        ).filter((node) => !node.closest("[inert]")).length
    );
    for (let i = 0; i < Math.min(focusableCount + 2, 30); i++) {
      await page.keyboard.press("Tab");
      expect(
        await dialog.evaluate((el) => el.contains(document.activeElement))
      ).toBe(true);
    }

    // Close via the accessible Close button -> focus returns to trigger.
    const closeBtn = dialog
      .getByRole("button", {
        name: /^(close sidebar|close menu|close drawer|close navigation|close|collapse sidebar)$/i,
      })
      .first();
    await expect(closeBtn).toBeVisible();
    await closeBtn.click();
    await expect(openDrawerLocator(page)).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // 2) Keyboard-open from trigger via Enter -> Escape -> focus returns to trigger.
    await trigger.focus();
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    const dialog2 = page
      .locator('[role="dialog"][aria-modal="true"]')
      .filter({ visible: true });
    await expect(dialog2).toHaveCount(1, { timeout: 10_000 });
    await expect
      .poll(() => dialog2.evaluate((el) => el.contains(document.activeElement)))
      .toBe(true);

    await page.keyboard.press("Escape");
    await expect(openDrawerLocator(page)).toHaveCount(0);
    await expect(trigger).toBeFocused();

    // Drawer stays closed (inert / not an open modal surface).
    await expect.poll(() => openDrawerLocator(page).count()).toBe(0);
  });
});
