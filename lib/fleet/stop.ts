import { getDb, queries, type Session } from "@/lib/db";
import { backendKeyForSession } from "@/lib/providers/registry";
import { getSessionBackend } from "@/lib/session-backend";

/** Best-effort stop with an explicit postcondition; false means operator attention. */
export async function stopFleetSession(
  sessionId: string,
  finalStatus: "completed" | "failed" = "failed"
): Promise<boolean> {
  const db = getDb();
  const session = queries.getSession(db).get(sessionId) as Session | undefined;
  if (!session) return true;
  const backend = getSessionBackend();
  const key = backendKeyForSession(session);
  try {
    await backend.kill(key).catch(() => undefined);
    if (await backend.exists(key)) return false;
  } catch {
    return false;
  }
  queries.updateWorkerStatus(db).run(finalStatus, sessionId);
  return true;
}
