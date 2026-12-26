import { getSessionBackend } from "./session-backend";
import { statusDetector, type SessionStatus } from "./status-detector";
import {
  backendKeyForSession,
  getManagedSessionPattern,
  getSessionIdFromName,
} from "./providers/registry";
import { getDb, queries, type Session } from "./db";

type StatusDetail = Awaited<ReturnType<typeof statusDetector.getStatusDetail>>;

export interface ManagedStatus {
  /** Session id, parsed from the `{provider}-{id}` managed name. */
  id: string;
  /** The managed session name (backend key). */
  name: string;
  status: SessionStatus;
  lastLine: string;
  /** Rate-limit state read off the same rendered capture, or null if not limited. */
  rateLimit: StatusDetail["rateLimit"];
  /** Detected interactive prompt on the rendered screen, or null. */
  prompt: StatusDetail["prompt"];
}

const MANAGED = getManagedSessionPattern();

/**
 * {id, status, lastLine, ...} for every Stoa session, via the SAME backend +
 * status detector the /api/sessions/status poll uses. Status is always read
 * from the RENDERED screen (never the raw output stream). Drives the
 * server-side /ws/events broadcaster and the idle prompt-queue delivery tick.
 * Best-effort — a session that errors mid-capture is skipped, and
 * getSessionBackend() is called at run time (not module load) so it reflects
 * the finalized Tier-1/2 decision.
 */
export async function computeManagedStatuses(): Promise<ManagedStatus[]> {
  let rows: Session[];
  try {
    rows = queries.getAllSessions(getDb()).all() as Session[];
  } catch {
    // Status capture is an observation boundary; without session ownership
    // state, fail closed and emit nothing.
    return [];
  }
  const idByKey = new Map(rows.map((s) => [backendKeyForSession(s), s.id]));

  const backend = getSessionBackend();
  let names: string[];
  try {
    names = (await backend.list()).filter(
      (name) => idByKey.has(name) || MANAGED.test(name)
    );
  } catch {
    return [];
  }
  const out: ManagedStatus[] = [];
  await Promise.all(
    names.map(async (name) => {
      try {
        const { status, lastLine, rateLimit, prompt } =
          await statusDetector.getStatusDetail(name);
        out.push({
          id: idByKey.get(name) ?? getSessionIdFromName(name),
          name,
          status,
          lastLine,
          rateLimit,
          prompt,
        });
      } catch {
        // Session vanished / capture failed — skip; the client poll backstops.
      }
    })
  );
  return out;
}

export interface StatusDelta {
  id: string;
  name: string;
  status: SessionStatus;
  lastLine: string;
  /** Rate-limit state, so the client can badge "limited / resets in N". */
  rateLimit: StatusDetail["rateLimit"];
  /** Whether the session is at an ACTUAL prompt (a question awaiting Y/n/approve),
   * vs merely "waiting" because it finished its turn — so the card shows
   * approve/reject only when there's something to approve. */
  hasPrompt: boolean;
}

// One snapshot value per session, so a diff is a cheap string compare. NUL
// separates the fields (can't appear in a status, rendered line, or our marker) —
// rateLimit is included so a limit appearing/clearing broadcasts a delta.
const snapKey = (s: {
  status: SessionStatus;
  lastLine: string;
  rateLimit: StatusDetail["rateLimit"];
  prompt: StatusDetail["prompt"];
}) =>
  `${s.status}\0${s.lastLine}\0${
    s.rateLimit ? `${s.rateLimit.reason}@${s.rateLimit.resetAt ?? ""}` : ""
  }\0${s.prompt ? "p" : ""}`;

/**
 * Entries that CHANGED vs the previous snapshot (new id, different status, or
 * different last line) — exactly what the broadcaster pushes. Pure → unit-tested.
 * Disappeared sessions aren't emitted here; the client's status poll reconciles
 * removals (a session gone from the list reads as dead).
 */
export function diffStatuses(
  prev: Map<string, string>,
  curr: ManagedStatus[]
): StatusDelta[] {
  const deltas: StatusDelta[] = [];
  for (const s of curr) {
    if (prev.get(s.id) !== snapKey(s)) {
      deltas.push({
        id: s.id,
        name: s.name,
        status: s.status,
        lastLine: s.lastLine,
        rateLimit: s.rateLimit,
        hasPrompt: s.prompt != null,
      });
    }
  }
  return deltas;
}

/** Snapshot the current statuses for the next diff. */
export function snapshotStatuses(curr: ManagedStatus[]): Map<string, string> {
  return new Map(curr.map((s) => [s.id, snapKey(s)]));
}

/** Status transition kinds shared with notification button labels (pure type). */
export type PushEventKind = "waiting" | "error" | "done";
