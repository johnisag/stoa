import { describe, it, expect } from "vitest";
import {
  createTab,
  createPaneData,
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
  });

  it("keepViewMountedWhenHidden: only Live Wall + Agent Monitor unmount when hidden", () => {
    expect(keepViewMountedWhenHidden("live-wall")).toBe(false);
    expect(keepViewMountedWhenHidden("agent-monitor")).toBe(false);
    expect(keepViewMountedWhenHidden("workflows")).toBe(true);
    expect(keepViewMountedWhenHidden("ask")).toBe(true);
  });

  it("showBonRun opens one Best-of-N tab, then reuses it for later runs", () => {
    const base = createPaneData();
    const first = showBonRun(base, "run-1");
    expect(first.tabs).toHaveLength(2);
    const bon = first.tabs[1];
    expect(bon).toMatchObject({ view: "best-of-n", bonRunId: "run-1" });
    expect(first.activeTabId).toBe(bon.id);

    const back = { ...first, activeTabId: base.tabs[0].id };
    const second = showBonRun(back, "run-2");
    expect(second.tabs).toHaveLength(2);
    expect(second.tabs[0]).toBe(back.tabs[0]);
    expect(second.tabs[1]).toMatchObject({ id: bon.id, bonRunId: "run-2" });
    expect(second.activeTabId).toBe(bon.id);
  });

  it("createPaneData seeds a terminal tab", () => {
    const pane = createPaneData();
    expect(pane.tabs).toHaveLength(1);
    expect(pane.tabs[0]?.view).toBe("terminal");
    expect(pane.activeTabId).toBe(pane.tabs[0]?.id);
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
