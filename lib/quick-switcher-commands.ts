/**
 * Command lane for the ⌘/Ctrl-K QuickSwitcher.
 *
 * Beyond attaching to a session or opening a file, the palette surfaces commands
 * for the retained Stoa destinations (Sessions, Projects, Tasks, Search, Files,
 * Git), starting a new session, and app help/theme utilities.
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
  /** Palette command id, e.g. "open-projects". */
  id: string;
  label: string;
  keywords: readonly string[];
  /** What it opens: a retained destination or utility target. */
  target: string;
}

/** Retained palette destination/utility commands, in display order. */
export const NAV_COMMANDS = [
  {
    id: "new-session",
    label: "New Session",
    keywords: ["create", "start", "agent"],
    target: "new-session",
  },
  {
    id: "open-sessions",
    label: "Open Sessions",
    keywords: ["sessions", "terminal", "terminals"],
    target: "terminal",
  },
  {
    id: "open-projects",
    label: "Open Projects",
    keywords: ["projects", "folders", "repos", "repositories"],
    target: "projects",
  },
  {
    id: "open-tasks",
    label: "Open Tasks",
    keywords: ["tasks", "schedule", "scheduled", "cron"],
    target: "tasks",
  },
  {
    id: "open-search",
    label: "Open Search",
    keywords: ["search", "find", "lookup", "code"],
    target: "search",
  },
  {
    id: "open-files",
    label: "Open Files",
    keywords: ["files", "explorer", "browse", "folder"],
    target: "files",
  },
  {
    id: "open-git",
    label: "Open Git",
    keywords: ["git", "changes", "branch", "diff", "commit"],
    target: "git",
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
    keywords: ["worktree", "branch", "reclaim"],
    target: "worktrees",
  },
] as const satisfies readonly NavCommandSpec[];

/** Every target of NAV_COMMANDS. QuickSwitcher maps each one to a handler in a
 *  Record keyed by this type, so a target without a handler is a compile error. */
export type NavCommandTarget = (typeof NAV_COMMANDS)[number]["target"];
