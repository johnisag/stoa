import { getSessionBackend } from "./session-backend";
import { statusDetector, type SessionStatus } from "./status-detector";
import type { RateLimitState } from "./rate-limit";
import type { PromptState, PromptKind } from "./auto-steer";
import {
  backendKeyForSession,
  getManagedSessionPattern,
  getSessionIdFromName,
} from "./providers/registry";
import { getDb, queries, type Session } from "./db";
import { isInteractiveSessionRole } from "./session-role";

export interface ManagedStatus {
  /** Session id, parsed from the `{provider}-{id}` managed name. */
  id: string;
  /** The managed session name (backend key). */
  name: string;
  status: SessionStatus;
  lastLine: string;
  /** Rate-limit state read off the same capture, or null if not limited. */
  rateLimit: RateLimitState | null;
  /** Detected interactive prompt read off the same capture (auto-steer), or null. */
  prompt: PromptState | null;
}

const MANAGED = getManagedSessionPattern();

/**
 * {id, status, lastLine} for every Stoa-managed session, via the SAME backend +
 * status detector the /api/sessions/status poll uses. Drives the server-side
 * /ws/events broadcaster (pushes live transitions to clients). Best-effort — a
 * session that errors mid-capture is skipped, and getSessionBackend() is called
 * at run time (not module load) so it reflects the finalized Tier-1/2 decision.
 */
export async function computeManagedStatuses(): Promise<ManagedStatus[]> {
  let rows: Session[];
  let protectedBackendKeys: Set<string>;
  try {
    rows = queries.getAllSessions(getDb()).all() as Session[];
    protectedBackendKeys = new Set(
      rows
        .filter((session) => !isInteractiveSessionRole(session))
        .map(backendKeyForSession)
    );
  } catch {
    // Status capture is an observation boundary. If ownership cannot be
    // established, fail closed instead of risking broker output in events,
    // notifications, or Ask context.
    return [];
  }
  const idByKey = new Map(rows.map((s) => [backendKeyForSession(s), s.id]));

  const backend = getSessionBackend();
  let names: string[];
  try {
    names = (await backend.list()).filter(
      (name) =>
        (idByKey.has(name) || MANAGED.test(name)) &&
        !protectedBackendKeys.has(name)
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
  rateLimit: RateLimitState | null;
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
  rateLimit: RateLimitState | null;
  prompt: PromptState | null;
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

export type PushEventKind = "waiting" | "error" | "done";
export interface PushEvent {
  id: string;
  name: string;
  kind: PushEventKind;
  /** For a "waiting" event, the live prompt's kind — drives the one-tap Approve action
   *  (only a safe `affirmative`/`continue` prompt is approvable). Absent otherwise. */
  promptKind?: PromptKind | null;
}

/**
 * Meaningful status transitions worth a Web Push — mirrors the client's
 * checkStateChanges so closed-tab pushes match in-app alerts: → waiting (needs
 * input), → error, and running/waiting → idle (done). Skips the initial tick
 * (no prev) and unchanged statuses. Pure → unit-tested.
 */
export function detectPushEvents(
  prev: Map<string, SessionStatus>,
  curr: ManagedStatus[]
): PushEvent[] {
  const events: PushEvent[] = [];
  for (const s of curr) {
    const p = prev.get(s.id);
    if (p === undefined || p === s.status) continue;
    if (s.status === "waiting") {
      // A real prompt (Y/n / approve) → "needs your input" (approve/reject). No
      // prompt means the agent just FINISHED its turn → "done", not an approval
      // request — so we don't page (or show buttons) for a question that isn't there.
      events.push(
        s.prompt
          ? {
              id: s.id,
              name: s.name,
              kind: "waiting",
              promptKind: s.prompt.kind,
            }
          : { id: s.id, name: s.name, kind: "done" }
      );
    } else if (s.status === "error") {
      events.push({ id: s.id, name: s.name, kind: "error" });
    } else if (s.status === "idle" && (p === "running" || p === "waiting")) {
      events.push({ id: s.id, name: s.name, kind: "done" });
    }
  }
  return events;
}

/** Status-only snapshot (for push transition detection). */
export function statusById(curr: ManagedStatus[]): Map<string, SessionStatus> {
  return new Map(curr.map((s) => [s.id, s.status]));
}
