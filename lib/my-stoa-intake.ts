/**
 * One-shot handoff of a conversation into My Stoa. Tasks stores the id before
 * opening the registered view; My Stoa consumes it on mount or while an
 * already-mounted tab is hidden. Client-safe: zero imports.
 */

let pending: string | null = null;
const listeners = new Set<() => void>();

export function setPendingMyStoaConversation(conversationId: string): void {
  pending = conversationId;
  for (const notify of listeners) notify();
}

/** Read and clear the stored id — a later call returns null. */
export function takePendingMyStoaConversation(): string | null {
  const value = pending;
  pending = null;
  return value;
}

export function subscribePendingMyStoaConversation(
  notify: () => void
): () => void {
  listeners.add(notify);
  return () => {
    listeners.delete(notify);
  };
}
