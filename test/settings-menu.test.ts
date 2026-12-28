import { describe, expect, it } from "vitest";
import { Compass, GitBranch, Keyboard, Palette } from "lucide-react";
import {
  NAV_HANDLER_KEYS,
  NOT_IN_MENU,
  SETTINGS_MENU,
  SETTINGS_MENU_ITEMS,
} from "@/components/nav/settings-menu";

// The Settings & tools menu holds only retained app utilities; the five primary
// destinations live in the shared primary nav registry instead.

const EXPECTED_HANDLER_KEYS = [
  "onShowTasks",
  "onShowProjects",
  "onShowShortcuts",
  "onShowGuide",
  "onQuickSwitch",
];

describe("SETTINGS_MENU", () => {
  it("is a single App utilities group: Theme, Keyboard shortcuts, Guide, Worktrees", () => {
    expect(SETTINGS_MENU.map((g) => g.label)).toEqual(["App"]);
    expect(SETTINGS_MENU_ITEMS.map((i) => i.id)).toEqual([
      "theme",
      "shortcuts",
      "guide",
      "worktrees",
    ]);
    expect(SETTINGS_MENU_ITEMS.map((i) => i.label)).toEqual([
      "Theme",
      "Keyboard shortcuts",
      "Guide",
      "Worktrees",
    ]);
  });

  it("ids are unique and each item has exactly one of handler or dialog", () => {
    const ids = SETTINGS_MENU_ITEMS.map((i) => i.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const item of SETTINGS_MENU_ITEMS) {
      expect(
        Boolean(item.handler) !== Boolean(item.dialog),
        `${item.id} has exactly one target`
      ).toBe(true);
      if (item.dialog) {
        expect(["theme", "worktrees"]).toContain(item.dialog);
      }
    }
  });

  it("uses the frozen clean icons and labels", () => {
    const icons = Object.fromEntries(
      SETTINGS_MENU_ITEMS.map((i) => [i.id, i.icon])
    );
    expect(icons).toEqual({
      theme: Palette,
      shortcuts: Keyboard,
      guide: Compass,
      worktrees: GitBranch,
    });
  });

  it("NAV_HANDLER_KEYS is exactly the 5 retained keys and every handler is one of them", () => {
    expect([...NAV_HANDLER_KEYS]).toEqual(EXPECTED_HANDLER_KEYS);
    for (const item of SETTINGS_MENU_ITEMS) {
      if (item.handler) expect(NAV_HANDLER_KEYS).toContain(item.handler);
    }
  });

  it("omits all excluded fleet, notes, commands, sharing, and admin items", () => {
    const labels = new Set(SETTINGS_MENU_ITEMS.map((i) => i.label));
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
      "Agents",
      "Spend",
    ]) {
      expect(labels.has(excluded), `${excluded} omitted`).toBe(false);
    }
  });

  it("primary destinations are not menu items", () => {
    const labels = new Set(SETTINGS_MENU_ITEMS.map((i) => i.label));
    for (const label of [
      "Sessions",
      "Projects",
      "Tasks",
      "Search",
      "Files",
      "Git",
    ]) {
      expect(labels.has(label)).toBe(false);
    }
    expect(NOT_IN_MENU).toContain("tasks");
    expect(NOT_IN_MENU).toContain("projects");
  });

  it("chords appear only on items that still have a binding", () => {
    expect(
      SETTINGS_MENU_ITEMS.filter((i) => i.chord).map((i) => i.chord)
    ).toEqual(["shift+?"]);
  });
});
