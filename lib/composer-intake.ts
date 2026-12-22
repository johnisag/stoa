/**
 * One-shot handoff of composer text into the My Stoa view (MY-003): the command
 * palette stores a typed request here and opens My Stoa; the view takes it —
 * on mount, or through the subscription while it is already open (view tabs
 * stay mounted while hidden). NOTHING is sent or executed by the giver.
 *
 * Module-level state (client-only, one window): the value is consumed once per
 * handoff. Client-safe: zero imports.
 */

/** A multi-page paste must not become an unbounded string in memory. */
const MAX_COMPOSER_CHARS = 64 * 1024;

let pending: string | null = null;
const listeners = new Set<() => void>();

/** Store text to prefill My Stoa's composer with (clamped to 64 KiB). */
export function setPendingComposerText(text: string): void {
  pending = text.slice(0, MAX_COMPOSER_CHARS);
  for (const notify of listeners) notify();
}

/** Read and clear the stored text — a later call returns null. */
export function takePendingComposerText(): string | null {
  const value = pending;
  pending = null;
  return value;
}

/**
 * Subscribe to handoff arrivals, so a My Stoa view that is already open
 * consumes text set after it mounted. Returns an unsubscribe function.
 */
export function subscribePendingComposerText(notify: () => void): () => void {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}
