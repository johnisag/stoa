// @vitest-environment jsdom
import { useState } from "react";
import {
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
  type Mock,
} from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SettingsMenu } from "@/components/nav/SettingsMenu";
import {
  NAV_HANDLER_KEYS,
  SETTINGS_MENU_ITEMS,
  type NavHandlerKey,
} from "@/components/nav/settings-menu";
import { ThemeDialog } from "@/components/ThemeDialog";
import { SidebarRail } from "@/components/SidebarRail";
import { QuickSwitcher } from "@/components/QuickSwitcher";
import { NAV_COMMANDS } from "@/lib/quick-switcher-commands";
import type { Session } from "@/lib/db";
import type { SessionStatus } from "@/components/views/types";

const state = vi.hoisted(() => ({
  reviews: 0,
  costs: undefined as unknown,
  dialogs: ["theme"] as string[],
  autoFocusEvents: [] as Event[],
}));
const themeState = vi.hoisted(() => ({
  theme: "dark-ocean",
  setTheme: vi.fn(),
}));

vi.mock("@/data/verdict-inbox/useAttentionCount", () => ({
  useAttentionCount: () => state.reviews,
}));
vi.mock("@/hooks/useSessionCosts", () => ({
  useSessionCosts: () => ({ data: state.costs }),
}));
// The registered dialogs are state.dialogs: Theme only unless a case says
// otherwise, so Worktrees and Agents stay hidden. The host is a stand-in that
// shows which dialog is open and lets the test close it; like Radix, it runs
// onCloseAutoFocus after the dialog is gone, and records that event.
vi.mock("@/components/nav/local-dialogs", async () => {
  const { createElement } = await import("react");
  return {
    hasLocalDialog: (id: string) => state.dialogs.includes(id),
    LocalDialogHost: ({
      id,
      onClose,
      onCloseAutoFocus,
    }: {
      id: string | null;
      onClose: () => void;
      onCloseAutoFocus?: (event: Event) => void;
    }) =>
      id
        ? createElement(
            "div",
            { role: "dialog", "aria-label": `dialog ${id}` },
            createElement(
              "button",
              {
                type: "button",
                onClick: () => {
                  onClose();
                  setTimeout(() => {
                    const event = new Event("closeAutoFocus", {
                      cancelable: true,
                    });
                    state.autoFocusEvents.push(event);
                    onCloseAutoFocus?.(event);
                  }, 0);
                },
              },
              "close dialog"
            )
          )
        : null,
  };
});
vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: themeState.theme, setTheme: themeState.setTheme }),
}));
// The palette's ripgrep probe is a React Query hook; the command lane does not need it.
vi.mock("@/data/code-search", () => ({
  useRipgrepAvailable: () => ({ data: false }),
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

afterEach(() => {
  cleanup();
  // A failed case must not leave the :focus-visible stub behind.
  vi.restoreAllMocks();
  state.reviews = 0;
  state.costs = undefined;
  state.dialogs = ["theme"];
  state.autoFocusEvents = [];
  themeState.theme = "dark-ocean";
  themeState.setTheme.mockReset();
});

type Handlers = Record<NavHandlerKey, Mock<() => void>>;

// Every handler records whether the menu was still open when it ran.
function makeHandlers(menuOpenAtCall: boolean[] = []): Handlers {
  return Object.fromEntries(
    NAV_HANDLER_KEYS.map((key) => [
      key,
      vi.fn(() => {
        menuOpenAtCall.push(document.querySelector('[role="menu"]') !== null);
      }),
    ])
  ) as Handlers;
}

function renderMenu(
  props: Partial<Record<NavHandlerKey, () => void>>,
  variant: "row" | "rail" = "row"
) {
  return render(
    <TooltipProvider>
      <SettingsMenu variant={variant} {...props} />
    </TooltipProvider>
  );
}

const trigger = () => screen.getByRole("button", { name: /^Settings & tools/ });
const openMenu = () => fireEvent.keyDown(trigger(), { key: "Enter" });

// An item's own label: its text nodes, without the chord, count or figure beside it.
const ownText = (el: Element) =>
  Array.from(el.childNodes)
    .filter((n) => n.nodeType === Node.TEXT_NODE)
    .map((n) => n.textContent)
    .join("")
    .trim();
// Plain selector queries: the item loop below opens the menu sixteen times, and
// *ByRole's accessibility checks are slow in jsdom.
const menuItems = (root: ParentNode = document) =>
  Array.from(root.querySelectorAll<HTMLElement>('[role="menuitem"]'));
const menuItem = (label: string) => {
  const item = menuItems().find((el) => ownText(el) === label);
  if (!item) throw new Error(`no menu item "${label}"`);
  return item;
};
const itemLabels = (root: HTMLElement) => menuItems(root).map(ownText);

// :focus-visible as the browser would decide it; afterEach restores the spy.
function stubFocusVisible(visible: boolean) {
  const matches = Element.prototype.matches;
  vi.spyOn(Element.prototype, "matches").mockImplementation(function (
    this: Element,
    selectors: string
  ) {
    return selectors === ":focus-visible"
      ? visible
      : matches.call(this, selectors);
  });
}

const HUES = [
  "primary",
  "amber-",
  "yellow-",
  "rose-",
  "blue-",
  "green-",
  "emerald-",
  "red-",
];

describe("SettingsMenu", () => {
  it("the row trigger is one labelled button", () => {
    renderMenu(makeHandlers());
    expect(screen.getAllByRole("button")).toHaveLength(1);
    const button = screen.getByRole("button", { name: "Settings & tools" });
    expect(button.hasAttribute("data-settings-trigger")).toBe(true);
    expect(button.className.split(/\s+/)).toEqual(
      expect.arrayContaining(["h-11", "md:h-8"])
    );
  });

  it("opens three labelled groups", () => {
    renderMenu(makeHandlers());
    openMenu();
    const groups = screen.getAllByRole("group");
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual([
      "Fleet",
      "Workspace",
      "App",
    ]);
    expect(itemLabels(groups[0])).toEqual([
      "Insight",
      "Dispatch",
      "Verdict Inbox",
      "Fleet Management",
      "Live Wall",
      "Agent Monitor",
      "Activity",
    ]);
    expect(itemLabels(groups[1])).toEqual(["Notes", "Commands"]);
    // Worktrees and Agents are not registered in this mock.
    expect(itemLabels(groups[2])).toEqual([
      "Sharing",
      "Notifications",
      "Theme",
      "Keyboard shortcuts",
      "Guide",
    ]);
    // Chords show beside their items in this platform's notation.
    expect(within(menuItem("Dispatch")).getByText("Ctrl+Shift+X")).toBeTruthy();
    expect(
      within(menuItem("Keyboard shortcuts")).getByText("Shift+?")
    ).toBeTruthy();
  });

  it("each item runs only its own handler, after the menu closes", async () => {
    const menuOpenAtCall: boolean[] = [];
    const handlers = makeHandlers(menuOpenAtCall);
    renderMenu(handlers);
    const handlerItems = SETTINGS_MENU_ITEMS.filter((i) => i.handler);
    expect(handlerItems).toHaveLength(13);

    for (const item of handlerItems) {
      for (const fn of Object.values(handlers)) fn.mockClear();
      menuOpenAtCall.length = 0;
      openMenu();
      fireEvent.click(menuItem(item.label));
      const own = handlers[item.handler!];
      await waitFor(() => expect(own).toHaveBeenCalledTimes(1));
      for (const fn of Object.values(handlers)) {
        if (fn !== own) expect(fn).not.toHaveBeenCalled();
      }
      expect(menuOpenAtCall, item.id).toEqual([false]);
    }
  });

  it("Escape runs nothing and returns focus to the trigger", async () => {
    const handlers = makeHandlers();
    renderMenu(handlers);
    // Held by reference: an open modal menu aria-hides the rest of the page.
    const button = trigger();

    // A finished selection leaves nothing behind for a later Escape to replay.
    openMenu();
    fireEvent.click(menuItem("Notes"));
    await waitFor(() => expect(handlers.onShowNotes).toHaveBeenCalledTimes(1));

    openMenu();
    expect(document.activeElement).not.toBe(button);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(button));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(handlers.onShowNotes).toHaveBeenCalledTimes(1);
    for (const [key, fn] of Object.entries(handlers)) {
      if (key !== "onShowNotes") expect(fn).not.toHaveBeenCalled();
    }
  });

  it("Theme opens after the menu closes; closing it puts focus back on the row", async () => {
    renderMenu(makeHandlers());
    openMenu();
    fireEvent.click(menuItem("Theme"));
    const dialog = await screen.findByRole("dialog", { name: "dialog theme" });
    expect(screen.queryByRole("menu")).toBeNull();

    // Focus sits in the dialog, as it would in the real one; closing removes it.
    const close = within(dialog).getByRole("button", { name: "close dialog" });
    close.focus();
    expect(document.activeElement).toBe(close);
    fireEvent.click(close);
    expect(screen.queryByRole("dialog")).toBeNull();
    await waitFor(() => expect(document.activeElement).toBe(trigger()));
    // Focus moves in onCloseAutoFocus (after the dialog is gone), which also
    // stops Radix from sending it to <body>.
    expect(state.autoFocusEvents).toHaveLength(1);
    expect(state.autoFocusEvents[0].defaultPrevented).toBe(true);
  });

  it("reviews show as a dot on the row and as a number beside Verdict Inbox", () => {
    state.reviews = 3;
    renderMenu(makeHandlers());
    const button = screen.getByRole("button", {
      name: "Settings & tools, 3 to review",
    });
    // Needs you is counted once, in the attention bar: the closed row shows a dot, not the number.
    expect(button.querySelector(".bg-status-waiting")).not.toBeNull();
    expect(button.textContent).not.toMatch(/\d/);
    openMenu();
    const item = menuItem("Verdict Inbox");
    expect(within(item).getByText("3")).toBeTruthy();
    // The count takes the chord's place.
    expect(item.textContent).not.toContain("Ctrl+Shift+");
    expect(menuItem("Dispatch").textContent).not.toContain("3");
    // Fleet Board is a sidebar destination now — it is not a menu item.
    expect(menuItems().some((el) => ownText(el) === "Fleet Board")).toBe(false);
  });

  it("the spend item shows the figure and opens Insight", async () => {
    state.costs = { totalUsd: 12.3, sessions: {} };
    const handlers = makeHandlers();
    renderMenu(handlers);
    openMenu();
    const spend = menuItem("Spend");
    expect(within(spend).getByText("$12.30")).toBeTruthy();
    fireEvent.click(spend);
    await waitFor(() =>
      expect(handlers.onShowAnalytics).toHaveBeenCalledTimes(1)
    );
  });

  it("no spend item without cost data or without Insight", () => {
    renderMenu(makeHandlers());
    openMenu();
    expect(menuItems().map(ownText)).not.toContain("Spend");
    cleanup();

    state.costs = { totalUsd: 12.3, sessions: {} };
    renderMenu({ onShowNotes: vi.fn() });
    openMenu();
    expect(menuItems().map(ownText)).toContain("Notes");
    expect(menuItems().map(ownText)).not.toContain("Spend");
  });

  it("credits link out safely", () => {
    renderMenu(makeHandlers());
    openMenu();
    for (const [name, href] of [
      ["Claude", "https://claude.com/claude-code"],
      ["Hermes", "https://github.com/nousresearch/hermes-agent"],
    ]) {
      const link = screen.getByRole("menuitem", { name });
      expect(link.tagName).toBe("A");
      expect(link.getAttribute("href")).toBe(href);
      expect(link.getAttribute("target")).toBe("_blank");
      expect(link.getAttribute("rel")).toBe("noopener noreferrer");
      // The item base sets cursor-default; a link shows the pointer.
      expect(link.className.split(/\s+/)).toContain("cursor-pointer");
    }
    expect(screen.getByRole("img", { name: "love" })).toBeTruthy();
  });

  it("the rail variant", () => {
    renderMenu(makeHandlers(), "rail");
    const button = screen.getByRole("button", { name: "Settings & tools" });
    expect(button.hasAttribute("data-settings-trigger")).toBe(true);
    expect(button.className.split(/\s+/)).toContain("h-8");
    expect(button.querySelector(".bg-status-waiting")).toBeNull();
    cleanup();

    state.reviews = 2;
    renderMenu(makeHandlers(), "rail");
    const withReviews = screen.getByRole("button", {
      name: "Settings & tools, 2 to review",
    });
    expect(withReviews.hasAttribute("data-settings-trigger")).toBe(true);
    expect(withReviews.querySelector(".bg-status-waiting")).not.toBeNull();
    // The rail shows no text, so the tooltip explains the dot (keyboard focus).
    stubFocusVisible(true);
    fireEvent.focus(withReviews);
    expect(screen.getByRole("tooltip").textContent).toBe(
      "Settings & tools, 2 to review"
    );
  });

  it("focus handed back by a script opens no rail tooltip", () => {
    renderMenu(makeHandlers(), "rail");
    stubFocusVisible(false);
    // A closed menu or dialog returns focus after a mouse choice.
    fireEvent.focus(trigger());
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("the rail trigger shows the open fill through aria-expanded", async () => {
    const handlers = makeHandlers();
    renderMenu(handlers, "rail");
    const button = trigger();
    // The tooltip's data-state overrides the menu's on this button, so the
    // open fill keys off aria-expanded, which only the menu sets (R-ICON).
    const classes = button.className.split(/\s+/);
    expect(classes).toContain("aria-expanded:bg-sidebar-accent");
    expect(classes).not.toContain("data-[state=open]:bg-sidebar-accent");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    openMenu();
    expect(button.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(menuItem("Insight"));
    await waitFor(() => expect(document.activeElement).toBe(button));
    expect(handlers.onShowAnalytics).toHaveBeenCalledTimes(1);
    expect(button.getAttribute("aria-expanded")).toBe("false");
  });

  it("only wired items show", () => {
    renderMenu({ onShowNotes: vi.fn() });
    openMenu();
    const groups = screen.getAllByRole("group");
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual([
      "Workspace",
      "App",
    ]);
    expect(itemLabels(groups[0])).toEqual(["Notes"]);
    expect(itemLabels(groups[1])).toEqual(["Theme"]);
  });

  it("no hue at rest", () => {
    for (const variant of ["row", "rail"] as const) {
      renderMenu(makeHandlers(), variant);
      for (const hue of HUES) {
        expect(trigger().className, `${variant}: ${hue}`).not.toContain(hue);
      }
      cleanup();
    }
  });
});

describe("ThemeDialog", () => {
  it("marks the current theme", () => {
    render(<ThemeDialog open onOpenChange={vi.fn()} />);
    const dark = screen.getByRole("group", { name: "Dark themes" });
    const light = screen.getByRole("group", { name: "Light themes" });
    expect(
      within(dark)
        .getByRole("button", { name: /^Ocean/ })
        .getAttribute("aria-pressed")
    ).toBe("true");
    // "Warm" exists in both modes; only the current mode's can be pressed.
    expect(
      within(light)
        .getByRole("button", { name: /^Warm/ })
        .getAttribute("aria-pressed")
    ).toBe("false");
    expect(
      screen
        .getByRole("button", { name: "Match the system" })
        .getAttribute("aria-pressed")
    ).toBe("false");
    expect(
      screen
        .getAllByRole("button")
        .filter((b) => b.getAttribute("aria-pressed") === "true")
    ).toHaveLength(1);
  });

  it("choosing calls setTheme with the old values and keeps the dialog open", () => {
    const onOpenChange = vi.fn();
    render(<ThemeDialog open onOpenChange={onOpenChange} />);
    const light = screen.getByRole("group", { name: "Light themes" });
    const dark = screen.getByRole("group", { name: "Dark themes" });

    fireEvent.click(within(light).getByRole("button", { name: /^Warm/ }));
    fireEvent.click(within(light).getByRole("button", { name: /^Default/ }));
    fireEvent.click(within(dark).getByRole("button", { name: /^Deep Black/ }));
    fireEvent.click(screen.getByRole("button", { name: "Match the system" }));

    expect(themeState.setTheme.mock.calls).toEqual([
      ["light-warm"],
      ["light"],
      ["dark"],
      ["system"],
    ]);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: "Theme" })).toBeTruthy();
  });

  it("follows the system when no theme is stored yet", () => {
    themeState.theme = undefined as unknown as string;
    render(<ThemeDialog open onOpenChange={vi.fn()} />);
    expect(
      screen
        .getByRole("button", { name: "Match the system" })
        .getAttribute("aria-pressed")
    ).toBe("true");
  });
});

describe("SidebarRail", () => {
  const railSession = (id: string, name: string) =>
    ({ id, name, project_id: null }) as unknown as Session;
  const statusOf = (status: SessionStatus["status"]) =>
    ({ sessionName: "", status }) as SessionStatus;

  function renderRail(
    nav: Partial<Record<NavHandlerKey, () => void>>,
    sessions: Session[] = [],
    sessionStatuses: Record<string, SessionStatus> = {}
  ) {
    const own = { onSelect: vi.fn(), onExpand: vi.fn() };
    render(
      <TooltipProvider>
        <SidebarRail
          sessions={sessions}
          projects={[]}
          sessionStatuses={sessionStatuses}
          activeSessionId="a"
          {...own}
          {...nav}
        />
      </TooltipProvider>
    );
    return own;
  }

  it("shows an action only when it is wired", () => {
    const onQuickSwitch = vi.fn();
    renderRail({ onQuickSwitch });
    for (const name of ["Expand sidebar", "Search"]) {
      expect(screen.getByRole("button", { name })).toBeTruthy();
    }
    expect(screen.queryByRole("button", { name: "My Stoa" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Tasks" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Workflows" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Runs" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Projects" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Search" }));
    expect(onQuickSwitch).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("[data-settings-trigger]")).toHaveLength(
      1
    );
  });

  it("pins the primary destinations in the sidebar's order", () => {
    renderRail(makeHandlers());
    const names = [
      "New conversation",
      "Search",
      "My Stoa",
      "Tasks",
      "Workflows",
      "Runs",
      "Projects",
    ];
    const rows = names.map((name) => screen.getByRole("button", { name }));
    for (let i = 1; i < rows.length; i++) {
      expect(
        rows[i - 1].compareDocumentPosition(rows[i]) &
          Node.DOCUMENT_POSITION_FOLLOWING
      ).toBeTruthy();
    }
  });

  it("each action runs only its own handler", () => {
    const nav = makeHandlers();
    const own = renderRail(nav);
    const all = [...Object.values(own), ...Object.values(nav)];
    for (const [name, fn] of [
      ["Expand sidebar", own.onExpand],
      ["Search", nav.onQuickSwitch],
      ["My Stoa", nav.onShowChat],
      ["Tasks", nav.onShowTasks],
      ["Workflows", nav.onShowWorkflows],
      ["Runs", nav.onShowFleetBoard],
      ["Projects", nav.onShowProjects],
    ] as const) {
      for (const f of all) f.mockClear();
      fireEvent.click(screen.getByRole("button", { name }));
      for (const f of all) {
        expect(f, name).toHaveBeenCalledTimes(f === fn ? 1 : 0);
      }
    }
    // "New conversation" opens the assistant surface, like the My Stoa row.
    for (const f of all) f.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "New conversation" }));
    expect(nav.onShowChat).toHaveBeenCalledTimes(1);
  });

  it("tooltips show each chord in this platform's notation", () => {
    renderRail(makeHandlers());
    for (const [name, chord] of [
      ["Expand sidebar", "Ctrl+B"],
      ["Search", "Ctrl+K"],
      ["My Stoa", "Ctrl+Shift+C"],
      ["Workflows", "Ctrl+Shift+Z"],
    ]) {
      const button = screen.getByRole("button", { name });
      fireEvent.focus(button);
      expect(screen.getByRole("tooltip").textContent, name).toContain(chord);
      fireEvent.blur(button);
    }
  });

  it("a dot's name carries its state, and the dot selects its session", () => {
    const own = renderRail(
      {},
      [
        railSession("a", "alpha"),
        railSession("b", "beta"),
        railSession("c", "gamma"),
        railSession("d", "delta"),
      ],
      { a: statusOf("waiting"), b: statusOf("error"), c: statusOf("idle") }
    );
    const alpha = screen.getByRole("button", { name: "alpha, needs you" });
    expect(alpha.getAttribute("aria-current")).toBe("true");
    const beta = screen.getByRole("button", { name: "beta, failed" });
    expect(beta.getAttribute("aria-current")).toBeNull();
    expect(screen.getByRole("button", { name: "gamma" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "delta" })).toBeTruthy();
    fireEvent.click(beta);
    expect(own.onSelect).toHaveBeenCalledWith("b");
  });

  it("the session in view keeps a neutral bar", () => {
    // "a" is the active id, here the second dot.
    renderRail({}, [
      railSession("x", "one"),
      railSession("a", "two"),
      railSession("z", "three"),
    ]);
    const hasBar = (button: HTMLElement) =>
      Array.from(button.querySelectorAll("span")).some(
        (s) =>
          s.classList.contains("bg-foreground") && s.classList.contains("w-0.5")
      );
    for (const [name, current] of [
      ["one", false],
      ["two", true],
      ["three", false],
    ] as const) {
      const button = screen.getByRole("button", { name });
      expect(button.getAttribute("aria-current"), name).toBe(
        current ? "true" : null
      );
      expect(hasBar(button), name).toBe(current);
    }
  });

  it("only Expand carries data-sidebar-toggle, and it expands", () => {
    const own = renderRail(makeHandlers(), [railSession("a", "alpha")]);
    const expand = screen.getByRole("button", { name: "Expand sidebar" });
    // DesktopView moves focus to [data-sidebar-toggle] after a collapse (contract 3.4).
    expect(expand.hasAttribute("data-sidebar-toggle")).toBe(true);
    expect(document.querySelectorAll("[data-sidebar-toggle]")).toHaveLength(1);
    fireEvent.click(expand);
    expect(own.onExpand).toHaveBeenCalledTimes(1);
  });
});

describe("QuickSwitcher", () => {
  // The palette prop behind every NAV_COMMANDS target that takes a handler
  // (theme, worktrees and agents open a local dialog instead).
  const PROP_FOR: Record<string, string> = {
    "new-session": "onNewSession",
    dispatch: "onOpenDispatch",
    "verdict-inbox": "onOpenVerdictInbox",
    "fleet-board": "onOpenFleetBoard",
    "fleet-management": "onOpenFleetManagement",
    insight: "onOpenInsight",
    workflows: "onOpenWorkflows",
    "ask-stoa": "onOpenAskStoa",
    notes: "onOpenNotes",
    commands: "onOpenCommands",
    "live-wall": "onOpenLiveWall",
    "agent-monitor": "onOpenAgentMonitor",
    activity: "onOpenActivity",
    sharing: "onShowSharing",
    notifications: "onShowNotifications",
    shortcuts: "onShowShortcuts",
    guide: "onShowGuide",
  };

  it("each command runs only its own handler", () => {
    const handlers = Object.fromEntries(
      Object.values(PROP_FOR).map((prop) => [prop, vi.fn()])
    );
    render(
      <QuickSwitcher
        sessions={[]}
        open
        onOpenChange={vi.fn()}
        onSelectSession={vi.fn()}
        {...handlers}
      />
    );
    const wired = NAV_COMMANDS.filter((c) => c.target in PROP_FOR);
    expect(wired).toHaveLength(17);
    for (const command of wired) {
      for (const fn of Object.values(handlers)) fn.mockClear();
      fireEvent.click(screen.getByRole("button", { name: command.label }));
      const own = handlers[PROP_FOR[command.target]];
      for (const fn of Object.values(handlers)) {
        expect(fn, command.id).toHaveBeenCalledTimes(fn === own ? 1 : 0);
      }
    }
  });

  // A command closes the palette, then runs, so the palette's open state is real
  // here: an open palette would hide the dialog it opens from the role queries.
  function Palette() {
    const [open, setOpen] = useState(true);
    return (
      <QuickSwitcher
        sessions={[]}
        open={open}
        onOpenChange={setOpen}
        onSelectSession={() => {}}
      />
    );
  }

  it("Theme and Worktrees open their own dialog; Agents waits for its dialog", () => {
    state.dialogs = ["theme", "worktrees"];
    for (const [label, id, other] of [
      ["Change theme", "theme", "worktrees"],
      ["Open Worktrees", "worktrees", "theme"],
    ] as const) {
      render(<Palette />);
      expect(
        screen.queryByRole("button", { name: "Agent CLI updates" })
      ).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(screen.getByRole("dialog", { name: `dialog ${id}` })).toBeTruthy();
      // Only its own: Theme opening Worktrees (or both) fails here.
      expect(
        screen.queryByRole("dialog", { name: `dialog ${other}` }),
        label
      ).toBeNull();
      cleanup();
    }

    // The Agents pull request registers its dialog (contract 5.3); then the
    // command shows and opens it.
    state.dialogs = ["theme", "worktrees", "agents"];
    render(<Palette />);
    fireEvent.click(screen.getByRole("button", { name: "Agent CLI updates" }));
    expect(screen.getByRole("dialog", { name: "dialog agents" })).toBeTruthy();
  });
});
