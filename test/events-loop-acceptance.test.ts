/**
 * `/ws/events` and status-tick acceptance (docs/acceptance.md line 43 server-side
 * gaps, extracted from server.ts into lib/server-events-loop.ts):
 *  - two fake event clients → baseline reset covers all managed sessions for the
 *    new client, subsequent ticks emit only changed deltas (none when unchanged)
 *  - zero status computation with no clients and an empty prompt queue
 *  - slow computeManagedStatuses promise does not stack concurrent ticks
 *    (statusTickBusy, including across real timer ticks on fake timers) and
 *    recovers cleanly after rejection
 *  - broadcastServerEvent / real applyOccurrenceOutcome task invalidation emits
 *    JSON `{ type: "task_changed", taskId, occurrenceId }` with NO prompt canary
 *  - socket with bufferedAmount over cap removed from eventClients and closed
 *  - real `ws` clients over `/ws/events` on an ephemeral loopback port
 *
 * Never touches a live DB, PTY, or daemon (in-memory SQLite + injected fakes).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import { EventEmitter } from "events";
import { createServer, type Server } from "http";
import type { AddressInfo } from "net";
import { WebSocketServer, WebSocket } from "ws";

import { createSchema } from "@/lib/db/schema";
import type { ManagedStatus } from "@/lib/session-status";
import type { SessionBackend } from "@/lib/session-backend";
import {
  createServerEventLoop,
  type ServerEventLoopDeps,
} from "@/lib/server-events-loop";
import { WS_MAX_BUFFERED_BYTES } from "@/lib/server-ws";
import {
  broadcastServerEvent,
  registerEventBroadcaster,
} from "@/lib/server-events";
import { applyOccurrenceOutcome } from "@/lib/schedule-progression";
import { handleWsUpgrade } from "@/lib/server-http";

const state = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
}));

vi.mock("@/lib/db", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/db")>();
  return {
    ...actual,
    getDb: () => state.db,
    get db() {
      return state.db;
    },
  };
});

const LOOPBACK = "127.0.0.1";

beforeEach(() => {
  state.db = new Database(":memory:");
  createSchema(state.db);
});

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.useRealTimers();
  registerEventBroadcaster(null);
  vi.restoreAllMocks();
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // Best-effort cleanup.
    }
  }
  if (state.db?.open) state.db.close();
});

function status(
  id: string,
  overrides: Partial<ManagedStatus> = {}
): ManagedStatus {
  return {
    id,
    name: `shell-${id}`,
    status: "idle",
    lastLine: `line-${id}`,
    rateLimit: null,
    prompt: null,
    ...overrides,
  };
}

class FakeEventWs extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  bufferedAmount = 0;
  sent: unknown[] = [];
  closeCalls = 0;
  throwOnSend = false;

  send = vi.fn((data: unknown) => {
    if (this.throwOnSend) throw new Error("event ws send failed");
    this.sent.push(data);
  });

  close = vi.fn(() => {
    this.closeCalls++;
    this.readyState = WebSocket.CLOSED;
  });

  terminate = vi.fn(() => {
    this.readyState = WebSocket.CLOSED;
  });

  parsed(): Array<Record<string, unknown>> {
    return this.sent.map((raw) => {
      expect(typeof raw).toBe("string");
      return JSON.parse(raw as string) as Record<string, unknown>;
    });
  }
}

function makeDeps(
  compute: () => Promise<ManagedStatus[]>,
  over: Partial<ServerEventLoopDeps> = {}
) {
  const computeManagedStatuses = over.computeManagedStatuses ?? vi.fn(compute);
  const deps: ServerEventLoopDeps = {
    hasAnyQueued: () => false,
    peekPrompt: () => null,
    dequeuePrompt: vi.fn(),
    getBackend: () => ({}) as SessionBackend,
    acknowledge: vi.fn(),
    ...over,
    computeManagedStatuses,
  };
  return {
    deps,
    computeSpy: deps.computeManagedStatuses as ReturnType<typeof vi.fn>,
  };
}

describe("/ws/events status tick: baseline reset and changed deltas", () => {
  it("new client gets all managed sessions; subsequent ticks send only changed deltas (nothing when unchanged)", async () => {
    let current = [status("s1"), status("s2"), status("s3")];
    const { deps, computeSpy } = makeDeps(async () => current);
    const loop = createServerEventLoop(deps);

    const c1 = new FakeEventWs();
    loop.addClient(c1 as never);
    expect(loop.clientCount()).toBe(1);

    await loop.tick();
    expect(c1.parsed()).toHaveLength(1);
    const first = c1.parsed()[0];
    expect(first.type).toBe("status");
    expect(
      (first.deltas as Array<{ id: string }>).map((d) => d.id).sort()
    ).toEqual(["s1", "s2", "s3"]);

    // Unchanged → zero new frames.
    await loop.tick();
    expect(c1.parsed()).toHaveLength(1);

    // Only s2 changes → single delta for s2.
    current = [status("s1"), status("s2", { status: "running" }), status("s3")];
    await loop.tick();
    expect(c1.parsed()).toHaveLength(2);
    expect(c1.parsed()[1].deltas).toHaveLength(1);
    expect(
      (c1.parsed()[1].deltas as Array<{ id: string; status: string }>)[0]
    ).toMatchObject({ id: "s2", status: "running" });

    // Second fake client connects → baseline reset: next tick covers ALL managed
    // sessions again (for BOTH the new and existing client), with no changes.
    const c2 = new FakeEventWs();
    loop.addClient(c2 as never);
    await loop.tick();

    for (const client of [c1, c2]) {
      const frames = client.parsed();
      const last = frames.at(-1)!;
      expect(last.type).toBe("status");
      expect(
        (last.deltas as Array<{ id: string }>).map((d) => d.id).sort()
      ).toEqual(["s1", "s2", "s3"]);
    }
    expect(c1.parsed()).toHaveLength(3);
    expect(c2.parsed()).toHaveLength(1);

    // Subsequent tick only changed delta.
    current = [
      status("s1"),
      status("s2", { status: "running" }),
      status("s3", { lastLine: "changed-line" }),
    ];
    await loop.tick();
    expect(c1.parsed().at(-1)!.deltas).toHaveLength(1);
    expect(c2.parsed().at(-1)!.deltas).toHaveLength(1);
    expect((c1.parsed().at(-1)!.deltas as Array<{ id: string }>)[0].id).toBe(
      "s3"
    );
    expect(computeSpy).toHaveBeenCalledTimes(5);

    // close / error events remove clients from eventClients.
    c2.emit("close");
    expect(loop.clientCount()).toBe(1);
    c1.emit("error", new Error("socket error"));
    expect(loop.clientCount()).toBe(0);
  });
});

describe("/ws/events status tick: idle zero-compute, queue-only compute, and busy non-stacking", () => {
  it("performs NO status computation when there are no clients and prompt queue is empty (even after clients disconnect)", async () => {
    const { deps, computeSpy } = makeDeps(async () => [status("s1")]);
    const loop = createServerEventLoop(deps);

    await loop.tick();
    await loop.tick();
    expect(computeSpy).not.toHaveBeenCalled();

    // Connect then stop all clients with empty queue.
    const c = new FakeEventWs();
    loop.addClient(c as never);
    await loop.tick();
    expect(computeSpy).toHaveBeenCalledTimes(1);
    expect(c.sent.length).toBe(1);

    c.emit("close");
    expect(loop.clientCount()).toBe(0);
    await loop.tick();
    await loop.tick();
    expect(computeSpy).toHaveBeenCalledTimes(1); // still no compute
  });

  it("still computes for a pending queue with zero clients, pastes idle queue once, and dequeues after paste resolves", async () => {
    const pasteDeferred = (() => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    })();
    const pasteText = vi.fn(() => pasteDeferred.promise);
    const dequeuePrompt = vi.fn();
    let queue = ["queued-prompt-text"];
    const { deps, computeSpy } = makeDeps(
      async () => [status("s1", { status: "idle", prompt: null })],
      {
        hasAnyQueued: () => queue.length > 0,
        peekPrompt: () => queue[0] ?? null,
        dequeuePrompt,
        getBackend: () => ({ pasteText }) as unknown as SessionBackend,
      }
    );
    const loop = createServerEventLoop(deps);

    // No event clients connected, but queue pending → computes and dispatches.
    await loop.tick();
    expect(computeSpy).toHaveBeenCalledTimes(1);
    expect(pasteText).toHaveBeenCalledWith("shell-s1", "queued-prompt-text", {
      enter: true,
    });
    // Dequeue happens ONLY after paste resolves.
    expect(dequeuePrompt).not.toHaveBeenCalled();
    pasteDeferred.resolve();
    await pasteDeferred.promise;
    await Promise.resolve();
    expect(dequeuePrompt).toHaveBeenCalledWith("s1", "queued-prompt-text");
    queue = [];
  });

  it("slow computeManagedStatuses promise never stacks concurrent ticks (statusTickBusy across timer fires and direct calls); recovers after rejection", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});

    let pending!: {
      resolve: (v: ManagedStatus[]) => void;
      reject: (e: unknown) => void;
    };
    const computeManagedStatuses = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<ManagedStatus[]>((resolve, reject) => {
            pending = { resolve, reject };
          })
      )
      .mockRejectedValueOnce(new Error("capture crashed"))
      .mockResolvedValue([status("s1")]);

    const { deps } = makeDeps(computeManagedStatuses, {
      computeManagedStatuses,
    });
    const loop = createServerEventLoop(deps);
    const c = new FakeEventWs();
    loop.addClient(c as never);

    // Mirror server.ts's interval wiring on fake timers.
    const timer = setInterval(() => {
      void loop.tick();
    }, 2500);
    cleanups.push(() => clearInterval(timer));

    // First timer fire starts slow compute; next 4 fires while pending do NOT stack.
    await vi.advanceTimersByTimeAsync(2500);
    expect(computeManagedStatuses).toHaveBeenCalledTimes(1);
    expect(loop.isBusy()).toBe(true);

    for (let i = 0; i < 4; i++) {
      await vi.advanceTimersByTimeAsync(2500);
      await loop.tick(); // direct overlapping call is also a no-op while busy
    }
    expect(computeManagedStatuses).toHaveBeenCalledTimes(1);
    expect(c.sent).toHaveLength(0); // nothing broadcast from unfinished compute

    // Resolve slow compute → snapshot broadcasts and busy clears.
    pending.resolve([status("s1")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(loop.isBusy()).toBe(false);
    expect(c.parsed()).toHaveLength(1);

    // Next interval fire computes again (2nd call) and rejects → caught, busy reset.
    await vi.advanceTimersByTimeAsync(2500);
    expect(computeManagedStatuses).toHaveBeenCalledTimes(2);
    expect(loop.isBusy()).toBe(false);
    expect(console.error).toHaveBeenCalledWith(
      "status tick failed:",
      expect.any(Error)
    );

    // Subsequent tick still runs (busy guard not stuck).
    await vi.advanceTimersByTimeAsync(2500);
    expect(computeManagedStatuses).toHaveBeenCalledTimes(3);

    clearInterval(timer);
  });
});

describe("task_changed broadcast and over-cap event client eviction", () => {
  it("real applyOccurrenceOutcome broadcastServerEvent carries taskId + occurrenceId and NEVER the task prompt canary", async () => {
    const CANARY = "PROMPT_CANARY_NEVER_ON_WIRE_7f3a9c";
    const TASK_ID = "task-canary-42";
    const OCC_ID = "occ-canary-42";
    const nowIso = "2026-12-27T12:00:00.000Z";

    state.db
      .prepare(
        `INSERT INTO tasks (id, name, enabled, version, target_kind, target_json, action_hash, schedule_json, timezone, next_run_at, created_at, updated_at)
         VALUES (?, ?, 1, 1, 'queue_prompt', ?, 'hash', ?, 'UTC', ?, ?, ?)`
      )
      .run(
        TASK_ID,
        "Canary task",
        JSON.stringify({
          kind: "queue_prompt",
          sessionId: "sess-1",
          prompt: CANARY,
        }),
        JSON.stringify({
          kind: "interval",
          everyMinutes: 5,
          anchorAt: nowIso,
        }),
        nowIso,
        nowIso,
        nowIso
      );
    state.db
      .prepare(
        `INSERT INTO task_occurrences (id, task_id, version, scheduled_for, idempotency_key, status, actor, created_at)
         VALUES (?, ?, 1, ?, ?, 'dispatching', 'scheduler', ?)`
      )
      .run(OCC_ID, TASK_ID, nowIso, nowIso, nowIso);

    const { deps } = makeDeps(async () => [status("s1")]);
    const loop = createServerEventLoop(deps);
    const c1 = new FakeEventWs();
    const c2 = new FakeEventWs();
    loop.addClient(c1 as never);
    loop.addClient(c2 as never);

    registerEventBroadcaster(loop.broadcast);
    const applied = applyOccurrenceOutcome(
      TASK_ID,
      OCC_ID,
      { status: "failed", errorSummary: "static executor failure" },
      Date.parse(nowIso) + 60_000
    );
    expect(applied).toBe(true);

    const expectedWire = JSON.stringify({
      type: "task_changed",
      taskId: TASK_ID,
      occurrenceId: OCC_ID,
    });
    for (const client of [c1, c2]) {
      expect(client.sent).toEqual([expectedWire]);
      expect(typeof client.sent[0]).toBe("string");
      const parsed = JSON.parse(client.sent[0] as string);
      expect(parsed).toEqual({
        type: "task_changed",
        taskId: TASK_ID,
        occurrenceId: OCC_ID,
      });
      expect(client.sent[0]).not.toContain(CANARY);
    }

    // Also the task-only invalidation shape emitted by create/pause/resume/tick.
    broadcastServerEvent({ type: "task_changed", taskId: TASK_ID });
    expect(c1.sent[1]).toBe(
      JSON.stringify({ type: "task_changed", taskId: TASK_ID })
    );
    expect(String(c1.sent[1])).not.toContain(CANARY);
  });

  it("over-cap event client (>4 MiB) is removed from eventClients and closed (exact 4 MiB kept); over-cap status tick returns loop to idle zero-compute", async () => {
    const { deps, computeSpy } = makeDeps(async () => [status("s1")]);
    const loop = createServerEventLoop(deps);

    const ok = new FakeEventWs();
    const exactCap = new FakeEventWs();
    exactCap.bufferedAmount = WS_MAX_BUFFERED_BYTES;
    const overCap = new FakeEventWs();
    overCap.bufferedAmount = WS_MAX_BUFFERED_BYTES + 1;

    loop.addClient(ok as never);
    loop.addClient(exactCap as never);
    loop.addClient(overCap as never);
    expect(loop.clientCount()).toBe(3);

    loop.broadcast({ type: "task_changed", taskId: "t1" });

    expect(ok.sent).toHaveLength(1);
    expect(exactCap.sent).toHaveLength(1); // exactly at cap NOT evicted
    expect(overCap.send).not.toHaveBeenCalled(); // never sent over-cap
    expect(overCap.close).toHaveBeenCalledTimes(1);
    expect(loop.clientCount()).toBe(2); // synchronously removed from set

    // Subsequent broadcasts never touch the evicted socket again.
    loop.broadcast({ type: "task_changed", taskId: "t2" });
    expect(overCap.close).toHaveBeenCalledTimes(1);
    expect(overCap.send).not.toHaveBeenCalled();
    expect(ok.sent).toHaveLength(2);

    // Also during status tick broadcast: over-cap client evicted → next tick idle.
    const slow = new FakeEventWs();
    loop.addClient(slow as never);
    slow.bufferedAmount = WS_MAX_BUFFERED_BYTES + 1;
    await loop.tick();
    expect(slow.close).toHaveBeenCalledTimes(1);
    expect(slow.send).not.toHaveBeenCalled();

    // Close remaining clients; once all gone and queue empty → zero compute.
    for (const ws of [ok, exactCap]) {
      ws.emit("close");
    }
    expect(loop.clientCount()).toBe(0);
    const beforeIdle = computeSpy.mock.calls.length;
    await loop.tick();
    expect(computeSpy.mock.calls.length).toBe(beforeIdle);
  });

  it("CLOSED non-OPEN sockets are pruned from eventClients on broadcast; throwing send evicts and closes", () => {
    const { deps } = makeDeps(async () => []);
    const loop = createServerEventLoop(deps);

    const closedClient = new FakeEventWs();
    closedClient.readyState = WebSocket.CLOSED;
    const throwing = new FakeEventWs();
    throwing.throwOnSend = true;
    loop.addClient(closedClient as never);
    loop.addClient(throwing as never);

    loop.broadcast({ type: "status", deltas: [] });
    expect(closedClient.send).not.toHaveBeenCalled();
    expect(throwing.close).toHaveBeenCalledTimes(1);
    expect(loop.clientCount()).toBe(0);
  });
});

describe("real /ws/events over ephemeral loopback with handleWsUpgrade + createServerEventLoop", () => {
  it("two real clients receive status JSON strings and task_changed, and all disconnects restore zero-compute", async () => {
    let current = [status("s1"), status("s2")];
    const { deps, computeSpy } = makeDeps(async () => current);
    const loop = createServerEventLoop(deps);

    const eventsWss = new WebSocketServer({ noServer: true });
    const terminalWss = new WebSocketServer({ noServer: true });
    eventsWss.on("connection", (ws) => loop.addClient(ws));
    registerEventBroadcaster(loop.broadcast);

    const server: Server = createServer();
    server.on("upgrade", (request, socket, head) => {
      handleWsUpgrade(request, socket, head, {
        terminalWss,
        eventsWss,
        auth: {
          serverToken: "events-server-token",
          allowedOrigins: [],
          trustLoopback: false,
          trustTailscale: false,
        },
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, LOOPBACK, () => resolve());
    });
    const port = (server.address() as AddressInfo).port;

    const connectReal = () => {
      const ws = new WebSocket(
        `ws://${LOOPBACK}:${port}/ws/events?token=events-server-token`,
        { origin: `http://${LOOPBACK}:${port}` }
      );
      const messages: Array<{ text: string; isBinary: boolean }> = [];
      ws.on("message", (data, isBinary) => {
        messages.push({ text: (data as Buffer).toString("utf8"), isBinary });
      });
      return new Promise<{ ws: WebSocket; messages: typeof messages }>(
        (resolve, reject) => {
          ws.once("open", () => resolve({ ws, messages }));
          ws.once("error", reject);
        }
      );
    };

    const c1 = await connectReal();
    const c2 = await connectReal();

    cleanups.push(async () => {
      c1.ws.terminate();
      c2.ws.terminate();
      for (const ws of eventsWss.clients) ws.terminate();
      eventsWss.close();
      terminalWss.close();
      await new Promise<void>((r) => server.close(() => r()));
      server.closeAllConnections?.();
    });

    await vi.waitFor(() => expect(loop.clientCount()).toBe(2));
    await loop.tick();
    await vi.waitFor(() => expect(c1.messages.length).toBe(1));
    await vi.waitFor(() => expect(c2.messages.length).toBe(1));

    for (const msg of c1.messages) {
      expect(msg.isBinary).toBe(false);
    }
    expect(JSON.parse(c1.messages[0].text).type).toBe("status");
    expect(
      JSON.parse(c1.messages[0].text)
        .deltas.map((d: { id: string }) => d.id)
        .sort()
    ).toEqual(["s1", "s2"]);

    // Unchanged tick broadcasts nothing.
    await loop.tick();
    await new Promise((r) => setTimeout(r, 30));
    expect(c1.messages).toHaveLength(1);

    // Changed-only delta + task_changed via broadcastServerEvent seam.
    current = [status("s1"), status("s2", { status: "running" })];
    await loop.tick();
    broadcastServerEvent({
      type: "task_changed",
      taskId: "t-real",
      occurrenceId: "o-real",
    });
    await vi.waitFor(() => expect(c1.messages.length).toBe(3));
    await vi.waitFor(() => expect(c2.messages.length).toBe(3));

    const c1Last = JSON.parse(c1.messages[1].text);
    expect(c1Last.type).toBe("status");
    expect(c1Last.deltas.map((d: { id: string }) => d.id)).toEqual(["s2"]);
    expect(c1.messages[2].text).toBe(
      JSON.stringify({
        type: "task_changed",
        taskId: "t-real",
        occurrenceId: "o-real",
      })
    );

    // Stop one client → other keeps receiving; stop all → zero computation.
    c2.ws.close();
    await new Promise<void>((r) => c2.ws.on("close", () => r()));
    await vi.waitFor(() => expect(loop.clientCount()).toBe(1));

    c1.ws.close();
    await new Promise<void>((r) => c1.ws.on("close", () => r()));
    await vi.waitFor(() => expect(loop.clientCount()).toBe(0));

    const before = computeSpy.mock.calls.length;
    await loop.tick();
    expect(computeSpy.mock.calls.length).toBe(before);
  });
});
