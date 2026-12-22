/**
 * Manifest shortcuts + deep-link intake — the pure core.
 *
 * Inbound surfaces, one tiny grammar:
 *   - App shortcuts (long-press the installed icon) launch `/?action=<id>`;
 *   - A scheduled-task push deep-links to its exact occurrence via
 *     `/?action=tasks&schedule=<id>&run=<id>` (lib/schedule-notifications).
 * HomeContent reads the query once on mount, dispatches to the existing handlers
 * (New Session dialog / addViewTab), then strips the params so a reload can't
 * re-fire the action.
 *
 * Everything here is PURE (string in → decision out) so the grammar and the
 * id-safety clamping are unit-tested without a browser. Client-safe: zero
 * imports.
 */

/** The actions a home-screen shortcut (or a push deep link) may trigger. */
export const APP_ACTIONS = [
  "new-session",
  "board",
  "live-wall",
  "tasks",
] as const;
export type AppAction = (typeof APP_ACTIONS)[number];

export interface ParsedAppAction {
  action: AppAction;
  /**
   * Present only for tasks: the occurrence's schedule and run ids from a push
   * deep link. Each is validated (see safeDeepLinkId) and dropped when missing
   * or unsafe, so a malformed id never becomes a selector.
   */
  scheduleId?: string;
  occurrenceId?: string;
}

/**
 * A schedule/run id riding a deep link must be a plain selector value: 1–128
 * chars of [A-Za-z0-9._-] and no ".." (traversal-ish). URLSearchParams has
 * already decoded the value, so an encoded separator ("%2F") lands here decoded
 * and fails the charset. Undefined when missing/unsafe — `/?action=tasks` alone
 * still opens the Tasks view.
 */
function safeDeepLinkId(value: string | null): string | undefined {
  if (!value || value.length > 128) return undefined;
  if (!/^[A-Za-z0-9._-]+$/.test(value) || value.includes(".."))
    return undefined;
  return value;
}

/**
 * Parse `window.location.search` (or any query string) into an app action, or
 * null when there is none / it's unknown. Unknown actions are DROPPED, not
 * guessed — a stale or mistyped shortcut must degrade to a plain app open.
 */
export function parseAppAction(search: string): ParsedAppAction | null {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(
      search.startsWith("?") ? search.slice(1) : search
    );
  } catch {
    return null;
  }
  const raw = params.get("action");
  if (!raw || !(APP_ACTIONS as readonly string[]).includes(raw)) return null;
  const action = raw as AppAction;
  if (action === "tasks") {
    const link: ParsedAppAction = { action };
    const scheduleId = safeDeepLinkId(params.get("schedule"));
    if (scheduleId) link.scheduleId = scheduleId;
    const occurrenceId = safeDeepLinkId(params.get("run"));
    if (occurrenceId) link.occurrenceId = occurrenceId;
    return link;
  }
  return { action };
}
