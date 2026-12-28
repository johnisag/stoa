"use client";

import type { ViewProps } from "./types";
import { AppShell } from "./AppShell";

/**
 * View props after stripping app-level push/notification and dev-server hooks.
 * (Omit tolerates keys already removed from ViewProps by their owner.)
 */
export type ShellViewProps = Omit<
  ViewProps,
  | "handleStartDevServer"
  | "handleCreateDevServer"
  | "startDevServerProject"
  | "setStartDevServerProjectId"
  | "notificationSettings"
  | "permissionGranted"
  | "updateSettings"
  | "requestPermission"
  | "showNotificationSettings"
  | "setShowNotificationSettings"
>;

export function DesktopView(props: ShellViewProps) {
  return <AppShell {...props} modeOverride="desktop" />;
}
