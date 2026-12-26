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

/** The final pane tab destinations. "terminal" is the session/shell tab (UI
 * label "Sessions"); the remaining kinds are first-class view tabs. */
export const VIEW_KINDS = [
  "terminal",
  "projects",
  "tasks",
  "search",
  "files",
  "git",
] as const;

export type ViewKind = (typeof VIEW_KINDS)[number];

const VIEW_KIND_SET: ReadonlySet<string> = new Set<string>(VIEW_KINDS);

export function isViewKind(value: unknown): value is ViewKind {
  return typeof value === "string" && VIEW_KIND_SET.has(value);
}

/** Generic sanitizer for untrusted view kinds: unknown values become terminal. */
export function sanitizeViewKind(value: unknown): ViewKind {
  return isViewKind(value) ? value : "terminal";
}

export interface TabData {
  id: string;
  sessionId: string | null;
  attachedTmux: string | null;
  /** Tab kind; a missing value in in-memory data is treated as "terminal". */
  view?: ViewKind;
}

/** A non-terminal tab. Only terminal tabs own a session/terminal attach. */
export function isViewTab(view: TabData["view"]): boolean {
  return typeof view === "string" && view !== "terminal";
}

/** All remaining non-terminal views keep their state mounted while hidden. */
export function keepViewMountedWhenHidden(view: TabData["view"]): boolean {
  return isViewTab(view);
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
 * Where a session opened FROM A VIEW goes: beside the view, never over the
 * active terminal — a late open (it waits for the server) must not replace a
 * terminal the user switched to meanwhile. A terminal tab already showing it is
 * shown; else a new tab, except in the mobile layout, which reuses a tab as
 * `attachTarget` does.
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
 * Record a session on ONE specific terminal tab — the tab whose terminal ran
 * the attach. Never stamps a view tab. No-op when the pane or tab is gone.
 */
export function attachSessionToTab(
  state: PaneState,
  paneId: string,
  tabId: string,
  sessionId: string,
  tmuxName: string
): PaneState {
  const pane = hasOwn(state.panes, paneId) ? state.panes[paneId] : undefined;
  const target = pane?.tabs.find((tab) => tab.id === tabId);
  if (!pane || !target || isViewTab(target.view)) return state;
  if (target.sessionId === sessionId && target.attachedTmux === tmuxName) {
    return state;
  }
  return {
    ...state,
    panes: {
      ...state.panes,
      [paneId]: {
        ...pane,
        tabs: pane.tabs.map((tab) =>
          tab.id === tabId
            ? { ...tab, view: "terminal", sessionId, attachedTmux: tmuxName }
            : tab
        ),
      },
    },
  };
}

// Generate unique tab ID
export function generateTabId(): string {
  return `tab-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

// Create a new tab. Defaults to a terminal tab.
export function createTab(view: TabData["view"] = "terminal"): TabData {
  return {
    id: generateTabId(),
    sessionId: null,
    attachedTmux: null,
    view: sanitizeViewKind(view),
  };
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
  if (
    !hasOwn(state.panes, paneId) ||
    !getAllPaneIds(state.layout).includes(paneId)
  ) {
    return null;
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

  const sizes = equalSizes(newChildren.length);
  return {
    ...layout,
    children: newChildren,
    sizes,
  };
}

// Close a pane
export function closePane(state: PaneState, paneId: string): PaneState | null {
  if (
    countPanes(state.layout) <= 1 ||
    !getAllPaneIds(state.layout).includes(paneId)
  ) {
    return null; // Can't close last or unknown pane
  }

  const newLayout = removePaneFromLayout(state.layout, paneId);
  if (!newLayout) {
    return null;
  }

  const { [paneId]: _, ...remainingPanes } = state.panes;
  const remainingIds = getAllPaneIds(newLayout);

  // If focused pane was closed, focus first remaining pane in layout order.
  const newFocusedId =
    paneId === state.focusedPaneId ||
    !remainingIds.includes(state.focusedPaneId)
      ? remainingIds[0]
      : state.focusedPaneId;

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

function equalSizes(count: number): number[] {
  const base = Math.floor(100000 / count) / 1000;
  const sizes = Array.from({ length: count }, () => base);
  sizes[count - 1] = Number((100 - base * (count - 1)).toFixed(3));
  return sizes;
}

function normalizeSizes(
  sizes: readonly unknown[],
  count: number
): number[] | null {
  if (
    count < 1 ||
    sizes.length !== count ||
    !sizes.every(
      (size) => typeof size === "number" && Number.isFinite(size) && size > 0
    )
  ) {
    return null;
  }
  const numbers = sizes as number[];
  // Scale relative to the largest value so huge finite inputs can't overflow
  // the sum to Infinity.
  const max = Math.max(...numbers);
  const ratios = numbers.map((size) => size / max);
  const total = ratios.reduce((sum, ratio) => sum + ratio, 0);
  const rounded = ratios.map(
    (ratio) => Math.round((ratio / total) * 100000) / 1000
  );
  if (rounded.some((size) => size < 0.001)) return equalSizes(count);
  const roundedTotal = rounded.reduce((sum, size) => sum + size, 0);
  rounded[count - 1] = Number(
    (rounded[count - 1] + (100 - roundedTotal)).toFixed(3)
  );
  return rounded.every((size) => size > 0) ? rounded : equalSizes(count);
}

function sameSizes(a: readonly number[], b: readonly number[]): boolean {
  return a.length === b.length && a.every((size, i) => size === b[i]);
}

/**
 * Pure divider resize: updates the split at `path` (`[]` is the root split,
 * each step a child index) to `sizes` normalized to 100%. Invalid sizes or a
 * missing path return the original layout reference unchanged.
 */
export function updateSplitSizes(
  layout: PaneLayout,
  path: readonly number[],
  sizes: readonly number[]
): PaneLayout {
  if (layout.type !== "split") return layout;
  if (path.length > 0) {
    const [index, ...rest] = path;
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= layout.children.length
    ) {
      return layout;
    }
    const updatedChild = updateSplitSizes(layout.children[index], rest, sizes);
    if (updatedChild === layout.children[index]) return layout;
    const children = layout.children.slice();
    children[index] = updatedChild;
    return { ...layout, children };
  }

  const nextSizes = normalizeSizes(sizes, layout.children.length);
  if (!nextSizes || sameSizes(layout.sizes, nextSizes)) return layout;
  return { ...layout, sizes: nextSizes };
}

/** Pure PaneState wrapper around `updateSplitSizes`. */
export function resizeSplitState(
  state: PaneState,
  path: readonly number[],
  sizes: readonly number[]
): PaneState {
  const layout = updateSplitSizes(state.layout, path, sizes);
  return layout === state.layout ? state : { ...state, layout };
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

const hasOwn = (record: object, key: string): boolean =>
  Object.prototype.hasOwnProperty.call(record, key);

const defineOwn = (
  target: Record<string, unknown>,
  key: string,
  value: unknown
): void => {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
};

const isDirection = (value: unknown): value is "horizontal" | "vertical" =>
  value === "horizontal" || value === "vertical";

// A leaf names its pane; a split has a direction, >=2 child layouts, and one
// positive finite size per child.
const isLayout = (value: unknown): value is PaneLayout =>
  isObject(value) &&
  (value.type === "leaf"
    ? typeof value.paneId === "string" && value.paneId.length > 0
    : value.type === "split" &&
      isDirection(value.direction) &&
      Array.isArray(value.children) &&
      value.children.length >= 2 &&
      value.children.every(isLayout) &&
      Array.isArray(value.sizes) &&
      value.sizes.length === value.children.length &&
      value.sizes.every(
        (size) => typeof size === "number" && Number.isFinite(size) && size > 0
      ));

function sanitizeLayoutSizes(layout: PaneLayout): PaneLayout {
  if (layout.type === "leaf") return layout;
  const children = layout.children.map(sanitizeLayoutSizes);
  const normalized =
    normalizeSizes(layout.sizes, children.length) ?? layout.sizes;
  const childrenSame = children.every(
    (child, index) => child === layout.children[index]
  );
  if (childrenSame && sameSizes(normalized, layout.sizes)) return layout;
  return { ...layout, children, sizes: normalized };
}

const isPersistedTab = (
  value: unknown
): value is Record<string, unknown> & { id: string } =>
  isObject(value) && typeof value.id === "string" && value.id.length > 0;

/**
 * One generic rule, with no per-name special cases:
 * - terminal (or missing view) keeps its string session/tmux identity;
 * - every other tab (a real view or an unknown view kind) owns no session and
 *   sanitizes its view through `sanitizeViewKind` (unknown -> "terminal").
 */
function sanitizeTab(tab: Record<string, unknown> & { id: string }): TabData {
  const view = tab.view;
  if (view === "terminal" || view == null) {
    return {
      id: tab.id,
      sessionId: typeof tab.sessionId === "string" ? tab.sessionId : null,
      attachedTmux:
        typeof tab.attachedTmux === "string" ? tab.attachedTmux : null,
      view: "terminal",
    };
  }
  return {
    id: tab.id,
    sessionId: null,
    attachedTmux: null,
    view: sanitizeViewKind(view),
  };
}

export function loadPaneState(): PaneState | null {
  try {
    const saved = localStorage.getItem(PANE_STATE_KEY);
    if (!saved) return null;
    const parsed: unknown = JSON.parse(saved);
    if (
      !isObject(parsed) ||
      !isLayout(parsed.layout) ||
      !isObject(parsed.panes)
    ) {
      return null;
    }
    const rawPanes = parsed.panes;

    const layout = sanitizeLayoutSizes(parsed.layout);
    const paneIds = getAllPaneIds(layout);
    if (
      paneIds.length === 0 ||
      paneIds.length > MAX_PANES ||
      new Set(paneIds).size !== paneIds.length ||
      !paneIds.every((id) => hasOwn(rawPanes, id) && isObject(rawPanes[id])) ||
      !Object.values(rawPanes).every(isObject)
    ) {
      return null;
    }

    // Validate modern tab arrays before normalizing them. Session-only pane
    // records (no `tabs` array) pass through for PaneContext's structural load.
    for (const id of paneIds) {
      const pane = rawPanes[id] as Record<string, unknown>;
      if (Array.isArray(pane.tabs)) {
        if (
          pane.tabs.length === 0 ||
          !pane.tabs.every(isPersistedTab) ||
          new Set(pane.tabs.map((tab) => tab.id)).size !== pane.tabs.length
        ) {
          return null;
        }
      }
    }

    const panes: Record<string, unknown> = {};
    for (const [paneId, rawPane] of Object.entries(rawPanes)) {
      const pane = rawPane as Record<string, unknown>;
      if (Array.isArray(pane.tabs)) {
        const tabs = pane.tabs.filter(isPersistedTab).map(sanitizeTab);
        const activeTabId = tabs.some((tab) => tab.id === pane.activeTabId)
          ? (pane.activeTabId as string)
          : tabs[0].id;
        defineOwn(panes, paneId, { ...pane, tabs, activeTabId });
      } else {
        defineOwn(panes, paneId, pane);
      }
    }

    const focusedPaneId =
      typeof parsed.focusedPaneId === "string" &&
      paneIds.includes(parsed.focusedPaneId)
        ? parsed.focusedPaneId
        : paneIds[0];

    return {
      layout,
      focusedPaneId,
      panes: panes as Record<string, PaneData>,
    };
  } catch {
    // localStorage might be unavailable or data corrupt
  }
  return null;
}
