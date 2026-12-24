// @vitest-environment jsdom
import type { ReactElement } from "react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MobileTabBar } from "@/components/Pane/MobileTabBar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { FLEET_NAV, fleetNavEntry } from "@/components/nav/fleet-nav";
import type { Session } from "@/lib/db";

// The review count the hook returns, and every `enabled` the bar passed to it.
const reviews = vi.hoisted(() => ({ count: 0, enabled: [] as boolean[] }));
vi.mock("@/data/verdict-inbox/useAttentionCount", () => ({
  useAttentionCount: (enabled = true) => {
    reviews.enabled.push(enabled);
    return reviews.count;
  },
}));
vi.mock("@/lib/client/backend", () => ({
  getActiveBackend: () => Promise.resolve("pty"),
}));
vi.mock("@/components/ContextMeter", async () => {
  const { createElement } = await import("react");
  return {
    ContextMeter: ({ sessionId }: { sessionId: string }) =>
      createElement("span", { "data-testid": "context-meter" }, sessionId),
  };
});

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
afterEach(() => {
  reviews.count = 0;
  reviews.enabled.length = 0;
});

type Props = Parameters<typeof MobileTabBar>[0];

// Every More > Go to prop, keyed by the FLEET_NAV id it opens.
const FLEET_PROPS = {
  insight: "onInsightClick",
  dispatch: "onDispatchClick",
  workflows: "onWorkflowsClick",
  "verdict-inbox": "onVerdictInboxClick",
  "fleet-board": "onFleetBoardClick",
  tasks: "onTasksClick",
  projects: "onProjectsClick",
  "fleet-management": "onFleetManagementClick",
  "live-wall": "onLiveWallClick",
  "agent-monitor": "onAgentMonitorClick",
  activity: "onActivityClick",
} as const satisfies Record<string, keyof Props>;

// FLEET_NAV entries a phone reaches some other way: the drawer's Settings &
// tools menu (notes, commands, sharing, notifications, guide) or the search
// item atop the session menu (quick-switch).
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

const fleetSpies = () =>
  Object.fromEntries(Object.values(FLEET_PROPS).map((prop) => [prop, vi.fn()]));

// The drawer button, Compose, the search item and every fleet destination.
const allWired = (): Partial<Props> => ({
  onMenuClick: vi.fn(),
  onComposeClick: vi.fn(),
  onQuickSwitchClick: vi.fn(),
  ...fleetSpies(),
});

function renderBar(
  overrides: Partial<Props> = {},
  wrap: (bar: ReactElement) => ReactElement = (bar) => bar
) {
  // The real AutoApproveBadge renders a Tooltip, which throws without a provider.
  return render(
    <TooltipProvider>
      {wrap(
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
      )}
    </TooltipProvider>
  );
}

const openMenu = (name: string) =>
  fireEvent.keyDown(screen.getByRole("button", { name }), { key: "Enter" });

const openMore = () =>
  fireEvent.keyDown(screen.getByRole("button", { name: /^More/ }), {
    key: "Enter",
  });

const group = (name: string) => screen.getByRole("group", { name });

// The bar's buttons by accessible name. Call only while no menu is open.
const barNames = () =>
  screen
    .getAllByRole("button")
    .map((b) => b.getAttribute("aria-label") ?? b.textContent);

const menuLabels = () =>
  screen.getAllByRole("menuitem").map((item) => item.textContent);

const goToLabels = () =>
  within(group("Go to"))
    .getAllByRole("menuitem")
    .map((item) => item.textContent);

describe("MobileTabBar", () => {
  it("one row at rest", () => {
    renderBar({ ...allWired(), isConductor: true, workerCount: 3 });
    expect(barNames()).toEqual([
      "Open sessions sidebar",
      "session b",
      "Compose prompt",
      "More",
    ]);
    for (const name of [
      "Previous session",
      "Next session",
      "Fleet",
      "Terminal",
      "Files",
      "Git",
      "Workers (3)",
    ]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it("every bar control is a 44 px target and the row cannot overflow", () => {
    // Auto-approve stays off here: the shield's 44 px comes from AutoApproveBadge.
    const { container } = renderBar({
      ...allWired(),
      isConductor: true,
      workerCount: 3,
    });
    const iconButtons = screen
      .getAllByRole("button")
      .filter((b) => b.hasAttribute("aria-label"));
    expect(iconButtons).toHaveLength(3);
    for (const button of iconButtons) {
      expect(button.classList).toContain("h-11");
      expect(button.classList).toContain("w-11");
    }
    const picker = screen.getByRole("button", { name: "session b" });
    for (const token of ["h-11", "min-w-0", "flex-1"]) {
      expect(picker.classList).toContain(token);
    }
    expect(container.firstElementChild?.classList).toContain("h-12");
    expect(container.querySelector('[class~="overflow-x-auto"]')).toBeNull();
  });

  it("the auto-approve shield stays on the bar, icon only", () => {
    const risky = { ...sessions[1], auto_approve: 1 } as unknown as Session;
    renderBar({
      ...allWired(),
      session: risky,
      sessions: [sessions[0], risky, sessions[2]],
    });
    const names = barNames();
    expect(names).toHaveLength(5);
    expect(names[2]).toMatch(/^Auto-approve is on/);
    expect(screen.getAllByRole("button")[2].textContent).toBe("");
  });

  it("Back to terminal replaces Compose off the terminal view", () => {
    const onViewModeChange = vi.fn();
    renderBar({ ...allWired(), viewMode: "git", onViewModeChange });
    expect(screen.queryByRole("button", { name: "Compose prompt" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to terminal" }));
    expect(onViewModeChange).toHaveBeenCalledTimes(1);
    expect(onViewModeChange).toHaveBeenCalledWith("terminal");
  });

  it("More > View lists the views as radio items and checks the current one", () => {
    const onViewModeChange = vi.fn();
    renderBar({
      viewMode: "git",
      isConductor: true,
      workerCount: 3,
      onViewModeChange,
    });
    openMore();
    const views = within(group("View")).getAllByRole("menuitemradio");
    expect(views.map((v) => v.textContent)).toEqual([
      "Terminal",
      "Files",
      "Git",
      "Workers (3)",
    ]);
    expect(views.map((v) => v.getAttribute("aria-checked"))).toEqual([
      "false",
      "false",
      "true",
      "false",
    ]);
    fireEvent.click(
      within(group("View")).getByRole("menuitemradio", { name: "Files" })
    );
    expect(onViewModeChange).toHaveBeenCalledTimes(1);
    expect(onViewModeChange).toHaveBeenCalledWith("files");

    // Workers is for conductors only.
    cleanup();
    renderBar({ viewMode: "git", isConductor: false, workerCount: 3 });
    openMore();
    expect(
      within(group("View"))
        .getAllByRole("menuitemradio")
        .map((v) => v.textContent)
    ).toEqual(["Terminal", "Files", "Git"]);

    // No working directory: no view switch, as with today's toggle.
    cleanup();
    renderBar({
      session: {
        ...sessions[1],
        working_directory: null,
      } as unknown as Session,
    });
    openMore();
    expect(screen.queryByRole("group", { name: "View" })).toBeNull();
    expect(group("Session")).toBeTruthy();
  });

  it("More > Session moves through the switchable order", () => {
    const onSelectSession = vi.fn();
    renderBar({ onSelectSession });
    openMore();
    fireEvent.click(
      within(group("Session")).getByRole("menuitem", { name: "Next session" })
    );
    expect(onSelectSession).toHaveBeenCalledTimes(1);
    expect(onSelectSession).toHaveBeenCalledWith("c");

    // A fresh render: the first pick holds the navigation lock for a while.
    cleanup();
    onSelectSession.mockClear();
    renderBar({ onSelectSession });
    openMore();
    fireEvent.click(
      within(group("Session")).getByRole("menuitem", {
        name: "Previous session",
      })
    );
    expect(onSelectSession).toHaveBeenCalledTimes(1);
    expect(onSelectSession).toHaveBeenCalledWith("a");

    cleanup();
    renderBar({ session: sessions[0] });
    openMore();
    expect(
      screen
        .getByRole("menuitem", { name: "Previous session" })
        .getAttribute("aria-disabled")
    ).toBe("true");
    expect(
      screen
        .getByRole("menuitem", { name: "Next session" })
        .hasAttribute("aria-disabled")
    ).toBe(false);

    cleanup();
    renderBar({ session: sessions[2] });
    openMore();
    expect(
      screen
        .getByRole("menuitem", { name: "Next session" })
        .getAttribute("aria-disabled")
    ).toBe("true");
  });

  it("More > Session carries the context meter line", () => {
    renderBar({});
    openMore();
    expect(
      within(group("Session")).getByTestId("context-meter").textContent
    ).toBe("b");
  });

  it("More > Go to lists every wired destination in FLEET_NAV order, each firing only its own handler", () => {
    const handlers = fleetSpies();
    renderBar(handlers);

    const ids = FLEET_NAV.map((e) => e.id).filter((id) => id in FLEET_PROPS);
    openMore();
    expect(goToLabels()).toEqual(ids.map((id) => fleetNavEntry(id).label));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    for (const id of ids) {
      for (const fn of Object.values(handlers)) fn.mockClear();
      openMore();
      fireEvent.click(
        within(group("Go to")).getByRole("menuitem", {
          name: fleetNavEntry(id).label,
        })
      );
      const own = handlers[FLEET_PROPS[id as keyof typeof FLEET_PROPS]];
      expect(own).toHaveBeenCalledTimes(1);
      for (const fn of Object.values(handlers)) {
        if (fn !== own) expect(fn).not.toHaveBeenCalled();
      }
    }
  });

  it("Go to shows only wired destinations, and More never opens empty", () => {
    renderBar({ onDispatchClick: vi.fn(), onLiveWallClick: vi.fn() });
    openMore();
    expect(goToLabels()).toEqual(["Dispatch", "Live Wall"]);

    // A view tab (no session) with nothing wired: no More at all.
    cleanup();
    renderBar({ session: null });
    expect(screen.queryByRole("button", { name: /^More/ })).toBeNull();

    // A view tab with a destination wired: More holds Go to only.
    cleanup();
    renderBar({ session: null, onDispatchClick: vi.fn() });
    openMore();
    expect(goToLabels()).toEqual(["Dispatch"]);
    expect(screen.queryByRole("group", { name: "View" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Session" })).toBeNull();
  });

  it("the review count is on More and beside Verdict Inbox and Runs, and polls only when one is wired", () => {
    reviews.count = 3;
    renderBar(allWired());
    // Verdict Inbox and the board (Runs) are wired: the count polls.
    expect(reviews.enabled.length).toBeGreaterThan(0);
    expect(reviews.enabled.every(Boolean)).toBe(true);
    const more = screen.getByRole("button", { name: "More, 3 to review" });
    expect(more.querySelector(".bg-status-waiting")).not.toBeNull();
    openMore();
    const goTo = within(group("Go to"));
    expect(
      goTo.getByRole("menuitem", { name: /^Verdict Inbox/ }).textContent
    ).toContain("3");
    expect(goTo.getByRole("menuitem", { name: /^Runs/ }).textContent).toContain(
      "3"
    );
    expect(goTo.getByRole("menuitem", { name: /^Dispatch/ }).textContent).toBe(
      "Dispatch"
    );

    // Neither review target wired: the hook is disabled, and a count it still
    // returns (another caller's cache) is not shown.
    cleanup();
    reviews.enabled.length = 0;
    renderBar({ onDispatchClick: vi.fn() });
    expect(reviews.enabled.length).toBeGreaterThan(0);
    expect(reviews.enabled.every((enabled) => enabled === false)).toBe(true);
    expect(screen.getByRole("button", { name: "More" })).toBeTruthy();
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

  it("session menu rows are 44 px and mark the current session without colour", () => {
    renderBar({ onQuickSwitchClick: vi.fn() });
    openMenu("session b");
    const items = screen.getAllByRole("menuitem");
    expect(items).toHaveLength(4);
    for (const item of items) expect(item.classList).toContain("min-h-11");
    expect(
      screen.getByRole("menuitem", { name: "session b" }).classList
    ).toContain("bg-sidebar-accent");
    expect(
      screen.getByRole("menuitem", { name: "session a" }).classList
    ).not.toContain("bg-sidebar-accent");
    expect(screen.getByRole("menu").outerHTML).not.toContain("primary");
  });

  it("no hue at rest", () => {
    const hue = /(amber|yellow|blue|green|emerald|violet|purple|red|rose)-\d/;
    for (const count of [0, 3]) {
      reviews.count = count;
      const { container } = renderBar(allWired());
      expect(container.innerHTML).not.toMatch(hue);
      expect(container.innerHTML).not.toContain("primary");
      cleanup();
    }
  });

  it("touches and clicks stay inside the bar", () => {
    const outerClick = vi.fn();
    const outerStart = vi.fn();
    const outerEnd = vi.fn();
    const onMenuClick = vi.fn();
    renderBar({ ...allWired(), onMenuClick }, (bar) => (
      <div onClick={outerClick} onTouchStart={outerStart} onTouchEnd={outerEnd}>
        {bar}
      </div>
    ));

    const drawer = screen.getByRole("button", {
      name: "Open sessions sidebar",
    });
    fireEvent.touchStart(drawer);
    fireEvent.touchEnd(drawer);
    fireEvent.click(drawer);
    expect(onMenuClick).toHaveBeenCalledTimes(1);
    expect(outerStart).not.toHaveBeenCalled();
    expect(outerEnd).not.toHaveBeenCalled();
    expect(outerClick).not.toHaveBeenCalled();

    // The picker has no handler of its own: the bar's root guard stops it.
    const picker = screen.getByRole("button", { name: "session b" });
    fireEvent.touchStart(picker);
    fireEvent.touchEnd(picker);
    fireEvent.click(picker);
    expect(outerStart).not.toHaveBeenCalled();
    expect(outerEnd).not.toHaveBeenCalled();
    expect(outerClick).not.toHaveBeenCalled();

    // A portaled menu's React events bubble through the bar, which stops them.
    openMore();
    fireEvent.touchStart(
      within(group("Go to")).getByRole("menuitem", { name: "Dispatch" })
    );
    expect(outerStart).not.toHaveBeenCalled();
  });

  it("covers every FLEET_NAV destination on mobile (no silent drift)", () => {
    for (const { id } of FLEET_NAV) {
      expect(
        id in FLEET_PROPS || REACHED_ELSEWHERE_ON_MOBILE.includes(id),
        `FLEET_NAV "${id}" has no mobile route`
      ).toBe(true);
    }
  });

  it("shows project labels without suppressing the old Uncategorized name, and lists unfiled sessions", () => {
    const onSelectSession = vi.fn();
    const projects = [
      { id: "p1", name: "Uncategorized" },
      { id: "p2", name: "stoa" },
    ] as Props["projects"];
    const list = [
      { ...session("a"), project_id: "p1" },
      { ...session("b"), project_id: "p2" },
      session("c"), // project_id: null
    ];
    renderBar({
      session: list[0],
      sessions: list,
      projects,
      onSelectSession,
    });
    expect(
      screen.getByRole("button", { name: "session a[Uncategorized]" })
    ).toBeTruthy();

    openMenu("session a[Uncategorized]");
    const items = screen.getAllByRole("menuitem");
    expect(items.map((i) => i.textContent)).toEqual([
      "session a[Uncategorized]",
      "session b[stoa]",
      "session c",
    ]);
    fireEvent.click(items[2]);
    expect(onSelectSession).toHaveBeenCalledWith("c");
  });
});
