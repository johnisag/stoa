import {
  CalendarClock,
  FolderKanban,
  FolderOpen,
  GitBranch,
  Search,
  Terminal,
} from "lucide-react";
import type { ComponentType } from "react";
import type { ViewKind } from "@/lib/panes";

/**
 * Display metadata (label + icon) for the six internal view kinds, keyed by
 * their internal view ID in lib/panes.ts (terminal is session tabs; the other
 * five are the primary nav destinations). The RENDER wiring lives in
 * components/Pane (which has the handler closures); this is the shared display
 * half, used by the tab bars so the label/icon for a view live in ONE place.
 */
export interface ViewMeta {
  label: string;
  Icon: ComponentType<{ className?: string }>;
}

// A full Record (not Partial): adding a ViewKind without display metadata is a
// type error instead of a tab that silently renders as "New Tab" with no icon.
export const VIEW_META: Record<ViewKind, ViewMeta> = {
  terminal: { label: "Sessions", Icon: Terminal },
  projects: { label: "Projects", Icon: FolderKanban },
  tasks: { label: "Tasks", Icon: CalendarClock },
  search: { label: "Search", Icon: Search },
  files: { label: "Files", Icon: FolderOpen },
  git: { label: "Git", Icon: GitBranch },
};

/** The display metadata for a tab's view, or undefined for an unknown/legacy one. */
export function viewMeta(view: ViewKind | undefined): ViewMeta | undefined {
  // Own keys only: a corrupted persisted `view` like "constructor" must not
  // resolve to an inherited Object member (an undefined Icon crashes the tab).
  return view && Object.prototype.hasOwnProperty.call(VIEW_META, view)
    ? VIEW_META[view]
    : undefined;
}

/** The tab-strip icon for a view (null for a legacy tab without a view). */
export function ViewTabIcon({
  view,
  className,
}: {
  view: ViewKind | undefined;
  className?: string;
}) {
  const meta = viewMeta(view);
  if (!meta) return null;
  const Icon = meta.Icon;
  return <Icon className={className} />;
}
