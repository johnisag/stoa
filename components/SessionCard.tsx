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
import { SessionQuickActions, useStopSession } from "./SessionQuickActions";
import { statusGlyph } from "./status-glyph";
import { SessionDiffModal } from "./SessionDiffModal";
import { PreviewPanel } from "./PreviewPanel";
import { previewUrlFromPorts } from "@/lib/preview";
import { SnapshotTimeline } from "./SnapshotTimeline";
import { PromptQueueModal } from "./PromptQueueModal";
import { SessionSummaryModal } from "./SessionSummaryModal";
import { AutoModeDialog } from "./AutoModeDialog";
import { PROVIDER_MAP } from "@/lib/providers/registry";
import {
  formatRowTime,
  rowDetailLabel,
  rowSignals,
  statusWords,
  worstTone,
  type RowSignal,
  type RowSignalTone,
} from "@/lib/session-row";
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
  onMoveToProject?: (
    id: string,
    projectId: string | null,
    workingDirectory?: string
  ) => void;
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

// Tone colours of the row's one signal: its icon (danger or warn only, since
// info lines never put it on the row), and the dot before each of its lines in
// the menu. Warn is grey in both, because amber means needs you. Complete
// literals, so Tailwind sees every class.
const SIGNAL_ICON_TONE: Record<"danger" | "warn", string> = {
  danger: "text-status-error",
  warn: "text-muted-foreground",
};
const SIGNAL_DOT_TONE: Record<RowSignalTone, string> = {
  danger: "bg-status-error",
  warn: "bg-muted-foreground",
  info: "bg-muted-foreground/50",
};
// Every item of the session menu, in More and in the context menu: 44 px on
// phones, where More is the only way to Stop, Rename or read the signal lines;
// 28 px on desktop.
const MENU_ITEM = "min-h-11 md:min-h-7 md:py-1";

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
  // Worker sessions share their task as a name; show which agent runs each.
  const isWorker = !!session.conductor_session_id;
  // Live one-line preview of what the agent is doing/saying — only while it's
  // active (running/waiting). It rides in the row's title (hover), so the row
  // itself stays one line.
  const preview =
    status === "running" || status === "waiting" ? lastLine?.trim() : undefined;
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
  const primaryRef = useRef<HTMLButtonElement>(null);
  // Set when rename mode ends while the input still holds focus (see endEditing).
  const refocusRowRef = useRef(false);
  // #52 per-session mute: a muted session sends no closed-tab push (the SW reads
  // the mute list from IndexedDB). Self-contained (no prop threading) — the mute
  // list is a per-device client concern.
  const { muted, toggle: toggleMute } = useSessionMute(session.id);
  // The menu's "Stop session" (the touch and keyboard path to the hover Stop).
  const { stop: stopSession } = useStopSession(session.id, session.name);

  // Auto-approve keeps its own shield on the row (safety); every other badge
  // folds into one signal icon, and the same lines head the session menu.
  // auto_approve is a SQLite 0/1, so coerce.
  const autoApprove = Boolean(session.auto_approve);
  const signals = rowSignals(
    {
      verifyStatus,
      verifyOutput,
      verifyRanAt,
      rateLimited,
      rateLimitResetAt,
      conflictCount,
      prNumber: session.pr_number,
      prStatus: session.pr_status,
      isFork: !!session.parent_session_id,
      muted,
    },
    Date.now()
  );
  const signalTone = worstTone(signals);
  // Status by exception: only a danger or warn line puts the signal on the
  // row; info lines (verify passed, verifying, PR, fork, muted) stay in More.
  const showSignal = signalTone === "danger" || signalTone === "warn";
  // One text per line for the tooltip, the signal's accessible name and the
  // menu, so the three always agree. The clock times are added here, which
  // keeps lib/session-row.ts free of locale formatting. verifyRanAt is SQLite's
  // naive UTC time; the "T" makes it ISO 8601, which every browser parses.
  const lineText = (signal: RowSignal) =>
    signal.text +
    (signal.id === "verify" && verifyRanAt
      ? ` · ${new Date(verifyRanAt.replace(" ", "T") + "Z").toLocaleTimeString()}`
      : "") +
    (signal.id === "rate-limit" &&
    rateLimitResetAt != null &&
    rateLimitResetAt > Date.now()
      ? ` · ${new Date(rateLimitResetAt).toLocaleTimeString()}`
      : "");
  const detail = rowDetailLabel(status);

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

  // Leaving rename mode unmounts the input. If it still held focus (Enter or
  // Escape), focus goes back to the row's own button instead of <body>. After a
  // blur, focus is already where the user put it, so it is left alone.
  useEffect(() => {
    if (!isEditing && refocusRowRef.current) {
      refocusRowRef.current = false;
      primaryRef.current?.focus();
    }
  }, [isEditing]);

  // Start from the current name: editName is only seeded at mount, so a rename
  // made elsewhere (another device, a rolled-back rename) would otherwise be
  // written back by an Enter or a blur that changed nothing.
  const startEditing = () => {
    setEditName(session.name);
    setIsEditing(true);
  };

  const endEditing = () => {
    refocusRowRef.current = document.activeElement === inputRef.current;
    setIsEditing(false);
  };

  const handleRename = () => {
    // Ignore blur events that happen immediately after starting to edit
    if (justStartedEditingRef.current) return;

    if (editName.trim() && editName !== session.name && onRename) {
      onRename(session.id, editName.trim());
    }
    endEditing();
  };

  // Rename chosen from More or the context menu: a closing menu returns focus
  // (More to its trigger, the context menu to what was focused before it
  // opened) after its exit animation, later than the 100 ms blur guard above,
  // and that blur would end the rename at once. While editing, focus stays.
  const keepRenameFocus = (e: Event) => {
    if (isEditing) e.preventDefault();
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
    // A long project or group list scrolls instead of running off a phone,
    // where its items are 44 px; the submenu wrappers set no height limit.
    const subMenuScroll = isContextMenu
      ? "max-h-(--radix-context-menu-content-available-height) overflow-y-auto"
      : "max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto";
    // The row's signals and the PR link head the menu, and Stop sits at its
    // destructive end: on touch (and from the keyboard) the menu is the way to
    // read and reach them.
    // Web links only: the PR badge this replaces was an <a href>, where React
    // already refuses a javascript: URL; window.open has no such guard.
    const prUrl =
      session.pr_url && /^https?:\/\//i.test(session.pr_url)
        ? session.pr_url
        : null;
    // The onCreatePR item further down already reads "Open PR" in that case.
    const showOpenPr = !(onCreatePR && session.branch_name);
    const hasInfoLines =
      autoApprove || signals.length > 0 || !!session.branch_name;

    return (
      <>
        {autoApprove && (
          <div className="text-status-error px-2 py-1 text-xs">
            Auto-approve is on: this agent runs tool calls without asking
          </div>
        )}
        {signals.map((signal) => (
          <div
            key={signal.id}
            className="text-muted-foreground flex items-baseline gap-2 px-2 py-1 text-xs"
          >
            <span
              className={cn(
                "h-1.5 w-1.5 shrink-0 rounded-full",
                SIGNAL_DOT_TONE[signal.tone]
              )}
            />
            {lineText(signal)}
          </div>
        ))}
        {/* Branch info for worktree sessions */}
        {session.branch_name && (
          <div className="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-xs">
            <GitBranch className="h-3 w-3" />
            <span className="truncate">{session.branch_name}</span>
          </div>
        )}
        {hasInfoLines && <MenuSeparator />}
        {prUrl && showOpenPr && (
          <MenuItem
            className={MENU_ITEM}
            onClick={() => window.open(prUrl, "_blank", "noopener,noreferrer")}
          >
            <GitPullRequest className="mr-2 h-3 w-3" />
            {session.pr_number != null
              ? `Open pull request #${session.pr_number}`
              : "Open pull request"}
          </MenuItem>
        )}
        {onOpenInTab && (
          <MenuItem
            className={MENU_ITEM}
            onClick={() => onOpenInTab(session.id)}
          >
            <ExternalLink className="mr-2 h-3 w-3" />
            Open in new tab
          </MenuItem>
        )}
        <MenuItem className={MENU_ITEM} onClick={copyDeepLink}>
          <Link2 className="mr-2 h-3 w-3" />
          Copy deep link
        </MenuItem>
        {onRename && (
          <MenuItem className={MENU_ITEM} onClick={startEditing}>
            <Pencil className="mr-2 h-3 w-3" />
            Rename
          </MenuItem>
        )}
        {/* #52 per-session mute — silence this session's closed-tab pushes. */}
        <MenuItem className={MENU_ITEM} onClick={toggleMute}>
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
          <MenuItem className={MENU_ITEM} onClick={() => onFork(session.id)}>
            <GitFork className="mr-2 h-3 w-3" />
            Fork session
          </MenuItem>
        )}
        {onSummarize && (
          <MenuItem
            className={MENU_ITEM}
            onClick={() => onSummarize(session.id)}
            disabled={isSummarizing}
          >
            {isSummarizing ? (
              <Loader2 className="mr-2 h-3 w-3" />
            ) : (
              <Sparkles className="mr-2 h-3 w-3" />
            )}
            {isSummarizing ? "Summarizing..." : "Fresh start"}
          </MenuItem>
        )}
        {/* Read-only digest of what the agent did — no fork, no compaction.
            Lets you catch up on a long autonomous run without scrolling. */}
        <MenuItem className={MENU_ITEM} onClick={() => setShowSummary(true)}>
          <ScrollText className="mr-2 h-3 w-3" />
          Summarize (read-only)
        </MenuItem>
        <MenuSeparator />
        <MenuItem className={MENU_ITEM} onClick={() => setShowDiff(true)}>
          <GitCompare className="mr-2 h-3 w-3" />
          Review changes
        </MenuItem>
        {previewUrl && (
          <MenuItem
            className={MENU_ITEM}
            onClick={() => setShowLivePreview(true)}
          >
            <Monitor className="mr-2 h-3 w-3" />
            Live preview
          </MenuItem>
        )}
        <MenuItem className={MENU_ITEM} onClick={() => setShowHistory(true)}>
          <History className="mr-2 h-3 w-3" />
          Turn history
        </MenuItem>
        <MenuItem className={MENU_ITEM} onClick={() => setShowQueue(true)}>
          <ListPlus className="mr-2 h-3 w-3" />
          Queue tasks
        </MenuItem>
        {/* Copy the agent's last reply as clean markdown (transcript JSONL), not
            the hard-wrapped terminal selection. Claude-only. */}
        {session.agent_type === "claude" && (
          <MenuItem
            className={MENU_ITEM}
            onClick={copyLastReply}
            disabled={copyingReply}
          >
            {copyingReply ? (
              <Loader2 className="mr-2 h-3 w-3" />
            ) : (
              <ClipboardCopy className="mr-2 h-3 w-3" />
            )}
            Copy last reply
          </MenuItem>
        )}
        <MenuSub>
          <MenuSubTrigger className={MENU_ITEM}>
            <Download className="mr-2 h-3 w-3" />
            Export
          </MenuSubTrigger>
          <MenuSubContent>
            <MenuItem
              className={MENU_ITEM}
              onClick={() => exportConversation("md")}
            >
              Markdown (.md)
            </MenuItem>
            <MenuItem
              className={MENU_ITEM}
              onClick={() => exportConversation("json")}
            >
              JSON (.json)
            </MenuItem>
          </MenuSubContent>
        </MenuSub>
        {onCreatePR && session.branch_name && (
          <MenuItem
            className={MENU_ITEM}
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
            <MenuItem className={MENU_ITEM} onClick={() => setShowAuto(true)}>
              <Zap className="mr-2 h-3 w-3" />
              Auto mode
            </MenuItem>
          )}
        {onMoveToProject && (session.project_id || projects.length > 0) && (
          <MenuSub>
            <MenuSubTrigger className={MENU_ITEM}>
              <FolderInput className="mr-2 h-3 w-3" />
              Move to project...
            </MenuSubTrigger>
            <MenuSubContent className={subMenuScroll}>
              {projects
                .filter((p) => p.id !== session.project_id)
                .map((project) => (
                  <MenuItem
                    key={project.id}
                    className={MENU_ITEM}
                    onClick={() =>
                      onMoveToProject(
                        session.id,
                        project.id,
                        project.working_directory
                      )
                    }
                  >
                    {project.name}
                  </MenuItem>
                ))}
              {session.project_id && (
                <>
                  <MenuSeparator />
                  <MenuItem
                    className={MENU_ITEM}
                    onClick={() => onMoveToProject(session.id, null, "~")}
                  >
                    Unfile and move to home
                  </MenuItem>
                </>
              )}
            </MenuSubContent>
          </MenuSub>
        )}
        {onMove && groups.length > 0 && (
          <MenuSub>
            <MenuSubTrigger className={MENU_ITEM}>
              <FolderInput className="mr-2 h-3 w-3" />
              Move to group...
            </MenuSubTrigger>
            <MenuSubContent className={subMenuScroll}>
              {groups
                .filter((g) => g.path !== session.group_path)
                .map((group) => (
                  <MenuItem
                    key={group.path}
                    className={MENU_ITEM}
                    onClick={() => onMove(session.id, group.path)}
                  >
                    {group.name}
                  </MenuItem>
                ))}
            </MenuSubContent>
          </MenuSub>
        )}
        {/* The destructive end. Stop is never the first item: a menu opened
            from the keyboard focuses its first item, and a second Enter must
            not kill the session. */}
        {(status !== "dead" || onDelete) && <MenuSeparator />}
        {status !== "dead" && (
          <MenuItem className={MENU_ITEM} onClick={stopSession}>
            <Square className="mr-2 h-3 w-3" />
            Stop session
          </MenuItem>
        )}
        {onDelete && (
          <MenuItem
            onClick={() => onDelete(session.id)}
            className={cn(
              MENU_ITEM,
              "text-status-error focus:text-status-error"
            )}
          >
            <Trash2 className="mr-2 h-3 w-3" />
            Delete session
          </MenuItem>
        )}
      </>
    );
  };

  const cardContent = (
    <div
      data-session-row
      onClick={handleCardClick}
      className={cn(
        // One fixed height in every state (32 px desktop, 44 px phone): the
        // row never grows a second line or a taller control.
        "group has-[[data-row-primary]:focus-visible]:ring-ring/60 relative flex h-11 w-full cursor-pointer items-center gap-1 rounded-md px-2 text-sm transition-colors duration-200 has-[[data-row-primary]:focus-visible]:ring-2 has-[[data-row-primary]:focus-visible]:ring-inset md:h-8",
        // One neutral fill for the session in view and for a checked row; no
        // tint for needs-you or failed (the dot and the detail carry that).
        isActive || isSelected
          ? "bg-sidebar-accent"
          : "hover:bg-sidebar-accent/60"
      )}
    >
      {/* Selection checkbox - visible when in select mode */}
      {isInSelectMode && onToggleSelect && (
        <button
          type="button"
          onClick={handleCheckboxClick}
          aria-label="Select session"
          aria-pressed={isSelected}
          className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/60 flex h-full w-4 shrink-0 items-center justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset"
        >
          {isSelected ? (
            <CheckSquare className="h-3.5 w-3.5" />
          ) : (
            <Square className="h-3.5 w-3.5" />
          )}
        </button>
      )}

      {/* Session name, or the rename input in its place (same row height) */}
      {isEditing ? (
        <input
          ref={inputRef}
          type="text"
          aria-label="Session name"
          value={editName}
          onChange={(e) => setEditName(e.target.value)}
          onBlur={handleRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") handleRename();
            if (e.key === "Escape") {
              setEditName(session.name);
              endEditing();
            }
          }}
          onClick={(e) => e.stopPropagation()}
          className="bg-background ring-ring/60 h-6 min-w-0 flex-1 rounded-sm px-1 text-sm ring-1 outline-none"
        />
      ) : (
        // The row's own button: Tab reaches the row, Enter or Space opens it.
        // No onClick of its own: the click bubbles to handleCardClick, so
        // shift-click and select mode behave exactly as a click on the row.
        <button
          ref={primaryRef}
          type="button"
          data-row-primary
          aria-current={isActive ? "true" : undefined}
          title={`${session.name} · ${statusWords(status)}${preview ? ` · ${preview}` : ""}`}
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md text-left outline-none"
        >
          {statusGlyph(status)}
          {/* The tag may shrink (truncated) once the name has no room left,
              so a narrow, hovered row never paints it over the shield. */}
          {isWorker && (
            <span className="bg-muted text-muted-foreground min-w-0 truncate rounded px-1 text-[10px]">
              {session.agent_type}
            </span>
          )}
          <span
            className={cn("min-w-0 flex-1 truncate", isActive && "font-medium")}
          >
            {session.name}
          </span>
          <span className="sr-only">, {statusWords(status)}</span>
        </button>
      )}

      {/* Auto-approve (YOLO) danger signal — this session runs tool calls
          unprompted, and fork inherits it, so it stays visible on the row. On
          phones a tap falls through to the row; the menu repeats the warning. */}
      {autoApprove && (
        <AutoApproveBadge
          label={false}
          className="h-full w-5 max-md:pointer-events-none md:h-6 md:w-6"
        />
      )}

      {/* TODO: Show port indicator once auto dev server management is implemented.
          Each worktree gets a unique port (3100, 3110, etc.) for running dev servers.
          See lib/ports.ts and ideas.md for the planned feature. */}

      {/* The one signal, shown only when a line is danger or warn: verify,
          rate limit, shared checkout, PR, fork and mute fold into one
          icon; its tooltip lists them, most severe first. On phones and other
          touch screens it is not a target (tooltips never open on touch), so a
          tap falls through to the row; the menu lists the same lines. */}
      {showSignal && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              data-row-signal
              aria-label={signals.map(lineText).join(". ")}
              // Reading the signal must not select the row.
              onClick={(e) => e.stopPropagation()}
              className="focus-visible:ring-ring/60 inline-flex h-full w-5 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset max-md:pointer-events-none md:h-6 md:w-6 md:pointer-coarse:pointer-events-none"
            >
              <TriangleAlert
                className={cn("h-3.5 w-3.5", SIGNAL_ICON_TONE[signalTone])}
              />
            </button>
          </TooltipTrigger>
          {/* Portaled, but React still bubbles its clicks to the row: selecting
              the verify output must not open the session. */}
          <TooltipContent
            side="right"
            className="max-w-xs"
            onClick={(e) => e.stopPropagation()}
          >
            {signals.map((signal) => (
              <div key={signal.id}>
                {lineText(signal)}
                {signal.id === "verify" && signal.detail && (
                  <pre className="mt-1 max-w-xs text-[10px] whitespace-pre-wrap">
                    {signal.detail}
                  </pre>
                )}
              </div>
            ))}
          </TooltipContent>
        </Tooltip>
      )}

      {/* The one quiet detail: "needs you", "failed", or how long ago. It gives
          way to the actions on hover, on keyboard focus and while a menu is open. */}
      <span
        className={cn(
          "shrink-0 text-xs tabular-nums md:group-hover:hidden md:group-has-[:focus-visible]:hidden md:group-has-[[data-state=open]]:hidden",
          detail === "needs you"
            ? "text-status-waiting font-medium"
            : detail === "failed"
              ? "text-status-error font-medium"
              : "text-muted-foreground"
        )}
      >
        {detail ?? <TimeAgo updatedAt={session.updated_at} />}
      </span>

      {/* Row actions. Zero width at rest on desktop, so revealing them never
          changes the row height; always shown on touch, where More holds Stop
          and Rename. */}
      <span className="flex shrink-0 items-center overflow-hidden md:w-0 md:group-hover:w-auto md:group-has-[:focus-visible]:w-auto md:group-has-[[data-state=open]]:w-auto md:pointer-coarse:w-auto">
        {!isInSelectMode && (
          <SessionQuickActions
            sessionId={session.id}
            status={status}
            hasPrompt={hasPrompt}
            name={session.name}
          />
        )}
        {!isInSelectMode && onRename && (
          <button
            type="button"
            aria-label={`Rename ${session.name}`}
            title="Rename"
            onClick={(e) => {
              e.stopPropagation();
              startEditing();
            }}
            className="text-muted-foreground hover:bg-background hover:text-foreground focus-visible:ring-ring/60 hidden h-6 w-6 shrink-0 items-center justify-center rounded-md transition-[color,background-color,opacity] outline-none focus-visible:ring-2 focus-visible:ring-inset md:inline-flex md:opacity-0 md:group-hover:opacity-100 md:group-has-[:focus-visible]:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100 md:pointer-coarse:hidden"
          >
            <Pencil className="h-3.5 w-3.5" />
          </button>
        )}
        <DropdownMenu onOpenChange={handleMenuOpenChange}>
          <DropdownMenuTrigger asChild onClick={(e) => e.stopPropagation()}>
            <button
              type="button"
              aria-label="Session actions"
              className="text-muted-foreground hover:bg-background hover:text-foreground focus-visible:ring-ring/60 inline-flex h-11 w-11 shrink-0 items-center justify-center rounded-md transition-[color,background-color,opacity] outline-none focus-visible:ring-2 focus-visible:ring-inset md:h-6 md:w-6 md:opacity-0 md:group-hover:opacity-100 md:group-has-[:focus-visible]:opacity-100 md:focus-visible:opacity-100 md:data-[state=open]:opacity-100 md:pointer-coarse:opacity-100"
            >
              <MoreHorizontal className="h-3.5 w-3.5" />
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            // Radix sizes a menu to its longest line: the signal lines wrap at
            // the tooltip's width instead of running off a phone screen.
            className="max-w-xs"
            onClick={(e) => e.stopPropagation()}
            onCloseAutoFocus={keepRenameFocus}
          >
            {renderMenuItems(false)}
          </DropdownMenuContent>
        </DropdownMenu>
      </span>
    </div>
  );

  // Always wrap with the context menu — Export is available for every session,
  // so the menu always has at least one item.
  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>{cardContent}</ContextMenuTrigger>
        <ContextMenuContent
          // As More: long lines wrap, and a menu taller than the screen (44 px
          // items on a phone) scrolls; the wrapper sets neither limit.
          className="max-h-(--radix-context-menu-content-available-height) max-w-xs overflow-y-auto"
          onCloseAutoFocus={keepRenameFocus}
        >
          {renderMenuItems(true)}
        </ContextMenuContent>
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
  return <>{formatRowTime(updatedAt, Date.now())}</>;
}
