import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

// Source contracts for two pieces of UI wiring that live inside large
// components (Pane, HomeContent) with no mounted test harness. All whitespace is
// stripped so prettier reflow can't break them; the full boolean expression is
// matched so a weakened gate (e.g. && → ||) fails.
const squash = (code: string) => code.replace(/\s+/g, "");
const source = (...parts: string[]) =>
  squash(readFileSync(join(process.cwd(), ...parts), "utf8"));

describe("pane UI wiring", () => {
  it("hides terminal-only actions on view tabs (no terminal ref there)", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash(
        'showTerminalActions={viewMode === "terminal" && !!activeTab && !isViewTab(activeTab.view)}'
      )
    );
  });

  it("renders a hidden view tab only if it should stay mounted (both layouts)", () => {
    const src = source("components", "Pane", "index.tsx");
    const gate = squash(
      "(isActive || keepViewMountedWhenHidden(tab.view)) && renderPaneView(tab)"
    );
    expect(src.split(gate).length - 1).toBe(2);
    expect(src.split(squash("renderPaneView(tab)")).length - 1).toBe(2);
  });

  it("maps each phone Fleet-menu handler to its own view", () => {
    const page = source("app", "page.tsx");
    for (const [prop, view] of [
      ["onDispatchClick", "dispatch"],
      ["onVerdictInboxClick", "verdict-inbox"],
      ["onFleetBoardClick", "fleet-board"],
      ["onTasksClick", "tasks"],
      ["onProjectsClick", "projects"],
      ["onFleetManagementClick", "fleet-management"],
      ["onLiveWallClick", "live-wall"],
      ["onAgentMonitorClick", "agent-monitor"],
      ["onInsightClick", "analytics"],
      ["onActivityClick", "activity"],
    ]) {
      expect(page).toContain(
        squash(`${prop}={() => addViewTab(paneId, "${view}")}`)
      );
    }
    expect(page).not.toContain(squash('addViewTab(paneId, "ask")'));
    expect(page).toContain(
      squash("onQuickSwitchClick={() => setShowQuickSwitcher(true)}")
    );
  });

  it("unregisters every tab's terminal when the pane unmounts", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash(
        "for (const tabId of tabIdsRef.current) { onRegisterTerminal(paneId, tabId, null); }"
      )
    );
  });

  it("re-renders the pane when a terminal connects so actions read its ref", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash(
        "onRegisterTerminal(paneId, tab.id, handle); bumpTerminals((n) => n + 1);"
      )
    );
  });

  it("unregisters a closed tab's terminal from the page registry", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash(
        "for (const tabId of prevTabIdsRef.current) { if (!tabIdsRef.current.includes(tabId)) { onRegisterTerminal(paneId, tabId, null); } } prevTabIdsRef.current = tabIdsRef.current; }, [tabIdsKey, paneId, onRegisterTerminal]);"
      )
    );
  });

  it("focuses the pane in the capture phase, before (and despite) a child's click", () => {
    const pane = source("components", "Pane", "index.tsx");
    expect(pane).toContain(squash("onClickCapture={handleFocus}"));
    expect(pane).not.toContain(squash("onClick={handleFocus}"));
  });

  it("doesn't focus the pane that Close pane is closing", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash(
        'if ((e.target as Element).closest?.("[data-no-pane-focus]")) return;'
      )
    );
    expect(source("components", "Pane", "DesktopTabBar.tsx")).toContain(
      squash('aria-label="Close pane" data-no-pane-focus')
    );
  });

  it("quotes the session name in the tmux reconnect", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash("`tmux attach -t ${shellQuoteArg(sessionName)}`")
    );
  });

  it("attaches a worker through the page's attach (it records the tab's session)", () => {
    const pane = source("components", "Pane", "index.tsx");
    expect(pane.split(squash("onSelectSession?.(workerId);")).length - 1).toBe(
      2
    );
    expect(pane).not.toContain("handleAttachToWorker");
  });

  it("switches a detached pty tab to a scratch shell", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash(
        'else if (tabId) { handle?.attachSession({ key: sessionKey({ kind: "shell", id: tabId })'
      )
    );
  });

  it("binds each pane's session handlers to that pane, not the focused one", () => {
    expect(source("app", "page.tsx")).toContain(
      squash(
        "onSelectSession={(id) => handleSelectSession(id, paneId)} onOpenSessionInNewTab={(id) => handleOpenSessionFromView(id, paneId)}"
      )
    );
  });

  it("gates the split-pane chord on canSplit (no hidden split on mobile)", () => {
    expect(source("app", "page.tsx")).toContain(
      squash(
        'else if (action === "split-pane" && canSplit) splitHorizontal(focusedPaneId);'
      )
    );
  });

  it("handles launch deep links once the first session list is in", () => {
    const page = source("app", "page.tsx");
    expect(page).toContain(
      squash("if (!sessionsLoaded || appActionHandledRef.current) return;")
    );
    expect(page).toContain(squash("}, [sessionsLoaded]);"));
  });

  it("keeps unsaved file edits when the pane's session changes", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash(
        'setViewMode("terminal"); if (!fileEditor.hasUnsavedChanges) fileEditor.reset();'
      )
    );
  });

  it("remounts the shell drawer when the working directory changes", () => {
    expect(source("components", "Pane", "index.tsx")).toContain(
      squash("<ShellDrawer key={session.working_directory}")
    );
  });

  it("ignores edge swipes and mostly vertical scrolls for session switching", () => {
    const pane = source("components", "Pane", "index.tsx");
    expect(pane).toContain(
      squash("touchStart.current = x < EDGE_ZONE ? null : { x, y };")
    );
    expect(pane).toContain(
      squash(
        "if (Math.abs(dx) <= SWIPE_THRESHOLD || Math.abs(dy) >= Math.abs(dx)) return;"
      )
    );
  });
});
