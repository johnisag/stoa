/**
 * The `/ws/events` broadcast seam. The WebSocket server lives in server.ts; a
 * service that changes state behind a React Query cache (assistant turns,
 * scheduled occurrences) announces it here and the server forwards it to every
 * connected client, which refetches the invalidated ids. Payloads carry ids
 * only — never message, prompt, or terminal content.
 *
 * Without a registered broadcaster (tests, one-off scripts) publishing is a
 * no-op: clients then fall back to their slower polling.
 */

type Broadcaster = (event: unknown) => void;

let broadcaster: Broadcaster | null = null;

/** Called once by server.ts with its `/ws/events` sender. */
export function registerEventBroadcaster(fn: Broadcaster | null): void {
  broadcaster = fn;
}

export function broadcastServerEvent(event: unknown): void {
  if (!broadcaster) return;
  try {
    broadcaster(event);
  } catch (err) {
    console.error("server event broadcast failed:", err);
  }
}
