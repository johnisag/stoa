import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

// Source contracts for two pieces of UI wiring that live inside large
// components (Pane, HomeContent) with no mounted test harness.
const read = (...parts: string[]) =>
  readFileSync(join(process.cwd(), ...parts), "utf8");

describe("pane UI wiring", () => {
  it("hides terminal-only actions on view tabs (no terminal ref there)", () => {
    const pane = read("components", "Pane", "index.tsx");
    const prop = pane.match(/showTerminalActions=\{([\s\S]*?)\}\s*\n/);
    expect(prop?.[1]).toContain("!isViewTab(activeTab.view)");
  });

  it("gates the split-pane chord on canSplit (no hidden split on mobile)", () => {
    const page = read("app", "page.tsx");
    expect(page).toMatch(
      /action === "split-pane"\) \{\s*if \(canSplit\) splitHorizontal\(focusedPaneId\);/
    );
  });
});
