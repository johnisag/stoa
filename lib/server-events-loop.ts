/**
 * `/ws/events` client set, broadcast seam, and status/prompt-queue tick loop
 * extracted from server.ts with compute, queue, backend, and detector seams
 * injected. Ticks only compute while a client listens or a queue is pending,
 * never stack a slow compute (`statusTickBusy`), and re-baseline the diff
 * snapshot whenever a new client connects so it receives full state.
 */
import { WebSocket } from "ws";
import {
  diffStatuses,
  snapshotStatuses,
  type ManagedStatus,
} from "./session-status";
import type { SessionBackend } from "./session-backend";
import {
  makeClaimWrite,
  queueActor,
  runWriteActor,
  type TickContext,
} from "./status-tick";
import { closeViewerSocket, WS_MAX_BUFFERED_BYTES } from "./server-ws";

export interface ServerEventLoopDeps {
  computeManagedStatuses: () => Promise<ManagedStatus[]>;
  hasAnyQueued: () => boolean;
  peekPrompt: (id: string) => string | null;
  dequeuePrompt: (id: string, expectedText: string) => void;
  getBackend: () => SessionBackend;
  acknowledge: (name: string) => void;
}

export interface ServerEventLoop {
  addClient: (ws: WebSocket) => void;
  broadcast: (obj: unknown) => void;
  tick: () => Promise<void>;
  clientCount: () => number;
  isBusy: () => boolean;
}

export function createServerEventLoop(
  deps: ServerEventLoopDeps
): ServerEventLoop {
  const eventClients = new Set<WebSocket>();
  let lastStatusSnapshot = new Map<string, string>();
  // Sessions with a queued prompt already sent this idle period (cleared when
  // the session next goes non-idle) — one prompt dispatch per idle, not per tick.
  const queueDispatched = new Set<string>();
  let statusTickBusy = false;

  const broadcastEvent = (obj: unknown) => {
    const data = JSON.stringify(obj);
    for (const ws of eventClients) {
      if (ws.readyState !== WebSocket.OPEN) {
        if (ws.readyState === WebSocket.CLOSED) eventClients.delete(ws);
        continue;
      }
      if (ws.bufferedAmount > WS_MAX_BUFFERED_BYTES) {
        // Slow consumer: drop it so its client reconnects and receives a fresh
        // full status snapshot instead of unbounded memory or silent gaps.
        eventClients.delete(ws);
        closeViewerSocket(ws);
        continue;
      }
      try {
        ws.send(data);
      } catch {
        eventClients.delete(ws);
        closeViewerSocket(ws);
      }
    }
  };

  const addClient = (ws: WebSocket) => {
    eventClients.add(ws);
    // Force the next tick to re-broadcast everything so the just-connected
    // client gets the current state (it merges deltas into its status cache).
    lastStatusSnapshot = new Map();
    ws.on("close", () => eventClients.delete(ws));
    ws.on("error", () => eventClients.delete(ws));
  };

  const tick = async (): Promise<void> => {
    const wsListening = eventClients.size > 0;
    const queuesPending = deps.hasAnyQueued();
    if (!wsListening && !queuesPending) {
      if (lastStatusSnapshot.size) lastStatusSnapshot = new Map();
      if (queueDispatched.size) queueDispatched.clear();
      return;
    }
    if (statusTickBusy) return; // don't stack ticks if a capture runs slow
    statusTickBusy = true;
    try {
      const curr = await deps.computeManagedStatuses();
      if (eventClients.size > 0) {
        const deltas = diffStatuses(lastStatusSnapshot, curr);
        lastStatusSnapshot = snapshotStatuses(curr);
        if (deltas.length) broadcastEvent({ type: "status", deltas });
      } else if (lastStatusSnapshot.size) {
        lastStatusSnapshot = new Map();
      }

      // Lightweight idle prompt-queue delivery (the durable Tasks
      // `queue_prompt` path): one queued prompt per idle boundary, pasted only
      // into an "idle" session with no open prompt, dequeued only after the
      // paste succeeds.
      if (deps.hasAnyQueued() || queueDispatched.size > 0) {
        const liveIds = new Set(curr.map((s) => s.id));
        for (const id of [...queueDispatched]) {
          if (!liveIds.has(id)) queueDispatched.delete(id);
        }
        const ctx: TickContext = {
          maps: { queueDispatched },
          deps: {
            backend: deps.getBackend,
            peekPrompt: deps.peekPrompt,
            dequeuePrompt: (id, expectedText) => {
              deps.dequeuePrompt(id, expectedText);
            },
            acknowledge: (name) => deps.acknowledge(name),
          },
          claimWrite: makeClaimWrite(),
        };
        for (const s of curr) runWriteActor(queueActor, ctx, s);
      }
    } catch (err) {
      console.error("status tick failed:", err);
    } finally {
      statusTickBusy = false;
    }
  };

  return {
    addClient,
    broadcast: broadcastEvent,
    tick,
    clientCount: () => eventClients.size,
    isBusy: () => statusTickBusy,
  };
}
