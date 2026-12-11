import { describe, expect, it } from "vitest";
import { IDLE_SESSION_CAP, capIdleSessions } from "@/lib/session-list-cap";

type Row = { id: string };

/** s1 … sN, in input order (the sidebar receives sessions newest first). */
const rows = (n: number): Row[] =>
  Array.from({ length: n }, (_, i) => ({ id: `s${i + 1}` }));
const pinned =
  (...ids: string[]) =>
  (row: Row) =>
    ids.includes(row.id);
const none = pinned();
const idsOf = (list: readonly Row[]) => list.map((r) => r.id);

describe("capIdleSessions", () => {
  it("the cap is five", () => {
    expect(IDLE_SESSION_CAP).toBe(5);
    const { visible, hiddenCount } = capIdleSessions(rows(10), none);
    expect(visible).toHaveLength(5);
    expect(hiddenCount).toBe(5);
  });

  it("keeps order", () => {
    const { visible } = capIdleSessions(rows(10), none);
    expect(idsOf(visible)).toEqual(["s1", "s2", "s3", "s4", "s5"]);
  });

  it("a pinned session beyond the cap is visible", () => {
    const { visible, hiddenCount } = capIdleSessions(rows(10), pinned("s9"));
    expect(idsOf(visible)).toEqual(["s1", "s2", "s3", "s4", "s5", "s9"]);
    expect(hiddenCount).toBe(4);
  });

  it("pinned sessions do not use up the cap", () => {
    // Three pinned first, then eight unpinned.
    const { visible, hiddenCount } = capIdleSessions(
      rows(11),
      pinned("s1", "s2", "s3")
    );
    expect(visible).toHaveLength(8);
    expect(idsOf(visible)).toEqual(idsOf(rows(8)));
    expect(hiddenCount).toBe(3);
  });

  it("cap 0 shows only pinned", () => {
    const { visible, hiddenCount } = capIdleSessions(
      rows(4),
      pinned("s2", "s4"),
      0
    );
    expect(idsOf(visible)).toEqual(["s2", "s4"]);
    expect(hiddenCount).toBe(2);
  });

  it("a negative cap is 0", () => {
    const { visible, hiddenCount } = capIdleSessions(rows(4), pinned("s3"), -2);
    expect(idsOf(visible)).toEqual(["s3"]);
    expect(hiddenCount).toBe(3);
  });

  it("a fractional cap is floored", () => {
    const { visible, hiddenCount } = capIdleSessions(rows(4), none, 2.9);
    expect(idsOf(visible)).toEqual(["s1", "s2"]);
    expect(hiddenCount).toBe(2);
  });

  it("empty in, empty out", () => {
    expect(capIdleSessions([], none)).toEqual({ visible: [], hiddenCount: 0 });
  });

  it("does not change the input array", () => {
    const input = rows(10);
    const copy = input.map((r) => ({ ...r }));
    const { visible } = capIdleSessions(input, pinned("s8"));
    expect(input).toEqual(copy);
    expect(visible).not.toBe(input);
  });

  it("counts add up", () => {
    const cases: [Row[], (row: Row) => boolean, number | undefined][] = [
      [rows(10), none, undefined],
      [rows(10), pinned("s9"), undefined],
      [rows(11), pinned("s1", "s2", "s3"), undefined],
      [rows(4), pinned("s2", "s4"), 0],
      [rows(4), pinned("s3"), -2],
      [rows(4), none, 2.9],
      [[], none, undefined],
    ];
    for (const [sessions, isPinned, cap] of cases) {
      const { visible, hiddenCount } = capIdleSessions(sessions, isPinned, cap);
      expect(visible.length + hiddenCount).toBe(sessions.length);
    }
  });
});
