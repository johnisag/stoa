import { readFileSync } from "fs";
import { join } from "path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  attachSessionToTab,
  attachTarget,
  loadPaneState,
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
  // tab-a runs agent A; tab-b shows s1; the Live Wall view is active.
  const onView = pane("tab-v", [
    tab("tab-a", { sessionId: "sA", attachedTmux: "stoa-a" }),
    // A view tab stamped with a session by the old bug must not count.
    tab("tab-v", { view: "live-wall", sessionId: "s2" }),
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
    const viewsOnly = pane("tab-v", [tab("tab-v", { view: "ask" })]);
    expect(attachTarget(viewsOnly, "s1", true)).toEqual({ kind: "new" });
    expect(attachTarget(undefined, "s1", true)).toEqual({ kind: "new" });
  });
});

describe("attachSessionToTab", () => {
  const state = (): PaneState => ({
    layout: { type: "leaf", paneId: "p1" },
    focusedPaneId: "p1",
    panes: {
      p1: pane("tab-v", [tab("tab-a"), tab("tab-v", { view: "live-wall" })]),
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

describe("loadPaneState", () => {
  afterEach(() => vi.unstubAllGlobals());

  const stubSaved = (value: unknown) =>
    vi.stubGlobal("localStorage", { getItem: () => JSON.stringify(value) });

  it("clears sessions the old bug stamped onto view tabs, keeps terminal tabs", () => {
    stubSaved({
      layout: { type: "leaf", paneId: "p1" },
      focusedPaneId: "p1",
      panes: {
        p1: pane("tab-v", [
          tab("tab-a", { sessionId: "s1", attachedTmux: "stoa-s1" }),
          tab("tab-v", { view: "ask", sessionId: "s2", attachedTmux: "x" }),
        ]),
      },
    });
    expect(loadPaneState()?.panes.p1.tabs).toEqual([
      tab("tab-a", { sessionId: "s1", attachedTmux: "stoa-s1" }),
      tab("tab-v", { view: "ask" }),
    ]);
  });

  it("doesn't throw (or drop the layout) on odd saved shapes", () => {
    const odd = { panes: { p1: null, p2: { tabs: [null] }, p3: { tabs: 7 } } };
    stubSaved(odd);
    expect(loadPaneState()).toEqual(odd);
  });
});

describe("attachToSession wiring (app/page.tsx)", () => {
  // Whitespace-free so prettier reflow can't hide a regression.
  const squash = (code: string) => code.replace(/\s+/g, "");
  const page = squash(
    readFileSync(join(process.cwd(), "app", "page.tsx"), "utf8")
  );

  it("routes through attachTarget and waits for its own new tab's terminal", () => {
    expect(page).toContain(squash("attachTarget(pane, session.id, isMobile)"));
    expect(page).toContain(
      squash(
        "const tabId = addTab(paneId); const key = `${paneId}:${tabId}`; for (let i = 0; i < 100 && !terminalRefs.current.has(key); i++)"
      )
    );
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

  it("never opens a view's session in a new tab on the mobile layout", () => {
    expect(page).toContain(
      squash(
        "if (isMobile) attachToSessionRef.current(session); else openSessionInNewTab(session);"
      )
    );
  });
});
