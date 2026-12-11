"use client";

import { memo, useState, useRef, useEffect } from "react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { copyText } from "@/lib/clipboard";
import { sessionDeepLinkPath } from "@/lib/session-deep-link";
import { useTick30s } from "@/hooks/useSharedTicker";
import {
  GitFork,
  GitBranch,
  GitPullRequest,
  Circle,
  AlertCircle,
  Loader2,
  MoreHorizontal,
  FolderInput,
  Trash2,
  ClipboardCopy,
  Pencil,
  Sparkles,
  ScrollText,
  Square,
  CheckSquare,
  ExternalLink,
  Download,
  GitCompare,
  History,
  ListPlus,
  Zap,
  TriangleAlert,
  Bell,
  BellOff,
  Monitor,
  Link2,
} from "lucide-react";
import { Button } from "./ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./ui/dropdown-menu";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "./ui/context-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "./ui/tooltip";
import { AutoApproveBadge } from "./AutoApproveBadge";
import { SessionQuickActions } from "./SessionQuickActions";
import { SessionDiffModal } from "./SessionDiffModal";
import { PreviewPanel } from "./PreviewPanel";
import { previewUrlFromPorts } from "@/lib/preview";
import { SnapshotTimeline } from "./SnapshotTimeline";
import { PromptQueueModal } from "./PromptQueueModal";
import { SessionSummaryModal } from "./SessionSummaryModal";
import { AutoModeDialog } from "./AutoModeDialog";
import { PROVIDER_MAP } from "@/lib/providers/registry";
import { cardActionsForStatus } from "@/lib/notification-actions";
import { useSessionMute } from "@/hooks/useSessionMute";
import type { Session, Group } from "@/lib/db";
import type { ProjectWithDevServers } from "@/lib/projects";

type TmuxStatus = "idle" | "running" | "waiting" | "error" | "dead";

interface SessionCardProps {
  session: Session;
  isActive?: boolean;
  isSummarizing?: boolean;
  tmuxStatus?: TmuxStatus;
  /** True when an actual prompt is on screen (vs a finished turn that also reads
   * "waiting") — drives the "needs input" vs "ready" notification wording, and
   * re-arms the Stop quick action when a prompt appears. */
  hasPrompt?: boolean;
  /** Last rendered terminal line — a live one-line preview for running/waiting
   * agents. A primitive string so React.memo only repaints when it changes. */
  lastLine?: string;
  /** Provider rate-limit state, passed as PRIMITIVES (not an object) so the card's
   * React.memo still skips unchanged repaints: whether it's limited + the epoch-ms
   * reset (or null when the provider didn't state one). */
  rateLimited?: boolean;
  rateLimitResetAt?: number | null;
  /** #19 outcome-based verify badge — the last turn-boundary verify verdict
   * (running/pass/fail/error) plus a short failing-output head for the tooltip.
   * Primitives so React.memo still skips unchanged repaints. Absent = no badge
   * (no verify command configured, or no turn verified yet). */
  verifyStatus?: string | null;
  verifyOutput?: string | null;
  verifyRanAt?: string | null;
  /** #21 budget badge — stage vs the session's budget cap ("warn80"/"cap") and
   * whether the tick parked it. Primitives for React.memo. */
  budgetStage?: string;
  budgetParked?: boolean;
  /** How many sessions (this one included, so always ≥2 when set) share this
   * session's working_directory — they edit the same files on the same branch and
   * can clobber each other. Undefined/0/1 = isolated (worktree or lone) = no badge.
   * A primitive so the card's React.memo still skips unchanged repaints. */
  conflictCount?: number;
  groups?: Group[];
  projects?: ProjectWithDevServers[];
  // Selection props
  isSelected?: boolean;
  isInSelectMode?: boolean;
  // Callbacks are id-threaded (the card passes its own session.id) so callers
  // can hand down the same stable function reference for every card instead of
  // minting a fresh `() => fn(session.id)` closure per row. That stability is
  // what lets React.memo (below) skip re-rendering unchanged cards when the
  // status/sessions polls refresh the list.
  onToggleSelect?: (id: string, shiftKey: boolean) => void;
  // Navigation
  onSelect?: (id: string) => void;
  onOpenInTab?: (id: string) => void;
  onMove?: (id: string, groupPath: string) => void;
  onMoveToProject?: (id: string, projectId: string) => void;
  onFork?: (id: string) => void;
  onSummarize?: (id: string) => void;
  onDelete?: (id: string) => void;
  onRename?: (id: string, newName: string) => void;
  onCreatePR?: (id: string) => void;
}

// Module-level stable empty arrays for the optional list props. Using a fresh
// `[]` default per render would defeat React.memo's shallow prop compare for
// any card not passed groups/projects (e.g. worker rows).
const EMPTY_GROUPS: Group[] = [];
const EMPTY_PROJECTS: ProjectWithDevServers[] = [];

// Per-agent tint for the worker badge, so two workers with the SAME task name
// (e.g. both "Review …") are distinguishable in the sidebar.
const AGENT_BADGE: Record<string, string> = {
  claude: "bg-amber-500/15 text-amber-600 dark:text-amber-400",
  codex: "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
  hermes: "bg-violet-500/15 text-violet-600 dark:text-violet-400",
};

const statusConfig: Record<
  TmuxStatus,
  { color: string; label: string; icon: React.ReactNode }
> = {
  idle: {
    color: "text-muted-foreground",
    label: "idle",
    icon: <Circle className="h-2 w-2 fill-current" />,
  },
  running: {
    color: "text-blue-500",
    label: "running",
    icon: <Loader2 className="h-3 w-3 animate-spin" />,
  },
  waiting: {
    color: "text-yellow-500 animate-pulse",
    label: "waiting",
    icon: <AlertCircle className="h-3 w-3" />,
  },
  error: {
    color: "text-red-500",
    label: "error",
    icon: <Circle className="h-2 w-2 fill-current" />,
  },
  dead: {
    color: "text-muted-foreground/50",
    label: "stopped",
    icon: <Circle className="h-2 w-2" />,
  },
};

function SessionCardComponent({
  session,
  isActive,
  isSummarizing,
  tmuxStatus,
  hasPrompt,
  lastLine,
  rateLimited,
  rateLimitResetAt,
  verifyStatus,
  verifyOutput,
  verifyRanAt,
  budgetStage,
  budgetParked,
  conflictCount,
  groups = EMPTY_GROUPS,
  projects = EMPTY_PROJECTS,
  isSelected,
  isInSelectMode,
  onToggleSelect,
  onSelect,
  onOpenInTab,
  onMove,
  onMoveToProject,
  onFork,
  onSummarize,
  onDelete,
  onRename,
  onCreatePR,
}: SessionCardProps) {
  const status = tmuxStatus || "dead";
  const config = statusConfig[status];
  // Worker sessions share their task as a name; show which agent runs each.
  const isWorker = !!session.conductor_session_id;
  // Quick-action buttons take the row's right edge for actionable statuses; drop
  // the (lower-value) timestamp then so the row doesn't crowd on a phone.
  const hasQuickActions =
    !isInSelectMode && cardActionsForStatus(status).length > 0;
  // Live one-line preview of what the agent is doing/saying — only while it's
  // active (running/waiting), so idle/dead cards stay a clean single line.
  const preview = lastLine?.trim();
  const showPreview =
    !!preview &&
    !isInSelectMode &&
    (status === "running" || status === "waiting");
  const [isEditing, setIsEditing] = useState(false);
  const [editName, setEditName] = useState(session.name);
  const [menuOpen, setMenuOpen] = useState(false);
  const [showDiff, setShowDiff] = useState(false);
  const [showLivePreview, setShowLivePreview] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showQueue, setShowQueue] = useState(false);
  const [showSummary, setShowSummary] = useState(false);
  const [showAuto, setShowAuto] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const justStartedEditingRef = useRef(false);
  // #52 per-session mute: a muted session sends no closed-tab push (the SW reads
  // the mute list from IndexedDB). Self-contained (no prop threading) — the mute
  // list is a per-device client concern.
  const { muted, toggle: toggleMute } = useSessionMute(session.id);

  // #28 live preview: derive a candidate dev-server URL from the session's
  // project's FIRST configured port. Null (no configured port) hides the Preview
  // affordance rather than opening a dead frame.
  const previewUrl = previewUrlFromPorts(
    projects
      .find((p) => p.id === session.project_id)
      ?.devServers.map((d) => d.port) ?? []
  );

  const handleMenuOpenChange = (open: boolean) => {
    setMenuOpen(open);
  };

  useEffect(() => {
    if (isEditing && inputRef.current) {
      const input = inputRef.current;
      // Mark that we just started editing to ignore immediate blur
      justStartedEditingRef.current = true;
      // Small timeout to ensure input is fully mounted
      setTimeout(() => {
        input.focus();
        input.select();
        // Clear the flag after focus is established
        setTimeout(() => {
          justStartedEditingRef.current = false;
        }, 100);
      }, 0);
    }
  }, [isEditing]);

  const handleRename = () => {
    // Ignore blur events that happen immediately after starting to edit
    if (justStartedEditingRef.current) return;

    if (editName.trim() && editName !== session.name && onRename) {
      onRename(session.id, editName.trim());
    }
    setIsEditing(false);
  };

  // Download the conversation transcript. A hidden-anchor click uses the
  // browser's native download flow (the route sets Content-Disposition) with no
  // blank-tab flash that window.open(..., "_blank") would cause.
  const exportConversation = (format: "md" | "json") => {
    const a = document.createElement("a");
    a.href = `/api/sessions/${session.id}/export?format=${format}`;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  // Copy the agent's LAST reply as its own markdown (from the transcript JSONL),
  // not the mouse-selected, hard-wrapped terminal text. Claude-only — the route
  // returns a clear error for other agents, which we surface as a toast.
  const [copyingReply, setCopyingReply] = useState(false);
  const copyLastReply = async () => {
    setCopyingReply(true);
    try {
      const res = await fetch(`/api/sessions/${session.id}/last-reply`);
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Couldn't read the reply");
      // copyText falls back to execCommand for non-HTTPS LAN access (a phone
      // over http), where navigator.clipboard is undefined.
      const ok = await copyText(data.reply ?? "");
      if (!ok) throw new Error("Couldn't copy to the clipboard");
      toast.success("Copied");
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setCopyingReply(false);
    }
  };

  // Copy a deep link that opens Stoa focused on this session (?session=<id>).
  // Works on any origin (localhost, LAN IP, Tailscale) — built from window.origin.
  const copyDeepLink = async () => {
    try {
      const path = sessionDeepLinkPath(session.id);
      const url = `${window.location.origin}${path}`;
      const ok = await copyText(url);
      if (!ok) throw new Error("Couldn't copy to the clipboard");
      toast.success("Deep link copied");
    } catch (e) {
      toast.error((e as Error).message);
    }
  };

  // Handle card click - coordinates selection with navigation
  const handleCardClick = (e: React.MouseEvent) => {
    if (isEditing) return;

    // If in select mode (any items selected), any click toggles selection
    if (isInSelectMode && onToggleSelect) {
      e.preventDefault();
      e.stopPropagation();
      onToggleSelect(session.id, e.shiftKey);
      return;
    }

    // Not in select mode - shift+click starts selection
    if (e.shiftKey && onToggleSelect) {
      e.preventDefault();
      e.stopPropagation();
      onToggleSelect(session.id, false);
      return;
    }

    // Normal click - navigate to session
    onSelect?.(session.id);
  };

  // Handle checkbox click
  const handleCheckboxClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    onToggleSelect?.(session.id, e.shiftKey);
  };

  // Shared menu items renderer for both context menu and dropdown
  const renderMenuItems = (isContextMenu: boolean) => {
    const MenuItem = isContextMenu ? ContextMenuItem : DropdownMenuItem;
    const MenuSeparator = isContextMenu
      ? ContextMenuSeparator
      : DropdownMenuSeparator;
    const MenuSub = isContextMenu ? ContextMenuSub : DropdownMenuSub;
    const MenuSubTrigger = isContextMenu
      ? ContextMenuSubTrigger
      : DropdownMenuSubTrigger;
    const MenuSubContent = isContextMenu
      ? ContextMenuSubContent
      : DropdownMenuSubContent;

    return (
      <>
        {/* Branch info for worktree sessions */}
        {session.branch_name && (
          <>
            <div className="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-xs">
              <GitBranch className="h-3 w-3" />
              <span className="truncate">{session.branch_name}</span>
            </div>
            <MenuSeparator />
          </>
        )}
        {onOpenInTab && (
          <MenuItem onClick={() => onOpenInTab(session.id)}>
            <ExternalLink className="mr-2 h-3 w-3" />
            Open in new tab
          </MenuItem>
        )}
        <MenuItem onClick={copyDeepLink}>
          <Link2 className="mr-2 h-3 w-3" />
          Copy deep link
        </MenuItem>
        {onRename && (
          <MenuItem onClick={() => setIsEditing(true)}>
            <Pencil className="mr-2 h-3 w-3" />
            Rename
          </MenuItem>
        )}
        {/* #52 per-session mute — silence this session's closed-tab pushes. */}
        <MenuItem onClick={toggleMute}>
          {muted ? (
            <Bell className="mr-2 h-3 w-3" />
          ) : (
            <BellOff className="mr-2 h-3 w-3" />
          )}
          {muted ? "Unmute notifications" : "Mute notifications"}
        </MenuItem>
        {/* Fork is available for every agent (not just Claude): Claude forks
            natively (a branched conversation); other providers fork by seeding a
            fresh session with the parent's recent scrollback. The plain shell has
            no conversation to fork. */}
        {onFork && session.agent_type !== "shell" && (
          <MenuItem onClick={() => onFork(session.id)}>
            <GitFork className="mr-2 h-3 w-3" />
            Fork session
          </MenuItem>
        )}
        {onSummarize && (
          <MenuItem
            onClick={() => onSummarize(session.id)}
            disabled={isSummarizing}
          >
            {isSummarizing ? (
              <Loader2 className="mr-2 h-3 w-3 animate-spin" />
            ) : (
              <Sparkles className="mr-2 h-3 w-3" />
            )}
            {isSummarizing ? "Summarizing..." : "Fresh start"}
          </MenuItem>
        )}
        {/* Read-only digest of what the agent did — no fork, no compaction.
            Lets you catch up on a long autonomous run without scrolling. */}
        <MenuItem onClick={() => setShowSummary(true)}>
          <ScrollText className="mr-2 h-3 w-3" />
          Summarize (read-only)
        </MenuItem>
        <MenuSeparator />
        <MenuItem onClick={() => setShowDiff(true)}>
          <GitCompare className="mr-2 h-3 w-3" />
          Review changes
        </MenuItem>
        {previewUrl && (
          <MenuItem onClick={() => setShowLivePreview(true)}>
            <Monitor className="mr-2 h-3 w-3" />
            Live preview
          </MenuItem>
        )}
        <MenuItem onClick={() => setShowHistory(true)}>
          <History className="mr-2 h-3 w-3" />
          Turn history
        </MenuItem>
        <MenuItem onClick={() => setShowQueue(true)}>
          <ListPlus className="mr-2 h-3 w-3" />
          Queue tasks
        </MenuItem>
        {/* Copy the agent's last reply as clean markdown (transcript JSONL), not
            the hard-wrapped terminal selection. Claude-only. */}
        {session.agent_type === "claude" && (
          <MenuItem onClick={copyLastReply} disabled={copyingReply}>
            {copyingReply ? (
              <Loader2 className="mr-2 h-3 w-3 animate-spin" />
            ) : (
              <ClipboardCopy className="mr-2 h-3 w-3" />
            )}
            Copy last reply
          </MenuItem>
        )}
        <MenuSub>
          <MenuSubTrigger>
            <Download className="mr-2 h-3 w-3" />
            Export
          </MenuSubTrigger>
          <MenuSubContent>
            <MenuItem onClick={() => exportConversation("md")}>
              Markdown (.md)
            </MenuItem>
            <MenuItem onClick={() => exportConversation("json")}>
              JSON (.json)
            </MenuItem>
          </MenuSubContent>
        </MenuSub>
        {onCreatePR && session.branch_name && (
          <MenuItem
            onClick={() => {
              if (session.pr_url) {
                window.open(session.pr_url, "_blank");
              } else {
                onCreatePR(session.id);
              }
            }}
          >
            <GitPullRequest className="mr-2 h-3 w-3" />
            {session.pr_url ? "Open PR" : "Create PR"}
          </MenuItem>
        )}
        {/* Hand the session off to the autonomous ceremony (panel → fix → CI-fix
            → auto-merge). The dialog gates on having an open PR. Hidden for an
            agent with no launch prompt: its reviewers would never get a task. */}
        {session.branch_name &&
          PROVIDER_MAP.get(session.agent_type)?.supportsInitialPrompt !==
            false && (
            <MenuItem onClick={() => setShowAuto(true)}>
              <Zap className="mr-2 h-3 w-3" />
              Auto mode
            </MenuItem>
          )}
        {onMoveToProject && projects.length > 0 && (
          <MenuSub>
            <MenuSubTrigger>
              <FolderInput className="mr-2 h-3 w-3" />
              Move to project...
            </MenuSubTrigger>
            <MenuSubContent>
              {projects
                .filter((p) => p.id !== session.project_id)
                .map((project) => (
                  <MenuItem
                    key={project.id}
                    onClick={() => onMoveToProject(session.id, project.id)}
                  >
                    {project.name}
                  </MenuItem>
                ))}
            </MenuSubContent>
          </MenuSub>
        )}
        {onMove && groups.length > 0 && (
          <MenuSub>
            <MenuSubTrigger>
              <FolderInput className="mr-2 h-3 w-3" />
              Move to group...
            </MenuSubTrigger>
            <MenuSubContent>
              {groups
                .filter((g) => g.path !== session.group_path)
                .map((group) => (
                  <MenuItem
                    key={group.path}
                    onClick={() => onMove(session.id, group.path)}
                  >
                    {group.name}
                  </MenuItem>
                ))}
            </MenuSubContent>
          </MenuSub>
        )}
        {onDelete && (
          <>
            <MenuSeparator />
            <MenuItem
              onClick={() => onDelete(session.id)}
              className="text-red-500 focus:text-red-500"
            >
              <Trash2 className="mr-2 h-3 w-3" />
              Delete session
            </MenuItem>
          </>
        )}
      </>
    );
  };

  const cardContent = (
    <div
      onClick={handleCardClick}
      className={cn(
        "group flex w-full cursor-pointer items-center gap-2 overflow-hidden rounded-md px-2 py-1.5 text-left transition-colors",
        "min-h-[44px] md:min-h-0", // 44px tap target on mobile; compact on desktop
        isSelected
          ? "bg-primary/20"
          : isActive
            ? "bg-primary/10"
            : "hover:bg-accent/50",
        status === "waiting" && !isActive && !isSelected && "bg-yellow-500/5",
        status === "error" && !isActive && !isSelected && "bg-red-500/5"
      )}
    >
      {/* Selection checkbox - visible when in select mode */}
      {isInSelectMode && onToggleSelect && (
        <button
          onClick={handleCheckboxClick}
          aria-label="Select session"
          aria-pressed={isSelected}
          className="text-primary hover:text-primary/80 -m-1 flex-shrink-0 p-1"
        >
          {isSelected ? (
            <CheckSquare className="h-4 w-4" />
          ) : (
            <Square className="h-4 w-4" />
          )}
        </button>
      )}

      {/* Status indicator - hidden when in select mode */}
      {!isInSelectMode && (
        <Tooltip>
          <TooltipTrigger asChild>
            <div className={cn("flex-shrink-0", config.color)}>
              {config.icon}
            </div>
          </TooltipTrigger>
          <TooltipContent side="right">
            <span className="capitalize">{config.label}</span>
          </TooltipContent>
        </Tooltip>
      )}

      {/* Session name */}
      {isEditing ? (
        <input
          ref={inputRef}
          type="text"
          value={editName}
          onChange={(e) => setEditName(e.target.value)}
          onBlur={handleRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") handleRename();
            if (e.key === "Escape") {
              setEditName(session.name);
              setIsEditing(false);
            }
          }}
          onClick={(e) => e.stopPropagation()}
          className="border-primary min-w-0 flex-1 border-b bg-transparent text-sm outline-none"
        />
      ) : (
        <div className="flex min-w-0 flex-1 flex-col justify-center">
          <span className="flex items-center gap-1.5 text-sm leading-tight">
            {isWorker && (
              <span
                className={cn(
                  "flex-shrink-0 rounded px-1 text-[10px] font-medium",
                  AGENT_BADGE[session.agent_type] ??
                    "bg-muted text-muted-foreground"
                )}
              >
                {session.agent_type}
              </span>
            )}
            <span className="truncate">{session.name}</span>
          </span>
          {showPreview && (
            <span
              className="text-muted-foreground truncate text-[11px] leading-tight"
              title={preview}
            >
              {preview}
            </span>
          )}
        </div>
      )}

      {/* Auto-approve (YOLO) danger signal — this session runs tool calls
          unprompted, and fork inherits it, so flag it in the list too. Icon-only
          here; auto_approve is a SQLite 0/1, so coerce. */}
      {Boolean(session.auto_approve) && <AutoApproveBadge label={false} />}

      {/* #52 muted indicator — this session's closed-tab pushes are silenced. */}
      {muted && (
        <BellOff
          className="text-muted-foreground/70 h-3 w-3 flex-shrink-0"
          aria-label="Notifications muted"
        />
      )}

      {/* Fork indicator */}
      {session.parent_session_id && (
        <GitFork className="text-muted-foreground h-3 w-3 flex-shrink-0" />
      )}

      {/* Worktree-conflict warning — this session shares its working directory
          with other LIVE sessions, so their edits can clobber each other. Isolate
          one in a git worktree (New session → "Use a git worktree") to fix it. */}
      {conflictCount != null && conflictCount >= 2 && (
        <span
          className="flex flex-shrink-0 items-center gap-0.5 rounded bg-amber-500/20 px-1 text-[10px] text-amber-600 dark:text-amber-400"
          title={`${conflictCount} sessions share this working directory — their edits can overwrite each other. Run agents in separate git worktrees to isolate them.`}
          aria-label={`Warning: ${conflictCount} sessions share this working directory`}
        >
          <TriangleAlert className="h-2.5 w-2.5" />
          <span>×{conflictCount}</span>
        </span>
      )}

      {/* TODO: Show port indicator once auto dev server management is implemented.
          Each worktree gets a unique port (3100, 3110, etc.) for running dev servers.
          See lib/ports.ts and ideas.md for the planned feature. */}

      {/* PR status badge */}
      {session.pr_status && (
        <a
          href={session.pr_url || "#"}
          target="_blank"
          rel="noopener noreferrer"
          onClick={(e) => e.stopPropagation()}
          className={cn(
            "flex flex-shrink-0 items-center gap-0.5 rounded px-1 text-[10px]",
            session.pr_status === "open" &&
              "bg-green-500/15 text-green-600 dark:text-green-400",
            session.pr_status === "merged" &&
              "bg-purple-500/15 text-purple-600 dark:text-purple-400",
            session.pr_status === "closed" &&
              "bg-red-500/15 text-red-600 dark:text-red-400"
          )}
          title={`PR #${session.pr_number}: ${session.pr_status}`}
          aria-label={`Pull request #${session.pr_number}, ${session.pr_status}`}
        >
          <GitPullRequest className="h-2.5 w-2.5" />
          <span>
            {session.pr_status === "merged"
              ? "M"
              : session.pr_status === "closed"
                ? "X"
                : "O"}
          </span>
        </a>
      )}

      {/* Rate-limit badge — the provider hit a usage/rate limit. Shows "resets in
          ~Nm" when a reset time was parsed (refreshes on the next status poll). */}
      {rateLimited && (
        <span
          className="flex flex-shrink-0 items-center gap-0.5 rounded bg-amber-500/20 px-1 text-[10px] text-amber-500"
          title={
            rateLimitResetAt
              ? `Rate-limited — resets ${new Date(rateLimitResetAt).toLocaleTimeString()}`
              : "Rate-limited"
          }
        >
          limited
          {rateLimitResetAt != null && rateLimitResetAt > Date.now() && (
            <span>
              ·{" "}
              {Math.max(1, Math.round((rateLimitResetAt - Date.now()) / 60000))}
              m
            </span>
          )}
        </span>
      )}

      {/* #21 budget badge — 80% warning (amber) / at-cap (red, "parked" when the
          opt-in park stopped feeding it work). */}
      {budgetStage && budgetStage !== "ok" && (
        <span
          className={cn(
            "flex flex-shrink-0 items-center gap-0.5 rounded px-1 text-[10px]",
            budgetStage === "warn80" &&
              "bg-amber-500/15 text-amber-600 dark:text-amber-400",
            budgetStage === "cap" &&
              "bg-red-500/15 text-red-600 dark:text-red-400"
          )}
          title={
            budgetStage === "cap"
              ? budgetParked
                ? "Budget cap hit — parked (no new work is fed; you can still type)"
                : "Budget cap hit"
              : "At 80% of this session's budget"
          }
          aria-label={
            budgetStage === "cap" ? "Budget cap reached" : "Budget warning"
          }
        >
          {budgetParked
            ? "parked"
            : budgetStage === "cap"
              ? "budget cap"
              : "budget 80%"}
        </span>
      )}

      {/* #19 verify badge — a REAL red/green verdict from running the project's
          verify command at the last turn boundary, independent of the agent's
          self-report. Turn-scoped: cleared when a new turn starts. */}
      {verifyStatus && (
        <span
          className={cn(
            "flex flex-shrink-0 items-center gap-0.5 rounded px-1 text-[10px]",
            verifyStatus === "pass" &&
              "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
            verifyStatus === "fail" &&
              "bg-red-500/15 text-red-600 dark:text-red-400",
            verifyStatus === "error" &&
              "bg-amber-500/15 text-amber-600 dark:text-amber-400",
            verifyStatus === "running" && "bg-muted text-muted-foreground"
          )}
          title={
            verifyStatus === "running"
              ? "Verifying…"
              : `Verify ${verifyStatus === "pass" ? "passed" : verifyStatus}${
                  verifyRanAt
                    ? ` · ${new Date(verifyRanAt + "Z").toLocaleTimeString()}`
                    : ""
                }${verifyOutput ? `\n${verifyOutput}` : ""}`
          }
          aria-label={`Verify ${verifyStatus}`}
        >
          {verifyStatus === "running" ? (
            <Loader2 className="h-2.5 w-2.5 animate-spin" />
          ) : verifyStatus === "pass" ? (
            "✓"
          ) : (
            "✗"
          )}
          <span>
            {verifyStatus === "running" ? "verify" : `verify ${verifyStatus}`}
          </span>
        </span>
      )}

      {/* Time ago — hidden at rest so the name owns the row (scanning names
          is the primary need); revealed on row hover, and still yields to the
          quick actions when those are present. */}
      {!hasQuickActions && (
        <span className="text-muted-foreground hidden flex-shrink-0 text-[10px] sm:group-hover:block">
          <TimeAgo updatedAt={session.updated_at} />
        </span>
      )}

      {/* Quick action (Stop) — shown while the agent is live (running/waiting/error) */}
      {!isInSelectMode && (
        <SessionQuickActions
          sessionId={session.id}
          status={status}
          hasPrompt={hasPrompt}
          name={session.name}
        />
      )}

      {/* Actions menu (button) */}
      {
        <DropdownMenu onOpenChange={handleMenuOpenChange}>
          <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Session actions"
              className="h-9 w-9 flex-shrink-0 opacity-100 md:h-5 md:w-5 md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100"
            >
              <MoreHorizontal className="h-3 w-3" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
            {renderMenuItems(false)}
          </DropdownMenuContent>
        </DropdownMenu>
      }
    </div>
  );

  // Always wrap with the context menu — Export is available for every session,
  // so the menu always has at least one item.
  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>{cardContent}</ContextMenuTrigger>
        <ContextMenuContent>{renderMenuItems(true)}</ContextMenuContent>
      </ContextMenu>
      {showDiff && (
        <SessionDiffModal
          sessionId={session.id}
          name={session.name}
          onClose={() => setShowDiff(false)}
        />
      )}
      {showLivePreview && previewUrl && (
        <PreviewPanel
          sessionId={session.id}
          name={session.name}
          previewUrl={previewUrl}
          onClose={() => setShowLivePreview(false)}
        />
      )}
      {showHistory && (
        <SnapshotTimeline
          sessionId={session.id}
          name={session.name}
          status={status}
          onClose={() => setShowHistory(false)}
        />
      )}
      {showQueue && (
        <PromptQueueModal
          sessionId={session.id}
          name={session.name}
          workingDirectory={session.working_directory}
          onClose={() => setShowQueue(false)}
        />
      )}
      {showSummary && (
        <SessionSummaryModal
          sessionId={session.id}
          name={session.name}
          onClose={() => setShowSummary(false)}
        />
      )}
      {showAuto && (
        <AutoModeDialog
          session={session}
          open={showAuto}
          onClose={() => setShowAuto(false)}
        />
      )}
    </>
  );
}

// Memoized: the session list re-renders on every status/sessions poll (~5–10s).
// With id-threaded, referentially-stable callbacks from the callers, a shallow
// prop compare lets every card whose own data didn't change skip re-rendering —
// only the session(s) that actually changed status repaint.
export const SessionCard = memo(SessionCardComponent);

// Relative timestamp on its own ~30s ticker. Because SessionCard is memoized,
// an idle card never re-renders and its "Xm ago" would freeze. Living in a
// separate (non-memoized) component with local state lets just this label
// repaint on the tick while the heavy card body stays put — a child's own
// state update isn't suppressed by the parent's memo.
function TimeAgo({ updatedAt }: { updatedAt: string }) {
  useTick30s(); // shared ~30s ticker — one interval for all cards, not N
  return <>{getTimeAgo(updatedAt)}</>;
}

function getTimeAgo(dateStr: string): string {
  const date = new Date(dateStr + "Z"); // Assume UTC
  const now = new Date();
  const diffMs = now.getTime() - date.getTime();
  const diffMins = Math.floor(diffMs / 60000);

  // Compact single-token labels ("now"/"44m"/"2h"/"1d") — the sidebar row is
  // narrow, so dropping " ago" hands those pixels back to the session name.
  if (diffMins < 1) return "now";
  if (diffMins < 60) return `${diffMins}m`;

  const diffHours = Math.floor(diffMins / 60);
  if (diffHours < 24) return `${diffHours}h`;

  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 7) return `${diffDays}d`;

  return date.toLocaleDateString();
}
