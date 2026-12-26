/**
 * The `/ws/events` broadcast seam. The WebSocket server lives in server.ts; a
 * service that changes state behind a React Query cache (scheduled tasks and
 * occurrences) announces it here and the server forwards it to every
 * connected client, which refetches the invalidated ids. Payloads carry ids
 * only — never message, prompt, or terminal content.
 *
 * Without a registered broadcaster (tests, one-off scripts) publishing is a
 * no-op: clients then fall back to their slower polling.
 */

type Broadcaster = (event: unknown) => void;

/**
 * On globalThis (pattern: lib/prompt-queue.ts, pty/registry.ts): server.ts runs
 * through tsx while Next compiles the API routes into their own module graph, so
 * both sides load a separate copy of this module. With a module-local variable
 * the routes' copy had no broadcaster, so every API-driven `task_changed`
 * (create/pause/resume/run/delete) was silently dropped and clients fell back to
 * polling. One Node process gets one broadcaster.
 */
const shared = globalThis as typeof globalThis & {
  __stoaEventBroadcaster?: Broadcaster | null;
};

/** Called once by server.ts with its `/ws/events` sender. */
export function registerEventBroadcaster(fn: Broadcaster | null): void {
  shared.__stoaEventBroadcaster = fn;
}

export function broadcastServerEvent(event: unknown): void {
  const broadcaster = shared.__stoaEventBroadcaster;
  if (!broadcaster) return;
  try {
    broadcaster(event);
  } catch (err) {
    console.error("server event broadcast failed:", err);
  }
}
