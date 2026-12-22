"use client";

import { useRef } from "react";
import {
  CalendarClock,
  Columns3,
  FolderKanban,
  FolderOpen,
  FolderPlus,
  GitBranch,
  MessageSquarePlus,
  MoreHorizontal,
  PanelLeftClose,
  Plus,
  Search,
  Sparkles,
  Trash2,
  Workflow,
  type LucideIcon,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { formatChord, isMacPlatform } from "@/lib/keybindings";

export interface SidebarTopProps {
  onCollapse?: () => void;
  collapseLabel?: string;
  /** Start a new My Stoa conversation (the primary action, V3 §3.2). */
  onNewConversation?: () => void;
  onQuickSwitch?: () => void;
  /** My Stoa (view id "ask"). */
  onOpenAsk?: () => void;
  onOpenTasks?: () => void;
  onOpenWorkflows?: () => void;
  /** The Runs destination (the Fleet Board view). */
  onOpenRuns?: () => void;
  onOpenProjects?: () => void;
  onNewSession?: () => void;
  onNewProject: () => void;
  onOpenProject: () => void;
  onCloneFromGithub: () => void;
  onKillAll: () => void;
}

// R-ACTION (contract 2.2): one row, 32 px on desktop, 44 px on phones.
// group-hover: New session keeps its fill while the pointer is on its menu
// trigger, a sibling; no other row sits in a group.
const ROW =
  "text-foreground hover:bg-sidebar-accent/60 group-hover:bg-sidebar-accent/60 focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent flex h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset md:h-8";

// Menu item (R-MENU): 28 px on desktop, 44 px on phones.
const MENU_ITEM = "min-h-11 md:min-h-7 md:py-1";

// The Sessions section header (V3 §3.2): sessions stay grouped by project,
// below the primary destinations.
const SECTION_LABEL =
  "text-muted-foreground px-2 pt-2 pb-1 text-xs font-medium tracking-wide uppercase";

function ActionRow({
  icon: Icon,
  label,
  hint,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  hint?: string;
  onClick: () => void;
}) {
  return (
    <button type="button" onClick={onClick} className={ROW}>
      <Icon className="text-muted-foreground h-4 w-4 shrink-0" />
      {label}
      {hint && (
        <span
          aria-hidden="true"
          className="text-muted-foreground ml-auto hidden text-xs md:inline"
        >
          {hint}
        </span>
      )}
    </button>
  );
}

/**
 * The top of the sidebar (V3 §3.2): the wordmark with the collapse button, the
 * primary destinations (New conversation, Search, My Stoa, Tasks, Workflows,
 * Runs, Projects), then the Sessions section, led by the New session row with
 * its "Projects and sessions" menu. A row whose handler is missing is not
 * rendered.
 */
export function SidebarTop({
  onCollapse,
  collapseLabel = "Collapse sidebar",
  onNewConversation,
  onQuickSwitch,
  onOpenAsk,
  onOpenTasks,
  onOpenWorkflows,
  onOpenRuns,
  onOpenProjects,
  onNewSession,
  onNewProject,
  onOpenProject,
  onCloneFromGithub,
  onKillAll,
}: SidebarTopProps) {
  // R-DEFER: an item only records its action. It runs once the menu has closed,
  // so Radix's late focus return to the trigger cannot pull focus out of the
  // dialog the action opens.
  const pending = useRef<(() => void) | null>(null);
  const defer = (fn: () => void) => () => {
    pending.current = fn;
  };
  // The views render only after hydration, so reading the platform here is safe.
  const isMac = isMacPlatform();

  return (
    <div className="shrink-0">
      {/* R-HEADER */}
      <div className="flex h-11 shrink-0 items-center justify-between border-b pr-1.5 pl-3.5">
        <span className="text-[15px] font-bold tracking-[-0.01em]">Stoa</span>
        {/* data-sidebar-toggle: DesktopView moves focus between this button
            and the rail's Expand button (contract 3.6). */}
        {onCollapse && (
          <Tooltip>
            <TooltipTrigger asChild>
              <button
                type="button"
                aria-label={collapseLabel}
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

      {/* Primary destinations (V3 §3.1/3.2). */}
      <div className="flex flex-col gap-px px-1.5 py-1.5">
        {onNewConversation && (
          <ActionRow
            icon={MessageSquarePlus}
            label="New conversation"
            onClick={onNewConversation}
          />
        )}
        {onQuickSwitch && (
          <ActionRow
            icon={Search}
            label="Search"
            hint={formatChord("mod+k", isMac)}
            onClick={onQuickSwitch}
          />
        )}
        {onOpenAsk && (
          <ActionRow icon={Sparkles} label="My Stoa" onClick={onOpenAsk} />
        )}
        {onOpenTasks && (
          <ActionRow icon={CalendarClock} label="Tasks" onClick={onOpenTasks} />
        )}
        {onOpenWorkflows && (
          <ActionRow
            icon={Workflow}
            label="Workflows"
            onClick={onOpenWorkflows}
          />
        )}
        {onOpenRuns && (
          <ActionRow icon={Columns3} label="Runs" onClick={onOpenRuns} />
        )}
        {onOpenProjects && (
          <ActionRow
            icon={FolderKanban}
            label="Projects"
            onClick={onOpenProjects}
          />
        )}
      </div>

      {/* Sessions section (V3 §3.2): still grouped by project below, and led
          by the New session row with its "Projects and sessions" menu. */}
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
              {/* "Projects and sessions": a sibling of the row button, never
                  inside it. Revealed on hover and focus without moving the row.
                  Its title is plain, not a Tooltip: a TooltipTrigger's data-state
                  would override the menu's and break data-[state=open]. */}
              <DropdownMenu
                modal={false}
                onOpenChange={(open) => {
                  // Reopened during the close animation, the first close never
                  // runs its action; drop it so a later Escape runs nothing.
                  if (open) pending.current = null;
                }}
              >
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label="Projects and sessions"
                    title="New project, open project, clone, kill all"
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
                    fn?.(); // runs just before Radix focuses the trigger. Do NOT call preventDefault.
                  }}
                >
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    onSelect={defer(onNewProject)}
                  >
                    <FolderPlus className="h-4 w-4" />
                    New project
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    onSelect={defer(onOpenProject)}
                  >
                    <FolderOpen className="h-4 w-4" />
                    Open project
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    onSelect={defer(onCloneFromGithub)}
                  >
                    <GitBranch className="h-4 w-4" />
                    Clone from GitHub
                  </DropdownMenuItem>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem
                    variant="destructive"
                    className={MENU_ITEM}
                    onSelect={defer(onKillAll)}
                  >
                    <Trash2 className="h-4 w-4" />
                    Kill all sessions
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
