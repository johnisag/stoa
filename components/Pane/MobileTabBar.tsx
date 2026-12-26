"use client";

import { useState, useRef, useCallback, useMemo, useEffect } from "react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Menu,
  MoreHorizontal,
  PenLine,
  ChevronLeft,
  ChevronRight,
  Terminal as TerminalIcon,
  FolderOpen,
  GitBranch,
  ChevronDown,
  Circle,
  ShieldAlert,
  Search,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { AutoApproveBadge } from "@/components/AutoApproveBadge";
import { VIEW_META } from "@/components/views/view-meta";
import { getSwitchableSessionOrder } from "@/lib/session-navigation";
import { getActiveBackend } from "@/lib/client/backend";
import type { Session } from "@/lib/db";
import type { Project } from "@/lib/projects";

type ViewMode = "terminal" | "files" | "git";

const VIEW_MODE_LABEL: Record<ViewMode, string> = {
  terminal: "Terminal",
  files: "Files",
  git: "Git",
};

/** 44 px icon button of the phone bar (contract R-ICON, touch size). */
const BAR_BUTTON =
  "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50";
/** Menu row: 44 px on a phone (contract R-MENU). */
const MENU_ITEM = "min-h-11 md:min-h-7 md:py-1";
/** Menu group label (contract R-MENU). */
const MENU_LABEL = "text-muted-foreground px-2 pt-2 pb-1 text-xs font-normal";

interface MobileTabBarProps {
  session: Session | null | undefined;
  sessions: Session[];
  projects: Project[];
  viewMode: ViewMode;
  /** Label of the active non-terminal view tab (e.g. "Files", "Tasks"). */
  activeViewLabel?: string;
  /** Whether a non-terminal view tab is active (offers Back to terminal). */
  isViewTabActive?: boolean;
  /** Switch this pane back to one of its terminal tabs (view tab Back button). */
  onBackToTerminal?: () => void;
  onMenuClick?: () => void;
  /** Opens the Tasks destination. */
  onTasksClick?: () => void;
  /** Opens the Projects destination. */
  onProjectsClick?: () => void;
  /** Opens the Search destination view. */
  onSearchClick?: () => void;
  /** Opens the Files destination view. */
  onFilesClick?: () => void;
  /** Opens the Git destination view. */
  onGitClick?: () => void;
  /** Opens the Quick switcher (sessions / code / output search) from the top
   * of the session menu — the touch route to Cmd/Ctrl+K. */
  onQuickSwitchClick?: () => void;
  /** Opens the full-screen prompt composer (sends straight to this terminal). */
  onComposeClick?: () => void;
  onViewModeChange: (mode: ViewMode) => void;
  onSelectSession?: (sessionId: string) => void;
}

export function MobileTabBar({
  session,
  sessions,
  projects,
  viewMode,
  activeViewLabel,
  isViewTabActive,
  onBackToTerminal,
  onMenuClick,
  onTasksClick,
  onProjectsClick,
  onSearchClick,
  onFilesClick,
  onGitClick,
  onQuickSwitchClick,
  onComposeClick,
  onViewModeChange,
  onSelectSession,
}: MobileTabBarProps) {
  // Shared sidebar order (worker sessions excluded) so More's Previous/Next, the
  // dropdown, the pane swipe, and Alt+arrows all switch in the same order.
  const order = useMemo(
    () => getSwitchableSessionOrder(sessions, projects),
    [sessions, projects]
  );
  const currentIndex = session ? order.indexOf(session.id) : -1;

  // Get project name for current session
  const projectName = session?.project_id
    ? projects.find((p) => p.id === session.project_id)?.name
    : null;
  const hasPrev = currentIndex > 0;
  const hasNext = currentIndex >= 0 && currentIndex < order.length - 1;

  // More > Go to: the surviving primary destinations, each shown only when
  // its callback is wired.
  const goToItems = [
    {
      id: "tasks",
      label: VIEW_META.tasks.label,
      icon: VIEW_META.tasks.Icon,
      onSelect: onTasksClick,
    },
    {
      id: "projects",
      label: VIEW_META.projects.label,
      icon: VIEW_META.projects.Icon,
      onSelect: onProjectsClick,
    },
    {
      id: "search",
      label: VIEW_META.search.label,
      icon: VIEW_META.search.Icon,
      onSelect: onSearchClick,
    },
    {
      id: "files",
      label: VIEW_META.files.label,
      icon: VIEW_META.files.Icon,
      onSelect: onFilesClick,
    },
    {
      id: "git",
      label: VIEW_META.git.label,
      icon: VIEW_META.git.Icon,
      onSelect: onGitClick,
    },
  ].filter((item): item is typeof item & { onSelect: () => void } =>
    Boolean(item.onSelect)
  );

  const hasGoTo = goToItems.length > 0;
  // The view switch needs a working directory, as today's toggle did.
  const showView = Boolean(session?.working_directory);

  // Debounce to prevent rapid clicking causing command interference
  const [isNavigating, setIsNavigating] = useState(false);
  const debounceRef = useRef<NodeJS.Timeout | null>(null);
  // Tracks mount state so the async getActiveBackend().then() below never
  // schedules a timer (or sets state) after the component has unmounted — the
  // fetch can still be in flight when we tear down.
  const mountedRef = useRef(true);

  const handleNavigate = useCallback(
    (sessionId: string) => {
      if (isNavigating || !onSelectSession) return;

      setIsNavigating(true);
      onSelectSession(sessionId);

      // Release the lock once the re-attach settles. pty re-attach is fast; tmux
      // needs its detach/attach ceremony, so keep the longer guard there.
      if (debounceRef.current) clearTimeout(debounceRef.current);
      void getActiveBackend().then((backend) => {
        if (!mountedRef.current) return;
        const delay = backend === "pty" ? 150 : 500;
        debounceRef.current = setTimeout(() => setIsNavigating(false), delay);
      });
    },
    [isNavigating, onSelectSession]
  );

  // Mark unmounted and clear any pending debounce on unmount so we never fire
  // setIsNavigating on an unmounted component (and don't leak the timer
  // mid-navigation).
  useEffect(
    () => () => {
      mountedRef.current = false;
      if (debounceRef.current) clearTimeout(debounceRef.current);
    },
    []
  );

  // Run from a menu item's onSelect. No preventDefault: that would keep the
  // menu open.
  const handlePrev = () => {
    if (hasPrev && !isNavigating) handleNavigate(order[currentIndex - 1]);
  };
  const handleNext = () => {
    if (hasNext && !isNavigating) handleNavigate(order[currentIndex + 1]);
  };

  // One 48px row of at most five 44px controls (drawer, session picker, shield
  // when on, Compose or Back to terminal, More), so it fits a 360px phone.
  // Everything else lives in More.
  return (
    <div
      className="bg-background flex h-12 items-center gap-1 border-b px-1.5"
      // Keep taps and swipes on the bar, and on its portaled menus (whose React
      // events bubble up through here), from reaching anything above the bar.
      onClick={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onTouchEnd={(e) => e.stopPropagation()}
    >
      {/* Menu button */}
      {onMenuClick && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onMenuClick();
          }}
          aria-label="Open sessions sidebar"
          className={BAR_BUTTON}
        >
          <Menu className="h-4 w-4" />
        </button>
      )}

      {/* Session picker: the phone's tab strip. */}
      <DropdownMenu modal={false}>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            className="hover:bg-sidebar-accent/60 focus-visible:ring-ring/60 flex h-11 min-w-0 flex-1 items-center justify-center gap-1 rounded-md px-2 outline-none focus-visible:ring-2"
          >
            <span className="truncate text-sm font-medium">
              {activeViewLabel ?? session?.name ?? "No session"}
              {!activeViewLabel && projectName && (
                <span className="text-muted-foreground font-normal">
                  {" "}
                  [{projectName}]
                </span>
              )}
            </span>
            <ChevronDown className="text-muted-foreground h-3 w-3 shrink-0" />
          </button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="center"
          className="max-h-[300px] max-w-[calc(100vw-1rem)] min-w-[200px] overflow-y-auto rounded-lg"
        >
          {onQuickSwitchClick && (
            <>
              <DropdownMenuItem
                className={MENU_ITEM}
                onSelect={() => onQuickSwitchClick()}
              >
                <Search className="h-4 w-4" />
                Search sessions, code &amp; output
              </DropdownMenuItem>
              {order.length > 0 && <DropdownMenuSeparator />}
            </>
          )}
          {order.map((id) => {
            const s = sessions.find((x) => x.id === id);
            if (!s) return null;
            const sessionProject = s.project_id
              ? projects.find((p) => p.id === s.project_id)
              : null;
            const isActive = s.id === session?.id;

            return (
              <DropdownMenuItem
                key={s.id}
                onSelect={() => onSelectSession?.(s.id)}
                className={cn(MENU_ITEM, isActive && "bg-sidebar-accent")}
              >
                {/* size-*, not h-* w-*: the item forces size-4 on any svg
                    whose class has no size- token. */}
                <Circle
                  className={cn(
                    "size-2",
                    isActive
                      ? "fill-foreground text-foreground"
                      : "text-muted-foreground"
                  )}
                />
                <span className="flex-1 truncate">{s.name}</span>
                {Boolean(s.auto_approve) && (
                  // On a phone this dropdown is the primary session list, so flag
                  // YOLO sessions here too (plain icon — no button in a menuitem).
                  <ShieldAlert
                    className="text-status-error size-3 shrink-0"
                    aria-label="Auto-approve on"
                  />
                )}
                {sessionProject && (
                  <span className="text-muted-foreground text-xs">
                    [{sessionProject.name}]
                  </span>
                )}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuContent>
      </DropdownMenu>

      {/* Danger signal when this session auto-approves all tool calls (icon-only
          here — the bar is cramped; auto_approve is a SQLite 0/1, so coerce). */}
      {session && !isViewTabActive && Boolean(session.auto_approve) && (
        <AutoApproveBadge label={false} />
      )}

      {/* Compose — a roomy full-screen prompt that sends straight to the active
          terminal, far easier than typing a long prompt into the xterm on a phone.
          Off the terminal view or on a view tab, the same slot is the way back. */}
      {viewMode !== "terminal" || isViewTabActive ? (
        <button
          type="button"
          aria-label="Back to terminal"
          className={BAR_BUTTON}
          onClick={(e) => {
            e.stopPropagation();
            onBackToTerminal?.();
            onViewModeChange("terminal");
          }}
        >
          <TerminalIcon className="h-4 w-4" />
        </button>
      ) : (
        onComposeClick && (
          <button
            type="button"
            aria-label="Compose prompt"
            className={BAR_BUTTON}
            onClick={(e) => {
              e.stopPropagation();
              onComposeClick();
            }}
          >
            <PenLine className="h-4 w-4" />
          </button>
        )
      )}

      {/* More: views, Previous/Next, session controls and the surviving
          primary destinations. Only rendered when it has something to hold. */}
      {(session || hasGoTo) && (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label="More" className={BAR_BUTTON}>
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          {/* Items run directly in onSelect: none opens a dialog, so nothing
              has to wait for the menu to close and hand focus back to More. */}
          <DropdownMenuContent align="end" className="w-56 rounded-lg">
            {showView && (
              <DropdownMenuGroup aria-label="View">
                <DropdownMenuLabel className={MENU_LABEL}>
                  View
                </DropdownMenuLabel>
                <DropdownMenuRadioGroup
                  value={viewMode}
                  onValueChange={(value) => onViewModeChange(value as ViewMode)}
                >
                  <DropdownMenuRadioItem value="terminal" className={MENU_ITEM}>
                    <TerminalIcon className="h-4 w-4" />
                    {VIEW_MODE_LABEL.terminal}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="files" className={MENU_ITEM}>
                    <FolderOpen className="h-4 w-4" />
                    {VIEW_MODE_LABEL.files}
                  </DropdownMenuRadioItem>
                  <DropdownMenuRadioItem value="git" className={MENU_ITEM}>
                    <GitBranch className="h-4 w-4" />
                    {VIEW_MODE_LABEL.git}
                  </DropdownMenuRadioItem>
                </DropdownMenuRadioGroup>
              </DropdownMenuGroup>
            )}

            {session && (
              <>
                {showView && <DropdownMenuSeparator />}
                <DropdownMenuGroup aria-label="Session">
                  <DropdownMenuLabel className={MENU_LABEL}>
                    Session
                  </DropdownMenuLabel>
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    disabled={!hasPrev || isNavigating}
                    onSelect={handlePrev}
                  >
                    <ChevronLeft className="h-4 w-4" />
                    Previous session
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className={MENU_ITEM}
                    disabled={!hasNext || isNavigating}
                    onSelect={handleNext}
                  >
                    <ChevronRight className="h-4 w-4" />
                    Next session
                  </DropdownMenuItem>
                </DropdownMenuGroup>
              </>
            )}

            {hasGoTo && (
              <>
                {(session || showView) && <DropdownMenuSeparator />}
                <DropdownMenuGroup aria-label="Go to">
                  <DropdownMenuLabel className={MENU_LABEL}>
                    Go to
                  </DropdownMenuLabel>
                  {goToItems.map((item) => {
                    const Icon = item.icon;
                    return (
                      <DropdownMenuItem
                        key={item.id}
                        className={MENU_ITEM}
                        onSelect={() => item.onSelect()}
                      >
                        <Icon className="h-4 w-4" />
                        {item.label}
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuGroup>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
