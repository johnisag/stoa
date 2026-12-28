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
  MoreHorizontal,
  FolderInput,
  FolderOpen,
  Trash2,
  Pencil,
  Square,
  CheckSquare,
  ExternalLink,
  GitCompare,
  ListPlus,
  Play,
  TriangleAlert,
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
import { statusGlyph } from "./status-glyph";
import { SessionDiffModal } from "./SessionDiffModal";
import { PromptQueueModal } from "./PromptQueueModal";
import { getActiveBackend, launchTmuxSession } from "@/lib/client/backend";
import {
  formatRowTime,
  rowDetailLabel,
  rowSignals,
  statusWords,
  worstTone,
  type RowSignal,
  type RowSignalTone,
} from "@/lib/session-row";
import type { Session } from "@/lib/db";
import type { Project } from "@/lib/projects";

type TmuxStatus = "idle" | "running" | "waiting" | "error" | "dead";

interface SessionCardProps {
  session: Session;
  isActive?: boolean;
  tmuxStatus?: TmuxStatus;
  /** True when an actual prompt is on screen (vs a finished turn that also reads
   * "waiting"). */
  hasPrompt?: boolean;
  /** Last rendered terminal line — a live one-line preview for running/waiting
   * agents. A primitive string so React.memo only repaints when it changes. */
  lastLine?: string;
  /** Provider rate-limit state as PRIMITIVES so React.memo skips unchanged
   * repaints. */
  rateLimited?: boolean;
  rateLimitResetAt?: number | null;
  /** How many sessions (this one included, so always ≥2 when set) share this
   * session's working_directory. Undefined/0/1 = isolated = no badge. */
  conflictCount?: number;
  /** Registered projects for the Move to project submenu (grouping only). */
  projects?: Project[];
  isSelected?: boolean;
  isInSelectMode?: boolean;
  // Callbacks are id-threaded (the card passes its own session.id) so callers
  // can hand down stable function references and React.memo can skip unchanged
  // cards on status/sessions polls.
  onToggleSelect?: (id: string, shiftKey: boolean) => void;
  onSelect?: (id: string) => void;
  onOpenInTab?: (id: string) => void;
  onMoveToProject?: (
    id: string,
    projectId: string | null,
    workingDirectory?: string
  ) => void;
  onFork?: (id: string) => void;
  onDelete?: (id: string) => void;
  onRename?: (id: string, newName: string) => void;
}

// Module-level stable empty array for the optional list prop, so a fresh `[]`
// default never defeats React.memo's shallow prop compare.
const EMPTY_PROJECTS: Project[] = [];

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
// phones, 28 px on desktop.
const MENU_ITEM = "min-h-11 md:min-h-7 md:py-1";

function SessionCardComponent({
  session,
  isActive,
  tmuxStatus,
  hasPrompt,
  lastLine,
  rateLimited,
  rateLimitResetAt,
  conflictCount,
  projects = EMPTY_PROJECTS,
  isSelected,
  isInSelectMode,
  onToggleSelect,
  onSelect,
  onOpenInTab,
  onMoveToProject,
  onFork,
  onDelete,
  onRename,
}: SessionCardProps) {
  const status = tmuxStatus || "dead";
  const preview =
    status === "running" || status === "waiting" ? lastLine?.trim() : undefined;
  const [isEditing, setIsEditing] = useState(false);
  const [editName, setEditName] = useState(session.name);
  const [showDiff, setShowDiff] = useState(false);
  const [showQueue, setShowQueue] = useState(false);
  const [relaunching, setRelaunching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const justStartedEditingRef = useRef(false);
  const primaryRef = useRef<HTMLButtonElement>(null);
  // Set when rename mode ends while the input still holds focus (see endEditing).
  const refocusRowRef = useRef(false);

  // Auto-approve keeps its own shield on the row (safety); rate limits, shared
  // checkouts and fork fold into one signal icon whose lines head the menu.
  // auto_approve is a SQLite 0/1, so coerce.
  const autoApprove = Boolean(session.auto_approve);
  const signals = rowSignals(
    {
      rateLimited,
      rateLimitResetAt,
      conflictCount,
      isFork: !!session.parent_session_id,
    },
    Date.now()
  );
  const signalTone = worstTone(signals);
  const showSignal = signalTone === "danger" || signalTone === "warn";
  const lineText = (signal: RowSignal) =>
    signal.text +
    (signal.id === "rate-limit" &&
    rateLimitResetAt != null &&
    rateLimitResetAt > Date.now()
      ? ` · ${new Date(rateLimitResetAt).toLocaleTimeString()}`
      : "");
  // A finished turn without a prompt on screen is idle, not "needs you".
  const detail =
    status === "waiting" && hasPrompt === false ? null : rowDetailLabel(status);

  useEffect(() => {
    if (isEditing && inputRef.current) {
      const input = inputRef.current;
      justStartedEditingRef.current = true;
      setTimeout(() => {
        input.focus();
        input.select();
        setTimeout(() => {
          justStartedEditingRef.current = false;
        }, 100);
      }, 0);
    }
  }, [isEditing]);

  // Leaving rename mode unmounts the input. If it still held focus (Enter or
  // Escape), focus goes back to the row's own button instead of <body>.
  useEffect(() => {
    if (!isEditing && refocusRowRef.current) {
      refocusRowRef.current = false;
      primaryRef.current?.focus();
    }
  }, [isEditing]);

  const startEditing = () => {
    setEditName(session.name);
    setIsEditing(true);
  };

  const endEditing = () => {
    refocusRowRef.current = document.activeElement === inputRef.current;
    setIsEditing(false);
  };

  const handleRename = () => {
    if (justStartedEditingRef.current) return;

    if (editName.trim() && editName !== session.name && onRename) {
      onRename(session.id, editName.trim());
    }
    endEditing();
  };

  const keepRenameFocus = (e: Event) => {
    if (isEditing) e.preventDefault();
  };

  // Copy a deep link that opens Stoa focused on this session (?session=<id>).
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

  // Relaunch a stopped session. On tmux the backend session is created server-side;
  // on pty, opening the session attaches and spawns through the terminal.
  const handleRelaunch = async () => {
    if (relaunching) return;
    setRelaunching(true);
    try {
      if ((await getActiveBackend()) === "tmux") {
        await launchTmuxSession(session.id);
      }
      onSelect?.(session.id);
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setRelaunching(false);
    }
  };

  const handleCardClick = (e: React.MouseEvent) => {
    if (isEditing) return;

    if (isInSelectMode && onToggleSelect) {
      e.preventDefault();
      e.stopPropagation();
      onToggleSelect(session.id, e.shiftKey);
      return;
    }

    if (e.shiftKey && onToggleSelect) {
      e.preventDefault();
      e.stopPropagation();
      onToggleSelect(session.id, false);
      return;
    }

    onSelect?.(session.id);
  };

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
    const subMenuScroll = isContextMenu
      ? "max-h-(--radix-context-menu-content-available-height) overflow-y-auto"
      : "max-h-(--radix-dropdown-menu-content-available-height) overflow-y-auto";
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
        {session.branch_name && (
          <div className="text-muted-foreground flex items-center gap-2 px-2 py-1.5 text-xs">
            <GitBranch className="h-3 w-3" />
            <span className="truncate">{session.branch_name}</span>
          </div>
        )}
        {hasInfoLines && <MenuSeparator />}
        {onSelect && (
          <MenuItem className={MENU_ITEM} onClick={() => onSelect(session.id)}>
            <FolderOpen className="mr-2 h-3 w-3" />
            Open session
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
        {status === "dead" && onSelect && (
          <MenuItem
            className={MENU_ITEM}
            disabled={relaunching}
            onClick={() => void handleRelaunch()}
          >
            <Play className="mr-2 h-3 w-3" />
            Relaunch session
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
        {/* Fork is available for every agent (not just Claude); the plain shell
            has no conversation to fork. */}
        {onFork && session.agent_type !== "shell" && (
          <MenuItem className={MENU_ITEM} onClick={() => onFork(session.id)}>
            <GitFork className="mr-2 h-3 w-3" />
            Fork session
          </MenuItem>
        )}
        <MenuSeparator />
        <MenuItem className={MENU_ITEM} onClick={() => setShowDiff(true)}>
          <GitCompare className="mr-2 h-3 w-3" />
          Review changes
        </MenuItem>
        <MenuItem className={MENU_ITEM} onClick={() => setShowQueue(true)}>
          <ListPlus className="mr-2 h-3 w-3" />
          Queue tasks
        </MenuItem>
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
                    onClick={() => onMoveToProject(session.id, project.id)}
                  >
                    {project.name}
                  </MenuItem>
                ))}
              {session.project_id && (
                <>
                  {projects.some((p) => p.id !== session.project_id) && (
                    <MenuSeparator />
                  )}
                  <MenuItem
                    className={MENU_ITEM}
                    onClick={() => onMoveToProject(session.id, null)}
                  >
                    Unfile session
                  </MenuItem>
                </>
              )}
            </MenuSubContent>
          </MenuSub>
        )}
        {/* Delete is last and destructive-styled, never the menu's first item. */}
        {onDelete && (
          <>
            <MenuSeparator />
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
          </>
        )}
      </>
    );
  };

  const cardContent = (
    <div
      data-session-row
      onClick={handleCardClick}
      className={cn(
        "group has-[[data-row-primary]:focus-visible]:ring-ring/60 relative flex h-11 w-full cursor-pointer items-center gap-1 rounded-md px-2 text-sm transition-colors duration-200 has-[[data-row-primary]:focus-visible]:ring-2 has-[[data-row-primary]:focus-visible]:ring-inset md:h-8",
        isActive || isSelected
          ? "bg-sidebar-accent"
          : "hover:bg-sidebar-accent/60"
      )}
    >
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
            if (e.key === "Escape" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              setEditName(session.name);
              endEditing();
            }
          }}
          onClick={(e) => e.stopPropagation()}
          className="bg-background ring-ring/60 h-6 min-w-0 flex-1 rounded-sm px-1 text-sm ring-1 outline-none"
        />
      ) : (
        <button
          ref={primaryRef}
          type="button"
          data-row-primary
          aria-current={isActive ? "true" : undefined}
          title={`${session.name} · ${statusWords(status)}${preview ? ` · ${preview}` : ""}`}
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-md text-left outline-none"
        >
          {statusGlyph(status)}
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-sm",
              isActive && "font-medium"
            )}
          >
            {session.name}
          </span>
          <span className="sr-only">, {statusWords(status)}</span>
        </button>
      )}

      {autoApprove && (
        <AutoApproveBadge
          label={false}
          className="h-full w-5 max-md:pointer-events-none md:h-6 md:w-6"
        />
      )}

      {showSignal && (
        <Tooltip>
          <TooltipTrigger asChild>
            <button
              type="button"
              data-row-signal
              aria-label={signals.map(lineText).join(". ")}
              onClick={(e) => e.stopPropagation()}
              className="focus-visible:ring-ring/60 inline-flex h-full w-5 shrink-0 items-center justify-center rounded-md outline-none focus-visible:ring-2 focus-visible:ring-inset max-md:pointer-events-none md:h-6 md:w-6 md:pointer-coarse:pointer-events-none"
            >
              <TriangleAlert
                className={cn("h-3.5 w-3.5", SIGNAL_ICON_TONE[signalTone])}
              />
            </button>
          </TooltipTrigger>
          <TooltipContent
            side="right"
            className="max-w-xs"
            onClick={(e) => e.stopPropagation()}
          >
            {signals.map((signal) => (
              <div key={signal.id}>{lineText(signal)}</div>
            ))}
          </TooltipContent>
        </Tooltip>
      )}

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

      <span className="flex shrink-0 items-center overflow-hidden md:w-0 md:group-hover:w-auto md:group-has-[:focus-visible]:w-auto md:group-has-[[data-state=open]]:w-auto md:pointer-coarse:w-auto">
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
        <DropdownMenu>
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

  return (
    <>
      <ContextMenu>
        <ContextMenuTrigger asChild>{cardContent}</ContextMenuTrigger>
        <ContextMenuContent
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
      {showQueue && (
        <PromptQueueModal
          sessionId={session.id}
          name={session.name}
          workingDirectory={session.working_directory}
          onClose={() => setShowQueue(false)}
        />
      )}
    </>
  );
}

export const SessionCard = memo(SessionCardComponent);

function TimeAgo({ updatedAt }: { updatedAt: string }) {
  useTick30s();
  return <>{formatRowTime(updatedAt, Date.now())}</>;
}
