/**
 * PtySession resize / resizeClient input validation with a fake IPty (unit
 * project — no real node-pty). Direct `AttachHandle.resize` calls `resizeClient`
 * on LocalTransport, bypassing AttachSession's socket-frame checks, so invalid
 * sizes must ALSO be rejected at PtySession level without mutating `_size` or
 * `clientSizes` (a 0/NaN left in `clientSizes` poisons min-size for other viewers).
 */
import { describe, it, expect, vi } from "vitest";
import type { IPty } from "node-pty";
import { PtySession } from "@/lib/session-backend/pty/pty-session";

function makeSession(cols = 80, rows = 24) {
  const pty = {
    pid: 43210,
    onData: () => ({ dispose() {} }),
    onExit: () => ({ dispose() {} }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(),
  };
  const session = new PtySession({
    key: "resize-unit",
    pty: pty as unknown as IPty,
    cwd: ".",
    cols,
    rows,
  });
  return { session, pty };
}

describe("PtySession — resize and resizeClient reject invalid dimensions", () => {
  it("resize ignores 0, negative, NaN, Infinity, float, and string sizes without poisoning _size", () => {
    const { session, pty } = makeSession(80, 24);

    session.resize(0, 35);
    session.resize(110, 0);
    session.resize(-5, 35);
    session.resize(110, -1);
    session.resize(Number.NaN, 35);
    session.resize(Number.POSITIVE_INFINITY, 35);
    session.resize(110.5, 35);
    session.resize("80" as unknown as number, 35);

    expect(pty.resize).not.toHaveBeenCalled();
    expect(
      (session as unknown as { _size: { cols: number; rows: number } })._size
    ).toEqual({ cols: 80, rows: 24 });
    expect(session.cols).toBe(80);
    expect(session.rows).toBe(24);

    // A real change still works once, and duplicates stay deduped.
    session.resize(110, 35);
    session.resize(110, 35);
    session.resize(0, 35);
    expect(pty.resize).toHaveBeenCalledTimes(1);
    expect(pty.resize).toHaveBeenCalledWith(110, 35);
    expect(
      (session as unknown as { _size: { cols: number; rows: number } })._size
    ).toEqual({ cols: 110, rows: 35 });
  });

  it("resizeClient invalid direct handle size never poisons min-size for other clients", () => {
    const { session, pty } = makeSession(80, 24);

    const a = session.addClient(120, 40); // min -> 120x40
    const b = session.addClient(200, 50); // min stays 120x40
    pty.resize.mockClear();

    // Invalid direct handle resize on client B (e.g. handle.resize(0, 35)).
    session.resizeClient(b, 0, 35);
    session.resizeClient(b, Number.NaN, 35);
    session.resizeClient(b, 100.5, 35);
    expect(pty.resize).not.toHaveBeenCalled();

    // Client A grows: true min must be min(150, 200) = 150x45. Pre-fix, B's
    // poisoned 0 kept min at 0 and this resize was silently swallowed.
    session.resizeClient(a, 150, 45);
    expect(pty.resize).toHaveBeenCalledTimes(1);
    expect(pty.resize).toHaveBeenCalledWith(150, 45);
    expect(session.cols).toBe(150);
    expect(session.rows).toBe(45);

    // Unknown client id is a no-op.
    session.resizeClient(9999, 60, 20);
    expect(pty.resize).toHaveBeenCalledTimes(1);
  });

  it("enforces the 1000 bound on resize without invoking real huge xterm resize", () => {
    const { session, pty } = makeSession(80, 24);
    const term = (
      session as unknown as { term: { resize: (c: number, r: number) => void } }
    ).term;
    // Stub the headless xterm grid resize so even the accepted 1000x1000 boundary
    // case never allocates a real million-cell grid.
    const termResize = vi.spyOn(term, "resize").mockImplementation(() => {});

    session.resize(1001, 35);
    session.resize(110, 1001);
    session.resize(Number.POSITIVE_INFINITY, 35);
    session.resize(110.5, 35);
    session.resize("110" as unknown as number, 35);
    session.resize(0, 35);
    expect(termResize).not.toHaveBeenCalled();
    expect(pty.resize).not.toHaveBeenCalled();
    expect(session.cols).toBe(80);

    // Exact boundary 1000 is allowed by the bound.
    session.resize(1000, 1000);
    expect(termResize).toHaveBeenCalledTimes(1);
    expect(termResize).toHaveBeenCalledWith(1000, 1000);
    expect(pty.resize).toHaveBeenCalledTimes(1);
    expect(pty.resize).toHaveBeenCalledWith(1000, 1000);
  });

  it("addClient never stores invalid sizes and substitutes current effective size (removable slot)", () => {
    const invalidSizes: Array<[number, number]> = [
      [0, 30],
      [-1, 30],
      [1001, 30],
      [50000, 50000],
      [Number.POSITIVE_INFINITY, 30],
      [110.5, 30],
      ["120" as unknown as number, 30],
    ];

    for (const [badCols, badRows] of invalidSizes) {
      const { session, pty } = makeSession(80, 24);
      const term = (
        session as unknown as {
          term: { resize: (c: number, r: number) => void };
        }
      ).term;
      const termResize = vi.spyOn(term, "resize").mockImplementation(() => {});

      const id = session.addClient(badCols, badRows);
      expect(Number.isInteger(id)).toBe(true);
      expect(
        (
          session as unknown as {
            clientSizes: Map<number, { cols: number; rows: number }>;
          }
        ).clientSizes.get(id)
      ).toEqual({ cols: 80, rows: 24 }); // substituted effective size, never bad input
      expect(session.cols).toBe(80);
      expect(session.rows).toBe(24);
      expect(pty.resize).not.toHaveBeenCalled();
      expect(termResize).not.toHaveBeenCalled();

      // Slot is a real sizing slot that can be removed cleanly later.
      session.removeClient(id);
      expect(
        (
          session as unknown as {
            clientSizes: Map<number, { cols: number; rows: number }>;
          }
        ).clientSizes.size
      ).toBe(0);
    }
  });

  it("falls back to 80x24 for invalid constructor dimensions instead of allocating huge grid", () => {
    const { session } = makeSession(50000, -1);
    expect(session.cols).toBe(80);
    expect(session.rows).toBe(24);
  });
});
