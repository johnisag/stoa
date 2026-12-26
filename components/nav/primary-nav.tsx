"use client";

import { createContext, useContext, type ReactNode } from "react";
import {
  CalendarClock,
  FolderKanban,
  FolderOpen,
  GitBranch,
  Search,
  Terminal,
  type LucideIcon,
} from "lucide-react";
import type { ViewKind } from "@/lib/panes";
import { formatChord, isMacPlatform } from "@/lib/keybindings";
import { cn } from "@/lib/utils";

/**
 * The six primary destinations, shared by the expanded sidebar (SidebarTop),
 * the collapsed icon rail (SidebarRail) and the phone drawer.
 * Sessions maps to the internal "terminal" view; the others use their own IDs.
 */
export interface PrimaryNavHandlers {
  onOpenSessions?: () => void;
  onOpenProjects?: () => void;
  onOpenTasks?: () => void;
  onOpenSearch?: () => void;
  onOpenFiles?: () => void;
  onOpenGit?: () => void;
}

export interface PrimaryNavItem {
  id: ViewKind;
  label: string;
  Icon: LucideIcon;
  handlerKey: keyof PrimaryNavHandlers;
}

export const PRIMARY_NAV_ITEMS: readonly PrimaryNavItem[] = [
  {
    id: "terminal",
    label: "Sessions",
    Icon: Terminal,
    handlerKey: "onOpenSessions",
  },
  {
    id: "projects",
    label: "Projects",
    Icon: FolderKanban,
    handlerKey: "onOpenProjects",
  },
  {
    id: "tasks",
    label: "Tasks",
    Icon: CalendarClock,
    handlerKey: "onOpenTasks",
  },
  {
    id: "search",
    label: "Search",
    Icon: Search,
    handlerKey: "onOpenSearch",
  },
  {
    id: "files",
    label: "Files",
    Icon: FolderOpen,
    handlerKey: "onOpenFiles",
  },
  {
    id: "git",
    label: "Git",
    Icon: GitBranch,
    handlerKey: "onOpenGit",
  },
];

export interface PrimaryNavContextValue {
  handlers: PrimaryNavHandlers;
  activeView?: ViewKind;
}

const PrimaryNavContext = createContext<PrimaryNavContextValue>({
  handlers: {},
});

export function PrimaryNavProvider({
  value,
  children,
}: {
  value: PrimaryNavContextValue;
  children: ReactNode;
}) {
  return (
    <PrimaryNavContext.Provider value={value}>
      {children}
    </PrimaryNavContext.Provider>
  );
}

export function usePrimaryNav(): PrimaryNavContextValue {
  return useContext(PrimaryNavContext);
}

const ROW =
  "text-foreground hover:bg-sidebar-accent/60 focus-visible:ring-ring/60 flex h-11 w-full items-center gap-2 rounded-md px-2 text-left text-sm outline-none transition-colors focus-visible:ring-2 focus-visible:ring-inset md:h-8";

/** The expanded sidebar / drawer primary destination list, in canonical order. */
export function PrimaryNav({
  fallbackHandlers,
}: {
  fallbackHandlers?: PrimaryNavHandlers;
}) {
  const { handlers: ctxHandlers, activeView } = usePrimaryNav();
  const isMac = isMacPlatform();

  return (
    <nav
      aria-label="Main navigation"
      className="flex flex-col gap-px px-1.5 py-1.5"
    >
      {PRIMARY_NAV_ITEMS.map((item) => {
        const onClick =
          ctxHandlers[item.handlerKey] ?? fallbackHandlers?.[item.handlerKey];
        const Icon = item.Icon;
        const isActive =
          activeView !== undefined &&
          (item.id === "terminal"
            ? activeView === "terminal"
            : item.id === activeView);
        return (
          <button
            key={item.id}
            type="button"
            onClick={onClick}
            className={cn(ROW, isActive && "bg-sidebar-accent/70 font-medium")}
          >
            <Icon className="text-muted-foreground h-4 w-4 shrink-0" />
            {item.label}
            {item.id === "search" && (
              <span
                aria-hidden="true"
                className="text-muted-foreground ml-auto hidden text-xs md:inline"
              >
                {formatChord("mod+k", isMac)}
              </span>
            )}
          </button>
        );
      })}
    </nav>
  );
}
