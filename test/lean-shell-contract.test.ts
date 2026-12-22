import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { FLEET_NAV } from "@/components/nav/fleet-nav";
import {
  NAV_HANDLER_KEYS,
  NOT_IN_MENU,
  SETTINGS_MENU_ITEMS,
  type NavHandlerKey,
} from "@/components/nav/settings-menu";
import { NAV_COMMANDS } from "@/lib/quick-switcher-commands";
import {
  buildNavHandlers,
  type NavHandlers,
} from "@/components/views/nav-handlers";

type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const sameKeys: Same<keyof NavHandlers, NavHandlerKey> = true;

const read = (...p: string[]) =>
  readFileSync(join(process.cwd(), ...p), "utf8");

describe("lean shell contract", () => {
  it("the views build exactly the nav keys the menu accepts", () => {
    expect(sameKeys).toBe(true);
    const noop = () => {};
    const built = buildNavHandlers({
      onOpenAnalytics: noop,
      onOpenDispatch: noop,
      onOpenWorkflows: noop,
      onOpenVerdictInbox: noop,
      onOpenFleetBoard: noop,
      onOpenFleetManagement: noop,
      onOpenLiveWall: noop,
      onOpenAgentMonitor: noop,
      onOpenActivity: noop,
      onOpenAsk: noop,
      onOpenTasks: noop,
      onOpenProjects: noop,
      onShowNotes: noop,
      onShowCommands: noop,
      onShowSharing: noop,
      onShowShortcuts: noop,
      onShowGuide: noop,
      setShowNotificationSettings: noop,
      setShowQuickSwitcher: noop,
    });
    expect(Object.keys(built).sort()).toEqual([...NAV_HANDLER_KEYS].sort());
  });

  it("every fleet-nav destination is in the menu or is the search row", () => {
    const inMenu = new Set(SETTINGS_MENU_ITEMS.map((i) => i.id));
    for (const e of FLEET_NAV)
      expect(inMenu.has(e.id) || NOT_IN_MENU.includes(e.id)).toBe(true);
  });

  it("every menu destination is also a Ctrl/Cmd+K command", () => {
    // <string>: the targets are a literal union
    const targets = new Set<string>(NAV_COMMANDS.map((c) => c.target));
    for (const item of SETTINGS_MENU_ITEMS)
      expect(targets.has(item.id)).toBe(true);
  });

  it("the desktop view has no global header and no shell shadow", () => {
    const src = read("components", "views", "DesktopView.tsx");
    expect(src).not.toContain("<header");
    expect(src).not.toContain("shadow-xl");
    expect(read("components", "Pane", "index.tsx")).not.toContain("shadow-lg");
  });
});
