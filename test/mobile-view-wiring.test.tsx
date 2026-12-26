// @vitest-environment jsdom
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";
import { MobileView } from "@/components/views/MobileView";

type Props = ComponentProps<typeof MobileView>;
type PropKey = keyof Props;

// Capture the props MobileView hands to its children; render nothing.
const { captured, capture, resetCaptured } = vi.hoisted(() => {
  const captured: Record<string, Record<string, unknown>> = {};
  return {
    captured,
    capture: (name: string) => (props: Record<string, unknown>) => {
      captured[name] = props;
      return null;
    },
    resetCaptured: () => {
      for (const key of Object.keys(captured)) delete captured[key];
    },
  };
});

vi.mock("@/components/SessionList", () => ({
  SessionList: capture("SessionList"),
}));
vi.mock("@/components/NewSessionDialog", () => ({
  NewSessionDialog: capture("NewSessionDialog"),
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

beforeEach(resetCaptured);
afterEach(cleanup);

function viewProps(overrides: Partial<Props> = {}): Props {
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
    showQuickSwitcher: false,
    setShowQuickSwitcher: vi.fn(),
    onOpenTasks: vi.fn(),
    onOpenProjects: vi.fn(),
    onOpenSessions: vi.fn(),
    onOpenSearch: vi.fn(),
    onOpenFiles: vi.fn(),
    onOpenGit: vi.fn(),
    onShowShortcuts: vi.fn(),
    onShowGuide: vi.fn(),
    attachToSession: vi.fn(),
    openSessionInNewTab: vi.fn(),
    handleNewSessionInProject: vi.fn(),
    handleOpenTerminal: vi.fn(),
    handleSessionCreated: vi.fn(async () => {}),
    renderPane: () => null,
    ...overrides,
  };
}

// The 5 retained footer/palette nav keys and the view prop each one calls.
const NAV_SOURCE = {
  onShowTasks: "onOpenTasks",
  onShowProjects: "onOpenProjects",
  onShowShortcuts: "onShowShortcuts",
  onShowGuide: "onShowGuide",
  onQuickSwitch: "setShowQuickSwitcher",
} as const satisfies Record<string, PropKey>;
const NAV_ENTRIES = Object.entries(NAV_SOURCE) as [
  keyof typeof NAV_SOURCE,
  PropKey,
][];

describe("MobileView wiring", () => {
  it("gives the touch QuickSwitcher live session statuses, like desktop", () => {
    const sessionStatuses = {
      s1: { status: "waiting" },
    } as unknown as Props["sessionStatuses"];
    render(<MobileView {...viewProps({ sessionStatuses })} />);
    expect(captured.QuickSwitcher?.sessionStatuses).toBe(sessionStatuses);
  });

  it("passes NewSessionDialog no inline project-creation callback", () => {
    render(<MobileView {...viewProps()} />);
    expect(captured.NewSessionDialog).toBeDefined();
    expect(captured.NewSessionDialog).not.toHaveProperty("onCreateProject");
  });

  it("mounts no push-notification or dev-server dialogs/props", () => {
    render(<MobileView {...viewProps()} />);
    expect(captured).not.toHaveProperty("NotificationSettings");
    expect(captured).not.toHaveProperty("StartServerDialog");
    const list = captured.SessionList ?? {};
    expect(list).not.toHaveProperty("onStartDevServer");
    expect(list).not.toHaveProperty("onCreateDevServer");
  });

  it("closes the drawer after opening Keyboard shortcuts, like every other footer entry", () => {
    const props = viewProps();
    render(<MobileView {...props} />);
    (captured.SidebarFooter?.onShowShortcuts as () => void)();
    expect(props.onShowShortcuts).toHaveBeenCalledTimes(1);
    expect(props.setSidebarOpen).toHaveBeenCalledWith(false);
  });

  it("every footer handler runs its action, closes the drawer, and shares the palette handlers", () => {
    const props = viewProps();
    render(<MobileView {...props} />);
    expect(Object.keys(captured.SidebarFooter ?? {}).sort()).toEqual(
      Object.keys(NAV_SOURCE).sort()
    );
    for (const [key, member] of NAV_ENTRIES) {
      vi.clearAllMocks();
      (captured.SidebarFooter?.[key] as () => void)();
      expect(props[member], key).toHaveBeenCalledTimes(1);
      if (member === "setShowQuickSwitcher") {
        expect(props[member], key).toHaveBeenCalledWith(true);
      }
      expect(props.setSidebarOpen, key).toHaveBeenCalledTimes(1);
      expect(props.setSidebarOpen, key).toHaveBeenCalledWith(false);
      expect(captured.QuickSwitcher?.[key], key).toBe(
        captured.SidebarFooter?.[key]
      );
    }
  });

  it("drawer session-list actions close the drawer and carry no excluded destinations", () => {
    const props = viewProps();
    render(<MobileView {...props} />);
    const list = captured.SessionList as Record<string, unknown>;
    const call = (name: string) => (list[name] as () => void)();
    expect(list.collapseLabel).toBe("Close sidebar");
    expect(list).not.toHaveProperty("onOpenWorkflows");
    expect(list).not.toHaveProperty("onOpenRuns");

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

    // Primary handlers wire to the shared registry callbacks in MobileView.
    const expectedCalls: [string, PropKey][] = [
      ["onQuickSwitch", "setShowQuickSwitcher"],
      ["onOpenTasks", "onOpenTasks"],
      ["onOpenProjects", "onOpenProjects"],
      ["onOpenSessions", "onOpenSessions"],
      ["onOpenFiles", "onOpenFiles"],
      ["onOpenGit", "onOpenGit"],
    ];
    for (const [prop, member] of expectedCalls) {
      vi.clearAllMocks();
      call(prop);
      expect(props[member], prop).toHaveBeenCalledTimes(1);
      expect(props.setSidebarOpen, prop).toHaveBeenCalledTimes(1);
      expect(props.setSidebarOpen, prop).toHaveBeenCalledWith(false);
    }

    // The drawer's Search row opens the QuickSwitcher palette.
    vi.clearAllMocks();
    call("onOpenSearch");
    expect(props.setShowQuickSwitcher).toHaveBeenCalledWith(true);
    expect(props.setSidebarOpen).toHaveBeenCalledWith(false);
  });
});
