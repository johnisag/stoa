import { describe, it, expect } from "vitest";
import {
  createTab,
  createPaneData,
  createInitialPaneState,
  isViewTab,
  keepViewMountedWhenHidden,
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
    expect(isViewTab("tasks")).toBe(true);
    expect(isViewTab("projects")).toBe(true);
  });

  it("keepViewMountedWhenHidden: only Live Wall + Agent Monitor unmount when hidden", () => {
    expect(keepViewMountedWhenHidden("live-wall")).toBe(false);
    expect(keepViewMountedWhenHidden("agent-monitor")).toBe(false);
    expect(keepViewMountedWhenHidden("workflows")).toBe(true);
    expect(keepViewMountedWhenHidden("tasks")).toBe(true);
  });

  it("createPaneData seeds a terminal tab", () => {
    const pane = createPaneData();
    expect(pane.tabs).toHaveLength(1);
    expect(pane.tabs[0]?.view).toBe("terminal");
    expect(pane.activeTabId).toBe(pane.tabs[0]?.id);
  });

  it("createInitialPaneState seeds a blank terminal tab as the active tab", () => {
    // A NEW/EMPTY workspace (no saved layout) opens on a blank terminal.
    const state = createInitialPaneState();
    const [pane] = Object.values(state.panes);
    expect(pane.tabs).toHaveLength(1);
    expect(pane.tabs[0]?.view).toBe("terminal");
    expect(pane.activeTabId).toBe(pane.tabs[0]?.id);
    expect(state.focusedPaneId).toBeTruthy();
  });
});
