import type { SessionStatus } from "./views/types";

type StatusValue = SessionStatus["status"];

/**
 * Small status dot: 8 px and static, because nothing in the shell animates at
 * rest. Single source so the sidebar rail, QuickSwitcher, and per-pane tabs all
 * render status identically (extracted from SidebarRail to avoid drift). The
 * shapes differ (running has a halo, waiting is a plain dot, error a diamond,
 * stopped a hollow ring) so the state does not depend on colour alone.
 */
export function statusGlyph(status: StatusValue | undefined) {
  switch (status) {
    case "running":
      return (
        <span
          aria-hidden="true"
          className="bg-status-running ring-status-running/25 block size-2 shrink-0 rounded-full ring-2"
        />
      );
    case "waiting":
      return (
        <span
          aria-hidden="true"
          className="bg-status-waiting block size-2 shrink-0 rounded-full"
        />
      );
    case "error":
      return (
        <span
          aria-hidden="true"
          className="bg-status-error block size-2 shrink-0 rotate-45 rounded-[1px]"
        />
      );
    case "idle":
      return (
        <span
          aria-hidden="true"
          className="bg-muted-foreground/50 block size-2 shrink-0 rounded-full"
        />
      );
    default:
      return (
        <span
          aria-hidden="true"
          className="border-muted-foreground/50 block size-2 shrink-0 rounded-full border"
        />
      );
  }
}
