"use client";

import { useState, useEffect, useCallback, useRef, useMemo } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { baseName } from "@/lib/path-display";
import {
  Terminal,
  GitBranch,
  Clock,
  Check,
  Plus,
  Keyboard,
  Compass,
  Pin,
  Search as SearchIcon,
  FolderOpen,
  CalendarClock,
  FolderKanban,
  type LucideIcon,
} from "lucide-react";
import { statusGlyph } from "@/components/status-glyph";
import type { Session } from "@/lib/db";
import type { SessionStatus } from "@/components/views/types";
import dynamic from "next/dynamic";
import { useRipgrepAvailable } from "@/data/code-search";
import { searchSessions } from "@/lib/session-search";
import {
  filterCommands,
  type QuickCommand,
} from "@/lib/quick-switcher-commands";
import type { NavHandlerProps } from "@/components/nav/settings-menu";
import {
  getPins,
  getRecents,
  rankWithRecents,
  recordRecent,
  togglePin,
  type PaletteStorage,
} from "@/lib/palette-recents";
import { useViewport } from "@/hooks/useViewport";
import { useDialogOpenerFocus } from "@/hooks/useDialogOpenerFocus";

// Load result panels lazily so the palette's eager bundle stays small.
const CodeSearchResults = dynamic(
  () =>
    import("@/components/CodeSearch/CodeSearchResults").then(
      (m) => m.CodeSearchResults
    ),
  {
    ssr: false,
    loading: () => (
      <div className="text-muted-foreground p-4 text-center text-sm">
        Loading…
      </div>
    ),
  }
);

const OutputSearchResults = dynamic(
  () =>
    import("@/components/OutputSearch/OutputSearchResults").then(
      (m) => m.OutputSearchResults
    ),
  {
    ssr: false,
    loading: () => (
      <div className="text-muted-foreground p-4 text-center text-sm">
        Loading…
      </div>
    ),
  }
);

type SwitcherMode = "sessions" | "code" | "output";

const MAX_PALETTE_SESSIONS = 50;

function paletteStorage(): PaletteStorage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/**
 * SQLite's naive UTC datetime ("YYYY-MM-DD HH:MM:SS") is treated as UTC by
 * appending "Z"; strings that already carry a zone are parsed unchanged.
 */
export function parseDbTimestamp(dateStr: string): Date {
  const hasZone = /(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(dateStr);
  return new Date(hasZone ? dateStr : `${dateStr.replace(" ", "T")}Z`);
}

export interface QuickSwitcherProps extends NavHandlerProps {
  sessions: Session[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSelectSession: (sessionId: string) => void;
  onSelectFile?: (file: string, line: number) => void;
  currentSessionId?: string;
  activeSessionWorkingDir?: string;
  sessionStatuses?: Record<string, SessionStatus>;
  onNewSession?: () => void;
  /** Open the full Search destination (wired only when the shell has it). */
  onOpenSearch?: () => void;
  /** Open the Files destination / drawer. */
  onOpenFiles?: () => void;
  /** Open the Git destination / drawer. */
  onOpenGit?: () => void;
}

interface RetainedCommandSpec {
  id: string;
  label: string;
  keywords: string[];
  target:
    | "new-session"
    | "search"
    | "files"
    | "git"
    | "tasks"
    | "projects"
    | "shortcuts"
    | "guide";
  Icon: LucideIcon;
}

/**
 * Clean-slate command lane: ONLY retained Stoa destinations and app help.
 * Deliberately excludes workflows, Fleet (Runs / Fleet Management / Insight /
 * Verdict Inbox / Live Wall / Activity), Dispatch, Agent Monitor, Notes, custom
 * slash commands, MCP, Sharing, notifications and admin/agent-update dialogs.
 */
const RETAINED_COMMAND_SPECS: readonly RetainedCommandSpec[] = [
  {
    id: "new-session",
    label: "New Session",
    keywords: ["create", "start", "terminal"],
    target: "new-session",
    Icon: Plus,
  },
  {
    id: "open-search",
    label: "Open Search",
    keywords: ["search", "find", "lookup", "code"],
    target: "search",
    Icon: SearchIcon,
  },
  {
    id: "open-files",
    label: "Open Files",
    keywords: ["files", "explorer", "browse", "folder"],
    target: "files",
    Icon: FolderOpen,
  },
  {
    id: "open-git",
    label: "Open Git",
    keywords: ["git", "changes", "branch", "diff", "commit"],
    target: "git",
    Icon: GitBranch,
  },
  {
    id: "open-tasks",
    label: "Open Tasks",
    keywords: ["tasks", "schedule", "scheduled", "cron"],
    target: "tasks",
    Icon: CalendarClock,
  },
  {
    id: "open-projects",
    label: "Open Projects",
    keywords: ["projects", "folders", "repos", "repositories"],
    target: "projects",
    Icon: FolderKanban,
  },
  {
    id: "open-shortcuts",
    label: "Keyboard shortcuts",
    keywords: ["keys", "hotkeys", "shortcuts", "help"],
    target: "shortcuts",
    Icon: Keyboard,
  },
  {
    id: "open-guide",
    label: "What Stoa can do",
    keywords: ["guide", "help", "features", "tour"],
    target: "guide",
    Icon: Compass,
  },
];

/**
 * Quick session + code/output switcher (Cmd/Ctrl-K). Commands are limited to
 * retained destinations whose callbacks are actually wired.
 */
export function QuickSwitcher({
  sessions,
  open,
  onOpenChange,
  onSelectSession,
  onSelectFile,
  currentSessionId,
  activeSessionWorkingDir,
  sessionStatuses,
  onNewSession,
  onOpenSearch,
  onOpenFiles,
  onOpenGit,
  onShowTasks,
  onShowProjects,
  onShowShortcuts,
  onShowGuide,
}: QuickSwitcherProps) {
  const { isMobile } = useViewport();
  const [mode, setMode] = useState<SwitcherMode>("sessions");
  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [recents, setRecents] = useState<string[]>([]);
  const [pins, setPins] = useState<string[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const onCloseAutoFocus = useDialogOpenerFocus(open);

  const { data: ripgrepAvailable } = useRipgrepAvailable();

  const commands: (QuickCommand & { icon: React.ReactNode })[] = useMemo(() => {
    const handlers: Record<
      RetainedCommandSpec["target"],
      (() => void) | undefined
    > = {
      "new-session": onNewSession,
      search: onOpenSearch,
      files: onOpenFiles,
      git: onOpenGit,
      tasks: onShowTasks,
      projects: onShowProjects,
      shortcuts: onShowShortcuts,
      guide: onShowGuide,
    };
    const out: (QuickCommand & { icon: React.ReactNode })[] = [];
    for (const spec of RETAINED_COMMAND_SPECS) {
      const run = handlers[spec.target];
      if (!run) continue;
      const Icon = spec.Icon;
      out.push({
        id: spec.id,
        label: spec.label,
        keywords: [...spec.keywords],
        run,
        icon: <Icon className="h-4 w-4" />,
      });
    }
    return out;
  }, [
    onNewSession,
    onOpenSearch,
    onOpenFiles,
    onOpenGit,
    onShowTasks,
    onShowProjects,
    onShowShortcuts,
    onShowGuide,
  ]);

  const filteredCommands = useMemo(
    () =>
      filterCommands(commands, query) as (QuickCommand & {
        icon: React.ReactNode;
      })[],
    [commands, query]
  );

  const filteredSessions = useMemo(() => {
    const matches = searchSessions(sessions, query, MAX_PALETTE_SESSIONS);
    return query.trim() ? matches : rankWithRecents(matches, recents, pins);
  }, [sessions, query, recents, pins]);

  const totalResults = filteredCommands.length + filteredSessions.length;

  useEffect(() => {
    if (open) {
      setMode("sessions");
      setQuery("");
      setSelectedIndex(0);
      const storage = paletteStorage();
      if (storage) {
        setRecents(getRecents(storage));
        setPins(getPins(storage));
      }
      const timer = window.setTimeout(() => inputRef.current?.focus(), 50);
      return () => window.clearTimeout(timer);
    }
  }, [open]);

  useEffect(() => {
    if (ripgrepAvailable === false && mode === "code") {
      setMode("sessions");
    }
  }, [ripgrepAvailable, mode]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, mode]);

  useEffect(() => {
    setSelectedIndex((i) =>
      Math.max(0, Math.min(i, Math.max(0, totalResults - 1)))
    );
  }, [totalResults]);

  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>(`[data-palette-index="${selectedIndex}"]`)
      ?.scrollIntoView?.({ block: "nearest" });
  }, [selectedIndex]);

  const selectSession = useCallback(
    (id: string) => {
      const storage = paletteStorage();
      if (storage) setRecents(recordRecent(storage, id));
      onSelectSession(id);
      onOpenChange(false);
    },
    [onSelectSession, onOpenChange]
  );

  const handleTogglePin = useCallback(
    (id: string) => {
      const storage = paletteStorage();
      if (!storage) return;
      const highlightedId =
        selectedIndex < filteredSessions.length
          ? filteredSessions[selectedIndex]?.id
          : null;
      const nextPins = togglePin(storage, id);
      setPins(nextPins);
      if (highlightedId && !query.trim()) {
        const reordered = rankWithRecents(
          searchSessions(sessions, query, MAX_PALETTE_SESSIONS),
          recents,
          nextPins
        );
        const nextIndex = reordered.findIndex((s) => s.id === highlightedId);
        if (nextIndex >= 0) setSelectedIndex(nextIndex);
      }
    },
    [selectedIndex, filteredSessions, query, sessions, recents]
  );

  const activateSelected = useCallback(() => {
    if (selectedIndex >= 0 && selectedIndex < filteredSessions.length) {
      const session = filteredSessions[selectedIndex];
      if (session) selectSession(session.id);
      return;
    }
    const command = filteredCommands[selectedIndex - filteredSessions.length];
    if (command) {
      onOpenChange(false);
      command.run();
    }
  }, [
    selectedIndex,
    filteredCommands,
    filteredSessions,
    selectSession,
    onOpenChange,
  ]);

  const availableModes = useMemo<SwitcherMode[]>(() => {
    const m: SwitcherMode[] = ["sessions"];
    if (ripgrepAvailable !== false) m.push("code");
    m.push("output");
    return m;
  }, [ripgrepAvailable]);

  const handleKeyDown = useCallback(
    (e: React.KeyboardEvent) => {
      if (e.key === "Tab") {
        e.preventDefault();
        setMode((m) => {
          const i = availableModes.indexOf(m);
          return availableModes[(i + 1) % availableModes.length];
        });
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        onOpenChange(false);
        return;
      }
      if (
        mode !== "sessions" ||
        e.nativeEvent.isComposing ||
        totalResults === 0
      )
        return;
      switch (e.key) {
        case "ArrowDown":
          e.preventDefault();
          setSelectedIndex((prev) => Math.min(prev + 1, totalResults - 1));
          break;
        case "ArrowUp":
          e.preventDefault();
          setSelectedIndex((prev) => Math.max(prev - 1, 0));
          break;
        case "Enter":
          e.preventDefault();
          activateSelected();
          break;
      }
    },
    [mode, availableModes, totalResults, activateSelected, onOpenChange]
  );

  const formatTime = (dateStr: string | null) => {
    if (!dateStr) return "";
    const now = new Date();
    const date = parseDbTimestamp(dateStr);
    const diff = now.getTime() - date.getTime();
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return "just now";
    if (mins < 60) return `${mins}m ago`;
    const hours = Math.floor(mins / 60);
    if (hours < 24) return `${hours}h ago`;
    return `${Math.floor(hours / 24)}d ago`;
  };

  const handleSelectFile = useCallback(
    (file: string, line: number) => {
      onOpenChange(false);
      onSelectFile?.(file, line);
    },
    [onOpenChange, onSelectFile]
  );

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        onCloseAutoFocus={onCloseAutoFocus}
        sheet={isMobile}
        className="gap-0 overflow-hidden p-0 sm:max-w-md"
      >
        <DialogHeader className="sr-only">
          <DialogTitle>Switch Session / Search</DialogTitle>
        </DialogHeader>

        {/* Mode Toggle */}
        <div className="border-border flex gap-2 border-b p-2">
          <button
            type="button"
            aria-pressed={mode === "sessions"}
            onClick={() => setMode("sessions")}
            className={cn(
              "rounded-full px-3 py-1 text-sm transition-colors",
              mode === "sessions"
                ? "bg-sidebar-accent text-foreground"
                : "hover:bg-accent"
            )}
          >
            Sessions
          </button>
          {ripgrepAvailable === false ? (
            <span
              title="Ripgrep is bundled with Stoa — check installation"
              className="cursor-not-allowed rounded-full px-3 py-1 text-sm opacity-40"
            >
              Code Search
            </span>
          ) : (
            <button
              type="button"
              aria-pressed={mode === "code"}
              onClick={() => setMode("code")}
              className={cn(
                "rounded-full px-3 py-1 text-sm transition-colors",
                mode === "code"
                  ? "bg-sidebar-accent text-foreground"
                  : "hover:bg-accent"
              )}
            >
              Code Search
            </button>
          )}
          <button
            type="button"
            aria-pressed={mode === "output"}
            onClick={() => setMode("output")}
            title="Search agent output across your Claude sessions"
            className={cn(
              "rounded-full px-3 py-1 text-sm transition-colors",
              mode === "output"
                ? "bg-sidebar-accent text-foreground"
                : "hover:bg-accent"
            )}
          >
            Output
          </button>
        </div>

        {/* Search Input */}
        <div className="border-border border-b p-3">
          <Input
            ref={inputRef}
            aria-label={
              mode === "code"
                ? "Search code"
                : mode === "output"
                  ? "Search agent output"
                  : "Search sessions and commands"
            }
            placeholder={
              mode === "output"
                ? "Search agent output (min 2 chars)..."
                : mode === "code"
                  ? "Search code in active session (min 3 chars)..."
                  : "Search sessions & commands..."
            }
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={handleKeyDown}
            className="h-10"
          />
        </div>

        {/* Content */}
        <div ref={listRef} className="max-h-[300px] overflow-y-auto py-2">
          {mode === "sessions" ? (
            totalResults === 0 ? (
              <div className="text-muted-foreground px-4 py-8 text-center text-sm">
                No matches found
              </div>
            ) : (
              <>
                {filteredSessions.length > 0 && (
                  <>
                    {filteredCommands.length > 0 && (
                      <div className="text-muted-foreground px-4 pt-1 pb-1 text-xs font-medium tracking-wide uppercase">
                        Sessions
                      </div>
                    )}
                    {filteredSessions.map((session, index) => {
                      const isCurrent = session.id === currentSessionId;
                      const isPinned = pins.includes(session.id);
                      const st = sessionStatuses?.[session.id];
                      const preview =
                        (st?.status === "running" ||
                          st?.status === "waiting") &&
                        st.lastLine?.trim()
                          ? st.lastLine.trim()
                          : null;
                      const rowIndex = index;
                      return (
                        <button
                          type="button"
                          key={session.id}
                          data-palette-index={rowIndex}
                          onClick={() => selectSession(session.id)}
                          className={cn(
                            "group flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors",
                            isCurrent && "bg-sidebar-accent/60",
                            rowIndex === selectedIndex
                              ? "bg-accent"
                              : "hover:bg-accent/50"
                          )}
                        >
                          <div className="bg-muted text-muted-foreground flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md">
                            {session.worktree_path ? (
                              <GitBranch className="h-4 w-4" />
                            ) : (
                              <Terminal className="h-4 w-4" />
                            )}
                          </div>

                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-2">
                              <span className="flex-shrink-0">
                                {statusGlyph(st?.status)}
                              </span>
                              <span className="truncate font-medium">
                                {session.name || "Unnamed Session"}
                              </span>
                              {isCurrent && (
                                <Check className="text-foreground h-3.5 w-3.5 flex-shrink-0" />
                              )}
                            </div>
                            {preview ? (
                              <div
                                className="text-muted-foreground truncate text-xs"
                                title={preview}
                              >
                                {preview}
                              </div>
                            ) : (
                              <div className="text-muted-foreground flex items-center gap-2 text-xs">
                                <span className="truncate">
                                  {session.working_directory
                                    ? baseName(session.working_directory)
                                    : "~"}
                                </span>
                                <span>•</span>
                                <span className="capitalize">
                                  {session.agent_type || "claude"}
                                </span>
                              </div>
                            )}
                          </div>

                          <div className="text-muted-foreground flex flex-shrink-0 items-center gap-1 text-xs">
                            <Clock className="h-3 w-3" />
                            <span>{formatTime(session.updated_at)}</span>
                          </div>

                          <span
                            title={
                              isPinned ? "Unpin session" : "Pin to top of ⌘K"
                            }
                            role="button"
                            tabIndex={-1}
                            aria-pressed={isPinned}
                            aria-label={
                              isPinned ? "Unpin session" : "Pin session"
                            }
                            onClick={(e) => {
                              e.stopPropagation();
                              handleTogglePin(session.id);
                            }}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                e.stopPropagation();
                                handleTogglePin(session.id);
                              }
                            }}
                            className={cn(
                              "hover:text-foreground flex-shrink-0 rounded p-1 transition-opacity",
                              isPinned
                                ? "text-foreground"
                                : "text-muted-foreground opacity-40 sm:opacity-0 sm:group-hover:opacity-100",
                              rowIndex === selectedIndex && "opacity-100"
                            )}
                          >
                            <Pin
                              className={cn(
                                "h-3.5 w-3.5",
                                isPinned && "fill-current"
                              )}
                            />
                          </span>
                        </button>
                      );
                    })}
                  </>
                )}

                {filteredCommands.length > 0 && (
                  <>
                    <div className="text-muted-foreground px-4 pt-2 pb-1 text-xs font-medium tracking-wide uppercase">
                      Commands
                    </div>
                    {filteredCommands.map((command, i) => {
                      const index = filteredSessions.length + i;
                      return (
                        <button
                          type="button"
                          key={command.id}
                          data-palette-index={index}
                          onClick={() => {
                            onOpenChange(false);
                            command.run();
                          }}
                          className={cn(
                            "flex w-full items-center gap-3 px-4 py-2.5 text-left transition-colors",
                            index === selectedIndex
                              ? "bg-accent"
                              : "hover:bg-accent/50"
                          )}
                        >
                          <div className="bg-muted text-muted-foreground flex h-8 w-8 flex-shrink-0 items-center justify-center rounded-md">
                            {command.icon}
                          </div>
                          <span className="truncate font-medium">
                            {command.label}
                          </span>
                        </button>
                      );
                    })}
                  </>
                )}
              </>
            )
          ) : mode === "code" ? (
            <CodeSearchResults
              workingDirectory={activeSessionWorkingDir || ""}
              query={query}
              onSelectFile={handleSelectFile}
            />
          ) : (
            <OutputSearchResults
              query={query}
              onSelectSession={selectSession}
            />
          )}
        </div>

        <div className="border-border text-muted-foreground flex items-center gap-4 border-t px-4 py-2 text-xs">
          <span>
            <kbd className="bg-muted rounded px-1.5 py-0.5">↑↓</kbd> navigate
          </span>
          <span>
            <kbd className="bg-muted rounded px-1.5 py-0.5">↵</kbd> select
          </span>
          <span>
            <kbd className="bg-muted rounded px-1.5 py-0.5">esc</kbd> close
          </span>
          <span className="ml-auto">
            <kbd className="bg-muted rounded px-1.5 py-0.5">Tab</kbd> switch
            mode
          </span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
