/**
 * Session attach / reconnect / detach acceptance suite — pure headless, no
 * node-pty and no agent binaries.
 *
 * Exercises the REAL AttachSession state machine over the REAL LocalTransport and
 * REAL PtySession (real @xterm/headless grid + SerializeAddon snapshot boundary,
 * multi-client min-size sizing, raw-buffer cap, fan-out isolation) with ONLY:
 *  - node-pty's IPty replaced by an in-memory FakeIPty (records stdin/resize/kill
 *    and lets the test drive output and exit deterministically), and
 *  - registry.ts replaced by an in-memory Map (so node-pty is never even loaded
 *    and no process is ever spawned).
 *
 * Client-side results are checked two ways:
 *  1. Raw frame/order invariants on a recording AttachSink (reset before
 *     snapshot, exact-once markers, close-only on overflow, exit last), and
 *  2. Replaying the recorded frames into a fresh headless xterm Terminal and
 *     comparing its rendered screen+scrollback with the server PtySession's
 *     rendered capture() — proving VT-level coherence with no gaps or dups.
 *
 * Lives in the parallel `unit` project (not PTY_TESTS).
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Terminal } from "@xterm/headless";
import type { IPty } from "node-pty";
import { AttachSession } from "@/lib/session-backend/pty/attach-session";
import type { AttachSink } from "@/lib/session-backend/pty/attach-session";
import { LocalTransport } from "@/lib/session-backend/pty/transport";
import type {
  AttachHandle,
  AttachRequest,
  PtyTransport,
} from "@/lib/session-backend/pty/transport";
import { PtySession } from "@/lib/session-backend/pty/pty-session";
import type { SpawnSpec } from "@/lib/session-backend/pty/registry";

type PtySessionInstance =
  import("@/lib/session-backend/pty/pty-session").PtySession;

// ── In-memory replacement for registry.ts (vi.mock is hoisted) ───────────────
const reg = vi.hoisted(() => ({
  sessions: new Map<string, PtySessionInstance>(),
  fakeBySession: new Map<PtySessionInstance, FakeIPty>(),
  spawnedSpecs: [] as SpawnSpec[],
  kills: [] as string[],
}));

vi.mock("@/lib/session-backend/pty/registry", () => ({
  getSession: (key: string) => reg.sessions.get(key),
  hasSession: (key: string) => reg.sessions.has(key),
  listSessions: () => [...reg.sessions.values()],
  spawnSession: (key: string, spec: SpawnSpec) => {
    reg.spawnedSpecs.push(spec);
    const existing = reg.sessions.get(key);
    if (existing && existing.alive && !existing.dying) return existing;
    const { session } = createFakeSession(
      key,
      spec.cols ?? 80,
      spec.rows ?? 24,
      spec.cwd || process.cwd()
    );
    reg.sessions.set(key, session);
    return session;
  },
  spawnShellSession: (key: string, cwd: string, cols = 80, rows = 24) => {
    const { session } = createFakeSession(key, cols, rows, cwd);
    reg.sessions.set(key, session);
    return session;
  },
  killSessionAndWait: async (key: string) => {
    reg.kills.push(key);
    const s = reg.sessions.get(key);
    if (s) {
      s.markDying();
      s.kill();
    }
    for (const [k, v] of reg.sessions) {
      if (v === s) reg.sessions.delete(k);
    }
  },
  renameSession: (oldKey: string, newKey: string) => {
    const s = reg.sessions.get(oldKey);
    if (!s || (oldKey !== newKey && reg.sessions.has(newKey))) return false;
    reg.sessions.delete(oldKey);
    s.key = newKey;
    reg.sessions.set(newKey, s);
    return true;
  },
}));

/** Controllable stand-in for node-pty's IPty. Never spawns anything. */
class FakeIPty {
  readonly pid = 31337;
  readonly writes: string[] = [];
  readonly resizeCalls: Array<[number, number]> = [];
  killCount = 0;
  private dataCbs = new Set<(d: string) => void>();
  private exitCbs = new Set<(e: { exitCode: number }) => void>();
  private exited = false;

  onData(cb: (d: string) => void) {
    this.dataCbs.add(cb);
    return { dispose: () => this.dataCbs.delete(cb) };
  }

  onExit(cb: (e: { exitCode: number }) => void) {
    this.exitCbs.add(cb);
    return { dispose: () => this.exitCbs.delete(cb) };
  }

  write(data: string): void {
    this.writes.push(data);
  }

  resize(cols: number, rows: number): void {
    this.resizeCalls.push([cols, rows]);
  }

  kill(): void {
    this.killCount++;
  }

  emitData(data: string): void {
    for (const cb of [...this.dataCbs]) cb(data);
  }

  emitExit(exitCode: number): void {
    if (this.exited) return;
    this.exited = true;
    for (const cb of [...this.exitCbs]) cb({ exitCode });
  }

  /**
   * Fire the exit callback repeatedly, BYPASSING this fake's own once-guard, so
   * a test proves the product deduplicates rather than the harness doing it.
   */
  emitExitTwice(exitCode: number): void {
    for (let i = 0; i < 2; i++) {
      for (const cb of [...this.exitCbs]) cb({ exitCode });
    }
  }

  dispose(): void {
    this.dataCbs.clear();
    this.exitCbs.clear();
  }
}

function createFakeSession(
  key: string,
  cols = 80,
  rows = 24,
  cwd = process.cwd()
): { fake: FakeIPty; session: PtySession } {
  const fake = new FakeIPty();
  const session = new PtySession({
    key,
    pty: fake as unknown as IPty,
    cwd,
    cols,
    rows,
  });
  reg.fakeBySession.set(session, fake);
  // Mirror registry.spawnSession's identity-based reap on process exit.
  session.onExit(() => {
    for (const [k, v] of reg.sessions) {
      if (v === session) reg.sessions.delete(k);
    }
  });
  return { fake, session };
}

function putSession(
  key: string,
  cols = 80,
  rows = 24
): { fake: FakeIPty; session: PtySession } {
  const made = createFakeSession(key, cols, rows);
  reg.sessions.set(key, made.session);
  return made;
}

function fakeOf(session: PtySession): FakeIPty {
  const fake = reg.fakeBySession.get(session);
  if (!fake) throw new Error("session not created by createFakeSession");
  return fake;
}

/**
 * Wraps LocalTransport and runs its real attachStream immediately (so the real
 * subscribeWithSnapshot boundary + sizing registration happen now), optionally
 * holding delivery of the resolved AttachHandle to AttachSession until the test
 * releases a gate. This simulates a slow attach IPC round-trip deterministically.
 */
class GatedLocalTransport implements PtyTransport {
  readonly inner = new LocalTransport();
  holding = false;
  private gateReleasers: Array<() => void> = [];
  readonly attachRequests: AttachRequest[] = [];

  pendingGateCount(): number {
    return this.gateReleasers.length;
  }

  releaseGate(index = 0): void {
    const release = this.gateReleasers.splice(index, 1)[0];
    if (!release) throw new Error(`No pending attach gate at index ${index}`);
    release();
  }

  async attachStream(req: AttachRequest): Promise<AttachHandle> {
    this.attachRequests.push(req);
    const hold = this.holding;
    const handle = await this.inner.attachStream(req);
    if (!hold) return handle;
    return new Promise<AttachHandle>((resolve) => {
      this.gateReleasers.push(() => resolve(handle));
    });
  }

  spawn(key: string, spec: SpawnSpec): Promise<void> {
    return this.inner.spawn(key, spec);
  }
  kill(key: string): Promise<void> {
    return this.inner.kill(key);
  }
  rename(oldKey: string, newKey: string): Promise<void> {
    return this.inner.rename(oldKey, newKey);
  }
  exists(key: string): Promise<boolean> {
    return this.inner.exists(key);
  }
  list(): Promise<string[]> {
    return this.inner.list();
  }
  listActivity() {
    return this.inner.listActivity();
  }
  panePath(key: string): Promise<string | null> {
    return this.inner.panePath(key);
  }
  pid(key: string): Promise<number | null> {
    return this.inner.pid(key);
  }
  capture(key: string, lines?: number): Promise<string> {
    return this.inner.capture(key, lines);
  }
  write(key: string, data: string): void {
    this.inner.write(key, data);
  }
}

type Frame =
  | { type: "reset" }
  | { type: "output"; data: string }
  | { type: "exit"; code: number }
  | { type: "error"; message: string }
  | { type: "close" };

function makeRecorder() {
  const frames: Frame[] = [];
  const out: string[] = [];
  const resets: number[] = [];
  const exits: number[] = [];
  const errors: string[] = [];
  const state = { closeCount: 0, throwOnOutput: false };
  const sink: AttachSink = {
    output(data) {
      if (state.throwOnOutput) throw new Error("viewer socket write failed");
      out.push(data);
      frames.push({ type: "output", data });
    },
    exit(code) {
      exits.push(code);
      frames.push({ type: "exit", code });
    },
    error(message) {
      errors.push(message);
      frames.push({ type: "error", message });
    },
    reset() {
      resets.push(out.length);
      frames.push({ type: "reset" });
    },
    close() {
      state.closeCount++;
      frames.push({ type: "close" });
    },
  };
  return {
    sink,
    frames,
    out,
    resets,
    exits,
    errors,
    state,
    text: () => out.join(""),
  };
}
type Recorder = ReturnType<typeof makeRecorder>;

function flushXterm(term: Terminal): Promise<void> {
  return new Promise<void>((resolve) => term.write("", resolve));
}

/** Replay server frames into a fresh client VT, respecting write/reset FIFO. */
async function renderClient(frames: Frame[], cols: number, rows: number) {
  const term = new Terminal({
    cols,
    rows,
    scrollback: 1000,
    allowProposedApi: true,
  });
  for (const f of frames) {
    if (f.type === "reset") {
      await flushXterm(term);
      term.reset();
      await flushXterm(term);
    } else if (f.type === "output") {
      await new Promise<void>((resolve) => term.write(f.data, resolve));
    }
  }
  return term;
}

function clientNonEmptyLines(term: Terminal): string[] {
  const b = term.buffer.active;
  const lines: string[] = [];
  for (let y = 0; y < b.length; y++) {
    const line = b.getLine(y)?.translateToString(true) ?? "";
    if (line.trim().length > 0) lines.push(line);
  }
  return lines;
}

function serverNonEmptyLines(session: PtySession): string[] {
  return session
    .capture(5000)
    .split("\n")
    .filter((l) => l.trim().length > 0);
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

async function waitFor(cond: () => boolean, ms = 4000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error("waitFor timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

const liveAttachSessions: AttachSession[] = [];
const clientTerms: Terminal[] = [];

function makeClient(
  t: PtyTransport,
  rec: Recorder,
  isFenced?: (key: string) => boolean
): AttachSession {
  const s = new AttachSession(t, rec.sink, isFenced);
  liveAttachSessions.push(s);
  return s;
}

async function expectClientMatchesServer(
  rec: Recorder,
  session: PtySession
): Promise<void> {
  const term = await renderClient(rec.frames, session.cols, session.rows);
  clientTerms.push(term);
  expect(clientNonEmptyLines(term)).toEqual(serverNonEmptyLines(session));
}

afterEach(() => {
  for (const s of liveAttachSessions.splice(0)) s.detach();
  for (const term of clientTerms.splice(0)) term.dispose();
  for (const fake of reg.fakeBySession.values()) fake.dispose();
  reg.sessions.clear();
  reg.fakeBySession.clear();
  reg.spawnedSpecs.length = 0;
  reg.kills.length = 0;
  vi.restoreAllMocks();
});

describe("coherent snapshot+stream attach without gaps or duplicates", () => {
  it("delivers pre-attach, boundary, in-flight, and live bytes once each and renders identically on a fresh client VT", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("coh-1", 100, 30);

    // Pre-attach history + a TUI spinner overwrite: rendered snapshot must hold
    // SPINNER-DONE, never the overwritten SPINNER-OLD raw bytes.
    const preMarkers = Array.from(
      { length: 40 },
      (_, i) => `PRE-${String(i).padStart(2, "0")}`
    );
    fake.emitData(preMarkers.map((m) => `${m}\r\n`).join(""));
    fake.emitData("SPINNER-OLD\r\x1b[KSPINNER-DONE\r\n");
    await session.serializeFlushed();
    expect(session.capture()).toContain("SPINNER-DONE");
    expect(session.capture()).not.toContain("SPINNER-OLD");

    const rec = makeRecorder();
    const s = makeClient(t, rec);
    const p = s.attach("coh-1", undefined, false, 100, 30);

    // Bytes arriving after subscribeWithSnapshot registered its listener but
    // before its VT sentinel resolves — must land in live replay after snapshot
    // exactly once, never in snapshot and never dropped.
    fake.emitData("BOUNDARY-TAIL\r\nDURING-FLUSH-1\r\n");
    fake.emitData("DURING-FLUSH-2\r\n");
    await Promise.resolve();
    fake.emitData("MICROTASK-MARK\r\n");
    await p;

    fake.emitData("LIVE-ONE\r\n");
    fake.emitData("LIVE-TWO\r\n");

    expect(rec.errors).toEqual([]);
    expect(rec.exits).toEqual([]);
    expect(rec.state.closeCount).toBe(0);
    expect(rec.resets).toEqual([0]); // one reset before ANY output

    // Snapshot is the first output frame; pre-attach markers are in it, while
    // post-subscribe boundary bytes are replayed after it (not inside it).
    expect(rec.out[0]).toContain("SPINNER-DONE");
    expect(rec.out[0]).toContain("PRE-00");
    expect(rec.out[0]).not.toContain("BOUNDARY-TAIL");
    expect(rec.text()).not.toContain("SPINNER-OLD");

    const markers = [
      ...preMarkers,
      "SPINNER-DONE",
      "BOUNDARY-TAIL",
      "DURING-FLUSH-1",
      "DURING-FLUSH-2",
      "MICROTASK-MARK",
      "LIVE-ONE",
      "LIVE-TWO",
    ];
    const joined = rec.text();
    for (const m of markers) {
      expect(countOccurrences(joined, m), `${m} count`).toBe(1);
    }

    // Post-snapshot FIFO order is preserved in the delivered stream.
    const pos = (m: string) => joined.indexOf(m);
    expect(pos("SPINNER-DONE")).toBeLessThan(pos("BOUNDARY-TAIL"));
    expect(pos("BOUNDARY-TAIL")).toBeLessThan(pos("DURING-FLUSH-1"));
    expect(pos("DURING-FLUSH-1")).toBeLessThan(pos("DURING-FLUSH-2"));
    expect(pos("DURING-FLUSH-2")).toBeLessThan(pos("LIVE-ONE"));
    expect(pos("LIVE-ONE")).toBeLessThan(pos("LIVE-TWO"));

    // Full VT grid + scrollback equality (no reorder, wrap garble, or loss).
    await expectClientMatchesServer(rec, session);
  });

  it("resets an empty snapshot '' from a cleared session before replaying post-clear bytes", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("coh-clear", 80, 24);
    fake.emitData("STALE-BEFORE-CLEAR\r\n");
    await session.serializeFlushed();
    fake.emitData("\x1b[2J\x1b[3J\x1b[H");
    expect(await session.serializeFlushed()).toBe("");

    const rec = makeRecorder();
    const s = makeClient(t, rec);
    const p = s.attach("coh-clear");
    fake.emitData("POST-CLEAR-1\r\nPOST-CLEAR-2\r\n");
    await p;

    expect(rec.resets).toEqual([0]);
    expect(rec.errors).toEqual([]);
    expect(rec.text()).toBe("POST-CLEAR-1\r\nPOST-CLEAR-2\r\n");
    await expectClientMatchesServer(rec, session);
    const term = await renderClient(rec.frames, 80, 24);
    clientTerms.push(term);
    expect(clientNonEmptyLines(term)).toEqual(["POST-CLEAR-1", "POST-CLEAR-2"]);
  });
});

describe("reconnect and overlapping attach", () => {
  it("detaches on disconnect and reconnects (new socket or same AttachSession) to a clean repaint including output produced while away", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("rc-1", 100, 30);
    const initial = Array.from(
      { length: 20 },
      (_, i) => `HIST-${String(i).padStart(2, "0")}`
    );
    fake.emitData(
      ["SESSION-START", ...initial].map((l) => `${l}\r\n`).join("")
    );
    await session.serializeFlushed();

    const rec1 = makeRecorder();
    const s1 = makeClient(t, rec1);
    await s1.attach("rc-1", undefined, false, 100, 30);
    expect(countOccurrences(rec1.text(), "SESSION-START")).toBe(1);

    // Disconnect viewer 1; session produces more output while nobody receives it.
    s1.detach();
    const outLenAtDisconnect = rec1.out.length;
    const away = Array.from(
      { length: 25 },
      (_, i) => `AWAY-${String(i).padStart(2, "0")}`
    );
    fake.emitData(away.map((l) => `${l}\r\n`).join(""));
    await session.serializeFlushed();

    expect(rec1.out.length).toBe(outLenAtDisconnect);
    expect(session.alive).toBe(true);

    // (a) Reconnect on a FRESH AttachSession (new WebSocket on open): gets a
    // single reset + snapshot with both pre-disconnect and away output once.
    const rec2 = makeRecorder();
    const s2 = makeClient(t, rec2);
    await s2.attach("rc-1", undefined, false, 100, 30);
    expect(rec2.resets).toEqual([0]);
    expect(rec2.errors).toEqual([]);
    for (const m of ["SESSION-START", "HIST-07", "AWAY-00", "AWAY-24"]) {
      expect(countOccurrences(rec2.text(), m), `fresh ${m}`).toBe(1);
    }
    await expectClientMatchesServer(rec2, session);

    // (b) Re-attach on the SAME AttachSession over prior content: a second reset
    // fires after old output and before the new snapshot — never layers two
    // copies of scrollback.
    const lenBeforeReattach = rec1.out.length;
    await s1.attach("rc-1", undefined, false, 100, 30);
    expect(rec1.resets).toEqual([0, lenBeforeReattach]);
    expect(
      countOccurrences(rec1.out.slice(lenBeforeReattach).join(""), "HIST-07")
    ).toBe(1);
    await expectClientMatchesServer(rec1, session);

    // Live fan-out continues once per attached viewer, session never respawned.
    fake.emitData("BACK-LIVE\r\n");
    expect(countOccurrences(rec2.text(), "BACK-LIVE")).toBe(1);
    expect(session.alive).toBe(true);
    expect(fake.killCount).toBe(0);
  });

  it("keeps only one winner when two attaches overlap, in either resolution order, and detaches the loser handle's sizing slot", async () => {
    for (const resolveOrder of ["oldest-first", "newest-first"] as const) {
      const t = new GatedLocalTransport();
      const { fake, session } = putSession("rc-overlap", 120, 40);
      t.holding = true;
      const rec = makeRecorder();
      const s = makeClient(t, rec);

      const p1 = s.attach("rc-overlap", undefined, false, 120, 40); // loser size
      const p2 = s.attach("rc-overlap", undefined, false, 90, 28); // winner size
      await waitFor(() => t.pendingGateCount() === 2);

      // Live fan-out while both handles exist on PtySession: loser's closure
      // must drop it by seq, winner's buffers it.
      fake.emitData("OVERLAP-CHUNK\r\n");

      if (resolveOrder === "oldest-first") {
        t.releaseGate(0); // removes oldest; newer shifts to index 0
        t.releaseGate(0);
      } else {
        t.releaseGate(1); // removes newer at index 1
        t.releaseGate(0); // then older at index 0
      }
      await Promise.all([p1, p2]);

      expect(rec.resets, resolveOrder).toEqual([0]);
      expect(rec.errors, resolveOrder).toEqual([]);
      expect(countOccurrences(rec.text(), "OVERLAP-CHUNK")).toBe(1);

      fake.emitData("POST-OVERLAP\r\n");
      expect(countOccurrences(rec.text(), "POST-OVERLAP")).toBe(1);
      expect(countOccurrences(rec.text(), "OVERLAP-CHUNK")).toBe(1);

      // Behavioral proof loser handle's client slot was removed (not just
      // gated by seq): resizing winner to 130x50 must set pty to 130x50; if
      // loser's 120x40 sizing slot leaked, min-size policy would clamp cols to 120.
      s.resize(130, 50);
      expect(session.cols, resolveOrder).toBe(130);
      expect(session.rows, resolveOrder).toBe(50);

      s.detach();
      expect(session.alive).toBe(true);
      expect(fake.killCount).toBe(0);
      for (const live of liveAttachSessions.splice(0)) live.detach();
      reg.sessions.clear();
    }
  });
});

describe("resize dedupe and sizing validation", () => {
  it("dedupes repeated identical resize frames before they reach the PTY (SIGWINCH storm guard)", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("rs-dedupe", 80, 24);
    const rec = makeRecorder();
    const s = makeClient(t, rec);

    // Attaching at the session's current size is itself a no-op resize.
    await s.attach("rs-dedupe", undefined, false, 80, 24);
    expect(fake.resizeCalls).toEqual([]);

    for (let i = 0; i < 30; i++) s.resize(80, 24); // keyboard flutter
    expect(fake.resizeCalls).toEqual([]);

    s.resize(100, 35);
    expect(fake.resizeCalls).toEqual([[100, 35]]);
    for (let i = 0; i < 30; i++) s.resize(100, 35);
    expect(fake.resizeCalls).toEqual([[100, 35]]);

    s.resize(100, 36);
    expect(fake.resizeCalls).toEqual([
      [100, 35],
      [100, 36],
    ]);
    expect(session.cols).toBe(100);
    expect(session.rows).toBe(36);
  });

  it("applies multi-viewer min-size policy and dedupes size changes that do not change the effective min", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("rs-min", 120, 40);
    const recA = makeRecorder();
    const recB = makeRecorder();
    const sA = makeClient(t, recA);
    const sB = makeClient(t, recB);

    await sA.attach("rs-min", undefined, false, 120, 40);
    expect(fake.resizeCalls).toEqual([]);

    await sB.attach("rs-min", undefined, false, 80, 24);
    expect(session.cols).toBe(80);
    expect(session.rows).toBe(24);
    expect(fake.resizeCalls).toEqual([[80, 24]]);

    // A grows wider/taller, but B (80x24) still sets the min -> no PTY resize.
    sA.resize(140, 45);
    expect(session.cols).toBe(80);
    expect(session.rows).toBe(24);
    expect(fake.resizeCalls).toEqual([[80, 24]]);

    // B detaches -> A's 140x45 now governs and reaches the PTY once.
    sB.detach();
    expect(session.cols).toBe(140);
    expect(session.rows).toBe(45);
    expect(fake.resizeCalls).toEqual([
      [80, 24],
      [140, 45],
    ]);

    sA.resize(140, 45);
    expect(fake.resizeCalls).toHaveLength(2);
  });

  it("ignores invalid resize dimensions and never poisons lastSize carried into a reconnect", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("rs-invalid", 90, 28);
    const rec = makeRecorder();
    const s = makeClient(t, rec);

    await s.attach("rs-invalid", undefined, false, 90, 28);
    for (const [c, r] of [
      [0, 30],
      [-5, 30],
      [30, 0],
      [30, -2],
      [Number.NaN, 30],
      [90, Number.NaN],
      [90, Number.POSITIVE_INFINITY],
      [10.5, 20],
    ]) {
      s.resize(c, r);
    }
    expect(fake.resizeCalls).toEqual([]);
    expect(session.cols).toBe(90);

    await s.attach("rs-invalid"); // no explicit size -> uses last VALID size
    const lastReq = t.attachRequests.at(-1)!;
    expect(lastReq.cols).toBe(90);
    expect(lastReq.rows).toBe(28);
    expect(fake.resizeCalls).toEqual([]);
  });
});

describe("multiple viewers and observers", () => {
  it("fans out live output once to every viewer, never resets an existing viewer on join, and keeps observers read-only and non-sizing", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("mv-1", 120, 40);
    fake.emitData("COMMON-START\r\n");
    await session.serializeFlushed();

    const recA = makeRecorder();
    const sA = makeClient(t, recA);
    await sA.attach("mv-1", undefined, false, 120, 40);

    const recB = makeRecorder();
    const sB = makeClient(t, recB);
    await sB.attach("mv-1", undefined, false, 60, 25);
    expect(session.cols).toBe(60);
    expect(session.rows).toBe(25);

    // B joining must not reset A or replay COMMON-START into A.
    expect(recA.resets).toEqual([0]);
    expect(countOccurrences(recA.text(), "COMMON-START")).toBe(1);
    expect(countOccurrences(recB.text(), "COMMON-START")).toBe(1);

    fake.emitData("BOTH-SEE-THIS\r\n");
    expect(countOccurrences(recA.text(), "BOTH-SEE-THIS")).toBe(1);
    expect(countOccurrences(recB.text(), "BOTH-SEE-THIS")).toBe(1);

    // Tiny observer joins: gets snapshot + live stream, never shrinks or writes.
    const recObs = makeRecorder();
    const sObs = makeClient(t, recObs);
    await sObs.attach("mv-1", undefined, true, 20, 10);
    expect(session.cols).toBe(60);
    expect(session.rows).toBe(25);
    expect(recObs.text()).toContain("BOTH-SEE-THIS");

    sObs.write("observer-injection");
    sObs.resize(5, 5);
    expect(fake.writes).toEqual([]);
    expect(session.cols).toBe(60);

    fake.emitData("OBS-LIVE\r\n");
    expect(countOccurrences(recObs.text(), "OBS-LIVE")).toBe(1);
    expect(countOccurrences(recA.text(), "OBS-LIVE")).toBe(1);
    expect(countOccurrences(recB.text(), "OBS-LIVE")).toBe(1);

    // Normal viewer input reaches the PTY; A resizing still > B's min keeps min.
    sA.write("typed-input");
    expect(fake.writes).toEqual(["typed-input"]);
    sA.resize(80, 30);
    expect(session.cols).toBe(60);
    expect(session.rows).toBe(25);

    // Detaching tiny observer does not alter sizing; detaching B lets pty grow to A's 80x30.
    sObs.detach();
    sB.detach();
    expect(session.cols).toBe(80);
    expect(session.rows).toBe(30);
    expect(fake.resizeCalls).not.toContainEqual([20, 10]);
    expect(fake.resizeCalls).not.toContainEqual([5, 5]);
    expect(session.alive).toBe(true);
  });

  it("isolates a throwing viewer sink so other viewers and the durable session are unaffected", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("mv-throw", 100, 30);
    // Attach throwing viewer FIRST so its exception must not abort iteration
    // before the healthy viewer (Set insertion order).
    const badRec = makeRecorder();
    const badS = makeClient(t, badRec);
    await badS.attach("mv-throw", undefined, false, 70, 25);

    const goodRec = makeRecorder();
    const goodS = makeClient(t, goodRec);
    await goodS.attach("mv-throw", undefined, false, 100, 30);
    expect(session.cols).toBe(70); // min of 70x25 and 100x30

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    badRec.state.throwOnOutput = true;

    fake.emitData("SURVIVES-THROW\r\n");
    expect(errSpy).toHaveBeenCalled(); // positive control: throw really happened
    expect(countOccurrences(goodRec.text(), "SURVIVES-THROW")).toBe(1);
    expect(session.alive).toBe(true);
    expect(fake.killCount).toBe(0);

    badS.detach();
    fake.emitData("AFTER-BAD-DETACH\r\n");
    expect(countOccurrences(goodRec.text(), "AFTER-BAD-DETACH")).toBe(1);
    expect(goodRec.errors).toEqual([]);
  });
});

describe("exit handling", () => {
  it("delivers exit code once to attached viewers only and blocks input on a dead session", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("ex-1", 80, 24);
    const rec1 = makeRecorder();
    const rec2 = makeRecorder();
    const recGone = makeRecorder();
    const s1 = makeClient(t, rec1);
    const s2 = makeClient(t, rec2);
    const sGone = makeClient(t, recGone);

    await s1.attach("ex-1");
    await s2.attach("ex-1");
    await sGone.attach("ex-1");
    sGone.detach();

    fake.emitExit(42);
    expect(session.alive).toBe(false);
    expect(rec1.exits).toEqual([42]);
    expect(rec2.exits).toEqual([42]);
    expect(recGone.exits).toEqual([]);
    expect(rec1.errors).toEqual([]);

    s1.write("input-after-exit");
    expect(fake.writes).toEqual([]);

    // A duplicate node-pty callback must not reach viewers a second time.
    fake.emitExitTwice(42);
    expect(rec1.exits).toEqual([42]);

    // Double-firing on a still-live session also delivers exactly one exit.
    const recDouble = makeRecorder();
    const { fake: fakeDouble } = putSession("ex-double", 80, 24);
    const sDouble = makeClient(t, recDouble);
    await sDouble.attach("ex-double");
    fakeDouble.emitExitTwice(9);
    expect(recDouble.exits).toEqual([9]);

    const recOther = makeRecorder();
    const { fake: fake2 } = putSession("ex-clean-0", 80, 24);
    const sOther = makeClient(t, recOther);
    await sOther.attach("ex-clean-0");
    fake2.emitExit(0);
    expect(recOther.exits).toEqual([0]);
  });

  it("holds an exit that races in-flight attach until after reset, snapshot, and final output", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("ex-race", 80, 24);
    fake.emitData("PRE-EXIT-SCREEN\r\n");
    await session.serializeFlushed();

    t.holding = true;
    const rec = makeRecorder();
    const s = makeClient(t, rec);
    const p = s.attach("ex-race");

    // Emitted synchronously while subscribeWithSnapshot is still flushing, so
    // the exit lands in PtySession's early gate and then AttachSession.pendingExit.
    fake.emitData("FINAL-WORDS-BEFORE-EXIT\r\n");
    fake.emitExit(5);

    await waitFor(() => t.pendingGateCount() === 1);
    expect(rec.exits).toEqual([]); // not emitted before snapshot
    expect(rec.out).toEqual([]);

    t.releaseGate(0);
    await p;

    expect(rec.exits).toEqual([5]);
    expect(rec.errors).toEqual([]);
    expect(rec.resets).toEqual([0]);
    expect(rec.frames[0]).toEqual({ type: "reset" });
    expect(rec.frames.at(-1)).toEqual({ type: "exit", code: 5 });
    // Final bytes are written before the exit notification so the client's
    // [Session ended] banner cannot be interleaved behind trailing output.
    expect(rec.out.at(-1)).toContain("FINAL-WORDS-BEFORE-EXIT");
    expect(countOccurrences(rec.text(), "FINAL-WORDS-BEFORE-EXIT")).toBe(1);
    expect(rec.text()).toContain("PRE-EXIT-SCREEN");
    expect(session.alive).toBe(false);
  });

  it("respawns cleanly on attach-with-spawn after exit without leaking stale exit or output into the new attachment", async () => {
    const t = new GatedLocalTransport();
    const { fake: oldFake, session: oldSession } = putSession(
      "relaunch-1",
      80,
      24
    );
    const rec = makeRecorder();
    const s = makeClient(t, rec);

    await s.attach("relaunch-1", undefined, false, 80, 24);
    oldFake.emitExit(1);
    expect(rec.exits).toEqual([1]);
    expect(oldSession.alive).toBe(false);

    // Re-attach with spawn spec on the SAME AttachSession (relaunch flow).
    await s.attach(
      "relaunch-1",
      { binary: "fake-agent-cli", args: ["--flag"], cwd: process.cwd() },
      false,
      90,
      30
    );

    // Spawn request reached the transport seam with exact argv/cols/rows, but
    // no real binary was launched (in-memory registry created a FakeIPty).
    expect(reg.spawnedSpecs).toHaveLength(1);
    expect(reg.spawnedSpecs[0].binary).toBe("fake-agent-cli");
    expect(reg.spawnedSpecs[0].args).toEqual(["--flag"]);
    expect(reg.spawnedSpecs[0].cols).toBe(90);
    expect(reg.spawnedSpecs[0].rows).toBe(30);

    const newSession = reg.sessions.get("relaunch-1")!;
    expect(newSession).toBeDefined();
    expect(newSession).not.toBe(oldSession);
    expect(newSession.alive).toBe(true);
    expect(newSession.cols).toBe(90);
    expect(newSession.rows).toBe(30);
    expect(s.key).toBe("relaunch-1");

    // Input routes only to the NEW process; old fake gets nothing.
    s.write("ping-new");
    const newFake = fakeOf(newSession);
    expect(newFake.writes).toEqual(["ping-new"]);
    expect(oldFake.writes).toEqual([]);

    // Ghost bytes / duplicate exit from old PTY never reach the reattached sink.
    const lenAfterNewAttach = rec.out.length;
    oldFake.emitData("GHOST-FROM-OLD-PTY\r\n");
    oldFake.emitExit(1);
    expect(rec.out.length).toBe(lenAfterNewAttach);
    expect(rec.exits).toEqual([1]); // still only the old exit so far

    newFake.emitData("FRESH-SESSION-BANNER\r\n");
    expect(rec.text()).toContain("FRESH-SESSION-BANNER");

    newFake.emitExit(0);
    expect(rec.exits).toEqual([1, 0]); // fresh exit on new process still delivered
  });

  it("never respawns on post-exit attach WITHOUT spawn (socket reconnect), and spawns ONCE on explicit relaunch WITH spawn", async () => {
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const t = new GatedLocalTransport();
    const key = "relaunch-no-auto-spawn";
    const initialSpawn = {
      binary: "fake-agent",
      args: ["--model", "opus"],
      cwd: process.cwd(),
    };
    const rec1 = makeRecorder();
    const s1 = makeClient(t, rec1);

    // 1) Initial launch via attach-with-spawn creates one process.
    await s1.attach(key, initialSpawn, false, 80, 24);
    expect(reg.fakeBySession.size).toBe(1);
    expect(reg.spawnedSpecs).toHaveLength(1);
    const oldSession = reg.sessions.get(key)!;
    const oldFake = fakeOf(oldSession);

    // 2) Process exits; durable registry entry is reaped.
    oldFake.emitExit(1);
    expect(rec1.exits).toEqual([1]);
    expect(oldSession.alive).toBe(false);
    await waitFor(() => !reg.sessions.has(key));

    // 3) Reconnect on the SAME AttachSession WITHOUT spawn: no new PTY, no spawn
    //    request on the transport, clean error instead of a silent fresh agent.
    await s1.attach(key, undefined, false, 80, 24);
    expect(reg.fakeBySession.size).toBe(1);
    expect(reg.spawnedSpecs).toHaveLength(1);
    expect(reg.sessions.get(key)?.alive ?? false).toBe(false);
    expect(rec1.errors).toHaveLength(1);

    // 4) Fresh socket / fresh AttachSession reconnect after disconnect: attach
    //    without `spawn` likewise never respawns.
    s1.detach();
    const rec2 = makeRecorder();
    const s2 = makeClient(t, rec2);
    await s2.attach(key, undefined, false, 80, 24);
    expect(reg.fakeBySession.size).toBe(1);
    expect(reg.sessions.get(key)?.alive ?? false).toBe(false);
    expect(rec2.errors).toHaveLength(1);
    // Only the very first attach ever carried a `spawn` payload to the transport.
    expect(
      t.attachRequests.filter((r) => r.key === key && r.spawn)
    ).toHaveLength(1);

    // 5) Explicit relaunch `attach` WITH `spawn` (launch options preserved in
    //    args/cwd) spawns a fresh process exactly once.
    const relaunchSpawn = {
      binary: "fake-agent",
      args: ["--dangerously-skip-permissions", "--model", "sonnet"],
      cwd: process.cwd(),
    };
    await s2.attach(key, relaunchSpawn, false, 100, 35);
    expect(reg.fakeBySession.size).toBe(2); // exactly ONE new PTY process
    expect(reg.spawnedSpecs).toHaveLength(2);
    expect(reg.spawnedSpecs[1]).toMatchObject({
      binary: "fake-agent",
      args: relaunchSpawn.args,
      cwd: process.cwd(),
      cols: 100,
      rows: 35,
    });
    expect(
      t.attachRequests.filter((r) => r.key === key && r.spawn)
    ).toHaveLength(2);
    const newSession = reg.sessions.get(key)!;
    expect(newSession).not.toBe(oldSession);
    expect(newSession.alive).toBe(true);
    expect(s2.key).toBe(key);

    // 6) Even a duplicate attach-with-spawn while the relaunched process is
    //    alive does NOT spawn a second process (LocalTransport spawn gate).
    await s2.attach(key, relaunchSpawn, false, 100, 35);
    expect(reg.fakeBySession.size).toBe(2);
    expect(reg.sessions.get(key)).toBe(newSession);

    // Input goes only to the new live process.
    s2.write("after-relaunch");
    expect(fakeOf(newSession).writes).toEqual(["after-relaunch"]);
    expect(oldFake.writes).toEqual([]);
    errSpy.mockRestore();
  });
});

describe("bounded backpressure and overflow recovery", () => {
  it("delivers an attach backlog at exactly the 4 MiB cap in full FIFO order after the snapshot", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("bp-cap", 400, 30);
    fake.emitData("CAP-PREFACE\r\n");
    await session.serializeFlushed();

    t.holding = true;
    const rec = makeRecorder();
    const s = makeClient(t, rec);

    const p = s.attach("bp-cap");
    const chunkLen = 128 * 1024;
    const chunks = Array.from({ length: 32 }, (_, i) => {
      const tag = `<C${String(i).padStart(2, "0")}>`;
      const fill = String.fromCharCode(97 + (i % 26));
      const bodyLen = chunkLen - tag.length * 2;
      return tag + fill.repeat(bodyLen) + tag;
    });
    expect(chunks.join("").length).toBe(4 * 1024 * 1024);

    for (const chunk of chunks) fake.emitData(chunk);

    await waitFor(() => t.pendingGateCount() === 1);
    t.releaseGate(0);
    await p;

    expect(rec.state.closeCount).toBe(0);
    expect(rec.errors).toEqual([]);
    expect(rec.resets).toEqual([0]);
    expect(rec.out[0]).toContain("CAP-PREFACE");
    // Every buffered chunk replayed whole and in exact order, none dropped.
    expect(rec.out.slice(1)).toEqual(chunks);
    expect(session.alive).toBe(true);
  });

  it("overflows (>4 MiB) fail-closed via close-only (no error/exit, no reset/truncated tail), bound memory, and recover on fresh attach", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("bp-over", 400, 30);
    fake.emitData("SCREEN-BEFORE-OVERFLOW\r\n");
    await session.serializeFlushed();

    // Another healthy viewer stays attached throughout to prove overflow on
    // one client's attach does not kill the durable session for others.
    const otherRec = makeRecorder();
    const otherS = makeClient(t, otherRec);
    await otherS.attach("bp-over");

    t.holding = true;
    const rec = makeRecorder();
    const s = makeClient(t, rec);
    const p = s.attach("bp-over");

    const chunk = "z".repeat(128 * 1024);
    for (let i = 0; i < 32; i++) fake.emitData(chunk); // exactly 4 MiB
    fake.emitData("!"); // one byte past MAX_PENDING_ATTACH_BYTES
    for (let i = 0; i < 16; i++) fake.emitData(chunk); // +2 MiB more after trip

    await waitFor(() => t.pendingGateCount() === 1);
    t.releaseGate(0);
    await p;

    expect(rec.state.closeCount).toBe(1); // closed once — fails closed
    expect(rec.errors).toEqual([]); // NO error frame (must not set sessionEnded)
    expect(rec.exits).toEqual([]); // NO exit frame
    expect(rec.resets).toEqual([]); // never wiped client screen without repaint
    expect(rec.out).toEqual([]); // never a truncated suffix
    expect(s.key).toBeNull();

    // Durable session was NOT killed by one viewer's overflow.
    expect(fake.killCount).toBe(0);
    expect(reg.kills).toEqual([]);
    expect(session.alive).toBe(true);

    // Bounded fallback raw buffer: trims back to 64 KiB whenever crossing 2x.
    expect(session.getRawBuffer().length).toBeLessThanOrEqual(128 * 1024);
    expect(session.getRawBuffer().length).toBeGreaterThan(0);

    // Closed-over-attach handle detached: late bytes never stream into old sink.
    fake.emitData("POST-OVERFLOW-LIVE\r\n");
    expect(rec.out).toEqual([]);
    expect(rec.state.closeCount).toBe(1);

    // Healthy co-viewer still got live output and was never reset/closed.
    expect(countOccurrences(otherRec.text(), "POST-OVERFLOW-LIVE")).toBe(1);
    expect(otherRec.state.closeCount).toBe(0);

    // Fresh client reconnect (normal WS backoff path): full reset + snapshot
    // succeeds, session still alive, subsequent live output flows once.
    const rec2 = makeRecorder();
    const s2 = makeClient(t, rec2);
    t.holding = false;
    await s2.attach("bp-over");
    expect(rec2.state.closeCount).toBe(0);
    expect(rec2.errors).toEqual([]);
    expect(rec2.resets).toEqual([0]);
    expect(rec2.out[0].length).toBeGreaterThan(0); // non-empty fresh snapshot
    fake.emitData("AFTER-RECOVERY-MARK\r\n");
    expect(countOccurrences(rec2.text(), "AFTER-RECOVERY-MARK")).toBe(1);
    await expectClientMatchesServer(rec2, session);
  });
});

describe("disconnect detaches viewers without killing durable sessions", () => {
  it("detaches individual viewers on ws-close, preserves session and remaining viewers, and supports clean re-attach after all viewers left", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("dur-1", 100, 30);

    const recA = makeRecorder();
    const recB = makeRecorder();
    const sA = makeClient(t, recA);
    const sB = makeClient(t, recB);
    await sA.attach("dur-1", undefined, false, 100, 30);
    await sB.attach("dur-1", undefined, false, 70, 25);
    expect(session.cols).toBe(70);

    // Viewer A's socket closes -> server.ts calls session.detach().
    sA.detach();
    fake.emitData("ONLY-B-RECEIVES\r\n");
    expect(countOccurrences(recB.text(), "ONLY-B-RECEIVES")).toBe(1);
    expect(recA.text()).not.toContain("ONLY-B-RECEIVES");

    // A's sizing slot was removed: B resizing to 90x35 expands pty to 90x35.
    sB.resize(90, 35);
    expect(session.cols).toBe(90);
    expect(session.rows).toBe(35);

    // All viewers disconnect -> session stays durable (never killed).
    sB.detach();
    expect(fake.killCount).toBe(0);
    expect(reg.kills).toEqual([]);
    expect(session.alive).toBe(true);
    expect(session.dying).toBe(false);
    expect(await t.exists("dur-1")).toBe(true);
    expect(await t.list()).toContain("dur-1");

    fake.emitData("PRODUCED-WITH-ZERO-VIEWERS\r\n");
    await session.serializeFlushed();
    expect(recB.text()).not.toContain("PRODUCED-WITH-ZERO-VIEWERS");

    // Later reconnect gets the away-produced content in snapshot + live tail.
    const recC = makeRecorder();
    const sC = makeClient(t, recC);
    await sC.attach("dur-1", undefined, false, 100, 30);
    expect(recC.resets).toEqual([0]);
    expect(countOccurrences(recC.text(), "PRODUCED-WITH-ZERO-VIEWERS")).toBe(1);
    fake.emitData("AFTER-REJOIN\r\n");
    expect(countOccurrences(recC.text(), "AFTER-REJOIN")).toBe(1);
    await expectClientMatchesServer(recC, session);

    expect(fake.killCount).toBe(0);
    expect(session.alive).toBe(true);
  });

  it("detaching while an attach is still in flight cleans up the late handle and leaks no sizing slot or bytes to the dead sink", async () => {
    const t = new GatedLocalTransport();
    const { fake, session } = putSession("dur-mid", 100, 30);
    t.holding = true;

    const rec = makeRecorder();
    const s = makeClient(t, rec);
    // Starts at 60x20 -> inner attachStream registers a 60x20 sizing slot before
    // the gate, shrinking pty from 100x30 to 60x20 while still pending.
    const p = s.attach("dur-mid", undefined, false, 60, 20);
    fake.emitData("BEFORE-DETACH\r\n");
    await waitFor(() => t.pendingGateCount() === 1);
    expect(session.cols).toBe(60);

    s.detach(); // ws closed while attachStream promise is still pending
    t.releaseGate(0);
    await p;

    // Nothing streamed into the closed sink — not reset, snapshot, or exit.
    expect(rec.frames).toEqual([]);
    expect(rec.out).toEqual([]);
    expect(rec.errors).toEqual([]);
    expect(rec.exits).toEqual([]);

    fake.emitData("AFTER-DETACH\r\n");
    expect(rec.out).toEqual([]);

    // Late handle's 60x20 sizing slot was removed on late cleanup: a fresh
    // 100x30 viewer sets pty back to 100x30 (a leaked 60x20 slot would pin 60).
    t.holding = false;
    const rec2 = makeRecorder();
    const s2 = makeClient(t, rec2);
    await s2.attach("dur-mid", undefined, false, 100, 30);
    expect(session.cols).toBe(100);
    expect(session.rows).toBe(30);

    expect(fake.killCount).toBe(0);
    expect(reg.kills).toEqual([]);
    expect(session.alive).toBe(true);
  });
});
