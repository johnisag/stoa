import type { LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";

/**
 * Legacy fleet-nav descriptor types kept only so not-yet-deleted excluded view
 * directories still typecheck. FLEET_NAV itself is empty: excluded fleet views
 * are not destinations of the app. Primary navigation lives in primary-nav.tsx.
 */
export interface FleetNavEntry {
  id: string;
  label: string;
  icon: LucideIcon;
  ariaLabel: string;
}

export const FLEET_NAV: readonly FleetNavEntry[] = [];

export function fleetNavEntry(id: string): FleetNavEntry {
  const entry = FLEET_NAV.find((e) => e.id === id);
  if (!entry) throw new Error(`Unknown fleet nav entry: ${id}`);
  return entry;
}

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
