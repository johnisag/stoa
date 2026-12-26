// Isolated daemon socket so this file's daemon doesn't collide with other
// daemon-using test files running in parallel workers (global pipe/socket).
process.env.STOA_PTY_HOST_NAME = `stoa-pty-host-test-snap-boundary-${process.pid}`;

/**
 * End-to-end snapshot boundary tests over REAL PtySession (real headless grid +
 * SerializeAddon) and REAL LocalTransport / daemon IPC socket + HostTransport +
 * AttachSession, with only node-pty's IPty replaced by a controllable stub.
 */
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
import {
  LocalTransport,
  HostTransport,
} from "@/lib/session-backend/pty/transport";
import { HostClient } from "@/lib/session-backend/pty/host-client";
import { AttachSession } from "@/lib/session-backend/pty/attach-session";
import { startHost, stopHost } from "@/lib/session-backend/pty/host";

class FakeIPty {
  private dataCbs = new Set<(d: string) => void>();
  private exitCbs = new Set<(e: { exitCode: number }) => void>();
  public pid = 5151;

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
  write() {}
  resize() {}
  kill() {}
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

function makeRecordingSink() {
  const out: string[] = [];
  const resets: number[] = [];
  const errors: string[] = [];
  let closed = false;
  return {
    out,
    resets,
    errors,
    isClosed: () => closed,
    sink: {
      output: (d: string) => out.push(d),
      exit: () => {},
      error: (m: string) => errors.push(m),
      reset: () => resets.push(out.length),
      close: () => {
        closed = true;
      },
    },
  };
}

async function waitFor(cond: () => boolean, ms = 4000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return cond();
}

describe("LocalTransport (Tier 1) with real PtySession snapshot boundary", () => {
  it("PROMPT-TAIL right before attach is neither lost nor duplicated; early live chunk arrives once after snapshot", async () => {
    const fake = new FakeIPty();
    const ps = new PtySession({
      key: "t1-boundary",
      pty: fake as unknown as IPty,
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
    });
    overrides.set("t1-boundary", ps);
    fake.emitData("INITIAL");
    await new Promise((r) => setTimeout(r, 30));

    fake.emitData("PROMPT-TAIL");
    expect(ps.serialize()).not.toContain("PROMPT-TAIL"); // headless lags raw fanOut

    const rec = makeRecordingSink();
    const s = new AttachSession(new LocalTransport(), rec.sink);
    const p = s.attach("t1-boundary");
    // Emit another marker synchronously while attachStream is flushing headless.
    fake.emitData("DURING-FLUSH-MARK");
    await p;

    // Reset happened BEFORE any output reached the sink, exactly once.
    expect(rec.resets).toEqual([0]);
    expect(rec.errors).toEqual([]);
    const joined = rec.out.join("");
    expect(countOccurrences(joined, "PROMPT-TAIL")).toBe(1);
    expect(countOccurrences(joined, "DURING-FLUSH-MARK")).toBe(1);
    expect(joined.indexOf("PROMPT-TAIL")).toBeLessThan(
      joined.indexOf("DURING-FLUSH-MARK")
    );

    s.detach();
    overrides.delete("t1-boundary");
  });

  it("empty snapshot '' from a real cleared PtySession still resets the client before any output", async () => {
    const fake = new FakeIPty();
    const ps = new PtySession({
      key: "t1-empty-snapshot",
      pty: fake as unknown as IPty,
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
    });
    overrides.set("t1-empty-snapshot", ps);
    fake.emitData("OLD-SCREEN-CONTENT\r\n");
    await new Promise((r) => setTimeout(r, 30));
    // Clear screen + scrollback: SerializeAddon serializes this to "" (empty string).
    fake.emitData("\x1b[2J\x1b[3J\x1b[H");
    expect(await ps.serializeFlushed()).toBe("");

    const rec = makeRecordingSink();
    const s = new AttachSession(new LocalTransport(), rec.sink);
    await s.attach("t1-empty-snapshot");
    s.detach();
    overrides.delete("t1-empty-snapshot");

    expect(rec.errors).toEqual([]);
    expect(rec.resets).toEqual([0]); // reset fired even though snapshot === ""
    expect(rec.out.join("")).not.toContain("OLD-SCREEN-CONTENT");
  });
});

describe("Tier 2 daemon IPC + HostClient gate + HostTransport with real PtySession", () => {
  beforeAll(async () => {
    const ok = await startHost();
    expect(ok).toBe(true);
  });

  afterEach(() => {
    overrides.clear();
  });

  afterAll(async () => {
    await stopHost();
  });

  it("with an existing shared daemon subscription, PROMPT-TAIL and all boundary markers appear exactly once", async () => {
    const fake = new FakeIPty();
    const ps = new PtySession({
      key: "t2-boundary",
      pty: fake as unknown as IPty,
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
    });
    overrides.set("t2-boundary", ps);
    fake.emitData("BASE-BANNER");
    await new Promise((r) => setTimeout(r, 30));

    // Use ONE HostClient for viewer 1 and viewer 2 so both share ONE daemon Conn
    // (the real production topology: singleton HostClient on the web server).
    const client = new HostClient();
    const t1 = new HostTransport();
    (t1 as unknown as { client: HostClient }).client = client;
    const rec1 = makeRecordingSink();
    const s1 = new AttachSession(t1, rec1.sink);
    await s1.attach("t2-boundary", undefined, false, 80, 24);
    expect(rec1.out.join("")).toContain("BASE-BANNER");

    const t2 = new HostTransport();
    (t2 as unknown as { client: HostClient }).client = client;
    const rec2 = makeRecordingSink();
    const s2 = new AttachSession(t2, rec2.sink);

    // Emit PROMPT-TAIL right before attach: raw fanOut immediate, VT still behind.
    fake.emitData("PROMPT-TAIL");
    expect(ps.serialize()).not.toContain("PROMPT-TAIL");
    const p2 = s2.attach("t2-boundary", undefined, false, 80, 24);
    // Emitted during client->daemon IPC transit / before daemon gate: must be in snapshot.
    fake.emitData("IN-TRANSIT-MARK");
    await p2;

    // Emit markers after attach resolved to stress post-res streaming.
    fake.emitData("POST-RES-MARK");
    expect(
      await waitFor(() => rec2.out.join("").includes("POST-RES-MARK"))
    ).toBe(true);

    // Also emit a burst of markers and verify exact-once reconstruction.
    fake.emitData("EXTRA-LINE-1|EXTRA-LINE-2|");
    expect(
      await waitFor(() => rec2.out.join("").includes("EXTRA-LINE-2"))
    ).toBe(true);

    expect(rec2.errors).toEqual([]);
    expect(rec2.isClosed()).toBe(false);
    expect(rec2.resets).toEqual([0]); // exactly one clean reset before snapshot
    const joined = rec2.out.join("");
    for (const marker of [
      "BASE-BANNER",
      "PROMPT-TAIL",
      "IN-TRANSIT-MARK",
      "POST-RES-MARK",
      "EXTRA-LINE-1",
      "EXTRA-LINE-2",
    ]) {
      expect(
        countOccurrences(joined, marker),
        `${marker} must appear exactly once for the re-attached viewer`
      ).toBe(1);
    }

    // Viewer 1 keeps receiving live output exactly once and is not reset by viewer 2.
    expect(countOccurrences(rec1.out.join(""), "PROMPT-TAIL")).toBe(1);
    expect(countOccurrences(rec1.out.join(""), "POST-RES-MARK")).toBe(1);
    expect(rec1.resets).toHaveLength(1);

    s2.detach();
    s1.detach();
    client.close();
  });

  function clientSizes(
    ps: PtySession
  ): Map<number, { cols: number; rows: number }> {
    return (
      ps as unknown as {
        clientSizes: Map<number, { cols: number; rows: number }>;
      }
    ).clientSizes;
  }

  it("fresh attach on an existing shared sub overrides pre-attach sub.lastResize with its own cols/rows", async () => {
    const fake = new FakeIPty();
    const ps = new PtySession({
      key: "t2-shared-size",
      pty: fake as unknown as IPty,
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
    });
    overrides.set("t2-shared-size", ps);

    // ONE shared HostClient = ONE daemon Conn = ONE AttachedSub per key.
    const client = new HostClient();
    const t1 = new HostTransport();
    (t1 as unknown as { client: HostClient }).client = client;
    const rec1 = makeRecordingSink();
    const s1 = new AttachSession(t1, rec1.sink);
    await s1.attach("t2-shared-size", undefined, false, 120, 30);
    expect(ps.cols).toBe(120);
    expect(ps.rows).toBe(30);

    // Desktop viewer resizes outside any attach — daemon records this on sub
    // and applies it immediately to sub.clientId. Viewer 1 stays attached so
    // the shared daemon sub survives (and viewer 2 doesn't send detach).
    s1.resize(100, 35);
    expect(await waitFor(() => ps.cols === 100 && ps.rows === 35)).toBe(true);

    // Phone opens a fresh AttachSession (handle === null). Like ws.onopen, a
    // resize arrives BEFORE attach: only AttachSession.lastSize updates and no
    // daemon resize IPC is sent. Then attach carries explicit 50x28.
    const t2 = new HostTransport();
    (t2 as unknown as { client: HostClient }).client = client;
    const rec2 = makeRecordingSink();
    const s2 = new AttachSession(t2, rec2.sink);
    s2.resize(50, 28);
    await s2.attach("t2-shared-size", undefined, false, 50, 28);

    expect(ps.cols).toBe(50);
    expect(ps.rows).toBe(28);
    // Shared sub has exactly one sizing slot and it now holds 50x28, not 100x35.
    expect([...clientSizes(ps).values()]).toEqual([{ cols: 50, rows: 28 }]);
    expect(rec2.errors).toEqual([]);

    s2.detach();
    s1.detach();
    client.close();
  });

  it("resize received DURING the current attach gate still supersedes the attach's cols/rows", async () => {
    const fake = new FakeIPty();
    const ps = new PtySession({
      key: "t2-gate-resize",
      pty: fake as unknown as IPty,
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
    });
    overrides.set("t2-gate-resize", ps);

    const client = new HostClient();
    const t1 = new HostTransport();
    (t1 as unknown as { client: HostClient }).client = client;
    const rec1 = makeRecordingSink();
    const s1 = new AttachSession(t1, rec1.sink);
    await s1.attach("t2-gate-resize", undefined, false, 80, 24);

    // Gate only the RESULT of serializeFlushed (sentinel still runs now).
    const realFlush = ps.serializeFlushed.bind(ps);
    let release!: () => void;
    const gateP = new Promise<void>((r) => (release = r));
    const flushSpy = vi.spyOn(ps, "serializeFlushed").mockImplementation(() => {
      const p = realFlush();
      return gateP.then(() => p);
    });

    // Viewer 1 re-attaches with explicit 60x22, then a live resize to 44x19
    // arrives on the socket while the flush result is still held by the gate.
    const p1 = s1.attach("t2-gate-resize", undefined, false, 60, 22);
    expect(await waitFor(() => flushSpy.mock.calls.length > 0)).toBe(true);
    client.resize("t2-gate-resize", 44, 19);
    // capture is handled on the same socket after resize -> resize frame is
    // guaranteed to have been decoded/recorded into the active gate by now.
    await client.capture("t2-gate-resize");

    release();
    flushSpy.mockRestore();
    await p1;

    // Post-flush sizing must apply gate.lastResize (44x19), never revert to 60x22.
    expect(ps.cols).toBe(44);
    expect(ps.rows).toBe(19);

    s1.detach();
    client.close();
  });
});
