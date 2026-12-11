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

  it("renders a hidden view tab only if it should stay mounted (both layouts)", () => {
    const src = source("components", "Pane", "index.tsx");
    const gate = squash(
      "(isActive || keepViewMountedWhenHidden(tab.view)) && renderPaneView(tab)"
    );
    expect(src.split(gate).length - 1).toBe(2);
    expect(src.split(squash("renderPaneView(tab)")).length - 1).toBe(2);
  });

  it("maps each phone Fleet-menu handler to its own view", () => {
    const page = source("app", "page.tsx");
    for (const [prop, view] of [
      ["onDispatchClick", "dispatch"],
      ["onVerdictInboxClick", "verdict-inbox"],
      ["onFleetBoardClick", "fleet-board"],
      ["onAskStoaClick", "ask"],
      ["onFleetManagementClick", "fleet-management"],
      ["onLiveWallClick", "live-wall"],
      ["onAgentMonitorClick", "agent-monitor"],
      ["onInsightClick", "analytics"],
      ["onActivityClick", "activity"],
    ]) {
      expect(page).toContain(
        squash(`${prop}={() => addViewTab(paneId, "${view}")}`)
      );
    }
    expect(page).toContain(
      squash("onQuickSwitchClick={() => setShowQuickSwitcher(true)}")
    );
  });

  it("unregisters every tab's terminal when the pane unmounts", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash(
        "for (const tabId of tabIdsRef.current) { onRegisterTerminal(paneId, tabId, null); }"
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
