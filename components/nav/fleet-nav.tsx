import type { LucideIcon } from "lucide-react";
import {
  BarChart3,
  Rocket,
  Workflow,
  Inbox,
  Columns3,
  Bell,
  Compass,
  Command,
  NotebookPen,
  LayoutGrid,
  Gauge,
  TerminalSquare,
  History,
  KeyRound,
  Network,
  CalendarClock,
  FolderKanban,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/**
 * Single source of truth for the fleet's destinations. The phone's More > Go to
 * menu (`MobileTabBar`) and the views' title-bar buttons render from this
 * descriptor, and the Settings & tools menu (`components/nav/settings-menu.ts`)
 * is held against it by tests, so the surfaces can't silently drift apart again.
 *
 * The `aria-label`s here are the canonical, descriptive ones (e.g. "Dispatch
 * (GitHub issues to agents)"). The onClick handlers DIFFER per surface — they
 * are wired by each surface, not stored here.
 */
export interface FleetNavEntry {
  /** Stable identifier (used as the React key and in tests). */
  id: string;
  /** Tooltip title — the short, human label. */
  label: string;
  /** The lucide icon component for this destination. */
  icon: LucideIcon;
  /** Canonical, descriptive accessible name. */
  ariaLabel: string;
}

export const FLEET_NAV: readonly FleetNavEntry[] = [
  {
    id: "insight",
    label: "Insight",
    icon: BarChart3,
    ariaLabel: "Insight (analytics over the audit ledger)",
  },
  {
    id: "dispatch",
    label: "Dispatch",
    icon: Rocket,
    ariaLabel: "Dispatch (GitHub issues to agents)",
  },
  {
    id: "workflows",
    label: "Workflows",
    icon: Workflow,
    ariaLabel: "Workflows (build and run an agent pipeline)",
  },
  {
    id: "verdict-inbox",
    label: "Verdict Inbox",
    icon: Inbox,
    ariaLabel: "Verdict Inbox (the fleet review queue)",
  },
  {
    id: "fleet-board",
    label: "Runs",
    icon: Columns3,
    ariaLabel: "Runs (fleet and workflow execution, attention first)",
  },
  {
    id: "fleet-management",
    label: "Fleet Management",
    icon: Network,
    ariaLabel: "Fleet Management (plan and maintain agent fleets)",
  },
  {
    id: "live-wall",
    label: "Live Wall",
    icon: LayoutGrid,
    ariaLabel: "Live Wall (read-only grid of agent terminals)",
  },
  {
    id: "agent-monitor",
    label: "Agent Monitor",
    icon: Gauge,
    ariaLabel:
      "Agent Monitor (per-session telemetry — model, tokens, context, cost)",
  },
  {
    id: "activity",
    label: "Activity",
    icon: History,
    ariaLabel:
      "Activity (the raw audit-event timeline — filterable, CSV/JSON export)",
  },
  {
    id: "tasks",
    label: "Tasks",
    icon: CalendarClock,
    ariaLabel: "Tasks (scheduled tasks and attention)",
  },
  {
    id: "projects",
    label: "Projects",
    icon: FolderKanban,
    ariaLabel: "Projects (repository context and defaults)",
  },
  {
    id: "notes",
    label: "Notes",
    icon: NotebookPen,
    ariaLabel: "Notes (shared knowledge base)",
  },
  {
    id: "commands",
    label: "Commands",
    icon: TerminalSquare,
    ariaLabel: "Commands (author native slash commands)",
  },
  {
    id: "sharing",
    label: "Sharing",
    icon: KeyRound,
    ariaLabel: "Sharing & devices (named revocable access links)",
  },
  {
    id: "notifications",
    label: "Notifications",
    icon: Bell,
    ariaLabel: "Notifications (sound, per-event toggles, push)",
  },
  {
    id: "guide",
    label: "What Stoa can do",
    icon: Compass,
    ariaLabel: "What Stoa can do — feature guide",
  },
  {
    id: "quick-switch",
    label: "Quick switch",
    icon: Command,
    ariaLabel: "Quick switch (Cmd/Ctrl+K)",
  },
] as const;

/** Look up a single entry by id (throws if the id is unknown). */
export function fleetNavEntry(id: string): FleetNavEntry {
  const entry = FLEET_NAV.find((e) => e.id === id);
  if (!entry) throw new Error(`Unknown fleet nav entry: ${id}`);
  return entry;
}

/** One {@link FleetNavEntry} as a tooltipped icon button in a view's title bar. */
export function NavIconButton({
  entry,
  onClick,
}: {
  entry: FleetNavEntry;
  onClick: () => void;
}) {
  const Icon = entry.icon;
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={entry.ariaLabel}
          onClick={onClick}
          // UI-007: a 44 px phone hit area, back to the 32 px desktop icon row.
          className="h-11 w-11 md:h-8 md:w-8"
        >
          <Icon className="h-4 w-4" />
        </Button>
      </TooltipTrigger>
      <TooltipContent side="bottom">
        <p>{entry.label}</p>
      </TooltipContent>
    </Tooltip>
  );
}
