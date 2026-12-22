import { describe, expect, it } from "vitest";
import { Bot, GitBranch, Keyboard, Palette } from "lucide-react";
import { FLEET_NAV } from "@/components/nav/fleet-nav";
import {
  NAV_HANDLER_KEYS,
  NOT_IN_MENU,
  SETTINGS_MENU,
  SETTINGS_MENU_ITEMS,
  spendLine,
  visibleSettingsMenu,
  type NavHandlerProps,
} from "@/components/nav/settings-menu";

// The Settings & tools menu is the one home of every destination (contract
// D13, D14). These lock its shape so the menu, FLEET_NAV, the palette and the
// views cannot drift apart silently.

const ALL_HANDLER_KEYS = [
  "onShowAnalytics",
  "onShowDispatch",
  "onShowWorkflows",
  "onShowVerdictInbox",
  "onShowFleetBoard",
  "onShowFleetManagement",
  "onShowLiveWall",
  "onShowAgentMonitor",
  "onShowActivity",
  "onShowChat",
  "onShowTasks",
  "onShowProjects",
  "onShowNotes",
  "onShowCommands",
  "onShowSharing",
  "onShowNotifications",
  "onShowShortcuts",
  "onShowGuide",
  "onQuickSwitch",
];

// The primary destinations (V3 §3.1): sidebar rows, never menu items — their
// handlers are wired by the views for the sidebar/rail/palette, not the menu.
const PRIMARY_DESTINATIONS = [
  "workflows",
  "fleet-board",
  "ask-stoa",
  "tasks",
  "projects",
];

const allHandlers = (): NavHandlerProps =>
  Object.fromEntries(NAV_HANDLER_KEYS.map((key) => [key, () => {}]));

const ids = (groups: readonly { items: readonly { id: string }[] }[]) =>
  groups.flatMap((g) => g.items.map((i) => i.id));

describe("SETTINGS_MENU", () => {
  it("three groups in the frozen order", () => {
    expect(SETTINGS_MENU.map((g) => g.label)).toEqual([
      "Fleet",
      "Workspace",
      "App",
    ]);
    expect(SETTINGS_MENU[0].items.map((i) => i.id)).toEqual([
      "insight",
      "dispatch",
      "verdict-inbox",
      "fleet-management",
      "live-wall",
      "agent-monitor",
      "activity",
    ]);
    expect(SETTINGS_MENU[1].items.map((i) => i.id)).toEqual([
      "notes",
      "commands",
    ]);
    expect(SETTINGS_MENU[2].items.map((i) => i.id)).toEqual([
      "sharing",
      "notifications",
      "theme",
      "shortcuts",
      "guide",
      "worktrees",
      "agents",
    ]);
  });

  it("no primary destination appears in the menu (V3 §3.1)", () => {
    const all = ids(SETTINGS_MENU);
    for (const id of PRIMARY_DESTINATIONS) {
      expect(all, id).not.toContain(id);
    }
  });

  it("16 unique ids, each item has exactly one of handler or dialog", () => {
    const all = ids(SETTINGS_MENU);
    expect(all).toHaveLength(16);
    expect(new Set(all).size).toBe(16);
    for (const item of SETTINGS_MENU_ITEMS) {
      expect(
        (item.handler ? 1 : 0) + (item.dialog ? 1 : 0),
        `${item.id} must have exactly one of handler / dialog`
      ).toBe(1);
    }
    expect(
      SETTINGS_MENU_ITEMS.filter((i) => i.dialog).map((i) => [i.id, i.dialog])
    ).toEqual([
      ["theme", "theme"],
      ["worktrees", "worktrees"],
      ["agents", "agents"],
    ]);
  });

  it("NAV_HANDLER_KEYS is the frozen list and every handler is one of them", () => {
    expect([...NAV_HANDLER_KEYS]).toEqual(ALL_HANDLER_KEYS);
    for (const item of SETTINGS_MENU_ITEMS) {
      if (item.handler) expect(ALL_HANDLER_KEYS).toContain(item.handler);
    }
    // Every key but the Search row's and the primary destinations' opens a menu
    // item, each a different one.
    const used = SETTINGS_MENU_ITEMS.flatMap((i) =>
      i.handler ? [i.handler] : []
    );
    expect(new Set(used).size).toBe(used.length);
    expect([...used].sort()).toEqual(
      ALL_HANDLER_KEYS.filter(
        (k) =>
          k !== "onQuickSwitch" &&
          k !== "onShowWorkflows" &&
          k !== "onShowFleetBoard" &&
          k !== "onShowChat" &&
          k !== "onShowTasks" &&
          k !== "onShowProjects"
      ).sort()
    );
  });

  it("icons and labels match FLEET_NAV, except Guide", () => {
    let compared = 0;
    for (const item of SETTINGS_MENU_ITEMS) {
      const entry = FLEET_NAV.find((e) => e.id === item.id);
      if (!entry) continue;
      compared++;
      expect(item.icon, item.id).toBe(entry.icon);
      if (item.id === "guide") {
        // fleet-nav keeps "What Stoa can do" (pinned by test/fleet-nav.test.ts).
        expect(item.label).toBe("Guide");
        expect(entry.label).toBe("What Stoa can do");
      } else {
        expect(item.label, item.id).toBe(entry.label);
      }
    }
    expect(compared).toBe(12);
  });

  it("the four destinations FLEET_NAV lacks use the frozen icons and labels", () => {
    const byId = new Map(SETTINGS_MENU_ITEMS.map((i) => [i.id, i]));
    expect(byId.get("theme")).toMatchObject({ label: "Theme", icon: Palette });
    expect(byId.get("shortcuts")).toMatchObject({
      label: "Keyboard shortcuts",
      icon: Keyboard,
    });
    expect(byId.get("worktrees")).toMatchObject({
      label: "Worktrees",
      icon: GitBranch,
    });
    expect(byId.get("agents")).toMatchObject({ label: "Agents", icon: Bot });
  });

  it("NOT_IN_MENU is the search row plus the primary destinations", () => {
    expect(NOT_IN_MENU).toEqual([
      "quick-switch",
      "workflows",
      "fleet-board",
      "ask-stoa",
      "tasks",
      "projects",
    ]);
    const menuIds = new Set(SETTINGS_MENU_ITEMS.map((i) => i.id));
    for (const { id } of FLEET_NAV) {
      expect(
        menuIds.has(id) || NOT_IN_MENU.includes(id),
        `FLEET_NAV "${id}" is neither a menu item nor a sidebar row`
      ).toBe(true);
    }
  });

  it("SETTINGS_MENU_ITEMS is the flattened menu", () => {
    expect(SETTINGS_MENU_ITEMS).toEqual(
      SETTINGS_MENU.flatMap((g) => [...g.items])
    );
  });

  it("only the inbox shows the review count", () => {
    expect(
      SETTINGS_MENU_ITEMS.filter((i) => i.showsReviewCount).map((i) => i.id)
    ).toEqual(["verdict-inbox"]);
  });

  it("chords are the frozen ones", () => {
    const chords = Object.fromEntries(
      SETTINGS_MENU_ITEMS.filter((i) => i.chord).map((i) => [i.id, i.chord])
    );
    expect(chords).toEqual({
      insight: "mod+shift+u",
      dispatch: "mod+shift+x",
      "verdict-inbox": "mod+shift+y",
      "live-wall": "mod+shift+m",
      shortcuts: "shift+?",
    });
  });
});

describe("visibleSettingsMenu", () => {
  it("keeps only what can run", () => {
    const withoutAgents = visibleSettingsMenu(
      allHandlers(),
      (id) => id !== "agents"
    );
    expect(withoutAgents.map((g) => g.label)).toEqual([
      "Fleet",
      "Workspace",
      "App",
    ]);
    expect(ids(withoutAgents)).toHaveLength(15);
    expect(ids(withoutAgents)).not.toContain("agents");

    const notesOnly = visibleSettingsMenu(
      { onShowNotes: () => {} },
      () => false
    );
    expect(notesOnly).toEqual([
      {
        label: "Workspace",
        items: [SETTINGS_MENU_ITEMS.find((i) => i.id === "notes")],
      },
    ]);

    expect(visibleSettingsMenu({}, () => false)).toEqual([]);
  });

  it("a handler that is not a function does not count as wired", () => {
    expect(
      visibleSettingsMenu({ onShowNotes: undefined }, () => false)
    ).toEqual([]);
    const truthy = { onShowNotes: "yes" } as unknown as NavHandlerProps;
    expect(visibleSettingsMenu(truthy, () => false)).toEqual([]);
  });

  it("Agents appears once its dialog is registered", () => {
    const all = ids(visibleSettingsMenu(allHandlers(), () => true));
    expect(all).toHaveLength(16);
    expect(all[all.length - 1]).toBe("agents");
  });
});

describe("spendLine", () => {
  it("is null without data or with nothing to report", () => {
    expect(spendLine(undefined)).toBeNull();
    expect(spendLine({ totalUsd: 0, sessions: {} })).toBeNull();
  });

  it("formats the total", () => {
    expect(spendLine({ totalUsd: 12.3, sessions: {} })).toEqual({
      text: "$12.30",
      tone: "ok",
      untracked: 0,
    });
    expect(spendLine({ totalUsd: 0.004, sessions: {} })?.text).toBe("<$0.01");
  });

  it("counts untracked sessions and warns about them", () => {
    expect(
      spendLine({
        totalUsd: 0,
        sessions: {
          a: { trackable: true, supported: false },
          // Not trackable (no cost reader) and supported sessions are not "untracked".
          b: { trackable: false, supported: false },
          c: { trackable: true, supported: true },
        },
      })
    ).toEqual({ text: "$0.00 · 1 untracked", tone: "warn", untracked: 1 });
  });

  it("plain spend is ok, not a warning", () => {
    expect(spendLine({ totalUsd: 5, sessions: {} })?.tone).toBe("ok");
  });

  it("a legacy budget level changes nothing", () => {
    // Session budget caps were removed (V3): a cost payload that still carries
    // the old levels must not colour the line.
    const legacy = { totalUsd: 5, sessions: {}, levels: { a: "hard" } };
    expect(spendLine(legacy)).toEqual({
      text: "$5.00",
      tone: "ok",
      untracked: 0,
    });
  });
});
