// @vitest-environment jsdom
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
import {
  PRIMARY_NAV_ITEMS,
  PrimaryNavProvider,
  type PrimaryNavHandlers,
} from "@/components/nav/primary-nav";
import type { Session } from "@/lib/db";
import type { SessionStatus } from "@/components/views/types";

const state = vi.hoisted(() => ({
  autoFocusEvents: [] as Event[],
}));
const themeState = vi.hoisted(() => ({
  theme: "dark-ocean",
  setTheme: vi.fn(),
}));

// Stand-in dialog host showing which dialog is open; like Radix, it runs
// onCloseAutoFocus after the dialog is gone and records that event.
vi.mock("@/components/nav/local-dialogs", async () => {
  const { createElement } = await import("react");
  return {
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
vi.mock("@/data/code-search", () => ({
  useRipgrepAvailable: () => ({ data: false }),
}));

beforeAll(() => {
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
  vi.restoreAllMocks();
  state.autoFocusEvents = [];
  themeState.theme = "dark-ocean";
  themeState.setTheme.mockReset();
});

type Handlers = Record<NavHandlerKey, Mock<() => void>>;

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

const trigger = () => screen.getByRole("button", { name: "Settings & tools" });
const openMenu = () => fireEvent.keyDown(trigger(), { key: "Enter" });

const ownText = (el: Element) =>
  Array.from(el.childNodes)
    .filter((n) => n.nodeType === Node.TEXT_NODE)
    .map((n) => n.textContent)
    .join("")
    .trim();
const menuItems = (root: ParentNode = document) =>
  Array.from(root.querySelectorAll<HTMLElement>('[role="menuitem"]'));
const menuItem = (label: string) => {
  const item = menuItems().find((el) => ownText(el) === label);
  if (!item) throw new Error(`no menu item "${label}"`);
  return item;
};
const itemLabels = (root: HTMLElement) => menuItems(root).map(ownText);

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

  it("opens one App group with Theme, Keyboard shortcuts, Guide, Worktrees and nothing excluded", () => {
    renderMenu(makeHandlers());
    openMenu();
    const groups = screen.getAllByRole("group");
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual(["App"]);
    expect(itemLabels(groups[0])).toEqual([
      "Theme",
      "Keyboard shortcuts",
      "Guide",
      "Worktrees",
    ]);
    expect(
      within(menuItem("Keyboard shortcuts")).getByText("Shift+?")
    ).toBeTruthy();

    for (const excluded of [
      "Insight",
      "Dispatch",
      "Verdict Inbox",
      "Runs",
      "Fleet Management",
      "Live Wall",
      "Agent Monitor",
      "Activity",
      "Workflows",
      "Notes",
      "Commands",
      "Sharing",
      "Notifications",
      "Spend",
      "Agents",
      "Sessions",
      "Projects",
      "Tasks",
    ]) {
      expect(menuItems().some((el) => ownText(el) === excluded)).toBe(false);
    }
  });

  it("each handler item runs only its own handler, after the menu closes", async () => {
    const menuOpenAtCall: boolean[] = [];
    const handlers = makeHandlers(menuOpenAtCall);
    renderMenu(handlers);
    const handlerItems = SETTINGS_MENU_ITEMS.filter((i) => i.handler);
    expect(handlerItems.map((i) => i.label)).toEqual([
      "Keyboard shortcuts",
      "Guide",
    ]);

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
    const button = trigger();

    openMenu();
    fireEvent.click(menuItem("Guide"));
    await waitFor(() => expect(handlers.onShowGuide).toHaveBeenCalledTimes(1));

    openMenu();
    expect(document.activeElement).not.toBe(button);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(document.activeElement).toBe(button));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(handlers.onShowGuide).toHaveBeenCalledTimes(1);
    for (const [key, fn] of Object.entries(handlers)) {
      if (key !== "onShowGuide") expect(fn).not.toHaveBeenCalled();
    }
  });

  it.each([
    ["Theme", "theme"],
    ["Worktrees", "worktrees"],
  ])(
    "%s opens after the menu closes; closing it puts focus back on the row",
    async (label, id) => {
      renderMenu(makeHandlers());
      openMenu();
      fireEvent.click(menuItem(label));
      const dialog = await screen.findByRole("dialog", {
        name: `dialog ${id}`,
      });
      expect(screen.queryByRole("menu")).toBeNull();

      const close = within(dialog).getByRole("button", {
        name: "close dialog",
      });
      close.focus();
      expect(document.activeElement).toBe(close);
      fireEvent.click(close);
      expect(screen.queryByRole("dialog")).toBeNull();
      await waitFor(() => expect(document.activeElement).toBe(trigger()));
      expect(state.autoFocusEvents).toHaveLength(1);
      expect(state.autoFocusEvents[0].defaultPrevented).toBe(true);
    }
  );

  it("the rail variant", () => {
    renderMenu(makeHandlers(), "rail");
    const button = screen.getByRole("button", { name: "Settings & tools" });
    expect(button.hasAttribute("data-settings-trigger")).toBe(true);
    expect(button.className.split(/\s+/)).toContain("h-8");
    stubFocusVisible(true);
    fireEvent.focus(button);
    expect(screen.getByRole("tooltip").textContent).toBe("Settings & tools");
  });

  it("focus handed back by a script opens no rail tooltip", () => {
    renderMenu(makeHandlers(), "rail");
    stubFocusVisible(false);
    fireEvent.focus(trigger());
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("the rail trigger shows the open fill through aria-expanded", async () => {
    const handlers = makeHandlers();
    renderMenu(handlers, "rail");
    const button = trigger();
    const classes = button.className.split(/\s+/);
    expect(classes).toContain("aria-expanded:bg-sidebar-accent");
    expect(classes).not.toContain("data-[state=open]:bg-sidebar-accent");
    expect(button.getAttribute("aria-expanded")).toBe("false");
    openMenu();
    expect(button.getAttribute("aria-expanded")).toBe("true");

    fireEvent.click(menuItem("Guide"));
    await waitFor(() => expect(document.activeElement).toBe(button));
    expect(handlers.onShowGuide).toHaveBeenCalledTimes(1);
    expect(button.getAttribute("aria-expanded")).toBe("false");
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

  function makePrimaryHandlers() {
    return {
      onOpenSessions: vi.fn(),
      onOpenProjects: vi.fn(),
      onOpenTasks: vi.fn(),
      onOpenSearch: vi.fn(),
      onOpenFiles: vi.fn(),
      onOpenGit: vi.fn(),
    };
  }

  function renderRail(
    primary: PrimaryNavHandlers = makePrimaryHandlers(),
    sessions: Session[] = [],
    sessionStatuses: Record<string, SessionStatus> = {},
    extra: { onNewSession?: () => void } = {}
  ) {
    const own = { onSelect: vi.fn(), onExpand: vi.fn(), ...extra };
    const view = render(
      <TooltipProvider>
        <PrimaryNavProvider value={{ handlers: primary }}>
          <SidebarRail
            sessions={sessions}
            projects={[]}
            sessionStatuses={sessionStatuses}
            activeSessionId="a"
            onSelect={own.onSelect}
            onExpand={own.onExpand}
            onNewSession={own.onNewSession}
          />
        </PrimaryNavProvider>
      </TooltipProvider>
    );
    return { ...own, ...view };
  }

  it("always exposes exactly the five shared destinations in order inside nav", () => {
    const { container } = renderRail();
    const nav = container.querySelector("nav")!;
    const labels = Array.from(nav.querySelectorAll("button")).map((b) =>
      b.getAttribute("aria-label")
    );
    expect(labels).toEqual(["Projects", "Tasks", "Search", "Files", "Git"]);
    expect(labels).toEqual(PRIMARY_NAV_ITEMS.map((i) => i.label));
    expect(screen.queryByRole("button", { name: "Sessions" })).toBeNull();
    for (const label of labels) {
      const button = screen.getByRole("button", { name: label! });
      expect(button.getAttribute("tabindex")).not.toBe("-1");
      expect(button.className).toMatch(/focus-visible:ring/);
    }
  });

  it("each primary destination runs only its own handler and never expands the rail", () => {
    const primary = makePrimaryHandlers();
    const { onExpand } = renderRail(primary);
    for (const item of PRIMARY_NAV_ITEMS) {
      for (const fn of Object.values(primary)) fn.mockClear();
      fireEvent.click(screen.getByRole("button", { name: item.label }));
      const own = primary[item.handlerKey]!;
      for (const fn of Object.values(primary)) {
        expect(fn, item.label).toHaveBeenCalledTimes(fn === own ? 1 : 0);
      }
      expect(onExpand).not.toHaveBeenCalled();
    }
  });

  it("omits excluded fleet destinations and keeps New session as separate chrome", () => {
    const onNewSession = vi.fn();
    const { container } = renderRail(
      makePrimaryHandlers(),
      [],
      {},
      { onNewSession }
    );
    const nav = container.querySelector("nav")!;
    for (const label of [
      "Workflows",
      "Runs",
      "Insight",
      "Dispatch",
      "Notes",
      "Commands",
    ]) {
      expect(screen.queryByRole("button", { name: label })).toBeNull();
    }
    const newButton = screen.getByRole("button", { name: "New session" });
    expect(nav.contains(newButton)).toBe(false);
    expect(
      newButton.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
    fireEvent.click(newButton);
    expect(onNewSession).toHaveBeenCalledTimes(1);
  });

  it("tooltips show Expand chord and give Search no switcher chord", () => {
    renderRail();
    const expand = screen.getByRole("button", { name: "Expand sidebar" });
    fireEvent.focus(expand);
    expect(screen.getByRole("tooltip").textContent).toContain("Ctrl+B");
    fireEvent.blur(expand);
    const search = screen.getByRole("button", { name: "Search" });
    fireEvent.focus(search);
    expect(screen.getByRole("tooltip").textContent).toBe("Search");
    fireEvent.blur(search);
  });

  it("a dot's name carries its state, and the dot selects its session", () => {
    const { onSelect } = renderRail(
      makePrimaryHandlers(),
      [
        railSession("a", "alpha"),
        railSession("b", "beta"),
        railSession("c", "gamma"),
      ],
      { a: statusOf("waiting"), b: statusOf("error"), c: statusOf("idle") }
    );
    const alpha = screen.getByRole("button", { name: "alpha, needs you" });
    expect(alpha.getAttribute("aria-current")).toBe("true");
    const beta = screen.getByRole("button", { name: "beta, failed" });
    expect(beta.getAttribute("aria-current")).toBeNull();
    expect(screen.getByRole("button", { name: "gamma" })).toBeTruthy();
    fireEvent.click(beta);
    expect(onSelect).toHaveBeenCalledWith("b");
  });

  it("only Expand carries data-sidebar-toggle, and it expands", () => {
    const { onExpand } = renderRail(makePrimaryHandlers(), [
      railSession("a", "alpha"),
    ]);
    const expand = screen.getByRole("button", { name: "Expand sidebar" });
    expect(expand.hasAttribute("data-sidebar-toggle")).toBe(true);
    expect(document.querySelectorAll("[data-sidebar-toggle]")).toHaveLength(1);
    fireEvent.click(expand);
    expect(onExpand).toHaveBeenCalledTimes(1);
    expect(document.querySelectorAll("[data-settings-trigger]")).toHaveLength(
      1
    );
  });
});

describe("QuickSwitcher retained commands", () => {
  const COMMANDS: [string, string][] = [
    ["New Session", "onNewSession"],
    ["Open Search", "onOpenSearch"],
    ["Open Files", "onOpenFiles"],
    ["Open Git", "onOpenGit"],
    ["Open Tasks", "onShowTasks"],
    ["Open Projects", "onShowProjects"],
    ["Keyboard shortcuts", "onShowShortcuts"],
    ["What Stoa can do", "onShowGuide"],
  ];

  function renderSwitcher(
    handlers: Record<string, (() => void) | undefined>,
    onOpenChange = vi.fn()
  ) {
    render(
      <QuickSwitcher
        sessions={[]}
        open
        onOpenChange={onOpenChange}
        onSelectSession={vi.fn()}
        {...handlers}
      />
    );
    return onOpenChange;
  }

  it("with all eight retained handlers wired, each command runs only its own and closes", () => {
    const handlers = Object.fromEntries(
      COMMANDS.map(([, prop]) => [prop, vi.fn()])
    );
    const onOpenChange = renderSwitcher(handlers);
    for (const [label, prop] of COMMANDS) {
      for (const fn of Object.values(handlers)) fn.mockClear();
      onOpenChange.mockClear();
      fireEvent.click(screen.getByRole("button", { name: label }));
      expect(handlers[prop], label).toHaveBeenCalledTimes(1);
      for (const [otherProp, fn] of Object.entries(handlers)) {
        if (otherProp !== prop) expect(fn, label).not.toHaveBeenCalled();
      }
      expect(onOpenChange).toHaveBeenCalledWith(false);
    }
  });

  it("omits commands whose handlers are not wired and all excluded commands", () => {
    renderSwitcher({ onNewSession: vi.fn(), onShowTasks: vi.fn() });
    expect(screen.getByRole("button", { name: "New Session" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Open Tasks" })).toBeTruthy();
    for (const [label] of COMMANDS) {
      if (label === "New Session" || label === "Open Tasks") continue;
      expect(screen.queryByRole("button", { name: label })).toBeNull();
    }
    for (const excluded of [
      "Open Dispatch",
      "Open Workflows",
      "Open Runs",
      "Open Insight",
      "Open Notes",
      "Open Commands",
      "Open Live Wall",
      "Open Agent Monitor",
      "Open Activity",
      "Open Sharing",
      "Open Notifications",
      "Open Worktrees",
      "Agent CLI updates",
    ]) {
      expect(screen.queryByRole("button", { name: excluded })).toBeNull();
    }
  });
});
