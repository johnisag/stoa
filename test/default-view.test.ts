// @vitest-environment jsdom
import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it, beforeEach } from "vitest";
import {
  createInitialPaneState,
  createPaneData,
  savePaneState,
  loadPaneState,
  generatePaneId,
  type PaneState,
} from "@/lib/panes";

// V3 §3.1: a NEW or EMPTY workspace (nothing saved) opens on My Stoa; a
// returning operator's saved pane layout is restored UNCHANGED — never yanked
// away from live terminals.
describe("default view", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("a new workspace seeds My Stoa (the 'ask' view) as its active tab", () => {
    const state = createInitialPaneState();
    const [pane] = Object.values(state.panes);
    expect(pane.tabs).toHaveLength(1);
    expect(pane.tabs[0]?.view).toBe("ask");
    expect(pane.tabs[0]?.sessionId).toBeNull();
    expect(pane.activeTabId).toBe(pane.tabs[0]?.id);
  });

  it("a returning workspace's saved layout restores unchanged", () => {
    // A saved layout from before V3: one pane, one TERMINAL tab attached to a
    // session — exactly what hydration must bring back.
    const paneId = generatePaneId();
    const tab = createPaneData().tabs[0]!;
    const saved: PaneState = {
      layout: { type: "leaf", paneId },
      focusedPaneId: paneId,
      panes: {
        [paneId]: {
          tabs: [{ ...tab, sessionId: "live-1", attachedTmux: "stoa-live-1" }],
          activeTabId: tab.id,
        },
      },
    };
    savePaneState(saved);
    const loaded = loadPaneState();
    expect(loaded).not.toBeNull();
    const restoredPane = loaded!.panes[paneId];
    expect(restoredPane.tabs[0]?.view).toBe("terminal");
    expect(restoredPane.tabs[0]?.sessionId).toBe("live-1");
    // The seed never leaks a view tab into a restored layout.
    expect(
      Object.values(loaded!.panes).some((p) =>
        p.tabs.some((t) => t.view === "ask")
      )
    ).toBe(false);
  });

  it("nothing saved (loadPaneState null) leaves the My Stoa seed standing", () => {
    expect(loadPaneState()).toBeNull();
    expect(
      Object.values(createInitialPaneState().panes).some((p) =>
        p.tabs.some((t) => t.view === "ask")
      )
    ).toBe(true);
  });

  it("PaneContext takes the default from createInitialPaneState (no second seed)", () => {
    // The hydration contract: the initial useState IS lib/panes' seed, so a
    // saved layout (read in the hydration effect) simply replaces it.
    const src = readFileSync(
      join(process.cwd(), "contexts", "PaneContext.tsx"),
      "utf8"
    ).replace(/\s+/g, "");
    expect(src).toContain("useState<PaneState>(createInitialPaneState)");
  });
});
