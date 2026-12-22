import type { ViewProps } from "./types";

/** The view props every nav destination is opened through. */
export type NavSource = Pick<
  ViewProps,
  | "onOpenAnalytics"
  | "onOpenDispatch"
  | "onOpenWorkflows"
  | "onOpenVerdictInbox"
  | "onOpenFleetBoard"
  | "onOpenFleetManagement"
  | "onOpenLiveWall"
  | "onOpenAgentMonitor"
  | "onOpenActivity"
  | "onOpenAsk"
  | "onOpenTasks"
  | "onOpenProjects"
  | "onShowNotes"
  | "onShowCommands"
  | "onShowSharing"
  | "onShowShortcuts"
  | "onShowGuide"
  | "setShowNotificationSettings"
  | "setShowQuickSwitcher"
>;

/** The one nav object both views spread into SidebarFooter, SidebarRail and QuickSwitcher.
 *  `after` (phones: close the drawer) runs after every handler. Exactly the 19 keys of 3.1. */
export function buildNavHandlers(
  source: NavSource,
  after?: () => void
): {
  onShowAnalytics: () => void;
  onShowDispatch: () => void;
  onShowWorkflows: () => void;
  onShowVerdictInbox: () => void;
  onShowFleetBoard: () => void;
  onShowFleetManagement: () => void;
  onShowLiveWall: () => void;
  onShowAgentMonitor: () => void;
  onShowActivity: () => void;
  onShowChat: () => void;
  onShowTasks: () => void;
  onShowProjects: () => void;
  onShowNotes: () => void;
  onShowCommands: () => void;
  onShowSharing: () => void;
  onShowNotifications: () => void;
  onShowShortcuts: () => void;
  onShowGuide: () => void;
  onQuickSwitch: () => void;
} {
  // The action first, then `after`: the same order as the phone's old
  // hand-written footer wrappers.
  const run = (action: () => void) => () => {
    action();
    after?.();
  };
  return {
    onShowAnalytics: run(source.onOpenAnalytics),
    onShowDispatch: run(source.onOpenDispatch),
    onShowWorkflows: run(source.onOpenWorkflows),
    onShowVerdictInbox: run(source.onOpenVerdictInbox),
    onShowFleetBoard: run(source.onOpenFleetBoard),
    onShowFleetManagement: run(source.onOpenFleetManagement),
    onShowLiveWall: run(source.onOpenLiveWall),
    onShowAgentMonitor: run(source.onOpenAgentMonitor),
    onShowActivity: run(source.onOpenActivity),
    onShowChat: run(source.onOpenAsk),
    onShowTasks: run(source.onOpenTasks),
    onShowProjects: run(source.onOpenProjects),
    onShowNotes: run(source.onShowNotes),
    onShowCommands: run(source.onShowCommands),
    onShowSharing: run(source.onShowSharing),
    onShowNotifications: run(() => source.setShowNotificationSettings(true)),
    onShowShortcuts: run(source.onShowShortcuts),
    onShowGuide: run(source.onShowGuide),
    onQuickSwitch: run(() => source.setShowQuickSwitcher(true)),
  };
}

export type NavHandlers = ReturnType<typeof buildNavHandlers>;
