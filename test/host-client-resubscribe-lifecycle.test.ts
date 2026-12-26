/**
 * Regression tests for HostClient reliability findings on shared Tier-2 socket:
 *  1. requestNoRetry always settles even when onResolved/listener code throws
 *     (no wedged single-flight `connecting` promise).
 *  2. attach catch/finally cleanup uses current keyRef.key after rename().
 *  3. attach timeout/rejection detaches daemon subscription when last local
 *     listener (including late flush completion), without detaching other
 *     viewers, across rename and attach retry races.
 *  4. reconnect during an overlapping attach repaints all established viewers
 *     with reset+snapshot, with no live deltas on stale screens and no missing
 *     disconnect-window bytes (exactly-once, gate-ordered).
 *  5. resubscribeAll emits RIS even for an empty snapshot "".
 *  6. listener callback exceptions never corrupt global connection state or
 *     starve sibling listeners.
 */

import net from "net";
import { EventEmitter } from "events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostClient } from "@/lib/session-backend/pty/host-client";
import { HostTransport } from "@/lib/session-backend/pty/transport";
import { AttachSession } from "@/lib/session-backend/pty/attach-session";
import {
  createDecoder,
  type ClientMessage,
  type HostMessage,
} from "@/lib/session-backend/pty/protocol";

type Hook<T> = (value: T) => void;

interface ClientAccess {
  socket: net.Socket | null;
  negotiatedSocket: net.Socket | null;
  connecting: Promise<void> | null;
  pending: Map<number, unknown>;
  attachingKeys: Map<string, number>;
  sizingCounts: Map<string, number>;
  outputListeners: Map<string, Set<(data: string) => void>>;
  exitListeners: Map<string, Set<(code: number) => void>>;
  lastSize: Map<string, { cols: number; rows: number }>;
  route(msg: HostMessage): void;
  resubscribeAll(): Promise<void>;
  ensureConnected(): Promise<void>;
  requestNoRetry<T>(msg: unknown, onResolved?: Hook<T>): Promise<T>;
  connectOnce(): Promise<net.Socket>;
  negotiateRaw(): Promise<void>;
  spawnHost(): void;
  wireSocket(s: net.Socket): void;
}

/** Simple fake socket: captures outbound frames and lets tests push raw chunks. */
class FakeSocket extends EventEmitter {
  destroyed = false;
  sent: ClientMessage[] = [];
  onSend: ((msg: ClientMessage, s: FakeSocket) => void) | null = null;
  private decode = createDecoder<ClientMessage>((m) => {
    this.sent.push(m);
    this.onSend?.(m, this);
  });

  write(buf: Buffer): boolean {
    this.decode(buf);
    return true;
  }

  emitToClient(msgs: HostMessage[]): void {
    if (this.destroyed) return;
    const bufs = msgs.map((m) => encodeMsg(m));
    this.emit("data", Buffer.concat(bufs));
  }

  destroy(): boolean {
    if (this.destroyed) return false;
    this.destroyed = true;
    this.emit("close");
    return true;
  }
}

function encodeMsg(m: HostMessage): Buffer {
  if (m.t === "output") {
    // Match protocol.encode framing by delegating through a round-trip helper.
    const keyBuf = Buffer.from(m.key, "utf8");
    const dataBuf = Buffer.from(m.data, "utf8");
    const payload = Buffer.allocUnsafe(1 + 2 + keyBuf.length + dataBuf.length);
    payload[0] = 2;
    payload.writeUInt16BE(keyBuf.length, 1);
    keyBuf.copy(payload, 3);
    dataBuf.copy(payload, 3 + keyBuf.length);
    const out = Buffer.allocUnsafe(4 + payload.length);
    out.writeUInt32BE(payload.length, 0);
    payload.copy(out, 4);
    return out;
  }
  const body = Buffer.from(JSON.stringify(m), "utf8");
  const payload = Buffer.allocUnsafe(1 + body.length);
  payload[0] = 1;
  body.copy(payload, 1);
  const out = Buffer.allocUnsafe(4 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  payload.copy(out, 4);
  return out;
}

function flushMicrotasks(turns = 12): Promise<void> {
  return new Promise((resolve) => {
    let left = turns;
    const tick = () => {
      if (--left <= 0) resolve();
      else queueMicrotask(tick);
    };
    queueMicrotask(tick);
  });
}

async function withTimeout<T>(p: Promise<T>, ms = 500): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("TEST_TIMEOUT: never settled")),
      ms
    );
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function baseHarness() {
  const client = new HostClient();
  const access = client as unknown as ClientAccess;
  const s1 = new FakeSocket();
  access.wireSocket(s1 as unknown as net.Socket);
  access.negotiatedSocket = s1 as unknown as net.Socket;
  vi.spyOn(access, "spawnHost").mockImplementation(() => {});
  return { client, access, s1 };
}

/** Harness with mocked connectOnce/negotiateRaw so socket drops reconnect to fresh FakeSockets. */
function reconnectHarness(onSocket?: (s: FakeSocket, index: number) => void) {
  const client = new HostClient();
  const access = client as unknown as ClientAccess;
  const sockets: FakeSocket[] = [];
  vi.spyOn(access, "spawnHost").mockImplementation(() => {});
  vi.spyOn(access, "negotiateRaw").mockImplementation(async () => {});
  vi.spyOn(access, "connectOnce").mockImplementation(async () => {
    const s = new FakeSocket();
    const index = sockets.length;
    sockets.push(s);
    onSocket?.(s, index);
    return s as unknown as net.Socket;
  });
  // Prime the initial connection through the real ensureConnected() path.
  return {
    client,
    access,
    sockets,
    start: async () => {
      const p = client.ensureReady();
      await flushMicrotasks();
      await p;
      return sockets[0];
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("HostClient requestNoRetry settlement and listener isolation", () => {
  it("rejects (never wedges) when onResolved throws and clears pending + timer", async () => {
    const { client, access, s1 } = baseHarness();
    const p = access.requestNoRetry({ t: "list" }, () => {
      throw new Error("hook-exploded");
    });
    const outcome = p.then(
      () => ({ status: "resolved" as const }),
      (e: unknown) => ({ status: "rejected" as const, error: e as Error })
    );
    const listReq = s1.sent.find((m) => m.t === "list") as { id: number };
    access.route({ t: "res", id: listReq.id, ok: true, value: ["a"] });

    const result = await withTimeout(outcome);
    expect(result.status).toBe("rejected");
    if (result.status === "rejected") {
      expect(result.error.message).toBe("hook-exploded");
    }
    expect(access.pending.size).toBe(0);

    // A subsequent request on the same client still works.
    const next = access.requestNoRetry({ t: "list" });
    const req2 = s1.sent.filter((m) => m.t === "list").pop() as { id: number };
    access.route({ t: "res", id: req2.id, ok: true, value: ["ok"] });
    await expect(withTimeout(next)).resolves.toEqual(["ok"]);
    client.close();
  });

  it("listener throw during reconnect resubscribe snapshot does not wedge this.connecting", async () => {
    let phase: "init" | "live" = "init";
    const h = reconnectHarness((s) => {
      s.onSend = (m) => {
        if (m.t === "attach") {
          s.emitToClient([
            {
              t: "res",
              id: m.id,
              ok: true,
              value: { snapshot: phase === "init" ? "INIT" : "RESNAP" },
            },
          ]);
        } else if (m.t === "list") {
          s.emitToClient([{ t: "res", id: m.id, ok: true, value: ["k"] }]);
        }
      };
    });
    const s1 = await h.start();
    const badReceived: string[] = [];
    const goodReceived: string[] = [];
    await h.client.attach(
      "k",
      (d) => {
        badReceived.push(d);
        if (phase === "live") throw new Error("viewer-1-render-crash");
      },
      () => {}
    );
    await h.client.attach(
      "k",
      (d) => goodReceived.push(d),
      () => {}
    );
    phase = "live";

    // Drop daemon socket; next ensureConnected() must reconnect + resubscribe and settle.
    s1.destroy();
    await expect(
      withTimeout(h.client.ensureReady(), 600)
    ).resolves.toBeUndefined();
    await flushMicrotasks();

    expect(h.access.connecting).toBeNull();
    expect(goodReceived).toContain("\x1bcRESNAP");
    expect(h.access.pending.size).toBe(0);
    await expect(withTimeout(h.client.list())).resolves.toEqual(["k"]);
  });

  it("isolates throwing output/exit callbacks so siblings and route() are unaffected", async () => {
    const { client, access, s1 } = baseHarness();
    const seen: string[] = [];
    const exits: number[] = [];
    // Inject raw throwing callbacks directly to prove route itself isolates them,
    // plus real attach callbacks.
    access.outputListeners.set(
      "k",
      new Set([
        () => {
          throw new Error("raw-output-boom");
        },
      ])
    );
    access.exitListeners.set(
      "k",
      new Set([
        () => {
          throw new Error("raw-exit-boom");
        },
      ])
    );
    s1.onSend = (m, s) => {
      if (m.t === "attach")
        s.emitToClient([
          { t: "res", id: m.id, ok: true, value: { snapshot: "" } },
        ]);
    };
    await client.attach(
      "k",
      (d) => seen.push(d),
      (c) => exits.push(c)
    );

    expect(() =>
      access.route({ t: "output", key: "k", data: "FRAME" })
    ).not.toThrow();
    expect(() => access.route({ t: "exit", key: "k", code: 7 })).not.toThrow();
    expect(seen).toEqual(["FRAME"]);
    expect(exits).toEqual([7]);
    client.close();
  });
});

describe("HostClient attach cleanup after rename and on failure", () => {
  it("cleans attachingKeys/sizing/listeners under keyRef.key when rename races attach rejection", async () => {
    const { client, access, s1 } = baseHarness();
    s1.onSend = () => {};

    const rp = client.rename("old", "new");
    await flushMicrotasks();
    const renameMsg = s1.sent.find((m) => m.t === "rename") as { id: number };

    const ap = client.attach(
      "old",
      () => {},
      () => {},
      false,
      120,
      40
    );
    const apAssert = expect(ap).rejects.toThrow("no such session");
    await flushMicrotasks();
    const attachMsgs = s1.sent.filter((m) => m.t === "attach");
    const attachMsg = attachMsgs[attachMsgs.length - 1] as { id: number };

    // Daemon processes rename first, replies, then rejects attach under old name.
    access.route({ t: "res", id: renameMsg.id, ok: true });
    await rp;
    access.route({
      t: "res",
      id: attachMsg.id,
      ok: false,
      error: "no such session",
    });
    await apAssert;

    expect(access.attachingKeys.size).toBe(0);
    expect(access.sizingCounts.size).toBe(0);
    expect(access.outputListeners.has("old")).toBe(false);
    expect(access.outputListeners.has("new")).toBe(false);
    expect(access.exitListeners.has("old")).toBe(false);
    expect(access.exitListeners.has("new")).toBe(false);
    expect(access.lastSize.has("old")).toBe(false);
    expect(access.lastSize.has("new")).toBe(false);
    client.close();
  });

  it("cleans attachingKeys/sizing/listeners under current key on attach timeout after rename", async () => {
    vi.useFakeTimers();
    try {
      const { client, access, s1 } = baseHarness();
      s1.onSend = () => {};

      const rp = client.rename("old", "new");
      await vi.advanceTimersByTimeAsync(0);
      const renameMsg = s1.sent.find((m) => m.t === "rename") as { id: number };
      access.route({ t: "res", id: renameMsg.id, ok: true });
      await rp;

      const ap = client.attach(
        "old",
        () => {},
        () => {},
        false,
        90,
        30
      );
      const outcome = ap.then(
        () => "resolved",
        (e: Error) => e.message
      );
      await vi.advanceTimersByTimeAsync(0);
      // Simulate rename ref key update (e.g. rename completing while attach still open).
      for (const ref of (
        access as unknown as { attachKeyRefs: Set<{ key: string }> }
      ).attachKeyRefs) {
        if (ref.key === "old") ref.key = "new";
      }
      access.outputListeners.set("new", access.outputListeners.get("old")!);
      access.outputListeners.delete("old");
      access.exitListeners.set("new", access.exitListeners.get("old")!);
      access.exitListeners.delete("old");
      access.sizingCounts.set("new", access.sizingCounts.get("old")!);
      access.sizingCounts.delete("old");
      access.attachingKeys.set("new", access.attachingKeys.get("old")!);
      access.attachingKeys.delete("old");
      access.lastSize.set("new", access.lastSize.get("old")!);
      access.lastSize.delete("old");

      await vi.advanceTimersByTimeAsync(10_000);
      expect(await outcome).toBe("host request timeout");
      await vi.advanceTimersByTimeAsync(0);

      expect(access.attachingKeys.size).toBe(0);
      expect(access.sizingCounts.size).toBe(0);
      expect(access.outputListeners.size).toBe(0);
      expect(access.exitListeners.size).toBe(0);
      expect(access.lastSize.size).toBe(0);
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

/** Minimal stateful model of host.ts messageChain + conn.attached + clientId slots. */
function attachDaemonModel(s: FakeSocket) {
  const attached = new Map<
    string,
    { slots: Set<number>; observerOnly: boolean }
  >();
  const clientSizes = new Set<number>();
  const nextSlot = { n: 100 };
  let chain: Promise<void> = Promise.resolve();
  const sessions = new Map<
    string,
    { flush: Promise<string>; cols: number; rows: number }
  >();
  const emitted: HostMessage[] = [];

  const send = (m: HostMessage) => {
    if (s.destroyed) return;
    emitted.push(m);
    s.emitToClient([m]);
  };

  s.onSend = (m) => {
    if (m.t === "rename") {
      chain = chain.then(async () => {
        const sub = attached.get(m.oldKey);
        if (sub) {
          attached.delete(m.oldKey);
          attached.set(m.newKey, sub);
        }
        send({ t: "res", id: m.id, ok: true });
      });
      return;
    }
    if (m.t === "attach") {
      chain = chain.then(async () => {
        const sess = sessions.get(m.key);
        if (!sess) {
          send({ t: "res", id: m.id, ok: false, error: "no such session" });
          return;
        }
        const existing = attached.get(m.key);
        const sub = existing ?? {
          slots: new Set<number>(),
          observerOnly: true,
        };
        attached.set(m.key, sub);
        const snapshot = await sess.flush;
        if (s.destroyed || attached.get(m.key) !== sub) return;
        if (!m.observer) {
          sub.observerOnly = false;
          const slot = nextSlot.n++;
          sub.slots.add(slot);
          clientSizes.add(slot);
        }
        send({ t: "res", id: m.id, ok: true, value: { snapshot } });
      });
      return;
    }
    if (m.t === "detach") {
      chain = chain.then(async () => {
        const sub = attached.get(m.key);
        if (sub) {
          for (const slot of sub.slots) clientSizes.delete(slot);
          sub.slots.clear();
          attached.delete(m.key);
        }
      });
    }
  };

  return {
    attached,
    clientSizes,
    sessions,
    emitted,
    addSession: (key: string, flush: Promise<string>) => {
      sessions.set(key, { flush, cols: 80, rows: 24 });
    },
    resolveAll: async () => {
      await chain;
      await flushMicrotasks();
    },
  };
}

describe("HostClient attach failure daemon-detach hygiene", () => {
  it("timeout on last listener sends detach and cleans late-completing flush's client slot", async () => {
    vi.useFakeTimers();
    try {
      const { client, access, s1 } = baseHarness();
      let resolveFlush!: (s: string) => void;
      const flush = new Promise<string>((r) => {
        resolveFlush = r;
      });
      const daemon = attachDaemonModel(s1);
      daemon.addSession("k", flush);

      const ap = client.attach(
        "k",
        () => {},
        () => {},
        false,
        100,
        30
      );
      const outcome = ap.then(
        () => "resolved",
        (e: Error) => e.message
      );
      // Let daemon receive attach and start waiting on serializeFlushed.
      await vi.advanceTimersByTimeAsync(0);
      expect(daemon.attached.has("k")).toBe(true);

      // HostClient's 10s request timeout fires while daemon flush is still pending.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await outcome).toBe("host request timeout");
      expect(access.outputListeners.size).toBe(0);

      // Late flush completion: daemon finishes attach, then processes queued detach.
      resolveFlush("LATE-SNAPSHOT");
      await vi.advanceTimersByTimeAsync(0);
      for (let i = 0; i < 20; i++) await vi.advanceTimersByTimeAsync(0);

      expect(daemon.attached.has("k")).toBe(false);
      expect(daemon.clientSizes.size).toBe(0);
      client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejection/timeout when other local viewers remain does NOT detach shared daemon sub", async () => {
    const { client, access, s1 } = baseHarness();
    const v1Out: string[] = [];
    const daemon = attachDaemonModel(s1);
    daemon.addSession("k", Promise.resolve("INIT"));

    const r1 = await withTimeout(
      client.attach(
        "k",
        (d) => v1Out.push(d),
        () => {},
        false,
        80,
        24
      )
    );
    expect(daemon.attached.has("k")).toBe(true);

    // Second viewer fails on daemon rejection (session briefly failing flush / error).
    daemon.sessions.get("k")!.flush = Promise.resolve("INIT2");
    s1.onSend = ((orig) => (m: ClientMessage, s: FakeSocket) => {
      if (m.t === "attach") {
        s.emitToClient([
          { t: "res", id: m.id, ok: false, error: "attach failed" },
        ]);
        return;
      }
      orig(m, s);
    })(s1.onSend!);

    await expect(
      withTimeout(
        client.attach(
          "k",
          () => {},
          () => {},
          false,
          80,
          24
        )
      )
    ).rejects.toThrow("attach failed");
    await daemon.resolveAll();

    // No detach frame may have been sent for k while viewer 1 is still attached.
    expect(s1.sent.filter((m) => m.t === "detach")).toEqual([]);
    expect(daemon.attached.has("k")).toBe(true);
    access.route({ t: "output", key: "k", data: "STILL-LIVE" });
    expect(v1Out).toEqual(["STILL-LIVE"]);

    // Now last listener detaches normally.
    r1.detach();
    await daemon.resolveAll();
    expect(daemon.attached.has("k")).toBe(false);
    client.close();
  });

  it("sends failure detach under renamed key (keyRef.key) and not stale old key", async () => {
    const { client, access, s1 } = baseHarness();
    s1.onSend = () => {};

    // Attach on old first so it is in flight, then rename bookkeeping to new before failure settles.
    const ap = client.attach(
      "old",
      () => {},
      () => {},
      false,
      100,
      30
    );
    const outcome = ap.then(
      () => "resolved",
      (e: Error) => e.message
    );
    await flushMicrotasks();
    // Move maps under new key as rename() does and update keyRef.
    const outSet = access.outputListeners.get("old")!;
    const exitSet = access.exitListeners.get("old")!;
    access.outputListeners.delete("old");
    access.exitListeners.delete("old");
    access.outputListeners.set("new", outSet);
    access.exitListeners.set("new", exitSet);
    access.sizingCounts.set("new", access.sizingCounts.get("old")!);
    access.sizingCounts.delete("old");
    access.attachingKeys.set("new", access.attachingKeys.get("old")!);
    access.attachingKeys.delete("old");
    access.lastSize.set("new", access.lastSize.get("old")!);
    access.lastSize.delete("old");
    for (const ref of (
      access as unknown as { attachKeyRefs: Set<{ key: string }> }
    ).attachKeyRefs) {
      if (ref.key === "old") ref.key = "new";
    }

    const attachMsg = s1.sent.find((m) => m.t === "attach") as { id: number };
    access.route({
      t: "res",
      id: attachMsg.id,
      ok: false,
      error: "attach failed",
    });
    expect(await outcome).toBe("attach failed");
    await flushMicrotasks();

    const detaches = s1.sent.filter((m) => m.t === "detach");
    expect(detaches).toHaveLength(1);
    expect(detaches[0]).toMatchObject({ t: "detach", key: "new" });
    expect(access.attachingKeys.size).toBe(0);
    expect(access.sizingCounts.size).toBe(0);
    client.close();
  });

  it("retryable socket-drop failure that succeeds on retry does NOT detach the retried subscription", async () => {
    let attachCalls = 0;
    const h = reconnectHarness((s, index) => {
      s.onSend = (m, sock) => {
        if (m.t !== "attach") return;
        attachCalls++;
        if (index === 0) {
          // Simulate socket dropping after daemon began attach (daemon socket close cleans its subs).
          queueMicrotask(() => sock.destroy());
        } else {
          sock.emitToClient([
            {
              t: "res",
              id: m.id,
              ok: true,
              value: { snapshot: "RETRIED-SNAP" },
            },
          ]);
        }
      };
    });
    await h.start();

    const r = await withTimeout(
      h.client.attach(
        "k",
        () => {},
        () => {},
        false,
        80,
        24
      ),
      1000
    );

    expect(r.snapshot).toBe("RETRIED-SNAP");
    expect(attachCalls).toBeGreaterThanOrEqual(2);
    const s2 = h.sockets[h.sockets.length - 1];
    const s2Detaches = s2.sent.filter((m) => m.t === "detach");
    expect(s2Detaches).toEqual([]);
    expect(h.access.attachingKeys.size).toBe(0);
    r.detach();
    h.client.close();
  });
});

describe("HostClient resubscribeAll with overlapping attach and empty snapshots", () => {
  it("emits RIS even when resubscribe snapshot is empty", async () => {
    const { client, access, s1 } = baseHarness();
    s1.onSend = (m, s) => {
      if (m.t === "attach")
        s.emitToClient([
          { t: "res", id: m.id, ok: true, value: { snapshot: "INIT" } },
        ]);
    };
    const received: string[] = [];
    const r = await client.attach(
      "k",
      (d) => received.push(d),
      () => {}
    );
    received.length = 0;

    s1.onSend = (m, s) => {
      if (m.t === "attach") {
        // One socket chunk: [res(snapshot=""), output("AFTER")] — RIS must precede AFTER.
        s.emitToClient([
          { t: "res", id: m.id, ok: true, value: { snapshot: "" } },
          { t: "output", key: "k", data: "AFTER" },
        ]);
      }
    };
    await withTimeout(access.resubscribeAll());
    expect(received).toEqual(["\x1bc", "AFTER"]);
    r.detach();
    client.close();
  });

  it("repaints established viewer with reset+snapshot and no stale-screen deltas when overlapping attach reconnects", async () => {
    let snapCounter = 0;
    let s1: FakeSocket;
    const respondAttach = (m: ClientMessage, s: FakeSocket) => {
      if (m.t !== "attach") return;
      snapCounter++;
      // Each snapshot includes all prior output (incl. disconnect-window GAP-MARKER).
      s.emitToClient([
        {
          t: "res",
          id: m.id,
          ok: true,
          value: { snapshot: `SNAP${snapCounter}[GAP-MARKER]` },
        },
        { t: "output", key: "shared", data: `LIVE${snapCounter}` },
      ]);
    };
    const h = reconnectHarness((s) => {
      s.onSend = respondAttach;
    });
    s1 = await h.start();

    const v1: string[] = [];
    const v2: string[] = [];
    const r1 = await withTimeout(
      h.client.attach(
        "shared",
        (d) => v1.push(d),
        () => {},
        false,
        80,
        24
      )
    );
    v1.length = 0;

    // Viewer 2 attaches on S1; hold its response until socket drops.
    s1.onSend = (m, sock) => {
      if (m.t === "attach") return; // in flight — socket drops before daemon responds
      respondAttach(m, sock);
    };
    const p2 = h.client.attach(
      "shared",
      (d) => v2.push(d),
      () => {},
      false,
      80,
      24
    );
    await flushMicrotasks();
    expect(h.access.attachingKeys.get("shared")).toBe(1);

    // Socket drops mid-attach; S2 already has respondAttach via reconnectHarness.
    s1.destroy();
    const r2 = await withTimeout(p2, 1000);
    await flushMicrotasks();

    expect(h.access.attachingKeys.get("shared") ?? 0).toBe(0);

    // Established Viewer 1 must get a single reset+snapshot containing the gap marker
    // BEFORE any post-reconnect live deltas, and must receive live deltas once repainted.
    const risEvents = v1.filter((d) => d.startsWith("\x1bc"));
    expect(risEvents.length).toBe(1);
    expect(risEvents[0]).toContain("GAP-MARKER");
    const joinedV1 = v1.join("|");
    const risIdx = v1.findIndex((d) => d.startsWith("\x1bc"));
    const liveIdxs = v1
      .map((d, i) => (d.includes("LIVE") ? i : -1))
      .filter((i) => i >= 0);
    expect(liveIdxs.length).toBeGreaterThan(0);
    for (const li of liveIdxs) expect(li).toBeGreaterThan(risIdx);
    // No disconnect-window byte lost and not duplicated by a second reset on Viewer 1.
    expect(v1.filter((d) => d.includes("GAP-MARKER"))).toHaveLength(1);
    // Live delta delivered to Viewer 1 after its repaint.
    expect(v1.some((d) => d === "LIVE1" || d.startsWith("LIVE"))).toBe(true);

    // Viewer 2 got its own snapshot containing the gap marker (via its attach result)
    // and its own gate did not leak a foreign RIS mid-stream before its own res.
    expect(r2.snapshot).toContain("GAP-MARKER");
    expect(v2.every((d) => !d.startsWith("\x1bc"))).toBe(true);

    r1.detach();
    r2.detach();
    h.client.close();
  });

  it("through AttachSession: two viewers on one key both render gap marker and post-reconnect live exactly once in order", async () => {
    let snapCounter = 0;
    const daemonChunk = (m: ClientMessage, s: FakeSocket) => {
      if (m.t !== "attach") return;
      snapCounter++;
      s.emitToClient([
        {
          t: "res",
          id: m.id,
          ok: true,
          value: { snapshot: `S${snapCounter}-WITH-GAP` },
        },
        { t: "output", key: "claude-k", data: `POST${snapCounter}` },
      ]);
    };
    const h = reconnectHarness((s) => {
      s.onSend = daemonChunk;
    });
    const s1 = await h.start();

    const transport = new HostTransport();
    (transport as unknown as { client: HostClient }).client = h.client;

    const events1: string[] = [];
    const events2: string[] = [];
    const makeSink = (ev: string[]) => ({
      output: (d: string) => ev.push(`out:${d}`),
      exit: (c: number) => ev.push(`exit:${c}`),
      error: (m: string) => ev.push(`err:${m}`),
      reset: () => ev.push("reset"),
      close: () => ev.push("close"),
    });
    const sA = new AttachSession(transport, makeSink(events1));
    const sB = new AttachSession(transport, makeSink(events2));

    await withTimeout(sA.attach("claude-k"));
    events1.length = 0;

    // Viewer 2 starts overlapping attach on S1; hold S1's response and drop socket.
    s1.onSend = () => {};
    const pB = sB.attach("claude-k");
    await flushMicrotasks();
    expect(h.access.attachingKeys.get("claude-k")).toBe(1);

    s1.destroy();
    await withTimeout(pB, 1000);
    await flushMicrotasks();

    // Push more live output post-reconnect.
    const s2 = h.sockets[h.sockets.length - 1];
    s2.emitToClient([{ t: "output", key: "claude-k", data: "LIVE-NOW" }]);

    // Viewer 1's rendered stream after initial clear: resubscribeAll repaints an
    // already-live listener by pushing "\x1bc" + snapshot through onOutput (RIS
    // resets the terminal), BEFORE any post-reconnect live deltas.
    expect(events1[0]?.startsWith("out:\x1bc")).toBe(true);
    expect(events1[0]).toContain("GAP");
    expect(events1.filter((e) => e.includes("GAP"))).toHaveLength(1);
    const firstLiveIdx = events1.findIndex(
      (e, i) => i > 0 && (e.includes("POST") || e.includes("LIVE-NOW"))
    );
    expect(firstLiveIdx).toBeGreaterThan(0);
    expect(events1.indexOf("out:LIVE-NOW")).toBeGreaterThan(0);

    // Viewer 2 rendered reset -> its own snapshot -> buffered live output, once.
    expect(events2[0]).toBe("reset");
    expect(events2.filter((e) => e === "reset")).toHaveLength(1);
    expect(events2.join("|")).toContain("GAP");
    expect(events2.join("|")).toContain("LIVE-NOW");
    // No stray RIS inside output payloads for Viewer 2 (AttachSession uses reset()).
    expect(events2.filter((e) => e.startsWith("out:\x1bc"))).toEqual([]);

    sA.detach();
    sB.detach();
    h.client.close();
  });
});
