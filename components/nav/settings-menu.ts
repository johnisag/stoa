import type { LucideIcon } from "lucide-react";
import {
  BarChart3,
  Bell,
  Bot,
  Columns3,
  Compass,
  Gauge,
  GitBranch,
  History,
  Inbox,
  Keyboard,
  KeyRound,
  LayoutGrid,
  Network,
  NotebookPen,
  Palette,
  Rocket,
  Sparkles,
  TerminalSquare,
  Workflow,
} from "lucide-react";

/**
 * The "Settings & tools" menu as data: every destination in three groups
 * (contract D13, D14). Pure, so node tests can hold it against FLEET_NAV, the
 * palette commands and the chord table. It does not import fleet-nav.tsx (a
 * component module); test/settings-menu.test.ts compares the two lists instead.
 */

/** The nav handlers each view builds once and spreads into the sidebar footer,
 *  the rail and the quick switcher (contract 3.1). */
export const NAV_HANDLER_KEYS = [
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
  "onShowNotes",
  "onShowCommands",
  "onShowSharing",
  "onShowNotifications",
  "onShowShortcuts",
  "onShowGuide",
  "onQuickSwitch",
] as const;
export type NavHandlerKey = (typeof NAV_HANDLER_KEYS)[number];
export type NavHandlerProps = Partial<Record<NavHandlerKey, () => void>>;

/** Dialogs whose open state lives in the component that opened them (local-dialogs.tsx). */
export type LocalDialogId = "theme" | "worktrees" | "agents";

export interface SettingsMenuItem {
  /** Destination id: the FLEET_NAV id where one exists, else "theme" | "shortcuts" | "worktrees" | "agents". */
  id: string;
  label: string;
  icon: LucideIcon;
  /** Exactly one of handler / dialog is set. */
  handler?: NavHandlerKey;
  dialog?: LocalDialogId;
  /** Shortcut as written in app/page.tsx, e.g. "mod+shift+x". Display only. */
  chord?: string;
  /** Shows the review count (useAttentionCount) beside the label. */
  showsReviewCount?: true;
}

export interface SettingsMenuGroup {
  label: "Fleet" | "Workspace" | "App";
  items: readonly SettingsMenuItem[];
}

/** The 19 items, in menu order. */
export const SETTINGS_MENU: readonly SettingsMenuGroup[] = [
  {
    label: "Fleet",
    items: [
      {
        id: "insight",
        label: "Insight",
        icon: BarChart3,
        handler: "onShowAnalytics",
        chord: "mod+shift+u",
      },
      {
        id: "dispatch",
        label: "Dispatch",
        icon: Rocket,
        handler: "onShowDispatch",
        chord: "mod+shift+x",
      },
      {
        id: "workflows",
        label: "Workflows",
        icon: Workflow,
        handler: "onShowWorkflows",
        chord: "mod+shift+z",
      },
      {
        id: "verdict-inbox",
        label: "Verdict Inbox",
        icon: Inbox,
        handler: "onShowVerdictInbox",
        chord: "mod+shift+y",
        showsReviewCount: true,
      },
      {
        id: "fleet-board",
        label: "Fleet Board",
        icon: Columns3,
        handler: "onShowFleetBoard",
        chord: "mod+shift+l",
        showsReviewCount: true,
      },
      {
        id: "fleet-management",
        label: "Fleet Management",
        icon: Network,
        handler: "onShowFleetManagement",
      },
      {
        id: "live-wall",
        label: "Live Wall",
        icon: LayoutGrid,
        handler: "onShowLiveWall",
        chord: "mod+shift+m",
      },
      {
        id: "agent-monitor",
        label: "Agent Monitor",
        icon: Gauge,
        handler: "onShowAgentMonitor",
      },
      {
        id: "activity",
        label: "Activity",
        icon: History,
        handler: "onShowActivity",
      },
    ],
  },
  {
    label: "Workspace",
    items: [
      {
        id: "ask-stoa",
        label: "Ask Stoa",
        icon: Sparkles,
        handler: "onShowChat",
        chord: "mod+shift+c",
      },
      {
        id: "notes",
        label: "Notes",
        icon: NotebookPen,
        handler: "onShowNotes",
      },
      {
        id: "commands",
        label: "Commands",
        icon: TerminalSquare,
        handler: "onShowCommands",
      },
    ],
  },
  {
    label: "App",
    items: [
      {
        id: "sharing",
        label: "Sharing",
        icon: KeyRound,
        handler: "onShowSharing",
      },
      {
        id: "notifications",
        label: "Notifications",
        icon: Bell,
        handler: "onShowNotifications",
      },
      { id: "theme", label: "Theme", icon: Palette, dialog: "theme" },
      {
        id: "shortcuts",
        label: "Keyboard shortcuts",
        icon: Keyboard,
        handler: "onShowShortcuts",
        chord: "shift+?",
      },
      { id: "guide", label: "Guide", icon: Compass, handler: "onShowGuide" },
      {
        id: "worktrees",
        label: "Worktrees",
        icon: GitBranch,
        dialog: "worktrees",
      },
      { id: "agents", label: "Agents", icon: Bot, dialog: "agents" },
    ],
  },
];

/** SETTINGS_MENU flattened, in menu order. */
export const SETTINGS_MENU_ITEMS: readonly SettingsMenuItem[] =
  SETTINGS_MENU.flatMap((group) => group.items);

/** FLEET_NAV ids that are deliberately not menu items (Search is its own sidebar row). */
export const NOT_IN_MENU: readonly string[] = ["quick-switch"];

/**
 * Drops every item that cannot run: a handler item whose handler is missing, a
 * dialog item whose dialog is not registered. Drops a group left empty. Each view
 * wires a different subset, so the menu never offers an action that does nothing.
 */
export function visibleSettingsMenu(
  handlers: NavHandlerProps,
  hasDialog: (id: LocalDialogId) => boolean
): SettingsMenuGroup[] {
  return SETTINGS_MENU.map((group) => ({
    label: group.label,
    items: group.items.filter((item) =>
      item.handler
        ? typeof handlers[item.handler] === "function"
        : item.dialog
          ? hasDialog(item.dialog)
          : false
    ),
  })).filter((group) => group.items.length > 0);
}

/** What the spend line needs from GET /api/sessions/cost (useSessionCosts). */
export interface SpendData {
  totalUsd: number;
  sessions: Record<string, { trackable?: boolean; supported?: boolean }>;
  /** Budget level per cap: "ok" | "soft" | "hard". */
  levels?: Record<string, string>;
}

/**
 * The menu's spend line, by the rule the sidebar cost badge used: null without
 * data, or with nothing spent and nothing untracked. A session is untracked when
 * its agent has a cost reader but the session's usage source cannot be read.
 * Amber past a soft cap or with untracked sessions, red past a hard cap.
 */
export function spendLine(
  data: SpendData | undefined
): { text: string; tone: "ok" | "warn" | "danger"; untracked: number } | null {
  if (!data) return null;
  const untracked = Object.values(data.sessions).filter(
    (s) => s.trackable && !s.supported
  ).length;
  if (data.totalUsd <= 0 && untracked === 0) return null;
  const amount =
    data.totalUsd > 0 && data.totalUsd < 0.01
      ? "<$0.01"
      : `$${data.totalUsd.toFixed(2)}`;
  const levels = Object.values(data.levels ?? {});
  const tone = levels.includes("hard")
    ? "danger"
    : levels.includes("soft") || untracked > 0
      ? "warn"
      : "ok";
  return {
    text: untracked > 0 ? `${amount} · ${untracked} untracked` : amount,
    tone,
    untracked,
  };
}
