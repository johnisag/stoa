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

// Every destination has a pointer route (the Settings & tools menu, or the
// Search row) and a keyboard route (a Ctrl/Cmd+K command). Every surface is
// wired-only, so a missing entry would vanish silently; these close that hole.

describe("nav reachability", () => {
  it("every FLEET_NAV destination is in the menu or is the search row", () => {
    const inMenu = new Set(SETTINGS_MENU_ITEMS.map((i) => i.id));
    for (const { id } of FLEET_NAV) {
      expect(
        inMenu.has(id) || NOT_IN_MENU.includes(id),
        `FLEET_NAV "${id}" has no menu route`
      ).toBe(true);
    }
  });

  it("every menu destination is a Ctrl/Cmd+K command", () => {
    const targets = new Set<string>(NAV_COMMANDS.map((c) => c.target));
    for (const item of SETTINGS_MENU_ITEMS) {
      expect(targets.has(item.id), `menu item "${item.id}"`).toBe(true);
    }
  });

  it("today's thirteen commands are unchanged, in order", () => {
    expect(
      NAV_COMMANDS.slice(0, 13).map(({ id, label, keywords }) => ({
        id,
        label,
        keywords: [...keywords],
      }))
    ).toEqual([
      {
        id: "new-session",
        label: "New Session",
        keywords: ["create", "start", "agent"],
      },
      {
        id: "open-dispatch",
        label: "Open Dispatch",
        keywords: ["fleet", "issues", "github", "agents", "control"],
      },
      {
        id: "open-verdict-inbox",
        label: "Open Verdict Inbox",
        keywords: ["review", "queue", "verdict", "approve"],
      },
      {
        id: "open-fleet-board",
        label: "Open Fleet Board",
        keywords: ["kanban", "lifecycle", "board", "stages"],
      },
      {
        id: "open-fleet-management",
        label: "Open Fleet Management",
        keywords: ["fleet", "management", "plan", "agents", "orchestration"],
      },
      {
        id: "open-insight",
        label: "Open Insight",
        keywords: ["analytics", "ledger", "metrics", "stats", "cost"],
      },
      {
        id: "open-workflows",
        label: "Open Workflows",
        keywords: ["pipeline", "template", "run"],
      },
      {
        id: "open-ask-stoa",
        label: "Open Ask Stoa",
        keywords: ["chat", "ask", "question", "help", "ai", "assistant"],
      },
      {
        id: "open-notes",
        label: "Open Notes",
        keywords: [
          "note",
          "notes",
          "knowledge",
          "doc",
          "markdown",
          "scratchpad",
        ],
      },
      {
        id: "open-commands",
        label: "Open Commands",
        keywords: ["command", "skill", "slash", "macro", "snippet"],
      },
      {
        id: "open-live-wall",
        label: "Open Live Wall",
        keywords: [
          "wall",
          "grid",
          "terminals",
          "monitor",
          "live",
          "fleet",
          "watch",
        ],
      },
      {
        id: "open-agent-monitor",
        label: "Open Agent Monitor",
        keywords: [
          "monitor",
          "telemetry",
          "metrics",
          "tokens",
          "context",
          "cost",
          "htop",
        ],
      },
      {
        id: "open-activity",
        label: "Open Activity",
        keywords: [
          "activity",
          "audit",
          "timeline",
          "events",
          "log",
          "history",
          "trail",
        ],
      },
    ]);
    // Each of today's commands opens what its id says.
    expect(NAV_COMMANDS.slice(0, 13).map((c) => c.target)).toEqual([
      "new-session",
      "dispatch",
      "verdict-inbox",
      "fleet-board",
      "fleet-management",
      "insight",
      "workflows",
      "ask-stoa",
      "notes",
      "commands",
      "live-wall",
      "agent-monitor",
      "activity",
    ]);
  });

  it("the seven new commands follow with their targets", () => {
    expect(
      NAV_COMMANDS.slice(13).map(({ id, label, keywords, target }) => ({
        id,
        label,
        keywords: [...keywords],
        target,
      }))
    ).toEqual([
      {
        id: "open-sharing",
        label: "Open Sharing",
        keywords: ["share", "devices", "link", "access", "token"],
        target: "sharing",
      },
      {
        id: "open-notifications",
        label: "Open Notifications",
        keywords: ["notify", "sound", "push", "bell", "quiet"],
        target: "notifications",
      },
      {
        id: "open-shortcuts",
        label: "Keyboard shortcuts",
        keywords: ["keys", "hotkeys", "shortcuts", "help"],
        target: "shortcuts",
      },
      {
        id: "open-guide",
        label: "What Stoa can do",
        keywords: ["guide", "help", "features", "tour"],
        target: "guide",
      },
      {
        id: "open-theme",
        label: "Change theme",
        keywords: ["theme", "dark", "light", "colors", "appearance"],
        target: "theme",
      },
      {
        id: "open-worktrees",
        label: "Open Worktrees",
        keywords: ["worktree", "branch", "reclaim", "git"],
        target: "worktrees",
      },
      {
        id: "open-agents",
        label: "Agent CLI updates",
        keywords: ["agents", "update", "version", "cli", "upgrade"],
        target: "agents",
      },
    ]);
  });

  it("Theme, Keyboard shortcuts and Worktrees are reachable from the menu and the palette", () => {
    const inMenu = new Set(SETTINGS_MENU_ITEMS.map((i) => i.id));
    const targets = new Set<string>(NAV_COMMANDS.map((c) => c.target));
    for (const id of ["theme", "shortcuts", "worktrees"]) {
      expect(inMenu.has(id), `${id} in the menu`).toBe(true);
      expect(targets.has(id), `${id} in the palette`).toBe(true);
    }
  });

  it("command ids and targets are unique", () => {
    const commandIds = NAV_COMMANDS.map((c) => c.id);
    const targets = NAV_COMMANDS.map((c) => c.target);
    expect(new Set(commandIds).size).toBe(commandIds.length);
    expect(new Set(targets).size).toBe(targets.length);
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
    expect(filterCommands(commands, "update").map((c) => c.id)).toContain(
      "open-agents"
    );
    expect(filterCommands(commands, "").map((c) => c.id)).toEqual(
      NAV_COMMANDS.map((c) => c.id)
    );
  });
});
