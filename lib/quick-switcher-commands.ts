/**
 * Command lane for the ⌘/Ctrl-K QuickSwitcher.
 *
 * Beyond attaching to a session or opening a file, the palette can surface a
 * small set of *commands* — open Dispatch / Workflows / Verdict Inbox / Fleet
 * Board / Insight, start a new session, jump to the next session needing
 * attention — so the keyboard can reach views and actions that were otherwise
 * mouse-only.
 *
 * This module is pure (no React/DOM/IO) so the matching logic is unit-testable.
 * It reuses the same fuzzy matcher as the session lane (`fuzzyScore`) so a query
 * ranks commands consistently with sessions.
 */

import { fuzzyScore } from "./session-search";

/** A palette command: a label, search keywords, and a side-effecting action. */
export interface QuickCommand {
  /** Stable identity (used as the React key and in tests). */
  id: string;
  /** Human-readable label shown in the palette. */
  label: string;
  /** Extra terms (synonyms/abbreviations) the query can match besides the label. */
  keywords: string[];
  /** Fires when the command is chosen; the palette closes afterwards. */
  run: () => void;
}

/**
 * Best fuzzy score for a command across its label + keywords, or null if none
 * match. An empty query matches every command (score 0), so the palette shows
 * the full command list before the user types.
 */
export function scoreCommand(
  query: string,
  command: QuickCommand
): number | null {
  const q = query.trim();
  if (!q) return 0;
  let best: number | null = null;
  for (const field of [command.label, ...command.keywords]) {
    const s = fuzzyScore(q, field);
    if (s != null && (best == null || s > best)) best = s;
  }
  return best;
}

/**
 * Filter + rank commands for a query. Empty query returns the input order
 * unchanged (the palette's default command list); otherwise matches sorted by
 * score desc, breaking ties by the original order (stable). Never mutates input.
 */
export function filterCommands(
  commands: QuickCommand[],
  query: string
): QuickCommand[] {
  const q = query.trim();
  if (!q) return [...commands];

  const scored: { command: QuickCommand; score: number; index: number }[] = [];
  commands.forEach((command, index) => {
    const score = scoreCommand(q, command);
    if (score != null) scored.push({ command, score, index });
  });

  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map((x) => x.command);
}

/** A destination the palette can open; QuickSwitcher adds the handler and icon. */
export interface NavCommandSpec {
  /** Palette command id, e.g. "open-dispatch". */
  id: string;
  label: string;
  keywords: readonly string[];
  /** What it opens: "new-session", a FLEET_NAV id, or "theme" | "shortcuts" | "worktrees" | "agents". */
  target: string;
}

/**
 * Every destination command, in palette order: the thirteen the palette always
 * had (same ids, labels and keywords), then the seven that were reachable only
 * by mouse. `as const satisfies` keeps each target a literal, so a target that
 * QuickSwitcher has no handler for is a compile error.
 */
export const NAV_COMMANDS = [
  {
    id: "new-session",
    label: "New Session",
    keywords: ["create", "start", "agent"],
    target: "new-session",
  },
  {
    id: "open-dispatch",
    label: "Open Dispatch",
    keywords: ["fleet", "issues", "github", "agents", "control"],
    target: "dispatch",
  },
  {
    id: "open-verdict-inbox",
    label: "Open Verdict Inbox",
    keywords: ["review", "queue", "verdict", "approve"],
    target: "verdict-inbox",
  },
  {
    id: "open-fleet-board",
    label: "Open Fleet Board",
    keywords: ["kanban", "lifecycle", "board", "stages"],
    target: "fleet-board",
  },
  {
    id: "open-fleet-management",
    label: "Open Fleet Management",
    keywords: ["fleet", "management", "plan", "agents", "orchestration"],
    target: "fleet-management",
  },
  {
    id: "open-insight",
    label: "Open Insight",
    keywords: ["analytics", "ledger", "metrics", "stats", "cost"],
    target: "insight",
  },
  {
    id: "open-workflows",
    label: "Open Workflows",
    keywords: ["pipeline", "template", "run"],
    target: "workflows",
  },
  {
    id: "open-ask-stoa",
    label: "Open Ask Stoa",
    keywords: ["chat", "ask", "question", "help", "ai", "assistant"],
    target: "ask-stoa",
  },
  {
    id: "open-notes",
    label: "Open Notes",
    keywords: ["note", "notes", "knowledge", "doc", "markdown", "scratchpad"],
    target: "notes",
  },
  {
    id: "open-commands",
    label: "Open Commands",
    keywords: ["command", "skill", "slash", "macro", "snippet"],
    target: "commands",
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
    target: "live-wall",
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
    target: "agent-monitor",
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
    target: "activity",
  },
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
] as const satisfies readonly NavCommandSpec[];

/** Every target of NAV_COMMANDS. QuickSwitcher maps each one to a handler in a
 *  Record keyed by this type, so a target without a handler is a compile error. */
export type NavCommandTarget = (typeof NAV_COMMANDS)[number]["target"];
