import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

// Source contracts for two pieces of UI wiring that live inside large
// components (Pane, HomeContent) with no mounted test harness. All whitespace is
// stripped so prettier reflow can't break them; the full boolean expression is
// matched so a weakened gate (e.g. && → ||) fails.
const squash = (code: string) => code.replace(/\s+/g, "");
const source = (...parts: string[]) =>
  squash(readFileSync(join(process.cwd(), ...parts), "utf8"));

describe("pane UI wiring", () => {
  it("hides terminal-only actions on view tabs (no terminal ref there)", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash(
        'showTerminalActions={viewMode === "terminal" && !!activeTab && !isViewTab(activeTab.view)}'
      )
    );
  });

  it("gates the split-pane chord on canSplit (no hidden split on mobile)", () => {
    expect(source("app", "page.tsx")).toContain(
      squash(
        'else if (action === "split-pane" && canSplit) splitHorizontal(focusedPaneId);'
      )
    );
  });
});
