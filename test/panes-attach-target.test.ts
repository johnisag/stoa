import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import {
  activeTabTerminal,
  attachSessionToTab,
  findSessionTab,
  type PaneData,
  type PaneState,
  type TabData,
} from "@/lib/panes";

const tab = (id: string, extra: Partial<TabData> = {}): TabData => ({
  id,
  sessionId: null,
  attachedTmux: null,
  view: "terminal",
  ...extra,
});

describe("activeTabTerminal — never borrows another tab's terminal", () => {
  // tab-a runs agent A (hidden); the pane's active tab is a Live Wall view.
  const terminals = new Map([["p1:tab-a", "terminal-of-agent-A"]]);

  it("returns nothing for a view tab, even when other terminals exist", () => {
    expect(
      activeTabTerminal("p1", tab("tab-v", { view: "live-wall" }), terminals)
    ).toBeUndefined();
  });

  it("returns nothing for an unmounted terminal tab instead of a fallback", () => {
    expect(activeTabTerminal("p1", tab("tab-new"), terminals)).toBeUndefined();
    expect(activeTabTerminal("p2", tab("tab-a"), terminals)).toBeUndefined();
    expect(activeTabTerminal("p1", null, terminals)).toBeUndefined();
  });

  it("returns the active terminal tab's own terminal (legacy view-less tabs too)", () => {
    expect(activeTabTerminal("p1", tab("tab-a"), terminals)).toBe(
      "terminal-of-agent-A"
    );
    expect(
      activeTabTerminal("p1", tab("tab-a", { view: undefined }), terminals)
    ).toBe("terminal-of-agent-A");
  });
});

describe("findSessionTab", () => {
  const pane: PaneData = {
    activeTabId: "tab-v",
    tabs: [
      // A view tab stamped with a session by the old bug must not count.
      tab("tab-v", { view: "ask", sessionId: "s1" }),
      tab("tab-a", { sessionId: "s1", attachedTmux: "stoa-s1" }),
    ],
  };

  it("finds the terminal tab already showing the session", () => {
    expect(findSessionTab(pane, "s1")?.id).toBe("tab-a");
  });

  it("finds nothing for another session or a missing pane", () => {
    expect(findSessionTab(pane, "s2")).toBeUndefined();
    expect(findSessionTab(undefined, "s1")).toBeUndefined();
  });
});

describe("attachSessionToTab", () => {
  const state = (): PaneState => ({
    layout: { type: "leaf", paneId: "p1" },
    focusedPaneId: "p1",
    panes: {
      p1: {
        activeTabId: "tab-v",
        tabs: [tab("tab-a"), tab("tab-v", { view: "live-wall" })],
      },
    },
  });

  it("stamps the tab whose terminal ran the attach, not the active tab", () => {
    const next = attachSessionToTab(state(), "p1", "tab-a", "s2", "stoa-s2");
    expect(next.panes.p1.tabs).toEqual([
      tab("tab-a", { sessionId: "s2", attachedTmux: "stoa-s2" }),
      tab("tab-v", { view: "live-wall" }),
    ]);
  });

  it("is a no-op when the tab or pane disappeared mid-attach", () => {
    const before = state();
    expect(attachSessionToTab(before, "p1", "gone", "s2", "x")).toBe(before);
    expect(attachSessionToTab(before, "p9", "tab-a", "s2", "x")).toBe(before);
  });
});

describe("attachToSession wiring (app/page.tsx)", () => {
  const page = readFileSync(join(process.cwd(), "app", "page.tsx"), "utf8");

  it("has no 'first available terminal' fallback left", () => {
    expect(page).not.toContain("terminalRefs.current.entries().next()");
    expect(page).not.toContain("getTerminalWithFallback");
    expect(page).toContain("activeTabTerminal(");
  });
});
