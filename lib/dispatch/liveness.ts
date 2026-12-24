import { getDb, queries, type Session } from "../db";
import { getSessionBackend } from "../session-backend";

/** One backend list per pass; null when listing fails so callers skip the tick. */
export async function sessionLiveness(): Promise<
  ((id: string | null) => boolean) | null
> {
  const db = getDb();
  let liveNames: Set<string>;
  try {
    liveNames = new Set(await getSessionBackend().list());
  } catch {
    return null;
  }
  return (sessionId: string | null): boolean => {
    if (!sessionId) return false;
    const s = queries.getSession(db).get(sessionId) as Session | undefined;
    return !!s && liveNames.has(s.tmux_name);
  };
}
