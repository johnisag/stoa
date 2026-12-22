"use client";

import {
  CalendarClock,
  Columns3,
  FolderKanban,
  MessageSquarePlus,
  PanelLeft,
  Search,
  Sparkles,
  Workflow,
} from "lucide-react";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { ScrollArea } from "@/components/ui/scroll-area";
import { SettingsMenu } from "@/components/nav/SettingsMenu";
import type { NavHandlerProps } from "@/components/nav/settings-menu";
import { formatChord, isMacPlatform } from "@/lib/keybindings";
import { getSwitchableSessionOrder } from "@/lib/session-navigation";
import { cn } from "@/lib/utils";
import { statusGlyph } from "./status-glyph";
import type { Session } from "@/lib/db";
import type { ProjectWithDevServers } from "@/lib/projects";
import type { SessionStatus } from "./views/types";

interface SidebarRailProps extends NavHandlerProps {
  sessions: Session[];
  projects: ProjectWithDevServers[];
  sessionStatuses: Record<string, SessionStatus>;
  activeSessionId?: string;
  onSelect: (id: string) => void;
  onExpand: () => void;
}

/** One 32 px rail icon button with its name (and chord, when it has one) in a tooltip. */
function RailButton({
  label,
  chord,
  onClick,
  sidebarToggle,
  children,
}: {
  label: string;
  chord?: string;
  onClick: () => void;
  /** Expand only: DesktopView moves focus between this and the sidebar's collapse button (contract 3.4, 3.6). */
  sidebarToggle?: boolean;
  children: React.ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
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
 * Collapsed-sidebar rail (48 px), shown in place of the full session list:
 * Expand, the pinned primary destinations (V3 §3.2 — the same rows the expanded
 * sidebar shows, minus the sessions section), one status dot per (non-worker)
 * session, and Settings & tools at the bottom, so every destination stays one
 * click away (contract D4).
 */
export function SidebarRail({
  sessions,
  projects,
  sessionStatuses,
  activeSessionId,
  onSelect,
  onExpand,
  ...nav
}: SidebarRailProps) {
  const order = getSwitchableSessionOrder(sessions, projects);
  const byId = new Map(sessions.map((s) => [s.id, s]));
  // Shown only when wired, like every nav surface. Both New conversation and
  // My Stoa open the assistant today; the row distinction is for the later
  // conversation model.
  const actions = [
    {
      label: "New conversation",
      icon: MessageSquarePlus,
      onClick: nav.onShowChat,
    },
    {
      label: "Search",
      icon: Search,
      onClick: nav.onQuickSwitch,
      chord: "mod+k",
    },
    {
      label: "My Stoa",
      icon: Sparkles,
      onClick: nav.onShowChat,
      chord: "mod+shift+c",
    },
    {
      label: "Tasks",
      icon: CalendarClock,
      onClick: nav.onShowTasks,
    },
    {
      label: "Workflows",
      icon: Workflow,
      onClick: nav.onShowWorkflows,
      chord: "mod+shift+z",
    },
    {
      label: "Runs",
      icon: Columns3,
      onClick: nav.onShowFleetBoard,
    },
    {
      label: "Projects",
      icon: FolderKanban,
      onClick: nav.onShowProjects,
    },
  ];

  return (
    <div className="flex h-full w-12 flex-col items-center">
      <div className="flex h-11 w-full shrink-0 items-center justify-center border-b">
        <RailButton
          label="Expand sidebar"
          chord="mod+b"
          onClick={onExpand}
          sidebarToggle
        >
          <PanelLeft className="h-4 w-4" />
        </RailButton>
      </div>

      <div className="flex flex-col items-center gap-0.5 py-1.5">
        {actions.map(({ label, icon: Icon, onClick, chord }) =>
          onClick ? (
            <RailButton
              key={label}
              label={label}
              chord={chord}
              onClick={onClick}
            >
              <Icon className="h-4 w-4" />
            </RailButton>
          ) : null
        )}
      </div>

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
                    // The state is in the name too, so it does not rest on the dot's shape alone.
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
                    {/* The fill alone barely shows on the background and the rail shows no names, so a neutral bar marks the session in view. */}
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
