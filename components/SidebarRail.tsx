"use client";

import { PanelLeft, Plus } from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SettingsMenu } from "@/components/nav/SettingsMenu";
import type { NavHandlerProps } from "@/components/nav/settings-menu";
import { PRIMARY_NAV_ITEMS, usePrimaryNav } from "@/components/nav/primary-nav";
import { formatChord, isMacPlatform } from "@/lib/keybindings";
import { getSwitchableSessionOrder } from "@/lib/session-navigation";
import { cn } from "@/lib/utils";
import type { Session } from "@/lib/db";
import type { Project } from "@/lib/projects";
import type { SessionStatus } from "./views/types";
import { statusGlyph } from "./status-glyph";

interface SidebarRailProps extends NavHandlerProps {
  sessions: Session[];
  projects: readonly Project[];
  sessionStatuses: Record<string, SessionStatus>;
  activeSessionId?: string;
  onSelect: (id: string) => void;
  onExpand: () => void;
  onNewSession?: () => void;
  /** id of the collapsible sidebar region controlled by Expand sidebar. */
  expandAriaControls?: string;
}

/** One rail icon button with its name (and chord, when it has one) in a tooltip. */
function RailButton({
  label,
  chord,
  onClick,
  sidebarToggle,
  ariaControls,
  children,
}: {
  label: string;
  chord?: string;
  onClick?: () => void;
  /** Expand only: DesktopView moves focus between this and the sidebar's collapse button. */
  sidebarToggle?: boolean;
  ariaControls?: string;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-expanded={sidebarToggle ? false : undefined}
          aria-controls={sidebarToggle ? ariaControls : undefined}
          onClick={onClick}
          data-sidebar-toggle={sidebarToggle ? "" : undefined}
          className="text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50"
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="right">
        <p>{label}</p>
        {chord && (
          <p className="text-muted-foreground text-xs">
            {formatChord(chord, isMacPlatform())}
          </p>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * Collapsed-sidebar rail (48 px): Expand toggle, the New session primary
 * action, the same five primary destinations as the expanded sidebar and phone
 * drawer in one <nav>, per-session status dots, and Settings & tools at the
 * bottom.
 */
export function SidebarRail({
  sessions,
  projects,
  sessionStatuses,
  activeSessionId,
  onSelect,
  onExpand,
  onNewSession,
  expandAriaControls,
  ...nav
}: SidebarRailProps) {
  const { handlers: primaryHandlers } = usePrimaryNav();
  const order = getSwitchableSessionOrder(sessions, projects);
  const byId = new Map(sessions.map((s) => [s.id, s]));

  return (
    <div className="flex h-full w-12 flex-col items-center">
      <div className="flex h-11 w-full shrink-0 items-center justify-center border-b">
        <RailButton
          label="Expand sidebar"
          chord="mod+b"
          onClick={onExpand}
          sidebarToggle
          ariaControls={expandAriaControls}
        >
          <PanelLeft className="h-4 w-4" />
        </RailButton>
      </div>

      {onNewSession && (
        <RailButton label="New session" onClick={onNewSession}>
          <Plus className="h-4 w-4" />
        </RailButton>
      )}

      <nav
        aria-label="Main navigation"
        className="flex flex-col items-center gap-0.5 py-1.5"
      >
        {PRIMARY_NAV_ITEMS.map((item) => (
          <RailButton
            key={item.id}
            label={item.label}
            onClick={primaryHandlers[item.handlerKey]}
          >
            <item.Icon className="h-4 w-4" />
          </RailButton>
        ))}
      </nav>

      <div className="bg-border my-1 h-px w-6 shrink-0" />

      <ScrollArea className="min-h-0 w-full flex-1">
        <div className="flex flex-col items-center gap-1">
          {order.map((id) => {
            const session = byId.get(id);
            if (!session) return null;
            const isActive = id === activeSessionId;
            const status = sessionStatuses[id]?.status;
            return (
              <Tooltip key={id}>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label={`${session.name}${status === "waiting" ? ", needs you" : status === "error" ? ", failed" : ""}`}
                    aria-current={isActive ? "true" : undefined}
                    onClick={() => onSelect(id)}
                    className={cn(
                      "focus-visible:ring-ring/60 relative flex h-8 w-8 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2",
                      isActive
                        ? "bg-sidebar-accent"
                        : "hover:bg-sidebar-accent/60"
                    )}
                  >
                    {isActive && (
                      <span
                        aria-hidden="true"
                        className="bg-foreground absolute top-1/2 left-0 h-4 w-0.5 -translate-y-1/2 rounded-r"
                      />
                    )}
                    {statusGlyph(status)}
                  </button>
                </TooltipTrigger>
                <TooltipContent side="right">
                  <p>{session.name}</p>
                </TooltipContent>
              </Tooltip>
            );
          })}
        </div>
      </ScrollArea>

      <div className="mt-auto py-1.5">
        <SettingsMenu variant="rail" {...nav} />
      </div>
    </div>
  );
}
