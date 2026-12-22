/**
 * The serialized Web Push payload shape — the wire contract between the server
 * (lib/push.ts sender) and the service worker (app/sw.ts receiver). Kept in its
 * own module with ZERO runtime imports so the SW can `import type` it without
 * pulling in lib/push.ts's node-only deps (web-push, fs, crypto). Both sides
 * referencing this one type means a field rename can't silently break action
 * routing — tsc flags the mismatch.
 */
/**
 * Occurrence statuses (assistant-and-scheduled-tasks §6.4) worth a Web Push —
 * §8: only these four notify; every other status (scheduled, dispatching,
 * running, delivered, completed, succeeded, skipped_overlap, canceled) updates
 * the task list without a push.
 */
export type ScheduleAttentionStatus =
  "waiting_approval" | "failed" | "interrupted" | "missed";

export interface PushPayload {
  title: string;
  body: string;
  tag?: string;
  url?: string;
  /** Session this push is about — routes notification actions back to it. */
  sessionId?: string;
  /**
   * The transition this push reports (#52). Rides the wire so the service worker
   * can apply the per-device display policy (silent-vs-loud + renotify) without
   * re-deriving it: "waiting"/"error" are needs-you (loud), "done" is a routine
   * completion (silent banner). "schedule" is a scheduled-task occurrence that
   * needs you (lib/schedule-notifications) — loud like "waiting", but with no
   * session binding and no buttons: a tap can only open the occurrence.
   * Absent/unknown ⇒ the SW treats it as loud.
   */
  kind?: "waiting" | "error" | "done" | "schedule";
  /** Lock-screen action buttons (approve/reject/stop); see lib/notification-actions. */
  actions?: Array<{ action: string; title: string }>;
  /**
   * Diagnostic test push (from /api/push/test). The SW shows it even when a tab
   * is open on this device (the in-app suppression is skipped) so a user can
   * verify on demand exactly how the toast renders — text and action buttons —
   * without waiting for a session to reach "waiting".
   */
  test?: boolean;
}
