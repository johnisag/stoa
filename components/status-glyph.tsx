import type { SessionStatus } from "./views/types";

type StatusValue = SessionStatus["status"];

/**
 * Small status dot: 8 px and static, because nothing in the shell animates at
 * rest. The single source of the status dot for session rows, the sidebar rail,
 * the quick switcher and the attention bar, so they all render status the same
 * way. The shapes differ (running has a halo, error is a diamond, stopped is a
 * hollow ring) so state does not depend on colour alone; idle and waiting share
 * the plain dot, so a caller that must tell them apart says "needs you" in its
 * text or accessible name. Idle is the most common row state, so it uses the
 * full muted-foreground (at least 3.89:1 on the page in every theme); only the
 * stopped ring is faint. The four filled dots opt out of forced colours: Windows
 * High Contrast would paint their fill in the page colour and they would vanish.
 * The stopped ring needs nothing, as its border is forced to a visible colour.
 */
export function statusGlyph(status: StatusValue | undefined) {
  switch (status) {
    case "running":
      return (
        <span
          aria-hidden="true"
          className="bg-status-running ring-status-running/25 block size-2 shrink-0 rounded-full ring-2 forced-color-adjust-none"
        />
      );
    case "waiting":
      return (
        <span
          aria-hidden="true"
          className="bg-status-waiting block size-2 shrink-0 rounded-full forced-color-adjust-none"
        />
      );
    case "error":
      return (
        <span
          aria-hidden="true"
          className="bg-status-error block size-2 shrink-0 rotate-45 rounded-[1px] forced-color-adjust-none"
        />
      );
    case "idle":
      return (
        <span
          aria-hidden="true"
          className="bg-muted-foreground block size-2 shrink-0 rounded-full forced-color-adjust-none"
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
