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
import { VIEW_META } from "@/components/views/view-meta";
import { VIEW_KINDS } from "@/lib/panes";
import type { Session } from "@/lib/db";

vi.mock("@/lib/client/backend", () => ({
  getActiveBackend: () => Promise.resolve("pty"),
}));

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

// The More > Go to destinations and the prop that opens each one, in render order.
const GO_TO_PROPS = {
  tasks: "onTasksClick",
  projects: "onProjectsClick",
  search: "onSearchClick",
  files: "onFilesClick",
  git: "onGitClick",
} as const satisfies Record<string, keyof Props>;

const GO_TO_LABELS = ["Tasks", "Projects", "Search", "Files", "Git"] as const;

const session = (id: string) =>
  ({
    id,
    name: `session ${id}`,
    project_id: null,
    working_directory: "/repo",
    auto_approve: 0,
  }) as unknown as Session;

const sessions = [session("a"), session("b"), session("c")];

const goToSpies = () =>
  Object.fromEntries(Object.values(GO_TO_PROPS).map((prop) => [prop, vi.fn()]));

// The drawer button, Compose, the search item and every Go to destination.
const allWired = (): Partial<Props> => ({
  onMenuClick: vi.fn(),
  onComposeClick: vi.fn(),
  onQuickSwitchClick: vi.fn(),
  ...goToSpies(),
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
  fireEvent.keyDown(screen.getByRole("button", { name: "More" }), {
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
    renderBar(allWired());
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
      /Workers/,
    ]) {
      expect(screen.queryByRole("button", { name })).toBeNull();
    }
  });

  it("every bar control is a 44 px target and the row cannot overflow", () => {
    // Auto-approve stays off here: the shield's 44 px comes from AutoApproveBadge.
    const { container } = renderBar(allWired());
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

  it("Back to terminal also appears on an active view tab and runs onBackToTerminal", () => {
    const onViewModeChange = vi.fn();
    const onBackToTerminal = vi.fn();
    renderBar({
      ...allWired(),
      isViewTabActive: true,
      activeViewLabel: "Files",
      onBackToTerminal,
      onViewModeChange,
    });
    // The bar names the view rather than claiming "No session", and hides
    // the session auto-approve badge while a view tab is showing.
    expect(screen.getByRole("button", { name: "Files" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Compose prompt" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Back to terminal" }));
    expect(onBackToTerminal).toHaveBeenCalledTimes(1);
    expect(onViewModeChange).toHaveBeenCalledWith("terminal");
  });

  it("More > View lists the views as radio items and checks the current one", () => {
    const onViewModeChange = vi.fn();
    renderBar({ viewMode: "git", onViewModeChange });
    openMore();
    const views = within(group("View")).getAllByRole("menuitemradio");
    expect(views.map((v) => v.textContent)).toEqual([
      "Terminal",
      "Files",
      "Git",
    ]);
    expect(views.map((v) => v.getAttribute("aria-checked"))).toEqual([
      "false",
      "false",
      "true",
    ]);
    fireEvent.click(
      within(group("View")).getByRole("menuitemradio", { name: "Files" })
    );
    expect(onViewModeChange).toHaveBeenCalledTimes(1);
    expect(onViewModeChange).toHaveBeenCalledWith("files");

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

  it("More > Go to lists the five non-terminal view destinations in order, each firing only its own handler", () => {
    const handlers = goToSpies();
    renderBar(handlers);

    openMore();
    expect(goToLabels()).toEqual([...GO_TO_LABELS]);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

    const keys = Object.keys(GO_TO_PROPS) as (keyof typeof GO_TO_PROPS)[];
    for (let i = 0; i < keys.length; i++) {
      for (const fn of Object.values(handlers)) fn.mockClear();
      openMore();
      fireEvent.click(
        within(group("Go to")).getByRole("menuitem", {
          name: GO_TO_LABELS[i],
        })
      );
      const own = handlers[GO_TO_PROPS[keys[i]]];
      expect(own).toHaveBeenCalledTimes(1);
      for (const fn of Object.values(handlers)) {
        if (fn !== own) expect(fn).not.toHaveBeenCalled();
      }
    }
  });

  it("Go to labels and icons come from VIEW_META for the six primary view IDs", () => {
    expect(VIEW_KINDS.map((id) => VIEW_META[id].label)).toEqual([
      "Sessions",
      "Projects",
      "Tasks",
      "Search",
      "Files",
      "Git",
    ]);
    expect(Object.keys(VIEW_META).sort()).toEqual([...VIEW_KINDS].sort());
  });

  it("Go to shows only wired destinations, and More never opens empty", () => {
    renderBar({ onTasksClick: vi.fn(), onGitClick: vi.fn() });
    openMore();
    expect(goToLabels()).toEqual(["Tasks", "Git"]);

    // A view tab (no session) with nothing wired: no More at all.
    cleanup();
    renderBar({ session: null });
    expect(screen.queryByRole("button", { name: "More" })).toBeNull();

    // A view tab with a destination wired: More holds Go to only.
    cleanup();
    renderBar({ session: null, onTasksClick: vi.fn() });
    openMore();
    expect(goToLabels()).toEqual(["Tasks"]);
    expect(screen.queryByRole("group", { name: "View" })).toBeNull();
    expect(screen.queryByRole("group", { name: "Session" })).toBeNull();
  });

  it("never offers excluded Fleet/conductor destinations or review counts on More", () => {
    renderBar(allWired());
    expect(screen.getByRole("button", { name: "More" })).toBeTruthy();
    openMore();
    for (const pattern of [
      /Dispatch/,
      /Workflows/,
      /Verdict/,
      /^Runs/,
      /Fleet/,
      /Live Wall/,
      /Agent Monitor/,
      /Activity/,
      /Workers/,
    ]) {
      expect(screen.queryByRole("menuitem", { name: pattern })).toBeNull();
    }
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
    const { container } = renderBar(allWired());
    expect(container.innerHTML).not.toMatch(hue);
    expect(container.innerHTML).not.toContain("primary");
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
      within(group("Go to")).getByRole("menuitem", { name: "Tasks" })
    );
    expect(outerStart).not.toHaveBeenCalled();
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
