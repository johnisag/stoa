"use client";

import {
  SplitSquareHorizontal,
  SplitSquareVertical,
  X,
  Unplug,
  Plus,
  FolderOpen,
  GitBranch,
  Copy,
  ClipboardPaste,
  Paperclip,
  PenLine,
  MessageSquarePlus,
  FileText,
  Fingerprint,
  MoreHorizontal,
  Terminal as TerminalIcon,
} from "lucide-react";
import { toast } from "sonner";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import { copyText } from "@/lib/clipboard";
import { formatChord, isMacPlatform } from "@/lib/keybindings";
import { ContextMeter } from "@/components/ContextMeter";
import { AutoApproveBadge } from "@/components/AutoApproveBadge";
import { SnippetsModal } from "@/components/Terminal/SnippetsModal";
import { useState, type ReactNode } from "react";
import type { Session } from "@/lib/db";
import type { TabData } from "@/lib/panes";
import { viewMeta, ViewTabIcon } from "@/components/views/view-meta";

type ViewMode = "terminal" | "files" | "git" | "workers";

interface DesktopTabBarProps {
  tabs: TabData[];
  activeTabId: string;
  session: Session | null | undefined;
  sessions: Session[];
  viewMode: ViewMode;
  isFocused: boolean;
  isConductor: boolean;
  workerCount: number;
  canSplit: boolean;
  canClose: boolean;
  hasAttachedTmux: boolean;
  rightDrawer: "git" | "files" | null;
  shellDrawerOpen: boolean;
  onTabSwitch: (tabId: string) => void;
  onTabClose: (tabId: string) => void;
  onTabAdd: () => void;
  onViewModeChange: (mode: ViewMode) => void;
  onGitDrawerToggle: () => void;
  onFilesDrawerToggle: () => void;
  onShellDrawerToggle: () => void;
  onSplitHorizontal: () => void;
  onSplitVertical: () => void;
  onClose: () => void;
  onDetach: () => void;
  // Terminal actions (copy/paste/attach) — only meaningful in terminal view;
  // they drive the active tab's terminal via its imperative handle. Attach is
  // gated separately (a scratch shell has no agent prompt to insert a path into).
  showTerminalActions: boolean;
  showTerminalAttach: boolean;
  onTerminalCopy: () => void;
  onTerminalPaste: () => void;
  onTerminalAttach: () => void;
  /** Inject the current terminal selection into the agent's prompt as context. */
  onTerminalAttachSelection: () => void;
  /** Insert a saved snippet's text into the active terminal (same store as the
   * mobile toolbar). */
  onSnippetInsert: (content: string) => void;
  /** Opens the full-screen prompt composer (sends straight to this terminal). */
  onCompose?: () => void;
}

// Contract R-ICON (28 px icon button, 16 px icon). Complete literals:
// Tailwind only generates classes it sees as whole strings.
const ICON =
  "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50";
// R-ICON toggle variant: a pressed toggle gets the same fill as an open menu.
const TOGGLE =
  "text-muted-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:ring-ring/60 data-[state=open]:bg-sidebar-accent data-[state=open]:text-foreground aria-pressed:bg-sidebar-accent aria-pressed:text-foreground inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md outline-none transition-colors focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50";
// Contract R-MENU parts for the More menu (28 px items on desktop).
const MENU_LABEL = "text-muted-foreground px-2 pt-2 pb-1 text-xs font-normal";
const MENU_ITEM = "min-h-11 md:min-h-7 md:py-1";
const MENU_SHORTCUT = "hidden tracking-normal md:inline";

// One icon button of the bar: named for screen readers, with a tooltip that
// adds the chord when there is one. A toggle passes `pressed`.
function BarButton({
  label,
  chord,
  pressed,
  disabled,
  onClick,
  children,
}: {
  label: string;
  chord?: string;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={label}
          aria-pressed={pressed}
          disabled={disabled}
          onClick={() => onClick()}
          className={pressed === undefined ? ICON : TOGGLE}
        >
          {children}
        </button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <p>{label}</p>
        {chord && (
          <p className="text-muted-foreground">
            {formatChord(chord, isMacPlatform())}
          </p>
        )}
      </TooltipContent>
    </Tooltip>
  );
}

// Copies the id other tools use to address this session (orchestration).
// copyText falls back to execCommand where the Clipboard API is missing.
async function copySessionId(id: string) {
  if (await copyText(id)) toast.success("Session ID copied");
  else toast.error("Could not copy the session ID");
}

export function DesktopTabBar({
  tabs,
  activeTabId,
  session,
  sessions,
  viewMode,
  isFocused,
  isConductor,
  workerCount,
  canSplit,
  canClose,
  hasAttachedTmux,
  rightDrawer,
  shellDrawerOpen,
  onTabSwitch,
  onTabClose,
  onTabAdd,
  onViewModeChange,
  onGitDrawerToggle,
  onFilesDrawerToggle,
  onShellDrawerToggle,
  onSplitHorizontal,
  onSplitVertical,
  onClose,
  onDetach,
  showTerminalActions,
  showTerminalAttach,
  onTerminalCopy,
  onTerminalPaste,
  onTerminalAttach,
  onTerminalAttachSelection,
  onSnippetInsert,
  onCompose,
}: DesktopTabBarProps) {
  const [showSnippets, setShowSnippets] = useState(false);
  const isMac = isMacPlatform();
  // Files, Git and the View group follow the drawers' own gate (they render
  // only with session?.working_directory, components/Pane/index.tsx): without
  // a working directory they would do nothing.
  const hasWorkspace = Boolean(session?.working_directory);

  const getTabName = (tab: TabData) => {
    const meta = viewMeta(tab.view);
    if (meta) return meta.label;
    if (tab.sessionId) {
      const s = sessions.find((sess) => sess.id === tab.sessionId);
      return s?.name || tab.attachedTmux || "Session";
    }
    if (tab.attachedTmux) return tab.attachedTmux;
    return "New Tab";
  };

  return (
    <>
      <SnippetsModal
        open={showSnippets}
        onClose={() => setShowSnippets(false)}
        onInsert={onSnippetInsert}
      />
      <div
        data-pane-bar
        className="bg-background flex h-11 shrink-0 items-center gap-1 overflow-x-auto border-b px-2"
      >
        {/* Tabs. The strip scrolls sideways with no scrollbar (scrollbar-none
            is unlayered, so Firefox's global thin bar can't override it) and
            never shrinks below a stub (min-w-20): the tabs are the only place
            a pane names its session. New tab sits outside the strip so it can
            never scroll out of reach. */}
        <div className="scrollbar-none flex min-w-20 items-center gap-0.5 overflow-x-auto">
          {tabs.map((tab) => {
            const name = getTabName(tab);
            return (
              <div
                key={tab.id}
                onClick={(e) => {
                  e.stopPropagation();
                  onTabSwitch(tab.id);
                }}
                className={cn(
                  "group flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs transition-colors",
                  tab.id !== activeTabId
                    ? "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-foreground"
                    : isFocused
                      ? "bg-sidebar-accent text-foreground font-medium"
                      : "bg-sidebar-accent/50 text-foreground"
                )}
              >
                {/* The div handles the click; this button makes the tab
                  focusable and Enter/Space-activatable (its click bubbles). */}
                <button
                  type="button"
                  aria-current={tab.id === activeTabId ? "true" : undefined}
                  className="focus-visible:ring-ring/60 flex items-center gap-1.5 rounded outline-none focus-visible:ring-2"
                >
                  <ViewTabIcon view={tab.view} className="h-3.5 w-3.5" />
                  <span className="max-w-[160px] truncate" title={name}>
                    {name}
                  </span>
                </button>
                {tabs.length > 1 && (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      onTabClose(tab.id);
                    }}
                    aria-label="Close tab"
                    className="hover:text-foreground focus-visible:ring-ring/60 rounded opacity-0 outline-none group-hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2"
                  >
                    <X className="h-3 w-3" />
                  </button>
                )}
              </div>
            );
          })}
        </div>
        <BarButton label="New tab" onClick={onTabAdd}>
          <Plus className="h-4 w-4" />
        </BarButton>

        <div className="ml-auto flex shrink-0 items-center gap-0.5">
          {/* Live context-window meter for this session (Claude-only; self-hides). */}
          {session && <ContextMeter sessionId={session.id} />}

          {/* Persistent danger signal when this session auto-approves all tool calls
            (auto_approve is a SQLite 0/1 — coerce so it can't render a stray "0"). */}
          {session && Boolean(session.auto_approve) && (
            <AutoApproveBadge label={false} />
          )}

          {/* The only way back from a full-pane view: files, workers, or the
              phone-only git view a pane keeps after a resize. */}
          {viewMode !== "terminal" && (
            <BarButton
              label="Back to terminal"
              onClick={() => onViewModeChange("terminal")}
            >
              <TerminalIcon className="h-4 w-4" />
            </BarButton>
          )}

          {hasWorkspace && (
            <>
              <BarButton
                label="Files"
                chord="mod+shift+e"
                pressed={rightDrawer === "files"}
                onClick={onFilesDrawerToggle}
              >
                <FolderOpen className="h-4 w-4" />
              </BarButton>
              <BarButton
                label="Git"
                chord="mod+shift+g"
                pressed={rightDrawer === "git"}
                onClick={onGitDrawerToggle}
              >
                <GitBranch className="h-4 w-4" />
              </BarButton>
            </>
          )}

          {showTerminalActions && onCompose && (
            <BarButton label="Compose prompt" onClick={onCompose}>
              <PenLine className="h-4 w-4" />
            </BarButton>
          )}

          <BarButton
            label="Split right"
            disabled={!canSplit}
            onClick={onSplitHorizontal}
          >
            <SplitSquareHorizontal className="h-4 w-4" />
          </BarButton>

          {/* More. data-no-pane-focus: opening it must not focus this pane, or
              Close pane would hand focus to another pane (#433). No tooltip:
              a TooltipTrigger would replace the menu's data-state. */}
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                aria-label="Pane actions"
                data-no-pane-focus
                className={ICON}
              >
                <MoreHorizontal className="h-4 w-4" />
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56 rounded-lg">
              {/* Each optional group ends with a separator and Pane is always
                  last, so a separator never dangles. Items run directly in
                  onSelect: none opens a Radix dialog, and Paste needs the
                  click's user gesture. */}
              {hasWorkspace && (
                <>
                  <DropdownMenuGroup aria-label="View">
                    <DropdownMenuLabel className={MENU_LABEL}>
                      View
                    </DropdownMenuLabel>
                    <DropdownMenuCheckboxItem
                      className={MENU_ITEM}
                      checked={shellDrawerOpen}
                      onCheckedChange={() => onShellDrawerToggle()}
                    >
                      Shell drawer
                      <DropdownMenuShortcut className={MENU_SHORTCUT}>
                        {formatChord("mod+shift+s", isMac)}
                      </DropdownMenuShortcut>
                    </DropdownMenuCheckboxItem>
                    {isConductor && (
                      <DropdownMenuCheckboxItem
                        className={MENU_ITEM}
                        checked={viewMode === "workers"}
                        onCheckedChange={(checked) =>
                          onViewModeChange(checked ? "workers" : "terminal")
                        }
                      >
                        Workers ({workerCount})
                      </DropdownMenuCheckboxItem>
                    )}
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator />
                </>
              )}
              {showTerminalActions && (
                <>
                  <DropdownMenuGroup aria-label="Terminal">
                    <DropdownMenuLabel className={MENU_LABEL}>
                      Terminal
                    </DropdownMenuLabel>
                    {/* Snippets — same localStorage-backed store as the mobile
                        toolbar; selecting one inserts its text into the
                        active terminal. */}
                    <DropdownMenuItem
                      className={MENU_ITEM}
                      onSelect={() => setShowSnippets(true)}
                    >
                      <FileText className="h-4 w-4" />
                      Snippets
                    </DropdownMenuItem>
                    <DropdownMenuItem
                      className={MENU_ITEM}
                      onSelect={() => onTerminalCopy()}
                    >
                      <Copy className="h-4 w-4" />
                      Select text to copy
                    </DropdownMenuItem>
                    {showTerminalAttach && (
                      <DropdownMenuItem
                        className={MENU_ITEM}
                        // preventDefault on mousedown so the click doesn't collapse
                        // the text selection we're about to read.
                        onMouseDown={(e) => e.preventDefault()}
                        onSelect={() => onTerminalAttachSelection()}
                      >
                        <MessageSquarePlus className="h-4 w-4" />
                        Add selection to agent
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem
                      className={MENU_ITEM}
                      onSelect={() => onTerminalPaste()}
                    >
                      <ClipboardPaste className="h-4 w-4" />
                      Paste from clipboard
                    </DropdownMenuItem>
                    {showTerminalAttach && (
                      <DropdownMenuItem
                        className={MENU_ITEM}
                        onSelect={() => onTerminalAttach()}
                      >
                        <Paperclip className="h-4 w-4" />
                        Attach file
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator />
                </>
              )}
              {(session || hasAttachedTmux) && (
                <>
                  <DropdownMenuGroup aria-label="Session">
                    <DropdownMenuLabel className={MENU_LABEL}>
                      Session
                    </DropdownMenuLabel>
                    {session?.tmux_name && (
                      <DropdownMenuLabel
                        title={session.tmux_name}
                        className="text-muted-foreground truncate px-2 pt-0 pb-1 font-mono text-xs font-normal"
                      >
                        {session.tmux_name}
                      </DropdownMenuLabel>
                    )}
                    {session && (
                      <DropdownMenuItem
                        className={MENU_ITEM}
                        onSelect={() => void copySessionId(session.id)}
                      >
                        <Fingerprint className="h-4 w-4" />
                        Copy session ID
                        <span
                          aria-hidden="true"
                          className="text-muted-foreground ml-auto font-mono text-xs"
                        >
                          {session.id.slice(0, 8)}
                        </span>
                      </DropdownMenuItem>
                    )}
                    {hasAttachedTmux && (
                      <DropdownMenuItem
                        className={MENU_ITEM}
                        onSelect={() => onDetach()}
                      >
                        <Unplug className="h-4 w-4" />
                        Detach from tmux
                      </DropdownMenuItem>
                    )}
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator />
                </>
              )}
              <DropdownMenuGroup aria-label="Pane">
                <DropdownMenuLabel className={MENU_LABEL}>
                  Pane
                </DropdownMenuLabel>
                <DropdownMenuItem
                  className={MENU_ITEM}
                  disabled={!canSplit}
                  onSelect={() => onSplitVertical()}
                >
                  <SplitSquareVertical className="h-4 w-4" />
                  Split down
                </DropdownMenuItem>
                <DropdownMenuItem
                  aria-label="Close pane"
                  data-no-pane-focus
                  className={MENU_ITEM}
                  disabled={!canClose}
                  onSelect={() => onClose()}
                >
                  <X className="h-4 w-4" />
                  Close pane
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
    </>
  );
}
