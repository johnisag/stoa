// Isolated daemon socket so this file's daemon never collides with other
// daemon-using test files running in parallel workers.
process.env.STOA_PTY_HOST_NAME = `stoa-pty-host-test-order-lifecycle-${process.pid}`;

/**
 * Regression tests for confirmed daemon findings:
 *  (1) input wire FIFO behind spawn/spawnShell/rename (coalesced frames AND
 *      messageChain blocked behind an unrelated slow attach), without globally
 *      blocking unrelated sessions' input behind slow attaches.
 *  (6) protocol version fail-closed so a surviving pre-flushed-snapshot daemon
 *      is rejected by the new HostClient before any state-changing message.
 *
 * Uses REAL startHost() IPC socket server, REAL registry functions (backed by a
 * mocked node-pty.spawn so no OS child processes start), and REAL PtySession
 * instances (real headless xterm + SerializeAddon).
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
import {
  encode,
  createDecoder,
  hostAddress,
  ptyHostCompatibilityError,
  type ClientMessage,
  type HostMessage,
} from "@/lib/session-backend/pty/protocol";

interface FakePtyInstance {
  pid: number;
  written: string[];
  events: string[];
  onData(cb: (d: string) => void): { dispose: () => void };
  onExit(cb: (e: { exitCode: number }) => void): { dispose: () => void };
  emitData(d: string): void;
  emitExit(exitCode: number): void;
  write(d: string): void;
  resize(): void;
  kill(): void;
}

const ptyHarness = vi.hoisted(() => {
  const created: FakePtyInstance[] = [];
  const spawnLog: string[] = [];

  function makeFake(): FakePtyInstance {
    const dataCbs = new Set<(d: string) => void>();
    const exitCbs = new Set<(e: { exitCode: number }) => void>();
    const fake: FakePtyInstance = {
      pid: 10000 + created.length,
      written: [],
      events: [],
      onData(cb) {
        dataCbs.add(cb);
        return { dispose: () => dataCbs.delete(cb) };
      },
      onExit(cb) {
        exitCbs.add(cb);
        return { dispose: () => exitCbs.delete(cb) };
      },
      emitData(d) {
        for (const cb of [...dataCbs]) cb(d);
      },
      emitExit(exitCode) {
        for (const cb of [...exitCbs]) cb({ exitCode });
      },
      write(d) {
        fake.written.push(d);
        fake.events.push(`write:${d}`);
        spawnLog.push(`input:${d}`);
      },
      resize() {},
      kill() {
        fake.events.push("kill");
        setTimeout(() => fake.emitExit(0), 0);
      },
    };
    created.push(fake);
    return fake;
  }

  return { created, spawnLog, makeFake };
});

vi.mock("node-pty", () => ({
  spawn: () => {
    const f = ptyHarness.makeFake();
    ptyHarness.spawnLog.push("spawn");
    return f;
  },
}));

vi.mock("@/lib/session-backend/pty/pty-session", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/session-backend/pty/pty-session")
    >();
  // node-pty is faked with synthetic PIDs (10000+): stub the OS tree-reap step so
  // _resetRegistryForTests can never spawn real `taskkill` / signal real PIDs or
  // process groups that merely share a number with a fake child.
  actual.PtySession.prototype.killAndWait = async function (this: unknown) {
    (this as import("@/lib/session-backend/pty/pty-session").PtySession).kill();
    return true;
  };
  return actual;
});

import {
  spawnSession,
  getSession,
  _resetRegistryForTests,
} from "@/lib/session-backend/pty/registry";
import {
  HostClient,
  PtyHostCompatibilityError,
  ptyHostFailureAllowsTier1Fallback,
} from "@/lib/session-backend/pty/host-client";
import { startHost, stopHost } from "@/lib/session-backend/pty/host";

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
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
    write: (buf: Buffer) => socket.write(buf),
    send: (m: ClientMessage) => socket.write(encode(m)),
    closed: () =>
      new Promise<void>((resolve) => socket.once("close", () => resolve())),
  };
}

const spawnSpec = () => ({
  binary: process.execPath,
  args: ["-e", "0"],
  cwd: process.cwd(),
});

describe("daemon input lifecycle FIFO ordering (finding 1)", () => {
  beforeAll(async () => {
    expect(await startHost()).toBe(true);
  });

  afterEach(async () => {
    await _resetRegistryForTests();
    ptyHarness.created.length = 0;
    ptyHarness.spawnLog.length = 0;
  });

  afterAll(async () => {
    await stopHost();
  });

  it("spawn IPC with >1000 / invalid cols or rows falls back to default 80x24 without huge allocation", async () => {
    const key = "spawn-dim-bound";
    const c = await connectRaw();
    try {
      c.send({
        t: "spawn",
        id: 1,
        key,
        spec: { ...spawnSpec(), cols: 50000, rows: 0 },
      });
      expect(
        await waitFor(() =>
          c.received.some((m) => m.t === "res" && m.id === 1 && m.ok === true)
        )
      ).toBe(true);
      expect(getSession(key)?.cols).toBe(80);
      expect(getSession(key)?.rows).toBe(24);
    } finally {
      c.socket.destroy();
    }
  });

  it("coalesced [spawn, input, input] in ONE socket write preserves FIFO and delivers both inputs once", async () => {
    const key = "pipelined-spawn-input";
    const c = await connectRaw();
    const buf = Buffer.concat([
      encode({ t: "spawn", id: 1, key, spec: spawnSpec() }),
      encode({ t: "input", key, data: "first-" }),
      encode({ t: "input", key, data: "second" }),
    ]);
    c.socket.write(buf);

    expect(
      await waitFor(() =>
        c.received.some((m) => m.t === "res" && m.id === 1 && m.ok === true)
      )
    ).toBe(true);
    expect(await waitFor(() => ptyHarness.created.length === 1)).toBe(true);
    const fake = ptyHarness.created[0];
    expect(await waitFor(() => fake.written.length === 2)).toBe(true);
    expect(fake.written).toEqual(["first-", "second"]);
    // Both inputs happened AFTER the pty spawn side effect.
    expect(ptyHarness.spawnLog).toEqual([
      "spawn",
      "input:first-",
      "input:second",
    ]);
    c.socket.destroy();
  });

  it("coalesced [spawnShell, input] in ONE socket write delivers input to the spawned shell", async () => {
    const key = "pipelined-spawnshell-input";
    const c = await connectRaw();
    c.socket.write(
      Buffer.concat([
        encode({ t: "spawnShell", id: 2, key, cwd: process.cwd() }),
        encode({ t: "input", key, data: "echo-ready\r" }),
      ])
    );

    expect(
      await waitFor(() =>
        c.received.some((m) => m.t === "res" && m.id === 2 && m.ok === true)
      )
    ).toBe(true);
    expect(ptyHarness.created.length).toBe(1);
    const fake = ptyHarness.created[0];
    expect(await waitFor(() => fake.written.includes("echo-ready\r"))).toBe(
      true
    );
    expect(ptyHarness.spawnLog).toEqual(["spawn", "input:echo-ready\r"]);
    c.socket.destroy();
  });

  it("input stays ordered behind pending spawn and rename on messageChain, yet unrelated input is not blocked", async () => {
    // Pre-existing sessions created directly via real registry.
    const psSlowA = spawnSession("slow-a", spawnSpec());
    spawnSession("live-b", spawnSpec());
    const fakeB = ptyHarness.created[1];
    spawnSession("rename-src", spawnSpec());
    const fakeRename = ptyHarness.created[2];

    // Block messageChain via slow A's attach flush result (sentinel runs now).
    const realFlush = psSlowA.serializeFlushed.bind(psSlowA);
    const gate = deferred();
    const flushSpy = vi
      .spyOn(psSlowA, "serializeFlushed")
      .mockImplementation(() => {
        const p = realFlush();
        return gate.promise.then(() => p);
      });

    const c = await connectRaw();
    c.send({ t: "attach", id: 1, key: "slow-a", cols: 80, rows: 24 });
    expect(await waitFor(() => flushSpy.mock.calls.length > 0)).toBe(true);

    // One coalesced burst while messageChain is blocked by A's attach:
    // - spawn C + input C1 + input C2
    // - rename old->new + input newKey
    // - input to already-live unrelated session B
    c.write(
      Buffer.concat([
        encode({ t: "spawn", id: 10, key: "spawn-c", spec: spawnSpec() }),
        encode({ t: "input", key: "spawn-c", data: "C1" }),
        encode({ t: "input", key: "spawn-c", data: "C2" }),
        encode({
          t: "rename",
          id: 11,
          oldKey: "rename-src",
          newKey: "rename-dst",
        }),
        encode({ t: "input", key: "rename-dst", data: "R1" }),
        encode({ t: "input", key: "live-b", data: "B-fast" }),
      ])
    );

    // Unrelated session B's input bypasses messageChain immediately.
    expect(await waitFor(() => fakeB.written.includes("B-fast"), 1500)).toBe(
      true
    );
    // Inputs for pending spawn / pending rename have NOT run out of order.
    expect(ptyHarness.spawnLog).not.toContain("input:C1");
    expect(ptyHarness.spawnLog).not.toContain("input:R1");
    expect(getSession("spawn-c")).toBeUndefined();
    expect(getSession("rename-dst")).toBeUndefined();

    // Release A's flush — messageChain drains spawn + rename, and deferred
    // inputs land in wire order on their now-existing target sessions.
    gate.resolve();
    expect(await waitFor(() => getSession("spawn-c") !== undefined)).toBe(true);
    expect(await waitFor(() => fakeRename.written.includes("R1"))).toBe(true);
    const fakeC = ptyHarness.created[3];
    expect(fakeC).toBeDefined();
    expect(getSession("spawn-c")?.pid).toBe(fakeC!.pid);
    expect(fakeC!.written).toEqual(["C1", "C2"]);
    expect(fakeRename.written).toEqual(["R1"]);
    const cSpawnIdx = ptyHarness.spawnLog.lastIndexOf("spawn");
    expect(cSpawnIdx).toBeGreaterThanOrEqual(0);
    expect(ptyHarness.spawnLog.indexOf("input:C1")).toBeGreaterThan(cSpawnIdx);

    flushSpy.mockRestore();
    c.socket.destroy();
  });

  it("coalesced [spawn(A), input(A,C1), rename(A->B), input(B,C2)] writes exact [C1,C2] in wire order", async () => {
    const oldKey = "coalesce-rename-a";
    const newKey = "coalesce-rename-b";
    const c = await connectRaw();
    c.write(
      Buffer.concat([
        encode({ t: "spawn", id: 20, key: oldKey, spec: spawnSpec() }),
        encode({ t: "input", key: oldKey, data: "C1" }),
        encode({ t: "rename", id: 21, oldKey, newKey }),
        encode({ t: "input", key: newKey, data: "C2" }),
      ])
    );

    expect(
      await waitFor(() => c.received.some((m) => m.t === "res" && m.id === 21))
    ).toBe(true);
    expect(await waitFor(() => ptyHarness.created.length === 1)).toBe(true);
    const fake = ptyHarness.created[0];
    expect(await waitFor(() => fake.written.length === 2)).toBe(true);

    expect(fake.written).toEqual(["C1", "C2"]);
    expect(ptyHarness.spawnLog).toEqual(["spawn", "input:C1", "input:C2"]);
    expect(getSession(oldKey)).toBeUndefined();
    expect(getSession(newKey)?.pid).toBe(fake.pid);
    expect(c.received.some((m) => m.t === "res" && m.id === 21 && m.ok)).toBe(
      true
    );
    c.socket.destroy();
  });

  it("blocked messageChain (unrelated slow attach) still writes coalesced spawn->input->rename->input as [C1,C2] without stalling unrelated input", async () => {
    const oldKey = "blocked-rename-a";
    const newKey = "blocked-rename-b";
    const psSlow = spawnSession("slow-chain-blocker", spawnSpec());
    spawnSession("unrelated-live", spawnSpec());
    const fakeUnrelated = ptyHarness.created[1];

    const realFlush = psSlow.serializeFlushed.bind(psSlow);
    const gate = deferred();
    const flushSpy = vi
      .spyOn(psSlow, "serializeFlushed")
      .mockImplementation(() => {
        const p = realFlush();
        return gate.promise.then(() => p);
      });

    const c = await connectRaw();
    try {
      c.send({
        t: "attach",
        id: 30,
        key: "slow-chain-blocker",
        cols: 80,
        rows: 24,
      });
      expect(await waitFor(() => flushSpy.mock.calls.length > 0)).toBe(true);

      c.write(
        Buffer.concat([
          encode({ t: "spawn", id: 31, key: oldKey, spec: spawnSpec() }),
          encode({ t: "input", key: oldKey, data: "C1" }),
          encode({ t: "rename", id: 32, oldKey, newKey }),
          encode({ t: "input", key: newKey, data: "C2" }),
          encode({ t: "input", key: "unrelated-live", data: "fast-bypass" }),
        ])
      );

      // Unrelated input with no lifecycle blockers never waits on messageChain.
      expect(
        await waitFor(() => fakeUnrelated.written.includes("fast-bypass"))
      ).toBe(true);
      // Target spawn/rename are still queued behind the slow attach.
      expect(getSession(oldKey)).toBeUndefined();
      expect(getSession(newKey)).toBeUndefined();

      gate.resolve();
      expect(
        await waitFor(() =>
          c.received.some((m) => m.t === "res" && m.id === 32 && m.ok === true)
        )
      ).toBe(true);
      expect(await waitFor(() => ptyHarness.created.length === 3)).toBe(true);
      const fakeTarget = ptyHarness.created[2];
      expect(await waitFor(() => fakeTarget.written.length === 2)).toBe(true);

      expect(fakeTarget.written).toEqual(["C1", "C2"]);
      expect(getSession(oldKey)).toBeUndefined();
      expect(getSession(newKey)?.pid).toBe(fakeTarget.pid);
    } finally {
      gate.resolve();
      flushSpy.mockRestore();
      c.socket.destroy();
    }
  });

  it("coalesced [spawn, input, kill] delivers input before kill both with free and slow-attach-blocked messageChain", async () => {
    // 1) Free messageChain, coalesced frames.
    const c1 = await connectRaw();
    c1.write(
      Buffer.concat([
        encode({ t: "spawn", id: 40, key: "kill-order-1", spec: spawnSpec() }),
        encode({ t: "input", key: "kill-order-1", data: "C1" }),
        encode({ t: "kill", id: 41, key: "kill-order-1" }),
      ])
    );
    expect(
      await waitFor(() =>
        c1.received.some((m) => m.t === "res" && m.id === 41 && m.ok === true)
      )
    ).toBe(true);
    expect(ptyHarness.created.length).toBe(1);
    const fake1 = ptyHarness.created[0];
    expect(fake1.events).toEqual(["write:C1", "kill"]);
    expect(fake1.written).toEqual(["C1"]);
    c1.socket.destroy();

    // 2) messageChain blocked by an unrelated slow attach flush.
    const psSlow = spawnSession("slow-before-kill", spawnSpec());
    const realFlush = psSlow.serializeFlushed.bind(psSlow);
    const gate = deferred();
    const flushSpy = vi
      .spyOn(psSlow, "serializeFlushed")
      .mockImplementation(() => {
        const p = realFlush();
        return gate.promise.then(() => p);
      });

    const c2 = await connectRaw();
    try {
      c2.send({
        t: "attach",
        id: 50,
        key: "slow-before-kill",
        cols: 80,
        rows: 24,
      });
      expect(await waitFor(() => flushSpy.mock.calls.length > 0)).toBe(true);

      c2.write(
        Buffer.concat([
          encode({
            t: "spawn",
            id: 51,
            key: "kill-order-2",
            spec: spawnSpec(),
          }),
          encode({ t: "input", key: "kill-order-2", data: "C1" }),
          encode({ t: "kill", id: 52, key: "kill-order-2" }),
        ])
      );

      expect(getSession("kill-order-2")).toBeUndefined();
      gate.resolve();
      expect(
        await waitFor(() =>
          c2.received.some((m) => m.t === "res" && m.id === 52 && m.ok === true)
        )
      ).toBe(true);
      expect(ptyHarness.created.length).toBe(3);
      const fake2 = ptyHarness.created[2];
      expect(fake2.events).toEqual(["write:C1", "kill"]);
      expect(fake2.written).toEqual(["C1"]);
    } finally {
      gate.resolve();
      flushSpy.mockRestore();
      c2.socket.destroy();
    }
  });

  it("socket close before spliced deferred input runs skips the write and leaves chain state clean", async () => {
    const psSlow = spawnSession("slow-close", spawnSpec());
    const realFlush = psSlow.serializeFlushed.bind(psSlow);
    const gate = deferred();
    const flushSpy = vi
      .spyOn(psSlow, "serializeFlushed")
      .mockImplementation(() => {
        const p = realFlush();
        return gate.promise.then(() => p);
      });

    // Observe actual SERVER-side detach cleanup: host cleanup() unsubscribes the
    // attached session's output/exit listeners on server socket close. Resolving
    // this inside the daemon's wrapped offOutput disposer guarantees the server
    // close event already ran (conn.socket.destroyed === true server-side).
    const serverDetached = deferred();
    const realOnOutput = psSlow.onOutput.bind(psSlow);
    const onOutputSpy = vi
      .spyOn(psSlow, "onOutput")
      .mockImplementation((cb) => {
        const off = realOnOutput(cb);
        let disposed = false;
        return () => {
          off();
          if (!disposed) {
            disposed = true;
            serverDetached.resolve();
          }
        };
      });

    const c = await connectRaw();
    try {
      c.send({ t: "attach", id: 60, key: "slow-close", cols: 80, rows: 24 });
      expect(await waitFor(() => flushSpy.mock.calls.length > 0)).toBe(true);
      expect(onOutputSpy).toHaveBeenCalledTimes(1);

      c.write(
        Buffer.concat([
          encode({
            t: "spawnShell",
            id: 61,
            key: "closed-shell",
            cwd: process.cwd(),
          }),
          encode({ t: "input", key: "closed-shell", data: "after-close" }),
        ])
      );
      const closed = c.closed();
      c.socket.destroy();
      await closed;
      // POSIX timing: client `close` only means the local socket closed; the
      // daemon's server-side socket `close` (where cleanup() sets socket.destroyed
      // and detaches listeners) can arrive on a later event-loop turn. Releasing
      // `gate` before server-side cleanup let handleMessage see a not-yet-
      // destroyed server socket and legitimately run spawnShell. Waiting for the
      // daemon's own unsubscribe makes conn.socket.destroyed true before release.
      await serverDetached.promise;

      gate.resolve();
      // Once server-side close cleanup has run, handleMessage skips spawnShell
      // and spliced input drops its write regardless of drain timing. Allow the
      // microtask chain to drain before verifying the next connection works.
      await new Promise((r) => setTimeout(r, 50));
      expect(ptyHarness.created.length).toBe(1);

      // A fresh connection's lifecycle + input path is unaffected.
      const cNext = await connectRaw();
      cNext.write(
        Buffer.concat([
          encode({
            t: "spawn",
            id: 62,
            key: "after-close-live",
            spec: spawnSpec(),
          }),
          encode({ t: "input", key: "after-close-live", data: "ok" }),
        ])
      );
      expect(await waitFor(() => ptyHarness.created.length === 2)).toBe(true);
      expect(
        await waitFor(() => ptyHarness.created[1].written.includes("ok"))
      ).toBe(true);
      cNext.socket.destroy();
    } finally {
      gate.resolve();
      flushSpy.mockRestore();
      onOutputSpy.mockRestore();
    }
  });
});

describe("protocol fail-closed against pre-flushed-snapshot daemons (finding 6)", () => {
  afterEach(async () => {
    await stopHost();
  });

  it("rejects a v2 handshake (pre-flushed-snapshot daemon) and HostClient refuses it before spawn/attach", async () => {
    const v2Caps = ["spawn.envMode.replace", "spawn.fleetWritableRoots"];
    expect(
      ptyHostCompatibilityError({ protocolVersion: 2, capabilities: v2Caps })
    ).toBeTruthy();

    const pipeName = `stoa-pty-host-test-v2-surviving-${process.pid}`;
    const prevEnv = process.env.STOA_PTY_HOST_NAME;
    process.env.STOA_PTY_HOST_NAME = pipeName;
    const addr = hostAddress();

    const seen: string[] = [];
    const sockets = new Set<net.Socket>();
    const legacySrv = net.createServer((socket) => {
      sockets.add(socket);
      socket.once("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      const decode = createDecoder<ClientMessage>((msg) => {
        seen.push(msg.t);
        if (msg.t === "ping") {
          socket.write(
            encode({
              t: "res",
              id: msg.id,
              ok: true,
              value: { protocolVersion: 2, capabilities: v2Caps },
            })
          );
        }
      });
      socket.on("data", decode);
    });
    await new Promise<void>((resolve, reject) => {
      legacySrv.once("error", reject);
      legacySrv.listen(addr, () => resolve());
    });

    const client = new HostClient();
    try {
      let failure: unknown;
      try {
        await client.spawn("must-not-reach-v2-daemon", {
          ...spawnSpec(),
        });
      } catch (err) {
        failure = err;
      }
      expect(failure).toBeInstanceOf(PtyHostCompatibilityError);
      expect(ptyHostFailureAllowsTier1Fallback(failure)).toBe(false);
      expect(seen.length).toBeGreaterThan(0);
      expect(new Set(seen)).toEqual(new Set(["ping"]));
    } finally {
      client.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => legacySrv.close(() => resolve()));
      if (prevEnv === undefined) delete process.env.STOA_PTY_HOST_NAME;
      else process.env.STOA_PTY_HOST_NAME = prevEnv;
    }
  });
});
