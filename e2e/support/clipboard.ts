import { expect, type BrowserContext, type Page } from "@playwright/test";

/**
 * Clipboard support fixture: grants clipboard-read/write to the browser context
 * (Chromium) and provides read/write helpers operating on the real browser
 * clipboard (not DOM mocks).
 */
export class ClipboardHelper {
  constructor(
    private readonly context: BrowserContext,
    private readonly page: Page
  ) {}

  async grant(): Promise<void> {
    await this.context.grantPermissions(["clipboard-read", "clipboard-write"]);
  }

  async writeText(text: string): Promise<void> {
    await this.page.bringToFront();
    await expect
      .poll(
        async () => {
          try {
            await this.page.evaluate(
              (value) => navigator.clipboard.writeText(value),
              text
            );
            return true;
          } catch {
            return false;
          }
        },
        { timeout: 15_000 }
      )
      .toBe(true);
  }

  async readText(): Promise<string> {
    return this.page.evaluate(() => navigator.clipboard.readText());
  }

  async expectTextContains(fragment: string): Promise<string> {
    let value = "";
    await expect
      .poll(
        async () => {
          try {
            value = await this.readText();
            return value.includes(fragment);
          } catch {
            return false;
          }
        },
        { timeout: 15_000 }
      )
      .toBe(true);
    return value;
  }
}
