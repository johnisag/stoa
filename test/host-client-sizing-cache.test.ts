// Isolated daemon socket so this file's daemon doesn't collide with other
// daemon-using test files running in parallel workers (global pipe/socket).
process.env.STOA_PTY_HOST_NAME = `stoa-pty-host-test-hc-sizing-${process.pid}`;

/**
 * Regressions for HostClient sizing replay cache (MAJORS 1 and 2):
 *  1. Invalid sizes (0, negative, >1000, float, NaN, Infinity, partial-valid)
 *     from direct HostTransport AttachHandle.resize() or direct attach must
 *     never poison the reconnect replay cache or partially apply on resubscribe.
 *  2. Observers (MiniTerminal default 80x24) and failed overlapping nonobserver
 *     attaches must not overwrite a surviving viewer's last-known-good replay
 *     size, while valid resizes and overlapping successful viewers reconnect
 *     coherently and listener/sizing/rename bookkeeping stays intact.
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
  createDecoder,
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
import { isValidTerminalSize } from "@/lib/terminal-dimensions";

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
  write(d: string) {
    this.written.push(d);
  }
  resize() {}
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

function clientSizes(ps: PtySession): Array<{ cols: number; rows: number }> {
  const map = (
    ps as unknown as {
      clientSizes: Map<number, { cols: number; rows: number }>;
    }
  ).clientSizes;
  return [...map.values()].map((s) => ({ ...s }));
}

function transportFor(client: HostClient): HostTransport {
  const t = new HostTransport();
  (t as unknown as { client: HostClient }).client = client;
  return t;
}

function lastSizeOf(
  client: HostClient,
  key: string
): { cols: number; rows: number } | undefined {
  return (
    client as unknown as {
      lastSize: Map<string, { cols: number; rows: number }>;
    }
  ).lastSize.get(key);
}

function observerForKey(client: HostClient, key: string): boolean {
  return (
    client as unknown as { observerForKey(k: string): boolean }
  ).observerForKey(key);
}

async function waitFor(
  cond: () => boolean | Promise<boolean>,
  ms = 3000
): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (await cond()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return cond();
}

/** Drop the daemon socket and run a full ensureConnected + resubscribeAll. */
async function dropAndReconnect(client: HostClient): Promise<void> {
  const access = client as unknown as { socket: net.Socket | null };
  expect(access.socket).not.toBeNull();
  access.socket!.destroy();
  // Let the daemon process socket-close cleanup before reconnecting.
  await new Promise((r) => setTimeout(r, 100));
  await client.ensureReady();
}

describe("HostClient sizing cache over real daemon IPC (unit-pty sessions)", () => {
  const liveClients: HostClient[] = [];
  const makeClient = () => {
    const c = new HostClient();
    liveClients.push(c);
    return c;
  };

  beforeAll(async () => {
    expect(await startHost()).toBe(true);
  });

  afterEach(async () => {
    for (const c of liveClients.splice(0)) c.close();
    await new Promise((r) => setTimeout(r, 50));
    overrides.clear();
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await stopHost();
  });

  it("1) invalid direct HostTransport handle resize is never cached/sent and never replays on reconnect", async () => {
    const key = "sizing-invalid-handle-resize";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake);
    const client = makeClient();
    const t = transportFor(client);

    const handle = await t.attachStream({
      key,
      cols: 120,
      rows: 40,
      onOutput: () => {},
      onExit: () => {},
    });
    expect(await waitFor(() => ps.cols === 120 && ps.rows === 40)).toBe(true);
    expect(clientSizes(ps)).toEqual([{ cols: 120, rows: 40 }]);

    // Direct handle.resize bypasses AttachSession's socket validator.
    for (const [badCols, badRows] of [
      [0, 35],
      [120, 0],
      [-1, 40],
      [1001, 40],
      [130, 1001],
      [120.5, 40],
      [130, 40.5],
      [Number.NaN, 40],
      [130, Number.POSITIVE_INFINITY],
    ]) {
      handle.resize(badCols, badRows);
      client.resize(key, badCols, badRows);
    }
    await new Promise((r) => setTimeout(r, 60)); // allow any sent frames to land

    expect(ps.cols).toBe(120);
    expect(ps.rows).toBe(40);
    expect(clientSizes(ps)).toEqual([{ cols: 120, rows: 40 }]);
    expect(lastSizeOf(client, key)).toEqual({ cols: 120, rows: 40 });

    await dropAndReconnect(client);

    expect(lastSizeOf(client, key)).toEqual({ cols: 120, rows: 40 });
    expect(ps.cols).toBe(120);
    expect(ps.rows).toBe(40);
    expect(clientSizes(ps)).toEqual([{ cols: 120, rows: 40 }]);

    handle.detach();
  });

  it("2) invalid initial attach dims (partial-valid pair too) never cache or partially replay", async () => {
    const key = "sizing-invalid-initial-attach";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake, 90, 30);
    const client = makeClient();
    const t = transportFor(client);

    // A) Fresh direct client.attach with valid cols + invalid rows.
    const r1 = await client.attach(
      key,
      () => {},
      () => {},
      false,
      140,
      0
    );
    expect(typeof r1.snapshot).toBe("string");
    expect(lastSizeOf(client, key)).toBeUndefined();

    await dropAndReconnect(client);
    // Replays sizeless nonobserver → daemon registers at current session size,
    // never partially applying cols=140 with fallback rows.
    expect(ps.cols).toBe(90);
    expect(ps.rows).toBe(30);
    expect(clientSizes(ps)).toEqual([{ cols: 90, rows: 30 }]);

    // B) Direct HostTransport.attachStream with oversized/negative req dims on an
    //    already-sized key must not overwrite lastSize or the daemon slot.
    const r2 = await t.attachStream({
      key,
      cols: 200,
      rows: 50000,
      onOutput: () => {},
      onExit: () => {},
    });
    expect(lastSizeOf(client, key)).toBeUndefined();
    expect(clientSizes(ps)).toEqual([{ cols: 90, rows: 30 }]);

    await dropAndReconnect(client);
    expect(ps.cols).toBe(90);
    expect(ps.rows).toBe(30);
    for (const s of clientSizes(ps)) {
      expect(isValidTerminalSize(s.cols, s.rows)).toBe(true);
      expect(s.cols).not.toBe(140);
      expect(s.cols).not.toBe(200);
    }

    r2.detach();
    r1.detach();
  });

  it("3) MiniTerminal observer-after-viewer (default 80x24 via AttachSession) is isolated from sizing replay", async () => {
    const key = "sizing-observer-after-viewer";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake);
    const client = makeClient();
    const t = transportFor(client);

    const viewerEvents: string[] = [];
    const viewer = new AttachSession(t, {
      output: (d) => viewerEvents.push(d),
      exit: () => {},
      error: (m) => viewerEvents.push(`err:${m}`),
      reset: () => viewerEvents.push("reset"),
    });
    await viewer.attach(key, undefined, false, 120, 40);
    expect(ps.cols).toBe(120);
    expect(ps.rows).toBe(40);
    expect(lastSizeOf(client, key)).toEqual({ cols: 120, rows: 40 });

    // MiniTerminal sends observer:true with no dims; AttachSession forwards its
    // default 80x24 to HostTransport.attachStream.
    const mini = new AttachSession(t, {
      output: () => {},
      exit: () => {},
      error: () => {},
      reset: () => {},
    });
    await mini.attach(key, undefined, true);

    expect(lastSizeOf(client, key)).toEqual({ cols: 120, rows: 40 });
    expect(clientSizes(ps)).toEqual([{ cols: 120, rows: 40 }]);
    expect(observerForKey(client, key)).toBe(false);

    await dropAndReconnect(client);

    expect(ps.cols).toBe(120);
    expect(ps.rows).toBe(40);
    expect(clientSizes(ps)).toEqual([{ cols: 120, rows: 40 }]);
    expect(observerForKey(client, key)).toBe(false);

    // Observer with explicit cols/rows on a separate key never seeds lastSize.
    makeRealSession("sizing-observer-only-key", new FakeIPty());
    const obsOnly = await client.attach(
      "sizing-observer-only-key",
      () => {},
      () => {},
      true,
      50,
      15
    );
    expect(lastSizeOf(client, "sizing-observer-only-key")).toBeUndefined();
    obsOnly.detach();

    // Observer detaches while sizing viewer survives: viewer bookkeeping intact.
    mini.detach();
    expect(observerForKey(client, key)).toBe(false);
    fake.emitData("STILL-LIVE-VIEWER");
    expect(
      await waitFor(() => viewerEvents.join("").includes("STILL-LIVE-VIEWER"))
    ).toBe(true);

    viewer.detach();
    expect(lastSizeOf(client, key)).toBeUndefined();
  });

  it("4) failed overlapping nonobserver attach restores surviving viewer size and reconnect replays it", async () => {
    const key = "sizing-failed-overlap-survivor";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake);
    const client = makeClient();
    const t = transportFor(client);

    const v1Events: string[] = [];
    const viewer1 = new AttachSession(t, {
      output: (d) => v1Events.push(d),
      exit: () => {},
      error: (m) => v1Events.push(`err:${m}`),
      reset: () => {},
    });
    await viewer1.attach(key, undefined, false, 120, 40);
    expect(ps.cols).toBe(120);
    expect(lastSizeOf(client, key)).toEqual({ cols: 120, rows: 40 });

    // Gate attach 2's flush so it is genuinely in flight and overlaps viewer 1.
    const realFlush = ps.serializeFlushed.bind(ps);
    let rejectGate!: (e: Error) => void;
    const gateP = new Promise<string>((_, reject) => {
      rejectGate = reject;
    });
    const flushSpy = vi.spyOn(ps, "serializeFlushed").mockImplementation(() => {
      const real = realFlush();
      void real.catch(() => {}); // avoid unhandled if gate rejects first
      return gateP;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    let p2: Promise<unknown>;
    try {
      p2 = t.attachStream({
        key,
        cols: 90,
        rows: 30,
        onOutput: () => {},
        onExit: () => {},
      });
      expect(await waitFor(() => flushSpy.mock.calls.length > 0)).toBe(true);
      // Not optimistically written while in flight — cache stays on A's size.
      expect(lastSizeOf(client, key)).toEqual({ cols: 120, rows: 40 });

      rejectGate(new Error("flush exploded mid-attach"));
      await expect(p2).rejects.toThrow(/flush exploded mid-attach/);
    } finally {
      flushSpy.mockRestore();
    }

    // Surviving viewer's valid replay size restored; shared daemon slot and
    // listener subscription untouched.
    expect(lastSizeOf(client, key)).toEqual({ cols: 120, rows: 40 });
    expect(observerForKey(client, key)).toBe(false);
    expect(clientSizes(ps)).toEqual([{ cols: 120, rows: 40 }]);
    expect(ps.cols).toBe(120);
    expect(ps.rows).toBe(40);

    fake.emitData("AFTER-OVERLAP-FAIL");
    expect(
      await waitFor(() => v1Events.join("").includes("AFTER-OVERLAP-FAIL"))
    ).toBe(true);

    await dropAndReconnect(client);

    expect(lastSizeOf(client, key)).toEqual({ cols: 120, rows: 40 });
    expect(ps.cols).toBe(120);
    expect(ps.rows).toBe(40);
    expect(clientSizes(ps)).toEqual([{ cols: 120, rows: 40 }]);

    fake.emitData("AFTER-RECONNECT-LIVE");
    expect(
      await waitFor(() => v1Events.join("").includes("AFTER-RECONNECT-LIVE"))
    ).toBe(true);

    viewer1.detach();
    expect(lastSizeOf(client, key)).toBeUndefined();
  });

  it("5) valid resize and overlapping successful nonobserver viewers replay coherently across reconnects", async () => {
    const key = "sizing-valid-replay-min";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake);
    const client = makeClient();
    const t = transportFor(client);

    const h1 = await t.attachStream({
      key,
      cols: 120,
      rows: 40,
      onOutput: () => {},
      onExit: () => {},
    });

    // Valid resize updates cache and is replayed on reconnect.
    h1.resize(135, 42);
    expect(await waitFor(() => ps.cols === 135 && ps.rows === 42)).toBe(true);
    expect(lastSizeOf(client, key)).toEqual({ cols: 135, rows: 42 });
    await dropAndReconnect(client);
    expect(ps.cols).toBe(135);
    expect(ps.rows).toBe(42);
    expect(clientSizes(ps)).toEqual([{ cols: 135, rows: 42 }]);

    // Overlapping successful nonobserver viewer updates the shared daemon slot
    // and cache coherently (last applied size on the shared connection slot).
    const h2 = await t.attachStream({
      key,
      cols: 110,
      rows: 35,
      onOutput: () => {},
      onExit: () => {},
    });
    expect(await waitFor(() => ps.cols === 110 && ps.rows === 35)).toBe(true);
    expect(lastSizeOf(client, key)).toEqual({ cols: 110, rows: 35 });
    expect(clientSizes(ps)).toEqual([{ cols: 110, rows: 35 }]);

    // Detaching ONE nonobserver viewer while another survives must NOT delete
    // the replay cache or send a daemon detach.
    h2.detach();
    expect(lastSizeOf(client, key)).toEqual({ cols: 110, rows: 35 });
    expect(observerForKey(client, key)).toBe(false);

    await dropAndReconnect(client);
    expect(lastSizeOf(client, key)).toEqual({ cols: 110, rows: 35 });
    expect(ps.cols).toBe(110);
    expect(ps.rows).toBe(35);
    expect(clientSizes(ps)).toEqual([{ cols: 110, rows: 35 }]);

    // Last viewer detach clears cache and tears down daemon subscription.
    h1.detach();
    expect(lastSizeOf(client, key)).toBeUndefined();
    expect(await waitFor(() => clientSizes(ps).length === 0)).toBe(true);
  });

  it("6) two overlapping failed nonobserver attaches fail FIFO without poisoning survivor A's reconnect size", async () => {
    const key = "sizing-two-failed-overlap-fifo";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake);
    const client = makeClient();

    const rA = await client.attach(
      key,
      () => {},
      () => {},
      false,
      120,
      40
    );
    expect(lastSizeOf(client, key)).toEqual({ cols: 120, rows: 40 });

    // B1 holds daemon messageChain inside its gated flush; B2 overlaps locally
    // (already written to socket, attachingKeys=2) and runs on messageChain
    // immediately after B1 rejects — so daemon rejects them strictly FIFO.
    let rejectB1!: (e: Error) => void;
    const gateB1 = new Promise<string>((_, rej) => {
      rejectB1 = rej;
    });
    let flushCalls = 0;
    const flushSpy = vi.spyOn(ps, "serializeFlushed").mockImplementation(() => {
      flushCalls++;
      if (flushCalls === 1) return gateB1;
      return Promise.reject(new Error("B2 flush failed"));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    const failOrder: string[] = [];
    const b1 = client
      .attach(
        key,
        () => {},
        () => {},
        false,
        90,
        30
      )
      .then(
        () => "unexpected-resolve",
        (e: Error) => {
          failOrder.push("B1");
          return e.message;
        }
      );
    const b2 = client
      .attach(
        key,
        () => {},
        () => {},
        false,
        60,
        20
      )
      .then(
        () => "unexpected-resolve",
        (e: Error) => {
          failOrder.push("B2");
          return e.message;
        }
      );

    try {
      expect(await waitFor(() => flushCalls === 1)).toBe(true);
      const attachingCount = (
        client as unknown as { attachingKeys: Map<string, number> }
      ).attachingKeys.get(key);
      expect(attachingCount).toBe(2); // both overlapping in flight

      rejectB1(new Error("B1 flush failed"));
      const [m1, m2] = await Promise.all([b1, b2]);
      expect(m1).toContain("B1 flush failed");
      expect(m2).toContain("B2 flush failed");
      expect(failOrder).toEqual(["B1", "B2"]); // failed FIFO
    } finally {
      flushSpy.mockRestore();
    }

    expect(lastSizeOf(client, key)).toEqual({ cols: 120, rows: 40 });
    expect(observerForKey(client, key)).toBe(false);
    expect(clientSizes(ps)).toEqual([{ cols: 120, rows: 40 }]);

    await dropAndReconnect(client);

    // Pre-fix optimistic rollback left B2 with prevSize = failed B1's 90x30,
    // which reconnect then replayed via addClient/resizeClient.
    expect(lastSizeOf(client, key)).toEqual({ cols: 120, rows: 40 });
    expect(ps.cols).toBe(120);
    expect(ps.rows).toBe(40);
    expect(clientSizes(ps)).toEqual([{ cols: 120, rows: 40 }]);

    rA.detach();
  });

  it("7) mixed overlap: B1 fails then B2 succeeds → B2's applied size is committed and replayed", async () => {
    const key = "sizing-mixed-b1-fail-b2-ok";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake);
    const client = makeClient();
    const rA = await client.attach(
      key,
      () => {},
      () => {},
      false,
      120,
      40
    );

    const realFlush = ps.serializeFlushed.bind(ps);
    let rejectB1!: (e: Error) => void;
    const gateB1 = new Promise<string>((_, rej) => {
      rejectB1 = rej;
    });
    let flushCalls = 0;
    const flushSpy = vi.spyOn(ps, "serializeFlushed").mockImplementation(() => {
      flushCalls++;
      if (flushCalls === 1) {
        const real = realFlush();
        void real.catch(() => {});
        return gateB1;
      }
      return realFlush();
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const b1 = client
        .attach(
          key,
          () => {},
          () => {},
          false,
          90,
          30
        )
        .then(
          () => "ok",
          (e: Error) => e.message
        );
      expect(await waitFor(() => flushCalls === 1)).toBe(true);
      const b2 = client.attach(
        key,
        () => {},
        () => {},
        false,
        60,
        20
      );
      rejectB1(new Error("B1 failed flush"));

      expect(await b1).toContain("B1 failed flush");
      await b2;
    } finally {
      flushSpy.mockRestore();
    }

    expect(lastSizeOf(client, key)).toEqual({ cols: 60, rows: 20 });
    expect(clientSizes(ps)).toEqual([{ cols: 60, rows: 20 }]);
    expect(ps.cols).toBe(60);
    expect(ps.rows).toBe(20);

    await dropAndReconnect(client);
    expect(lastSizeOf(client, key)).toEqual({ cols: 60, rows: 20 });
    expect(clientSizes(ps)).toEqual([{ cols: 60, rows: 20 }]);
    expect(ps.cols).toBe(60);
    expect(ps.rows).toBe(20);

    rA.detach();
  });

  it("8) mixed overlap: B1 succeeds then B2 fails → failed B2 never clobbers B1's committed size", async () => {
    const key = "sizing-mixed-b1-ok-b2-fail";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake);
    const client = makeClient();
    const rA = await client.attach(
      key,
      () => {},
      () => {},
      false,
      120,
      40
    );

    const realFlush = ps.serializeFlushed.bind(ps);
    let resolveB1!: () => void;
    const gateB1 = new Promise<void>((res) => {
      resolveB1 = res;
    });
    let flushCalls = 0;
    const flushSpy = vi.spyOn(ps, "serializeFlushed").mockImplementation(() => {
      flushCalls++;
      if (flushCalls === 1) {
        const real = realFlush();
        return gateB1.then(() => real);
      }
      return Promise.reject(new Error("B2 failed after B1 ok"));
    });
    vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const b1 = client.attach(
        key,
        () => {},
        () => {},
        false,
        110,
        35
      );
      expect(await waitFor(() => flushCalls === 1)).toBe(true);
      const b2 = client
        .attach(
          key,
          () => {},
          () => {},
          false,
          50,
          15
        )
        .then(
          () => "ok",
          (e: Error) => e.message
        );

      resolveB1();
      await b1;
      expect(await b2).toContain("B2 failed after B1 ok");
    } finally {
      flushSpy.mockRestore();
    }

    expect(lastSizeOf(client, key)).toEqual({ cols: 110, rows: 35 });
    expect(clientSizes(ps)).toEqual([{ cols: 110, rows: 35 }]);
    expect(ps.cols).toBe(110);
    expect(ps.rows).toBe(35);

    await dropAndReconnect(client);
    expect(lastSizeOf(client, key)).toEqual({ cols: 110, rows: 35 });
    expect(clientSizes(ps)).toEqual([{ cols: 110, rows: 35 }]);
    expect(ps.cols).toBe(110);
    expect(ps.rows).toBe(35);

    rA.detach();
  });

  it("9) valid resize during attach wins over attach success and replays after reconnect", async () => {
    const key = "sizing-resize-during-attach-ok";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake);
    const client = makeClient();
    const rA = await client.attach(
      key,
      () => {},
      () => {},
      false,
      120,
      40
    );

    const realFlush = ps.serializeFlushed.bind(ps);
    let open1!: (s: string) => void;
    const g1 = new Promise<string>((res) => (open1 = res));
    const flushSpy = vi.spyOn(ps, "serializeFlushed").mockImplementation(() => {
      const real = realFlush();
      return g1.then(() => real);
    });

    try {
      const b = client.attach(
        key,
        () => {},
        () => {},
        false,
        90,
        30
      );
      expect(await waitFor(() => flushSpy.mock.calls.length === 1)).toBe(true);
      client.resize(key, 70, 25);
      expect(await waitFor(() => ps.cols === 70 && ps.rows === 25)).toBe(true);
      expect(lastSizeOf(client, key)).toEqual({ cols: 70, rows: 25 });
      open1("snap");
      await b;
    } finally {
      flushSpy.mockRestore();
    }

    // Attach's 90x30 must NOT overwrite the newer resize 70x25.
    expect(lastSizeOf(client, key)).toEqual({ cols: 70, rows: 25 });
    expect(ps.cols).toBe(70);
    expect(ps.rows).toBe(25);
    expect(clientSizes(ps)).toEqual([{ cols: 70, rows: 25 }]);

    await dropAndReconnect(client);
    expect(lastSizeOf(client, key)).toEqual({ cols: 70, rows: 25 });
    expect(ps.cols).toBe(70);
    expect(ps.rows).toBe(25);
    expect(clientSizes(ps)).toEqual([{ cols: 70, rows: 25 }]);

    rA.detach();
  });

  it("10) valid resize during a failing attach survives failure and replays after reconnect", async () => {
    const key = "sizing-resize-during-attach-fail";
    const fake = new FakeIPty();
    const ps = makeRealSession(key, fake);
    const client = makeClient();
    const rA = await client.attach(
      key,
      () => {},
      () => {},
      false,
      120,
      40
    );

    let failGate!: (e: Error) => void;
    const g1 = new Promise<string>((_, rej) => (failGate = rej));
    const flushSpy = vi
      .spyOn(ps, "serializeFlushed")
      .mockImplementation(() => g1);
    vi.spyOn(console, "error").mockImplementation(() => {});

    try {
      const c = client
        .attach(
          key,
          () => {},
          () => {},
          false,
          95,
          32
        )
        .then(
          () => "ok",
          (e: Error) => e.message
        );
      expect(await waitFor(() => flushSpy.mock.calls.length === 1)).toBe(true);
      // Resize applies to the daemon's existing shared slot immediately.
      client.resize(key, 65, 22);
      expect(await waitFor(() => ps.cols === 65 && ps.rows === 22)).toBe(true);
      failGate(new Error("C failed after resize"));
      expect(await c).toContain("C failed after resize");
    } finally {
      flushSpy.mockRestore();
    }

    expect(lastSizeOf(client, key)).toEqual({ cols: 65, rows: 22 });
    expect(clientSizes(ps)).toEqual([{ cols: 65, rows: 22 }]);

    await dropAndReconnect(client);
    expect(lastSizeOf(client, key)).toEqual({ cols: 65, rows: 22 });
    expect(ps.cols).toBe(65);
    expect(ps.rows).toBe(22);
    expect(clientSizes(ps)).toEqual([{ cols: 65, rows: 22 }]);

    rA.detach();
  });
});

/** In-memory fake socket harness for exact wire-frame assertions. */
function fakeHostClient() {
  const client = new HostClient();
  const sent: ClientMessage[] = [];
  let onSend: ((msg: ClientMessage) => void) | null = null;
  const decode = createDecoder<ClientMessage>((m) => {
    sent.push(m);
    onSend?.(m);
  });
  const socket = {
    destroyed: false,
    write: (buf: Buffer) => {
      decode(buf);
      return true;
    },
    destroy() {
      this.destroyed = true;
    },
  };
  const access = client as unknown as {
    socket: unknown;
    negotiatedSocket: unknown;
    route: (msg: HostMessage) => void;
  };
  access.socket = socket;
  access.negotiatedSocket = socket;
  return {
    client,
    sent,
    route: (msg: HostMessage) => access.route(msg),
    setOnSend: (fn: ((m: ClientMessage) => void) | null) => {
      onSend = fn;
    },
  };
}

describe("HostClient sizing wire gate and committed-on-success model", () => {
  it("never writes invalid resize frames to the wire and omits invalid/observer attach dims", async () => {
    const h = fakeHostClient();
    h.setOnSend((m) => {
      if (m.t === "attach") {
        h.route({ t: "res", id: m.id, ok: true, value: { snapshot: "" } });
      }
    });

    await h.client.attach(
      "w",
      () => {},
      () => {},
      false,
      1000,
      1000
    );
    h.client.resize("w", 50000, 40);
    h.client.resize("w", 100, 0);
    h.client.resize("w", 99.5, 40);
    await new Promise((r) => setTimeout(r, 20));

    expect(h.sent.filter((m) => m.t === "resize")).toEqual([]);

    await h.client.attach(
      "w",
      () => {},
      () => {},
      false,
      120,
      0
    );
    await h.client.attach(
      "w",
      () => {},
      () => {},
      true,
      60,
      20
    );
    const attachFrames = h.sent.filter((m) => m.t === "attach");
    expect(attachFrames[1]).not.toHaveProperty("cols");
    expect(attachFrames[1]).not.toHaveProperty("rows");
    expect(attachFrames[2]).toMatchObject({ observer: true });
    expect(attachFrames[2]).not.toHaveProperty("cols");
    expect(attachFrames[2]).not.toHaveProperty("rows");
    expect(lastSizeOf(h.client, "w")).toEqual({ cols: 1000, rows: 1000 });
    h.client.close();
  });

  it("newer resize during attach beats both attach success and attach failure", async () => {
    for (const attachSucceeds of [true, false]) {
      const h = fakeHostClient();
      h.setOnSend((m) => {
        if (m.t === "attach") {
          h.route({ t: "res", id: m.id, ok: true, value: { snapshot: "" } });
        }
      });
      const r1 = await h.client.attach(
        "k",
        () => {},
        () => {},
        false,
        120,
        40
      );

      let inFlightId = -1;
      h.setOnSend((m) => {
        if (m.t === "attach") inFlightId = m.id;
      });
      const p2 = h.client.attach(
        "k",
        () => {},
        () => {},
        false,
        90,
        30
      );
      const outcome = p2.then(
        () => "resolved",
        (e: Error) => e.message
      );
      await new Promise((r) => setTimeout(r, 0));
      expect(inFlightId).toBeGreaterThan(0);
      expect(lastSizeOf(h.client, "k")).toEqual({ cols: 120, rows: 40 });

      h.client.resize("k", 80, 25);
      expect(lastSizeOf(h.client, "k")).toEqual({ cols: 80, rows: 25 });

      h.route({
        t: "res",
        id: inFlightId,
        ok: attachSucceeds,
        ...(attachSucceeds
          ? { value: { snapshot: "" } }
          : { error: "rejected" }),
      } as HostMessage);
      expect(await outcome).toBe(attachSucceeds ? "resolved" : "rejected");
      expect(lastSizeOf(h.client, "k")).toEqual({ cols: 80, rows: 25 });
      expect(observerForKey(h.client, "k")).toBe(false);

      // Detach BOTH listeners if p2 succeeded so r1 is the last listener.
      const r2Result = attachSucceeds ? await p2 : null;
      r2Result?.detach();
      r1.detach();
      expect(lastSizeOf(h.client, "k")).toBeUndefined();
      h.client.close();
    }
  });

  it("successful overlapping attaches commit in completion order; failed ones never alter committed size", async () => {
    const h = fakeHostClient();
    const pending: number[] = [];
    h.setOnSend((m) => {
      if (m.t === "attach") pending.push(m.id);
    });

    // Establish survivor A at 120x40 first.
    h.setOnSend((m) => {
      if (m.t === "attach") {
        h.route({ t: "res", id: m.id, ok: true, value: { snapshot: "" } });
      }
    });
    const rA = await h.client.attach(
      "k",
      () => {},
      () => {},
      false,
      120,
      40
    );

    // Now hold responses so we choose completion order explicitly.
    pending.length = 0;
    h.setOnSend((m) => {
      if (m.t === "attach") pending.push(m.id);
    });

    const b1 = h.client.attach(
      "k",
      () => {},
      () => {},
      false,
      90,
      30
    );
    const b2 = h.client.attach(
      "k",
      () => {},
      () => {},
      false,
      60,
      20
    );
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(2);
    const [b1Id, b2Id] = pending;

    // B2 completes first, B1 completes second → B1 (last completed) commits.
    h.route({ t: "res", id: b2Id, ok: true, value: { snapshot: "" } });
    expect(lastSizeOf(h.client, "k")).toEqual({ cols: 60, rows: 20 });
    h.route({ t: "res", id: b1Id, ok: true, value: { snapshot: "" } });
    const [rB1, rB2] = await Promise.all([b1, b2]);
    expect(lastSizeOf(h.client, "k")).toEqual({ cols: 90, rows: 30 });

    // Two overlapping both fail → survivor's committed size untouched.
    pending.length = 0;
    const f1 = h.client
      .attach(
        "k",
        () => {},
        () => {},
        false,
        40,
        10
      )
      .then(
        () => "ok",
        (e: Error) => e.message
      );
    const f2 = h.client
      .attach(
        "k",
        () => {},
        () => {},
        false,
        30,
        8
      )
      .then(
        () => "ok",
        (e: Error) => e.message
      );
    await new Promise((r) => setTimeout(r, 0));
    expect(pending).toHaveLength(2);
    h.route({ t: "res", id: pending[0], ok: false, error: "F1 fail" });
    h.route({ t: "res", id: pending[1], ok: false, error: "F2 fail" });
    expect(await f1).toBe("F1 fail");
    expect(await f2).toBe("F2 fail");
    expect(lastSizeOf(h.client, "k")).toEqual({ cols: 90, rows: 30 });

    rA.detach();
    // B1/B2 viewers still alive: replay cache is retained.
    expect(lastSizeOf(h.client, "k")).toEqual({ cols: 90, rows: 30 });
    rB1.detach();
    rB2.detach();
    expect(lastSizeOf(h.client, "k")).toBeUndefined();
    h.client.close();
  });

  it("preserves lastSize and sizing replay across rename and restores under renamed key on failure", async () => {
    const h = fakeHostClient();
    let failNextAttach = false;
    h.setOnSend((m) => {
      if (m.t === "attach") {
        if (failNextAttach) {
          h.route({ t: "res", id: m.id, ok: false, error: "no such session" });
        } else {
          h.route({ t: "res", id: m.id, ok: true, value: { snapshot: "OK" } });
        }
      } else if (m.t === "rename") {
        h.route({ t: "res", id: m.id, ok: true });
      }
    });

    const r1 = await h.client.attach(
      "old-name",
      () => {},
      () => {},
      false,
      130,
      45
    );
    expect(lastSizeOf(h.client, "old-name")).toEqual({ cols: 130, rows: 45 });

    await h.client.rename("old-name", "new-name");
    expect(lastSizeOf(h.client, "old-name")).toBeUndefined();
    expect(lastSizeOf(h.client, "new-name")).toEqual({ cols: 130, rows: 45 });

    failNextAttach = true;
    await expect(
      h.client.attach(
        "new-name",
        () => {},
        () => {},
        false,
        70,
        20
      )
    ).rejects.toThrow("no such session");
    expect(lastSizeOf(h.client, "new-name")).toEqual({ cols: 130, rows: 45 });

    r1.detach();
    expect(lastSizeOf(h.client, "new-name")).toBeUndefined();
    h.client.close();
  });
});
