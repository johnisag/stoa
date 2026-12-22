/**
 * My Stoa offline drafts (MY-016): an input that never reached the server stays
 * a LOCAL unsent draft, kept in localStorage per conversation ("new" = a
 * conversation that has not been created yet). It enters history only after the
 * server accepts a send. Deliberately NOT the terminal offline prompt queue —
 * one-shot assistant turns are never queued.
 */

const DRAFT_PREFIX = "stoa:myStoaDraft:";

function key(id: string): string {
  return `${DRAFT_PREFIX}${id}`;
}

/** Read the unsent draft for a conversation id (or "new"). SSR-safe. */
export function loadDraft(conversationId: string): string | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(key(conversationId));
    return raw === null || raw.length === 0 ? null : raw;
  } catch {
    return null; // Private mode / blocked storage must never break the view.
  }
}

/** Persist the unsent draft (empty string clears). SSR-safe, best effort. */
export function saveDraft(conversationId: string, text: string): void {
  if (typeof window === "undefined") return;
  try {
    if (text.length === 0) {
      window.localStorage.removeItem(key(conversationId));
    } else {
      window.localStorage.setItem(key(conversationId), text);
    }
  } catch {
    // Storage full/blocked: the draft simply stays in the composer only.
  }
}

export function clearDraft(conversationId: string): void {
  saveDraft(conversationId, "");
}

/** Whether an unsent draft is kept for this conversation (list-row marker). */
export function hasDraft(conversationId: string): boolean {
  return loadDraft(conversationId) !== null;
}
