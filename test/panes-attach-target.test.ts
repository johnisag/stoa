import { readFileSync } from "fs";
import { join } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachSessionToTab,
  attachTarget,
  finishAttach,
  loadPaneState,
  startAttach,
  viewOpenTarget,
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

const pane = (activeTabId: string, tabs: TabData[]): PaneData => ({
  activeTabId,
  tabs,
});

describe("attachTarget — never another tab's hidden terminal", () => {
  // tab-a runs agent A; tab-b shows s1; the Tasks view is active.
  const onView = pane("tab-v", [
    tab("tab-a", { sessionId: "sA", attachedTmux: "stoa-a" }),
    // A view tab stamped with a session by the old bug must not count.
    tab("tab-v", { view: "tasks", sessionId: "s2" }),
    tab("tab-b", { sessionId: "s1" }),
  ]);

  it("attaches in place when the active tab is a terminal (legacy view-less too)", () => {
    const p = pane("tab-a", [tab("tab-a"), tab("tab-b", { sessionId: "s1" })]);
    expect(attachTarget(p, "s9", false)).toEqual({
      kind: "attach",
      tab: p.tabs[0],
    });
    const legacy = pane("tab-l", [tab("tab-l", { view: undefined })]);
    expect(attachTarget(legacy, "s9", true).kind).toBe("attach");
  });

  it("from a view, switches to the terminal tab already showing the session", () => {
    expect(attachTarget(onView, "s1", false)).toEqual({
      kind: "show",
      tab: onView.tabs[2],
    });
    expect(attachTarget(onView, "s1", true).kind).toBe("show");
  });

  it("from a view on desktop, opens a new tab rather than borrow tab-a", () => {
    expect(attachTarget(onView, "s2", false)).toEqual({ kind: "new" });
  });

  it("from a view in the mobile layout, reuses the first terminal tab (no hidden pile-up)", () => {
    expect(attachTarget(onView, "s2", true)).toEqual({
      kind: "attach",
      tab: onView.tabs[0],
    });
  });

  it("opens a new tab when the pane has no terminal tab or is missing", () => {
    const viewsOnly = pane("tab-v", [tab("tab-v", { view: "projects" })]);
    expect(attachTarget(viewsOnly, "s1", true)).toEqual({ kind: "new" });
    expect(attachTarget(undefined, "s1", true)).toEqual({ kind: "new" });
  });
});

describe("attachSessionToTab", () => {
  const state = (): PaneState => ({
    layout: { type: "leaf", paneId: "p1" },
    focusedPaneId: "p1",
    panes: {
      p1: pane("tab-v", [tab("tab-a"), tab("tab-v", { view: "tasks" })]),
    },
  });

  it("stamps the tab whose terminal ran the attach, not the active tab", () => {
    const next = attachSessionToTab(state(), "p1", "tab-a", "s2", "stoa-s2");
    expect(next.panes.p1.tabs).toEqual([
      tab("tab-a", { sessionId: "s2", attachedTmux: "stoa-s2" }),
      tab("tab-v", { view: "tasks" }),
    ]);
  });

  it("is a no-op when the tab or pane disappeared mid-attach", () => {
    const before = state();
    expect(attachSessionToTab(before, "p1", "gone", "s2", "x")).toBe(before);
    expect(attachSessionToTab(before, "p9", "tab-a", "s2", "x")).toBe(before);
  });
});

describe("loadPaneState", () => {
  afterEach(() => vi.unstubAllGlobals());

  const stubSaved = (value: unknown) =>
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(value) });

  it("clears sessions stamped onto view tabs, keeps terminal tabs, and sanitizes excluded views", () => {
    stubSaved({
      layout: { type: "leaf", paneId: "p1" },
      focusedPaneId: "p1",
      panes: {
        p1: pane("tab-v", [
          tab("tab-a", { sessionId: "s1", attachedTmux: "stoa-s1" }),
          tab("tab-v", {
            view: "projects",
            sessionId: "s2",
            attachedTmux: "x",
          }),
          {
            ...tab("tab-legacy"),
            view: "workflows" as unknown as TabData["view"],
            sessionId: "s3",
            attachedTmux: "y",
          },
        ]),
      },
    });
    expect(loadPaneState()?.panes.p1.tabs).toEqual([
      tab("tab-a", { sessionId: "s1", attachedTmux: "stoa-s1" }),
      tab("tab-v", { view: "projects" }),
      tab("tab-legacy", { view: "terminal" }),
    ]);
  });

  it("starts fresh from shapes that would crash the hydration", () => {
    const layout = { type: "leaf", paneId: "p1" };
    for (const odd of [
      { layout, panes: { p1: null } },
      { layout, panes: { p1: { tabs: [null], activeTabId: "x" } } },
      { layout, panes: { p1: { tabs: [7] } } },
      { layout, panes: [] },
      { layout },
      { panes: {} },
      [],
      null,
      7,
      // Layouts that would crash the renderer or leave a leaf without a pane.
      { layout: {}, panes: {} },
      { layout: { type: "split" }, panes: {} },
      { layout: { type: "split", children: [] }, panes: {} },
      { layout: { type: "split", children: [layout, null] }, panes: {} },
      { layout: { type: "leaf", paneId: 7 }, panes: {} },
      { layout: { type: "leaf", paneId: "p9" }, panes: { p1: pane("t", []) } },
    ]) {
      stubSaved(odd);
      expect(loadPaneState(), JSON.stringify(odd)).toBeNull();
    }
  });

  it("loads a nested split whose every leaf has a pane", () => {
    const saved = {
      layout: {
        type: "split",
        direction: "horizontal",
        sizes: [50, 50],
        children: [
          { type: "leaf", paneId: "p1" },
          {
            type: "split",
            direction: "vertical",
            sizes: [50, 50],
            children: [
              { type: "leaf", paneId: "p2" },
              { type: "leaf", paneId: "p3" },
            ],
          },
        ],
      },
      focusedPaneId: "p1",
      panes: {
        p1: pane("t1", [tab("t1")]),
        p2: pane("t2", [tab("t2")]),
        p3: pane("t3", [tab("t3")]),
      },
    };
    stubSaved(saved);
    expect(loadPaneState()).toEqual(saved);
  });

  it("still loads old-format panes (no tabs array) for PaneContext to migrate", () => {
    const old = {
      layout: { type: "leaf", paneId: "p1" },
      focusedPaneId: "p1",
      panes: {
        p1: { sessionId: "s1", attachedTmux: "stoa-s1" },
        p2: { tabs: 7 },
      },
    };
    stubSaved(old);
    expect(loadPaneState()).toEqual(old);
  });
});

describe("viewOpenTarget — a view opens a session beside itself", () => {
  // The user switched from a view tab to terminal tab-a before an async
  // open came back; tab-b already shows s1.
  const onTerminal = pane("tab-a", [
    tab("tab-a", { sessionId: "sA", attachedTmux: "stoa-a" }),
    tab("tab-v", { view: "files" }),
    tab("tab-b", { sessionId: "s1" }),
  ]);

  it("switches to a terminal tab already showing the session", () => {
    expect(viewOpenTarget(onTerminal, "s1", false)).toEqual({
      kind: "show",
      tab: onTerminal.tabs[2],
    });
    expect(viewOpenTarget(onTerminal, "s1", true).kind).toBe("show");
  });

  it("on desktop, opens a new tab — never replaces the active terminal", () => {
    expect(viewOpenTarget(onTerminal, "s2", false)).toEqual({ kind: "new" });
    expect(viewOpenTarget(undefined, "s2", false)).toEqual({ kind: "new" });
  });

  it("ignores a view tab stamped with the session", () => {
    const stamped = pane("tab-v", [
      tab("tab-v", { view: "git", sessionId: "s1" }),
    ]);
    expect(viewOpenTarget(stamped, "s1", false)).toEqual({ kind: "new" });
  });

  it("in the mobile layout, reuses a terminal tab as attachTarget does", () => {
    expect(viewOpenTarget(onTerminal, "s2", true)).toEqual({
      kind: "attach",
      tab: onTerminal.tabs[0],
    });
  });
});

describe("startAttach / finishAttach — one attach per terminal", () => {
  type Pick = { session: { id: string }; n: number };
  const pick = (id: string, n = 0): Pick => ({ session: { id }, n });

  it("runs the first pick, parks the latest behind it, then hands it over", () => {
    const pending = new Map<string, Pick | null>();
    const a = pick("sA");
    expect(startAttach(pending, "p1:t1", a)).toBe(true);
    expect(startAttach(pending, "p1:t1", pick("sB"))).toBe(false);
    const c = pick("sC");
    expect(startAttach(pending, "p1:t1", c)).toBe(false);
    // Another terminal is independent.
    expect(startAttach(pending, "p1:t2", pick("sB"))).toBe(true);
    expect(finishAttach(pending, "p1:t1", a)).toBe(c);
    expect(pending.has("p1:t1")).toBe(false);
    expect(startAttach(pending, "p1:t1", c)).toBe(true);
  });

  it("drops a parked repeat of the pick that just ran (a double-click)", () => {
    const pending = new Map<string, Pick | null>();
    const a = pick("sA", 1);
    startAttach(pending, "k", a);
    startAttach(pending, "k", pick("sA", 2));
    expect(finishAttach(pending, "k", a)).toBeNull();
    expect(pending.size).toBe(0);
  });

  it("frees the terminal when nothing was parked", () => {
    const pending = new Map<string, Pick | null>();
    const a = pick("sA");
    startAttach(pending, "k", a);
    expect(finishAttach(pending, "k", a)).toBeNull();
    expect(startAttach(pending, "k", pick("sB"))).toBe(true);
  });
});

describe("attachToSession wiring (app/page.tsx)", () => {
  // Whitespace-free so prettier reflow can't hide a regression.
  const squash = (code: string) => code.replace(/\s+/g, "");
  const page = squash(
    readFileSync(join(process.cwd(), "app", "page.tsx"), "utf8")
  );

  it("routes through attachTarget and waits for its own new tab's terminal", () => {
    expect(page).toContain(
      squash(
        'const target: AttachTarget = parkedTab ? { kind: "attach", tab: parkedTab } : fromView ? viewOpenTarget(pane, session.id, isMobile) : attachTarget(pane, session.id, isMobile);'
      )
    );
    expect(page).toContain(
      squash(
        "const tabId = addTab(paneId); const key = `${paneId}:${tabId}`; const pick = { session }; startAttach(attachingRef.current, key, pick); try { for (let i = 0; i < 100 && !terminalRefs.current.has(key); i++)"
      )
    );
  });

  it("falls back to the focused pane for a pane closed meanwhile", () => {
    expect(page).toContain(
      squash(
        "const paneId = paneState.panes[requestedPaneId] ? requestedPaneId : focusedPaneId;"
      )
    );
  });

  it("moves pane focus with keyboard focus when a session opens", () => {
    expect(page).toContain(
      squash(
        "focusPane(paneId); terminal.focus(); }, [attachSession, focusPane]"
      )
    );
  });

  it("always detaches before a tmux attach (the tab's record can lag)", () => {
    expect(page).toContain(
      squash('if (backend === "tmux") { terminal.sendInput(')
    );
    expect(page).not.toContain(squash("if (tab.attachedTmux) {"));
  });

  it("attaches after an await through the latest attachToSession", () => {
    expect(page).toContain(
      squash("setTimeout(() => attachToSessionRef.current(data.session), 100);")
    );
    expect(page).toContain(
      squash(
        "setTimeout(() => { attachToSessionRef.current(data.session); }, 100);"
      )
    );
  });

  it("opens a view's session beside the view, through the latest attach", () => {
    expect(page).toContain(
      squash(
        "void attachToSessionRef.current(session, paneId, { fromView: true });"
      )
    );
  });

  it("serializes attaches per terminal and runs the parked pick in the same tab", () => {
    // The lock comes before the terminal lookup, so a pick into a tab whose
    // terminal is still connecting parks rather than toasts.
    expect(page).toContain(
      squash(
        "const pick = { session }; if (!startAttach(attachingRef.current, key, pick)) return; try { const terminal = terminalRefs.current.get(key);"
      )
    );
    expect(page).toContain(
      squash(
        "} finally { const next = finishAttach(attachingRef.current, key, pick); if (next) { void attachToSessionRef.current(next.session, paneId, { tabId: tab.id"
      )
    );
    expect(page).toContain(
      squash(
        "} finally { const next = finishAttach(attachingRef.current, key, pick); if (next) { void attachToSessionRef.current(next.session, paneId, { tabId }); } }"
      )
    );
    expect(page).toContain(squash("if (tabId && !parkedTab) return;"));
  });
});
