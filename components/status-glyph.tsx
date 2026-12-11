import type { SessionStatus } from "./views/types";

type StatusValue = SessionStatus["status"];

/**
 * Small status dot: 8 px and static, because nothing in the shell animates at
 * rest. The single source of the status dot for session rows, the sidebar rail,
 * the quick switcher and the attention bar, so they all render status the same
 * way. Running has a halo, error is a diamond and stopped a hollow ring. Idle and
 * waiting share the plain dot and differ only in colour: the idle dot stays quiet
 * on purpose, so a caller that must tell them apart says "needs you" in its text
 * or accessible name.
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
