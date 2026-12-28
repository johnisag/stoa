// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import Home from "@/app/page";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  SIDEBAR_COLLAPSED_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
} from "@/lib/desktop-sidebar-width";
import { isMacPlatform } from "@/lib/keybindings";

// Keep the real DesktopView, SessionList, SidebarTop, SidebarRail, SidebarFooter
// and SettingsMenu trigger mounted from the real app shell (app/page.tsx), and
// stub only network/data hooks and modal/pane bodies so jsdom never opens sockets
// or runs agent backends.
vi.mock("@/components/Pane", () => ({ Pane: () => null }));
// Render the real SearchView surface when PaneProvider's focused pane has an
// active "search" view tab, so primary-nav tests can assert the Search scope
// surface rather than only internal callback names. No xterm/PTY mounts.
vi.mock("@/components/PaneLayout", async () => {
  const React = await import("react");
  const { usePanes } = await import("@/contexts/PaneContext");
  const { SearchView } =
    await import("@/components/views/SearchView/SearchView");
  function ProbePaneLayout() {
    const { getActiveTab, focusedPaneId } = usePanes();
    const active = getActiveTab(focusedPaneId);
    if (active?.view !== "search") return null;
    return React.createElement(SearchView, {
      sessions: [],
      projects: [],
      tasks: [],
      initialRootPath: "/repo",
    });
  }
  return { PaneLayout: ProbePaneLayout };
});
vi.mock("@/components/NewSessionDialog", () => ({
  NewSessionDialog: () => null,
}));
vi.mock("@/components/NotificationSettings", () => ({
  NotificationSettings: () => null,
}));
vi.mock("@/components/QuickSwitcher", () => ({
  QuickSwitcher: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="Quick switcher" /> : null,
}));
vi.mock("@/components/ShortcutsHelp", () => ({ ShortcutsHelp: () => null }));
vi.mock("@/components/StoaGuide", () => ({ StoaGuide: () => null }));

vi.mock("@/components/Projects", () => ({
  ProjectsSection: () => null,
  ProjectSettingsDialog: () => null,
}));
vi.mock("@/components/FolderPicker", () => ({ FolderPicker: () => null }));
vi.mock("@/components/SessionList/hooks/useSessionListMutations", () => ({
  useSessionListMutations: () => ({
    handleRefresh: vi.fn(),
    handleDeleteProject: vi.fn(),
    handleRenameProject: vi.fn(),
    handleMoveSessionToProject: vi.fn(),
    handleForkSession: vi.fn(),
    handleDeleteSession: vi.fn(),
    handleRenameSession: vi.fn(),
    handleBulkDelete: vi.fn(async () => {}),
  }),
}));
vi.mock("@/data/sessions", () => ({
  useSessionsQuery: () => ({
    data: { sessions: [] },
    isPending: false,
    isError: false,
    error: null,
    refetch: vi.fn(async () => ({})),
  }),
}));
vi.mock("@/data/projects", () => ({
  useProjectsQuery: () => ({ data: [], isPending: false, isError: false }),
  useCreateProject: () => ({ mutate: vi.fn() }),
}));
vi.mock("@/data/statuses", () => ({ useStatusEventStream: () => {} }));
vi.mock("@/hooks/useSessionStatuses", () => ({
  useSessionStatuses: () => ({ sessionStatuses: {} }),
}));
vi.mock("@/components/nav/local-dialogs", () => ({
  LocalDialogHost: () => null,
}));

const REQUIRED_NAV_LABELS = ["Projects", "Tasks", "Search", "Files", "Git"];

// Destinations that live behind Search (Ctrl/Cmd+K) or Settings & tools today,
// not among the five primary sidebar destinations.
const EXCLUDED_DESTINATION_LABELS = [
  "Workflows",
  "Runs",
  "Insight",
  "Dispatch",
  "Verdict Inbox",
  "Fleet Management",
  "Live Wall",
  "Agent Monitor",
  "Activity",
  "Notes",
  "Commands",
  "Sharing",
];

// Chrome/action controls (sidebar toggle, settings menu trigger, the New session
// action and its overflow menu) are not primary navigation destination rows.
const CHROME_CONTROL_NAMES = new Set(["New session", "Projects and sessions"]);

function accessibleName(el: HTMLElement): string {
  const aria = el.getAttribute("aria-label");
  if (aria && aria.trim()) return aria.trim();
  const clone = el.cloneNode(true) as HTMLElement;
  clone
    .querySelectorAll("svg, [aria-hidden='true']")
    .forEach((n) => n.remove());
  return (clone.textContent ?? "").replace(/\s+/g, " ").trim();
}

function getSidebar(): HTMLElement {
  return screen.getByRole("complementary", { name: "Sessions" });
}

/** Primary nav destination elements (excluding toggle/settings/action chrome). */
function navItemElements(aside: HTMLElement): HTMLElement[] {
  const scope = aside.querySelector("nav") ?? aside;
  return Array.from(scope.querySelectorAll<HTMLElement>("button, a[href]"))
    .filter(
      (el) =>
        !el.hasAttribute("data-sidebar-toggle") &&
        !el.hasAttribute("data-settings-trigger") &&
        !el.closest("[data-settings-trigger]")
    )
    .filter((el) => {
      const name = accessibleName(el);
      return (
        name.length > 0 &&
        !CHROME_CONTROL_NAMES.has(name) &&
        !/^settings & tools(\b|$)/i.test(name)
      );
    });
}

/** Accessible names, in DOM order, of the primary nav destinations in `aside`. */
function primaryNavLabels(aside: HTMLElement): string[] {
  return navItemElements(aside).map((el) => accessibleName(el));
}

function primaryNavElements(aside: HTMLElement): HTMLElement[] {
  return navItemElements(aside).filter((el) =>
    REQUIRED_NAV_LABELS.includes(accessibleName(el))
  );
}

function sidebarWidth(aside: HTMLElement): number {
  return Number.parseFloat(aside.style.width);
}

function renderHome() {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <Home />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

/** Let post-hydration effects and scheduled callbacks settle inside act(). */
async function settle() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
}

async function renderExpandedHome() {
  const view = renderHome();
  await screen.findByRole("button", { name: "Collapse sidebar" });
  await settle();
  return view;
}

async function collapseViaButton() {
  fireEvent.click(screen.getByRole("button", { name: "Collapse sidebar" }));
  await screen.findByRole("button", { name: "Expand sidebar" });
}

function pressModB(target: Element) {
  return pressMod(target, "b");
}

function pressMod(target: Element, key: string) {
  const isMac = isMacPlatform();
  const event = new KeyboardEvent("keydown", {
    key,
    ctrlKey: !isMac,
    metaKey: isMac,
    bubbles: true,
    cancelable: true,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

// jsdom never matches :focus-visible after .focus(); simulate keyboard focus.
function stubFocusVisible(visible: boolean) {
  const matches = Element.prototype.matches;
  return vi.spyOn(Element.prototype, "matches").mockImplementation(function (
    this: Element,
    selectors: string
  ) {
    return selectors === ":focus-visible"
      ? visible
      : matches.call(this, selectors);
  });
}

beforeAll(() => {
  // Radix ScrollArea / Popper measure anchors; jsdom has no ResizeObserver.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
});

beforeEach(() => {
  window.localStorage.clear();
  window.innerWidth = 1280;
  window.innerHeight = 800;
  // jsdom has no layout (width 0 would clamp the sidebar to its 220 px minimum).
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    () =>
      ({
        bottom: 800,
        height: 800,
        left: 0,
        right: window.innerWidth,
        top: 0,
        width: window.innerWidth,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      }) as DOMRect
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      Promise.resolve(
        new Response("{}", {
          status: 200,
          headers: { "Content-Type": "application/json" },
        })
      )
    )
  );
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  window.localStorage.clear();
  document
    .querySelectorAll("[data-test-terminal]")
    .forEach((el) => el.remove());
  document.querySelectorAll("input").forEach((el) => {
    if (el.parentElement === document.body) el.remove();
  });
});

describe("desktop sidebar expanded and collapsed icon rail", () => {
  it("renders an expanded desktop sidebar by default on desktop", async () => {
    await renderExpandedHome();
    const aside = getSidebar();
    expect(sidebarWidth(aside)).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(sidebarWidth(aside)).toBeGreaterThan(SIDEBAR_COLLAPSED_WIDTH);
    expect(
      screen.getByRole("button", { name: "Collapse sidebar" })
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Expand sidebar" })).toBeNull();
    expect(
      screen.getByRole("separator", { name: "Resize sessions sidebar" })
    ).toBeTruthy();
    // Session list + footer are present in the expanded shell.
    expect(within(aside).getByText("Stoa")).toBeTruthy();
    expect(
      within(aside).getByRole("button", { name: /^Settings & tools/ })
    ).toBeTruthy();
  });

  it("renders a narrow desktop icon rail with labelled icon buttons when collapsed", async () => {
    await renderExpandedHome();
    await collapseViaButton();
    await settle();

    const aside = getSidebar();
    expect(sidebarWidth(aside)).toBe(SIDEBAR_COLLAPSED_WIDTH);
    expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Collapse sidebar" })
    ).toBeNull();
    expect(screen.queryByRole("separator")).toBeNull();
    // Icon-only controls still expose accessible names.
    const railButtons = within(aside).getAllByRole("button");
    expect(railButtons.length).toBeGreaterThan(0);
    for (const button of railButtons) {
      expect(accessibleName(button).trim().length).toBeGreaterThan(0);
    }
  });

  it("toggles between expanded list and icon rail via the explicit collapse/expand controls", async () => {
    await renderExpandedHome();

    const collapseButton = screen.getByRole("button", {
      name: "Collapse sidebar",
    });
    expect(collapseButton.tagName).toBe("BUTTON");
    expect(collapseButton.getAttribute("type")).toBe("button");
    expect(collapseButton.hasAttribute("data-sidebar-toggle")).toBe(true);

    fireEvent.click(collapseButton);
    const expandButton = await screen.findByRole("button", {
      name: "Expand sidebar",
    });
    expect(expandButton.tagName).toBe("BUTTON");
    expect(expandButton.hasAttribute("data-sidebar-toggle")).toBe(true);
    expect(sidebarWidth(getSidebar())).toBe(SIDEBAR_COLLAPSED_WIDTH);

    fireEvent.click(expandButton);
    await screen.findByRole("button", { name: "Collapse sidebar" });
    expect(screen.queryByRole("button", { name: "Expand sidebar" })).toBeNull();
    expect(sidebarWidth(getSidebar())).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(
      screen.getByRole("separator", { name: "Resize sessions sidebar" })
    ).toBeTruthy();
  });

  it("keeps primary nav destinations reachable and wired in both expanded sidebar and icon rail", async () => {
    await renderExpandedHome();
    const aside = getSidebar();

    // Existing primary destinations open their action from expanded rows.
    fireEvent.click(within(aside).getByRole("button", { name: "Tasks" }));
    fireEvent.click(within(aside).getByRole("button", { name: "Projects" }));

    // Search in expanded rows opens the Search view tab surface, never QuickSwitcher.
    const expandedSearch = within(aside).getByRole("button", {
      name: "Search",
    });
    expect(expandedSearch.textContent).toBe("Search");
    fireEvent.click(expandedSearch);
    expect(
      await screen.findByRole("tablist", { name: "Search scope" })
    ).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Quick switcher" })).toBeNull();

    await collapseViaButton();
    const collapsedAside = getSidebar();
    // Rail icon Search opens the Search view too and keeps the rail collapsed.
    fireEvent.click(
      within(collapsedAside).getByRole("button", { name: "Search" })
    );
    expect(screen.getByRole("tablist", { name: "Search scope" })).toBeTruthy();
    expect(screen.queryByRole("dialog", { name: "Quick switcher" })).toBeNull();
    expect(sidebarWidth(collapsedAside)).toBe(SIDEBAR_COLLAPSED_WIDTH);
    expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeTruthy();
  });

  it("opens Search scope via primary Search (and saves view='search'), while Mod+K alone opens QuickSwitcher", async () => {
    await renderExpandedHome();
    const aside = getSidebar();

    fireEvent.click(within(aside).getByRole("button", { name: "Search" }));
    expect(
      await screen.findByRole("tablist", { name: "Search scope" })
    ).toBeTruthy();
    for (const tab of [
      "Content",
      "File names",
      "Sessions",
      "Projects",
      "Tasks",
    ]) {
      expect(
        within(screen.getByRole("tablist", { name: "Search scope" })).getByRole(
          "tab",
          { name: tab }
        )
      ).toBeTruthy();
    }
    expect(screen.queryByRole("dialog", { name: "Quick switcher" })).toBeNull();

    const saved = JSON.parse(
      window.localStorage.getItem("stoa-pane-state") ?? "{}"
    ) as {
      focusedPaneId?: string;
      panes?: Record<
        string,
        { activeTabId: string; tabs: Array<{ id: string; view?: string }> }
      >;
    };
    const focused = saved.panes?.[saved.focusedPaneId ?? ""];
    expect(focused?.tabs.find((t) => t.id === focused.activeTabId)?.view).toBe(
      "search"
    );

    // Mod+K on app chrome opens QuickSwitcher and is independent of Search view.
    const event = pressMod(document.body, "k");
    expect(event.defaultPrevented).toBe(true);
    expect(
      await screen.findByRole("dialog", { name: "Quick switcher" })
    ).toBeTruthy();
  });

  it("opens QuickSwitcher via Mod+K without opening the Search view", async () => {
    await renderExpandedHome();
    const event = pressMod(document.body, "k");
    expect(event.defaultPrevented).toBe(true);
    expect(
      await screen.findByRole("dialog", { name: "Quick switcher" })
    ).toBeTruthy();
    expect(screen.queryByRole("tablist", { name: "Search scope" })).toBeNull();
  });
});

describe("desktop sidebar disclosure aria and focus", () => {
  it("exposes aria-expanded and aria-controls pointing at the stable labelled sidebar aside on Collapse and Expand", async () => {
    await renderExpandedHome();
    const collapse = screen.getByRole("button", { name: "Collapse sidebar" });
    const aside = getSidebar();
    expect(aside.id).toBeTruthy();
    expect(collapse.getAttribute("aria-expanded")).toBe("true");
    expect(collapse.getAttribute("aria-controls")).toBe(aside.id);

    fireEvent.click(collapse);
    const expand = await screen.findByRole("button", {
      name: "Expand sidebar",
    });
    const collapsedAside = getSidebar();
    expect(collapsedAside.id).toBe(aside.id);
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    expect(expand.getAttribute("aria-controls")).toBe(aside.id);
    expect(document.getElementById(expand.getAttribute("aria-controls")!)).toBe(
      collapsedAside
    );
  });

  it("moves focus to the surviving toggle on mouse click (not :focus-visible) and keyboard activation, never body", async () => {
    // Mouse-like focus: jsdom matches :focus-visible on programmatic focus, so
    // force matches(":focus-visible") to false to emulate a pointer click.
    stubFocusVisible(false);
    await renderExpandedHome();
    const collapse = screen.getByRole("button", { name: "Collapse sidebar" });
    collapse.focus();
    fireEvent.click(collapse);
    const expand = await screen.findByRole("button", {
      name: "Expand sidebar",
    });
    await waitFor(() => expect(document.activeElement).toBe(expand));
    expect(document.activeElement).not.toBe(document.body);

    // Keyboard activation on Expand (Enter -> click with detail 0).
    expand.focus();
    fireEvent.keyDown(expand, { key: "Enter", keyCode: 13, charCode: 13 });
    fireEvent.click(expand, { detail: 0 });
    const collapseAgain = await screen.findByRole("button", {
      name: "Collapse sidebar",
    });
    await waitFor(() => expect(document.activeElement).toBe(collapseAgain));
    expect(document.activeElement).not.toBe(document.body);

    // Keyboard activation on Collapse (Space -> keyup click with detail 0).
    collapseAgain.focus();
    fireEvent.keyDown(collapseAgain, {
      key: " ",
      keyCode: 32,
      charCode: 32,
    });
    fireEvent.keyUp(collapseAgain, {
      key: " ",
      keyCode: 32,
      charCode: 32,
    });
    fireEvent.click(collapseAgain, { detail: 0 });
    const expandAgain = await screen.findByRole("button", {
      name: "Expand sidebar",
    });
    await waitFor(() => expect(document.activeElement).toBe(expandAgain));
    expect(document.activeElement).not.toBe(document.body);
  });
});

describe("desktop sidebar Mod+B keybinding", () => {
  it("toggles the sidebar with Mod+B when focus is outside the terminal", async () => {
    await renderExpandedHome();
    expect(
      screen.getByRole("button", { name: "Collapse sidebar" })
    ).toBeTruthy();

    const closeEvent = pressModB(document.body);
    expect(closeEvent.defaultPrevented).toBe(true);
    await screen.findByRole("button", { name: "Expand sidebar" });
    expect(sidebarWidth(getSidebar())).toBe(SIDEBAR_COLLAPSED_WIDTH);

    const openEvent = pressModB(document.body);
    expect(openEvent.defaultPrevented).toBe(true);
    await screen.findByRole("button", { name: "Collapse sidebar" });
    expect(sidebarWidth(getSidebar())).toBe(SIDEBAR_DEFAULT_WIDTH);
  });

  it("fires Mod+B from app chrome buttons outside inputs and the terminal", async () => {
    await renderExpandedHome();
    const search = screen.getByRole("button", { name: "Search" });
    search.focus();
    const event = pressModB(search);
    expect(event.defaultPrevented).toBe(true);
    await screen.findByRole("button", { name: "Expand sidebar" });
  });

  it("leaves Mod+B alone inside the terminal (.xterm and descendants) and in text inputs", async () => {
    await renderExpandedHome();

    const xterm = document.createElement("div");
    xterm.className = "xterm";
    xterm.setAttribute("data-test-terminal", "");
    const xtermInput = document.createElement("textarea");
    xtermInput.className = "xterm-helper-textarea";
    xterm.appendChild(xtermInput);
    const nestedSpan = document.createElement("span");
    xterm.appendChild(nestedSpan);
    document.body.appendChild(xterm);

    // Collapse first, then verify Mod+B inside .xterm does not expand it either.
    await collapseViaButton();

    for (const target of [xterm, xtermInput, nestedSpan]) {
      const inTerm = pressModB(target);
      expect(inTerm.defaultPrevented).toBe(false);
      await settle();
      expect(
        screen.getByRole("button", { name: "Expand sidebar" })
      ).toBeTruthy();
      expect(
        screen.queryByRole("button", { name: "Collapse sidebar" })
      ).toBeNull();
    }

    // Back to expanded: an input field is not app chrome either.
    pressModB(document.body);
    await screen.findByRole("button", { name: "Collapse sidebar" });

    const input = document.createElement("input");
    document.body.appendChild(input);
    const inInput = pressModB(input);
    expect(inInput.defaultPrevented).toBe(false);
    await settle();
    expect(
      screen.getByRole("button", { name: "Collapse sidebar" })
    ).toBeTruthy();
    input.remove();
  });
});

describe("desktop sidebar collapsed-state persistence", () => {
  it("persists a collapsed sidebar so a fresh mount restores the icon rail", async () => {
    const first = await renderExpandedHome();
    await collapseViaButton();
    expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeTruthy();

    // Simulate a reload: full unmount, same localStorage, fresh Home mount.
    first.unmount();
    renderHome();
    await settle();
    await settle();

    expect(sidebarWidth(getSidebar())).toBe(SIDEBAR_COLLAPSED_WIDTH);
    expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Collapse sidebar" })
    ).toBeNull();
  });

  it("restores the expanded sidebar after re-expanding and remounting", async () => {
    const first = await renderExpandedHome();
    await collapseViaButton();
    fireEvent.click(screen.getByRole("button", { name: "Expand sidebar" }));
    await screen.findByRole("button", { name: "Collapse sidebar" });

    first.unmount();
    renderHome();
    await settle();

    expect(sidebarWidth(getSidebar())).toBe(SIDEBAR_DEFAULT_WIDTH);
    expect(
      screen.getByRole("button", { name: "Collapse sidebar" })
    ).toBeTruthy();
  });

  it("persists collapse triggered by Mod+B as well", async () => {
    const first = await renderExpandedHome();
    pressModB(document.body);
    await screen.findByRole("button", { name: "Expand sidebar" });

    first.unmount();
    renderHome();
    await settle();
    await settle();

    expect(sidebarWidth(getSidebar())).toBe(SIDEBAR_COLLAPSED_WIDTH);
    expect(screen.getByRole("button", { name: "Expand sidebar" })).toBeTruthy();
  });
});

describe("desktop sidebar visible focus and keyboard operation", () => {
  it("exposes visible focus-ring styling on toggle and nav controls, all natively tabbable", async () => {
    await renderExpandedHome();

    const checkControls = (scope: HTMLElement) => {
      const controls = [
        screen.getByRole("button", {
          name: scope.querySelector('[aria-label="Expand sidebar"]')
            ? "Expand sidebar"
            : "Collapse sidebar",
        }),
        ...within(scope)
          .getAllByRole("button")
          .filter(
            (b) =>
              !b.hasAttribute("data-sidebar-toggle") &&
              !b.hasAttribute("data-settings-trigger") &&
              !b.closest("[data-settings-trigger]")
          ),
      ];
      for (const control of controls) {
        expect(control.tagName).toBe("BUTTON");
        expect(control.getAttribute("tabindex")).not.toBe("-1");
        // A focus-visible ring/outline/bg utility, not just a bare outline-none.
        expect(control.className).toMatch(
          /focus-visible:(ring|outline-[1-9]|bg-)/
        );
      }
    };

    checkControls(getSidebar());
    await collapseViaButton();
    const rail = getSidebar();
    checkControls(rail);
    const railExpand = screen.getByRole("button", { name: "Expand sidebar" });
    expect(railExpand.className).toMatch(
      /focus-visible:(ring|outline-[1-9]|bg-)/
    );
  });

  it("moves keyboard focus between collapse and expand toggles without dropping to body", async () => {
    stubFocusVisible(true);
    await renderExpandedHome();

    const collapse = screen.getByRole("button", { name: "Collapse sidebar" });
    act(() => collapse.focus());
    expect(document.activeElement).toBe(collapse);
    fireEvent.click(collapse);

    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Expand sidebar" })
      )
    );

    const expand = document.activeElement as HTMLElement;
    fireEvent.click(expand);
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole("button", { name: "Collapse sidebar" })
      )
    );
  });

  it("operates the collapse and expand toggles through keyboard focus + activation", async () => {
    stubFocusVisible(true);
    await renderExpandedHome();

    const collapse = screen.getByRole("button", { name: "Collapse sidebar" });
    act(() => collapse.focus());
    expect(document.activeElement).toBe(collapse);
    // Native <button type="button"> activates on Enter/Space via click.
    fireEvent.keyDown(collapse, { key: "Enter", code: "Enter" });
    fireEvent.click(collapse);
    await screen.findByRole("button", { name: "Expand sidebar" });

    await waitFor(() => {
      const active = document.activeElement as HTMLElement | null;
      expect(active?.getAttribute("aria-label")).toBe("Expand sidebar");
    });
    fireEvent.click(document.activeElement as HTMLElement);
    await screen.findByRole("button", { name: "Collapse sidebar" });
  });
});

describe("desktop sidebar final primary navigation labels", () => {
  it("expanded sidebar exposes exactly Projects, Tasks, Search, Files, Git in order and no Sessions button", async () => {
    await renderExpandedHome();
    expect(primaryNavLabels(getSidebar())).toEqual(REQUIRED_NAV_LABELS);
    expect(
      within(getSidebar()).queryByRole("button", { name: "Sessions" })
    ).toBeNull();
  });

  it("collapsed icon rail exposes exactly Projects, Tasks, Search, Files, Git in order and no Sessions button", async () => {
    await renderExpandedHome();
    await collapseViaButton();
    expect(primaryNavLabels(getSidebar())).toEqual(REQUIRED_NAV_LABELS);
    expect(
      within(getSidebar()).queryByRole("button", { name: "Sessions" })
    ).toBeNull();
  });

  it("renders all five destinations as individually labelled focusable controls in both modes", async () => {
    await renderExpandedHome();
    for (const label of REQUIRED_NAV_LABELS) {
      const found = primaryNavElements(getSidebar()).filter(
        (el) => accessibleName(el) === label
      );
      expect(found, `expanded nav control "${label}"`).toHaveLength(1);
      expect(found[0].getAttribute("tabindex")).not.toBe("-1");
    }

    await collapseViaButton();
    for (const label of REQUIRED_NAV_LABELS) {
      const found = primaryNavElements(getSidebar()).filter(
        (el) => accessibleName(el) === label
      );
      expect(found, `rail nav control "${label}"`).toHaveLength(1);
      expect(found[0].getAttribute("tabindex")).not.toBe("-1");
    }
  });

  it("omits excluded destinations from the expanded sidebar navigation", async () => {
    await renderExpandedHome();
    const aside = getSidebar();
    for (const label of EXCLUDED_DESTINATION_LABELS) {
      expect(
        within(aside).queryByRole("button", { name: label }),
        label
      ).toBeNull();
      expect(
        within(aside).queryByRole("link", { name: label }),
        label
      ).toBeNull();
    }
  });

  it("omits excluded destinations from the collapsed icon rail", async () => {
    await renderExpandedHome();
    await collapseViaButton();
    const rail = getSidebar();
    for (const label of EXCLUDED_DESTINATION_LABELS) {
      expect(
        within(rail).queryByRole("button", { name: label }),
        label
      ).toBeNull();
      expect(
        within(rail).queryByRole("link", { name: label }),
        label
      ).toBeNull();
    }
  });
});
