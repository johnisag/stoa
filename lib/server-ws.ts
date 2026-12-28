/**
 * Shared browser-facing WebSocket send/close primitives for server.ts.
 *
 * Once a socket's queued outbound bytes exceed the cap (or a send throws), the
 * viewer is closed WITHOUT an `error` or `exit` frame: clients treat a bare close
 * as a reconnect signal and repaint from a fresh snapshot. Pure/injected via the
 * `ws` socket surface so backpressure boundaries are unit-testable.
 */
import { WebSocket } from "ws";

/** Matches AttachSession's 4 MiB attach-backlog ceiling. */
export const WS_MAX_BUFFERED_BYTES = 4 * 1024 * 1024;

export function closeViewerSocket(
  ws: WebSocket,
  beforeClose?: () => void
): void {
  try {
    beforeClose?.();
  } catch {
    // Detach is best-effort during teardown.
  }
  try {
    if (
      ws.readyState === WebSocket.OPEN ||
      ws.readyState === WebSocket.CONNECTING
    ) {
      ws.close();
    }
  } catch {
    try {
      ws.terminate();
    } catch {
      // Already gone.
    }
  }
}

/**
 * Bounded JSON sender for a browser-facing WebSocket. Once `bufferedAmount`
 * exceeds the cap (or a send throws), the socket is closed WITHOUT emitting an
 * `error` or `exit` frame and `false` is returned so no more frames are sent.
 */
export function makeBoundedSender(
  ws: WebSocket,
  onBackpressureClose?: () => void
): (obj: unknown) => boolean {
  return (obj: unknown): boolean => {
    if (ws.readyState !== WebSocket.OPEN) return false;
    if (ws.bufferedAmount > WS_MAX_BUFFERED_BYTES) {
      closeViewerSocket(ws, onBackpressureClose);
      return false;
    }
    try {
      ws.send(JSON.stringify(obj));
      return true;
    } catch {
      closeViewerSocket(ws, onBackpressureClose);
      return false;
    }
  };
}
