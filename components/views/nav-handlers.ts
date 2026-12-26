import type { ViewProps } from "./types";

/** The view props used by retained nav destinations and utilities. */
export type NavSource = Pick<
  ViewProps,
  | "onOpenTasks"
  | "onOpenProjects"
  | "onShowShortcuts"
  | "onShowGuide"
  | "setShowQuickSwitcher"
>;

/**
 * The nav handlers object both views spread into SidebarFooter, SidebarRail
 * (optional props) and QuickSwitcher. `after` (phones: close the drawer) runs
 * after each action.
 */
export function buildNavHandlers(
  source: NavSource,
  after?: () => void
): {
  onShowTasks: () => void;
  onShowProjects: () => void;
  onShowShortcuts: () => void;
  onShowGuide: () => void;
  onQuickSwitch: () => void;
} {
  const run = (action: () => void) => () => {
    action();
    after?.();
  };
  return {
    onShowTasks: run(source.onOpenTasks),
    onShowProjects: run(source.onOpenProjects),
    onShowShortcuts: run(source.onShowShortcuts),
    onShowGuide: run(source.onShowGuide),
    onQuickSwitch: run(() => source.setShowQuickSwitcher(true)),
  };
}

export type NavHandlers = ReturnType<typeof buildNavHandlers>;
