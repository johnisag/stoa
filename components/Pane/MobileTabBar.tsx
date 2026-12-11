"use client";

import { useState, useRef, useCallback, useMemo, useEffect } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Menu,
  Boxes,
  PenLine,
  ChevronLeft,
  ChevronRight,
  Terminal as TerminalIcon,
  FolderOpen,
  GitBranch,
  Users,
  ChevronDown,
  Circle,
  ShieldAlert,
} from "lucide-react";
import { cn } from "@/lib/utils";
import {
  CountBadge,
  FLEET_NAV,
  fleetNavEntry,
} from "@/components/nav/fleet-nav";
import { useAttentionCount } from "@/data/verdict-inbox/useAttentionCount";
import { ContextMeter } from "@/components/ContextMeter";
import { AutoApproveBadge } from "@/components/AutoApproveBadge";
import { getSwitchableSessionOrder } from "@/lib/session-navigation";
import { getActiveBackend } from "@/lib/client/backend";
import type { Session, Project } from "@/lib/db";
import type { LucideIcon } from "lucide-react";

type ViewMode = "terminal" | "files" | "git" | "workers";

const QuickSwitchIcon = fleetNavEntry("quick-switch").icon;

const VIEW_MODE_LABEL: Record<ViewMode, string> = {
  terminal: "Terminal",
  files: "Files",
  git: "Git",
  workers: "Workers",
};

interface ViewModeButtonProps {
  mode: ViewMode;
  currentMode: ViewMode;
  icon: LucideIcon;
  onClick: (mode: ViewMode) => void;
  badge?: React.ReactNode;
}

function ViewModeButton({
  mode,
  currentMode,
  icon: Icon,
  onClick,
  badge,
}: ViewModeButtonProps) {
  return (
    <button
      type="button"
      aria-label={VIEW_MODE_LABEL[mode]}
      aria-pressed={currentMode === mode}
      onClick={(e) => {
        e.stopPropagation();
        onClick(mode);
      }}
      className={cn(
        "rounded p-1.5 transition-colors",
        badge && "flex items-center gap-0.5",
        currentMode === mode
          ? "bg-secondary text-foreground"
          : "text-muted-foreground"
      )}
    >
      <Icon className="h-4 w-4" />
      {badge}
    </button>
  );
}

interface MobileTabBarProps {
  session: Session | null | undefined;
  sessions: Session[];
  projects: Project[];
  viewMode: ViewMode;
  isConductor: boolean;
  workerCount: number;
  onMenuClick?: () => void;
  /** Opens the Dispatch control plane (GitHub issues → agent fleet). */
  onDispatchClick?: () => void;
  /** Opens the Workflows view (run a multi-step agent pipeline from a template). */
  onWorkflowsClick?: () => void;
  /** Opens the Verdict Inbox (the fleet review queue). */
  onVerdictInboxClick?: () => void;
  /** Opens the Fleet Board (the fleet by lifecycle stage). */
  onFleetBoardClick?: () => void;
  /** Opens Fleet Management (plan and maintain agent fleets). */
  onFleetManagementClick?: () => void;
  /** Opens the Live Wall (read-only grid of agent terminals). */
  onLiveWallClick?: () => void;
  /** Opens the Agent Monitor (per-session telemetry). */
  onAgentMonitorClick?: () => void;
  /** Opens Insight (analytics over the audit ledger). */
  onInsightClick?: () => void;
  /** Opens Activity (the raw audit-event timeline). */
  onActivityClick?: () => void;
  /** Opens the Ask Stoa chatbox. */
  onAskStoaClick?: () => void;
  /** Opens the Quick switcher (sessions / code / output search) — the only
   * touch route to it, since Cmd/Ctrl+K needs a hardware keyboard. */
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
  isConductor,
  workerCount,
  onMenuClick,
  onDispatchClick,
  onWorkflowsClick,
  onVerdictInboxClick,
  onFleetBoardClick,
  onFleetManagementClick,
  onLiveWallClick,
  onAgentMonitorClick,
  onInsightClick,
  onActivityClick,
  onAskStoaClick,
  onQuickSwitchClick,
  onComposeClick,
  onViewModeChange,
  onSelectSession,
}: MobileTabBarProps) {
  // Shared sidebar order (worker sessions excluded) so the chevrons, the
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

  // Fleet destinations in the shared FLEET_NAV order (same labels/icons as the
  // desktop header), each shown only when its callback is wired.
  const fleetHandlers: Partial<Record<string, () => void>> = {
    insight: onInsightClick,
    dispatch: onDispatchClick,
    workflows: onWorkflowsClick,
    "verdict-inbox": onVerdictInboxClick,
    "fleet-board": onFleetBoardClick,
    "fleet-management": onFleetManagementClick,
    "live-wall": onLiveWallClick,
    "agent-monitor": onAgentMonitorClick,
    activity: onActivityClick,
    "ask-stoa": onAskStoaClick,
  };
  const fleetItems = FLEET_NAV.filter((entry) => fleetHandlers[entry.id]);

  // Any destination wired? Gates the single "Fleet" launcher so the bar stays
  // empty-handed when none of the callbacks are supplied (e.g. desktop).
  const hasFleetNav = fleetItems.length > 0 || !!onQuickSwitchClick;

  // Ambient "needs me" count on the Fleet launcher — the only always-visible nav
  // on this mobile-first surface, so the signal belongs here too (shares the
  // header's 30s poll). Only run it when the launcher actually renders.
  const attentionCount = useAttentionCount(!!hasFleetNav);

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

  const handlePrev = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (hasPrev && !isNavigating) {
      handleNavigate(order[currentIndex - 1]);
    }
  };

  const handleNext = (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (hasNext && !isNavigating) {
      handleNavigate(order[currentIndex + 1]);
    }
  };

  return (
    <div
      className="bg-muted flex items-center gap-1 px-2 py-1.5"
      onClick={(e) => e.stopPropagation()}
      onTouchStart={(e) => e.stopPropagation()}
      onTouchEnd={(e) => e.stopPropagation()}
    >
      {/* Menu button */}
      {onMenuClick && (
        <Button
          variant="ghost"
          size="icon-sm"
          onClick={(e) => {
            e.stopPropagation();
            onMenuClick();
          }}
          aria-label="Open sidebar"
          className="h-8 w-8 shrink-0"
        >
          <Menu className="h-4 w-4" />
        </Button>
      )}

      {/* Fleet launcher — one button folding Quick switch and every fleet
          destination (from FLEET_NAV) into a single labeled dropdown. This
          replaces the former separate Dispatch + Workflows buttons: it makes the
          two buried review surfaces (Verdict Inbox, Fleet Board) reachable in
          ≤2 taps WITHOUT adding net always-on buttons — two fixed buttons become
          one — which hands the min-w-0 session name back its width. */}
      {hasFleetNav && (
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={
                attentionCount > 0
                  ? `Fleet — ${attentionCount} ${attentionCount === 1 ? "needs" : "need"} you`
                  : "Fleet"
              }
              onClick={(e) => e.stopPropagation()}
              className="relative h-8 w-8 shrink-0"
            >
              <Boxes className="h-4 w-4" />
              {attentionCount > 0 && <CountBadge count={attentionCount} />}
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="min-w-[200px]">
            {onQuickSwitchClick && (
              <>
                <DropdownMenuItem onSelect={() => onQuickSwitchClick()}>
                  <QuickSwitchIcon className="mr-2 h-4 w-4" />
                  Quick switch
                </DropdownMenuItem>
                {fleetItems.length > 0 && <DropdownMenuSeparator />}
              </>
            )}
            {fleetItems.map((entry) => {
              const Icon = entry.icon;
              return (
                <DropdownMenuItem
                  key={entry.id}
                  onSelect={() => fleetHandlers[entry.id]?.()}
                >
                  <Icon className="mr-2 h-4 w-4" />
                  {entry.label}
                  {entry.id === "verdict-inbox" && attentionCount > 0 && (
                    <span className="ml-auto rounded-full bg-amber-500/15 px-1.5 text-[10px] font-medium text-amber-600 dark:text-amber-400">
                      {attentionCount > 9 ? "9+" : attentionCount}
                    </span>
                  )}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      )}

      {/* Compose — a roomy full-screen prompt that sends straight to the active
          terminal, far easier than typing a long prompt into the xterm on a phone. */}
      {onComposeClick && (
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Compose prompt"
          onClick={(e) => {
            e.stopPropagation();
            onComposeClick();
          }}
          className="h-8 w-8 shrink-0"
        >
          <PenLine className="h-4 w-4" />
        </Button>
      )}

      {/* Session/Tab navigation */}
      <div className="flex min-w-0 flex-1 items-center gap-1">
        <button
          type="button"
          onClick={handlePrev}
          onTouchEnd={(e) => e.stopPropagation()}
          disabled={!hasPrev || isNavigating}
          aria-label="Previous session"
          className="hover:bg-accent flex h-8 w-8 shrink-0 items-center justify-center rounded-md disabled:pointer-events-none disabled:opacity-50"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>

        {/* Session selector dropdown */}
        <DropdownMenu modal={false}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className="hover:bg-accent active:bg-accent flex min-w-0 flex-1 items-center justify-center gap-1 rounded-md px-2 py-1"
            >
              <span className="truncate text-sm font-medium">
                {session?.name || "No session"}
                {projectName && projectName !== "Uncategorized" && (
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
            className="max-h-[300px] min-w-[200px] overflow-y-auto"
          >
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
                  className={cn(
                    "flex items-center gap-2",
                    isActive && "bg-accent"
                  )}
                >
                  <Circle
                    className={cn(
                      "h-2 w-2",
                      isActive
                        ? "fill-primary text-primary"
                        : "text-muted-foreground"
                    )}
                  />
                  <span className="flex-1 truncate">{s.name}</span>
                  {Boolean(s.auto_approve) && (
                    // On a phone this dropdown is the primary session list, so flag
                    // YOLO sessions here too (plain icon — no button in a menuitem).
                    <ShieldAlert
                      className="text-destructive h-3 w-3 shrink-0"
                      aria-label="Auto-approve on"
                    />
                  )}
                  {sessionProject &&
                    sessionProject.name !== "Uncategorized" && (
                      <span className="text-muted-foreground text-xs">
                        [{sessionProject.name}]
                      </span>
                    )}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuContent>
        </DropdownMenu>

        <button
          type="button"
          onClick={handleNext}
          onTouchEnd={(e) => e.stopPropagation()}
          disabled={!hasNext || isNavigating}
          aria-label="Next session"
          className="hover:bg-accent flex h-8 w-8 shrink-0 items-center justify-center rounded-md disabled:pointer-events-none disabled:opacity-50"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>

      {/* Live context-window meter for this session (Claude-only; self-hides). */}
      {session && <ContextMeter sessionId={session.id} />}

      {/* Danger signal when this session auto-approves all tool calls (icon-only
          here — the bar is cramped; auto_approve is a SQLite 0/1, so coerce). */}
      {session && Boolean(session.auto_approve) && (
        <AutoApproveBadge label={false} />
      )}

      {/* View mode toggle */}
      {session?.working_directory && (
        <div className="bg-accent/50 flex shrink-0 items-center rounded-md p-0.5">
          <ViewModeButton
            mode="terminal"
            currentMode={viewMode}
            icon={TerminalIcon}
            onClick={onViewModeChange}
          />
          <ViewModeButton
            mode="files"
            currentMode={viewMode}
            icon={FolderOpen}
            onClick={onViewModeChange}
          />
          <ViewModeButton
            mode="git"
            currentMode={viewMode}
            icon={GitBranch}
            onClick={onViewModeChange}
          />
          {isConductor && (
            <ViewModeButton
              mode="workers"
              currentMode={viewMode}
              icon={Users}
              onClick={onViewModeChange}
              badge={
                <span className="bg-primary/20 text-primary rounded px-1 text-[10px]">
                  {workerCount}
                </span>
              }
            />
          )}
        </div>
      )}
    </div>
  );
}
