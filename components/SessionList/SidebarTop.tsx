"use client";

import { useRef } from "react";
import { FolderOpen, MoreHorizontal, PanelLeftClose, Plus } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  PrimaryNav,
  type PrimaryNavHandlers,
} from "@/components/nav/primary-nav";
import { formatChord, isMacPlatform } from "@/lib/keybindings";

export interface SidebarTopProps {
  onCollapse?: () => void;
  collapseLabel?: string;
  /** Disclosure semantics for the desktop Collapse sidebar toggle. */
  collapseAriaExpanded?: boolean;
  collapseAriaControls?: string;
  onQuickSwitch?: () => void;
  onOpenTasks?: () => void;
  onOpenProjects?: () => void;
  onOpenSessions?: () => void;
  onOpenSearch?: () => void;
  onOpenFiles?: () => void;
  onOpenGit?: () => void;
  onNewSession?: () => void;
  onOpenProject: () => void;
}

// R-ACTION: one row, 32 px on desktop, 44 px on phones.
const ROW =
  "text-foreground hover:bg-sidebar-accent/60 group-hover:bg-sidebar-accent/60 focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent flex h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset md:h-8";

// Menu item (R-MENU): 28 px on desktop, 44 px on phones.
const MENU_ITEM = "min-h-11 md:min-h-7 md:py-1";

// The Sessions section header: sessions stay grouped by project below the
// primary destinations.
const SECTION_LABEL =
  "text-muted-foreground px-2 pt-2 pb-1 text-xs font-medium tracking-wide uppercase";

function ActionRow({
  icon: Icon,
  label,
  onClick,
}: {
  icon: typeof Plus;
  label: string;
  onClick: () => void;
}) {
  return (
    <button type="button" onClick={onClick} className={ROW}>
      <Icon className="text-muted-foreground h-4 w-4 shrink-0" />
      {label}
    </button>
  );
}

/**
 * Top of the session sidebar: wordmark + collapse/close button, the six primary
 * destinations (shared PrimaryNav component), then the Sessions section led by
 * the New session chrome action and its "Projects and sessions" menu.
 */
export function SidebarTop({
  onCollapse,
  collapseLabel = "Collapse sidebar",
  collapseAriaExpanded,
  collapseAriaControls,
  onQuickSwitch,
  onOpenTasks,
  onOpenProjects,
  onOpenSessions,
  onOpenSearch,
  onOpenFiles,
  onOpenGit,
  onNewSession,
  onOpenProject,
}: SidebarTopProps) {
  // R-DEFER: an item only records its action. It runs once the menu has closed,
  // so Radix's late focus return to the trigger cannot pull focus out of the
  // dialog the action opens.
  const pending = useRef<(() => void) | null>(null);
  const defer = (fn: () => void) => () => {
    pending.current = fn;
  };
  const isMac = isMacPlatform();

  // When rendered outside a PrimaryNavProvider, fall back to props (standalone
  // tests / embedding); DesktopView and MobileView always provide the context.
  const fallbackHandlers: PrimaryNavHandlers = {
    onOpenSessions,
    onOpenProjects,
    onOpenTasks,
    onOpenSearch: onOpenSearch ?? onQuickSwitch,
    onOpenFiles,
    onOpenGit,
  };

  return (
    <div className="shrink-0">
      {/* R-HEADER */}
      <div className="flex h-11 shrink-0 items-center justify-between border-b pr-1.5 pl-3.5">
        <span className="text-[15px] font-bold tracking-[-0.01em]">Stoa</span>
        {onCollapse && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={collapseLabel}
                aria-expanded={collapseAriaExpanded}
                aria-controls={collapseAriaControls}
                onClick={onCollapse}
                data-sidebar-toggle=""
                className="text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50 md:h-7 md:w-7"
              >
                <PanelLeftClose className="h-4 w-4" />
              </button>
            </TooltipTrigger>
            <TooltipContent side="bottom">
              <p>{collapseLabel}</p>
              <p className="text-muted-foreground text-xs">
                {formatChord("mod+b", isMac)}
              </p>
            </TooltipContent>
          </Tooltip>
        )}
      </div>

      {/* Six primary destinations (Sessions, Projects, Tasks, Search, Files, Git). */}
      <PrimaryNav fallbackHandlers={fallbackHandlers} />

      {/* Sessions section: grouped by project below, led by New session. */}
      <div>
        <div className={SECTION_LABEL}>Sessions</div>
        <div className="flex flex-col gap-px px-1.5 pb-1.5">
          {onNewSession && (
            <div className="group relative">
              <ActionRow
                icon={Plus}
                label="New session"
                onClick={onNewSession}
              />
              <DropdownMenu
                modal={false}
                onOpenChange={(open) => {
                  if (open) pending.current = null;
                }}
              >
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label="Projects and sessions"
                    title="Open project"
                    className="text-muted-foreground hover:bg-background hover:text-foreground focus-visible:ring-ring/60 absolute top-1/2 right-1 inline-flex h-11 w-11 shrink-0 -translate-y-1/2 items-center justify-center rounded-md transition-[color,background-color,opacity] outline-none focus-visible:ring-2 focus-visible:ring-inset md:h-6 md:w-6 md:opacity-0 md:group-hover:opacity-100 md:group-has-[:focus-visible]:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100 md:pointer-coarse:opacity-100"
                  >
                    <MoreHorizontal className="h-3.5 w-3.5" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="end"
                  className="w-56 rounded-lg"
                  onCloseAutoFocus={() => {
                    const fn = pending.current;
                    pending.current = null;
                    fn?.();
                  }}
                >
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    onSelect={defer(onOpenProject)}
                  >
                    <FolderOpen className="h-4 w-4" />
                    Open project
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
