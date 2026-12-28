"use client";

import {
  createContext,
  useContext,
  useState,
  useCallback,
  useEffect,
  useMemo,
  type ReactNode,
} from "react";
import {
  type PaneState,
  type PaneData,
  type TabData,
  type ViewKind,
  createInitialPaneState,
  createPaneData,
  createTab,
  splitPane,
  closePane,
  attachSessionToTab,
  countPanes,
  getAllPaneIds,
  resizeSplitState,
  savePaneState,
  loadPaneState,
  sanitizeViewKind,
  MAX_PANES,
} from "@/lib/panes";
import { useViewport } from "@/hooks/useViewport";

interface PaneContextValue {
  state: PaneState;
  focusedPaneId: string;
  canSplit: boolean;
  canClose: boolean;
  isMobile: boolean;
  focusPane: (paneId: string) => void;
  splitHorizontal: (paneId: string) => void;
  splitVertical: (paneId: string) => void;
  close: (paneId: string) => void;
  /** Persist a split's divider sizes (path from root, [] = root split). */
  resizeSplit: (path: number[], sizes: number[]) => void;
  // Tab management
  /** Appends + activates a tab; returns its id (so a caller can wait for
   * exactly that tab's terminal). */
  addTab: (paneId: string, view?: TabData["view"]) => string;
  closeTab: (paneId: string, tabId: string) => void;
  switchTab: (paneId: string, tabId: string) => void;
  /** Open a view as a pane tab — focusing the existing one if this pane
   * already has it, else creating it. */
  addViewTab: (paneId: string, view: ViewKind) => void;
  // Session management. attachSession records on the given tab (the one whose
  // terminal ran the attach); detachSession operates on the active tab.
  attachSession: (
    paneId: string,
    tabId: string,
    sessionId: string,
    tmuxName: string
  ) => void;
  detachSession: (paneId: string) => void;
  // Detach tabs whose session no longer exists (e.g. after deletion)
  reconcileSessions: (validSessionIds: Set<string>) => void;
  getPaneData: (paneId: string) => PaneData;
  getActiveTab: (paneId: string) => TabData | null;
}

const PaneContext = createContext<PaneContextValue | null>(null);

// Default pane data for an unknown pane lookup
const defaultPaneData: PaneData = createPaneData();

const ownPane = (
  panes: Record<string, PaneData>,
  paneId: string
): PaneData | undefined =>
  Object.prototype.hasOwnProperty.call(panes, paneId)
    ? panes[paneId]
    : undefined;

export function PaneProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<PaneState>(createInitialPaneState);
  const [hydrated, setHydrated] = useState(false);
  const { isMobile } = useViewport();

  // Load from localStorage after hydration, before rendering any pane child:
  // a throwaway pre-hydration seed pane would otherwise mount a Terminal that
  // spawns/attaches a shell and then immediately unmounts.
  useEffect(() => {
    const saved = loadPaneState();
    if (saved) {
      let migratedPanes: Record<string, PaneData> = {};
      // Only panes referenced by the layout become part of live state.
      for (const paneId of getAllPaneIds(saved.layout)) {
        const paneData = ownPane(saved.panes, paneId);
        if (!paneData) continue;
        if (Array.isArray(paneData.tabs) && paneData.tabs.length > 0) {
          const activeTabId = paneData.tabs.some(
            (tab) => tab.id === paneData.activeTabId
          )
            ? paneData.activeTabId
            : paneData.tabs[0].id;
          migratedPanes = {
            ...migratedPanes,
            [paneId]: { ...paneData, activeTabId },
          };
        } else {
          // Structural session-only pane record: wrap it in one terminal tab.
          const oldData = paneData as {
            sessionId?: unknown;
            attachedTmux?: unknown;
          };
          const tab = createTab();
          tab.sessionId =
            typeof oldData.sessionId === "string" ? oldData.sessionId : null;
          tab.attachedTmux =
            typeof oldData.attachedTmux === "string"
              ? oldData.attachedTmux
              : null;
          migratedPanes = {
            ...migratedPanes,
            [paneId]: {
              tabs: [tab],
              activeTabId: tab.id,
            },
          };
        }
      }
      setState({ ...saved, panes: migratedPanes });
    }
    setHydrated(true);
  }, []);

  // Persist state changes to localStorage (only after hydration)
  useEffect(() => {
    if (hydrated) {
      savePaneState(state);
    }
  }, [state, hydrated]);

  const focusPane = useCallback((paneId: string) => {
    // Bail when already focused — otherwise every click rebuilds the state
    // object and re-renders all PaneContext consumers for no change.
    setState((prev) =>
      prev.focusedPaneId === paneId || !ownPane(prev.panes, paneId)
        ? prev
        : { ...prev, focusedPaneId: paneId }
    );
  }, []);

  const splitHorizontal = useCallback((paneId: string) => {
    setState((prev) => {
      const newState = splitPane(prev, paneId, "horizontal");
      return newState || prev;
    });
  }, []);

  const splitVertical = useCallback((paneId: string) => {
    setState((prev) => {
      const newState = splitPane(prev, paneId, "vertical");
      return newState || prev;
    });
  }, []);

  const close = useCallback((paneId: string) => {
    setState((prev) => {
      const newState = closePane(prev, paneId);
      return newState || prev;
    });
  }, []);

  const resizeSplit = useCallback((path: number[], sizes: number[]) => {
    setState((prev) => resizeSplitState(prev, path, sizes));
  }, []);

  // Tab management
  const addTab = useCallback((paneId: string, view?: TabData["view"]) => {
    const newTab = createTab(view);
    setState((prev) => {
      const pane = ownPane(prev.panes, paneId);
      if (!pane) return prev;
      return {
        ...prev,
        panes: {
          ...prev.panes,
          [paneId]: {
            ...pane,
            tabs: [...pane.tabs, newTab],
            activeTabId: newTab.id,
          },
        },
      };
    });
    return newTab.id;
  }, []);

  // Open a view as a pane tab. At most one tab of a given view per pane:
  // if it already exists, just focus it; else append + activate a new one.
  const addViewTab = useCallback((paneId: string, view: ViewKind) => {
    const kind = sanitizeViewKind(view);
    setState((prev) => {
      const pane = ownPane(prev.panes, paneId);
      if (!pane) return prev;
      const existing = pane.tabs.find(
        (tab) => sanitizeViewKind(tab.view) === kind
      );
      if (existing) {
        if (pane.activeTabId === existing.id) return prev;
        return {
          ...prev,
          panes: {
            ...prev.panes,
            [paneId]: { ...pane, activeTabId: existing.id },
          },
        };
      }
      const newTab = createTab(kind);
      return {
        ...prev,
        panes: {
          ...prev.panes,
          [paneId]: {
            ...pane,
            tabs: [...pane.tabs, newTab],
            activeTabId: newTab.id,
          },
        },
      };
    });
  }, []);

  const closeTab = useCallback((paneId: string, tabId: string) => {
    setState((prev) => {
      const pane = ownPane(prev.panes, paneId);
      if (!pane || !pane.tabs.some((tab) => tab.id === tabId)) {
        return prev; // Ignore unknown tabs
      }

      // A pane keeps at least one tab, so closing its last tab swaps in a fresh
      // command-line tab instead of silently doing nothing. A lone blank
      // terminal tab already IS the command line, so it is left untouched.
      if (pane.tabs.length === 1) {
        const only = pane.tabs[0];
        if (only.view === "terminal" && !only.sessionId && !only.attachedTmux) {
          return prev;
        }
        const replacement = createTab();
        return {
          ...prev,
          panes: {
            ...prev.panes,
            [paneId]: {
              ...pane,
              tabs: [replacement],
              activeTabId: replacement.id,
            },
          },
        };
      }

      const newTabs = pane.tabs.filter((tab) => tab.id !== tabId);
      const newActiveTabId =
        pane.activeTabId === tabId ? newTabs[0].id : pane.activeTabId;

      return {
        ...prev,
        panes: {
          ...prev.panes,
          [paneId]: {
            ...pane,
            tabs: newTabs,
            activeTabId: newActiveTabId,
          },
        },
      };
    });
  }, []);

  const switchTab = useCallback((paneId: string, tabId: string) => {
    setState((prev) => {
      const pane = ownPane(prev.panes, paneId);
      if (
        !pane ||
        pane.activeTabId === tabId ||
        !pane.tabs.some((tab) => tab.id === tabId)
      ) {
        return prev;
      }
      return {
        ...prev,
        panes: {
          ...prev.panes,
          [paneId]: {
            ...pane,
            activeTabId: tabId,
          },
        },
      };
    });
  }, []);

  // Attach session to the tab whose terminal ran the attach
  const attachSession = useCallback(
    (paneId: string, tabId: string, sessionId: string, tmuxName: string) => {
      setState((prev) =>
        attachSessionToTab(prev, paneId, tabId, sessionId, tmuxName)
      );
    },
    []
  );

  // Detach session from active tab
  const detachSession = useCallback((paneId: string) => {
    setState((prev) => {
      const pane = ownPane(prev.panes, paneId);
      if (!pane) return prev;
      const active = pane.tabs.find((tab) => tab.id === pane.activeTabId);
      if (!active || (!active.sessionId && !active.attachedTmux)) return prev;

      const newTabs = pane.tabs.map((tab) =>
        tab.id === pane.activeTabId
          ? { ...tab, sessionId: null, attachedTmux: null }
          : tab
      );

      return {
        ...prev,
        panes: {
          ...prev.panes,
          [paneId]: { ...pane, tabs: newTabs },
        },
      };
    });
  }, []);

  // Detach any tab still pointing at a session that no longer exists, so a
  // deleted session can't leave a live orphan pane attached to it (under the
  // Tier-2 daemon the pty may outlive the DB row). Tabs are reset to empty, not
  // removed, so the pane falls back to its empty "no session" state.
  const reconcileSessions = useCallback((validSessionIds: Set<string>) => {
    setState((prev) => {
      let changed = false;
      let panes: Record<string, PaneData> = {};
      for (const [paneId, pane] of Object.entries(prev.panes)) {
        let paneChanged = false;
        const tabs = pane.tabs.map((tab) => {
          if (tab.sessionId && !validSessionIds.has(tab.sessionId)) {
            paneChanged = true;
            return { ...tab, sessionId: null, attachedTmux: null };
          }
          return tab;
        });
        panes = {
          ...panes,
          [paneId]: paneChanged ? { ...pane, tabs } : pane,
        };
        if (paneChanged) changed = true;
      }
      return changed ? { ...prev, panes } : prev;
    });
  }, []);

  const getPaneData = useCallback(
    (paneId: string): PaneData => {
      return ownPane(state.panes, paneId) ?? { ...defaultPaneData };
    },
    [state.panes]
  );

  const getActiveTab = useCallback(
    (paneId: string): TabData | null => {
      const pane = ownPane(state.panes, paneId);
      if (!pane) return null;
      return pane.tabs.find((tab) => tab.id === pane.activeTabId) || null;
    },
    [state.panes]
  );

  // On mobile: disable splits (single pane only)
  const canSplit = !isMobile && countPanes(state.layout) < MAX_PANES;
  const canClose = !isMobile && countPanes(state.layout) > 1;

  // Memoize the context value so a re-render of PaneProvider that ISN'T a pane
  // state change doesn't mint a fresh value and re-render every usePanes()
  // consumer (panes/terminals).
  const value = useMemo<PaneContextValue>(
    () => ({
      state,
      focusedPaneId: state.focusedPaneId,
      canSplit,
      canClose,
      isMobile,
      focusPane,
      splitHorizontal,
      splitVertical,
      close,
      resizeSplit,
      addTab,
      closeTab,
      switchTab,
      addViewTab,
      attachSession,
      detachSession,
      reconcileSessions,
      getPaneData,
      getActiveTab,
    }),
    [
      state,
      canSplit,
      canClose,
      isMobile,
      focusPane,
      splitHorizontal,
      splitVertical,
      close,
      resizeSplit,
      addTab,
      closeTab,
      switchTab,
      addViewTab,
      attachSession,
      detachSession,
      reconcileSessions,
      getPaneData,
      getActiveTab,
    ]
  );

  return (
    <PaneContext.Provider value={value}>
      {hydrated ? children : null}
    </PaneContext.Provider>
  );
}

export function usePanes() {
  const context = useContext(PaneContext);
  if (!context) {
    throw new Error("usePanes must be used within a PaneProvider");
  }
  return context;
}
