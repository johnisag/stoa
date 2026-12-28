// @vitest-environment jsdom
/**
 * Pane workspace acceptance suite: 1/2/4-pane horizontal + vertical splits,
 * divider resize state, per-pane active sessions, persistent tabs, close paths,
 * the four-pane ceiling, and logical session identity across attach and
 * responsive (desktop <-> phone) rendering.
 *
 * Pure model tests plus mocked-viewport provider/layout tests only — no PTY,
 * tmux, WebSocket, or server process is spawned here.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, useEffect, type ReactNode } from "react";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAX_PANES,
  attachSessionToTab,
  attachTarget,
  closePane,
  countPanes,
  createInitialPaneState,
  finishAttach,
  getAllPaneIds,
  loadPaneState,
  savePaneState,
  splitPane,
  startAttach,
  viewOpenTarget,
  type PaneData,
  type PaneLayout,
  type PaneLayoutSplit,
  type PaneState,
  type TabData,
} from "@/lib/panes";
import { PaneProvider, usePanes } from "@/contexts/PaneContext";
import { PaneLayout as PaneLayoutView } from "@/components/PaneLayout";
import { backendKeyForSession, sessionKey } from "@/lib/providers/registry";

const STORAGE_KEY = "stoa-pane-state";

const viewport = vi.hoisted(() => ({
  isMobile: false,
  isHydrated: true,
}));

vi.mock("@/hooks/useViewport", () => ({
  useViewport: () => ({
    isMobile: viewport.isMobile,
    isDesktop: !viewport.isMobile,
    isHydrated: viewport.isHydrated,
  }),
}));

type Direction = "horizontal" | "vertical";
type PanesApi = ReturnType<typeof usePanes>;

const makeTab = (id: string, extra: Partial<TabData> = {}): TabData => ({
  id,
  sessionId: null,
  attachedTmux: null,
  view: "terminal",
  ...extra,
});

const makePane = (
  paneId: string,
  sessionId: string | null = null
): PaneData => {
  const tab = makeTab(`${paneId}-tab-1`, {
    sessionId,
    attachedTmux: sessionId ? `tmux-${sessionId}` : null,
  });
  return { tabs: [tab], activeTabId: tab.id };
};

const leaf = (paneId: string): PaneLayout => ({ type: "leaf", paneId });

const horizontalPair = (
  leftId: string,
  rightId: string,
  sizes = [50, 50],
  direction: Direction = "horizontal"
): PaneLayoutSplit => ({
  type: "split",
  direction,
  children: [leaf(leftId), leaf(rightId)],
  sizes,
});

function baseState(): PaneState {
  return {
    layout: leaf("p1"),
    focusedPaneId: "p1",
    panes: {
      p1: {
        tabs: [
          makeTab("p1-main", {
            sessionId: "s-one",
            attachedTmux: "tmux-s-one",
          }),
          makeTab("p1-side", {
            sessionId: "s-side",
            attachedTmux: "tmux-s-side",
          }),
        ],
        activeTabId: "p1-main",
      },
    },
  };
}

function collectSplits(layout: PaneLayout): PaneLayoutSplit[] {
  if (layout.type === "leaf") return [];
  return [layout, ...layout.children.flatMap((child) => collectSplits(child))];
}

function expectConsistentLayout(state: PaneState): void {
  const leaves = getAllPaneIds(state.layout);
  expect(leaves).toHaveLength(countPanes(state.layout));
  expect(new Set(leaves).size).toBe(leaves.length);
  expect(leaves.length).toBeLessThanOrEqual(MAX_PANES);
  expect(new Set(Object.keys(state.panes))).toEqual(new Set(leaves));
  expect(leaves).toContain(state.focusedPaneId);

  for (const paneId of leaves) {
    const pane = state.panes[paneId];
    expect(pane.tabs.length).toBeGreaterThan(0);
    expect(new Set(pane.tabs.map((tab) => tab.id)).size).toBe(pane.tabs.length);
    expect(pane.tabs.some((tab) => tab.id === pane.activeTabId)).toBe(true);
  }

  for (const split of collectSplits(state.layout)) {
    expect(split.children.length).toBeGreaterThanOrEqual(2);
    expect(split.sizes).toHaveLength(split.children.length);
    expect(split.sizes.reduce((sum, size) => sum + size, 0)).toBeCloseTo(
      100,
      5
    );
  }
}

function splitOnce(
  state: PaneState,
  paneId: string,
  direction: Direction
): { state: PaneState; addedPaneId: string } {
  const before = new Set(getAllPaneIds(state.layout));
  const next = splitPane(state, paneId, direction);
  expect(next).not.toBeNull();
  const added = getAllPaneIds(next!.layout).filter((id) => !before.has(id));
  expect(added).toHaveLength(1);
  expectConsistentLayout(next!);
  return { state: next!, addedPaneId: added[0] };
}

/** Mounts PaneProvider (optionally with the real PaneLayout) and captures usePanes(). */
function mountWorkspace(options: { withLayout?: boolean } = {}) {
  let current: PanesApi | null = null;
  const api = (): PanesApi => {
    if (!current) throw new Error("PaneProvider has not rendered");
    return current;
  };

  function Capture() {
    current = usePanes();
    return null;
  }

  const mountCounts = new Map<string, number>();
  function ProbePane({ paneId }: { paneId: string }) {
    const { getActiveTab } = usePanes();
    const active = getActiveTab(paneId);
    useEffect(() => {
      mountCounts.set(paneId, (mountCounts.get(paneId) ?? 0) + 1);
    }, [paneId]);
    return createElement("div", {
      "data-testid": "rendered-pane",
      "data-pane-id": paneId,
      "data-tab-id": active?.id ?? "",
      "data-session-id": active?.sessionId ?? "",
    });
  }

  const renderPane = (paneId: string): ReactNode =>
    createElement(ProbePane, { key: paneId, paneId });

  const tree = () =>
    createElement(
      PaneProvider,
      null,
      createElement(Capture),
      options.withLayout ? createElement(PaneLayoutView, { renderPane }) : null
    );

  const view = render(tree());
  return {
    api,
    view,
    mountCounts,
    rerender: () => view.rerender(tree()),
  };
}

const renderProbePanes = (container: HTMLElement, visibleOnly = false) =>
  Array.from(
    container.querySelectorAll<HTMLElement>('[data-testid="rendered-pane"]')
  )
    .filter(
      (el) =>
        !visibleOnly || !el.closest("[data-panel]")?.hasAttribute("hidden")
    )
    .map((el) => ({
      paneId: el.getAttribute("data-pane-id"),
      tabId: el.getAttribute("data-tab-id"),
      sessionId: el.getAttribute("data-session-id") || null,
    }));

const readSaved = (): PaneState =>
  JSON.parse(window.localStorage.getItem(STORAGE_KEY)!) as PaneState;

function activeSessionByPane(state: PaneState): Record<string, string | null> {
  return Object.fromEntries(
    Object.entries(state.panes).map(([paneId, pane]) => {
      const active = pane.tabs.find((tab) => tab.id === pane.activeTabId);
      return [paneId, active?.sessionId ?? null];
    })
  );
}

afterEach(() => {
  cleanup();
  viewport.isMobile = false;
  viewport.isHydrated = true;
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("pane splits: 1, 2, and 4 panes in horizontal and vertical layouts", () => {
  it("starts as one leaf with one blank active terminal tab", () => {
    const initial = createInitialPaneState();
    expectConsistentLayout(initial);
    expect(initial.layout).toEqual({
      type: "leaf",
      paneId: initial.focusedPaneId,
    });
    expect(countPanes(initial.layout)).toBe(1);
    const pane = initial.panes[initial.focusedPaneId];
    expect(pane.tabs).toHaveLength(1);
    expect(pane.tabs[0]).toMatchObject({
      sessionId: null,
      attachedTmux: null,
      view: "terminal",
    });
    expect(pane.activeTabId).toBe(pane.tabs[0].id);
  });

  it.each<Direction>(["horizontal", "vertical"])(
    "splits one pane into two %s panes without cloning the existing session",
    (direction) => {
      const before = baseState();
      const { state, addedPaneId } = splitOnce(before, "p1", direction);

      expect(countPanes(state.layout)).toBe(2);
      expect(state.layout).toEqual({
        type: "split",
        direction,
        children: [leaf("p1"), leaf(addedPaneId)],
        sizes: [50, 50],
      });
      expect(state.focusedPaneId).toBe(addedPaneId);
      // The original pane keeps its own tabs, active tab, and logical session.
      expect(state.panes.p1).toEqual(before.panes.p1);
      // The new pane is a fresh blank terminal, never a copy of s-one.
      const added = state.panes[addedPaneId];
      expect(added.tabs).toHaveLength(1);
      expect(added.tabs[0].sessionId).toBeNull();
      expect(added.tabs[0].attachedTmux).toBeNull();
      expect(added.tabs[0].view).toBe("terminal");
    }
  );

  it.each<Direction>(["horizontal", "vertical"])(
    "reaches four unique %s leaves while preserving the original pane's session",
    (direction) => {
      let state = baseState();
      const first = splitOnce(state, "p1", direction);
      state = first.state;
      const second = splitOnce(state, first.addedPaneId, direction);
      state = second.state;
      const third = splitOnce(state, second.addedPaneId, direction);
      state = third.state;

      expect(countPanes(state.layout)).toBe(4);
      expect(MAX_PANES).toBe(4);
      expect(getAllPaneIds(state.layout)).toHaveLength(4);
      expect(
        collectSplits(state.layout).every(
          (split) => split.direction === direction
        )
      ).toBe(true);
      expect(state.panes.p1.tabs.map((tab) => tab.id)).toEqual([
        "p1-main",
        "p1-side",
      ]);
      expect(state.panes.p1.activeTabId).toBe("p1-main");
      const sessions = Object.values(state.panes)
        .flatMap((pane) => pane.tabs)
        .map((tab) => tab.sessionId)
        .filter((id): id is string => id !== null);
      expect(new Set(sessions)).toEqual(new Set(["s-one", "s-side"]));
    }
  );

  it.each([
    ["horizontal", "vertical"],
    ["vertical", "horizontal"],
  ] as const)(
    "builds a mixed 2x2 grid (outer %s, inner %s) with four independent panes",
    (outer, inner) => {
      let state = baseState();
      const first = splitOnce(state, "p1", outer);
      state = first.state;
      const secondLeafId = first.addedPaneId;

      const leftSplit = splitOnce(state, "p1", inner);
      state = leftSplit.state;
      const rightSplit = splitOnce(state, secondLeafId, inner);
      state = rightSplit.state;

      expect(countPanes(state.layout)).toBe(4);
      expect(state.layout.type).toBe("split");
      if (state.layout.type === "split") {
        expect(state.layout.direction).toBe(outer);
        expect(state.layout.children).toHaveLength(2);
        for (const child of state.layout.children) {
          expect(child.type).toBe("split");
          if (child.type === "split") {
            expect(child.direction).toBe(inner);
          }
        }
      }
      expect(state.panes.p1.activeTabId).toBe("p1-main");
      expect(state.panes.p1.tabs[0].sessionId).toBe("s-one");
    }
  );
});

describe("maximum four panes", () => {
  it("pure splitPane refuses a fifth pane in both directions without mutating state", () => {
    let state = splitOnce(baseState(), "p1", "horizontal").state;
    state = splitOnce(state, "p1", "vertical").state;
    state = splitOnce(state, "p1", "vertical").state;
    expect(countPanes(state.layout)).toBe(4);
    const snapshot = JSON.stringify(state);

    expect(splitPane(state, "p1", "horizontal")).toBeNull();
    expect(splitPane(state, "p1", "vertical")).toBeNull();
    expect(JSON.stringify(state)).toBe(snapshot);
  });

  it("context splitHorizontal/splitVertical cap a burst of splits at four and flip canSplit", () => {
    viewport.isMobile = false;
    const h = mountWorkspace({ withLayout: false });
    try {
      expect(h.api().canSplit).toBe(true);
      act(() => {
        for (let i = 0; i < 12; i++) {
          if (i % 2 === 0) h.api().splitHorizontal(h.api().focusedPaneId);
          else h.api().splitVertical(h.api().focusedPaneId);
        }
      });

      expect(countPanes(h.api().state.layout)).toBe(4);
      expect(h.api().canSplit).toBe(false);
      expectConsistentLayout(h.api().state);
      const capped = h.api().state;

      act(() => {
        h.api().splitHorizontal(h.api().focusedPaneId);
        h.api().splitVertical(h.api().focusedPaneId);
      });
      expect(h.api().state).toBe(capped);
      expect(countPanes(h.api().state.layout)).toBe(4);
    } finally {
      h.view.unmount();
    }
  });

  it("reports canSplit=false and canClose=false on a phone even with multiple saved panes", () => {
    viewport.isMobile = true;
    const twoPanes: PaneState = {
      layout: horizontalPair("p1", "p2"),
      focusedPaneId: "p1",
      panes: { p1: makePane("p1", "s1"), p2: makePane("p2", "s2") },
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(twoPanes));
    const h = mountWorkspace({ withLayout: false });
    try {
      expect(countPanes(h.api().state.layout)).toBe(2);
      expect(h.api().canSplit).toBe(false);
      expect(h.api().canClose).toBe(false);
    } finally {
      h.view.unmount();
    }
  });
});

describe("close paths (panes and tabs)", () => {
  it("pure closePane collapses a two-pane split and manages focus by whether the closed pane was focused", () => {
    const two: PaneState = {
      layout: horizontalPair("p1", "p2"),
      focusedPaneId: "p2",
      panes: { p1: makePane("p1", "s1"), p2: makePane("p2", "s2") },
    };

    const closeOther = closePane(two, "p1");
    expect(closeOther).not.toBeNull();
    expect(closeOther!.layout).toEqual(leaf("p2"));
    expect(closeOther!.focusedPaneId).toBe("p2");
    expect(Object.keys(closeOther!.panes)).toEqual(["p2"]);
    expect(closeOther!.panes.p2).toEqual(two.panes.p2);
    expectConsistentLayout(closeOther!);

    const closeFocused = closePane(two, "p2");
    expect(closeFocused).not.toBeNull();
    expect(closeFocused!.layout).toEqual(leaf("p1"));
    expect(closeFocused!.focusedPaneId).toBe("p1");
    expect(closeFocused!.panes.p1.tabs[0].sessionId).toBe("s1");
    expectConsistentLayout(closeFocused!);
  });

  it("pure closePane collapses nested single-child splits, redistributes sizes, and can never close the last pane", () => {
    const four: PaneState = {
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [40, 60],
        children: [
          {
            type: "split",
            direction: "vertical",
            sizes: [50, 50],
            children: [leaf("p1"), leaf("p2")],
          },
          {
            type: "split",
            direction: "vertical",
            sizes: [50, 50],
            children: [leaf("p3"), leaf("p4")],
          },
        ],
      },
      focusedPaneId: "p4",
      panes: {
        p1: makePane("p1", "s1"),
        p2: makePane("p2", "s2"),
        p3: makePane("p3", "s3"),
        p4: makePane("p4", "s4"),
      },
    };
    expectConsistentLayout(four);

    const afterCloseP2 = closePane(four, "p2");
    expect(afterCloseP2).not.toBeNull();
    expect(countPanes(afterCloseP2!.layout)).toBe(3);
    expect(getAllPaneIds(afterCloseP2!.layout)).not.toContain("p2");
    expect(afterCloseP2!.panes.p2).toBeUndefined();
    expect(afterCloseP2!.panes.p1.tabs[0].sessionId).toBe("s1");
    expect(afterCloseP2!.panes.p4.tabs[0].sessionId).toBe("s4");
    expect(afterCloseP2!.focusedPaneId).toBe("p4");
    expectConsistentLayout(afterCloseP2!);

    // Closing a sibling inside a 2-leaf vertical split collapses that inner split.
    expect(getAllPaneIds(afterCloseP2!.layout)).toHaveLength(3);
    const afterCloseP1 = closePane(afterCloseP2!, "p1");
    expect(afterCloseP1).not.toBeNull();
    expectConsistentLayout(afterCloseP1!);
    expect(countPanes(afterCloseP1!.layout)).toBe(2);

    const downToOne =
      closePane(afterCloseP1!, "p3") ?? closePane(afterCloseP1!, "p4");
    expect(downToOne).not.toBeNull();
    expect(countPanes(downToOne!.layout)).toBe(1);
    expectConsistentLayout(downToOne!);
    expect(
      closePane(downToOne!, getAllPaneIds(downToOne!.layout)[0])
    ).toBeNull();
  });

  it("context close() refuses the last pane and keeps canClose aligned on desktop", () => {
    viewport.isMobile = false;
    const h = mountWorkspace({ withLayout: false });
    try {
      expect(h.api().canClose).toBe(false);
      const onlyPaneId = h.api().focusedPaneId;
      act(() => h.api().close(onlyPaneId));
      expect(countPanes(h.api().state.layout)).toBe(1);
      expect(h.api().state.panes[onlyPaneId]).toBeDefined();
      expect(h.api().canClose).toBe(false);

      act(() => h.api().splitHorizontal(onlyPaneId));
      expect(h.api().canClose).toBe(true);
      const survivor = getAllPaneIds(h.api().state.layout).find(
        (id) => id !== onlyPaneId
      )!;
      act(() => h.api().focusPane(survivor));
      act(() => h.api().close(onlyPaneId));

      expect(countPanes(h.api().state.layout)).toBe(1);
      expect(getAllPaneIds(h.api().state.layout)).toEqual([survivor]);
      expect(h.api().focusedPaneId).toBe(survivor);
      expect(h.api().state.panes[onlyPaneId]).toBeUndefined();
      expect(h.api().canClose).toBe(false);
      expect(readSaved().layout).toEqual(leaf(survivor));
    } finally {
      h.view.unmount();
    }
  });

  it("context closeTab replaces the last view/attached tab with a command-line tab, keeps a lone blank terminal tab, preserves other tabs on inactive close, and recovers activeTabId on active close", () => {
    const seeded: PaneState = {
      layout: horizontalPair("p1", "p2"),
      focusedPaneId: "p1",
      panes: {
        p1: {
          tabs: [
            makeTab("a", { sessionId: "sa", attachedTmux: "t-a" }),
            makeTab("b", { sessionId: "sb", attachedTmux: "t-b" }),
            makeTab("c", { view: "projects" }),
          ],
          activeTabId: "b",
        },
        p2: {
          tabs: [makeTab("other-tab", { sessionId: "s-other" })],
          activeTabId: "other-tab",
        },
      },
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(seeded));
    const h = mountWorkspace({ withLayout: false });
    try {
      // Closing an inactive tab leaves the active tab and its session untouched.
      act(() => h.api().closeTab("p1", "a"));
      expect(
        h
          .api()
          .getPaneData("p1")
          .tabs.map((tab) => tab.id)
      ).toEqual(["b", "c"]);
      expect(h.api().getPaneData("p1").activeTabId).toBe("b");
      expect(h.api().getActiveTab("p1")?.sessionId).toBe("sb");

      // Closing the active tab activates one of the surviving tabs in THIS pane.
      act(() => h.api().closeTab("p1", "b"));
      const p1After = h.api().getPaneData("p1");
      expect(p1After.tabs.map((tab) => tab.id)).toEqual(["c"]);
      expect(p1After.activeTabId).toBe("c");
      expect(h.api().getPaneData("p2")).toEqual(seeded.panes.p2);

      // Closing the last view tab keeps ONE tab in p1 but replaces the view
      // with a fresh blank command-line terminal tab; p2 is untouched.
      act(() => h.api().closeTab("p1", "c"));
      const p1SoleViewClosed = h.api().getPaneData("p1");
      expect(p1SoleViewClosed.tabs).toHaveLength(1);
      const commandLineTab = p1SoleViewClosed.tabs[0];
      expect(commandLineTab.id).not.toBe("c");
      expect(commandLineTab.view).toBe("terminal");
      expect(commandLineTab.sessionId).toBeNull();
      expect(commandLineTab.attachedTmux).toBeNull();
      expect(p1SoleViewClosed.activeTabId).toBe(commandLineTab.id);
      expect(h.api().getPaneData("p2")).toEqual(seeded.panes.p2);

      // Closing an ALREADY blank lone command-line tab is a stable no-op.
      act(() => h.api().closeTab("p1", commandLineTab.id));
      expect(h.api().getPaneData("p1").tabs[0].id).toBe(commandLineTab.id);
      expect(h.api().getPaneData("p1").activeTabId).toBe(commandLineTab.id);
    } finally {
      h.view.unmount();
    }
  });

  it("context closeTab on a lone attached terminal tab lands on a fresh command-line tab", () => {
    const seeded: PaneState = {
      layout: horizontalPair("p1", "p2"),
      focusedPaneId: "p1",
      panes: {
        p1: {
          tabs: [
            makeTab("solo-attached", { sessionId: "sa", attachedTmux: "t-a" }),
          ],
          activeTabId: "solo-attached",
        },
        p2: {
          tabs: [makeTab("other-tab", { sessionId: "s-other" })],
          activeTabId: "other-tab",
        },
      },
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(seeded));
    const h = mountWorkspace({ withLayout: false });
    try {
      act(() => h.api().closeTab("p1", "solo-attached"));
      const p1 = h.api().getPaneData("p1");
      expect(p1.tabs).toHaveLength(1);
      expect(p1.tabs[0].id).not.toBe("solo-attached");
      expect(p1.tabs[0].view).toBe("terminal");
      expect(p1.tabs[0].sessionId).toBeNull();
      expect(p1.tabs[0].attachedTmux).toBeNull();
      expect(p1.activeTabId).toBe(p1.tabs[0].id);
      expect(h.api().getPaneData("p2")).toEqual(seeded.panes.p2);
      // Still persists cleanly and reloads to the command-line tab.
      expect(readSaved().panes.p1.tabs[0].id).toBe(p1.tabs[0].id);
    } finally {
      h.view.unmount();
    }
  });

  it("detachSession and reconcileSessions clear only the targeted/invalid sessions without deleting tabs or neighbors", () => {
    const seeded: PaneState = {
      layout: horizontalPair("p1", "p2"),
      focusedPaneId: "p1",
      panes: {
        p1: {
          tabs: [
            makeTab("p1-a", { sessionId: "s1", attachedTmux: "t1" }),
            makeTab("p1-b", { sessionId: "dead", attachedTmux: "t-dead" }),
          ],
          activeTabId: "p1-b",
        },
        p2: {
          tabs: [
            makeTab("p2-a", { sessionId: "s1", attachedTmux: "t1-other" }),
            makeTab("p2-b", { sessionId: "s2", attachedTmux: "t2" }),
          ],
          activeTabId: "p2-a",
        },
      },
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(seeded));
    const h = mountWorkspace({ withLayout: false });
    try {
      act(() => h.api().detachSession("p1"));
      expect(h.api().getActiveTab("p1")?.sessionId).toBeNull();
      expect(h.api().getActiveTab("p1")?.attachedTmux).toBeNull();
      // Inactive tab in the same pane and active tab in another pane survive.
      expect(h.api().getPaneData("p1").tabs[0].sessionId).toBe("s1");
      expect(h.api().getActiveTab("p2")?.sessionId).toBe("s1");

      act(() => h.api().reconcileSessions(new Set(["s1"])));
      expect(h.api().getPaneData("p1").tabs).toHaveLength(2);
      expect(h.api().getPaneData("p2").tabs).toHaveLength(2);
      expect(h.api().getPaneData("p1").tabs[1].sessionId).toBeNull();
      expect(h.api().getActiveTab("p2")?.sessionId).toBe("s1");
      expect(h.api().getPaneData("p2").activeTabId).toBe("p2-a");
    } finally {
      h.view.unmount();
    }
  });
});

describe("independent active session per pane and persistent tabs", () => {
  it("keeps four panes' active sessions independent across focus, tab switches, and new-tab attaches", () => {
    const seeded: PaneState = {
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [50, 50],
        children: [
          {
            type: "split",
            direction: "vertical",
            sizes: [50, 50],
            children: [leaf("p1"), leaf("p2")],
          },
          {
            type: "split",
            direction: "vertical",
            sizes: [50, 50],
            children: [leaf("p3"), leaf("p4")],
          },
        ],
      },
      focusedPaneId: "p1",
      panes: {
        p1: makePane("p1", "s1"),
        p2: makePane("p2", "s2"),
        p3: makePane("p3", "s3"),
        p4: makePane("p4", "s4"),
      },
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(seeded));
    const h = mountWorkspace({ withLayout: false });
    try {
      expect(activeSessionByPane(h.api().state)).toEqual({
        p1: "s1",
        p2: "s2",
        p3: "s3",
        p4: "s4",
      });

      for (const [paneId, sessionId] of [
        ["p1", "s1"],
        ["p2", "s2"],
        ["p3", "s3"],
        ["p4", "s4"],
      ] as const) {
        act(() => h.api().focusPane(paneId));
        expect(h.api().focusedPaneId).toBe(paneId);
        expect(h.api().getActiveTab(paneId)?.sessionId).toBe(sessionId);
      }

      // Attach a second session in a NEW tab of p2; p2's original tab still
      // owns s2 and no other pane changes.
      let secondTabId = "";
      act(() => {
        secondTabId = h.api().addTab("p2");
      });
      act(() => {
        h.api().attachSession("p2", secondTabId, "s2b", "tmux-s2b");
      });
      expect(activeSessionByPane(h.api().state)).toEqual({
        p1: "s1",
        p2: "s2b",
        p3: "s3",
        p4: "s4",
      });
      expect(h.api().getPaneData("p2").tabs[0].sessionId).toBe("s2");

      // Switch p2 back to its first tab and open a view tab in p3: only those
      // panes' activeTabId change.
      act(() => {
        h.api().switchTab("p2", "p2-tab-1");
        h.api().addViewTab("p3", "tasks");
      });
      expect(activeSessionByPane(h.api().state)).toEqual({
        p1: "s1",
        p2: "s2",
        p3: null,
        p4: "s4",
      });
      expect(h.api().getActiveTab("p3")?.view).toBe("tasks");
      expectConsistentLayout(h.api().state);
    } finally {
      h.view.unmount();
    }
  });

  it("persists layout, tab order, view tabs, active tab, and session identities across a full provider remount", () => {
    window.localStorage.clear();
    const first = mountWorkspace({ withLayout: false });
    let tab2Id = "";
    try {
      const p1 = first.api().focusedPaneId;
      const initialTabId = first.api().getPaneData(p1).activeTabId;
      act(() => {
        first.api().attachSession(p1, initialTabId, "s-persist-1", "tmux-p1");
      });
      act(() => {
        tab2Id = first.api().addTab(p1);
      });
      act(() => {
        first
          .api()
          .attachSession(p1, tab2Id, "s-persist-2", "custom-tmux-name");
      });
      act(() => {
        first.api().addViewTab(p1, "tasks");
      });
      act(() => {
        first.api().splitVertical(p1);
      });
      const p2 = first.api().focusedPaneId;
      expect(p2).not.toBe(p1);
      const p2TabId = first.api().getPaneData(p2).activeTabId;
      act(() => {
        first.api().attachSession(p2, p2TabId, "s-persist-3", "tmux-p2");
      });
      // Switch p1 back to tab2 so a NON-first tab is active at save time.
      act(() => {
        first.api().switchTab(p1, tab2Id);
      });
      expectConsistentLayout(first.api().state);

      const expectedLayout = first.api().state.layout;
      const expectedPanes = JSON.parse(
        JSON.stringify(first.api().state.panes)
      ) as Record<string, PaneData>;
      const expectedFocus = first.api().focusedPaneId;
      expect(first.api().getPaneData(p1).tabs).toHaveLength(3);

      first.view.unmount();
      const second = mountWorkspace({ withLayout: false });
      try {
        expect(second.api().state.layout).toEqual(expectedLayout);
        expect(second.api().state.panes).toEqual(expectedPanes);
        expect(second.api().focusedPaneId).toBe(expectedFocus);
        expect(second.api().getActiveTab(p1)?.sessionId).toBe("s-persist-2");
        expect(second.api().getActiveTab(p2)?.sessionId).toBe("s-persist-3");
        const viewTabs = second
          .api()
          .getPaneData(p1)
          .tabs.filter((tab) => tab.view === "tasks");
        expect(viewTabs).toHaveLength(1);
        expect(viewTabs[0].sessionId).toBeNull();
      } finally {
        second.view.unmount();
      }
    } finally {
      cleanup();
    }
  });

  it("hydrates custom divider sizes and migrates legacy session-only pane records", () => {
    const legacySaved = {
      layout: {
        type: "split",
        direction: "vertical",
        sizes: [68, 32],
        children: [leaf("p1"), leaf("p2")],
      },
      focusedPaneId: "p2",
      panes: {
        p1: { sessionId: "legacy-session", attachedTmux: "legacy-tmux" },
        p2: {
          tabs: [
            makeTab("p2-t", {
              sessionId: "modern-s",
              attachedTmux: "modern-t",
            }),
          ],
          activeTabId: "p2-t",
        },
      },
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(legacySaved));
    const h = mountWorkspace({ withLayout: false });
    try {
      expect(h.api().state.layout).toEqual(legacySaved.layout);
      expect(h.api().focusedPaneId).toBe("p2");
      const p1 = h.api().getPaneData("p1");
      expect(p1.tabs).toHaveLength(1);
      expect(p1.activeTabId).toBe(p1.tabs[0].id);
      expect(p1.tabs[0]).toMatchObject({
        sessionId: "legacy-session",
        attachedTmux: "legacy-tmux",
        view: "terminal",
      });
      expect(h.api().getActiveTab("p2")?.sessionId).toBe("modern-s");
      expect((readSaved().layout as PaneLayoutSplit).sizes).toEqual([68, 32]);
      expect(readSaved().panes.p1.tabs).toHaveLength(1);
    } finally {
      h.view.unmount();
    }

    // Pure save/load roundtrip also retains explicit split sizes.
    const pure = createInitialPaneState();
    const custom: PaneState = {
      ...pure,
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [72, 28],
        children: [leaf(pure.focusedPaneId), leaf("second")],
      },
      panes: {
        ...pure.panes,
        second: makePane("second"),
      },
    };
    savePaneState(custom);
    expect(loadPaneState()?.layout).toEqual(custom.layout);
  });
});

describe("divider resize state (real PaneLayout + react-resizable-panels + provider)", () => {
  const originalResizeObserver = window.ResizeObserver;

  beforeEach(() => {
    class NoopResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    window.ResizeObserver =
      NoopResizeObserver as unknown as typeof ResizeObserver;
    vi.stubGlobal("ResizeObserver", NoopResizeObserver);
    // Give jsdom panels non-zero geometry so react-resizable-panels converts
    // px vs % constraints against a real group size (800px).
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400);
  });

  afterEach(() => {
    if (originalResizeObserver) {
      window.ResizeObserver = originalResizeObserver;
    } else {
      delete (window as unknown as Record<string, unknown>).ResizeObserver;
    }
  });

  function seedTwoPanes(direction: Direction, sizes = [50, 50]) {
    const state: PaneState = {
      layout: horizontalPair("p1", "p2", sizes, direction),
      focusedPaneId: "p1",
      panes: { p1: makePane("p1", "s1"), p2: makePane("p2", "s2") },
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  }

  it.each([
    ["horizontal", "ArrowRight"],
    ["vertical", "ArrowDown"],
  ] as const)(
    "records a %s divider keyboard resize in PaneState, localStorage, and reload",
    (direction, key) => {
      seedTwoPanes(direction);
      const h = mountWorkspace({ withLayout: true });
      try {
        const separator = h.view.getByRole("separator");
        const initialNow = Number(separator.getAttribute("aria-valuenow"));
        expect(initialNow).toBeGreaterThan(40);
        expect(initialNow).toBeLessThan(60);

        act(() => {
          fireEvent.keyDown(separator, { key });
          fireEvent.keyDown(separator, { key });
        });

        const visualNow = Number(
          h.view.getByRole("separator").getAttribute("aria-valuenow")
        );
        expect(visualNow).toBeGreaterThan(initialNow);

        // Divider state must live in the model, not only inside an
        // uncontrolled library Group.
        const rootLayout = h.api().state.layout;
        if (rootLayout.type !== "split") {
          throw new Error("expected a two-pane split layout");
        }
        expect(rootLayout.sizes[0]).toBeCloseTo(visualNow, 0);
        expect(rootLayout.sizes[0] + rootLayout.sizes[1]).toBeCloseTo(100, 1);

        const saved = readSaved();
        if (saved.layout.type !== "split") {
          throw new Error("expected saved split layout");
        }
        expect(saved.layout.sizes[0]).toBeCloseTo(visualNow, 0);

        // Survives a full reload of provider + layout, and later focus changes.
        const savedSizes = rootLayout.sizes;
        h.view.unmount();
        const reloaded = mountWorkspace({ withLayout: true });
        try {
          expect(
            (reloaded.api().state.layout as PaneLayoutSplit).sizes
          ).toEqual(savedSizes);
          const reloadedNow = Number(
            reloaded.view.getByRole("separator").getAttribute("aria-valuenow")
          );
          expect(reloadedNow).toBeCloseTo(savedSizes[0], 0);
          act(() => reloaded.api().focusPane("p2"));
          expect(
            Number(
              reloaded.view.getByRole("separator").getAttribute("aria-valuenow")
            )
          ).toBeCloseTo(savedSizes[0], 0);
          expect(activeSessionByPane(reloaded.api().state)).toEqual({
            p1: "s1",
            p2: "s2",
          });
        } finally {
          reloaded.view.unmount();
        }
      } finally {
        h.view.unmount();
      }
    }
  );

  it("treats minSize=15 as a 15% minimum pane width rather than 15px", () => {
    seedTwoPanes("horizontal");
    const h = mountWorkspace({ withLayout: true });
    try {
      const separator = h.view.getByRole("separator");
      act(() => {
        for (let i = 0; i < 30; i++) {
          fireEvent.keyDown(separator, { key: "ArrowLeft" });
        }
      });
      const now = Number(separator.getAttribute("aria-valuenow"));
      expect(now).toBeGreaterThanOrEqual(15 - 0.01);
    } finally {
      h.view.unmount();
    }
  });
});

describe("attach identity and responsive rendering", () => {
  it("records logical session.id separately from backend/tmux name and never renames tab or session identity", () => {
    const session = {
      id: "logical-session-uuid-1",
      tmux_name: "custom-tmux-window",
      agent_type: "claude",
    };
    const backendName = backendKeyForSession(session);
    expect(backendName).toBe("custom-tmux-window");
    expect(
      sessionKey({ kind: "agent", provider: "claude", id: session.id })
    ).toBe(`claude-${session.id}`);

    const start = baseState();
    const attached = attachSessionToTab(
      start,
      "p1",
      "p1-side",
      session.id,
      backendName
    );
    const tab = attached.panes.p1.tabs.find((t) => t.id === "p1-side")!;
    expect(tab.sessionId).toBe(session.id);
    expect(tab.sessionId).not.toBe(backendName);
    expect(tab.sessionId).not.toBe(tab.id);
    expect(tab.attachedTmux).toBe(backendName);
    expect(tab.id).toBe("p1-side");
    // Attaching to one tab never overwrites another tab's logical session.
    expect(attached.panes.p1.tabs[0].sessionId).toBe("s-one");
    expect(attached.panes.p1.activeTabId).toBe("p1-main");

    // Re-attaching the same logical session (even across a viewport change)
    // keeps the exact same session.id on the tab.
    const reattached = attachSessionToTab(
      attached,
      "p1",
      "p1-side",
      session.id,
      sessionKey({ kind: "agent", provider: "claude", id: session.id })
    );
    expect(reattached.panes.p1.tabs[1].sessionId).toBe(session.id);
    expect(reattached.panes.p1.tabs).toHaveLength(2);
    expectConsistentLayout(reattached);
  });

  it("serializes rapid and double-click attaches per terminal without duplicating tabs or session identities", () => {
    type Pick = { session: { id: string }; origin: string };
    const pending = new Map<string, Pick | null>();
    const key = "p1:p1-main";
    const first: Pick = { session: { id: "logical-A" }, origin: "click-1" };
    const duplicateClick: Pick = {
      session: { id: "logical-A" },
      origin: "click-2",
    };
    const second: Pick = { session: { id: "logical-B" }, origin: "click-3" };

    expect(startAttach(pending, key, first)).toBe(true);
    expect(startAttach(pending, key, duplicateClick)).toBe(false);
    // Same logical session id parked twice collapses to no follow-up attach.
    expect(finishAttach(pending, key, first)).toBeNull();
    expect(pending.size).toBe(0);

    // A genuinely different logical session queues once and lands in the SAME
    // tab with its own exact logical id.
    expect(startAttach(pending, key, first)).toBe(true);
    expect(startAttach(pending, key, second)).toBe(false);
    const next = finishAttach(pending, key, first);
    expect(next?.session.id).toBe("logical-B");

    let state = baseState();
    state = attachSessionToTab(state, "p1", "p1-main", first.session.id, "kA");
    state = attachSessionToTab(state, "p1", "p1-main", second.session.id, "kB");
    expect(state.panes.p1.tabs).toHaveLength(2);
    expect(state.panes.p1.tabs[0].sessionId).toBe("logical-B");
    expect(state.panes.p1.tabs[0].id).toBe("p1-main");
  });

  it("view and mobile attach targets never stamp view tabs or pile up duplicate tabs for an already-shown session", () => {
    const withView: PaneData = {
      tabs: [
        makeTab("term-1", { sessionId: "s1", attachedTmux: "t1" }),
        makeTab("view-1", { view: "projects" }),
        makeTab("term-2", { sessionId: "s2" }),
      ],
      activeTabId: "view-1",
    };

    for (const mobile of [false, true]) {
      const target = viewOpenTarget(withView, "s1", mobile);
      expect(target.kind).toBe("show");
      if (target.kind === "show") expect(target.tab.id).toBe("term-1");

      const mobileTarget = attachTarget(withView, "s-mobile-new", mobile);
      if (mobile) {
        // Phone layout reuses an existing terminal tab instead of opening an
        // unmanageable stack of hidden tabs.
        expect(mobileTarget.kind).toBe("attach");
        if (mobileTarget.kind === "attach") {
          expect(mobileTarget.tab.view).toBe("terminal");
          expect(mobileTarget.tab.id).toBe("term-1");
        }
      } else {
        expect(mobileTarget.kind).toBe("new");
      }

      const fromViewNew = viewOpenTarget(withView, "s-mobile-new", mobile);
      if (mobile) {
        expect(fromViewNew.kind).toBe("attach");
        if (fromViewNew.kind === "attach") {
          expect(fromViewNew.tab.id).not.toBe("view-1");
        }
      }
    }
  });

  it("phone <-> desktop responsive PaneLayout keeps every pane mounted once (hiding non-focused phone panes) and never changes logical session identity", () => {
    viewport.isMobile = false;
    const seeded: PaneState = {
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [50, 50],
        children: [
          {
            type: "split",
            direction: "vertical",
            sizes: [50, 50],
            children: [leaf("p1"), leaf("p2")],
          },
          {
            type: "split",
            direction: "vertical",
            sizes: [50, 50],
            children: [leaf("p3"), leaf("p4")],
          },
        ],
      },
      focusedPaneId: "p2",
      panes: {
        p1: {
          tabs: [
            makeTab("p1-t1", { sessionId: "s1", attachedTmux: "tmux-1" }),
            makeTab("p1-t2", { sessionId: "s1b", attachedTmux: "tmux-1b" }),
          ],
          activeTabId: "p1-t2",
        },
        p2: {
          tabs: [
            makeTab("p2-t1", { sessionId: "s2", attachedTmux: "tmux-2" }),
            makeTab("p2-view", { view: "tasks" }),
          ],
          activeTabId: "p2-t1",
        },
        p3: makePane("p3", "s3"),
        p4: makePane("p4", "s4"),
      },
    };
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(seeded));
    const h = mountWorkspace({ withLayout: true });
    try {
      const desktopPanes = renderProbePanes(h.view.container);
      expect(desktopPanes).toHaveLength(4);
      expect(new Set(desktopPanes.map((p) => p.paneId)).size).toBe(4);
      const modelBefore = JSON.parse(
        JSON.stringify(h.api().state)
      ) as PaneState;
      const expectedSessions = activeSessionByPane(modelBefore);

      // Desktop -> phone: all four panes stay mounted exactly once; only the
      // focused pane is visible (others hidden via their outer Panel's hidden
      // attribute), and logical state is untouched.
      viewport.isMobile = true;
      act(() => h.rerender());
      const mountedOnPhone = renderProbePanes(h.view.container);
      expect(mountedOnPhone).toHaveLength(4);
      expect(new Set(mountedOnPhone.map((p) => p.paneId)).size).toBe(4);
      const phonePanes = renderProbePanes(h.view.container, true);
      expect(phonePanes).toHaveLength(1);
      expect(phonePanes[0].paneId).toBe(modelBefore.focusedPaneId);
      expect(phonePanes[0].sessionId).toBe(expectedSessions.p2);
      expect(h.api().state).toEqual(modelBefore);
      expect(h.api().isMobile).toBe(true);

      // Attach from a phone view through mobile target selection: reuses a
      // terminal tab in that pane (no new hidden tab pile) and stamps the exact
      // logical session.id, never a view tab or a new minted id.
      const paneBefore = h.api().getPaneData("p2");
      const tabCountBefore = paneBefore.tabs.length;
      const mobileTarget = viewOpenTarget(
        paneBefore,
        "s-phone",
        h.api().isMobile
      );
      expect(mobileTarget.kind).toBe("attach");
      if (mobileTarget.kind === "attach") {
        act(() => {
          h.api().attachSession(
            "p2",
            mobileTarget.tab.id,
            "s-phone",
            "tmux-phone-backend"
          );
          h.api().switchTab("p2", mobileTarget.tab.id);
        });
        expect(h.api().getPaneData("p2").tabs).toHaveLength(tabCountBefore);
        expect(h.api().getActiveTab("p2")?.sessionId).toBe("s-phone");
        expect(h.api().getPaneData("p2").tabs[1].view).toBe("tasks");
        expect(h.api().getPaneData("p2").tabs[1].sessionId).toBeNull();
      }

      // Rapid phone <-> desktop flips never unmount/remount panes, clone
      // panes/tabs, or lose hidden panes' tabs; state is mutated ONLY by the
      // explicit attach above.
      for (const isMobile of [false, true, false, true, false]) {
        viewport.isMobile = isMobile;
        act(() => h.rerender());
        const mounted = renderProbePanes(h.view.container);
        const mountedIds = mounted.map((p) => p.paneId);
        expect(mountedIds).toHaveLength(4);
        expect(new Set(mountedIds).size).toBe(4);
        expect(new Set(mountedIds)).toEqual(
          new Set(getAllPaneIds(h.api().state.layout))
        );

        const shown = renderProbePanes(h.view.container, true);
        const ids = shown.map((p) => p.paneId);
        expect(new Set(ids).size).toBe(ids.length);
        if (isMobile) {
          expect(shown).toHaveLength(1);
          expect(ids[0]).toBe(h.api().focusedPaneId);
        } else {
          expect(shown).toHaveLength(4);
          expect(new Set(ids)).toEqual(
            new Set(getAllPaneIds(h.api().state.layout))
          );
        }
      }
      for (const paneId of ["p1", "p2", "p3", "p4"]) {
        expect(h.mountCounts.get(paneId)).toBe(1);
      }

      expectConsistentLayout(h.api().state);
      expect(activeSessionByPane(h.api().state)).toEqual({
        ...expectedSessions,
        p2: "s-phone",
      });
      // Every recorded session reference is one of the logical ids supplied by
      // the caller — never a tab id, pane id, or freshly minted replacement id.
      const recorded = new Set(
        Object.values(h.api().state.panes)
          .flatMap((pane) => pane.tabs)
          .map((tab) => tab.sessionId)
          .filter((id): id is string => id !== null)
      );
      expect(recorded).toEqual(
        // s-phone replaced s2 in the reused terminal tab (mobile in-place
        // attach); no new logical session ids were minted anywhere.
        new Set(["s1", "s1b", "s-phone", "s3", "s4"])
      );
      for (const tab of h.api().getPaneData("p2").tabs) {
        if (tab.view === "tasks") expect(tab.sessionId).toBeNull();
      }
      expect(readSaved().panes.p1.tabs).toHaveLength(2);
    } finally {
      h.view.unmount();
    }
  });

  it("app shell mounts ONE AppShell with ONE PaneLayout so responsive crossing cannot swap or duplicate pane trees", () => {
    const squash = (code: string) => code.replace(/\s+/g, "");
    const page = readFileSync(join(process.cwd(), "app", "page.tsx"), "utf8");
    const shell = readFileSync(
      join(process.cwd(), "components", "views", "AppShell.tsx"),
      "utf8"
    );
    expect(squash(page)).toContain(squash("<AppShell {...viewProps} />"));
    expect(page).not.toContain("<MobileView");
    expect(page).not.toContain("<DesktopView");
    expect(page.split("<AppShell").length - 1).toBe(1);
    expect(shell.split("<PaneLayout renderPane").length - 1).toBe(1);
  });
});
