// Isolated daemon socket so this file's daemon doesn't collide with other
// daemon-using test files running in parallel workers (global pipe/socket).
process.env.STOA_PTY_HOST_NAME = `stoa-pty-host-test-barrier-r3-${process.pid}`;

/**
 * Round-3 daemon attach barrier tests over real IPC sockets and REAL PtySession
 * instances (only IPty is stubbed so no real node-pty is needed — unit project).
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
import { HostTransport } from "@/lib/session-backend/pty/transport";
import { HostClient } from "@/lib/session-backend/pty/host-client";
import { AttachSession } from "@/lib/session-backend/pty/attach-session";
import { startHost, stopHost } from "@/lib/session-backend/pty/host";

class FakeIPty {
  public pid = 6262;
  public written: string[] = [];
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
  write(d: string) {
    this.written.push(d);
  }
  resize() {}
  kill() {}
}

function makeRealSession(key: string, fake: FakeIPty): PtySession {
  const ps = new PtySession({
    key,
    pty: fake as unknown as IPty,
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
  });
  overrides.set(key, ps);
  return ps;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

function clientSizesCount(ps: PtySession): number {
  return (ps as unknown as { clientSizes: Map<number, unknown> }).clientSizes
    .size;
}

function listenerCounts(ps: PtySession): { out: number; exit: number } {
  const p = ps as unknown as {
    outputListeners: Set<unknown>;
    exitListeners: Set<unknown>;
  };
  return { out: p.outputListeners.size, exit: p.exitListeners.size };
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let idx = 0;
  while ((idx = haystack.indexOf(needle, idx)) !== -1) {
    count++;
    idx += needle.length;
  }
  return count;
}

async function waitFor(
  cond: () => boolean | Promise<boolean>,
  ms = 3000
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, 10));
  }
  return cond();
}

async function connectRaw() {
  const socket = net.connect(hostAddress());
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  const received: HostMessage[] = [];
  const decode = createDecoder<HostMessage>((m) => received.push(m));
  socket.on("data", decode);
  return {
    socket,
    received,
    send: (m: ClientMessage) => socket.write(encode(m)),
    closed: () =>
      new Promise<void>((resolve) => socket.once("close", () => resolve())),
  };
}

describe("daemon attach barrier hardening (round 3)", () => {
  beforeAll(async () => {
    expect(await startHost()).toBe(true);
  });
  afterEach(() => {
    overrides.clear();
  });
  afterAll(async () => {
    await stopHost();
  });

  it("(1) socket close during gated flush cannot leak a permanent client size", async () => {
    const fake = new FakeIPty();
    const ps = makeRealSession("close-during-flush", fake);
    const realFlush = ps.serializeFlushed.bind(ps);
    const gate = deferred();
    const flushSpy = vi.spyOn(ps, "serializeFlushed").mockImplementation(() => {
      const p = realFlush();
      return gate.promise.then(() => p);
    });
    const addSpy = vi.spyOn(ps, "addClient");

    const c = await connectRaw();
    c.send({
      t: "attach",
      id: 1,
      key: "close-during-flush",
      cols: 40,
      rows: 20,
    });
    expect(await waitFor(() => flushSpy.mock.calls.length > 0)).toBe(true);
    expect(addSpy).not.toHaveBeenCalled();

    // Socket closes (or errors → shared cleanup) while attach is awaiting flush.
    const closeP = c.closed();
    c.socket.destroy();
    await closeP;
    await new Promise((r) => setTimeout(r, 50)); // let daemon 'close' cleanup run

    gate.resolve();
    await new Promise((r) => setTimeout(r, 80));

    expect(addSpy).not.toHaveBeenCalled(); // must NOT addClient after close
    expect(clientSizesCount(ps)).toBe(0); // no leaked sizing slot
    expect(listenerCounts(ps)).toEqual({ out: 0, exit: 0 }); // listeners detached
  });

  it("(2) gate holds output AND exit FIFO: existing viewers see F before exit and final text at exit", async () => {
    const fake = new FakeIPty();
    const ps = makeRealSession("exit-order-key", fake);
    fake.emitData("INITIAL-OK\r\n");
    await new Promise((r) => setTimeout(r, 30));

    const client = new HostClient();
    const makeViewer = () => {
      const t = new HostTransport();
      (t as unknown as { client: HostClient }).client = client;
      const log: Array<{ kind: string; value: string | number }> = [];
      let screen = "";
      let textAtExit: string | null = null;
      const s = new AttachSession(t, {
        output: (d) => {
          screen += d;
          log.push({ kind: "out", value: d });
        },
        exit: (c) => {
          if (textAtExit === null) textAtExit = screen;
          log.push({ kind: "exit", value: c });
        },
        error: (m) => log.push({ kind: "error", value: m }),
        reset: () => log.push({ kind: "reset", value: 0 }),
      });
      return { s, log, textAtExit: () => textAtExit };
    };

    const v1 = makeViewer();
    await v1.s.attach("exit-order-key", undefined, false, 80, 24);

    // Hold viewer 2's attach flush result while capturing the snapshot at the
    // REAL sentinel boundary (call realFlush() NOW; delay only its result).
    const realFlush = ps.serializeFlushed.bind(ps);
    const gate = deferred();
    const flushSpy = vi.spyOn(ps, "serializeFlushed").mockImplementation(() => {
      const p = realFlush();
      return gate.promise.then(() => p);
    });

    const v2 = makeViewer();
    const p2 = v2.s.attach("exit-order-key", undefined, false, 80, 24);
    expect(await waitFor(() => flushSpy.mock.calls.length > 0)).toBe(true);

    const finalText = "Usage limit reached — resets at 15:00";
    fake.emitData(`\r\n${finalText}\r\n`);
    fake.emitExit(1);

    gate.resolve();
    await p2;
    expect(await waitFor(() => v1.log.some((e) => e.kind === "exit"))).toBe(
      true
    );
    expect(await waitFor(() => v2.log.some((e) => e.kind === "exit"))).toBe(
      true
    );

    // Existing viewer 1 received F BEFORE exit, so its final screen at exit has F.
    expect(v1.textAtExit()).toContain(finalText);
    const v1OutIdx = v1.log.findIndex(
      (e) => e.kind === "out" && String(e.value).includes(finalText)
    );
    const v1ExitIdx = v1.log.findIndex((e) => e.kind === "exit");
    expect(v1OutIdx).toBeGreaterThanOrEqual(0);
    expect(v1ExitIdx).toBeGreaterThan(v1OutIdx);

    // Re-attaching viewer 2 also gets output(F) before exit in its stream.
    const v2OutIdx = v2.log.findIndex(
      (e) => e.kind === "out" && String(e.value).includes(finalText)
    );
    const v2ExitIdx = v2.log.findIndex((e) => e.kind === "exit");
    expect(v2OutIdx).toBeGreaterThanOrEqual(0);
    expect(v2ExitIdx).toBeGreaterThan(v2OutIdx);

    // Exact-once: finalText must appear once in the live stream of EACH viewer
    // and be present on their reconstructed screen at exit (neither lost nor
    // duplicated by snapshot + gate replay).
    const v1AllOut = v1.log
      .filter((e) => e.kind === "out")
      .map((e) => String(e.value))
      .join("");
    const v2AllOut = v2.log
      .filter((e) => e.kind === "out")
      .map((e) => String(e.value))
      .join("");
    expect(countOccurrences(v1AllOut, finalText)).toBe(1);
    expect(countOccurrences(v2AllOut, finalText)).toBe(1);
    expect(v2.textAtExit()).toContain(finalText);
    expect(v2.log.some((e) => e.kind === "error")).toBe(false);

    v2.s.detach();
    v1.s.detach();
    client.close();
  });

  it("(4) held gate bytes above OUTPUT_BACKPRESSURE_CAP fail safe (no unbounded memory / no leaked size)", async () => {
    const fake = new FakeIPty();
    const ps = makeRealSession("gate-overflow-key", fake);
    const realFlush = ps.serializeFlushed.bind(ps);
    const gate = deferred();
    const flushSpy = vi.spyOn(ps, "serializeFlushed").mockImplementation(() => {
      const p = realFlush();
      return gate.promise.then(() => p);
    });
    const addSpy = vi.spyOn(ps, "addClient");

    const c = await connectRaw();
    const closeP = c.closed();
    c.send({
      t: "attach",
      id: 1,
      key: "gate-overflow-key",
      cols: 50,
      rows: 20,
    });
    expect(await waitFor(() => flushSpy.mock.calls.length > 0)).toBe(true);

    // Emit >8 MiB while gate is holding socket writes → cap must trip fail-safe.
    fake.emitData("x".repeat(8 * 1024 * 1024 + 1));
    await closeP; // daemon closed/destroyed its socket for this connection

    gate.resolve();
    await new Promise((r) => setTimeout(r, 80));
    expect(addSpy).not.toHaveBeenCalled();
    expect(clientSizesCount(ps)).toBe(0);
  });

  it("(5) input and read-only capture process while another session's snapshot flush is gated", async () => {
    const fakeA = new FakeIPty();
    const fakeB = new FakeIPty();
    const psA = makeRealSession("gated-session-a", fakeA);
    makeRealSession("active-session-b", fakeB);

    const realFlushA = psA.serializeFlushed.bind(psA);
    const gate = deferred();
    const flushSpy = vi
      .spyOn(psA, "serializeFlushed")
      .mockImplementation(() => {
        const p = realFlushA();
        return gate.promise.then(() => p);
      });

    const c = await connectRaw();
    c.send({ t: "attach", id: 1, key: "gated-session-a", cols: 80, rows: 24 });
    expect(await waitFor(() => flushSpy.mock.calls.length > 0)).toBe(true);

    // While A's attach still holds the per-connection chain, B's input and a
    // read-only capture query must be processed immediately (not chained).
    c.send({ t: "input", key: "active-session-b", data: "typed-during-flush" });
    c.send({ t: "capture", id: 2, key: "active-session-b" });

    const inputOk = await waitFor(
      () => fakeB.written.includes("typed-during-flush"),
      1200
    );
    const capOk = await waitFor(
      () =>
        c.received.some((m) => m.t === "res" && m.id === 2 && m.ok === true),
      1200
    );

    gate.resolve();
    expect(inputOk, "input blocked behind unrelated session's flush").toBe(
      true
    );
    expect(capOk, "capture blocked behind unrelated session's flush").toBe(
      true
    );
    expect(flushSpy.mock.calls.length).toBe(1);

    c.socket.destroy();
  });

  it("(6) attach queued behind a slow attach that starts AFTER socket close registers no listeners/sub/sizing", async () => {
    const fakeA = new FakeIPty();
    const fakeB = new FakeIPty();
    const psA = makeRealSession("queued-close-A", fakeA);
    const psB = makeRealSession("queued-close-B", fakeB);
    const onOutB = vi.spyOn(psB, "onOutput");
    const onExitB = vi.spyOn(psB, "onExit");

    const realFlushA = psA.serializeFlushed.bind(psA);
    const gateA = deferred();
    const flushSpyA = vi
      .spyOn(psA, "serializeFlushed")
      .mockImplementation(() => {
        const p = realFlushA();
        return gateA.promise.then(() => p);
      });

    const c = await connectRaw();
    c.send({ t: "attach", id: 1, key: "queued-close-A", cols: 80, rows: 24 });
    expect(await waitFor(() => flushSpyA.mock.calls.length > 0)).toBe(true);

    // Queue attach B behind A's still-gated flush on the SAME connection's chain.
    c.send({ t: "attach", id: 2, key: "queued-close-B", cols: 60, rows: 20 });

    // Close the socket NOW: daemon close cleanup runs while B is still queued
    // behind A on messageChain. B must NOT register listeners later.
    const closeP = c.closed();
    c.socket.destroy();
    await closeP;
    await new Promise((r) => setTimeout(r, 60)); // let daemon cleanup run
    const afterCloseB = listenerCounts(psB);

    gateA.resolve();
    await new Promise((r) => setTimeout(r, 100)); // let messageChain reach B

    expect(onOutB).not.toHaveBeenCalled();
    expect(onExitB).not.toHaveBeenCalled();
    expect(listenerCounts(psB)).toEqual(afterCloseB);
    expect(afterCloseB).toEqual({ out: 0, exit: 0 });
    expect(clientSizesCount(psB)).toBe(0);
    expect(clientSizesCount(psA)).toBe(0);
    expect(listenerCounts(psA)).toEqual({ out: 0, exit: 0 });
  });

  it("(7) IPC resize gate: >1000, 0, float, string, Infinity sizes never reach pty.resize or poison sizing", async () => {
    const key = "ipc-resize-dim-gate";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake);
    const fakeResizeSpy = vi.spyOn(fake, "resize");

    const c = await connectRaw();
    try {
      c.send({ t: "attach", id: 1, key, cols: 90, rows: 30 });
      expect(
        await waitFor(
          () =>
            c.received.some(
              (m) => m.t === "res" && m.id === 1 && m.ok === true
            ) && ps.cols === 90
        )
      ).toBe(true);
      await new Promise((r) => setTimeout(r, 20));
      fakeResizeSpy.mockClear();

      for (const bad of [
        1001,
        50000,
        0,
        -1,
        90.5,
        "100",
        Number.POSITIVE_INFINITY, // JSON wire serializes Infinity to null
      ]) {
        c.send({
          t: "resize",
          key,
          cols: bad as number,
          rows: 30,
        } as ClientMessage);
        c.send({
          t: "resize",
          key,
          cols: 90,
          rows: bad as number,
        } as ClientMessage);
      }
      // Valid follow-up resize proves min-size cache was not poisoned by a 0.
      c.send({ t: "resize", key, cols: 120, rows: 40 });

      expect(await waitFor(() => ps.cols === 120 && ps.rows === 40)).toBe(true);
      expect(fakeResizeSpy).toHaveBeenCalledTimes(1);
      expect(fakeResizeSpy).toHaveBeenCalledWith(120, 40);
    } finally {
      const closeP = c.closed();
      c.socket.destroy();
      await closeP;
    }
  });

  it("(8) IPC initial attach dims and gated lastResize reject >1000 / invalid values", async () => {
    const key = "ipc-attach-dim-gate";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake);
    const addSpy = vi.spyOn(ps, "addClient");
    const resizeClientSpy = vi.spyOn(ps, "resizeClient");

    // A) Fresh attach with invalid initial dims falls back to session's 80x24.
    const c1 = await connectRaw();
    try {
      c1.send({
        t: "attach",
        id: 1,
        key,
        cols: 50000,
        rows: 0,
      } as ClientMessage);
      expect(
        await waitFor(() =>
          c1.received.some((m) => m.t === "res" && m.id === 1 && m.ok === true)
        )
      ).toBe(true);
      expect(addSpy).toHaveBeenCalledTimes(1);
      expect(addSpy).toHaveBeenCalledWith(80, 24);
      expect(ps.cols).toBe(80);
      expect(ps.rows).toBe(24);
    } finally {
      const closeP = c1.closed();
      c1.socket.destroy();
      await closeP;
      await new Promise((r) => setTimeout(r, 30));
    }

    // B) While an attach flush gate is armed with valid 70x25, invalid resizes on
    // the wire must NOT write into gate.lastResize (pre-fix `cols: 5000` passed
    // host.ts's `>0` check and overwrote gate.lastResize to 5000x25).
    const realFlush = ps.serializeFlushed.bind(ps);
    const gate = deferred();
    const flushSpy = vi.spyOn(ps, "serializeFlushed").mockImplementation(() => {
      const p = realFlush();
      return gate.promise.then(() => p);
    });
    addSpy.mockClear();
    resizeClientSpy.mockClear();

    const c2 = await connectRaw();
    try {
      c2.send({ t: "attach", id: 2, key, cols: 70, rows: 25 });
      expect(await waitFor(() => flushSpy.mock.calls.length > 0)).toBe(true);

      for (const bad of [1001, 50000, 0, 70.5, Number.POSITIVE_INFINITY]) {
        c2.send({
          t: "resize",
          key,
          cols: bad as number,
          rows: 25,
        } as ClientMessage);
      }

      gate.resolve();
      expect(
        await waitFor(() =>
          c2.received.some((m) => m.t === "res" && m.id === 2 && m.ok === true)
        )
      ).toBe(true);

      expect(addSpy).toHaveBeenCalledTimes(1);
      expect(addSpy).toHaveBeenCalledWith(70, 25);
      for (const call of resizeClientSpy.mock.calls) {
        expect(call[1]).toBeLessThanOrEqual(1000);
        expect(call[2]).toBeLessThanOrEqual(1000);
      }
    } finally {
      gate.resolve();
      flushSpy.mockRestore();
      const closeP = c2.closed();
      c2.socket.destroy();
      await closeP;
      await new Promise((r) => setTimeout(r, 30));
    }
  });
});
