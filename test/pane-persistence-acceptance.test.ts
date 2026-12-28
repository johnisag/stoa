// @vitest-environment jsdom
/**
 * Pane persistence robustness acceptance suite: localized corruption in
 * persisted localStorage state (corrupt JSON, malformed trees/panes/tabs,
 * duplicate pane/tab ids, >MAX_PANES leaves, stale active/focused ids, bad
 * sizes, prototype-pollution keys) must not wipe out unrelated valid panes and
 * their session bindings. Only when nothing is salvageable does PaneProvider
 * fall back to a valid seed.
 *
 * Pure loadPaneState tests plus mocked-viewport PaneProvider hydration tests
 * only — no PTY, tmux, WebSocket, or server process is spawned here.
 */
import { createElement } from "react";
import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  MAX_PANES,
  countPanes,
  getAllPaneIds,
  isViewKind,
  loadPaneState,
  type PaneData,
  type PaneLayout,
  type PaneLayoutSplit,
  type PaneState,
  type TabData,
} from "@/lib/panes";
import { PaneProvider, usePanes } from "@/contexts/PaneContext";

const STORAGE_KEY = "stoa-pane-state";

vi.mock("@/hooks/useViewport", () => ({
  useViewport: () => ({
    isMobile: false,
    isDesktop: true,
    isHydrated: true,
  }),
}));

type PanesApi = ReturnType<typeof usePanes>;

const makeTab = (id: string, extra: Partial<TabData> = {}): TabData => ({
  id,
  sessionId: null,
  attachedTmux: null,
  view: "terminal",
  ...extra,
});

const makePane = (paneId: string, sessionId: string | null): PaneData => {
  const tabId = `${paneId}-tab-1`;
  return {
    tabs: [
      makeTab(tabId, {
        sessionId,
        attachedTmux: sessionId ? `tmux-${sessionId}` : null,
      }),
    ],
    activeTabId: tabId,
  };
};

const leaf = (paneId: string): PaneLayout => ({ type: "leaf", paneId });

const split = (
  direction: "horizontal" | "vertical",
  children: PaneLayout[],
  sizes = children.map(() => 100 / children.length)
): PaneLayoutSplit => ({ type: "split", direction, children, sizes });

function collectSplits(layout: PaneLayout): PaneLayoutSplit[] {
  if (layout.type === "leaf") return [];
  return [layout, ...layout.children.flatMap((child) => collectSplits(child))];
}

function expectConsistentLayout(state: PaneState): void {
  const leaves = getAllPaneIds(state.layout);
  expect(leaves.length).toBeGreaterThanOrEqual(1);
  expect(leaves).toHaveLength(countPanes(state.layout));
  expect(new Set(leaves).size).toBe(leaves.length);
  expect(leaves.length).toBeLessThanOrEqual(MAX_PANES);
  expect(new Set(Object.keys(state.panes))).toEqual(new Set(leaves));
  expect(leaves).toContain(state.focusedPaneId);

  for (const paneId of leaves) {
    const pane = state.panes[paneId];
    expect(pane).toBeDefined();
    expect(Array.isArray(pane.tabs)).toBe(true);
    expect(pane.tabs.length).toBeGreaterThan(0);
    for (const tab of pane.tabs) {
      expect(typeof tab.id).toBe("string");
      expect(tab.id.length).toBeGreaterThan(0);
      expect(isViewKind(tab.view)).toBe(true);
      expect(tab.sessionId === null || typeof tab.sessionId === "string").toBe(
        true
      );
      expect(
        tab.attachedTmux === null || typeof tab.attachedTmux === "string"
      ).toBe(true);
    }
    expect(new Set(pane.tabs.map((tab) => tab.id)).size).toBe(pane.tabs.length);
    expect(pane.tabs.some((tab) => tab.id === pane.activeTabId)).toBe(true);
  }

  for (const node of collectSplits(state.layout)) {
    expect(["horizontal", "vertical"]).toContain(node.direction);
    expect(node.children.length).toBeGreaterThanOrEqual(2);
    expect(node.sizes).toHaveLength(node.children.length);
    for (const size of node.sizes) {
      expect(Number.isFinite(size)).toBe(true);
      expect(size).toBeGreaterThan(0);
    }
    expect(node.sizes.reduce((sum, size) => sum + size, 0)).toBeCloseTo(100, 5);
  }
}

function seedRaw(rawJson: string): void {
  window.localStorage.setItem(STORAGE_KEY, rawJson);
}

function seedValue(value: unknown): void {
  seedRaw(JSON.stringify(value));
}

function mountProvider() {
  let current: PanesApi | null = null;
  function Capture() {
    current = usePanes();
    return null;
  }
  const view = render(
    createElement(PaneProvider, null, createElement(Capture))
  );
  const api = (): PanesApi => {
    if (!current) throw new Error("PaneProvider has not rendered");
    return current;
  };
  return { api, unmount: () => view.unmount() };
}

/** Returns sessionIds of all tabs in layout order (leaf order, then tab order). */
function sessionIdsInLayoutOrder(state: PaneState): (string | null)[] {
  return getAllPaneIds(state.layout).flatMap((paneId) =>
    state.panes[paneId].tabs.map((tab) => tab.sessionId)
  );
}

afterEach(() => {
  cleanup();
  window.localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("pane persistence salvage: corrupt JSON and unsalvageable roots", () => {
  it("loadPaneState returns null on corrupt JSON and PaneProvider falls back to a valid blank seed", () => {
    for (const raw of ["{not json", "", '{"layout":', "undefined", "NaN"]) {
      seedRaw(raw);
      expect(loadPaneState()).toBeNull();
      const h = mountProvider();
      try {
        expectConsistentLayout(h.api().state);
        expect(countPanes(h.api().state.layout)).toBe(1);
        expect(h.api().canSplit).toBe(true);
        expect(h.api().canClose).toBe(false);
        // Hydration persists the valid fallback seed over the corrupt value.
        const persisted = loadPaneState();
        expect(persisted).not.toBeNull();
        expectConsistentLayout(persisted!);
      } finally {
        h.unmount();
      }
      window.localStorage.clear();
    }
  });

  it("falls back to a valid seed only when nothing in the payload is salvageable", () => {
    const unsalvageable = [
      null,
      7,
      "string",
      [],
      { layout: { type: "leaf", paneId: "p1" }, panes: null },
      { layout: { type: "leaf", paneId: "p1" }, panes: { p1: null } },
      {
        layout: { type: "leaf", paneId: "p1" },
        panes: { p1: { tabs: [null, 7, {}], activeTabId: "x" } },
      },
      {
        layout: {
          type: "split",
          direction: "horizontal",
          children: [{ type: "banana" }, null],
        },
        panes: { p1: makePane("p1", "s1") },
      },
      {
        layout: { type: "leaf", paneId: "missing" },
        panes: { p1: makePane("p1", "s1") },
      },
    ];
    for (const payload of unsalvageable) {
      seedValue(payload);
      expect(loadPaneState()).toBeNull();
      const h = mountProvider();
      try {
        expectConsistentLayout(h.api().state);
        expect(countPanes(h.api().state.layout)).toBe(1);
      } finally {
        h.unmount();
      }
      window.localStorage.clear();
    }
  });
});

describe("pane persistence salvage: malformed trees and localized malformed panes", () => {
  it("prunes malformed branches, collapses one-child splits, and keeps unrelated session bindings", () => {
    const payload = {
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [30, 30, 40],
        children: [
          {
            type: "vertical", // bad type with valid children array
            direction: "diagonal", // invalid direction
            children: [
              leaf("p1"),
              {
                type: "split",
                direction: "vertical",
                children: [leaf("gone")],
              },
            ],
          },
          { type: "split" }, // missing children
          leaf("p2"),
          null,
        ],
      },
      focusedPaneId: "gone",
      panes: {
        p1: makePane("p1", "s1"),
        p2: {
          tabs: [
            null,
            { sessionId: "no-id" },
            makeTab("p2-ok", { sessionId: "s2", attachedTmux: "tmux-s2" }),
            makeTab("p2-view", { view: "tasks" }),
          ],
          activeTabId: "no-longer-present",
        },
        extraUnreferencedNull: null,
        extraUnreferencedNumber: 42,
      },
    };
    seedValue(payload);
    const loaded = loadPaneState();
    expect(loaded).not.toBeNull();
    const leaves = getAllPaneIds(loaded!.layout);
    expect(leaves).toEqual(["p1", "p2"]);
    expect(loaded!.focusedPaneId).toBe("p1");

    const h = mountProvider();
    try {
      expectConsistentLayout(h.api().state);
      expect(h.api().state.layout).toEqual(
        split("horizontal", [leaf("p1"), leaf("p2")], [42.857, 57.143])
      );
      expect(h.api().getPaneData("p1").tabs[0].sessionId).toBe("s1");
      expect(
        h
          .api()
          .getPaneData("p2")
          .tabs.map((t) => t.sessionId)
      ).toEqual(["s2", null]);
      // Invalid activeTabId recovered to first surviving tab.
      expect(h.api().getPaneData("p2").activeTabId).toBe("p2-ok");
      expect(h.api().getActiveTab("p2")?.sessionId).toBe("s2");
      expectConsistentLayout(loadPaneState()!);
    } finally {
      h.unmount();
    }
  });

  it("prunes panes with empty or wholly malformed tab arrays while preserving healthy siblings", () => {
    const payload = {
      layout: {
        type: "split",
        direction: "vertical",
        sizes: [25, 25, 25, 25],
        children: [
          leaf("good-a"),
          leaf("empty-tabs"),
          leaf("bad-panes-entry"),
          leaf("good-b"),
        ],
      },
      focusedPaneId: "empty-tabs",
      panes: {
        "good-a": makePane("good-a", "sess-a"),
        "empty-tabs": { tabs: [], activeTabId: "x" },
        "bad-panes-entry": "not-an-object",
        "good-b": makePane("good-b", "sess-b"),
      },
    };
    seedValue(payload);
    const loaded = loadPaneState();
    expect(loaded).not.toBeNull();
    expect(getAllPaneIds(loaded!.layout)).toEqual(["good-a", "good-b"]);

    const h = mountProvider();
    try {
      expectConsistentLayout(h.api().state);
      expect(getAllPaneIds(h.api().state.layout)).toEqual(["good-a", "good-b"]);
      expect(h.api().getActiveTab("good-a")?.sessionId).toBe("sess-a");
      expect(h.api().getActiveTab("good-b")?.sessionId).toBe("sess-b");
      expect(h.api().focusedPaneId).toBe("good-a");
      // Surviving inner two-pane split stays a real split with normalized sizes.
      expect(h.api().state.layout).toEqual(
        split("vertical", [leaf("good-a"), leaf("good-b")], [50, 50])
      );
    } finally {
      h.unmount();
    }
  });

  it("collapses a split down to a single surviving leaf without leaving a one-child split", () => {
    seedValue({
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [50, 50],
        children: [
          {
            type: "split",
            direction: "vertical",
            sizes: [50, 50],
            children: [leaf("dead"), { type: "leaf", paneId: "" }],
          },
          leaf("alive"),
        ],
      },
      focusedPaneId: "dead",
      panes: {
        alive: makePane("alive", "sess-alive"),
        dead: { tabs: [] },
      },
    });
    const h = mountProvider();
    try {
      expectConsistentLayout(h.api().state);
      expect(h.api().state.layout).toEqual(leaf("alive"));
      expect(h.api().focusedPaneId).toBe("alive");
      expect(h.api().getActiveTab("alive")?.sessionId).toBe("sess-alive");
      expect(h.api().canClose).toBe(false);
      expect(h.api().canSplit).toBe(true);
    } finally {
      h.unmount();
    }
  });
});

describe("pane persistence salvage: duplicate pane and tab ids", () => {
  it("deduplicates repeated leaf paneIds in layout order and collapses splits made redundant", () => {
    const payload = {
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [40, 40, 20],
        children: [
          leaf("p1"),
          {
            type: "split",
            direction: "vertical",
            sizes: [50, 50],
            children: [leaf("p1"), leaf("p1")],
          },
          leaf("p2"),
        ],
      },
      focusedPaneId: "p2",
      panes: {
        p1: makePane("p1", "s1"),
        p2: makePane("p2", "s2"),
      },
    };
    seedValue(payload);
    const loaded = loadPaneState();
    expect(loaded).not.toBeNull();
    expect(getAllPaneIds(loaded!.layout)).toEqual(["p1", "p2"]);

    const h = mountProvider();
    try {
      expectConsistentLayout(h.api().state);
      expect(h.api().state.layout).toEqual(
        split("horizontal", [leaf("p1"), leaf("p2")], [66.667, 33.333])
      );
      expect(h.api().focusedPaneId).toBe("p2");
      expect(h.api().getActiveTab("p1")?.sessionId).toBe("s1");
      expect(h.api().getActiveTab("p2")?.sessionId).toBe("s2");
    } finally {
      h.unmount();
    }
  });

  it("repairs duplicate tab ids within a pane while preserving every tab's session binding", () => {
    const payload = {
      layout: leaf("p1"),
      focusedPaneId: "p1",
      panes: {
        p1: {
          tabs: [
            makeTab("dup", { sessionId: "sA", attachedTmux: "tA" }),
            makeTab("dup", { sessionId: "sB", attachedTmux: "tB" }),
            makeTab("dup~2", { sessionId: "sC", attachedTmux: "tC" }),
            makeTab("dup", { sessionId: "sD", attachedTmux: "tD" }),
          ],
          activeTabId: "dup",
        },
      },
    };
    seedValue(payload);
    const first = loadPaneState();
    expect(first).not.toBeNull();
    const p1 = first!.panes.p1;
    expect(p1.tabs).toHaveLength(4);
    expect(new Set(p1.tabs.map((tab) => tab.id)).size).toBe(4);
    expect(p1.tabs.map((tab) => tab.sessionId)).toEqual([
      "sA",
      "sB",
      "sC",
      "sD",
    ]);
    expect(p1.tabs[0].id).toBe("dup");
    expect(p1.activeTabId).toBe("dup");
    // Repaired ids never steal an existing sibling's real id.
    expect(p1.tabs[2].id).toBe("dup~2");

    // Deterministic repair across repeated loads.
    const second = loadPaneState();
    expect(second!.panes.p1.tabs.map((tab) => tab.id)).toEqual(
      p1.tabs.map((tab) => tab.id)
    );

    const h = mountProvider();
    try {
      expectConsistentLayout(h.api().state);
      expect(
        h
          .api()
          .getPaneData("p1")
          .tabs.map((tab) => tab.sessionId)
      ).toEqual(["sA", "sB", "sC", "sD"]);
      expect(h.api().getActiveTab("p1")?.sessionId).toBe("sA");
    } finally {
      h.unmount();
    }
  });
});

it("repairs 10,000 duplicate tab ids with linear Set lookup work (deterministic operation-count bound)", () => {
  const N = 10_000;
  const payload = {
    layout: leaf("p1"),
    focusedPaneId: "p1",
    panes: {
      p1: {
        tabs: Array.from({ length: N }, (_, i) =>
          makeTab("dup", { sessionId: `session-${i}` })
        ),
        activeTabId: "dup",
      },
    },
  };
  seedValue(payload);

  // The O(N^2) regression restarted the suffix scan at ~2 for every
  // duplicate, issuing ~N^2 Set.prototype.has lookups (and template strings).
  // Counting Set.prototype.has calls directly gives a machine-independent
  // algorithmic work bound, and the fail-fast cap aborts a regression in the
  // first few hundred duplicates rather than hanging the suite.
  const originalHas = Set.prototype.has;
  let hasCalls = 0;
  const hasSpy = vi.spyOn(Set.prototype, "has").mockImplementation(function (
    this: Set<unknown>,
    key: unknown
  ): boolean {
    hasCalls += 1;
    if (hasCalls > N * 10) {
      throw new Error(`non-linear tab-id repair: >${N * 10} Set.has calls`);
    }
    return originalHas.call(this, key);
  });

  let loaded: PaneState | null;
  try {
    loaded = loadPaneState();
  } finally {
    hasSpy.mockRestore();
  }

  expect(hasCalls).toBeLessThanOrEqual(N * 4);
  expect(loaded).not.toBeNull();
  const tabs = loaded!.panes.p1.tabs;
  expect(tabs).toHaveLength(N);
  expect(new Set(tabs.map((tab) => tab.id)).size).toBe(N);
  expect(tabs[0].id).toBe("dup");
  expect(tabs[1].id).toBe("dup~2");
  expect(tabs[N - 1].id).toBe(`dup~${N}`);
  expect(tabs.map((tab) => tab.sessionId)).toEqual(
    Array.from({ length: N }, (_, i) => `session-${i}`)
  );
  expectConsistentLayout(loaded!);
});

it("keeps repair linear even with many reserved colliding suffix ids present", () => {
  const N = 10_000;
  // Interleave raw `dup~k` ids so candidate probes must skip real siblings,
  // exercising the `rawIds.has(candidate)` branch monotonically as well.
  const rawTabs: TabData[] = [];
  for (let i = 0; i < N; i++) {
    rawTabs.push(
      makeTab(i % 3 === 0 ? `dup~${i}` : "dup", { sessionId: `s-${i}` })
    );
  }
  seedValue({
    layout: leaf("p1"),
    focusedPaneId: "p1",
    panes: { p1: { tabs: rawTabs, activeTabId: "dup" } },
  });

  const originalHas = Set.prototype.has;
  let hasCalls = 0;
  const hasSpy = vi.spyOn(Set.prototype, "has").mockImplementation(function (
    this: Set<unknown>,
    key: unknown
  ): boolean {
    hasCalls += 1;
    if (hasCalls > N * 20) {
      throw new Error(`non-linear tab-id repair: >${N * 20} Set.has calls`);
    }
    return originalHas.call(this, key);
  });

  let loaded: PaneState | null;
  try {
    loaded = loadPaneState();
  } finally {
    hasSpy.mockRestore();
  }

  expect(hasCalls).toBeLessThanOrEqual(N * 10);
  const tabs = loaded!.panes.p1.tabs;
  expect(tabs).toHaveLength(N);
  expect(new Set(tabs.map((tab) => tab.id)).size).toBe(N);
  expect(tabs.map((tab) => tab.sessionId)).toEqual(
    Array.from({ length: N }, (_, i) => `s-${i}`)
  );
  expectConsistentLayout(loaded!);
});

describe("pane persistence salvage: MAX_PANES cap and out-of-range focus/active ids", () => {
  it("caps a >MAX_PANES layout to MAX_PANES valid leaves and preserves their session bindings", () => {
    const paneIds = ["p1", "p2", "p3", "p4", "p5", "p6"];
    const payload = {
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [20, 20, 15, 15, 15, 15],
        children: paneIds.map(leaf),
      },
      focusedPaneId: "p6", // pruned by the cap
      panes: Object.fromEntries(
        paneIds.map((id) => [id, makePane(id, `session-${id}`)])
      ),
    };
    seedValue(payload);
    const loaded = loadPaneState();
    expect(loaded).not.toBeNull();
    expect(countPanes(loaded!.layout)).toBe(MAX_PANES);
    expect(getAllPaneIds(loaded!.layout)).toEqual(["p1", "p2", "p3", "p4"]);
    expect(loaded!.focusedPaneId).toBe("p1");

    const h = mountProvider();
    try {
      expectConsistentLayout(h.api().state);
      expect(countPanes(h.api().state.layout)).toBe(4);
      expect(h.api().canSplit).toBe(false);
      expect(h.api().canClose).toBe(true);
      expect(h.api().focusedPaneId).toBe("p1");
      for (const id of ["p1", "p2", "p3", "p4"]) {
        expect(h.api().getActiveTab(id)?.sessionId).toBe(`session-${id}`);
      }
      // Persisted state after hydration also obeys the cap.
      const resaved = loadPaneState()!;
      expect(countPanes(resaved.layout)).toBe(4);
      expectConsistentLayout(resaved);
    } finally {
      h.unmount();
    }
  });

  it("skips unsalvageable leaves when filling the MAX_PANES budget rather than letting them consume slots", () => {
    const payload = {
      layout: {
        type: "split",
        direction: "horizontal",
        children: [
          leaf("bad1"),
          leaf("good1"),
          leaf("bad2"),
          leaf("good2"),
          leaf("good3"),
          leaf("good4"),
          leaf("good5"),
        ],
      },
      focusedPaneId: 999,
      panes: {
        bad1: null,
        bad2: { tabs: [7] },
        good1: makePane("good1", "g1"),
        good2: makePane("good2", "g2"),
        good3: makePane("good3", "g3"),
        good4: makePane("good4", "g4"),
        good5: makePane("good5", "g5"),
      },
    };
    seedValue(payload);
    const h = mountProvider();
    try {
      expectConsistentLayout(h.api().state);
      expect(getAllPaneIds(h.api().state.layout)).toEqual([
        "good1",
        "good2",
        "good3",
        "good4",
      ]);
      expect(h.api().focusedPaneId).toBe("good1");
      expect(sessionIdsInLayoutOrder(h.api().state)).toEqual([
        "g1",
        "g2",
        "g3",
        "g4",
      ]);
    } finally {
      h.unmount();
    }
  });

  it("sanitizes non-string, stale, and dropped-tab activeTabId/focusedPaneId values", () => {
    const payload = {
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [50, 50],
        children: [leaf("p1"), leaf("p2")],
      },
      focusedPaneId: null,
      panes: {
        p1: {
          tabs: [
            { id: 42, sessionId: "lost" },
            makeTab("p1-valid", { sessionId: "keep-p1" }),
          ],
          activeTabId: 123,
        },
        p2: {
          tabs: [makeTab("p2-valid", { sessionId: "keep-p2" })],
          activeTabId: null,
        },
      },
    };
    seedValue(payload);
    const h = mountProvider();
    try {
      expectConsistentLayout(h.api().state);
      expect(h.api().focusedPaneId).toBe("p1");
      expect(h.api().getPaneData("p1").activeTabId).toBe("p1-valid");
      expect(h.api().getActiveTab("p1")?.sessionId).toBe("keep-p1");
      expect(h.api().getPaneData("p2").activeTabId).toBe("p2-valid");
      expect(h.api().getActiveTab("p2")?.sessionId).toBe("keep-p2");
    } finally {
      h.unmount();
    }
  });
});

describe("pane persistence salvage: sizes, legacy records, and prototype pollution", () => {
  it("normalizes missing, wrong-length, negative, zero, and non-finite split sizes for surviving children", () => {
    const badSizes = [undefined, "large", [-10, 50], [0, 0, 0], [null, 50]];
    for (const sizes of badSizes) {
      seedValue({
        layout: {
          type: "split",
          direction: "vertical",
          sizes,
          children: [leaf("p1"), leaf("p2")],
        },
        focusedPaneId: "p2",
        panes: { p1: makePane("p1", "s1"), p2: makePane("p2", "s2") },
      });
      const loaded = loadPaneState();
      expect(loaded).not.toBeNull();
      expect(loaded!.layout).toEqual(
        split("vertical", [leaf("p1"), leaf("p2")], [50, 50])
      );
      expect(loaded!.focusedPaneId).toBe("p2");
    }

    // JSON 1e999 overflows JSON.parse to Infinity (must never enter layout).
    seedRaw(
      `{"layout":{"type":"split","direction":"horizontal","sizes":[1e999,-1e999],"children":[{"type":"leaf","paneId":"p1"},{"type":"leaf","paneId":"p2"}]},"focusedPaneId":"p1","panes":{"p1":{"tabs":[{"id":"t1","sessionId":"s1","attachedTmux":null,"view":"terminal"}],"activeTabId":"t1"},"p2":{"tabs":[{"id":"t2","sessionId":"s2","attachedTmux":null,"view":"terminal"}],"activeTabId":"t2"}}}`
    );
    expectConsistentLayout(loadPaneState()!);

    // Extreme finite magnitudes must not overflow to Infinity.
    seedValue({
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [1e308, 1e308],
        children: [leaf("p1"), leaf("p2")],
      },
      focusedPaneId: "p1",
      panes: { p1: makePane("p1", "s1"), p2: makePane("p2", "s2") },
    });
    const extreme = loadPaneState()!;
    expectConsistentLayout(extreme);
    expect((extreme.layout as PaneLayoutSplit).sizes).toEqual([50, 50]);
  });

  it("preserves legacy session-only pane records alongside salvaged modern panes", () => {
    seedValue({
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [68, 32],
        children: [leaf("legacy"), leaf("modern")],
      },
      focusedPaneId: "modern",
      panes: {
        legacy: { sessionId: "legacy-s", attachedTmux: "legacy-tmux" },
        modern: makePane("modern", "modern-s"),
      },
    });
    const h = mountProvider();
    try {
      expectConsistentLayout(h.api().state);
      expect((h.api().state.layout as PaneLayoutSplit).sizes).toEqual([68, 32]);
      expect(h.api().getActiveTab("legacy")).toMatchObject({
        sessionId: "legacy-s",
        attachedTmux: "legacy-tmux",
        view: "terminal",
      });
      expect(h.api().getActiveTab("modern")?.sessionId).toBe("modern-s");
      expect(h.api().focusedPaneId).toBe("modern");
    } finally {
      h.unmount();
    }
  });

  it("keeps prototype-pollution defenses for __proto__/constructor/prototype keys", () => {
    const raw = JSON.stringify({
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [50, 50],
        children: [leaf("p1"), leaf("p2")],
      },
      focusedPaneId: "p1",
      panes: {
        p1: makePane("p1", "s1"),
        p2: makePane("p2", "s2"),
        constructor: makePane("constructor", "evil"),
      },
    }).replace(
      '"panes":{',
      '"panes":{"__proto__":{"polluted":true},"prototype":{"polluted":true},'
    );
    seedRaw(raw);

    const loaded = loadPaneState();
    expect(loaded).not.toBeNull();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(
      (Object.prototype as unknown as Record<string, unknown>).polluted
    ).toBeUndefined();
    expect(Object.getPrototypeOf(loaded!.panes)).toBe(Object.prototype);

    const h = mountProvider();
    try {
      expectConsistentLayout(h.api().state);
      expect(h.api().getActiveTab("p1")?.sessionId).toBe("s1");
      expect(h.api().getActiveTab("p2")?.sessionId).toBe("s2");
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    } finally {
      h.unmount();
    }
  });

  it("leaves a completely normal valid multi-pane state structurally unchanged", () => {
    const valid: PaneState = {
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [35, 65],
        children: [
          leaf("p1"),
          {
            type: "split",
            direction: "vertical",
            sizes: [60, 40],
            children: [leaf("p2"), leaf("p3")],
          },
        ],
      },
      focusedPaneId: "p3",
      panes: {
        p1: {
          tabs: [
            makeTab("t1", { sessionId: "sa", attachedTmux: "ta" }),
            makeTab("v1", { view: "git" }),
          ],
          activeTabId: "t1",
        },
        p2: makePane("p2", "sb"),
        p3: {
          tabs: [
            makeTab("t3a", { sessionId: "sc" }),
            makeTab("t3b", { sessionId: "sd" }),
          ],
          activeTabId: "t3b",
        },
      },
    };
    seedValue(valid);
    expect(loadPaneState()).toEqual(valid);

    const h = mountProvider();
    try {
      expect(h.api().state).toEqual(valid);
      expectConsistentLayout(h.api().state);
    } finally {
      h.unmount();
    }
  });
});
