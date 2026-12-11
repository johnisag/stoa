// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MobileTabBar } from "@/components/Pane/MobileTabBar";
import { FLEET_NAV, fleetNavEntry } from "@/components/nav/fleet-nav";
import type { Session } from "@/lib/db";

vi.mock("@/data/verdict-inbox/useAttentionCount", () => ({
  useAttentionCount: () => 0,
}));
vi.mock("@/lib/client/backend", () => ({
  getActiveBackend: () => Promise.resolve("pty"),
}));
vi.mock("@/components/ContextMeter", () => ({ ContextMeter: () => null }));

beforeAll(() => {
  // Radix Popper measures its anchor; jsdom has no ResizeObserver.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

afterEach(cleanup);

type Props = Parameters<typeof MobileTabBar>[0];

// Every Fleet-menu prop, keyed by the FLEET_NAV id it opens.
const FLEET_PROPS = {
  insight: "onInsightClick",
  dispatch: "onDispatchClick",
  workflows: "onWorkflowsClick",
  "verdict-inbox": "onVerdictInboxClick",
  "fleet-board": "onFleetBoardClick",
  "fleet-management": "onFleetManagementClick",
  "live-wall": "onLiveWallClick",
  "agent-monitor": "onAgentMonitorClick",
  activity: "onActivityClick",
  "ask-stoa": "onAskStoaClick",
} as const satisfies Record<string, keyof Props>;

// FLEET_NAV entries a phone reaches some other way: the sidebar footer
// (notes … guide) or the search item atop the session menu (quick-switch).
const REACHED_ELSEWHERE_ON_MOBILE = [
  "notes",
  "commands",
  "sharing",
  "notifications",
  "guide",
  "quick-switch",
];

const session = (id: string) =>
  ({
    id,
    name: `session ${id}`,
    project_id: null,
    working_directory: "/repo",
    auto_approve: 0,
  }) as unknown as Session;

const sessions = [session("a"), session("b"), session("c")];

function renderBar(overrides: Partial<Props>) {
  return render(
    <MobileTabBar
      session={sessions[1]}
      sessions={sessions}
      projects={[]}
      viewMode="terminal"
      isConductor={false}
      workerCount={0}
      onViewModeChange={vi.fn()}
      onSelectSession={vi.fn()}
      {...overrides}
    />
  );
}

const openMenu = (name: string) =>
  fireEvent.keyDown(screen.getByRole("button", { name }), { key: "Enter" });

const menuLabels = () =>
  screen.getAllByRole("menuitem").map((item) => item.textContent);

describe("MobileTabBar", () => {
  it("names its icon-only controls and exposes the pressed view mode", () => {
    renderBar({
      onMenuClick: vi.fn(),
      viewMode: "git",
      isConductor: true,
      workerCount: 3,
    });
    expect(
      screen.getByRole("button", { name: "Open sessions sidebar" })
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Previous session" })
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next session" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Workers (3)" })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Git" }).getAttribute("aria-pressed")
    ).toBe("true");
    expect(
      screen
        .getByRole("button", { name: "Terminal" })
        .getAttribute("aria-pressed")
    ).toBe("false");
  });

  it("lists every wired destination in FLEET_NAV order, each firing only its own handler", () => {
    const handlers = Object.fromEntries(
      Object.values(FLEET_PROPS).map((prop) => [prop, vi.fn()])
    );
    renderBar(handlers);

    const ids = FLEET_NAV.map((e) => e.id).filter((id) => id in FLEET_PROPS);
    openMenu("Fleet");
    expect(menuLabels()).toEqual(ids.map((id) => fleetNavEntry(id).label));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    for (const id of ids) {
      for (const fn of Object.values(handlers)) fn.mockClear();
      openMenu("Fleet");
      fireEvent.click(
        screen.getByRole("menuitem", { name: fleetNavEntry(id).label })
      );
      const own = handlers[FLEET_PROPS[id as keyof typeof FLEET_PROPS]];
      expect(own).toHaveBeenCalledTimes(1);
      for (const fn of Object.values(handlers)) {
        if (fn !== own) expect(fn).not.toHaveBeenCalled();
      }
    }
  });

  it("shows only the destinations that are wired", () => {
    renderBar({ onDispatchClick: vi.fn(), onLiveWallClick: vi.fn() });
    openMenu("Fleet");
    expect(menuLabels()).toEqual(["Dispatch", "Live Wall"]);
  });

  it("hides the Fleet launcher when no destination is wired", () => {
    renderBar({ onQuickSwitchClick: vi.fn() });
    expect(screen.queryByRole("button", { name: "Fleet" })).toBeNull();
  });

  it("puts the Quick switcher search atop the session menu", () => {
    const onQuickSwitch = vi.fn();
    renderBar({ onQuickSwitchClick: onQuickSwitch });
    openMenu("session b");
    expect(menuLabels()[0]).toBe("Search sessions, code & output");
    fireEvent.click(
      screen.getByRole("menuitem", { name: "Search sessions, code & output" })
    );
    expect(onQuickSwitch).toHaveBeenCalledTimes(1);
  });

  it("covers every FLEET_NAV destination on mobile (no silent drift)", () => {
    for (const { id } of FLEET_NAV) {
      expect(
        id in FLEET_PROPS || REACHED_ELSEWHERE_ON_MOBILE.includes(id),
        `FLEET_NAV "${id}" has no mobile route`
      ).toBe(true);
    }
  });
});
