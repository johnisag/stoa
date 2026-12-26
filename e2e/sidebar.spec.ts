import { test, expect, assertIsolatedConfig } from "./fixtures/test";
import { openApp } from "./support/ui";

function modBKey(): string {
  return process.platform === "darwin" ? "Meta+b" : "Control+b";
}

async function sidebarWidth(asideLocator: import("@playwright/test").Locator) {
  const box = await asideLocator.boundingBox();
  return box ? box.width : 0;
}

test.describe("desktop sidebar collapse/expand persistence", () => {
  test.skip(
    ({ isMobile }) => Boolean(isMobile),
    "Desktop sidebar persistence runs on desktop-chromium only"
  );

  test("collapse and expand buttons persist across full page reloads and update accessible toggles", async ({
    page,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    await openApp(page);

    const aside = page.getByRole("complementary", { name: "Sessions" });
    const collapseBtn = page.getByRole("button", { name: "Collapse sidebar" });
    const expandBtn = page.getByRole("button", { name: "Expand sidebar" });

    await expect(collapseBtn).toBeVisible({ timeout: 30_000 });
    await expect.poll(() => sidebarWidth(aside)).toBeGreaterThan(150);

    // Collapse -> icon rail (48px wide in the design tokens; assert < 100).
    await collapseBtn.click();
    await expect(expandBtn).toBeVisible();
    await expect
      .poll(() => sidebarWidth(aside), { timeout: 10_000 })
      .toBeLessThan(100);

    // Reload: collapsed state and icon rail toggle restored.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(expandBtn).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => sidebarWidth(aside)).toBeLessThan(100);
    await expect(collapseBtn).toHaveCount(0);

    // Expand -> full sidebar restored; reload keeps it expanded.
    await expandBtn.click();
    await expect(collapseBtn).toBeVisible();
    await expect.poll(() => sidebarWidth(aside)).toBeGreaterThan(150);

    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(collapseBtn).toBeVisible({ timeout: 60_000 });
    await expect.poll(() => sidebarWidth(aside)).toBeGreaterThan(150);
  });

  test("Mod+B toggles and persists collapse outside the terminal and never hijacks terminal input", async ({
    page,
    baseURL,
  }) => {
    assertIsolatedConfig(baseURL);
    await openApp(page);

    const aside = page.getByRole("complementary", { name: "Sessions" });
    const collapseBtn = page.getByRole("button", { name: "Collapse sidebar" });
    const expandBtn = page.getByRole("button", { name: "Expand sidebar" });
    await expect(collapseBtn).toBeVisible({ timeout: 30_000 });

    // Focus app chrome outside inputs and terminal.
    await page
      .getByRole("button", { name: "New session", exact: true })
      .first()
      .focus();
    await page.keyboard.press(modBKey());
    await expect(expandBtn).toBeVisible();
    await expect.poll(() => sidebarWidth(aside)).toBeLessThan(100);

    // Mod+B collapse is persisted too.
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(expandBtn).toBeVisible({ timeout: 60_000 });

    // Re-expand and verify Mod+B inside xterm does NOT toggle sidebar chrome.
    await expandBtn.click();
    await expect(collapseBtn).toBeVisible();

    const textarea = page.locator(".xterm-helper-textarea:visible").first();
    await textarea.click({ force: true }).catch(() => textarea.focus());
    await textarea.focus();
    await page.keyboard.press(modBKey());

    // Give any mis-wired global handler a moment to fire, then assert unchanged.
    await page.waitForTimeout(400);
    await expect(collapseBtn).toBeVisible();
    await expect(expandBtn).toHaveCount(0);
    await expect.poll(() => sidebarWidth(aside)).toBeGreaterThan(150);
  });
});
