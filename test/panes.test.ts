import { describe, it, expect } from "vitest";
import {
  VIEW_KINDS,
  createTab,
  createPaneData,
  createInitialPaneState,
  isViewKind,
  sanitizeViewKind,
  isViewTab,
  keepViewMountedWhenHidden,
  type ViewKind,
} from "@/lib/panes";

const NON_TERMINAL_VIEWS: ViewKind[] = [
  "projects",
  "tasks",
  "search",
  "files",
  "git",
];

describe("lib/panes", () => {
  it("createTab defaults to a terminal view", () => {
    const tab = createTab();
    expect(tab.view).toBe("terminal");
    expect(tab.sessionId).toBeNull();
    expect(tab.attachedTmux).toBeNull();
    expect(tab.id).toBeTruthy();
  });

  it("VIEW_KINDS is exactly the six internal view IDs", () => {
    expect([...VIEW_KINDS]).toEqual([
      "terminal",
      "projects",
      "tasks",
      "search",
      "files",
      "git",
    ]);
    for (const view of VIEW_KINDS) expect(isViewKind(view)).toBe(true);
  });

  it("createTab accepts any of the six view kinds", () => {
    const views: ViewKind[] = [
      "terminal",
      "projects",
      "tasks",
      "search",
      "files",
      "git",
    ];
    for (const view of views) {
      expect(createTab(view).view).toBe(view);
    }
  });

  it("excluded fleet/legacy view kinds are rejected and sanitize to terminal", () => {
    for (const legacy of [
      "workflows",
      "dispatch",
      "analytics",
      "verdict-inbox",
      "fleet-board",
      "fleet-management",
      "live-wall",
      "agent-monitor",
      "activity",
    ]) {
      expect(isViewKind(legacy)).toBe(false);
      expect(sanitizeViewKind(legacy)).toBe("terminal");
    }
  });

  it("isViewTab: terminal/undefined are NOT views; the five other kinds are", () => {
    expect(isViewTab("terminal")).toBe(false);
    expect(isViewTab(undefined)).toBe(false);
    for (const view of NON_TERMINAL_VIEWS) {
      expect(isViewTab(view)).toBe(true);
    }
  });

  it("keepViewMountedWhenHidden: view tabs stay mounted when hidden; terminals are not view tabs", () => {
    expect(keepViewMountedWhenHidden("terminal")).toBe(false);
    expect(keepViewMountedWhenHidden(undefined)).toBe(false);
    for (const view of NON_TERMINAL_VIEWS) {
      expect(keepViewMountedWhenHidden(view)).toBe(true);
    }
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
