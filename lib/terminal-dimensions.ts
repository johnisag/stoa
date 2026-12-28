/**
 * Shared terminal dimension bound for every socket / IPC / PTY resize seam.
 *
 * Dimensions arrive from untrusted browser WebSocket JSON frames and Tier-2
 * daemon IPC messages. Unbounded or non-integer values can poison cached sizes
 * (`AttachSession.lastSize`, `host.ts` `gate.lastResize`, `PtySession._size` or
 * its per-client min-size map) or force headless xterm / ConPTY to allocate or
 * resize an absurd grid. One pure module owns the bound and predicate so no two
 * layers disagree. Pure TypeScript with zero Node builtins (client-safe).
 */
export const MAX_TERMINAL_DIMENSION = 1000;

export function isValidTerminalDimension(n: unknown): n is number {
  return (
    typeof n === "number" &&
    Number.isInteger(n) &&
    n > 0 &&
    n <= MAX_TERMINAL_DIMENSION
  );
}

export function isValidTerminalSize(cols: unknown, rows: unknown): boolean {
  return isValidTerminalDimension(cols) && isValidTerminalDimension(rows);
}
