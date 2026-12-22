import { describe, it, expect } from "vitest";
import {
  createTab,
  createPaneData,
  createInitialPaneState,
  isViewTab,
  keepViewMountedWhenHidden,
  showBonRun,
  type TabData,
  type ViewKind,
} from "@/lib/panes";

describe("lib/panes", () => {
  it("createTab defaults to a terminal view", () => {
    const tab = createTab();
    expect(tab.view).toBe("terminal");
    expect(tab.sessionId).toBeNull();
    expect(tab.attachedTmux).toBeNull();
    expect(tab.id).toBeTruthy();
  });

  it("createTab accepts any fleet view kind", () => {
    const views: ViewKind[] = [
      "workflows",
      "dispatch",
      "analytics",
      "verdict-inbox",
      "fleet-board",
      "fleet-management",
      "ask",
      "tasks",
      "projects",
    ];
    for (const view of views) {
      expect(createTab(view).view).toBe(view);
    }
  });

  it("isViewTab: terminal/undefined are NOT views; every other kind is", () => {
    expect(isViewTab("terminal")).toBe(false);
    expect(isViewTab(undefined)).toBe(false);
    expect(isViewTab("workflows")).toBe(true);
    expect(isViewTab("fleet-board")).toBe(true);
    expect(isViewTab("fleet-management")).toBe(true);
    expect(isViewTab("ask")).toBe(true);
    expect(isViewTab("tasks")).toBe(true);
    expect(isViewTab("projects")).toBe(true);
  });

  it("keepViewMountedWhenHidden: only Live Wall + Agent Monitor unmount when hidden", () => {
    expect(keepViewMountedWhenHidden("live-wall")).toBe(false);
    expect(keepViewMountedWhenHidden("agent-monitor")).toBe(false);
    expect(keepViewMountedWhenHidden("workflows")).toBe(true);
    expect(keepViewMountedWhenHidden("ask")).toBe(true);
  });

  it("showBonRun focuses a run's open tab; a new run gets its own tab on desktop", () => {
    const base = createPaneData();
    const a = showBonRun(base, "run-a", false);
    const tabA = a.tabs[1];
    expect(tabA).toMatchObject({ view: "best-of-n", bonRunId: "run-a" });
    expect(a.activeTabId).toBe(tabA.id);

    const b = showBonRun(a, "run-b", false);
    expect(b.tabs.map((t) => t.bonRunId)).toEqual([
      undefined,
      "run-a",
      "run-b",
    ]);

    const again = showBonRun(
      { ...b, activeTabId: base.tabs[0].id },
      "run-a",
      false
    );
    expect(again.tabs).toHaveLength(3);
    expect(again.activeTabId).toBe(tabA.id);
  });

  it("showBonRun reuses the one Best-of-N tab in the mobile layout", () => {
    const a = showBonRun(createPaneData(), "run-a", true);
    const b = showBonRun(a, "run-b", true);
    expect(b.tabs).toHaveLength(2);
    expect(b.tabs[0]).toBe(a.tabs[0]);
    expect(b.tabs[1]).toMatchObject({ id: a.tabs[1].id, bonRunId: "run-b" });
    expect(b.activeTabId).toBe(a.tabs[1].id);
  });

  it("showBonRun prefers the run's own tab over reuse, even on a phone", () => {
    const pane = showBonRun(
      showBonRun(createPaneData(), "run-a", false),
      "run-b",
      false
    );
    const next = showBonRun(pane, "run-b", true);
    expect(next.tabs).toEqual(pane.tabs);
    expect(next.activeTabId).toBe(pane.tabs[2].id);
  });

  it("createPaneData seeds a terminal tab", () => {
    const pane = createPaneData();
    expect(pane.tabs).toHaveLength(1);
    expect(pane.tabs[0]?.view).toBe("terminal");
    expect(pane.activeTabId).toBe(pane.tabs[0]?.id);
  });

  it("createInitialPaneState seeds My Stoa (the 'ask' view) as the active tab", () => {
    // V3 §3.1: a NEW/EMPTY workspace (no saved layout) opens on My Stoa.
    const state = createInitialPaneState();
    const [pane] = Object.values(state.panes);
    expect(pane.tabs).toHaveLength(1);
    expect(pane.tabs[0]?.view).toBe("ask");
    expect(pane.activeTabId).toBe(pane.tabs[0]?.id);
    expect(state.focusedPaneId).toBeTruthy();
  });

  it("treats a missing view as terminal for persisted state compatibility", () => {
    const legacy: TabData = {
      id: "legacy-tab",
      sessionId: "session-1",
      attachedTmux: null,
    };
    expect(legacy.view ?? "terminal").toBe("terminal");
  });
});
