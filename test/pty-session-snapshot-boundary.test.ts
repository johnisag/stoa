/**
 * Snapshot/fanOut boundary tests against a REAL PtySession (real @xterm/headless
 * VT parser + real SerializeAddon) with a controllable fake IPty — no hardcoded
 * snapshots, no real node-pty (so it belongs in the unit project).
 *
 * PtySession fans out raw `data` immediately inside pty.onData, but feeds the
 * headless grid via async `term.write`. Taking `serialize()` synchronously at
 * attach time serializes an older grid that may not yet contain "PROMPT-TAIL",
 * even though "PROMPT-TAIL" was already emitted (and fanned out) before attach.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IPty } from "node-pty";
import { PtySession } from "@/lib/session-backend/pty/pty-session";

class FakeIPty {
  private dataCbs = new Set<(d: string) => void>();
  private exitCbs = new Set<(e: { exitCode: number }) => void>();
  public pid = 4242;
  public written: string[] = [];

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
  pause() {}
  resume() {}
  get process() {
    return "fake";
  }
  get handleFlowControl() {
    return false;
  }
  setEncoding() {}
  clearEncoding() {}
  cols = 80;
  rows = 24;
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

describe("PtySession — flushed snapshot boundary with real headless grid", () => {
  let fakePty: FakeIPty;
  let session: PtySession;

  beforeEach(() => {
    vi.useFakeTimers();
    fakePty = new FakeIPty();
    session = new PtySession({
      key: "claude-flush-test",
      pty: fakePty as unknown as IPty,
      cwd: process.cwd(),
      cols: 80,
      rows: 24,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("serializeFlushed includes pre-flush raw output that sync serialize() missed", async () => {
    fakePty.emitData("PROMPT-TAIL");
    // Precondition: raw fanOut already ran, headless grid has NOT parsed it yet.
    expect(session.serialize()).not.toContain("PROMPT-TAIL");

    const p = session.serializeFlushed();
    await vi.advanceTimersByTimeAsync(100);
    const snapshot = await p;

    expect(snapshot).toContain("PROMPT-TAIL");
  });

  it("subscribeWithSnapshot: PROMPT-TAIL before attach is neither lost nor duplicated; during/after live output arrives once", async () => {
    fakePty.emitData("PROMPT-BASE");
    await vi.advanceTimersByTimeAsync(50);

    // Emit PROMPT-TAIL immediately before attach (raw fanout done, VT lagging).
    fakePty.emitData("PROMPT-TAIL");
    expect(session.serialize()).not.toContain("PROMPT-TAIL");

    const out: string[] = [];
    const exits: number[] = [];
    const p = session.subscribeWithSnapshot(
      (d) => out.push(d),
      (c) => exits.push(c)
    );

    // Emitted AFTER subscribe started (during the async flush window):
    // fanned out while our listener is registered, so it must reach `out`
    // and must NOT be in the captured snapshot.
    fakePty.emitData("MID-FLUSH-BYTES");

    await vi.advanceTimersByTimeAsync(100);
    const { snapshot, unsubscribe } = await p;

    expect(countOccurrences(snapshot, "PROMPT-BASE")).toBe(1);
    expect(countOccurrences(snapshot, "PROMPT-TAIL")).toBe(1);
    expect(snapshot).not.toContain("MID-FLUSH-BYTES");

    // Reconstructed client stream after reset+snapshot:
    const reconstructed = snapshot + out.join("");
    expect(countOccurrences(reconstructed, "PROMPT-TAIL")).toBe(1);
    expect(countOccurrences(reconstructed, "MID-FLUSH-BYTES")).toBe(1);

    // Live output after subscription continues exactly once, exit forwarded once.
    fakePty.emitData("POST-LIVE");
    expect(out.join("")).toContain("POST-LIVE");
    expect(countOccurrences(out.join(""), "POST-LIVE")).toBe(1);
    fakePty.emitExit(7);
    expect(exits).toEqual([7]);

    unsubscribe();
    fakePty.emitData("AFTER-UNSUB");
    expect(out.join("")).not.toContain("AFTER-UNSUB");
  });

  it("subscribeWithSnapshot removes output/exit listeners and stops buffering when serializeFlushed rejects", async () => {
    fakePty.emitData("BEFORE-ATTACH");
    await vi.advanceTimersByTimeAsync(50);

    const sizes = () => {
      const s = session as unknown as {
        outputListeners: Set<unknown>;
        exitListeners: Set<unknown>;
      };
      return {
        out: s.outputListeners.size,
        exit: s.exitListeners.size,
      };
    };
    const baseline = sizes();
    const out: string[] = [];
    const exits: number[] = [];

    const flushSpy = vi
      .spyOn(session, "serializeFlushed")
      .mockRejectedValueOnce(new Error("simulated flush overflow"));

    await expect(
      session.subscribeWithSnapshot(
        (d) => out.push(d),
        (c) => exits.push(c)
      )
    ).rejects.toThrow("simulated flush overflow");
    expect(flushSpy).toHaveBeenCalledTimes(1);

    // Listeners must already be detached on rejection — no leaked set entries,
    // and late output/exit never reaches callbacks or an orphaned early[] array.
    expect(sizes()).toEqual(baseline);
    for (let i = 0; i < 50; i++) fakePty.emitData(`LATE-CHUNK-${i}`);
    fakePty.emitExit(9);
    expect(out).toEqual([]);
    expect(exits).toEqual([]);
    expect(sizes()).toEqual(baseline);

    // A subsequent healthy subscribe (real flush) still works cleanly and once.
    const out2: string[] = [];
    const p2 = session.subscribeWithSnapshot(
      (d) => out2.push(d),
      () => {}
    );
    await vi.advanceTimersByTimeAsync(100);
    const { unsubscribe } = await p2;
    fakePty.emitData("HEALTHY-AFTER-FAIL");
    expect(out2.join("")).toBe("HEALTHY-AFTER-FAIL");
    expect(sizes().out).toBe(baseline.out + 1);
    unsubscribe();
    expect(sizes()).toEqual(baseline);
  });
});
