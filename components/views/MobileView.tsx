"use client";

import type { ShellViewProps } from "./DesktopView";
import { AppShell } from "./AppShell";

export function MobileView(props: ShellViewProps) {
  return <AppShell {...props} modeOverride="mobile" />;
}
