/**
 * Regression tests for AttachSession live-output / size handling while an
 * `attachStream` request is still in flight.
 *
 * Two demonstrated defects on the live terminal path (especially painful for
 * active Claude Code TUIs on a reconnecting phone):
 *
 * 1. Live `onOutput` chunks were forwarded to the WebSocket sink IMMEDIATELY,
 *    before `attachStream` resolved. When it later resolved, `reset` +
 *    `snapshot` were sent AFTER those already-rendered live bytes — so the
 *    client's `term.reset()` wiped output produced after the snapshot was
 *    serialized. On Tier 2 (HostClient) `outSet.add(onOutput)` runs before the
 *    IPC round-trips, and a single socket 'data' chunk carrying
 *    `[res(snapshot), output(a), output(b)]` runs `p.resolve()` (microtask)
 *    BEFORE synchronously dispatching `output(a)` and `output(b)` — so
 *    `a`, `b` are sent to the browser first and then erased by `reset` +
 *    `snapshot`. The terminal grid now diverges from the TUI's diff state
 *    (missing prompt characters / screen looks frozen or garbled).
 *
 * 2. `resize(cols, rows)` arriving while `attachStream` was awaiting (e.g. the
 *    client's resize frame right after `attach`) saw `this.handle === null` and
 *    was silently dropped — never re-applied when `this.handle` was assigned.
 */
import { describe, it, expect, vi } from "vitest";
import { AttachSession } from "@/lib/session-backend/pty/attach-session";
import type {
  AttachHandle,
  AttachRequest,
  PtyTransport,
} from "@/lib/session-backend/pty/transport";
import type { SessionActivity } from "@/lib/session-backend/types";

interface Rec {
  id: number;
  key: string;
  req: AttachRequest;
  onOutput: (data: string) => void;
  onExit: (code: number) => void;
  resizes: Array<[number, number]>;
  detached: boolean;
  release: () => void;
}

class GatedTransport implements PtyTransport {
  recs: Rec[] = [];
  private nextId = 0;

  constructor(private readonly snapshotText?: string) {}

  attachStream(req: AttachRequest): Promise<AttachHandle> {
    const id = this.nextId++;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const rec: Rec = {
      id,
      key: req.key,
      req,
      onOutput: req.onOutput,
      onExit: req.onExit,
      resizes: [],
      detached: false,
      release,
    };
    this.recs.push(rec);
    return gate.then(() => ({
      snapshot: this.snapshotText ?? `snap:${id}`,
      resize: (cols, rows) => {
        rec.resizes.push([cols, rows]);
      },
      detach: () => {
        rec.detached = true;
      },
    }));
  }

  write(): void {}
  async spawn(): Promise<void> {}
  async kill(): Promise<void> {}
  async rename(): Promise<void> {}
  async exists(): Promise<boolean> {
    return true;
  }
  async list(): Promise<string[]> {
    return [];
  }
  async listActivity(): Promise<SessionActivity[]> {
    return [];
  }
  async panePath(): Promise<string | null> {
    return null;
  }
  async pid(): Promise<number | null> {
    return null;
  }
  async capture(): Promise<string> {
    return "";
  }
}

function makeSink() {
  const events: string[] = [];
  const out: string[] = [];
  const resets: number[] = [];
  const exits: number[] = [];
  const errors: string[] = [];
  const close = vi.fn();
  return {
    events,
    out,
    resets,
    exits,
    errors,
    close,
    sink: {
      output: (d: string) => {
        out.push(d);
        events.push(`out:${d}`);
      },
      exit: (c: number) => {
        exits.push(c);
        events.push(`exit:${c}`);
      },
      error: (m: string) => {
        errors.push(m);
        events.push(`error:${m}`);
      },
      reset: () => {
        resets.push(out.length);
        events.push("reset");
      },
      close,
    },
  };
}

describe("AttachSession — live output during in-flight attach", () => {
  it("buffers live chunks until after reset + snapshot (never erases post-snapshot bytes)", async () => {
    const t = new GatedTransport();
    const { events, out, resets, sink } = makeSink();
    const s = new AttachSession(t, sink);

    const p = s.attach("claude-1");
    const rec = t.recs[0];

    // Bytes that arrive while the attach IPC round-trip is still in flight.
    rec.onOutput("before-resolve");
    expect(out).toEqual([]); // nothing live may reach the screen before snapshot

    // Simulate the decoder delivering [res][output] in ONE socket data event:
    // the promise resolves (queuing a microtask) and output frames are routed
    // synchronously in the SAME macrotask, before the await continuation runs.
    rec.release();
    rec.onOutput("same-tick-after-resolve");

    await p;

    expect(resets).toEqual([0]); // reset fired before ANY output
    expect(out).toEqual([
      "snap:0",
      "before-resolve",
      "same-tick-after-resolve",
    ]);
    expect(events).toEqual([
      "reset",
      "out:snap:0",
      "out:before-resolve",
      "out:same-tick-after-resolve",
    ]);

    // Subsequent live output flows straight through without re-ordering.
    rec.onOutput("live-after");
    expect(out).toEqual([
      "snap:0",
      "before-resolve",
      "same-tick-after-resolve",
      "live-after",
    ]);
  });

  it("never flushes a superseded attach's buffered output into the winner", async () => {
    const t = new GatedTransport();
    const { out, sink } = makeSink();
    const s = new AttachSession(t, sink);

    const p1 = s.attach("claude-1");
    const p2 = s.attach("claude-2");
    t.recs[0].onOutput("stale-chunk");
    t.recs[1].onOutput("winner-chunk");

    // Resolve newest first, then oldest (both orderings must stay clean).
    t.recs[1].release();
    t.recs[0].release();
    await Promise.all([p1, p2]);

    expect(out).toEqual(["snap:1", "winner-chunk"]);
    expect(t.recs[0].detached).toBe(true);
  });

  it("delivers an exit that happens during attach AFTER the final snapshot", async () => {
    const t = new GatedTransport();
    const { events, exits, sink } = makeSink();
    const s = new AttachSession(t, sink);

    const p = s.attach("claude-1");
    t.recs[0].onExit(0);
    t.recs[0].release();
    await p;

    expect(exits).toEqual([0]);
    expect(events).toEqual(["reset", "out:snap:0", "exit:0"]);
  });

  it("still emits reset for an empty snapshot '' (blank/cleared screen) before buffered live chunks", async () => {
    const t = new GatedTransport("");
    const { events, out, resets, errors, sink } = makeSink();
    const s = new AttachSession(t, sink);

    const p = s.attach("claude-cleared");
    // Live bytes emitted after the blank/clear snapshot boundary.
    t.recs[0].onOutput("AFTER-CLEAR-BYTES");
    t.recs[0].release();
    await p;

    expect(errors).toEqual([]);
    expect(resets).toEqual([0]);
    expect(events).toEqual(["reset", "out:AFTER-CLEAR-BYTES"]);
    expect(out).toEqual(["AFTER-CLEAR-BYTES"]);

    // Empty snapshot with no live bytes also still resets prior screen content.
    const t2 = new GatedTransport("");
    const s2 = new AttachSession(t2, sink);
    const p2 = s2.attach("claude-cleared");
    t2.recs[0].release();
    await p2;
    expect(resets).toEqual([0, 1]);
    expect(events[events.length - 1]).toBe("reset");
  });
});

describe("AttachSession — sizing during in-flight attach", () => {
  it("applies a resize that arrived while attachStream was pending", async () => {
    const t = new GatedTransport();
    const { sink } = makeSink();
    const s = new AttachSession(t, sink);

    const p = s.attach("k"); // starts with default lastSize 80x24
    expect(t.recs[0].req.cols).toBe(80);

    s.resize(48, 32); // phone viewport resize arriving before attach resolves
    t.recs[0].release();
    await p;

    expect(t.recs[0].resizes).toContainEqual([48, 32]);
  });

  it("uses explicit attach cols/rows for the stream subscription when given", async () => {
    const t = new GatedTransport();
    const { sink } = makeSink();
    const s = new AttachSession(t, sink);

    const p = s.attach("k", undefined, false, 50, 28);
    expect(t.recs[0].req.cols).toBe(50);
    expect(t.recs[0].req.rows).toBe(28);
    t.recs[0].release();
    await p;

    // Size matched attach params, so no redundant post-attach handle resize.
    expect(t.recs[0].resizes).toEqual([]);

    // Invalid resize is ignored — never forwarded and never poisons lastSize.
    s.resize(0, -1);
    s.resize(Number.NaN, 20);
    s.resize("80" as unknown as number, 30);
    expect(t.recs[0].resizes).toEqual([]);

    // A subsequent real resize still reaches the handle with exact dimensions.
    s.resize(60, 40);
    expect(t.recs[0].resizes).toEqual([[60, 40]]);

    // A later re-attach uses the last VALID size (60x40), not the invalid ones.
    const p2 = s.attach("k");
    expect(t.recs[1].req.cols).toBe(60);
    expect(t.recs[1].req.rows).toBe(40);
    t.recs[1].release();
    await p2;
  });

  it("rejects >1000, Infinity, float, string, 0 initial attach and resize sizes without poisoning lastSize", async () => {
    // Invalid initial attach dimensions never replace default 80x24 lastSize.
    for (const bad of [
      0,
      -5,
      1001,
      50000,
      Number.POSITIVE_INFINITY,
      80.5,
      "80",
    ]) {
      const t = new GatedTransport();
      const { sink } = makeSink();
      const s = new AttachSession(t, sink);
      const p = s.attach("k", undefined, false, bad as number, bad as number);
      expect(t.recs[0].req.cols).toBe(80);
      expect(t.recs[0].req.rows).toBe(24);
      t.recs[0].release();
      await p;
    }

    // Invalid resizes after a valid resize never overwrite lastSize or reach handle.resize.
    const t = new GatedTransport();
    const { sink } = makeSink();
    const s = new AttachSession(t, sink);
    const p = s.attach("k", undefined, false, 50, 28);
    t.recs[0].release();
    await p;

    for (const bad of [0, 1001, Number.POSITIVE_INFINITY, 20.5, "20"]) {
      s.resize(bad as number, 40);
      s.resize(50, bad as number);
    }
    expect(t.recs[0].resizes).toEqual([]);

    const p2 = s.attach("k");
    expect(t.recs[1].req.cols).toBe(50);
    expect(t.recs[1].req.rows).toBe(28);
    t.recs[1].release();
    await p2;
  });
});

describe("AttachSession — pending attach backlog overflow fail-safe", () => {
  it("never replays a truncated suffix: closes socket ONLY (no terminal-ending error) so client auto-reconnects", async () => {
    const t = new GatedTransport();
    const { out, resets, errors, close, sink } = makeSink();
    const s = new AttachSession(t, sink);

    const p = s.attach("k");
    const rec = t.recs[0];
    // Simulate an unrecoverable burst (>4 MiB) arriving before attach resolves.
    rec.onOutput("partial-start-");
    rec.onOutput("x".repeat(4 * 1024 * 1024 + 16));
    rec.release();
    await p;

    // Must NOT send reset + stale snapshot + a tail with its head cut off.
    expect(resets).toEqual([]);
    expect(out).toEqual([]);
    expect(rec.detached).toBe(true);
    // MUST NOT emit an "error" frame — browser onError sets sessionEnded and
    // endedRef, which would suppress auto-reconnect. Close alone lets normal
    // WS backoff reconnect repaint from a fresh snapshot.
    expect(errors).toEqual([]);
    expect(close).toHaveBeenCalledTimes(1);
    expect(s.key).toBeNull();

    // Any late bytes after failure are ignored (no post-close streaming).
    rec.onOutput("after-close");
    expect(out).toEqual([]);
  });
});
