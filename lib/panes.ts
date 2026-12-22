// Multi-pane layout types and helpers

export type PaneLayout = PaneLayoutLeaf | PaneLayoutSplit;

export interface PaneLayoutLeaf {
  type: "leaf";
  paneId: string;
}

export interface PaneLayoutSplit {
  type: "split";
  direction: "horizontal" | "vertical";
  children: PaneLayout[];
  sizes: number[];
}

/** The kind of content a tab hosts. "terminal" is a session/shell; the rest are
 * fleet "views" that open as first-class pane tabs (like a session) instead of a
 * modal — added incrementally as each view is decoupled from its dialog. */
export type ViewKind =
  | "terminal"
  | "workflows"
  | "dispatch"
  | "analytics"
  | "verdict-inbox"
  | "fleet-board"
  | "fleet-management"
  | "best-of-n"
  | "live-wall"
  | "agent-monitor"
  | "activity"
  | "tasks"
  | "projects";

export interface TabData {
  id: string;
  sessionId: string | null;
  attachedTmux: string | null;
  /** Non-terminal tab kind. Undefined is treated as "terminal" for backward
   * compatibility with persisted pane state from before view tabs existed. */
  view?: ViewKind;
  /** Best-of-N run id — set when view === "best-of-n". */
  bonRunId?: string;
}

/** A non-terminal view tab (opens a fleet view as a pane, not a modal). */
export function isViewTab(view: TabData["view"]): boolean {
  return view != null && view !== "terminal";
}

/** Hidden view tabs stay mounted to keep their state — except stateless views
 * that are costly in the background: the Live Wall (a WebSocket per agent
 * terminal + a screen wake lock) and the Agent Monitor (a host-wide process and
 * port scan every 15s). Those mount only while visible. */
export function keepViewMountedWhenHidden(view: TabData["view"]): boolean {
  return view !== "live-wall" && view !== "agent-monitor";
}

export interface PaneData {
  tabs: TabData[];
  activeTabId: string;
}

export interface PaneState {
  layout: PaneLayout;
  focusedPaneId: string;
  panes: Record<string, PaneData>;
}

/**
 * Where a session picked in `pane` should go. The caller attaches only through
 * the returned tab's OWN terminal, after activating it, with that tab's own
 * `attachedTmux` driving the tmux detach — never through some other hidden
 * tab's terminal (that Ctrl-C's its agent and types the attach command into it
 * as a prompt).
 * - "attach": the active tab is a terminal — attach in place (as before);
 * - "show": a terminal tab already shows the session — just switch to it;
 * - "attach" to the first terminal tab when `reuseTerminalTab` (the mobile
 *   layout: no tab strip to find or close hidden tabs, so don't add any);
 * - "new": otherwise, open it in a new tab.
 */
export type AttachTarget =
  { kind: "attach" | "show"; tab: TabData } | { kind: "new" };

export function attachTarget(
  pane: PaneData | undefined,
  sessionId: string,
  reuseTerminalTab: boolean
): AttachTarget {
  const active = pane?.tabs.find((tab) => tab.id === pane.activeTabId);
  if (active && !isViewTab(active.view)) return { kind: "attach", tab: active };
  const terminals = pane?.tabs.filter((tab) => !isViewTab(tab.view)) ?? [];
  const showing = terminals.find((tab) => tab.sessionId === sessionId);
  if (showing) return { kind: "show", tab: showing };
  if (reuseTerminalTab && terminals[0]) {
    return { kind: "attach", tab: terminals[0] };
  }
  return { kind: "new" };
}

/**
 * Where a session opened FROM A VIEW (Live Wall, Fleet Board, Best-of-N, …)
 * goes: beside the view, never over the active terminal — a late open (Pick
 * winner waits for the server) must not replace a terminal the user switched
 * to meanwhile. A terminal tab already showing it is shown; else a new tab,
 * except in the mobile layout, which reuses a tab as `attachTarget` does.
 */
export function viewOpenTarget(
  pane: PaneData | undefined,
  sessionId: string,
  reuseTerminalTab: boolean
): AttachTarget {
  const showing = pane?.tabs.find(
    (tab) => !isViewTab(tab.view) && tab.sessionId === sessionId
  );
  if (showing) return { kind: "show", tab: showing };
  return reuseTerminalTab
    ? attachTarget(pane, sessionId, true)
    : { kind: "new" };
}

export interface AttachPick {
  session: { id: string };
}

/**
 * One attach per terminal at a time: a second pick while one runs would
 * interleave its tmux keys with the first's (a double-click, a held
 * Alt+arrow). `pending` maps a busy terminal's key to the pick parked behind
 * it. `startAttach` claims the key, or parks `pick` (the latest wins) and
 * returns false. `finishAttach` frees the key and returns the parked pick to
 * run next, or null — also when it repeats the pick that just ran.
 */
export function startAttach<P extends AttachPick>(
  pending: Map<string, P | null>,
  key: string,
  pick: P
): boolean {
  if (pending.has(key)) {
    pending.set(key, pick);
    return false;
  }
  pending.set(key, null);
  return true;
}

export function finishAttach<P extends AttachPick>(
  pending: Map<string, P | null>,
  key: string,
  ran: P
): P | null {
  const next = pending.get(key) ?? null;
  pending.delete(key);
  return next && next.session.id !== ran.session.id ? next : null;
}

/**
 * Record a session on ONE specific tab — the tab whose terminal ran the attach.
 * Not "the active tab": that can change while the attach is in flight. No-op
 * when the pane or tab is gone.
 */
export function attachSessionToTab(
  state: PaneState,
  paneId: string,
  tabId: string,
  sessionId: string,
  tmuxName: string
): PaneState {
  const pane = state.panes[paneId];
  if (!pane || !pane.tabs.some((tab) => tab.id === tabId)) return state;
  return {
    ...state,
    panes: {
      ...state.panes,
      [paneId]: {
        ...pane,
        tabs: pane.tabs.map((tab) =>
          tab.id === tabId ? { ...tab, sessionId, attachedTmux: tmuxName } : tab
        ),
      },
    },
  };
}

// Generate unique tab ID
export function generateTabId(): string {
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

// Create a new tab. Defaults to a terminal tab for backward compatibility.
export function createTab(view: TabData["view"] = "terminal"): TabData {
  return {
    id: generateTabId(),
    sessionId: null,
    attachedTmux: null,
    view,
  };
}

/** Show a Best-of-N run in `pane`: focus its tab if it's already open; else,
 * when `reuseTab` (the mobile layout: no tab strip to find or close tabs, so
 * don't pile them up), reuse the pane's Best-of-N tab; else open a new one.
 * A replaced run keeps running, like one whose tab was closed on desktop. */
export function showBonRun(
  pane: PaneData,
  runId: string,
  reuseTab: boolean
): PaneData {
  const bonTabs = pane.tabs.filter((tab) => tab.view === "best-of-n");
  const existing =
    bonTabs.find((tab) => tab.bonRunId === runId) ??
    (reuseTab ? bonTabs[0] : undefined);
  if (existing) {
    return {
      ...pane,
      tabs: pane.tabs.map((tab) =>
        tab.id === existing.id ? { ...tab, bonRunId: runId } : tab
      ),
      activeTabId: existing.id,
    };
  }
  const newTab: TabData = { ...createTab("best-of-n"), bonRunId: runId };
  return { ...pane, tabs: [...pane.tabs, newTab], activeTabId: newTab.id };
}

// Create initial pane data with one tab
export function createPaneData(): PaneData {
  const tab = createTab();
  return {
    tabs: [tab],
    activeTabId: tab.id,
  };
}

export const MAX_PANES = 4;

// Generate unique pane ID
export function generatePaneId(): string {
  return `pane-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

// Create initial state with a single pane holding one blank terminal tab.
// A NEW/EMPTY workspace (nothing saved) opens there; PaneContext hydration
// still replaces this with a returning operator's saved layout unchanged.
export function createInitialPaneState(): PaneState {
  const paneId = generatePaneId();
  const tab = createTab();
  return {
    layout: { type: "leaf", paneId },
    focusedPaneId: paneId,
    panes: {
      [paneId]: {
        tabs: [tab],
        activeTabId: tab.id,
      },
    },
  };
}

// Count total panes in layout
export function countPanes(layout: PaneLayout): number {
  if (layout.type === "leaf") {
    return 1;
  }
  return layout.children.reduce((sum, child) => sum + countPanes(child), 0);
}

// Find and replace a pane in the layout
export function replacePane(
  layout: PaneLayout,
  targetPaneId: string,
  newLayout: PaneLayout
): PaneLayout {
  if (layout.type === "leaf") {
    return layout.paneId === targetPaneId ? newLayout : layout;
  }
  return {
    ...layout,
    children: layout.children.map((child) =>
      replacePane(child, targetPaneId, newLayout)
    ),
  };
}

// Split a pane
export function splitPane(
  state: PaneState,
  paneId: string,
  direction: "horizontal" | "vertical"
): PaneState | null {
  if (countPanes(state.layout) >= MAX_PANES) {
    return null; // Max panes reached
  }

  const newPaneId = generatePaneId();
  const newSplit: PaneLayoutSplit = {
    type: "split",
    direction,
    children: [
      { type: "leaf", paneId },
      { type: "leaf", paneId: newPaneId },
    ],
    sizes: [50, 50],
  };

  return {
    layout: replacePane(state.layout, paneId, newSplit),
    focusedPaneId: newPaneId,
    panes: {
      ...state.panes,
      [newPaneId]: createPaneData(),
    },
  };
}

// Remove a pane from layout and return the remaining layout
function removePaneFromLayout(
  layout: PaneLayout,
  paneId: string
): PaneLayout | null {
  if (layout.type === "leaf") {
    return layout.paneId === paneId ? null : layout;
  }

  const newChildren: PaneLayout[] = [];
  for (const child of layout.children) {
    const result = removePaneFromLayout(child, paneId);
    if (result !== null) {
      newChildren.push(result);
    }
  }

  if (newChildren.length === 0) {
    return null;
  }
  if (newChildren.length === 1) {
    return newChildren[0]; // Collapse single-child splits
  }

  // Redistribute sizes
  const totalSize = layout.sizes.reduce((a, b) => a + b, 0);
  const newSizes = newChildren.map(() => totalSize / newChildren.length);

  return {
    ...layout,
    children: newChildren,
    sizes: newSizes,
  };
}

// Close a pane
export function closePane(state: PaneState, paneId: string): PaneState | null {
  if (countPanes(state.layout) <= 1) {
    return null; // Can't close last pane
  }

  const newLayout = removePaneFromLayout(state.layout, paneId);
  if (!newLayout) {
    return null;
  }

  const { [paneId]: _, ...remainingPanes } = state.panes;

  // If focused pane was closed, focus first remaining pane
  let newFocusedId = state.focusedPaneId;
  if (paneId === state.focusedPaneId) {
    newFocusedId = Object.keys(remainingPanes)[0];
  }

  return {
    layout: newLayout,
    focusedPaneId: newFocusedId,
    panes: remainingPanes,
  };
}

// Get all pane IDs from layout
export function getAllPaneIds(layout: PaneLayout): string[] {
  if (layout.type === "leaf") {
    return [layout.paneId];
  }
  return layout.children.flatMap(getAllPaneIds);
}

// localStorage key for persisting pane state
const PANE_STATE_KEY = "stoa-pane-state";

export function savePaneState(state: PaneState): void {
  try {
    localStorage.setItem(PANE_STATE_KEY, JSON.stringify(state));
  } catch {
    // localStorage might be unavailable
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// A leaf names its pane; a split has children, each a layout.
const isLayout = (value: unknown): boolean =>
  isObject(value) &&
  (value.type === "leaf"
    ? typeof value.paneId === "string"
    : value.type === "split" &&
      Array.isArray(value.children) &&
      value.children.length > 0 &&
      value.children.every(isLayout));

export function loadPaneState(): PaneState | null {
  try {
    const saved = localStorage.getItem(PANE_STATE_KEY);
    if (saved) {
      const state: PaneState = JSON.parse(saved);
      // Start fresh from a shape Stoa never writes, rather than crash the
      // hydration (`"tabs" in null`, a null tab) on every load until storage
      // is cleared. Old-format panes (no `tabs` array) still migrate.
      if (!isObject(state) || !isLayout(state.layout)) return null;
      if (!isObject(state.panes)) return null;
      const byId = state.panes;
      if (!getAllPaneIds(state.layout).every((id) => isObject(byId[id]))) {
        return null;
      }
      const panes = Object.values(state.panes);
      const wellFormed = panes.every(
        (pane) =>
          isObject(pane) &&
          (!Array.isArray(pane.tabs) || pane.tabs.every(isObject))
      );
      if (!wellFormed) return null;
      // A view never runs a session; an old bug stamped one onto view tabs,
      // which then mislabeled the pane and Alt+arrow's starting point. The
      // removed My Stoa view ("ask") sanitizes to a plain terminal tab — its
      // pane must never come back blank or sessionless-stamped.
      for (const pane of panes) {
        for (const tab of Array.isArray(pane.tabs) ? pane.tabs : []) {
          if (tab.view === ("ask" as ViewKind)) {
            tab.view = "terminal";
            tab.sessionId = null;
            tab.attachedTmux = null;
          }
          if (isViewTab(tab.view)) {
            tab.sessionId = null;
            tab.attachedTmux = null;
          }
        }
      }
      return state;
    }
  } catch {
    // localStorage might be unavailable or data corrupt
  }
  return null;
}
