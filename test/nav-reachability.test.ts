import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";
import { FLEET_NAV } from "@/components/nav/fleet-nav";
import {
  NOT_IN_MENU,
  SETTINGS_MENU_ITEMS,
} from "@/components/nav/settings-menu";
import {
  NAV_COMMANDS,
  filterCommands,
  type QuickCommand,
} from "@/lib/quick-switcher-commands";

const EXCLUDED_TARGETS = [
  "dispatch",
  "verdict-inbox",
  "fleet-board",
  "fleet-management",
  "insight",
  "analytics",
  "workflows",
  "notes",
  "commands",
  "live-wall",
  "agent-monitor",
  "activity",
  "sharing",
  "notifications",
  "agents",
];

describe("nav reachability", () => {
  it("no excluded fleet destinations remain in FLEET_NAV", () => {
    const ids = FLEET_NAV.map((e) => e.id);
    for (const excluded of EXCLUDED_TARGETS) {
      expect(ids).not.toContain(excluded);
    }
  });

  it("every menu destination is a Ctrl/Cmd+K command target", () => {
    const targets = new Set<string>(NAV_COMMANDS.map((c) => c.target));
    for (const item of SETTINGS_MENU_ITEMS) {
      expect(targets.has(item.id), `menu item "${item.id}"`).toBe(true);
    }
  });

  it("NAV_COMMANDS contains only retained destinations and utilities", () => {
    const targets = NAV_COMMANDS.map((c) => c.target);
    for (const target of [
      "new-session",
      "terminal",
      "projects",
      "tasks",
      "search",
      "files",
      "git",
      "shortcuts",
      "guide",
      "theme",
      "worktrees",
    ]) {
      expect(targets).toContain(target);
    }
    for (const excluded of EXCLUDED_TARGETS) {
      expect(targets, `target ${excluded} excluded`).not.toContain(excluded);
    }
    expect(targets).not.toContain("board");
    expect(targets).not.toContain("live-wall");
  });

  it("command ids and targets are unique", () => {
    const commandIds = NAV_COMMANDS.map((c) => c.id);
    const targets = NAV_COMMANDS.map((c) => c.target);
    expect(new Set(commandIds).size).toBe(commandIds.length);
    expect(new Set(targets).size).toBe(targets.length);
  });

  it("primary destinations are not settings menu items", () => {
    const menuIds = new Set(SETTINGS_MENU_ITEMS.map((i) => i.id));
    const menuLabels = new Set(SETTINGS_MENU_ITEMS.map((i) => i.label));
    for (const id of ["tasks", "projects", "sessions", "files", "git"]) {
      expect(menuIds.has(id)).toBe(false);
    }
    expect(NOT_IN_MENU).toEqual(expect.arrayContaining(["tasks", "projects"]));
    for (const label of [
      "Sessions",
      "Projects",
      "Tasks",
      "Search",
      "Files",
      "Git",
    ]) {
      expect(menuLabels.has(label)).toBe(false);
    }
  });

  it("every chord the menu shows is in the binding table", () => {
    const page = readFileSync(join(process.cwd(), "app", "page.tsx"), "utf8");
    const withChord = SETTINGS_MENU_ITEMS.filter((i) => i.chord);
    expect(withChord.length).toBeGreaterThan(0);
    for (const item of withChord) {
      expect(page, `${item.id} shows ${item.chord}`).toContain(
        `chord: "${item.chord}"`
      );
    }
    expect(page).toContain('chord: "mod+b"');
    expect(page).toContain('chord: "mod+k"');
  });

  it("NAV_COMMANDS works with filterCommands", () => {
    const commands: QuickCommand[] = NAV_COMMANDS.map((c) => ({
      id: c.id,
      label: c.label,
      keywords: [...c.keywords],
      run: () => {},
    }));
    expect(filterCommands(commands, "theme")[0]?.id).toBe("open-theme");
    expect(filterCommands(commands, "worktree")[0]?.id).toBe("open-worktrees");
    expect(filterCommands(commands, "projects").map((c) => c.id)).toContain(
      "open-projects"
    );
    expect(filterCommands(commands, "dispatch")).toEqual([]);
    expect(filterCommands(commands, "").map((c) => c.id)).toEqual(
      NAV_COMMANDS.map((c) => c.id)
    );
  });
});
