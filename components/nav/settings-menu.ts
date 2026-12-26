import type { LucideIcon } from "lucide-react";
import { Compass, GitBranch, Keyboard, Palette } from "lucide-react";

/**
 * The "Settings & tools" menu as data: only the retained app utilities (Theme,
 * Keyboard shortcuts, Guide). Primary destinations live in primary-nav.tsx,
 * not here. Pure, so it has no React or network dependencies.
 */

/** The nav handlers the views build once and spread into the sidebar footer,
 *  the rail and the quick switcher. */
export const NAV_HANDLER_KEYS = [
  "onShowTasks",
  "onShowProjects",
  "onShowShortcuts",
  "onShowGuide",
  "onQuickSwitch",
] as const;
export type NavHandlerKey = (typeof NAV_HANDLER_KEYS)[number];
export type NavHandlerProps = Partial<Record<NavHandlerKey, () => void>>;

/** Dialogs whose open state lives in the component that opened them (local-dialogs.tsx). */
export type LocalDialogId = "theme" | "worktrees";

export interface SettingsMenuItem {
  id: string;
  label: string;
  icon: LucideIcon;
  /** Exactly one of handler / dialog is set. */
  handler?: NavHandlerKey;
  dialog?: LocalDialogId;
  /** Shortcut as written in app/page.tsx. Display only. */
  chord?: string;
}

export interface SettingsMenuGroup {
  label: "App";
  items: readonly SettingsMenuItem[];
}

export const SETTINGS_MENU: readonly SettingsMenuGroup[] = [
  {
    label: "App",
    items: [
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
    ],
  },
];

/** SETTINGS_MENU flattened, in menu order. */
export const SETTINGS_MENU_ITEMS: readonly SettingsMenuItem[] =
  SETTINGS_MENU.flatMap((group) => group.items);

/** Destination ids deliberately not menu items because they are primary rows. */
export const NOT_IN_MENU: readonly string[] = ["tasks", "projects"];
