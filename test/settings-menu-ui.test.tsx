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

const state = vi.hoisted(() => ({
  reviews: 0,
  costs: undefined as unknown,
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
// Only Theme is registered here, so Worktrees and Agents stay hidden; the host
// is a stand-in that shows which dialog is open and lets the test close it.
vi.mock("@/components/nav/local-dialogs", async () => {
  const { createElement } = await import("react");
  return {
    hasLocalDialog: (id: string) => id === "theme",
    LocalDialogHost: ({
      id,
      onClose,
    }: {
      id: string | null;
      onClose: () => void;
    }) =>
      id
        ? createElement(
            "div",
            { role: "dialog", "aria-label": `dialog ${id}` },
            createElement(
              "button",
              { type: "button", onClick: onClose },
              "close dialog"
            )
          )
        : null,
  };
});
vi.mock("next-themes", () => ({
  useTheme: () => ({ theme: themeState.theme, setTheme: themeState.setTheme }),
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
  state.reviews = 0;
  state.costs = undefined;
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
      "Workflows",
      "Verdict Inbox",
      "Fleet Board",
      "Fleet Management",
      "Live Wall",
      "Agent Monitor",
      "Activity",
    ]);
    expect(itemLabels(groups[1])).toEqual(["Ask Stoa", "Notes", "Commands"]);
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
    expect(handlerItems).toHaveLength(16);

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
  });

  it("reviews show on the row and beside Verdict Inbox and Fleet Board", () => {
    state.reviews = 3;
    renderMenu(makeHandlers());
    const button = screen.getByRole("button", {
      name: "Settings & tools, 3 to review",
    });
    expect(button.textContent).toContain("3");
    openMenu();
    for (const label of ["Verdict Inbox", "Fleet Board"]) {
      const item = menuItem(label);
      expect(within(item).getByText("3")).toBeTruthy();
      // The count takes the chord's place.
      expect(item.textContent).not.toContain("Ctrl+Shift+");
    }
    expect(menuItem("Dispatch").textContent).not.toContain("3");
  });

  it("the spend item shows the figure and opens Insight", async () => {
    state.costs = { totalUsd: 12.3, sessions: {}, levels: {} };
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

    state.costs = { totalUsd: 12.3, sessions: {}, levels: {} };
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
