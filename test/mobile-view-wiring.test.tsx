// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { MobileView } from "@/components/views/MobileView";
import type { ViewProps } from "@/components/views/types";

// Capture the props MobileView hands to its children; render nothing.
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
vi.mock("@/components/DevServers/StartServerDialog", () => ({
  StartServerDialog: () => null,
}));
vi.mock("@/components/NotificationSettings", () => ({
  NotificationSettings: () => null,
}));
vi.mock("@/components/PaneLayout", () => ({ PaneLayout: () => null }));
vi.mock("@/components/FleetBar/FleetBar", () => ({ FleetBar: () => null }));
vi.mock("@/components/OnboardingChecklist", () => ({
  OnboardingChecklist: () => null,
}));
vi.mock("@/components/mobile/SwipeSidebar", async () => {
  const React = await import("react");
  return {
    SwipeSidebar: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
  };
});
vi.mock("@/components/SidebarFooter", () => ({
  SidebarFooter: capture("SidebarFooter"),
}));
vi.mock("@/components/QuickSwitcher", () => ({
  QuickSwitcher: capture("QuickSwitcher"),
}));
vi.mock("@/stores/fileOpen", () => ({
  fileOpenActions: { requestOpen: vi.fn() },
}));

afterEach(cleanup);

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
const NAV_ENTRIES = Object.entries(NAV_SOURCE) as [
  keyof typeof NAV_SOURCE,
  keyof ViewProps,
][];
// The two members that take an argument: both open their panel with `true`.
const SETTERS = new Set<keyof ViewProps>([
  "setShowNotificationSettings",
  "setShowQuickSwitcher",
]);

describe("MobileView wiring", () => {
  it("gives the touch QuickSwitcher live session statuses, like desktop", () => {
    const sessionStatuses = {
      s1: { status: "waiting" },
    } as unknown as ViewProps["sessionStatuses"];
    render(<MobileView {...viewProps({ sessionStatuses })} />);
    expect(captured.QuickSwitcher?.sessionStatuses).toBe(sessionStatuses);
  });

  it("passes NewSessionDialog no inline project-creation callback", () => {
    render(<MobileView {...viewProps()} />);
    expect(captured.NewSessionDialog).toBeDefined();
    expect(captured.NewSessionDialog).not.toHaveProperty("onCreateProject");
  });

  it("closes the drawer after opening Keyboard shortcuts, like every other footer entry", () => {
    const props = viewProps();
    render(<MobileView {...props} />);
    (captured.SidebarFooter?.onShowShortcuts as () => void)();
    expect(props.onShowShortcuts).toHaveBeenCalledTimes(1);
    expect(props.setSidebarOpen).toHaveBeenCalledWith(false);
  });

  it("every footer handler runs its action and closes the drawer", () => {
    const props = viewProps();
    render(<MobileView {...props} />);
    expect(Object.keys(captured.SidebarFooter ?? {}).sort()).toEqual(
      Object.keys(NAV_SOURCE).sort()
    );
    for (const [key, member] of NAV_ENTRIES) {
      vi.clearAllMocks();
      (captured.SidebarFooter?.[key] as () => void)();
      expect(props[member], key).toHaveBeenCalledTimes(1);
      if (SETTERS.has(member)) {
        expect(props[member], key).toHaveBeenCalledWith(true);
      }
      expect(props.setSidebarOpen, key).toHaveBeenCalledTimes(1);
      expect(props.setSidebarOpen, key).toHaveBeenCalledWith(false);
      expect(captured.QuickSwitcher?.[key], key).toBe(
        captured.SidebarFooter?.[key]
      );
    }
  });

  it("the sidebar top closes the drawer", () => {
    const props = viewProps();
    render(<MobileView {...props} />);
    const list = captured.SessionList as Record<string, unknown>;
    const call = (name: string) => (list[name] as () => void)();
    expect(list.collapseLabel).toBe("Close sidebar");

    vi.clearAllMocks();
    call("onCollapse");
    expect(props.setSidebarOpen).toHaveBeenCalledTimes(1);
    expect(props.setSidebarOpen).toHaveBeenCalledWith(false);

    vi.clearAllMocks();
    call("onNewSession");
    expect(props.setShowNewSessionDialog).toHaveBeenCalledWith(true);
    expect(props.setSidebarOpen).toHaveBeenCalledWith(false);
    expect(
      vi.mocked(props.setShowNewSessionDialog).mock.invocationCallOrder[0]
    ).toBeLessThan(vi.mocked(props.setSidebarOpen).mock.invocationCallOrder[0]);

    const actions: [string, keyof ViewProps][] = [
      ["onQuickSwitch", "setShowQuickSwitcher"],
      ["onOpenTasks", "onOpenTasks"],
      ["onOpenWorkflows", "onOpenWorkflows"],
      ["onOpenRuns", "onOpenFleetBoard"],
      ["onOpenProjects", "onOpenProjects"],
    ];
    for (const [prop, member] of actions) {
      vi.clearAllMocks();
      call(prop);
      expect(props[member], prop).toHaveBeenCalledTimes(1);
      if (SETTERS.has(member)) {
        expect(props[member], prop).toHaveBeenCalledWith(true);
      }
      expect(props.setSidebarOpen, prop).toHaveBeenCalledTimes(1);
      expect(props.setSidebarOpen, prop).toHaveBeenCalledWith(false);
    }
  });
});
