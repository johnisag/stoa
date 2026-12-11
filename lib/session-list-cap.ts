/**
 * The sidebar shows at most this many idle sessions per project; the rest sit
 * behind a "Show N more" row.
 */
export const IDLE_SESSION_CAP = 5;

export interface CappedSessions<T> {
  visible: T[];
  hiddenCount: number;
}

/**
 * Keeps order. A pinned session is always visible. Unpinned sessions are visible until `cap` of them
 * have been shown; the rest are hidden. cap < 0 is treated as 0; a fractional cap is floored.
 *
 * Pinned sessions do not use up the cap. It only filters and never reorders, so
 * Alt+Up and Alt+Down keep walking the order the user sees.
 */
export function capIdleSessions<T>(
  sessions: readonly T[],
  isPinned: (session: T) => boolean,
  cap: number = IDLE_SESSION_CAP
): CappedSessions<T> {
  const limit = Math.max(0, Math.floor(cap));
  const visible: T[] = [];
  let shown = 0;
  let hiddenCount = 0;
  for (const session of sessions) {
    if (isPinned(session)) visible.push(session);
    else if (shown < limit) {
      visible.push(session);
      shown++;
    } else hiddenCount++;
  }
  return { visible, hiddenCount };
}
