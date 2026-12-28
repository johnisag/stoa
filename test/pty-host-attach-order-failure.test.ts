// Isolated daemon socket so this file's daemon never collides with other
// daemon-using test files running in parallel workers.
process.env.STOA_PTY_HOST_NAME = `stoa-pty-host-test-attach-order-fail-${process.pid}`;

/**
 * Raw-IPC regressions for daemon host attach handling (no real node-pty — unit
 * project, real PtySession + headless xterm behind a FakeIPty):
 *
 * Finding 3: resize is decoded by handleImmediate while an earlier attach for
 * the same key is still queued on messageChain behind another session's flush.
 * The resize must preserve wire order relative to THAT attach (applied via the
 * fresh attach's gate) — including multiple resizes, invalid dims, pre-attach
 * resize order, failed attaches, and observer sizing rules.
 *
 * Finding 4: a FRESH attach whose serializeFlushed() rejects on an OPEN raw IPC
 * socket must drop held gate events and detachKey regardless of socket state —
 * never streaming output/exit after ok:false or leaking listeners/sizing slots.
 * Existing-sub re-attach failure keeps the shared sub and replays held events
 * once so established viewers don't lose bytes.
 */
import net from "net";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { IPty } from "node-pty";
import type { PtySession as PtySessionType } from "@/lib/session-backend/pty/pty-session";
import {
  hostAddress,
  createDecoder,
  encode,
  type ClientMessage,
  type HostMessage,
} from "@/lib/session-backend/pty/protocol";

const overrides = new Map<string, PtySessionType>();

vi.mock("@/lib/session-backend/pty/registry", async (importOriginal) => {
  const actual = (await importOriginal()) as unknown as Record<string, unknown>;
  return {
    ...actual,
    getSession: (key: string) =>
      overrides.get(key) ?? (actual.getSession as (k: string) => unknown)(key),
  };
});

import { PtySession } from "@/lib/session-backend/pty/pty-session";
import { startHost, stopHost } from "@/lib/session-backend/pty/host";

class FakeIPty {
  public pid = 7373;
  public resizes: Array<[number, number]> = [];
  private dataCbs = new Set<(d: string) => void>();
  private exitCbs = new Set<(e: { exitCode: number }) => void>();

  onData(cb: (d: string) => void) {
    this.dataCbs.add(cb);
    return { dispose: () => this.dataCbs.delete(cb) };
  }
  onExit(cb: (e: { exitCode: number }) => void) {
    this.exitCbs.add(cb);
    return { dispose: () => this.exitCbs.delete(cb) };
  }
  emitData(d: string) {
    for (const cb of [...this.dataCbs]) cb(d);
  }
  emitExit(exitCode: number) {
    for (const cb of [...this.exitCbs]) cb({ exitCode });
  }
  write() {}
  resize(cols: number, rows: number) {
    this.resizes.push([cols, rows]);
  }
  kill() {}
}

function makeRealSession(
  key: string,
  fake: FakeIPty,
  cols = 80,
  rows = 24
): PtySession {
  const ps = new PtySession({
    key,
    pty: fake as unknown as IPty,
    cwd: process.cwd(),
    cols,
    rows,
  });
  overrides.set(key, ps);
  return ps;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clientSizes(ps: PtySession): Array<{ cols: number; rows: number }> {
  const m = (ps as unknown as { clientSizes: Map<number, unknown> })
    .clientSizes;
  return [...m.values()] as Array<{ cols: number; rows: number }>;
}

function listenerCounts(ps: PtySession): { out: number; exit: number } {
  const p = ps as unknown as {
    outputListeners: Set<unknown>;
    exitListeners: Set<unknown>;
  };
  return { out: p.outputListeners.size, exit: p.exitListeners.size };
}

function findRes(received: HostMessage[], id: number) {
  return received.find(
    (m): m is Extract<HostMessage, { t: "res" }> => m.t === "res" && m.id === id
  );
}

async function waitFor(
  cond: () => boolean | Promise<boolean>,
  ms = 4000
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return cond();
}

const rawSockets = new Set<net.Socket>();

async function connectRaw() {
  const socket = net.connect(hostAddress());
  rawSockets.add(socket);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const received: HostMessage[] = [];
  const decode = createDecoder<HostMessage>((m) => received.push(m));
  let isClosed = false;
  socket.on("close", () => {
    isClosed = true;
    rawSockets.delete(socket);
  });
  socket.on("error", () => {});
  socket.on("data", decode);
  return {
    socket,
    received,
    send: (m: ClientMessage) => socket.write(encode(m)),
    sendBatch: (msgs: ClientMessage[]) =>
      socket.write(Buffer.concat(msgs.map((m) => encode(m)))),
    closed: () =>
      isClosed
        ? Promise.resolve()
        : new Promise<void>((resolve) => socket.once("close", () => resolve())),
  };
}

type RawClient = Awaited<ReturnType<typeof connectRaw>>;

async function closeRaw(c: RawClient) {
  if (!c.socket.destroyed) {
    const p = c.closed();
    c.socket.destroy();
    await p;
  }
}

/**
 * Block `conn.messageChain` on an earlier session's attach flush and return the
 * release handle. Real serializeFlushed() sentinel is invoked immediately; only
 * delivery of its result to host.ts waits for release().
 */
async function blockChainWithAttach(c: RawClient, blockerKey: string) {
  const fakeB = new FakeIPty();
  const psB = makeRealSession(blockerKey, fakeB);
  const realFlushB = psB.serializeFlushed.bind(psB);
  const gateB = deferred<void>();
  const flushSpyB = vi.spyOn(psB, "serializeFlushed").mockImplementation(() => {
    const p = realFlushB();
    return gateB.promise.then(() => p);
  });

  c.send({ t: "attach", id: 1, key: blockerKey, cols: 80, rows: 24 });
  expect(await waitFor(() => flushSpyB.mock.calls.length === 1)).toBe(true);

  return {
    release: () => gateB.resolve(),
    restore: () => flushSpyB.mockRestore(),
  };
}

/** Decode fence: once ping's res arrives, all prior wire frames were decoded. */
async function fenceDecode(c: RawClient, id: number) {
  c.send({ t: "ping", id });
  expect(await waitFor(() => findRes(c.received, id)?.ok === true, 2000)).toBe(
    true
  );
}

describe("daemon attach wire-order resize and failed fresh attach (raw IPC)", () => {
  beforeAll(async () => {
    expect(await startHost()).toBe(true);
  });

  afterEach(async () => {
    for (const s of [...rawSockets]) s.destroy();
    // Let server-side close cleanup run while overrides still resolve keys.
    await new Promise((r) => setTimeout(r, 30));
    vi.restoreAllMocks();
    overrides.clear();
  });

  afterAll(async () => {
    await stopHost();
  });

  it("(F3-1) fresh attach 90x30 queued behind another flush + immediate resize 120x40 ends at 120x40", async () => {
    const key = "f3-fresh-attach-then-resize";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake, 80, 24);
    const addSpy = vi.spyOn(ps, "addClient");

    const c = await connectRaw();
    const blocker = await blockChainWithAttach(c, `${key}-blocker`);
    try {
      // Tightest race: attach + resize in ONE socket write while chain blocked.
      c.sendBatch([
        { t: "attach", id: 2, key, cols: 90, rows: 30 },
        { t: "resize", key, cols: 120, rows: 40 },
      ]);
      await fenceDecode(c, 99);

      // Precondition: attach K is still queued behind blocker — sub/gate NOT registered.
      expect(c.received.some((m) => m.t === "res" && m.id === 2)).toBe(false);
      expect(ps.cols).toBe(80);
      expect(ps.rows).toBe(24);

      blocker.release();
      expect(await waitFor(() => findRes(c.received, 2)?.ok === true)).toBe(
        true
      );

      // Sizing runs synchronously BEFORE res is written; allow a tick for stray writes.
      await new Promise((r) => setTimeout(r, 30));
      expect(ps.cols).toBe(120);
      expect(ps.rows).toBe(40);
      expect(clientSizes(ps)).toEqual([{ cols: 120, rows: 40 }]);
      expect(fake.resizes.at(-1)).toEqual([120, 40]);
      expect(addSpy).toHaveBeenCalledTimes(1);
      expect(findRes(c.received, 2)?.ok).toBe(true);
    } finally {
      blocker.release();
      await closeRaw(c);
    }
  });

  it("(F3-2) multiple resizes after queued attach apply last valid size and never cache invalid dims", async () => {
    const key = "f3-multiple-resizes-after-attach";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake, 80, 24);

    const c = await connectRaw();
    const blocker = await blockChainWithAttach(c, `${key}-blocker`);
    try {
      c.sendBatch([
        { t: "attach", id: 2, key, cols: 90, rows: 30 },
        { t: "resize", key, cols: 95, rows: 32 },
        { t: "resize", key, cols: 100, rows: 35 },
        { t: "resize", key, cols: 120, rows: 40 },
        // Invalid frames after the last valid resize must NOT clobber it.
        { t: "resize", key, cols: 0, rows: 40 },
        { t: "resize", key, cols: -5, rows: 40 },
        { t: "resize", key, cols: 5000, rows: 40 },
        { t: "resize", key, cols: 90.5, rows: 40 },
        { t: "resize", key, cols: 120, rows: Number.POSITIVE_INFINITY },
      ] as ClientMessage[]);
      await fenceDecode(c, 99);

      blocker.release();
      expect(await waitFor(() => findRes(c.received, 2)?.ok === true)).toBe(
        true
      );
      await new Promise((r) => setTimeout(r, 30));

      expect(ps.cols).toBe(120);
      expect(ps.rows).toBe(40);
      expect(clientSizes(ps)).toEqual([{ cols: 120, rows: 40 }]);
      for (const [cols, rows] of fake.resizes) {
        expect(Number.isInteger(cols) && cols > 0 && cols <= 1000).toBe(true);
        expect(Number.isInteger(rows) && rows > 0 && rows <= 1000).toBe(true);
      }
    } finally {
      blocker.release();
      await closeRaw(c);
    }
  });

  it("(F3-3) resizes decoded BEFORE the queued attach do NOT override attach's explicit dims", async () => {
    const key = "f3-pre-attach-resize-order";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake, 80, 24);

    const c = await connectRaw();
    const blocker = await blockChainWithAttach(c, `${key}-blocker`);
    try {
      // Wire order: resize FIRST, attach SECOND -> attach's explicit 90x30 wins.
      c.sendBatch([
        { t: "resize", key, cols: 120, rows: 40 },
        { t: "attach", id: 2, key, cols: 90, rows: 30 },
      ]);
      await fenceDecode(c, 99);

      blocker.release();
      expect(await waitFor(() => findRes(c.received, 2)?.ok === true)).toBe(
        true
      );
      await new Promise((r) => setTimeout(r, 30));

      expect(ps.cols).toBe(90);
      expect(ps.rows).toBe(30);
      expect(clientSizes(ps)).toEqual([{ cols: 90, rows: 30 }]);
    } finally {
      blocker.release();
      await closeRaw(c);
    }
  });

  it("(F3-4) pending resize for a failed queued fresh attach is discarded and never leaks into a later attach", async () => {
    const key = "f3-failed-attach-pending-resize";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake, 80, 24);

    const c = await connectRaw();
    const blocker = await blockChainWithAttach(c, `${key}-blocker`);
    const flushSpy = vi
      .spyOn(ps, "serializeFlushed")
      .mockRejectedValueOnce(new Error("first attach flush rejected"));
    try {
      c.sendBatch([
        { t: "attach", id: 2, key, cols: 90, rows: 30 },
        { t: "resize", key, cols: 120, rows: 40 },
      ]);
      await fenceDecode(c, 99);
      blocker.release();

      expect(await waitFor(() => findRes(c.received, 2)?.ok === false)).toBe(
        true
      );
      // Failed fresh attach left NO subscription/listeners/sizing slot behind.
      expect(listenerCounts(ps)).toEqual({ out: 0, exit: 0 });
      expect(clientSizes(ps)).toEqual([]);
      expect(ps.cols).toBe(80);
      expect(ps.rows).toBe(24);

      flushSpy.mockRestore();
      // Later fresh attach on the same connection gets ONLY its own dims.
      c.send({ t: "attach", id: 3, key, cols: 75, rows: 25 });
      expect(await waitFor(() => findRes(c.received, 3)?.ok === true)).toBe(
        true
      );
      expect(ps.cols).toBe(75);
      expect(ps.rows).toBe(25);
      expect(clientSizes(ps)).toEqual([{ cols: 75, rows: 25 }]);
    } finally {
      blocker.release();
      await closeRaw(c);
    }
  });

  it("(F3-5) observer attach queued with following resizes never registers sizing or resizes pty, and still streams", async () => {
    const key = "f3-observer-pending-resize";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake, 110, 35);
    const addSpy = vi.spyOn(ps, "addClient");
    const resizeClientSpy = vi.spyOn(ps, "resizeClient");

    const c = await connectRaw();
    const blocker = await blockChainWithAttach(c, `${key}-blocker`);
    try {
      c.sendBatch([
        { t: "attach", id: 2, key, observer: true, cols: 20, rows: 10 },
        { t: "resize", key, cols: 120, rows: 40 },
        { t: "resize", key, cols: 60, rows: 20 },
      ]);
      await fenceDecode(c, 99);

      blocker.release();
      expect(await waitFor(() => findRes(c.received, 2)?.ok === true)).toBe(
        true
      );

      // Live resize AFTER observer attach also never resizes observer-only sub.
      c.send({ t: "resize", key, cols: 140, rows: 50 });
      fake.emitData("OBS-LIVE-AFTER-RESIZE");
      expect(
        await waitFor(() =>
          c.received.some(
            (m) => m.t === "output" && m.data === "OBS-LIVE-AFTER-RESIZE"
          )
        )
      ).toBe(true);
      await new Promise((r) => setTimeout(r, 30));

      expect(ps.cols).toBe(110);
      expect(ps.rows).toBe(35);
      expect(fake.resizes).toEqual([]);
      expect(clientSizes(ps)).toEqual([]);
      expect(addSpy).not.toHaveBeenCalled();
      expect(resizeClientSpy).not.toHaveBeenCalled();
    } finally {
      blocker.release();
      await closeRaw(c);
    }
  });

  it("(F3-6) queued observer re-attach + resize on existing viewer sub keeps viewer sizing slot live", async () => {
    const key = "f3-observer-reattach-existing-sub";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake, 80, 24);
    const addSpy = vi.spyOn(ps, "addClient");

    const c = await connectRaw();
    try {
      c.send({ t: "attach", id: 1, key, cols: 100, rows: 30 });
      expect(await waitFor(() => findRes(c.received, 1)?.ok === true)).toBe(
        true
      );
      expect(ps.cols).toBe(100);

      const blocker = await blockChainWithAttach(c, `${key}-blocker`);
      try {
        c.sendBatch([
          { t: "attach", id: 2, key, observer: true, cols: 15, rows: 5 },
          { t: "resize", key, cols: 120, rows: 40 },
        ]);
        await fenceDecode(c, 99);
        // Existing viewer's sizing slot already receives live resize immediately.
        expect(ps.cols).toBe(120);
        expect(ps.rows).toBe(40);

        blocker.release();
        expect(await waitFor(() => findRes(c.received, 2)?.ok === true)).toBe(
          true
        );
        await new Promise((r) => setTimeout(r, 30));

        // Observer re-attach never overwrote viewer's slot with 15x5.
        expect(ps.cols).toBe(120);
        expect(ps.rows).toBe(40);
        expect(clientSizes(ps)).toEqual([{ cols: 120, rows: 40 }]);
        expect(addSpy).toHaveBeenCalledTimes(1);
      } finally {
        blocker.release();
      }
    } finally {
      await closeRaw(c);
    }
  });

  it("(F4-1) fresh attach serializeFlushed rejection on OPEN raw socket drops held output, detaches listeners, streams nothing after ok:false", async () => {
    const key = "f4-fresh-reject-open-socket";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake, 80, 24);
    const realFlush = ps.serializeFlushed.bind(ps);
    const flushGate = deferred<string>();
    const flushSpy = vi.spyOn(ps, "serializeFlushed").mockImplementation(() => {
      const p = realFlush();
      return flushGate.promise.then(() => p);
    });
    const addSpy = vi.spyOn(ps, "addClient");

    const c = await connectRaw();
    try {
      c.send({ t: "attach", id: 1, key, cols: 90, rows: 30 });
      expect(await waitFor(() => flushSpy.mock.calls.length === 1)).toBe(true);
      expect(listenerCounts(ps)).toEqual({ out: 1, exit: 1 });

      // Output emitted while gate holds socket writes is captured into gate.events.
      fake.emitData("HELD-OUTPUT-BEFORE-FAIL");
      expect(
        c.received.some(
          (m) => m.t === "output" && m.data.includes("HELD-OUTPUT-BEFORE-FAIL")
        )
      ).toBe(false);

      flushGate.reject(new Error("snapshot flush exploded"));
      expect(await waitFor(() => findRes(c.received, 1)?.ok === false)).toBe(
        true
      );
      const failure = findRes(c.received, 1);
      expect(failure && !failure.ok && failure.error).toContain(
        "snapshot flush exploded"
      );

      // Socket must still be OPEN and serving requests on the server side too.
      expect(c.socket.destroyed).toBe(false);
      await fenceDecode(c, 99);

      // Held events were DROPPED (not flushed before ok:false), and sub detached.
      expect(
        c.received.filter((m) => m.t === "output" || m.t === "exit")
      ).toEqual([]);
      expect(listenerCounts(ps)).toEqual({ out: 0, exit: 0 });
      expect(clientSizes(ps)).toEqual([]);
      expect(addSpy).not.toHaveBeenCalled();

      // Live output AND exit emitted after ok:false must NOT reach this socket.
      fake.emitData("OUTPUT-AFTER-OK-FALSE");
      await new Promise((r) => setTimeout(r, 40));
      expect(
        c.received.filter((m) => m.t === "output" || m.t === "exit")
      ).toEqual([]);

      // Session itself is healthy: another client can attach and stream normally.
      flushSpy.mockRestore();
      const c2 = await connectRaw();
      try {
        c2.send({ t: "attach", id: 1, key, cols: 100, rows: 30 });
        expect(await waitFor(() => findRes(c2.received, 1)?.ok === true)).toBe(
          true
        );
        fake.emitData("HEALTHY-AFTER-FAILED-ATTACH");
        expect(
          await waitFor(() =>
            c2.received.some(
              (m) =>
                m.t === "output" &&
                m.data.includes("HEALTHY-AFTER-FAILED-ATTACH")
            )
          )
        ).toBe(true);
        // First socket (whose attach failed) still receives nothing.
        expect(c.received.some((m) => m.t === "output" || m.t === "exit")).toBe(
          false
        );
      } finally {
        await closeRaw(c2);
      }

      fake.emitExit(9);
      await new Promise((r) => setTimeout(r, 40));
      expect(c.received.some((m) => m.t === "output" || m.t === "exit")).toBe(
        false
      );
    } finally {
      flushGate.reject(new Error("test cleanup"));
      await closeRaw(c);
    }
  });

  it("(F4-2) existing-sub re-attach flush failure keeps shared sub attached, replays held events once, no duplicate/unsolicited output", async () => {
    const key = "f4-existing-sub-reattach-failure";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake, 80, 24);
    const realFlush = ps.serializeFlushed.bind(ps);

    const c = await connectRaw();
    try {
      c.send({ t: "attach", id: 1, key, cols: 80, rows: 24 });
      expect(await waitFor(() => findRes(c.received, 1)?.ok === true)).toBe(
        true
      );
      expect(listenerCounts(ps)).toEqual({ out: 1, exit: 1 });
      expect(clientSizes(ps)).toEqual([{ cols: 80, rows: 24 }]);

      const flushGate = deferred<string>();
      const flushSpy = vi
        .spyOn(ps, "serializeFlushed")
        .mockImplementation(() => {
          const p = realFlush();
          return flushGate.promise.then(() => p);
        });

      // Same connection re-attach -> existing sub is reused.
      c.send({ t: "attach", id: 2, key, cols: 100, rows: 30 });
      expect(await waitFor(() => flushSpy.mock.calls.length === 1)).toBe(true);

      fake.emitData("HELD-FOR-EXISTING-VIEWER");
      flushGate.reject(new Error("reattach flush failed"));

      expect(await waitFor(() => findRes(c.received, 2)?.ok === false)).toBe(
        true
      );
      expect(c.socket.destroyed).toBe(false);

      // Shared sub survives for the already-attached viewer: held output delivered
      // exactly once (not dropped, not duplicated), listeners & sizing intact.
      const allOut = () =>
        c.received
          .filter(
            (m): m is Extract<HostMessage, { t: "output" }> => m.t === "output"
          )
          .map((m) => m.data)
          .join("");
      expect(allOut().split("HELD-FOR-EXISTING-VIEWER").length - 1).toBe(1);
      expect(listenerCounts(ps)).toEqual({ out: 1, exit: 1 });
      expect(clientSizes(ps)).toEqual([{ cols: 80, rows: 24 }]);

      // Subsequent live output still streams on the shared sub, exactly once.
      fake.emitData("LIVE-AFTER-REATTACH-FAIL");
      expect(
        await waitFor(() => allOut().includes("LIVE-AFTER-REATTACH-FAIL"))
      ).toBe(true);
      await new Promise((r) => setTimeout(r, 30));
      expect(allOut().split("HELD-FOR-EXISTING-VIEWER").length - 1).toBe(1);
      expect(allOut().split("LIVE-AFTER-REATTACH-FAIL").length - 1).toBe(1);

      // Normal close detaches the still-intact shared sub cleanly (no leaked slot).
      await closeRaw(c);
      expect(await waitFor(() => listenerCounts(ps).out === 0)).toBe(true);
      expect(clientSizes(ps)).toEqual([]);
    } finally {
      await closeRaw(c);
    }
  });
});
