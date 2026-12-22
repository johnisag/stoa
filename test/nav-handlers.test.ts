import { describe, expect, it, vi, type Mock } from "vitest";
import {
  buildNavHandlers,
  type NavHandlers,
  type NavSource,
} from "@/components/views/nav-handlers";

// The 19 nav keys and the view prop each one opens (contract 3.4), typed out
// by hand so a renamed key or a re-pointed handler fails here.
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
  onShowChat: "onOpenAsk",
  onShowTasks: "onOpenTasks",
  onShowProjects: "onOpenProjects",
  onShowNotes: "onShowNotes",
  onShowCommands: "onShowCommands",
  onShowSharing: "onShowSharing",
  onShowNotifications: "setShowNotificationSettings",
  onShowShortcuts: "onShowShortcuts",
  onShowGuide: "onShowGuide",
  onQuickSwitch: "setShowQuickSwitcher",
} as const satisfies Record<string, keyof NavSource>;

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;

const ENTRIES = Object.entries(NAV_SOURCE) as [
  keyof NavHandlers,
  keyof NavSource,
][];

function source(): { [K in keyof NavSource]: Mock } {
  return {
    onOpenAnalytics: vi.fn(),
    onOpenDispatch: vi.fn(),
    onOpenWorkflows: vi.fn(),
    onOpenVerdictInbox: vi.fn(),
    onOpenFleetBoard: vi.fn(),
    onOpenFleetManagement: vi.fn(),
    onOpenLiveWall: vi.fn(),
    onOpenAgentMonitor: vi.fn(),
    onOpenActivity: vi.fn(),
    onOpenAsk: vi.fn(),
    onOpenTasks: vi.fn(),
    onOpenProjects: vi.fn(),
    onShowNotes: vi.fn(),
    onShowCommands: vi.fn(),
    onShowSharing: vi.fn(),
    onShowShortcuts: vi.fn(),
    onShowGuide: vi.fn(),
    setShowNotificationSettings: vi.fn(),
    setShowQuickSwitcher: vi.fn(),
  };
}

describe("buildNavHandlers", () => {
  it("builds exactly the 19 nav keys", () => {
    const exact: Same<keyof NavHandlers, keyof typeof NAV_SOURCE> = true;
    expect(exact).toBe(true);
    const keys = Object.keys(buildNavHandlers(source())).sort();
    expect(keys).toEqual(Object.keys(NAV_SOURCE).sort());
    expect(keys).toHaveLength(19);
  });

  it("each handler runs only its own source member", () => {
    for (const [key, member] of ENTRIES) {
      const src = source();
      buildNavHandlers(src)[key]();
      for (const name of Object.keys(src) as (keyof NavSource)[]) {
        expect(src[name], `${key} -> ${name}`).toHaveBeenCalledTimes(
          name === member ? 1 : 0
        );
      }
    }
  });

  it("Notifications and Search open their panels", () => {
    const src = source();
    const nav = buildNavHandlers(src);
    nav.onShowNotifications();
    nav.onQuickSwitch();
    expect(src.setShowNotificationSettings).toHaveBeenCalledWith(true);
    expect(src.setShowQuickSwitcher).toHaveBeenCalledWith(true);
  });

  it("after runs once, after the action", () => {
    for (const [key, member] of ENTRIES) {
      const src = source();
      const after = vi.fn();
      buildNavHandlers(src, after)[key]();
      expect(after, key).toHaveBeenCalledTimes(1);
      expect(src[member].mock.invocationCallOrder[0], key).toBeLessThan(
        after.mock.invocationCallOrder[0]
      );
    }
  });

  it("without after nothing else runs", () => {
    const src = source();
    const nav = buildNavHandlers(src);
    for (const key of Object.keys(nav) as (keyof NavHandlers)[]) {
      expect(() => nav[key]()).not.toThrow();
    }
    for (const name of Object.keys(src) as (keyof NavSource)[]) {
      expect(src[name], name).toHaveBeenCalledTimes(1);
    }
  });
});
