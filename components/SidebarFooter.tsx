"use client";

import { SettingsMenu } from "@/components/nav/SettingsMenu";
import type { NavHandlerProps } from "@/components/nav/settings-menu";

/** The sidebar's last row: one "Settings & tools" menu that holds every destination (contract D13, D14). */
export function SidebarFooter(props: NavHandlerProps = {}) {
  return (
    <div className="border-t p-1.5">
      <SettingsMenu variant="row" {...props} />
    </div>
  );
}
