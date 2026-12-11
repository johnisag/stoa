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

vi.mock("@/components/SessionList", () => ({ SessionList: () => null }));
vi.mock("@/components/NewSessionDialog", () => ({
  NewSessionDialog: () => null,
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
    copiedSessionId: false,
    setCopiedSessionId: vi.fn(),
    showNewSessionDialog: false,
    setShowNewSessionDialog: vi.fn(),
    newSessionProjectId: null,
    newSessionPromptSeed: null,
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
    onOpenAsk: vi.fn(),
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
    handleCreateProject: vi.fn(async () => null),
    handleStartDevServer: vi.fn(),
    handleCreateDevServer: vi.fn(async () => {}),
    startDevServerProject: null,
    setStartDevServerProjectId: vi.fn(),
    renderPane: () => null,
    ...overrides,
  };
}

describe("MobileView wiring", () => {
  it("gives the touch QuickSwitcher live session statuses, like desktop", () => {
    const sessionStatuses = {
      s1: { status: "waiting" },
    } as unknown as ViewProps["sessionStatuses"];
    render(<MobileView {...viewProps({ sessionStatuses })} />);
    expect(captured.QuickSwitcher?.sessionStatuses).toBe(sessionStatuses);
  });

  it("closes the drawer after opening Keyboard shortcuts, like every other footer entry", () => {
    const props = viewProps();
    render(<MobileView {...props} />);
    (captured.SidebarFooter?.onShowShortcuts as () => void)();
    expect(props.onShowShortcuts).toHaveBeenCalledTimes(1);
    expect(props.setSidebarOpen).toHaveBeenCalledWith(false);
  });
});
