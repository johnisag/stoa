/**
 * Pure helpers for launch deep links (?session=<id>, ?action=new-session,
 * and scheduled-task occurrence links ?action=tasks&schedule=…&run=…).
 * Self-contained (no share-intake module); client-safe, zero imports.
 */

export const APP_ACTIONS = ["new-session", "tasks"] as const;
export type AppAction = (typeof APP_ACTIONS)[number];

export interface ParsedAppAction {
  action: AppAction;
  /** Only for tasks: validated schedule and occurrence/run ids. */
  scheduleId?: string;
  occurrenceId?: string;
}

/** A session deep link: ?session=<id> — opens the app focused on a session. */
export interface SessionDeepLink {
  action: "open-session";
  sessionId: string;
}

export type ParsedDeepLink = ParsedAppAction | SessionDeepLink | null;

/**
 * A schedule/run id riding a deep link must be a plain selector value: 1–128
 * chars of [A-Za-z0-9._-] and no ".." (traversal-ish). Undefined when unsafe —
 * `/?action=tasks` alone still opens the Tasks view.
 */
function safeDeepLinkId(value: string | null): string | undefined {
  if (!value || value.length > 128) return undefined;
  if (!/^[A-Za-z0-9._-]+$/.test(value) || value.includes("..")) {
    return undefined;
  }
  return value;
}

/**
 * Parse `window.location.search` (or any query string) into a retained launch
 * action, a session deep link, or null. Retired fleet actions (board, live-wall,
 * etc.) and unknown actions are dropped to a plain app open.
 */
export function parseDeepLink(search: string): ParsedDeepLink {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(
      search.startsWith("?") ? search.slice(1) : search
    );
  } catch {
    return null;
  }

  // Session deep link takes precedence — it's the most specific intent.
  const sid = params.get("session");
  if (sid !== null) {
    if (/^[A-Za-z0-9_-]+$/.test(sid) && sid.length <= 128) {
      return { action: "open-session", sessionId: sid };
    }
    return null;
  }

  const raw = params.get("action");
  if (!raw || !(APP_ACTIONS as readonly string[]).includes(raw)) return null;
  if (raw === "tasks") {
    const link: ParsedAppAction = { action: "tasks" };
    const scheduleId = safeDeepLinkId(params.get("schedule"));
    if (scheduleId) link.scheduleId = scheduleId;
    const occurrenceId = safeDeepLinkId(params.get("run"));
    if (occurrenceId) link.occurrenceId = occurrenceId;
    return link;
  }
  return { action: "new-session" };
}

/** Build a session deep-link URL relative to the current origin. Pure → testable. */
export function sessionDeepLinkPath(sessionId: string): string {
  return `/?session=${encodeURIComponent(sessionId)}`;
}
