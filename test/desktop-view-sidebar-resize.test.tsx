// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { DesktopView } from "@/components/views/DesktopView";
import type { ViewProps } from "@/components/views/types";

// Capture the props DesktopView hands to its children; render nothing.
// vi.hoisted: vi.mock factories are hoisted above ordinary top-level code.
const { captured, capture } = vi.hoisted(() => {
  const captured: Record<string, Record<string, unknown>> = {};
  const capture = (name: string) => (props: Record<string, unknown>) => {
    captured[name] = props;
    return null;
  };
  return { captured, capture };
});

vi.mock("@/components/SessionList", () => ({
  SessionList: capture("SessionList"),
}));
vi.mock("@/components/NewSessionDialog", () => ({
  NewSessionDialog: capture("NewSessionDialog"),
}));
vi.mock("@/components/NotificationSettings", () => ({
  NotificationSettings: capture("NotificationSettings"),
}));
vi.mock("@/components/DevServers/StartServerDialog", () => ({
  StartServerDialog: () => null,
}));
vi.mock("@/components/SidebarFooter", () => ({
  SidebarFooter: capture("SidebarFooter"),
}));
vi.mock("@/components/SidebarRail", () => ({
  SidebarRail: capture("SidebarRail"),
}));
vi.mock("@/components/PaneLayout", () => ({
  PaneLayout: () => null,
}));
vi.mock("@/components/FleetBar/FleetBar", () => ({
  FleetBar: () => null,
}));
vi.mock("@/components/OnboardingChecklist", () => ({
  OnboardingChecklist: () => null,
}));
vi.mock("@/components/QuickSwitcher", () => ({
  QuickSwitcher: capture("QuickSwitcher"),
}));
vi.mock("@/stores/fileOpen", () => ({
  fileOpenActions: { requestOpen: vi.fn() },
}));

const STORAGE_KEY = "stoa:desktop-sidebar-width";

function viewProps(overrides: Partial<ViewProps> = {}): ViewProps {
  return {
    sessions: [],
    projects: [],
    sessionStatuses: {},
    sidebarOpen: true,
    setSidebarOpen: vi.fn(),
    activeSession: undefined,
    focusedActiveTab: null,
    showNewSessionDialog: false,
    setShowNewSessionDialog: vi.fn(),
    newSessionProjectId: null,
    showNotificationSettings: false,
    setShowNotificationSettings: vi.fn(),
    showQuickSwitcher: false,
    setShowQuickSwitcher: vi.fn(),
    onOpenDispatch: vi.fn(),
    onOpenAnalytics: vi.fn(),
    onOpenWorkflows: vi.fn(),
    onOpenVerdictInbox: vi.fn(),
    onOpenFleetBoard: vi.fn(),
    onOpenFleetManagement: vi.fn(),
    onOpenLiveWall: vi.fn(),
    onOpenAgentMonitor: vi.fn(),
    onOpenActivity: vi.fn(),
    onOpenTasks: vi.fn(),
    onOpenProjects: vi.fn(),
    onShowShortcuts: vi.fn(),
    onShowGuide: vi.fn(),
    onShowNotes: vi.fn(),
    onShowCommands: vi.fn(),
    onShowSharing: vi.fn(),
    notificationSettings: {} as ViewProps["notificationSettings"],
    permissionGranted: false,
    updateSettings: vi.fn(),
    requestPermission: vi.fn(async () => false),
    attachToSession: vi.fn(),
    openSessionInNewTab: vi.fn(),
    handleNewSessionInProject: vi.fn(),
    handleOpenTerminal: vi.fn(),
    handleSessionCreated: vi.fn(async () => {}),
    handleStartDevServer: vi.fn(),
    handleCreateDevServer: vi.fn(async () => {}),
    startDevServerProject: null,
    setStartDevServerProjectId: vi.fn(),
    renderPane: () => null,
    ...overrides,
  };
}

function renderDesktopView() {
  return render(createElement(DesktopView, viewProps()));
}

function mockDesktopWidth(width: number) {
  return vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(
      () =>
        ({
          bottom: 0,
          height: 0,
          left: 0,
          right: width,
          top: 0,
          width,
          x: 0,
          y: 0,
          toJSON: () => ({}),
        }) as DOMRect
    );
}

describe("DesktopView sessions sidebar resize", () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    window.localStorage.clear();
  });

  it("hydrates stored width, exposes the clamped max, and persists bare keyboard resizing", async () => {
    mockDesktopWidth(900);
    window.localStorage.setItem(STORAGE_KEY, "360");

    renderDesktopView();
    const separator = screen.getByRole("separator", {
      name: /resize sessions sidebar/i,
    });

    await waitFor(() =>
      expect(separator.getAttribute("aria-valuenow")).toBe("360")
    );
    expect(separator.getAttribute("aria-valuemax")).toBe("372");

    fireEvent.keyDown(separator, { key: "ArrowLeft" });

    await waitFor(() =>
      expect(separator.getAttribute("aria-valuenow")).toBe("344")
    );
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("344");

    fireEvent.keyDown(separator, { ctrlKey: true, key: "ArrowRight" });

    expect(separator.getAttribute("aria-valuenow")).toBe("344");
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("344");
  });

  it("lets keyboard users grow the hidden preferred width beyond a narrow clamp", async () => {
    mockDesktopWidth(800);
    window.localStorage.setItem(STORAGE_KEY, "360");

    renderDesktopView();
    const separator = screen.getByRole("separator", {
      name: /resize sessions sidebar/i,
    });

    await waitFor(() =>
      expect(separator.getAttribute("aria-valuenow")).toBe("272")
    );
    expect(separator.getAttribute("aria-valuemax")).toBe("272");

    fireEvent.keyDown(separator, { key: "ArrowRight" });
    fireEvent.keyDown(separator, { key: "ArrowRight" });

    expect(separator.getAttribute("aria-valuenow")).toBe("272");
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("392");
  });

  it("focuses the separator on pointer down and persists drag delta on cleanup", async () => {
    mockDesktopWidth(1000);
    window.localStorage.setItem(STORAGE_KEY, "300");

    renderDesktopView();
    const separator = screen.getByRole("separator", {
      name: /resize sessions sidebar/i,
    });

    await waitFor(() =>
      expect(separator.getAttribute("aria-valuenow")).toBe("300")
    );

    fireEvent.pointerDown(separator, {
      button: 0,
      clientX: 300,
      isPrimary: true,
      pointerId: 7,
    });
    expect(document.activeElement).toBe(separator);

    fireEvent.pointerMove(document, {
      buttons: 1,
      clientX: 350,
      pointerId: 7,
    });

    await waitFor(() =>
      expect(separator.getAttribute("aria-valuenow")).toBe("350")
    );

    fireEvent.pointerUp(document, { pointerId: 7 });
    expect(window.localStorage.getItem(STORAGE_KEY)).toBe("350");
    expect(document.body.style.cursor).toBe("");
    expect(document.body.style.userSelect).toBe("");
  });

  it("ends mouse chording drags when the primary button is released", async () => {
    mockDesktopWidth(1000);
    window.localStorage.setItem(STORAGE_KEY, "300");

    renderDesktopView();
    const separator = screen.getByRole("separator", {
      name: /resize sessions sidebar/i,
    });

    await waitFor(() =>
      expect(separator.getAttribute("aria-valuenow")).toBe("300")
    );

    fireEvent.pointerDown(separator, {
      button: 0,
      clientX: 300,
      isPrimary: true,
      pointerId: 7,
    });
    expect(document.body.style.cursor).toBe("col-resize");

    fireEvent.mouseUp(document, { button: 0 });

    await waitFor(() => expect(document.body.style.cursor).toBe(""));

    fireEvent.pointerMove(document, {
      buttons: 2,
      clientX: 380,
      pointerId: 7,
    });
    expect(separator.getAttribute("aria-valuenow")).toBe("300");
  });
});

// The 18 nav keys and the view prop each one opens (contract 3.4).
const NAV_SOURCE = {
  onShowAnalytics: "onOpenAnalytics",
  onShowDispatch: "onOpenDispatch",
  onShowWorkflows: "onOpenWorkflows",
  onShowVerdictInbox: "onOpenVerdictInbox",
  onShowFleetBoard: "onOpenFleetBoard",
  onShowFleetManagement: "onOpenFleetManagement",
  onShowLiveWall: "onOpenLiveWall",
  onShowAgentMonitor: "onOpenAgentMonitor",
  onShowActivity: "onOpenActivity",
  onShowTasks: "onOpenTasks",
  onShowProjects: "onOpenProjects",
  onShowNotes: "onShowNotes",
  onShowCommands: "onShowCommands",
  onShowSharing: "onShowSharing",
  onShowNotifications: "setShowNotificationSettings",
  onShowShortcuts: "onShowShortcuts",
  onShowGuide: "onShowGuide",
  onQuickSwitch: "setShowQuickSwitcher",
} as const satisfies Record<string, keyof ViewProps>;
const NAV_KEYS = Object.keys(NAV_SOURCE) as (keyof typeof NAV_SOURCE)[];
// The two members that take an argument: both open their panel with `true`.
const SETTERS = new Set<keyof ViewProps>([
  "setShowNotificationSettings",
  "setShowQuickSwitcher",
]);

const handler = (name: string, key: string) =>
  captured[name]?.[key] as () => void;

describe("DesktopView shell", () => {
  const appended: HTMLElement[] = [];
  const appendButton = (toggle: boolean) => {
    const button = document.createElement("button");
    if (toggle) button.setAttribute("data-sidebar-toggle", "");
    document.body.appendChild(button);
    appended.push(button);
    return button;
  };

  const clearCaptured = () => {
    for (const key of Object.keys(captured)) delete captured[key];
  };

  // jsdom never matches :focus-visible after .focus(), so stand in for the
  // browser: true is keyboard focus, false is the focus a mouse click gives.
  const stubFocusVisible = (visible: boolean) => {
    const matches = Element.prototype.matches;
    vi.spyOn(Element.prototype, "matches").mockImplementation(function (
      this: Element,
      selectors: string
    ) {
      return selectors === ":focus-visible"
        ? visible
        : matches.call(this, selectors);
    });
  };

  // Also before each: the resize tests above leave their captures behind.
  beforeEach(clearCaptured);

  afterEach(() => {
    cleanup();
    clearCaptured();
    vi.restoreAllMocks();
    for (const button of appended.splice(0)) button.remove();
  });

  it("renders no global header", () => {
    const { container } = render(createElement(DesktopView, viewProps()));
    expect(container.querySelector("header")).toBeNull();
    expect(screen.queryByRole("button", { name: /new session/i })).toBeNull();
  });

  it("gives the footer exactly the 18 nav keys, each wired to its action", () => {
    const props = viewProps();
    render(createElement(DesktopView, props));
    expect(Object.keys(captured.SidebarFooter ?? {}).sort()).toEqual(
      [...NAV_KEYS].sort()
    );
    for (const key of NAV_KEYS) {
      const member = NAV_SOURCE[key];
      vi.clearAllMocks();
      handler("SidebarFooter", key)();
      expect(props[member], key).toHaveBeenCalledTimes(1);
      if (SETTERS.has(member)) {
        expect(props[member], key).toHaveBeenCalledWith(true);
      }
      expect(props.setSidebarOpen, key).not.toHaveBeenCalled();
    }
  });

  it("the palette gets the same nav object", () => {
    const props = viewProps();
    render(createElement(DesktopView, props));
    for (const key of NAV_KEYS) {
      expect(captured.QuickSwitcher?.[key], key).toBe(
        captured.SidebarFooter?.[key]
      );
    }
    expect(captured.QuickSwitcher?.onOpenInsight).toBe(props.onOpenAnalytics);
    expect(captured.QuickSwitcher?.sessionStatuses).toBe(props.sessionStatuses);
  });

  it("gives the rail the same keys when collapsed", () => {
    const props = viewProps({ sidebarOpen: false });
    render(createElement(DesktopView, props));
    expect(captured.SidebarFooter).toBeUndefined();
    for (const key of NAV_KEYS) {
      expect(typeof captured.SidebarRail?.[key], key).toBe("function");
    }
    handler("SidebarRail", "onExpand")();
    expect(props.setSidebarOpen).toHaveBeenCalledWith(true);
    expect(screen.queryByRole("separator")).toBeNull();
  });

  it("the sidebar top gets its actions", () => {
    const props = viewProps();
    render(createElement(DesktopView, props));
    const list = captured.SessionList ?? {};
    expect(list.collapseLabel).toBeUndefined();
    handler("SessionList", "onCollapse")();
    expect(props.setSidebarOpen).toHaveBeenCalledWith(false);
    handler("SessionList", "onNewSession")();
    expect(props.setShowNewSessionDialog).toHaveBeenCalledWith(true);
    handler("SessionList", "onQuickSwitch")();
    expect(props.setShowQuickSwitcher).toHaveBeenCalledWith(true);
    handler("SessionList", "onOpenWorkflows")();
    expect(props.onOpenWorkflows).toHaveBeenCalledTimes(1);
    // The V3 primary destinations ride the same nav object.
    handler("SessionList", "onOpenTasks")();
    expect(props.onOpenTasks).toHaveBeenCalledTimes(1);
    handler("SessionList", "onOpenRuns")();
    expect(props.onOpenFleetBoard).toHaveBeenCalledTimes(1);
    handler("SessionList", "onOpenProjects")();
    expect(props.onOpenProjects).toHaveBeenCalledTimes(1);
    expect(typeof list.onOpenInTab).toBe("function");
  });

  it("passes NewSessionDialog no inline project-creation callback", () => {
    render(createElement(DesktopView, viewProps()));
    expect(captured.NewSessionDialog).toBeDefined();
    expect(captured.NewSessionDialog).not.toHaveProperty("onCreateProject");
  });

  it("passes NewSessionDialog the dialog props", () => {
    const props = viewProps({
      showNewSessionDialog: true,
      newSessionProjectId: "p1",
    });
    render(createElement(DesktopView, props));
    expect(captured.NewSessionDialog?.open).toBe(true);
    expect(captured.NewSessionDialog?.selectedProjectId).toBe("p1");
  });

  it("mounts notifications without a trigger, with the needs-you list", () => {
    const sessions = [
      { id: "s1", name: "one" },
      { id: "s2", name: "two" },
    ] as ViewProps["sessions"];
    const sessionStatuses: ViewProps["sessionStatuses"] = {
      s1: { sessionName: "one", status: "waiting" },
      s2: { sessionName: "two", status: "idle" },
    };
    const props = viewProps({ sessions, sessionStatuses });
    const { rerender } = render(createElement(DesktopView, props));
    const panel = captured.NotificationSettings ?? {};
    expect(panel.hideTrigger).toBe(true);
    expect(panel.open).toBe(false);
    expect(panel.onOpenChange).toBe(props.setShowNotificationSettings);
    expect(panel.waitingSessions).toEqual([{ id: "s1", name: "one" }]);
    (panel.onSelectSession as (id: string) => void)("s1");
    expect(props.attachToSession).toHaveBeenCalledWith(sessions[0]);

    rerender(
      createElement(DesktopView, { ...props, showNotificationSettings: true })
    );
    expect(captured.NotificationSettings?.open).toBe(true);
  });

  it("the sidebar toggles keep keyboard focus", async () => {
    // The children are mocked, so plain buttons stand in for the collapse
    // button (SidebarTop) and the rail's Expand button.
    stubFocusVisible(true);
    const props = viewProps();
    render(createElement(DesktopView, props));
    const first = appendButton(true);
    first.focus();
    handler("SessionList", "onCollapse")();
    expect(props.setSidebarOpen).toHaveBeenCalledWith(false);
    first.remove();
    const second = appendButton(true);
    await waitFor(() => expect(document.activeElement).toBe(second));
    cleanup();
    second.remove();

    const collapsed = viewProps({ sidebarOpen: false });
    render(createElement(DesktopView, collapsed));
    const rail = appendButton(true);
    rail.focus();
    handler("SidebarRail", "onExpand")();
    expect(collapsed.setSidebarOpen).toHaveBeenCalledWith(true);
    rail.remove();
    const collapse = appendButton(true);
    await waitFor(() => expect(document.activeElement).toBe(collapse));
  });

  it("a mouse click on a toggle leaves focus alone", async () => {
    // A click focuses the button but not :focus-visible. Moving focus then
    // would pop the other toggle's tooltip open.
    stubFocusVisible(false);
    const props = viewProps();
    render(createElement(DesktopView, props));
    const clicked = appendButton(true);
    clicked.focus();
    handler("SessionList", "onCollapse")();
    expect(props.setSidebarOpen).toHaveBeenCalledWith(false);
    clicked.remove();
    const other = appendButton(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.activeElement).not.toBe(other);
  });

  it("leaves focus alone when the toggle was not focused", async () => {
    stubFocusVisible(true);
    render(createElement(DesktopView, viewProps()));
    const plain = appendButton(false);
    plain.focus();
    handler("SessionList", "onCollapse")();
    appendButton(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(document.activeElement).toBe(plain);
  });

  it("the sidebar and the pane area are landmarks", () => {
    for (const sidebarOpen of [true, false]) {
      render(createElement(DesktopView, viewProps({ sidebarOpen })));
      expect(
        screen.getByRole("complementary", { name: "Sessions" })
      ).toBeTruthy();
      expect(screen.getByRole("main")).toBeTruthy();
      cleanup();
    }
  });

  it("the sidebar surface is calm", () => {
    const { container } = render(createElement(DesktopView, viewProps()));
    const sidebar = container.firstElementChild!.firstElementChild!;
    const open = sidebar.className.split(/\s+/);
    expect(open).toContain("bg-background");
    expect(sidebar.className).not.toContain("shadow-");
    expect(sidebar.className).not.toContain("bg-sidebar-background");
    expect(open).not.toContain("border-r");
    cleanup();

    const collapsed = render(
      createElement(DesktopView, viewProps({ sidebarOpen: false }))
    );
    const rail = collapsed.container.firstElementChild!.firstElementChild!;
    expect(rail.className.split(/\s+/)).toContain("border-r");
    expect(rail.className).not.toContain("shadow-");
  });
});
