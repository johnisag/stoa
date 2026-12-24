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

// A NEW or EMPTY workspace (nothing saved) opens on a blank terminal; a
// returning operator's saved pane layout is restored UNCHANGED — never yanked
// away from live terminals. My Stoa (the old "ask" view) is gone: a persisted
// ask tab sanitizes to a plain terminal tab, never a blank pane.
describe("default view", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it("a new workspace seeds a blank terminal tab as its active tab", () => {
    const state = createInitialPaneState();
    const [pane] = Object.values(state.panes);
    expect(pane.tabs).toHaveLength(1);
    expect(pane.tabs[0]?.view).toBe("terminal");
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
        p.tabs.some((t) => t.view !== "terminal")
      )
    ).toBe(false);
  });

  it("nothing saved (loadPaneState null) leaves the blank-terminal seed standing", () => {
    expect(loadPaneState()).toBeNull();
    const [pane] = Object.values(createInitialPaneState().panes);
    expect(pane.tabs[0]?.view).toBe("terminal");
  });

  it("a legacy persisted 'ask' (My Stoa) tab sanitizes to a plain terminal tab", () => {
    const paneId = generatePaneId();
    const saved: PaneState = {
      layout: { type: "leaf", paneId },
      focusedPaneId: paneId,
      panes: {
        [paneId]: {
          tabs: [
            {
              id: "ask-tab",
              sessionId: "stamped",
              attachedTmux: "stamped-x",
              view: "ask" as never,
            },
          ],
          activeTabId: "ask-tab",
        },
      },
    };
    savePaneState(saved);
    const loaded = loadPaneState();
    expect(loaded).not.toBeNull();
    expect(loaded!.panes[paneId].tabs).toEqual([
      {
        id: "ask-tab",
        sessionId: null,
        attachedTmux: null,
        view: "terminal",
      },
    ]);
  });

  it("a legacy persisted 'best-of-n' tab sanitizes to a plain terminal tab", () => {
    const paneId = generatePaneId();
    const saved: PaneState = {
      layout: { type: "leaf", paneId },
      focusedPaneId: paneId,
      panes: {
        [paneId]: {
          tabs: [
            {
              id: "bon-tab",
              sessionId: "stamped",
              attachedTmux: "stamped-x",
              view: "best-of-n" as never,
            },
          ],
          activeTabId: "bon-tab",
        },
      },
    };
    savePaneState(saved);
    const loaded = loadPaneState();
    expect(loaded).not.toBeNull();
    expect(loaded!.panes[paneId].tabs).toEqual([
      {
        id: "bon-tab",
        sessionId: null,
        attachedTmux: null,
        view: "terminal",
      },
    ]);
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
